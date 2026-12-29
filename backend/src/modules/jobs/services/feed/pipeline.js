/**
 * Daily discovery pipeline.
 *
 * One run pulls together every stage of the verified job engine inside a time
 * budget:
 *
 *   health -> company discovery -> registry recheck -> ATS collection
 *          -> custom career-page crawl -> strict verification -> re-verify
 *          -> expiry -> report
 *
 * The existing collector still owns ATS fetching, normalisation, the fresher +
 * IT gates, dedupe and miss-based expiry. This module adds the registry-driven
 * sources, custom portals, verification pass, budget control and reporting.
 * Each stage records whether it ran, why it was skipped, and how long it took.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  feedDir,
  readFeedState,
  readReviewQueue,
  runCollection,
  selectSources,
  loadSources,
  verifyPublishedJobs,
  mergeCollection,
  isCollectionRunning,
} from './collector.js';
import { readJobs, writeJobs } from '../jobs-store.js';
import { readRegistry, writeRegistry, registryStats, ATS_PROVIDER_KEYS } from './company-registry.js';
import { seedCompanyCandidates, runCompanyDiscovery, recheckRegistry, searchProviderStatus } from './discovery.js';
import { crawlCareerPortal } from './extractor.js';
import { verifyJob, mapWithConcurrency } from './verifier.js';
import { providerStatus, UNSUPPORTED_PROVIDERS } from './providers.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..', '..');
const DEFAULT_BUDGET_MS = Math.max(60_000, Number(process.env.JOB_DISCOVERY_BUDGET_MS) || 25 * 60 * 1000);

const pipelineStatePath = () => path.join(feedDir(), 'pipeline-state.json');
const pipelineReportPath = () => path.join(feedDir(), 'pipeline-report.json');
const reviewQueuePath = () => path.join(feedDir(), 'review-queue.json');

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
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

export function readPipelineState() {
  const raw = readJson(pipelineStatePath(), {});
  return raw && typeof raw === 'object' ? raw : {};
}

export function readPipelineReport() {
  const raw = readJson(pipelineReportPath(), null);
  return raw && typeof raw === 'object' ? raw : null;
}

function buildAtsSourceList() {
  const sources = loadSources();
  const byId = new Map(sources.map((source) => [source.id, source]));
  for (const entry of readRegistry().companies) {
    if (!entry || entry.enabled === false) continue;
    if (entry.verificationStatus !== 'VERIFIED') continue;
    const provider = String(entry.atsProvider || '').toLowerCase();
    const token = String(entry.atsIdentifier || '').trim();
    if (!provider || provider === 'custom' || !ATS_PROVIDER_KEYS.includes(provider) || !token) continue;
    const id = `${provider}:${token}`;
    if (byId.has(id)) continue;
    byId.set(id, { id, provider, token, name: entry.companyName || token, enabled: true });
  }
  return [...byId.values()];
}

function registryCustomPortals() {
  return readRegistry().companies.filter((entry) => entry
    && entry.enabled !== false
    && entry.verificationStatus === 'VERIFIED'
    && (!entry.atsProvider || String(entry.atsProvider).toLowerCase() === 'custom')
    && entry.careerPageUrl);
}

function healthSnapshot() {
  const state = readFeedState();
  const sources = loadSources();
  const byProvider = {};
  for (const source of sources) byProvider[source.provider] = (byProvider[source.provider] || 0) + 1;
  let failing = 0;
  for (const entry of Object.values(state.sources || {})) {
    if ((Number(entry?.consecutiveFailures) || 0) >= 3) failing += 1;
  }
  const providers = Object.keys(byProvider).map((provider) => providerStatus(provider));
  return {
    sourcesTotal: sources.length,
    sourcesEnabled: sources.filter((source) => source.enabled !== false).length,
    sourcesByProvider: byProvider,
    failingSources: failing,
    providers,
    unsupportedProviders: Object.keys(UNSUPPORTED_PROVIDERS),
    lastCollectionAt: state.lastRun?.finishedAt || '',
    running: isCollectionRunning(),
  };
}

/**
 * Run the full daily pipeline.
 */
export async function runDiscoveryPipeline(options = {}) {
  const {
    now = new Date(),
    dryRun = false,
    fetchImpl = fetch,
    verifyImpl = verifyJob,
    searchImpl = null,
    renderHtml = null,
    budgetMs = DEFAULT_BUDGET_MS,
    enableAts = null,
    enableDiscovery = String(process.env.JOB_DISCOVERY_ENABLED ?? 'true').toLowerCase() !== 'false',
    enableRegistryRecheck = String(process.env.JOB_REGISTRY_RECHECK_ENABLED ?? 'true').toLowerCase() !== 'false',
    enableCustomCrawl = String(process.env.JOB_CUSTOM_CRAWL_ENABLED ?? 'true').toLowerCase() !== 'false',
    enableReverify = String(process.env.JOB_REVERIFY_ENABLED ?? 'true').toLowerCase() !== 'false',
    discoveryLimit = Math.max(0, Number(process.env.JOB_DISCOVERY_LIMIT) || 12),
    discoveryConcurrency = 3,
    registryRecheckLimit = Math.max(0, Number(process.env.JOB_REGISTRY_RECHECK_LIMIT) || 10),
    customLimit = Math.max(0, Number(process.env.JOB_CUSTOM_CRAWL_LIMIT) || 20),
    crawlConcurrency = 3,
    reverifyLimit = Math.max(0, Number(process.env.JOB_REVERIFY_LIMIT) || 60),
    reverifyStaleHours = Math.max(1, Number(process.env.JOB_REVERIFY_STALE_HOURS) || 24),
    verifyConcurrency = 4,
    concurrency = Math.max(1, Math.min(12, Number(process.env.JOB_FEED_CONCURRENCY) || 4)),
    sourceFilter = '',
    providers = '',
    limit = 0,
    log = () => {},
  } = options;

  const startedMs = Date.now();
  const startedAt = new Date(now).toISOString();
  const remaining = () => budgetMs - (Date.now() - startedMs);
  const stages = [];
  const stateBefore = readPipelineState();
  const nextOffsets = {
    discoveryOffset: Number(stateBefore.discoveryOffset) || 0,
    customOffset: Number(stateBefore.customOffset) || 0,
  };

  const runStage = async (name, fn) => {
    const stageStarted = Date.now();
    if (remaining() <= 1500) {
      const skipped = { stage: name, ok: true, skipped: true, reason: 'time-budget-exhausted', durationMs: 0 };
      stages.push(skipped);
      log(`[pipeline] ${name}: skipped (time budget)`);
      return skipped;
    }
    try {
      const detail = await fn();
      const stage = { stage: name, ok: detail?.ok !== false, durationMs: Date.now() - stageStarted, ...detail };
      stages.push(stage);
      log(`[pipeline] ${name}: ${stage.ok ? 'ok' : 'failed'} (${stage.durationMs}ms)`);
      return stage;
    } catch (error) {
      const stage = {
        stage: name,
        ok: false,
        error: String(error?.message || error).slice(0, 300),
        durationMs: Date.now() - stageStarted,
      };
      stages.push(stage);
      log(`[pipeline] ${name}: error ${stage.error}`);
      return stage;
    }
  };

  // 1. Health
  let health = null;
  await runStage('health', async () => {
    health = healthSnapshot();
    return { ok: true, ...health };
  });

  // 2. Company discovery (bounded, resumable by offset)
  if (enableDiscovery && !dryRun) {
    await runStage('discovery', async () => {
      const pool = seedCompanyCandidates();
      let offset = nextOffsets.discoveryOffset;
      if (offset >= pool.length) offset = 0;
      const windowSize = Math.max(discoveryLimit * 8, 80);
      const window = pool.slice(offset, offset + windowSize);
      const status = searchProviderStatus();
      const searchConfigured = status.some((provider) => provider.configured);
      if (!window.length) return { ok: true, attempted: 0, verified: 0, candidatesTotal: pool.length, searchConfigured, searchProviders: status };
      const summary = await runCompanyDiscovery({
        candidates: window,
        limit: discoveryLimit,
        concurrency: discoveryConcurrency,
        fetchImpl,
        searchImpl: searchConfigured ? searchImpl : null,
      });
      const nextOffset = offset + window.length;
      nextOffsets.discoveryOffset = nextOffset >= pool.length ? 0 : nextOffset;
      return { ...summary, searchConfigured, searchProviders: status };
    });
  } else {
    stages.push({ stage: 'discovery', ok: true, skipped: true, reason: dryRun ? 'dry-run' : 'disabled', durationMs: 0 });
  }

  // 3. Registry recheck
  if (enableRegistryRecheck && !dryRun) {
    await runStage('registry-recheck', async () => {
      const result = await recheckRegistry({
        limit: registryRecheckLimit,
        fetchImpl,
        now,
      });
      return { ok: true, checked: result.checked, verified: (result.results || []).filter((entry) => entry.status === 'VERIFIED').length };
    });
  } else {
    stages.push({ stage: 'registry-recheck', ok: true, skipped: true, reason: dryRun ? 'dry-run' : 'disabled', durationMs: 0 });
  }

  // 4. ATS collection (existing providers + verified registry ATS entries)
  let ats = null;
  if (enableAts !== null ? enableAts : enableAtsStage()) {
    await runStage('ats-collection', async () => {
      const combined = buildAtsSourceList();
      const selected = selectSources(combined, { sourceFilter, providers, limit });
      if (!selected.length) return { ok: true, selectedSources: 0, totals: null };
      const result = await runCollection({
        sources: selected,
        dryRun,
        now,
        fetchImpl,
        verify: true,
        verifyLimit: reverifyLimit || 80,
        verifyConcurrency,
        verifyImpl,
        concurrency,
      });
      ats = result;
      if (result.skipped) return { ok: false, skipped: true, reason: result.reason || 'collection-already-running' };
      return {
        ok: Boolean(result.ok),
        dryRun: Boolean(result.dryRun),
        selectedSources: result.selectedSources,
        durationMs: result.durationMs,
        totals: result.totals,
        verification: result.verification || null,
        failedSources: (result.sources || []).filter((source) => !source.ok).slice(0, 10).map((source) => ({ id: source.id, error: source.error })),
      };
    });
  } else {
    stages.push({ stage: 'ats-collection', ok: true, skipped: true, reason: 'disabled', durationMs: 0 });
  }

  // 5. Custom career-page crawl (verified custom portals in the registry)
  const customStage = await runStage('custom-careers', async () => {
    if (!enableCustomCrawl) return { ok: true, skipped: true, reason: 'disabled', portalsChecked: 0, jobsFound: 0 };
    const portals = registryCustomPortals();
    if (!portals.length) return { ok: true, portalsChecked: 0, jobsFound: 0 };
    let offset = nextOffsets.customOffset;
    if (offset >= portals.length) offset = 0;
    const slice = portals.slice(offset, offset + Math.max(1, customLimit || 20));
    const crawlResults = [];
    for (const entry of slice) {
      if (remaining() <= 1500) break;
      try {
        const crawl = await crawlCareerPortal({
          careerPageUrl: entry.careerPageUrl,
          companyName: entry.companyName,
          fetchImpl,
          renderHtml,
          maxJobs: 80,
          maxDetailPages: 25,
          concurrency: crawlConcurrency,
        });
        crawlResults.push({ entry, crawl });
      } catch (error) {
        crawlResults.push({ entry, crawl: { ok: false, error: String(error?.message || error).slice(0, 160), jobs: [] } });
      }
    }
    const nextOffset = offset + slice.length;
    nextOffsets.customOffset = nextOffset >= portals.length ? 0 : nextOffset;

    const portalsReport = crawlResults.map(({ entry, crawl }) => ({
      companyId: entry.companyId,
      companyName: entry.companyName,
      careerPageUrl: entry.careerPageUrl,
      ok: Boolean(crawl.ok),
      method: crawl.method || '',
      jobs: Array.isArray(crawl.jobs) ? crawl.jobs.length : 0,
      pagesFetched: crawl.pagesFetched || 0,
      error: crawl.error || '',
    }));

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        portalsChecked: crawlResults.length,
        jobsFound: portalsReport.reduce((total, portal) => total + portal.jobs, 0),
        portals: portalsReport,
      };
    }

    const sourceResults = crawlResults.map(({ entry, crawl }) => ({
      source: {
        id: `custom:${entry.companyId}`,
        provider: 'custom',
        token: entry.companyId,
        name: entry.companyName,
        enabled: true,
      },
      ok: Boolean(crawl.ok),
      jobs: Array.isArray(crawl.jobs) ? crawl.jobs : [],
      error: crawl.ok ? '' : (crawl.error || 'crawl-failed'),
    }));

    let mergedTotals = null;
    let verification = null;
    if (sourceResults.length) {
      const beforeIds = new Set(readJobs().map((job) => job?.id).filter(Boolean));
      const merged = mergeCollection({
        existingJobs: readJobs(),
        reviewQueue: readReviewQueue(),
        sourceResults,
        now,
      });
      writeJobs(merged.jobs);
      writeJsonAtomic(reviewQueuePath(), merged.queue);
      const newPublishedIds = merged.jobs
        .filter((job) => job?.source === 'auto' && job.id && !beforeIds.has(job.id) && job?.ingestion?.status === 'published')
        .map((job) => job.id);
      mergedTotals = merged.totals;
      if (newPublishedIds.length) {
        verification = await verifyPublishedJobs({
          ids: newPublishedIds,
          now,
          limit: Math.max(newPublishedIds.length, 1),
          concurrency: verifyConcurrency,
          verifyImpl,
        });
      }
      // Record successful portal runs on the registry.
      const registry = readRegistry();
      const nowIso = new Date(now).toISOString();
      for (const { entry, crawl } of crawlResults) {
        const stored = registry.companies.find((candidate) => candidate.companyId === entry.companyId);
        if (!stored) continue;
        stored.lastCheckedAt = nowIso;
        if (crawl.ok) {
          stored.lastSuccessfulRun = nowIso;
          stored.failureCount = 0;
        } else {
          stored.failureCount = (Number(stored.failureCount) || 0) + 1;
        }
      }
      writeRegistry(registry);
    }
    return {
      ok: true,
      portalsChecked: crawlResults.length,
      jobsFound: portalsReport.reduce((total, portal) => total + portal.jobs, 0),
      portals: portalsReport,
      totals: mergedTotals,
      verification,
    };
  });

  // 6. Re-verify existing published jobs (stale ones only)
  if (enableReverify && !dryRun) {
    await runStage('reverify', async () => {
      const nowMs = new Date(now).getTime();
      const staleMs = reverifyStaleHours * 3600000;
      const jobs = readJobs();
      const targets = jobs.filter((job) => {
        if (job?.source !== 'auto' || job?.ingestion?.status !== 'published') return false;
        const verifiedAt = new Date(job?.ingestion?.verifiedAt || job?.verification?.verifiedAt || 0).getTime();
        return !Number.isFinite(verifiedAt) || !verifiedAt || nowMs - verifiedAt >= staleMs;
      }).slice(0, Math.max(1, reverifyLimit));
      if (!targets.length) return { ok: true, checked: 0, verified: 0, review: 0, rejected: 0, expired: 0, errors: 0 };
      const result = await verifyPublishedJobs({
        ids: new Set(targets.map((job) => job.id)),
        now,
        limit: targets.length,
        concurrency: verifyConcurrency,
        verifyImpl,
      });
      return { ...result, ok: true };
    });
  } else {
    stages.push({ stage: 'reverify', ok: true, skipped: true, reason: dryRun ? 'dry-run' : 'disabled', durationMs: 0 });
  }

  // 7. Report
  const jobsAfter = readJobs();
  const verificationCounts = {};
  for (const job of jobsAfter) {
    if (job?.source !== 'auto') continue;
    const status = job?.verification?.verificationStatus || 'UNVERIFIED';
    verificationCounts[status] = (verificationCounts[status] || 0) + 1;
  }
  const report = {
    ok: stages.every((stage) => stage.ok !== false),
    dryRun: Boolean(dryRun),
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - startedMs,
    budgetMs,
    stoppedByBudget: remaining() <= 1500,
    stages,
    health: health || healthSnapshot(),
    ats: ats ? {
      selectedSources: ats.selectedSources || 0,
      totals: ats.totals || null,
      verification: ats.verification || null,
    } : null,
    custom: customStage ? {
      portalsChecked: customStage.portalsChecked || 0,
      jobsFound: customStage.jobsFound || 0,
      totals: customStage.totals || null,
      verification: customStage.verification || null,
    } : null,
    registry: registryStats(),
    jobs: {
      total: jobsAfter.length,
      auto: jobsAfter.filter((job) => job?.source === 'auto').length,
      verification: verificationCounts,
      pendingReview: readReviewQueue().items.filter((item) => item.status === 'pending').length,
    },
    search: searchProviderStatus(),
  };

  if (!dryRun) {
    writeJsonAtomic(pipelineReportPath(), report);
    const state = readPipelineState();
    const history = [
      ...(Array.isArray(state.history) ? state.history : []),
      {
        at: report.finishedAt,
        ok: report.ok,
        durationMs: report.durationMs,
        stoppedByBudget: report.stoppedByBudget,
        totals: ats?.totals || null,
        verification: ats?.verification || null,
        customJobs: report.custom?.jobsFound || 0,
        jobsTotal: report.jobs.total,
      },
    ].slice(-30);
    writeJsonAtomic(pipelineStatePath(), {
      version: 1,
      updatedAt: report.finishedAt,
      discoveryOffset: nextOffsets.discoveryOffset,
      customOffset: nextOffsets.customOffset,
      lastRun: report,
      history,
    });
  }

  return report;
}

function enableAtsStage() {
  return String(process.env.JOB_ATS_STAGE_ENABLED ?? 'true').toLowerCase() !== 'false';
}

/** Default on/off for the daily pipeline in the scheduler. */
export function isPipelineEnabled() {
  return String(process.env.JOB_DISCOVERY_PIPELINE_ENABLED ?? 'true').toLowerCase() !== 'false';
}
