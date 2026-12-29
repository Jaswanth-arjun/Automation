import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { readJobs, writeJobs, normalizeJobLinkKey, roleCompanyKey } from '../jobs-store.js';
import {
  buildJobRecord,
  classifyFresher,
  shouldAutoPublish,
  isEligibleLocation,
  isUsableApplyLink,
  cleanOneLine,
} from './normalize.js';
import { fetchSourceJobs, providerSupported } from './providers.js';
import { classifyItRole } from './it-roles.js';
import { verifyJob, mapWithConcurrency } from './verifier.js';
import { isAtsLogoUrl } from '../../../../../../landing-page/src/lib/companyLogo.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..', '..');
const MISS_LIMIT = Math.max(1, Number(process.env.JOB_FEED_MISS_LIMIT) || 2);
const DEFAULT_CONCURRENCY = Math.max(1, Math.min(12, Number(process.env.JOB_FEED_CONCURRENCY) || 4));
const MAX_FETCHED_PER_SOURCE = Math.max(10, Number(process.env.JOB_FEED_MAX_PER_SOURCE) || 1200);

export function feedDir() {
  return process.env.JOB_FEED_DIR
    ? path.resolve(process.env.JOB_FEED_DIR)
    : path.join(ROOT_DIR, 'data', 'job-feed');
}

export function sourcesFilePath() {
  return process.env.JOB_SOURCES_FILE
    ? path.resolve(process.env.JOB_SOURCES_FILE)
    : path.join(ROOT_DIR, 'data', 'job-sources.json');
}

const reviewQueuePath = () => path.join(feedDir(), 'review-queue.json');
const statePath = () => path.join(feedDir(), 'state.json');

function readJson(file, fallback) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const payload = JSON.stringify(value, null, 2);
  const temp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, payload, 'utf8');
    fs.renameSync(temp, file);
  } catch {
    try { fs.unlinkSync(temp); } catch { /* ignore */ }
    fs.writeFileSync(file, payload, 'utf8');
  }
}

/**
 * Remove auto-collected jobs that no longer count as fresher under the current
 * rules. Older collections could publish mid/senior roles; the fresher feed and
 * the daily digest must not show them. Admin-posted jobs are never touched.
 */
export function purgeNonFresherJobs({ now = new Date(), dryRun = false } = {}) {
  const nowIso = new Date(now).toISOString();
  const queue = readReviewQueue();
  const checked = filterStoredFeed(readJobs(), queue.items);
  if (!dryRun) {
    if (checked.removedJobs.length) writeJobs(checked.jobs);
    if (checked.queueRemoved) writeJsonAtomic(reviewQueuePath(), { version: 1, updatedAt: nowIso, items: checked.items });
  }
  return { ok: true, dryRun: Boolean(dryRun), removed: checked.removedJobs.length, queueRemoved: checked.queueRemoved, jobsTotal: checked.jobs.length, removedJobs: checked.removedJobs };
}

export function loadSources(file = sourcesFilePath()) {
  const raw = readJson(file, { sources: [] });
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.sources) ? raw.sources : [];
  const seen = new Set();
  const sources = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const provider = String(entry.provider || '').toLowerCase();
    const token = String(entry.token || '').trim();
    if (!provider || !token) continue;
    const id = String(entry.id || `${provider}:${token}`).trim();
    if (seen.has(id)) continue;
    seen.add(id);
    sources.push({
      id,
      provider,
      token,
      name: cleanOneLine(entry.name || token, 80),
      enabled: entry.enabled !== false,
      addedAt: entry.addedAt || '',
    });
  }
  return sources;
}

export function readReviewQueue() {
  const raw = readJson(reviewQueuePath(), { version: 1, updatedAt: '', items: [] });
  if (Array.isArray(raw)) return { version: 1, updatedAt: '', items: raw };
  return {
    version: 1,
    updatedAt: raw?.updatedAt || '',
    items: Array.isArray(raw?.items) ? raw.items : [],
  };
}

export function readFeedState() {
  const raw = readJson(statePath(), { version: 1, lastRun: null, sources: {}, history: [] });
  return {
    version: 1,
    lastRun: raw?.lastRun || null,
    sources: raw?.sources && typeof raw.sources === 'object' ? raw.sources : {},
    history: Array.isArray(raw?.history) ? raw.history : [],
  };
}

function jobLinkKeys(job) {
  return [job?.applyLink, job?.sourceUrl].map(normalizeJobLinkKey).filter(Boolean);
}

function jobRoleCompanyKey(job) {
  return roleCompanyKey(job?.role || job?.title, job?.company);
}

function ingestFeedId(job) {
  return String(job?.ingestion?.feedJobId || '').trim();
}

function classifyJobRecord(job) {
  const filters = job?.filters || {};
  return classifyFresher({
    title: job?.role || job?.title || '',
    description: job?.description || '',
    employmentType: filters.type || job?.employmentType || '',
    workplaceType: filters.workMode || job?.workplaceType || '',
  });
}

function classifyItRecord(job) {
  return classifyItRole({
    title: job?.role || job?.title || '',
    description: job?.description || '',
  });
}

/**
 * The auto-publish policy is deliberately narrower than the fresher policy.
 * A posting is auto-published only when it is entry level *and* a genuine IT
 * role. Fresher roles in other functions stay in the review queue so an admin
 * can still approve them deliberately, but they never reach the public feed on
 * their own.
 */
function canAutoPublish(classification, itRole) {
  return Boolean(shouldAutoPublish(classification) && itRole?.isIt);
}

function feedIdentity(sourceId, feedId) {
  return sourceId && feedId ? `${sourceId}|${feedId}` : '';
}

function filterStoredFeed(jobs, items, currentClassifications = new Map()) {
  const classify = (job) => currentClassifications.get(feedIdentity(job?.ingestion?.sourceId, ingestFeedId(job))) || classifyJobRecord(job);
  const removedJobs = [];
  const keptJobs = jobs.filter((job) => {
    if (job?.source !== 'auto') return true;
    const classification = classify(job);
    if (classification.fresher) return true;
    removedJobs.push({ id: job.id, role: job.role, company: job.company, reason: classification.reason });
    return false;
  });
  const keptItems = items.filter((item) => item?.status !== 'pending' || classify(item.job).fresher);
  return { jobs: keptJobs, items: keptItems, removedJobs, queueRemoved: items.length - keptItems.length };
}

function findDuplicateJob(jobs, candidate) {
  const links = new Set(jobLinkKeys(candidate));
  const rc = jobRoleCompanyKey(candidate);
  return jobs.find((job) => {
    if (jobLinkKeys(job).some((key) => links.has(key))) return true;
    return Boolean(rc) && jobRoleCompanyKey(job) === rc;
  }) || null;
}

/**
 * Pure promotion step: pending queue items that now satisfy the auto-publish
 * policy are published (or marked approved if already present in jobs).
 */
function promotePendingQueue({ jobs, queue, nowIso, reviewer = 'auto-policy' }) {
  let promoted = 0;
  let approvedDuplicates = 0;
  const jobIds = [];
  for (const item of queue.items) {
    if (item?.status !== 'pending' || !item.job) continue;
    const classification = classifyJobRecord(item.job);
    const itRole = item.itRole || item.job.itRole || classifyItRecord(item.job);
    if (!canAutoPublish(classification, itRole)) continue;
    const existing = findDuplicateJob(jobs, item.job);
    let jobId = existing?.id || '';
    if (!existing) {
      const job = { ...item.job };
      job.id = job.id || crypto.randomUUID();
      job.source = 'auto';
      job.postedAt = job.postedAt || nowIso;
      job.itRole = itRole;
      job.ingestion = {
        ...(job.ingestion || {}),
        confidence: classification.confidence,
        autoPublish: true,
        reason: classification.reason,
        itRoleFamily: itRole.family || '',
        status: 'published',
        autoApproved: true,
        reviewedAt: nowIso,
        reviewedBy: reviewer,
        firstSeenAt: job.ingestion?.firstSeenAt || item.addedAt || nowIso,
        lastSeenAt: nowIso,
        misses: 0,
      };
      jobs.push(job);
      jobId = job.id;
      promoted += 1;
      jobIds.push(jobId);
    } else {
      approvedDuplicates += 1;
      if (existing.ingestion) existing.ingestion.status = 'published';
    }
    item.status = 'approved';
    item.reviewedAt = nowIso;
    item.reviewedBy = reviewer;
    item.autoApproved = true;
    item.jobId = jobId;
    item.updatedAt = nowIso;
  }
  const changed = promoted + approvedDuplicates > 0;
  if (changed) queue.updatedAt = nowIso;
  return { promoted, approvedDuplicates, changed, jobIds };
}

/**
 * Promote existing pending-review items that meet the current auto-publish
 * policy. Called by the scheduler so a policy change also drains the queue
 * without waiting for the next manual collection.
 */
export function autoPromotePendingReview({ now = new Date(), reviewer = 'auto-policy' } = {}) {
  const nowIso = new Date(now).toISOString();
  const queue = readReviewQueue();
  const checked = filterStoredFeed(readJobs(), queue.items);
  const jobs = checked.jobs;
  queue.items = checked.items;
  const result = promotePendingQueue({ jobs, queue, nowIso, reviewer });
  if (result.promoted > 0 || checked.removedJobs.length) writeJobs(jobs);
  if (result.changed || checked.queueRemoved) {
    writeJsonAtomic(reviewQueuePath(), {
      version: 1,
      updatedAt: nowIso,
      items: pruneReviewed(queue, new Date(nowIso).getTime()),
    });
  }
  return {
    ok: true,
    promoted: result.promoted,
    approvedDuplicates: result.approvedDuplicates,
    jobIds: result.jobIds,
    pending: queue.items.filter((item) => item.status === 'pending').length,
  };
}

function pruneReviewed(queue, nowMs) {
  const cutoff = nowMs - 30 * 86400000;
  const pending = queue.items.filter((item) => item.status === 'pending');
  const reviewed = queue.items
    .filter((item) => item.status !== 'pending')
    .filter((item) => {
      const at = new Date(item.reviewedAt || item.updatedAt || item.addedAt || 0).getTime();
      return Number.isFinite(at) && at >= cutoff;
    })
    .sort((a, b) => new Date(b.reviewedAt || b.updatedAt || 0) - new Date(a.reviewedAt || a.updatedAt || 0))
    .slice(0, 300);
  return [...pending, ...reviewed];
}

/**
 * Pure merge step: given existing jobs, queue and per-source fetch results,
 * produce the next jobs array, queue and counts. Exported for tests.
 */
export function mergeCollection({
  existingJobs = [],
  reviewQueue = { version: 1, items: [] },
  sourceResults = [],
  now = new Date(),
} = {}) {
  const nowIso = new Date(now).toISOString();
  const nowMs = new Date(now).getTime();
  const currentClassifications = new Map();
  const classificationsByPosting = new WeakMap();
  const itRolesByPosting = new WeakMap();
  for (const result of sourceResults) {
    if (!result.ok || !Array.isArray(result.jobs)) continue;
    const source = result.source || {};
    const sourceId = String(source.id || `${source.provider || ''}:${source.token || ''}`);
    for (const raw of result.jobs.filter(Boolean)) {
      const classification = classifyFresher({ title: raw.role, description: raw.description, employmentType: raw.employmentType });
      classificationsByPosting.set(raw, classification);
      itRolesByPosting.set(raw, classifyItRole({ title: raw.role, description: raw.description }));
      const key = feedIdentity(sourceId, String(raw.feedId ?? '').trim());
      // Do not remove a stored job solely because the ATS returned a partial ad.
      if (key && !classification.fresher && classification.reason !== 'description-too-short') currentClassifications.set(key, classification);
    }
  }
  const checked = filterStoredFeed(existingJobs, Array.isArray(reviewQueue?.items) ? reviewQueue.items : [], currentClassifications);
  const jobs = checked.jobs.map((job) => ({ ...job, ...(job.ingestion ? { ingestion: { ...job.ingestion } } : {}) }));
  const queue = {
    version: 1,
    updatedAt: reviewQueue?.updatedAt || '',
    items: checked.items.map((item) => ({ ...item })),
  };
  const promoted = promotePendingQueue({ jobs, queue, nowIso, reviewer: 'auto-policy' });

  const jobByLink = new Map();
  const jobByRoleCompany = new Map();
  const jobByFeed = new Map();
  const indexJob = (job) => {
    for (const key of jobLinkKeys(job)) if (!jobByLink.has(key)) jobByLink.set(key, job);
    const rc = jobRoleCompanyKey(job);
    if (rc && !jobByRoleCompany.has(rc)) jobByRoleCompany.set(rc, job);
    const feed = `${job?.ingestion?.sourceId || ''}|${ingestFeedId(job)}`;
    if (ingestFeedId(job) && !jobByFeed.has(feed)) jobByFeed.set(feed, job);
  };
  jobs.forEach(indexJob);

  const queueByLink = new Map();
  const queueByRoleCompany = new Map();
  const indexQueue = (item) => {
    for (const key of jobLinkKeys(item.job)) if (!queueByLink.has(key)) queueByLink.set(key, item);
    const rc = jobRoleCompanyKey(item.job);
    if (rc && !queueByRoleCompany.has(rc)) queueByRoleCompany.set(rc, item);
  };
  queue.items.forEach(indexQueue);

  const findExisting = (record, sourceId) => {
    const feed = `${sourceId}|${ingestFeedId(record)}`;
    if (ingestFeedId(record) && jobByFeed.has(feed)) return jobByFeed.get(feed);
    for (const key of jobLinkKeys(record)) if (jobByLink.has(key)) return jobByLink.get(key);
    const rc = jobRoleCompanyKey(record);
    return rc ? jobByRoleCompany.get(rc) || null : null;
  };
  const findQueued = (record) => {
    for (const key of jobLinkKeys(record)) if (queueByLink.has(key)) return queueByLink.get(key);
    const rc = jobRoleCompanyKey(record);
    return rc ? queueByRoleCompany.get(rc) || null : null;
  };

  const totals = {
    sourcesRun: 0,
    sourcesFailed: 0,
    fetched: 0,
    eligible: 0,
    published: 0,
    autoPromoted: promoted.promoted,
    queued: 0,
    duplicates: 0,
    skippedLocation: 0,
    skippedFresher: 0,
    queuedNonIt: 0,
    removedNonFresher: checked.removedJobs.length,
    removedNonFresherFromQueue: checked.queueRemoved,
    skippedLink: 0,
    expired: 0,
    missed: 0,
  };
  const results = [];

  for (const result of sourceResults) {
    const source = result.source || {};
    const sourceId = String(source.id || `${source.provider || ''}:${source.token || ''}`);
    const base = {
      id: sourceId,
      name: source.name || source.token || sourceId,
      provider: source.provider || '',
      ok: Boolean(result.ok),
      error: result.error ? String(result.error).slice(0, 240) : '',
      fetched: 0,
      eligible: 0,
      published: 0,
      queued: 0,
      duplicates: 0,
      expired: 0,
      missed: 0,
    };
    if (!result.ok) {
      totals.sourcesFailed += 1;
      results.push(base);
      continue;
    }

    totals.sourcesRun += 1;
    const rawJobs = (Array.isArray(result.jobs) ? result.jobs : []).filter(Boolean);
    base.fetched = rawJobs.length;
    totals.fetched += rawJobs.length;

    // Index everything the board returned so existing auto jobs that merely
    // changed classification are still considered "seen this run".
    const seenLinks = new Set();
    const seenRoleCompany = new Set();
    const seenFeedIds = new Set();
    for (const raw of rawJobs) {
      for (const key of [normalizeJobLinkKey(raw.applyLink), normalizeJobLinkKey(raw.sourceUrl)].filter(Boolean)) seenLinks.add(key);
      const rc = roleCompanyKey(raw.role, raw.company || source.name);
      if (rc) seenRoleCompany.add(rc);
      if (raw.feedId !== undefined && raw.feedId !== null && raw.feedId !== '') seenFeedIds.add(String(raw.feedId));
    }

    for (const raw of rawJobs) {
      const applyLink = String(raw.applyLink || '').trim();
      if (!isUsableApplyLink(applyLink)) {
        totals.skippedLink += 1;
        continue;
      }
      if (!isEligibleLocation({
        location: raw.location,
        workplaceType: raw.workplaceType,
        isRemote: raw.isRemote,
        description: raw.description,
      })) {
        totals.skippedLocation += 1;
        continue;
      }
      totals.eligible += 1;
      base.eligible += 1;

      const classification = classificationsByPosting.get(raw);
      if (!classification.fresher) {
        totals.skippedFresher += 1;
        continue;
      }
      const itRole = itRolesByPosting.get(raw) || classifyItRole({ title: raw.role, description: raw.description });

      const record = buildJobRecord(raw, {
        source: { ...source, id: sourceId },
        now,
        classification,
        id: crypto.randomUUID(),
      });
      record.source = 'auto';
      record.itRole = itRole;
      record.ingestion = {
        ...record.ingestion,
        sourceId,
        provider: source.provider || '',
        confidence: classification.confidence,
        reason: classification.reason,
        itRoleFamily: itRole.family || '',
        firstSeenAt: nowIso,
        lastSeenAt: nowIso,
        misses: 0,
      };

      const existing = findExisting(record, sourceId);
      if (existing) {
        // Repair an old ATS-provider logo (or a missing one) with the employer logo.
        if ((!existing.logo || isAtsLogoUrl(existing.logo)) && record.logo) existing.logo = record.logo;
        base.duplicates += 1;
        totals.duplicates += 1;
        continue;
      }
      const queued = findQueued(record);
      if (queued) {
        const rejectedAt = new Date(queued.reviewedAt || 0).getTime();
        const rejectWindowMs = queued.autoRejected ? 7 * 86400000 : 23 * 3600000;
        const recentlyRejected = queued.status === 'rejected' && Number.isFinite(rejectedAt) && nowMs - rejectedAt < rejectWindowMs;
        if (queued.status === 'pending' || recentlyRejected || queued.status === 'approved') {
          base.duplicates += 1;
          totals.duplicates += 1;
          continue;
        }
        // Old rejected entries were pruned; anything left can be reconsidered.
      }

      if (canAutoPublish(classification, itRole)) {
        record.ingestion.status = 'published';
        record.ingestion.autoPublish = true;
        jobs.push(record);
        indexJob(record);
        base.published += 1;
        totals.published += 1;
      } else {
        record.ingestion.status = 'pending-review';
        record.ingestion.autoPublish = false;
        if (!itRole.isIt) {
          record.ingestion.queueReason = `non-it-role:${itRole.reason || 'unknown'}`;
          totals.queuedNonIt += 1;
        }
        const item = {
          id: `review_${crypto.randomUUID()}`,
          status: 'pending',
          sourceId,
          addedAt: nowIso,
          updatedAt: nowIso,
          itRole,
          job: record,
        };
        queue.items.push(item);
        indexQueue(item);
        base.queued += 1;
        totals.queued += 1;
      }
    }

    // Expire auto-published jobs from this source after two missed successful
    // board fetches. Failed fetches never count as a miss.
    const expiredIds = new Set();
    for (const job of jobs) {
      if (job.source !== 'auto' || job?.ingestion?.sourceId !== sourceId) continue;
      const feedId = ingestFeedId(job);
      const matched =
        (feedId && seenFeedIds.has(feedId))
        || jobLinkKeys(job).some((key) => seenLinks.has(key))
        || seenRoleCompany.has(jobRoleCompanyKey(job));
      if (matched) {
        if (job.ingestion.misses) {
          job.ingestion.misses = 0;
          job.ingestion.lastSeenAt = nowIso;
        }
        continue;
      }
      const misses = (Number(job.ingestion.misses) || 0) + 1;
      job.ingestion.misses = misses;
      job.ingestion.lastMissedAt = nowIso;
      if (misses >= MISS_LIMIT) {
        expiredIds.add(job.id);
      } else {
        base.missed += 1;
        totals.missed += 1;
      }
    }
    if (expiredIds.size) {
      for (let i = jobs.length - 1; i >= 0; i -= 1) {
        if (expiredIds.has(jobs[i].id)) jobs.splice(i, 1);
      }
      base.expired = expiredIds.size;
      totals.expired += expiredIds.size;
    }
    results.push(base);
  }

  queue.items = pruneReviewed(queue, nowMs);
  queue.updatedAt = nowIso;
  totals.pendingReview = queue.items.filter((item) => item.status === 'pending').length;
  totals.jobsTotal = jobs.length;
  return { jobs, queue, results, totals, nowIso };
}

let activeRun = null;

export function isCollectionRunning() {
  return Boolean(activeRun);
}

function parseSourceFilter(filter) {
  if (!filter) return null;
  const parts = Array.isArray(filter) ? filter : String(filter).split(',');
  return new Set(parts.map((part) => String(part).trim().toLowerCase()).filter(Boolean));
}

export function selectSources(sources, { sourceFilter = '', providers = '', limit = 0 } = {}) {
  const filters = parseSourceFilter(sourceFilter);
  const providerSet = parseSourceFilter(providers);
  let selected = sources.filter((source) => source.enabled !== false && providerSupported(source.provider));
  if (filters) {
    selected = selected.filter((source) => filters.has(String(source.id).toLowerCase()) || filters.has(String(source.token).toLowerCase()));
  }
  if (providerSet) {
    selected = selected.filter((source) => providerSet.has(String(source.provider).toLowerCase()));
  }
  const max = Number(limit) || 0;
  if (max > 0) selected = selected.slice(0, max);
  return selected;
}

function queueContainsJob(queue, job) {
  const links = new Set(jobLinkKeys(job));
  const rc = jobRoleCompanyKey(job);
  return queue.items.some((item) => {
    if (!item?.job) return false;
    if (jobLinkKeys(item.job).some((key) => links.has(key))) return true;
    return Boolean(rc) && jobRoleCompanyKey(item.job) === rc;
  });
}

function enqueueVerificationItem(queue, job, nowIso, status, reason) {
  if (status === 'pending' && queueContainsJob(queue, job)) return;
  const terminal = status !== 'pending';
  if (terminal && queueContainsJob(queue, job)) return;
  queue.items.push({
    id: `review_${crypto.randomUUID()}`,
    status,
    sourceId: job?.ingestion?.sourceId || '',
    addedAt: nowIso,
    updatedAt: nowIso,
    reviewedAt: terminal ? nowIso : undefined,
    reviewedBy: terminal ? 'verification-gate' : undefined,
    reviewReason: terminal ? String(reason || '').slice(0, 300) : undefined,
    autoRejected: terminal || undefined,
    itRole: job?.itRole || null,
    job: { ...job, verification: job?.verification || null },
  });
  queue.updatedAt = nowIso;
}

/**
 * Run the strict verification gate over published auto jobs.
 *
 * A job only keeps `ingestion.status === 'published'` when verification
 * returned VERIFIED with positive evidence. REVIEW_REQUIRED moves the job to
 * the admin review queue, and REJECTED / EXPIRED jobs are removed from the
 * public feed and recorded in the queue with the reason. The full evidence
 * object is stored on `job.verification` for the dashboard.
 */
export async function verifyPublishedJobs({
  ids = null,
  now = new Date(),
  limit = 80,
  concurrency = 4,
  verifyImpl = verifyJob,
} = {}) {
  const nowIso = new Date(now).toISOString();
  const jobs = readJobs();
  const queue = readReviewQueue();
  const wanted = ids ? new Set(ids) : null;
  const targets = jobs.filter((job) => job?.source === 'auto'
    && job?.ingestion?.status === 'published'
    && job?.ingestion?.provider !== 'manual'
    && (!wanted || wanted.has(job.id)))
    .slice(0, Math.max(1, Number(limit) || 80));
  const summary = { checked: 0, verified: 0, review: 0, rejected: 0, expired: 0, errors: 0 };
  if (!targets.length) return { ok: true, ...summary };
  summary.checked = targets.length;
  const outcomes = await mapWithConcurrency(targets, Math.max(1, Number(concurrency) || 4), (job) => verifyImpl(job, { now }));
  const removeIds = new Set();
  let queueChanged = false;

  outcomes.forEach((outcome, index) => {
    const job = targets[index];
    if (!outcome.ok) {
      summary.errors += 1;
      job.verification = {
        ...(job.verification || {}),
        verificationStatus: 'REVIEW_REQUIRED',
        verificationReason: `verifier-error:${String(outcome.error || 'unknown').slice(0, 120)}`,
        verifiedAt: nowIso,
        evidence: ['verifier-error'],
      };
      job.ingestion.status = 'pending-review';
      job.ingestion.verificationStatus = 'REVIEW_REQUIRED';
      removeIds.add(job.id);
      enqueueVerificationItem(queue, job, nowIso, 'pending', '');
      queueChanged = true;
      summary.review += 1;
      return;
    }
    const result = outcome.value || {};
    const status = String(result.verificationStatus || 'REVIEW_REQUIRED');
    job.verification = result;
    job.ingestion.verificationStatus = status;
    if (status === 'VERIFIED') {
      job.ingestion.status = 'published';
      job.ingestion.verifiedAt = result.verifiedAt || nowIso;
      summary.verified += 1;
      return;
    }
    queueChanged = true;
    if (status === 'REVIEW_REQUIRED') {
      job.ingestion.status = 'pending-review';
      job.ingestion.verificationReason = result.verificationReason || '';
      removeIds.add(job.id);
      enqueueVerificationItem(queue, job, nowIso, 'pending', '');
      summary.review += 1;
      return;
    }
    const expired = status === 'EXPIRED';
    job.ingestion.status = expired ? 'expired' : 'rejected';
    job.ingestion.verificationReason = result.verificationReason || '';
    removeIds.add(job.id);
    enqueueVerificationItem(queue, job, nowIso, 'rejected', result.verificationReason || status.toLowerCase());
    if (expired) summary.expired += 1; else summary.rejected += 1;
  });

  const nextJobs = removeIds.size ? jobs.filter((job) => !removeIds.has(job.id)) : jobs;
  writeJobs(nextJobs);
  if (queueChanged) {
    writeJsonAtomic(reviewQueuePath(), {
      version: 1,
      updatedAt: nowIso,
      items: pruneReviewed(queue, new Date(nowIso).getTime()),
    });
  }
  return { ok: true, ...summary };
}

export async function runCollection(options = {}) {
  const {
    dryRun = false,
    sourceFilter = '',
    providers = '',
    limit = 0,
    concurrency = DEFAULT_CONCURRENCY,
    now = new Date(),
    fetchImpl = fetch,
    timeoutMs,
    retries,
    verify = false,
    verifyLimit = 80,
    verifyConcurrency = 4,
    verifyImpl = verifyJob,
  } = options;

  if (activeRun) {
    return { ok: false, skipped: true, reason: 'collection-already-running', totals: null };
  }
  activeRun = (async () => {
    const startedAt = new Date().toISOString();
    const startedMs = Date.now();
    const registry = loadSources(options.sourcesFile || sourcesFilePath());
    const selected = options.sources && Array.isArray(options.sources)
      ? options.sources
      : selectSources(registry, { sourceFilter, providers, limit });

    const fetchOptions = {};
    if (Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0) fetchOptions.timeoutMs = Number(timeoutMs);
    if (Number.isFinite(Number(retries)) && Number(retries) >= 0) fetchOptions.retries = Number(retries);
    fetchOptions.fetchImpl = fetchImpl;

    const sourceResults = new Array(selected.length);
    let cursor = 0;
    const workerCount = Math.min(Math.max(1, Number(concurrency) || 1), Math.max(1, selected.length));
    const workers = Array.from({ length: workerCount }, async () => {
      while (cursor < selected.length) {
        const index = cursor;
        cursor += 1;
        const source = selected[index];
        const sourceStarted = Date.now();
        try {
          const jobs = await fetchSourceJobs(source, fetchOptions);
          sourceResults[index] = {
            source,
            ok: true,
            jobs: Array.isArray(jobs) ? jobs.slice(0, MAX_FETCHED_PER_SOURCE) : [],
            durationMs: Date.now() - sourceStarted,
          };
        } catch (error) {
          sourceResults[index] = {
            source,
            ok: false,
            jobs: [],
            error: error?.message || 'Fetch failed',
            durationMs: Date.now() - sourceStarted,
          };
        }
      }
    });
    await Promise.all(workers);

    const existingBefore = readJobs();
    const beforeIds = new Set(existingBefore.map((job) => job?.id).filter(Boolean));
    const merged = mergeCollection({
      existingJobs: existingBefore,
      reviewQueue: readReviewQueue(),
      sourceResults: sourceResults.filter(Boolean),
      now,
    });

    const finishedAt = new Date().toISOString();
    const summary = {
      ok: true,
      dryRun: Boolean(dryRun),
      startedAt,
      finishedAt,
      durationMs: Date.now() - startedMs,
      selectedSources: selected.length,
      totals: merged.totals,
      sources: merged.results,
    };

    if (!dryRun) {
      writeJobs(merged.jobs);
      writeJsonAtomic(reviewQueuePath(), merged.queue);

      if (verify) {
        const newIds = merged.jobs
          .filter((job) => job?.source === 'auto' && job.id && !beforeIds.has(job.id) && job?.ingestion?.status === 'published')
          .map((job) => job.id);
        summary.verification = newIds.length
          ? await verifyPublishedJobs({ ids: newIds, now, limit: verifyLimit, concurrency: verifyConcurrency, verifyImpl })
          : { ok: true, checked: 0, verified: 0, review: 0, rejected: 0, expired: 0, errors: 0 };
      }

      const state = readFeedState();
      const nextSources = { ...state.sources };
      for (const result of merged.results) {
        const previous = nextSources[result.id] || {};
        if (result.ok) {
          nextSources[result.id] = {
            lastRunAt: finishedAt,
            lastSuccessAt: finishedAt,
            lastError: '',
            lastCount: result.fetched,
            consecutiveFailures: 0,
          };
        } else {
          nextSources[result.id] = {
            ...previous,
            lastRunAt: finishedAt,
            lastError: result.error,
            consecutiveFailures: (Number(previous.consecutiveFailures) || 0) + 1,
          };
        }
      }
      // Drop state entries for sources removed from the registry. Sources
      // passed directly in options remain valid even if the registry is empty.
      const registryIds = new Set([...registry.map((source) => source.id), ...selected.map((source) => source.id)]);
      for (const id of Object.keys(nextSources)) {
        if (!registryIds.has(id)) delete nextSources[id];
      }
      const history = [
        ...state.history,
        {
          at: finishedAt,
          dryRun: false,
          selectedSources: selected.length,
          totals: merged.totals,
          failedSources: merged.results.filter((result) => !result.ok).map((result) => ({ id: result.id, error: result.error })),
        },
      ].slice(-30);
      writeJsonAtomic(statePath(), {
        version: 1,
        updatedAt: finishedAt,
        lastRun: { ...summary, limit: selected.length, sourceFilter: sourceFilter || '' },
        sources: nextSources,
        history,
      });
    }

    return summary;
  })();

  try {
    return await activeRun;
  } finally {
    activeRun = null;
  }
}

/* ------------------------------------------------------------------ */
/* Review queue                                                        */
/* ------------------------------------------------------------------ */

export function listReviewQueue({ status = 'pending', limit = 100 } = {}) {
  const queue = readReviewQueue();
  queue.items = filterStoredFeed([], queue.items).items;
  let items = queue.items;
  if (status && status !== 'all') items = items.filter((item) => item.status === status);
  const max = Math.max(1, Math.min(500, Number(limit) || 100));
  return {
    updatedAt: queue.updatedAt || '',
    counts: {
      pending: queue.items.filter((item) => item.status === 'pending').length,
      approved: queue.items.filter((item) => item.status === 'approved').length,
      rejected: queue.items.filter((item) => item.status === 'rejected').length,
    },
    items: items.slice(0, max),
  };
}

export function approveReviewItem(id, { reviewer = 'admin', now = new Date() } = {}) {
  const queue = readReviewQueue();
  const item = queue.items.find((entry) => entry.id === id);
  if (!item) return { ok: false, status: 404, error: 'Review item not found.' };
  if (item.status === 'approved') return { ok: true, already: true, item, jobId: item.jobId || item.job?.id };
  if (item.status !== 'pending') return { ok: false, status: 409, error: `Review item is already ${item.status}.` };
  if (!classifyJobRecord(item.job).fresher) return { ok: false, status: 409, error: 'This posting does not meet the fresher-only policy.' };

  const jobs = readJobs();
  const job = { ...(item.job || {}) };
  const existing = jobs.find((candidate) => {
    const links = new Set(jobLinkKeys(candidate));
    if (jobLinkKeys(job).some((key) => links.has(key))) return true;
    return roleCompanyKey(candidate.role, candidate.company) === jobRoleCompanyKey(job);
  });
  const nowIso = new Date(now).toISOString();
  let jobId = existing?.id || job.id || crypto.randomUUID();
  if (!existing) {
    job.id = jobId;
    job.source = 'auto';
    job.postedAt = job.postedAt || nowIso;
    job.itRole = job.itRole || classifyItRecord(job);
    job.ingestion = {
      ...(job.ingestion || {}),
      status: 'published',
      autoPublish: false,
      reviewedAt: nowIso,
      reviewedBy: reviewer,
      publishedAt: nowIso,
      firstSeenAt: job.ingestion?.firstSeenAt || item.addedAt || nowIso,
      lastSeenAt: nowIso,
      misses: 0,
    };
    jobs.push(job);
    writeJobs(jobs);
  } else {
    jobId = existing.id;
  }

  item.status = 'approved';
  item.reviewedAt = nowIso;
  item.reviewedBy = reviewer;
  item.jobId = jobId;
  item.updatedAt = nowIso;
  queue.updatedAt = nowIso;
  writeJsonAtomic(reviewQueuePath(), {
    version: 1,
    updatedAt: nowIso,
    items: pruneReviewed(queue, new Date(nowIso).getTime()),
  });
  return { ok: true, jobId, already: false };
}

export function approveAllReviewItems({ reviewer = 'admin', now = new Date() } = {}) {
  const queue = readReviewQueue();
  const checked = filterStoredFeed([], queue.items);
  queue.items = checked.items;
  const pending = queue.items.filter((entry) => entry.status === 'pending');
  if (!pending.length) {
    if (checked.queueRemoved) writeJsonAtomic(reviewQueuePath(), { ...queue, updatedAt: new Date(now).toISOString() });
    return { ok: true, approved: 0, alreadyPublished: 0, failed: 0, totalPending: 0, jobIds: [], errors: [] };
  }
  const jobs = readJobs();
  const nowIso = new Date(now).toISOString();
  let approved = 0;
  let alreadyPublished = 0;
  let failed = 0;
  const jobIds = [];
  const errors = [];

  for (const item of pending) {
    try {
      const job = { ...(item.job || {}) };
      const existing = jobs.find((candidate) => {
        const links = new Set(jobLinkKeys(candidate));
        if (jobLinkKeys(job).some((key) => links.has(key))) return true;
        return roleCompanyKey(candidate.role, candidate.company) === jobRoleCompanyKey(job);
      });
      let jobId = existing?.id || job.id || crypto.randomUUID();
      if (!existing) {
        job.id = jobId;
        job.source = 'auto';
        job.postedAt = job.postedAt || nowIso;
        job.itRole = job.itRole || classifyItRecord(job);
        job.ingestion = {
          ...(job.ingestion || {}),
          status: 'published',
          autoPublish: false,
          reviewedAt: nowIso,
          reviewedBy: reviewer,
          publishedAt: nowIso,
          firstSeenAt: job.ingestion?.firstSeenAt || item.addedAt || nowIso,
          lastSeenAt: nowIso,
          misses: 0,
        };
        jobs.push(job);
        approved += 1;
      } else {
        jobId = existing.id;
        alreadyPublished += 1;
      }
      item.status = 'approved';
      item.reviewedAt = nowIso;
      item.reviewedBy = reviewer;
      item.jobId = jobId;
      item.updatedAt = nowIso;
      jobIds.push(jobId);
    } catch (error) {
      failed += 1;
      if (errors.length < 5) errors.push(String(error?.message || 'Approval failed').slice(0, 200));
    }
  }

  if (approved > 0) writeJobs(jobs);
  queue.updatedAt = nowIso;
  writeJsonAtomic(reviewQueuePath(), {
    version: 1,
    updatedAt: nowIso,
    items: pruneReviewed(queue, new Date(nowIso).getTime()),
  });
  return {
    ok: failed === 0,
    approved,
    alreadyPublished,
    failed,
    totalPending: pending.length,
    jobIds,
    errors,
  };
}

export function rejectReviewItem(id, { reviewer = 'admin', reason = '' } = {}) {
  const queue = readReviewQueue();
  const item = queue.items.find((entry) => entry.id === id);
  if (!item) return { ok: false, status: 404, error: 'Review item not found.' };
  if (item.status === 'rejected') return { ok: true, already: true, item };
  if (item.status !== 'pending') return { ok: false, status: 409, error: `Review item is already ${item.status}.` };
  const nowIso = new Date().toISOString();
  item.status = 'rejected';
  item.reviewedAt = nowIso;
  item.reviewedBy = reviewer;
  item.reviewReason = String(reason || '').slice(0, 300);
  item.updatedAt = nowIso;
  if (item.job?.ingestion) item.job.ingestion.status = 'rejected';
  queue.updatedAt = nowIso;
  writeJsonAtomic(reviewQueuePath(), {
    version: 1,
    updatedAt: nowIso,
    items: pruneReviewed(queue, new Date(nowIso).getTime()),
  });
  return { ok: true };
}

export function getFeedStatus() {
  const sources = loadSources();
  const state = readFeedState();
  const queue = readReviewQueue();
  const checked = filterStoredFeed(readJobs(), queue.items);
  const jobs = checked.jobs;
  queue.items = checked.items;
  return {
    sources: {
      total: sources.length,
      enabled: sources.filter((source) => source.enabled !== false).length,
      byProvider: sources.reduce((acc, source) => {
        if (source.enabled !== false) acc[source.provider] = (acc[source.provider] || 0) + 1;
        return acc;
      }, {}),
    },
    jobs: {
      total: jobs.length,
      auto: jobs.filter((job) => job.source === 'auto').length,
    },
    review: {
      pending: queue.items.filter((item) => item.status === 'pending').length,
      approved: queue.items.filter((item) => item.status === 'approved').length,
      rejected: queue.items.filter((item) => item.status === 'rejected').length,
    },
    running: isCollectionRunning(),
    lastRun: state.lastRun,
    sourceHealth: state.sources,
    history: state.history,
  };
}
