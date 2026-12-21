/**
 * In-process background jobs for long-running admin actions.
 *
 * Cloudflare (and most proxies) cut an HTTP request off at ~100 seconds with
 * a 524. The full discovery pipeline, a whole-feed collection, a discovery
 * batch and a bulk re-verification all legitimately take longer than that, so
 * the admin routes start them here, answer immediately with a job record, and
 * the admin page polls `GET /api/admin/job-feed/jobs/:key` until it finishes.
 *
 * State is process-local (the server runs as one Node process). A restart
 * loses a running job's status; the poll endpoint then honestly reports 404
 * instead of pretending the job is still alive.
 */

const MAX_JOBS = 50;
const jobs = new Map();

function nowIso() {
  return new Date().toISOString();
}

function view(job, { includeResult = false } = {}) {
  if (!job) return null;
  const startedMs = new Date(job.startedAt).getTime();
  const finishedMs = job.finishedAt ? new Date(job.finishedAt).getTime() : 0;
  const out = {
    key: job.key,
    label: job.label,
    running: job.running,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    durationMs: finishedMs ? Math.max(0, finishedMs - startedMs) : (job.running ? Math.max(0, Date.now() - startedMs) : 0),
    ok: job.ok,
    error: job.error,
    meta: job.meta || {},
    progress: job.progress || null,
  };
  if (includeResult) out.result = job.result ?? null;
  return out;
}

/**
 * Start `worker` in the background under `key`. Refuses to start a second copy
 * while one with the same key is still running.
 */
export function startBackgroundJob(key, label, worker, { meta = {} } = {}) {
  const id = String(key || '').trim();
  if (!id) return { ok: false, error: 'Job key is required.' };
  const existing = jobs.get(id);
  if (existing?.running) {
    return {
      ok: false,
      running: true,
      conflict: true,
      error: `${label || existing.label || 'This job'} is already running.`,
      job: view(existing),
    };
  }
  const job = {
    key: id,
    label: String(label || id),
    running: true,
    startedAt: nowIso(),
    finishedAt: '',
    ok: null,
    error: '',
    meta,
    progress: null,
    result: null,
  };
  jobs.set(id, job);
  if (jobs.size > MAX_JOBS) {
    for (const [candidateKey, candidate] of jobs) {
      if (jobs.size <= MAX_JOBS) break;
      if (candidateKey !== id && !candidate.running) jobs.delete(candidateKey);
    }
  }
  Promise.resolve()
    .then(worker)
    .then((result) => {
      job.running = false;
      job.finishedAt = nowIso();
      job.ok = result?.ok !== false;
      job.result = result ?? null;
      if (result?.ok === false && result?.error) job.error = String(result.error).slice(0, 500);
    })
    .catch((error) => {
      job.running = false;
      job.finishedAt = nowIso();
      job.ok = false;
      job.error = String(error?.message || error || 'Background job failed.').slice(0, 500);
    });
  return { ok: true, started: true, job: view(job) };
}

/**
 * Report human-readable progress for a running job. Long tailoring runs can
 * take minutes on slow gateways, so the dashboard can show the current stage
 * instead of an opaque spinner.
 */
export function updateBackgroundJob(key, progress) {
  const job = jobs.get(String(key || ''));
  if (!job || !job.running) return null;
  if (!progress) {
    job.progress = null;
    return view(job);
  }
  const stage = typeof progress === 'string'
    ? progress
    : String(progress?.stage || '');
  const percentRaw = typeof progress === 'object' ? Number(progress?.percent) : NaN;
  job.progress = {
    stage,
    percent: Number.isFinite(percentRaw) ? Math.max(0, Math.min(100, Math.round(percentRaw))) : null,
    updatedAt: nowIso(),
  };
  return view(job);
}

/** Latest state of one job, including its full result. */
export function getBackgroundJob(key) {
  const job = jobs.get(String(key || ''));
  if (!job) return null;
  return view(job, { includeResult: true });
}

/** Summary list (no results) for the admin overview. */
export function listBackgroundJobs() {
  return [...jobs.values()].map((job) => view(job));
}

export function isBackgroundJobRunning(key) {
  return Boolean(jobs.get(String(key || ''))?.running);
}

/** Tests only. */
export function resetBackgroundJobs() {
  jobs.clear();
}
