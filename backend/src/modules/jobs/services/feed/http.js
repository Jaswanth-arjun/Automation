/**
 * Shared HTTP layer for the job discovery pipeline.
 *
 * Every outbound request goes through here so the crawler can never hammer a
 * host: one limiter per hostname, one circuit breaker per hostname, and a
 * single place that knows how to time out and retry. Nothing in this module
 * touches the filesystem, so it is cheap to unit test with a fake fetch.
 */

const USER_AGENT = 'HamzoohJobFeed/1.0 (+https://hamzooh.com; fresher-jobs)';
const DEFAULT_TIMEOUT_MS = Math.max(3000, Number(process.env.JOB_FETCH_TIMEOUT_MS) || 20000);
const DEFAULT_RETRIES = Math.max(0, Math.min(3, Number(process.env.JOB_FETCH_RETRIES ?? 1)));
const DEFAULT_HOST_DELAY_MS = Math.max(0, Number(process.env.JOB_HOST_DELAY_MS) || 900);
const DEFAULT_HOST_CONCURRENCY = Math.max(1, Number(process.env.JOB_HOST_CONCURRENCY) || 2);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function retryableStatus(status) {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

export function hostOf(url) {
  try {
    return new URL(String(url)).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/* ------------------------------------------------------------------ */
/* Per-host pacing                                                     */
/* ------------------------------------------------------------------ */

const hostState = new Map();

function hostEntry(host) {
  let entry = hostState.get(host);
  if (!entry) {
    entry = {
      active: 0,
      queue: [],
      lastStartedAt: 0,
      consecutiveFailures: 0,
      openUntil: 0,
    };
    hostState.set(host, entry);
  }
  return entry;
}

/** Reset all pacing state. Tests call this between cases. */
export function resetHostState() {
  hostState.clear();
}

function pumpHost(host) {
  const entry = hostEntry(host);
  while (entry.active < DEFAULT_HOST_CONCURRENCY && entry.queue.length > 0) {
    const now = Date.now();
    const waitForDelay = Math.max(0, entry.lastStartedAt + DEFAULT_HOST_DELAY_MS - now);
    if (waitForDelay > 0) {
      setTimeout(() => pumpHost(host), waitForDelay);
      return;
    }
    const next = entry.queue.shift();
    entry.active += 1;
    entry.lastStartedAt = Date.now();
    Promise.resolve()
      .then(next.task)
      .then(next.resolve, next.reject)
      .finally(() => {
        entry.active -= 1;
        pumpHost(host);
      });
  }
}

/** Run `task` once this host is allowed to receive another request. */
export function scheduleForHost(url, task) {
  const host = hostOf(url);
  if (!host) return Promise.resolve().then(task);
  return new Promise((resolve, reject) => {
    hostEntry(host).queue.push({ task, resolve, reject });
    pumpHost(host);
  });
}

/* ------------------------------------------------------------------ */
/* Circuit breaker                                                     */
/* ------------------------------------------------------------------ */

const BREAKER_THRESHOLD = Math.max(1, Number(process.env.JOB_BREAKER_THRESHOLD) || 4);
const BREAKER_COOLDOWN_MS = Math.max(1000, Number(process.env.JOB_BREAKER_COOLDOWN_MS) || 10 * 60 * 1000);

export function isHostOpen(url) {
  const host = hostOf(url);
  if (!host) return false;
  return hostEntry(host).openUntil > Date.now();
}

function recordHostResult(url, ok) {
  const host = hostOf(url);
  if (!host) return;
  const entry = hostEntry(host);
  if (ok) {
    entry.consecutiveFailures = 0;
    entry.openUntil = 0;
    return;
  }
  entry.consecutiveFailures += 1;
  if (entry.consecutiveFailures >= BREAKER_THRESHOLD) {
    entry.openUntil = Date.now() + BREAKER_COOLDOWN_MS;
    entry.consecutiveFailures = 0;
  }
}

/* ------------------------------------------------------------------ */
/* Requests                                                            */
/* ------------------------------------------------------------------ */

/**
 * GET a URL as text. Returns { ok, status, finalUrl, body, contentType, error }.
 * Never throws: a failure is data the caller reports as a source failure.
 */
export async function fetchText(url, {
  fetchImpl = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  retries = DEFAULT_RETRIES,
  accept = 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
  headers = {},
  method = 'GET',
  body,
  skipRobots = false,
} = {}) {
  if (!skipRobots && !(await isPathAllowed(url, { fetchImpl, timeoutMs }))) {
    return { ok: false, status: 0, finalUrl: String(url), body: '', contentType: '', error: 'blocked-by-robots-txt' };
  }
  if (isHostOpen(url)) {
    return { ok: false, status: 0, finalUrl: String(url), body: '', contentType: '', error: 'host-circuit-open' };
  }

  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await scheduleForHost(url, () => fetchImpl(url, {
        method,
        headers: {
          accept,
          'user-agent': USER_AGENT,
          'accept-language': 'en-IN,en;q=0.9',
          ...headers,
        },
        body,
        signal: controller.signal,
        redirect: 'follow',
      }));
      const text = await response.text();
      const result = {
        ok: Boolean(response.ok),
        status: Number(response.status) || 0,
        finalUrl: String(response.url || url),
        body: text,
        contentType: String(response.headers?.get?.('content-type') || ''),
        error: '',
      };
      if (!result.ok) {
        result.error = `HTTP ${result.status}`;
        if (retryableStatus(result.status) && attempt < retries) {
          recordHostResult(url, false);
          await sleep(400 * (attempt + 1));
          continue;
        }
        recordHostResult(url, retryableStatus(result.status) ? false : true);
        return result;
      }
      recordHostResult(url, true);
      return result;
    } catch (error) {
      lastError = error?.name === 'AbortError'
        ? Object.assign(new Error(`Request timed out after ${timeoutMs}ms`), { code: 'TIMEOUT' })
        : error;
      recordHostResult(url, false);
      if (attempt < retries) await sleep(400 * (attempt + 1));
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    ok: false,
    status: 0,
    finalUrl: String(url),
    body: '',
    contentType: '',
    error: lastError?.message || 'Request failed',
  };
}

/** GET and parse JSON. Returns { ok, status, data, error }. */
export async function fetchJsonSafe(url, options = {}) {
  const response = await fetchText(url, { ...options, accept: 'application/json,*/*;q=0.8' });
  if (!response.ok) {
    return { ok: false, status: response.status, data: null, error: response.error, finalUrl: response.finalUrl };
  }
  try {
    return { ok: true, status: response.status, data: JSON.parse(response.body), error: '', finalUrl: response.finalUrl };
  } catch {
    return { ok: false, status: response.status, data: null, error: 'invalid-json', finalUrl: response.finalUrl };
  }
}

/* ------------------------------------------------------------------ */
/* robots.txt                                                          */
/* ------------------------------------------------------------------ */

const robotsCache = new Map();

function parseRobots(body) {
  // Groups are "User-agent: ..." followed by Allow/Disallow rules. Consecutive
  // user-agent lines share one group; a new user-agent line after rules starts
  // the next group.
  const groups = [];
  let current = null;
  let expectingAgent = false;
  for (const rawLine of String(body || '').split(/\r?\n/)) {
    const line = rawLine.split('#')[0].trim();
    if (!line) continue;
    const match = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const value = match[2].trim();
    if (key === 'user-agent') {
      if (!current || !expectingAgent) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      expectingAgent = true;
      continue;
    }
    expectingAgent = false;
    if (!current) continue;
    if ((key === 'allow' || key === 'disallow') && value) {
      current.rules.push({ allow: key === 'allow', pattern: value });
    }
  }
  // A group naming our bot wins over the wildcard group.
  const specific = groups.filter((group) => group.agents.some((agent) => agent !== '*' && agent.includes('hamzooh')));
  const chosen = specific.length ? specific : groups.filter((group) => group.agents.includes('*'));
  return {
    appliesToUs: chosen.length > 0,
    rules: chosen.flatMap((group) => group.rules),
  };
}

function robotsRuleMatches(pattern, path) {
  const anchored = pattern.endsWith('$');
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const escaped = body
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*');
  try {
    return new RegExp(`^${escaped}${anchored ? '$' : ''}`, 'i').test(path);
  } catch {
    return false;
  }
}

export async function loadRobots(origin, { fetchImpl = fetch, timeoutMs = 8000 } = {}) {
  if (robotsCache.has(origin)) return robotsCache.get(origin);
  let parsed = { appliesToUs: false, rules: [] };
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(`${origin}/robots.txt`, {
        headers: { 'user-agent': USER_AGENT },
        signal: controller.signal,
        redirect: 'follow',
      });
      if (response.ok) parsed = parseRobots(await response.text());
    } finally {
      clearTimeout(timer);
    }
  } catch {
    // No robots.txt (or it is unreachable) means no stated restriction.
  }
  robotsCache.set(origin, parsed);
  return parsed;
}

/** True when robots.txt allows this path for us. Missing robots.txt allows. */
export async function isPathAllowed(url, { fetchImpl = fetch, timeoutMs = 8000 } = {}) {
  let parsedUrl;
  try {
    parsedUrl = new URL(String(url));
  } catch {
    return false;
  }
  if (!/^https?:$/i.test(parsedUrl.protocol)) return false;
  const robots = await loadRobots(parsedUrl.origin, { fetchImpl, timeoutMs });
  const rules = Array.isArray(robots.rules) ? robots.rules : [];
  if (!rules.length) return true;
  const path = `${parsedUrl.pathname}${parsedUrl.search}`;
  // Longest matching rule wins; an Allow rule wins ties (RFC 9309 / Google).
  let best = null;
  for (const rule of rules) {
    if (!robotsRuleMatches(rule.pattern, path)) continue;
    if (!best
      || rule.pattern.length > best.pattern.length
      || (rule.pattern.length === best.pattern.length && rule.allow)) {
      best = rule;
    }
  }
  return !best || best.allow;
}

export { USER_AGENT };
