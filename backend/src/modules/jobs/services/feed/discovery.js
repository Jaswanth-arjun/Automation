/**
 * Company + career-portal discovery.
 *
 * The engine seeds candidate employers from data the app already owns (the
 * job store, the recruiter-email dataset, the configured ATS sources), and
 * can optionally use a commercial web-search API when one is configured.
 *
 * When no search API key is present it says so explicitly: `configured` is
 * false and `results` is empty. It never fabricates a search result or a
 * career URL. A discovered company is only marked VERIFIED after its career
 * page was actually fetched and recognised as a listing page.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { fetchText } from './http.js';
import { probeCareerPortal, verifyCareerPortalUrl } from './career-portal.js';
import {
  readRegistry,
  writeRegistry,
  upsertCompany,
  companyIdFor,
  detectAtsFromUrl,
  registrableDomain,
  isIgnoredSiteDomain,
} from './company-registry.js';
import { companyDomainFromJob } from '../../../../shared/services/company-domain.js';
import { mapWithConcurrency } from './verifier.js';
import { cleanOneLine } from './normalize.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..', '..');

const FREE_MAIL_DOMAINS = new Set([
  'gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.co.in', 'ymail.com', 'hotmail.com',
  'outlook.com', 'live.com', 'rediffmail.com', 'icloud.com', 'aol.com', 'protonmail.com',
  'proton.me', 'zoho.com', 'mail.com', 'gmx.com', 'yandex.com',
]);

const SOURCES_WITH_PUBLIC_BOARD = new Set([
  'greenhouse', 'lever', 'ashby', 'smartrecruiters', 'workable', 'recruitee',
  'teamtailor', 'personio', 'rippling', 'workday',
]);

/** Public careers-board URL for a known ATS token. */
export function careerUrlForAts(provider, token) {
  const key = String(provider || '').toLowerCase();
  const value = String(token || '').trim();
  if (!value) return '';
  if (key === 'greenhouse') return `https://boards.greenhouse.io/${encodeURIComponent(value)}`;
  if (key === 'lever') return `https://jobs.lever.co/${encodeURIComponent(value)}`;
  if (key === 'ashby') return `https://jobs.ashbyhq.com/${encodeURIComponent(value)}`;
  if (key === 'smartrecruiters') return `https://jobs.smartrecruiters.com/${encodeURIComponent(value)}`;
  if (key === 'workable') return `https://apply.workable.com/${encodeURIComponent(value)}/`;
  if (key === 'recruitee') return `https://${value}.recruitee.com/`;
  if (key === 'teamtailor') return `https://${value}.teamtailor.com/`;
  if (key === 'personio') return `https://${value}.jobs.personio.de/`;
  if (key === 'rippling') return `https://ats.rippling.com/${encodeURIComponent(value)}/jobs`;
  if (key === 'workday') {
    const [tenant, wd, ...siteParts] = value.split(':');
    const site = siteParts.join(':');
    if (tenant && /^wd\d+$/.test(wd || '') && site) {
      return `https://${tenant}.${wd}.myworkdayjobs.com/${site}`;
    }
  }
  return '';
}

/* ------------------------------------------------------------------ */
/* Pluggable search providers                                          */
/* ------------------------------------------------------------------ */

function firstEnv(...keys) {
  for (const key of keys) {
    const value = String(process.env[key] || '').trim();
    if (value) return value;
  }
  return '';
}

function normalizeSearchResults(items, provider) {
  const out = [];
  for (const item of items || []) {
    const url = String(item?.url || item?.link || item?.href || '').trim();
    if (!/^https?:\/\//i.test(url)) continue;
    out.push({
      url,
      title: cleanOneLine(item.title || item.name || '', 160),
      snippet: cleanOneLine(item.snippet || item.description || item.content || '', 300),
      provider,
    });
  }
  return out;
}

function buildSearchProviders({ fetchImpl = fetch } = {}) {
  const providers = [];

  const braveKey = firstEnv('BRAVE_SEARCH_API_KEY', 'BRAVE_API_KEY');
  providers.push({
    id: 'brave',
    label: 'Brave Search',
    configured: Boolean(braveKey),
    async search(query, { maxResults = 8 } = {}) {
      const response = await fetchText(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${maxResults}`, {
        fetchImpl,
        retries: 0,
        timeoutMs: 12000,
        skipRobots: true,
        headers: { 'X-Subscription-Token': braveKey, accept: 'application/json' },
      });
      if (!response.ok) return { ok: false, error: response.error || `HTTP ${response.status}`, results: [] };
      const data = JSON.parse(response.body || '{}');
      return { ok: true, results: normalizeSearchResults(data?.web?.results, 'brave') };
    },
  });

  const serpKey = firstEnv('SERPAPI_KEY', 'SERPAPI_API_KEY');
  providers.push({
    id: 'serpapi',
    label: 'SerpAPI',
    configured: Boolean(serpKey),
    async search(query, { maxResults = 8 } = {}) {
      const response = await fetchText(`https://serpapi.com/search.json?engine=google&q=${encodeURIComponent(query)}&num=${maxResults}&api_key=${encodeURIComponent(serpKey)}`, {
        fetchImpl,
        retries: 0,
        timeoutMs: 15000,
        skipRobots: true,
        accept: 'application/json',
      });
      if (!response.ok) return { ok: false, error: response.error || `HTTP ${response.status}`, results: [] };
      const data = JSON.parse(response.body || '{}');
      return { ok: true, results: normalizeSearchResults(data?.organic_results, 'serpapi') };
    },
  });

  const bingKey = firstEnv('BING_SEARCH_API_KEY', 'BING_SEARCH_V7_SUBSCRIPTION_KEY', 'BING_API_KEY');
  providers.push({
    id: 'bing',
    label: 'Bing Web Search',
    configured: Boolean(bingKey),
    async search(query, { maxResults = 8 } = {}) {
      const response = await fetchText(`https://api.bing.microsoft.com/v7.0/search?q=${encodeURIComponent(query)}&count=${maxResults}`, {
        fetchImpl,
        retries: 0,
        timeoutMs: 12000,
        skipRobots: true,
        headers: { 'Ocp-Apim-Subscription-Key': bingKey, accept: 'application/json' },
      });
      if (!response.ok) return { ok: false, error: response.error || `HTTP ${response.status}`, results: [] };
      const data = JSON.parse(response.body || '{}');
      return { ok: true, results: normalizeSearchResults(data?.webPages?.value, 'bing') };
    },
  });

  const tavilyKey = firstEnv('TAVILY_API_KEY');
  providers.push({
    id: 'tavily',
    label: 'Tavily',
    configured: Boolean(tavilyKey),
    async search(query, { maxResults = 8 } = {}) {
      const response = await fetchText('https://api.tavily.com/search', {
        fetchImpl,
        method: 'POST',
        retries: 0,
        timeoutMs: 15000,
        skipRobots: true,
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ api_key: tavilyKey, query, max_results: maxResults }),
      });
      if (!response.ok) return { ok: false, error: response.error || `HTTP ${response.status}`, results: [] };
      const data = JSON.parse(response.body || '{}');
      return { ok: true, results: normalizeSearchResults(data?.results, 'tavily') };
    },
  });

  const exaKey = firstEnv('EXA_API_KEY');
  providers.push({
    id: 'exa',
    label: 'Exa',
    configured: Boolean(exaKey),
    async search(query, { maxResults = 8 } = {}) {
      const response = await fetchText('https://api.exa.ai/search', {
        fetchImpl,
        method: 'POST',
        retries: 0,
        timeoutMs: 15000,
        skipRobots: true,
        headers: { 'content-type': 'application/json', 'x-api-key': exaKey, accept: 'application/json' },
        body: JSON.stringify({ query, numResults: maxResults }),
      });
      if (!response.ok) return { ok: false, error: response.error || `HTTP ${response.status}`, results: [] };
      const data = JSON.parse(response.body || '{}');
      return { ok: true, results: normalizeSearchResults(data?.results, 'exa') };
    },
  });

  const cseKey = firstEnv('GOOGLE_CSE_API_KEY', 'GOOGLE_SEARCH_API_KEY');
  const cseCx = firstEnv('GOOGLE_CSE_CX', 'GOOGLE_SEARCH_CX');
  providers.push({
    id: 'google-cse',
    label: 'Google Programmable Search',
    configured: Boolean(cseKey && cseCx),
    async search(query, { maxResults = 8 } = {}) {
      const response = await fetchText(`https://www.googleapis.com/customsearch/v1?key=${encodeURIComponent(cseKey)}&cx=${encodeURIComponent(cseCx)}&q=${encodeURIComponent(query)}&num=${Math.min(maxResults, 10)}`, {
        fetchImpl,
        retries: 0,
        timeoutMs: 12000,
        skipRobots: true,
        accept: 'application/json',
      });
      if (!response.ok) return { ok: false, error: response.error || `HTTP ${response.status}`, results: [] };
      const data = JSON.parse(response.body || '{}');
      return { ok: true, results: normalizeSearchResults(data?.items, 'google-cse') };
    },
  });

  return providers;
}

export function searchProviderStatus() {
  return buildSearchProviders().map(({ id, label, configured }) => ({ id, label, configured }));
}

/**
 * Run a web search across every configured provider. Returns `configured:
 * false` and no results when no provider key exists — the honest answer, not
 * an empty fake.
 */
export async function searchCareerPages(query, { fetchImpl = fetch, maxResults = 8 } = {}) {
  const providers = buildSearchProviders({ fetchImpl });
  const configured = providers.filter((provider) => provider.configured);
  const unconfigured = providers.filter((provider) => !provider.configured).map((provider) => provider.id);
  if (!configured.length) {
    return { ok: true, configured: false, query, results: [], providersUsed: [], unconfigured, errors: [] };
  }
  const results = [];
  const providersUsed = [];
  const errors = [];
  for (const provider of configured) {
    try {
      const outcome = await provider.search(query, { maxResults });
      if (outcome.ok) {
        providersUsed.push(provider.id);
        results.push(...(outcome.results || []).slice(0, maxResults));
      } else {
        errors.push(`${provider.id}: ${outcome.error}`);
      }
    } catch (error) {
      errors.push(`${provider.id}: ${String(error?.message || error).slice(0, 120)}`);
    }
  }
  const seen = new Set();
  const deduped = results.filter((result) => {
    if (seen.has(result.url)) return false;
    seen.add(result.url);
    return true;
  });
  return { ok: errors.length < configured.length, configured: true, query, results: deduped, providersUsed, unconfigured, errors };
}

/* ------------------------------------------------------------------ */
/* Seeding                                                 */
/* ------------------------------------------------------------------ */

function readJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function appDataPaths() {
  return {
    jobsFile: process.env.JOBS_FILE ? path.resolve(process.env.JOBS_FILE) : path.join(ROOT_DIR, 'data', 'jobs.json'),
    sourcesFile: process.env.JOB_SOURCES_FILE ? path.resolve(process.env.JOB_SOURCES_FILE) : path.join(ROOT_DIR, 'data', 'job-sources.json'),
    employeesFile: process.env.EMPLOYEES_FILE ? path.resolve(process.env.EMPLOYEES_FILE) : path.join(ROOT_DIR, 'data', 'employees.json'),
  };
}

/**
 * Build discovery candidates from data the app already holds. Pure apart from
 * reading the three JSON files, so it is easy to test offline.
 */
export function seedCompanyCandidates({
  jobs = null,
  sources = null,
  employees = null,
  jobsFile = appDataPaths().jobsFile,
  sourcesFile = appDataPaths().sourcesFile,
  employeesFile = appDataPaths().employeesFile,
} = {}) {
  const jobList = Array.isArray(jobs) ? jobs : readJsonFile(jobsFile, []);
  const sourceDoc = sources !== null ? sources : readJsonFile(sourcesFile, { sources: [] });
  const sourceList = Array.isArray(sourceDoc) ? sourceDoc : Array.isArray(sourceDoc?.sources) ? sourceDoc.sources : [];
  const employeeDoc = Array.isArray(employees) ? employees : readJsonFile(employeesFile, []);
  const employeeList = Array.isArray(employeeDoc) ? employeeDoc : Array.isArray(employeeDoc?.employees) ? employeeDoc.employees : [];

  const byKey = new Map();
  const add = (candidate) => {
    const companyName = cleanOneLine(candidate.companyName || '', 120);
    if (!companyName) return;
    const domain = registrableDomain(candidate.officialDomain || '');
    const key = (domain && !isIgnoredSiteDomain(domain) ? `d:${domain}` : `n:${companyName.toLowerCase()}`);
    const existing = byKey.get(key);
    if (existing) {
      if (!existing.atsProvider && candidate.atsProvider) {
        existing.atsProvider = candidate.atsProvider;
        existing.atsIdentifier = candidate.atsIdentifier;
        existing.careerPageUrl = candidate.careerPageUrl || existing.careerPageUrl;
        existing.sourceType = 'ats';
      }
      if (!existing.officialDomain && domain) existing.officialDomain = domain;
      existing.mentions += 1;
      existing.sources = [...new Set([...existing.sources, candidate.discoveryMethod])];
      return;
    }
    byKey.set(key, {
      companyName,
      officialDomain: domain && !isIgnoredSiteDomain(domain) ? domain : '',
      careerPageUrl: candidate.careerPageUrl || '',
      atsProvider: candidate.atsProvider || '',
      atsIdentifier: candidate.atsIdentifier || '',
      sourceType: candidate.sourceType || (candidate.atsProvider ? 'ats' : 'custom'),
      discoveryMethod: candidate.discoveryMethod || 'seed',
      sources: [candidate.discoveryMethod || 'seed'],
      mentions: 1,
    });
  };

  // 1. Configured ATS sources are the strongest seed: real token + real name.
  for (const source of sourceList) {
    if (!source || typeof source !== 'object' || source.enabled === false) continue;
    const provider = String(source.provider || '').toLowerCase();
    const token = String(source.token || '').trim();
    if (!SOURCES_WITH_PUBLIC_BOARD.has(provider) || !token) continue;
    add({
      companyName: source.name || token,
      atsProvider: provider,
      atsIdentifier: token,
      careerPageUrl: careerUrlForAts(provider, token),
      sourceType: 'ats',
      discoveryMethod: 'configured-source',
    });
  }

  // 2. Jobs already in the store reveal company names, ATS links and sites.
  for (const job of jobList) {
    if (!job || typeof job !== 'object') continue;
    const companyName = cleanOneLine(job.company || '', 120);
    if (!companyName) continue;
    const ats = detectAtsFromUrl(job.applyLink || job.sourceUrl || '');
    const domain = companyDomainFromJob(job);
    add({
      companyName,
      officialDomain: domain,
      atsProvider: ats.provider,
      atsIdentifier: ats.token,
      careerPageUrl: ats.provider && ats.token ? careerUrlForAts(ats.provider, ats.token) : '',
      sourceType: ats.provider ? 'ats' : 'custom',
      discoveryMethod: 'existing-job',
    });
  }

  // 3. Recruiter/employee rows: company names plus email domains.
  const emailDomainVotes = new Map();
  for (const row of employeeList) {
    if (!row || typeof row !== 'object') continue;
    const names = [
      ...(Array.isArray(row.companies) ? row.companies : []),
      ...(row.company ? [row.company] : []),
    ]
      .map((name) => cleanOneLine(name, 120))
      .filter(Boolean);
    const email = String(row.email || '').toLowerCase();
    const emailDomain = /@([a-z0-9.-]+\.[a-z]{2,})$/.exec(email)?.[1] || '';
    const usableDomain = emailDomain && !FREE_MAIL_DOMAINS.has(emailDomain) && !isIgnoredSiteDomain(emailDomain) ? registrableDomain(emailDomain) : '';
    for (const companyName of names) {
      if (companyName.length < 2 || companyName.length > 80) continue;
      if (/^(?:company|the company|current company|fresher|student|unknown|na|n\/a|none|self|freelance|private|limited|pvt ltd|it company|mnc|startup|others|test|demo)$/i.test(companyName)) continue;
      add({ companyName, discoveryMethod: 'employees', sourceType: 'custom' });
      if (usableDomain) {
        const voteKey = `${companyName.toLowerCase()}|${usableDomain}`;
        emailDomainVotes.set(voteKey, (emailDomainVotes.get(voteKey) || 0) + 1);
      }
    }
  }
  // Attach the most-voted email domain to each seeded company name.
  const bestDomainByCompany = new Map();
  for (const [voteKey, count] of emailDomainVotes) {
    const [name, domain] = voteKey.split('|');
    const current = bestDomainByCompany.get(name);
    if (!current || count > current.count) bestDomainByCompany.set(name, { domain, count });
  }
  for (const candidate of byKey.values()) {
    if (candidate.officialDomain) continue;
    const best = bestDomainByCompany.get(candidate.companyName.toLowerCase());
    if (best) candidate.officialDomain = best.domain;
  }

  return [...byKey.values()].sort((a, b) => b.mentions - a.mentions);
}

/* ------------------------------------------------------------------ */
/* Probing + registry persistence                                      */
/* ------------------------------------------------------------------ */

/**
 * Discover and register a single company. Never marks a company VERIFIED
 * without a fetched career page that reads like a job listing.
 */
export async function discoverCompany(candidate, {
  fetchImpl = fetch,
  searchImpl = null,
  timeoutMs = 12000,
} = {}) {
  const nowIso = new Date().toISOString();
  const companyName = cleanOneLine(candidate?.companyName || '', 120);
  if (!companyName) return { ok: false, error: 'missing-company-name', company: null };

  let domain = registrableDomain(candidate.officialDomain || candidate.officialWebsite || '');
  if (domain && isIgnoredSiteDomain(domain)) domain = '';
  let atsProvider = String(candidate.atsProvider || '').toLowerCase();
  let atsIdentifier = String(candidate.atsIdentifier || '').trim();
  let careerPageUrl = String(candidate.careerPageUrl || '').trim();
  const discoveryMethod = candidate.discoveryMethod || 'manual';
  let searchUsed = false;

  if (!careerPageUrl && atsProvider && atsIdentifier) {
    careerPageUrl = careerUrlForAts(atsProvider, atsIdentifier);
  }

  // Optional search-assisted discovery: only when a provider exists.
  if (!careerPageUrl && !domain && typeof searchImpl === 'function') {
    searchUsed = true;
    try {
      for (const query of [`${companyName} careers`, `${companyName} official website`]) {
        const search = await searchImpl(query);
        const results = Array.isArray(search) ? search : search?.results || [];
        let foundDomain = '';
        let foundCareer = '';
        for (const result of results) {
          const { provider } = detectAtsFromUrl(result.url);
          if (provider) {
            foundCareer = result.url;
            break;
          }
          const host = registrableDomain(result.url);
          if (host && !isIgnoredSiteDomain(host) && /career|job|hiring/i.test(result.url + ' ' + result.title)) {
            foundCareer = result.url;
          }
          if (host && !isIgnoredSiteDomain(host) && !foundDomain && new RegExp(companyName.split(/\s+/)[0], 'i').test(result.url + ' ' + result.title)) {
            foundDomain = host;
          }
        }
        if (foundCareer) { careerPageUrl = foundCareer; break; }
        if (foundDomain) { domain = foundDomain; break; }
      }
    } catch { /* search failure leaves the company DISCOVERED */ }
  }

  let verificationStatus = 'DISCOVERED';
  let checkedUrl = careerPageUrl;
  let checkedProvider = atsProvider;
  let checkedIdentifier = atsIdentifier;
  let lastError = '';

  if (careerPageUrl) {
    const check = await verifyCareerPortalUrl(careerPageUrl, { fetchImpl, timeoutMs });
    if (check.ok) {
      verificationStatus = 'VERIFIED';
      checkedUrl = check.finalUrl || careerPageUrl;
      checkedProvider = check.atsProvider || atsProvider;
      checkedIdentifier = check.atsIdentifier || atsIdentifier;
    } else {
      lastError = check.error || 'career-page-unverified';
    }
    careerPageUrl = checkedUrl || careerPageUrl;
  } else if (domain) {
    const probe = await probeCareerPortal({ domain, companyName, fetchImpl });
    if (probe.ok) {
      verificationStatus = 'VERIFIED';
      careerPageUrl = probe.url;
      checkedProvider = probe.atsProvider || '';
      checkedIdentifier = probe.atsIdentifier || '';
      atsProvider = checkedProvider;
      atsIdentifier = checkedIdentifier;
    } else {
      lastError = probe.error || 'career-portal-not-found';
    }
  } else {
    lastError = searchUsed ? 'search-no-confident-match' : 'no-domain-or-career-url';
  }

  const registry = readRegistry();
  const record = upsertCompany(registry, {
    companyName,
    officialDomain: domain,
    careerPageUrl: verificationStatus === 'VERIFIED' ? careerPageUrl : (careerPageUrl || ''),
    atsProvider,
    atsIdentifier,
    sourceType: atsProvider ? 'ats' : 'custom',
    discoveryMethod,
    verificationStatus,
    status: verificationStatus === 'VERIFIED' ? 'active' : 'pending',
    lastCheckedAt: nowIso,
    lastSuccessfulRun: verificationStatus === 'VERIFIED' ? nowIso : '',
    notes: lastError ? `Discovery check: ${lastError}`.slice(0, 400) : '',
  }, { now: new Date(nowIso) });
  writeRegistry(registry);
  return {
    ok: verificationStatus === 'VERIFIED',
    error: lastError,
    verificationStatus,
    company: record,
    searched: searchUsed,
  };
}

/**
 * Batch discovery over seeded candidates. `limit` bounds network work per run
 * so the daily job stays inside its time budget.
 */
export async function runCompanyDiscovery({
  candidates = null,
  limit = 25,
  concurrency = 3,
  fetchImpl = fetch,
  searchImpl = null,
  skipExisting = true,
} = {}) {
  const pool = Array.isArray(candidates) ? candidates : seedCompanyCandidates();
  const registry = readRegistry();
  const existingIds = new Set(registry.companies.map((entry) => entry.companyId));
  const existingDomains = new Set(registry.companies.map((entry) => entry.officialDomain).filter(Boolean));
  const filtered = pool.filter((candidate) => {
    if (!skipExisting) return true;
    const domain = registrableDomain(candidate.officialDomain || '');
    const id = companyIdFor(candidate.companyName, domain);
    return !existingIds.has(id) && !(domain && existingDomains.has(domain));
  });
  const selected = filtered.slice(0, Math.max(0, Number(limit) || 0));
  const outcomes = await mapWithConcurrency(selected, Math.max(1, Number(concurrency) || 3), (candidate) => discoverCompany(candidate, { fetchImpl, searchImpl }));
  const verified = outcomes.filter((entry) => entry.ok && entry.value?.verificationStatus === 'VERIFIED').map((entry) => entry.value);
  const pending = outcomes.filter((entry) => !entry.ok || entry.value?.verificationStatus !== 'VERIFIED');
  const registryAfter = readRegistry();
  return {
    ok: true,
    candidatesTotal: pool.length,
    alreadyKnown: pool.length - filtered.length,
    attempted: selected.length,
    verified: verified.length,
    pending: pending.length,
    errors: pending.slice(0, 10).map((entry) => ({ error: entry.error || entry.value?.error || 'unverified', company: entry.value?.company?.companyName || '' })),
    registry: {
      total: registryAfter.companies.length,
      verified: registryAfter.companies.filter((entry) => entry.verificationStatus === 'VERIFIED').length,
    },
  };
}

/**
 * Re-check registry entries that are not verified yet, or whose last check is
 * older than `staleHours`. Verified entries keep their status unless the
 * career page stops looking like a listing.
 */
export async function recheckRegistry({ limit = 20, staleHours = 24, fetchImpl = fetch, now = new Date() } = {}) {
  const registry = readRegistry();
  const nowMs = new Date(now).getTime();
  const staleMs = Math.max(1, Number(staleHours) || 24) * 3600000;
  const targets = registry.companies.filter((entry) => {
    if (entry.enabled === false) return false;
    if (entry.verificationStatus !== 'VERIFIED') return true;
    const checked = new Date(entry.lastCheckedAt || 0).getTime();
    return !Number.isFinite(checked) || !checked || nowMs - checked >= staleMs;
  }).slice(0, Math.max(0, Number(limit) || 20));

  const outcomes = await mapWithConcurrency(targets, 3, async (entry) => {
    const nowIso = new Date(now).toISOString();
    if (!entry.careerPageUrl) {
      if (!entry.officialDomain) return { companyId: entry.companyId, status: entry.verificationStatus, error: 'no-career-url' };
      const probe = await probeCareerPortal({ domain: entry.officialDomain, companyName: entry.companyName, fetchImpl });
      if (!probe.ok) return { companyId: entry.companyId, status: entry.verificationStatus, error: probe.error || 'probe-failed' };
      entry.careerPageUrl = probe.url;
      entry.atsProvider = probe.atsProvider || entry.atsProvider || '';
      entry.atsIdentifier = probe.atsIdentifier || entry.atsIdentifier || '';
      entry.verificationStatus = 'VERIFIED';
      entry.status = 'active';
      entry.lastCheckedAt = nowIso;
      entry.lastSuccessfulRun = nowIso;
      entry.failureCount = 0;
      return { companyId: entry.companyId, status: 'VERIFIED' };
    }
    const check = await verifyCareerPortalUrl(entry.careerPageUrl, { fetchImpl });
    if (check.ok) {
      entry.verificationStatus = 'VERIFIED';
      entry.status = 'active';
      entry.careerPageUrl = check.finalUrl || entry.careerPageUrl;
      entry.atsProvider = check.atsProvider || entry.atsProvider || '';
      entry.atsIdentifier = check.atsIdentifier || entry.atsIdentifier || '';
      entry.lastCheckedAt = nowIso;
      entry.lastSuccessfulRun = nowIso;
      entry.failureCount = 0;
      return { companyId: entry.companyId, status: 'VERIFIED' };
    }
    entry.lastCheckedAt = nowIso;
    entry.failureCount = (Number(entry.failureCount) || 0) + 1;
    if (entry.failureCount >= 3) entry.status = 'needs-attention';
    return { companyId: entry.companyId, status: entry.verificationStatus, error: check.error || 'check-failed' };
  });

  // Persist by merging the mutated entries back by id.
  const byId = new Map(registry.companies.map((entry) => [entry.companyId, entry]));
  for (const outcome of outcomes) {
    if (outcome.ok && outcome.value?.companyId) {
      const updated = byId.get(outcome.value.companyId);
      if (updated) Object.assign(updated, outcome.value._entry || {});
    }
  }
  // The worker mutated the entry objects in place, so write the registry.
  writeRegistry(registry);
  return {
    ok: true,
    checked: targets.length,
    results: outcomes.map((entry) => entry.ok ? entry.value : { error: entry.error }),
  };
}

export { detectAtsFromUrl, registrableDomain, isIgnoredSiteDomain };
