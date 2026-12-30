import fs from 'fs';
import path from 'path';
import {
  feedDir,
  isCollectionRunning,
  runCollection,
  autoPromotePendingReview,
  purgeNonFresherJobs,
} from './feed/collector.js';
import { runDiscoveryPipeline, isPipelineEnabled } from './feed/pipeline.js';
import {
  runDailyDigests,
  runNewlyPostedDigests,
  digestHour,
  isDigestEnabled,
  isNewlyPostedDigestEnabled,
  postedDigestIntervalHours,
  postedDigestBucketKey,
} from '../../job-digest/services/service.js';
import { resolveDigestTimezone, zonedParts } from '../../job-digest/services/time.js';

/**
 * In-process daily scheduler:
 *   - runs the job collector once per local day after JOB_FEED_HOUR
 *   - sends each user's digest once per local day after JOB_DIGEST_HOUR
 *
 * Both steps are idempotent (collector state + per-user send ledger), so a
 * restart, a manual CLI run or a second process cannot double-send.
 */

const DEFAULT_INTERVAL_MS = 10 * 60 * 1000;
const schedulerStatePath = () => path.join(feedDir(), 'scheduler.json');

let started = false;
let timer = null;
let ticking = false;

function readSchedulerState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(schedulerStatePath(), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeSchedulerState(state) {
  try {
    fs.mkdirSync(path.dirname(schedulerStatePath()), { recursive: true });
    const file = schedulerStatePath();
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(temp, file);
  } catch {
    /* scheduler state is an optimisation; failures must not crash the app */
  }
}

function feedEnabled() {
  return String(process.env.JOB_FEED_SCHEDULER_ENABLED ?? 'true').toLowerCase() !== 'false';
}

function feedHour() {
  const raw = Number(process.env.JOB_FEED_HOUR ?? 2);
  if (!Number.isFinite(raw)) return 2;
  return Math.max(0, Math.min(23, Math.floor(raw)));
}

function intervalMs() {
  const raw = Number(process.env.JOB_SCHEDULER_INTERVAL_MS);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_INTERVAL_MS;
  return Math.max(30000, Math.min(24 * 3600000, raw));
}

export async function runSchedulerTick(now = new Date()) {
  if (ticking) return { ok: true, skipped: 'tick-in-progress' };
  ticking = true;
  const summary = { ok: true, collection: null, digest: null, postedDigest: null };
  try {
    const tz = resolveDigestTimezone();
    const parts = zonedParts(now, tz);
    const state = readSchedulerState();

    // Collect first so the digest that follows includes today's new jobs.
    if (feedEnabled() && parts.hour >= feedHour() && state.lastCollectDay !== parts.dayKey && !isCollectionRunning()) {
      try {
        if (isPipelineEnabled()) {
          const report = await runDiscoveryPipeline({
            now,
            concurrency: Math.max(1, Math.min(12, Number(process.env.JOB_FEED_CONCURRENCY) || 4)),
          });
          const atsStage = (report.stages || []).find((stage) => stage.stage === 'ats-collection');
          if (atsStage?.skipped && atsStage.reason === 'collection-already-running') {
            summary.collection = { skipped: true, reason: atsStage.reason };
          } else {
            summary.collection = {
              ok: Boolean(report.ok),
              totals: report.ats?.totals || null,
              selectedSources: report.ats?.selectedSources || 0,
              durationMs: report.durationMs,
              verification: report.ats?.verification || null,
              pipeline: true,
              stages: (report.stages || []).map((stage) => ({
                stage: stage.stage,
                ok: stage.ok,
                skipped: Boolean(stage.skipped),
                reason: stage.reason || '',
                durationMs: stage.durationMs || 0,
              })),
              customJobs: report.custom?.jobsFound || 0,
            };
            const latest = readSchedulerState();
            writeSchedulerState({
              ...latest,
              lastCollectDay: parts.dayKey,
              lastCollectAt: new Date().toISOString(),
              lastCollectTotals: report.ats?.totals || null,
              lastPipelineDurationMs: report.durationMs,
              lastPipelineStoppedByBudget: Boolean(report.stoppedByBudget),
            });
          }
        } else {
          const result = await runCollection({ now });
          if (result.skipped) {
            summary.collection = { skipped: true, reason: result.reason };
          } else {
            summary.collection = {
              ok: Boolean(result.ok),
              totals: result.totals,
              selectedSources: result.selectedSources,
              durationMs: result.durationMs,
            };
            const latest = readSchedulerState();
            writeSchedulerState({
              ...latest,
              lastCollectDay: parts.dayKey,
              lastCollectAt: new Date().toISOString(),
              lastCollectTotals: result.totals,
            });
          }
        }
      } catch (error) {
        summary.ok = false;
        summary.collection = { ok: false, error: String(error?.message || 'Collection failed').slice(0, 300) };
      }
    }

    // Drain any pending-review items that qualify for the auto-publish policy
    // even if today's collection already ran before the policy existed.
    try {
      const promoted = autoPromotePendingReview({ now });
      if (promoted.promoted > 0) {
        summary.autoPromoted = promoted.promoted;
        const latest = readSchedulerState();
        writeSchedulerState({
          ...latest,
          lastAutoPromotedAt: new Date().toISOString(),
          lastAutoPromotedCount: promoted.promoted,
        });
      }
    } catch (error) {
      summary.ok = false;
      summary.autoPromoteError = String(error?.message || 'Auto-promote failed').slice(0, 300);
    }

    if (isDigestEnabled()) {
      try {
        const result = await runDailyDigests({ now, respectHour: true });
        const smtpSkipped = result.code === 'SMTP_NOT_CONFIGURED';
        summary.digest = {
          ok: smtpSkipped ? true : Boolean(result.ok),
          skipped: smtpSkipped ? 'smtp-not-configured' : false,
          dateKey: result.dateKey || '',
          processed: result.processed || 0,
          sent: result.sent || 0,
          skippedCount: result.skipped || 0,
          failed: result.failed || 0,
          error: smtpSkipped ? '' : result.error || '',
        };
        const latest = readSchedulerState();
        writeSchedulerState({
          ...latest,
          lastDigestCheckAt: new Date().toISOString(),
          lastDigestSent: result.sent || 0,
          lastDigestFailed: result.failed || 0,
          lastDigestSkippedReason: smtpSkipped ? 'smtp-not-configured' : '',
        });
      } catch (error) {
        summary.ok = false;
        summary.digest = { ok: false, error: String(error?.message || 'Digest failed').slice(0, 300) };
      }
    }

    // Every 3 hours, send the separate newly-posted-jobs mail for job links
    // added by users. No mail is sent when the window has no new user jobs.
    if (isDigestEnabled() && isNewlyPostedDigestEnabled()) {
      try {
        const intervalHours = postedDigestIntervalHours();
        const bucket = postedDigestBucketKey(now, tz, intervalHours);
        const latestBefore = readSchedulerState();
        if (latestBefore.lastPostedDigestBucket !== bucket) {
          const result = await runNewlyPostedDigests({
            now,
            windowHours: intervalHours,
            windowStart: latestBefore.lastPostedDigestCheckAt || '',
          });
          const smtpSkipped = result.code === 'SMTP_NOT_CONFIGURED';
          summary.postedDigest = {
            ok: smtpSkipped ? true : Boolean(result.ok),
            skipped: smtpSkipped ? 'smtp-not-configured' : false,
            bucket,
            posted: result.posted || 0,
            processed: result.processed || 0,
            sent: result.sent || 0,
            skippedCount: result.skipped || 0,
            failed: result.failed || 0,
            error: smtpSkipped ? '' : result.error || '',
          };
          const latest = readSchedulerState();
          writeSchedulerState({
            ...latest,
            lastPostedDigestBucket: bucket,
            lastPostedDigestCheckAt: new Date(now).toISOString(),
            lastPostedDigestSent: result.sent || 0,
            lastPostedDigestFailed: result.failed || 0,
            lastPostedDigestAt: new Date().toISOString(),
          });
        } else {
          summary.postedDigest = { ok: true, skipped: 'bucket-already-checked', bucket, sent: 0 };
        }
      } catch (error) {
        summary.ok = false;
        summary.postedDigest = { ok: false, error: String(error?.message || 'Newly posted digest failed').slice(0, 300) };
      }
    }

    return summary;
  } finally {
    ticking = false;
  }
}

export function startJobScheduler() {
  if (started) return { started: true, already: true };
  if (String(process.env.JOB_SCHEDULER_ENABLED ?? 'true').toLowerCase() === 'false') {
    return { started: false, disabled: true };
  }
  started = true;
  // Clean out older auto jobs that are not fresher before the first tick.
  try {
    const purged = purgeNonFresherJobs();
    if (purged.removed) console.log(`[job-scheduler] removed ${purged.removed} non-fresher auto jobs`);
  } catch (error) {
    console.warn('[job-scheduler] fresher cleanup skipped:', error?.message || error);
  }
  const quiet = String(process.env.JOB_SCHEDULER_QUIET || '').toLowerCase() === 'true';
  const run = async () => {
    try {
      const result = await runSchedulerTick(new Date());
      if (!quiet) {
        const parts = [];
        if (result.collection) {
          parts.push(result.collection.ok
            ? `feed +${result.collection.totals?.published || 0} published, ${result.collection.totals?.queued || 0} queued`
            : `feed failed: ${result.collection.error || 'unknown error'}`);
        }
        if (result.digest) {
          parts.push(result.digest.error
            ? `digest error: ${result.digest.error}`
            : `digest sent ${result.digest.sent || 0}, failed ${result.digest.failed || 0}`);
        }
        if (result.postedDigest && !result.postedDigest.skipped) {
          parts.push(result.postedDigest.error
            ? `newly posted digest error: ${result.postedDigest.error}`
            : `newly posted digest sent ${result.postedDigest.sent || 0}, failed ${result.postedDigest.failed || 0}`);
        }
        if (parts.length) console.log(`[job-scheduler] ${parts.join(' | ')}`);
      }
    } catch (error) {
      console.error('[job-scheduler] tick failed:', error?.message || error);
    }
  };
  const firstDelay = Math.max(1000, Math.min(15000, Number(process.env.JOB_SCHEDULER_FIRST_DELAY_MS) || 5000));
  const initial = setTimeout(run, firstDelay);
  if (initial.unref) initial.unref();
  timer = setInterval(run, intervalMs());
  if (timer.unref) timer.unref();
  return { started: true, intervalMs: intervalMs(), tz: resolveDigestTimezone(), feedHour: feedHour(), digestHour: digestHour() };
}

export function stopJobScheduler() {
  started = false;
  if (timer) clearInterval(timer);
  timer = null;
}
