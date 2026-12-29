/**
 * Persistent company / career-portal registry.
 *
 * One record per employer. A company is never marked verified just because a
 * URL was guessed: `verificationStatus` starts at `DISCOVERED` and only moves
 * to `VERIFIED` when the career portal was actually fetched and confirmed to
 * contain job listings. Everything the admin dashboard needs to edit a wrong
 * URL, disable a broken source, or retry a failure lives on the record.
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { registrableDomain, isIgnoredSiteDomain } from '../../../../shared/services/company-domain.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..', '..');

export function registryDir() {
  return process.env.JOB_FEED_DIR
    ? path.resolve(process.env.JOB_FEED_DIR)
    : path.join(ROOT_DIR, 'data', 'job-feed');
}

export function companyRegistryPath() {
  return process.env.JOB_COMPANY_REGISTRY_FILE
    ? path.resolve(process.env.JOB_COMPANY_REGISTRY_FILE)
    : path.join(registryDir(), 'companies.json');
}

function readJson(file, fallback) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : fallback;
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

export function normalizeCompanyName(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/\b(?:private|pvt|limited|ltd|llp|inc|incorporated|corp|corporation|gmbh|technologies|technology|solutions|services|labs|software|systems|india|global)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function companyIdFor(companyName, domain = '') {
  const base = normalizeCompanyName(companyName).replace(/\s+/g, '-') || registrableDomain(domain) || 'company';
  const digest = crypto.createHash('sha1').update(`${String(companyName || '').toLowerCase()}|${registrableDomain(domain)}`).digest('hex').slice(0, 10);
  return `co_${base.slice(0, 40)}_${digest}`;
}

function emptyRegistry() {
  return { version: 1, updatedAt: new Date().toISOString(), companies: [] };
}

export function readRegistry() {
  const raw = readJson(companyRegistryPath(), emptyRegistry());
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.companies) ? raw.companies : [];
  return {
    version: 1,
    updatedAt: raw?.updatedAt || '',
    companies: list.filter((entry) => entry && typeof entry === 'object' && entry.companyId),
  };
}

export function writeRegistry(registry) {
  writeJsonAtomic(companyRegistryPath(), {
    version: 1,
    updatedAt: new Date().toISOString(),
    companies: Array.isArray(registry?.companies) ? registry.companies : [],
  });
}

const KNOWN_PROVIDER_HOSTS = [
  ['greenhouse', /(?:^|\.)greenhouse\.io$/],
  ['lever', /(?:^|\.)lever\.co$/],
  ['ashby', /(?:^|\.)ashbyhq\.com$/],
  ['smartrecruiters', /(?:^|\.)smartrecruiters\.com$/],
  ['workable', /(?:^|\.)workable\.com$/],
  ['recruitee', /(?:^|\.)recruitee\.com$/],
  ['teamtailor', /(?:^|\.)teamtailor\.com$/],
  ['personio', /(?:^|\.)personio\.(?:de|com)$/],
  ['rippling', /(?:^|\.)rippling\.com$/],
  ['workday', /(?:^|\.)myworkdayjobs\.com$/],
];

/**
 * Work out which ATS a career-portal URL belongs to and what identifier the
 * existing adapters need. Returns `{ provider: '', token: '' }` when the URL is
 * a company's own (custom) career page rather than a known ATS host.
 */
export function detectAtsFromUrl(url) {
  let parsed;
  try { parsed = new URL(String(url)); } catch { return { provider: '', token: '' }; }
  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname.replace(/\/+$/, '');
  for (const [provider, pattern] of KNOWN_PROVIDER_HOSTS) {
    if (!pattern.test(host)) continue;
    if (provider === 'greenhouse') {
      let m = /^\/([^/]+)/.exec(pathname);
      if (m && !/^(?:embed|jobs)$/i.test(m[1])) {
        if (m[1] === 'v1' || /boards\.greenhouse\.io/.test(host)) {
          // boards.greenhouse.io/{token} or job-boards.greenhouse.io/{token}
          return { provider, token: m[1] };
        }
        // boards-api.greenhouse.io/v1/boards/{token}
        const api = /\/boards\/([^/]+)/.exec(pathname);
        if (api) return { provider, token: api[1] };
        return { provider, token: m[1] };
      }
      const embed = /[?&](?:for|token)=([^&]+)/i.exec(parsed.search);
      if (embed) return { provider, token: decodeURIComponent(embed[1]) };
      return { provider, token: '' };
    }
    if (provider === 'lever') {
      const m = /^\/([^/]+)/.exec(pathname);
      return { provider, token: m && !/^(?:jobs|apply)$/i.test(m[1]) ? m[1] : '' };
    }
    if (provider === 'ashby') {
      const m = /^\/([^/]+)/.exec(pathname);
      return { provider, token: m && !/^(?:jobs|apply)$/i.test(m[1]) ? m[1] : '' };
    }
    if (provider === 'smartrecruiters') {
      const m = /^\/([^/]+)/.exec(pathname);
      return { provider, token: m ? m[1] : '' };
    }
    if (provider === 'workable') {
      // apply.workable.com/{token} or /api/v1/widget/accounts/{token}
      const m = /^\/(?:api\/v\d+\/widget\/accounts\/)?([^/]+)/.exec(pathname);
      return { provider, token: m && !/^(?:api|j|jobs)$/i.test(m[1]) ? m[1] : '' };
    }
    if (provider === 'recruitee' || provider === 'teamtailor') {
      const sub = host.split('.')[0];
      return { provider, token: sub === 'www' ? '' : sub };
    }
    if (provider === 'personio') {
      const sub = host.split('.')[0];
      return { provider, token: sub && sub !== 'www' ? sub : '' };
    }
    if (provider === 'rippling') {
      const m = /\/(?:ats\/v\d+\/board\/)?([^/]+)\/jobs/.exec(pathname);
      return { provider, token: m ? m[1] : '' };
    }
    if (provider === 'workday') {
      // https://{tenant}.wd5.myworkdayjobs.com/{site}/...
      const tenant = host.split('.')[0];
      const wd = host.split('.')[1] || '';
      const site = pathname.split('/').filter(Boolean)[0] || '';
      if (tenant && /^wd\d+$/.test(wd) && site) {
        return { provider, token: `${tenant}:${wd}:${site}` };
      }
      return { provider, token: '' };
    }
  }
  return { provider: '', token: '' };
}

/** Does this URL look like a career/job page at all? */
export function looksLikeCareerUrl(url) {
  const value = String(url || '').toLowerCase();
  if (!/^https?:\/\//.test(value)) return false;
  const { provider } = detectAtsFromUrl(value);
  if (provider) return true;
  return /\/(?:careers?|jobs?|join-?us|work-with-us|work-at|hiring|open-?roles?|opportunities|vacanc(?:y|ies)|employment|join-the-team|join-us|we-are-hiring|recruit)\b/.test(value);
}

export function findCompany(registry, { companyId = '', domain = '', name = '' } = {}) {
  const companies = Array.isArray(registry?.companies) ? registry.companies : [];
  if (companyId) {
    const byId = companies.find((entry) => entry.companyId === companyId);
    if (byId) return byId;
  }
  const wantedDomain = registrableDomain(domain);
  const wantedName = normalizeCompanyName(name);
  if (wantedDomain) {
    const byDomain = companies.find((entry) => entry.officialDomain && registrableDomain(entry.officialDomain) === wantedDomain);
    if (byDomain) return byDomain;
  }
  if (wantedName) {
    const byName = companies.find((entry) => normalizeCompanyName(entry.companyName) === wantedName);
    if (byName) return byName;
  }
  return null;
}

/**
 * Insert or merge one company. Existing verification evidence is never
 * overwritten by a weaker discovery: a VERIFIED record stays VERIFIED and
 * keeps its lastSuccessfulRun unless an explicit enable/disable or edit says
 * otherwise. Returns the stored record.
 */
export function upsertCompany(registry, candidate = {}, { now = new Date() } = {}) {
  const nowIso = new Date(now).toISOString();
  const companies = Array.isArray(registry.companies) ? registry.companies : (registry.companies = []);
  const name = String(candidate.companyName || '').trim().slice(0, 160);
  const domain = registrableDomain(candidate.officialDomain || candidate.officialWebsite || '');
  if (!name && !domain) return null;

  const existing = findCompany(registry, {
    companyId: candidate.companyId || '',
    domain,
    name,
  });

  const detected = detectAtsFromUrl(candidate.careerPageUrl || candidate.careerUrl || '');
  const patch = {
    companyName: name || existing?.companyName || domain,
    officialDomain: domain || existing?.officialDomain || '',
    officialWebsite: String(candidate.officialWebsite || existing?.officialWebsite || (domain ? `https://${domain}` : '')).trim(),
    careerPageUrl: String(candidate.careerPageUrl || candidate.careerUrl || existing?.careerPageUrl || '').trim(),
    atsProvider: String(candidate.atsProvider || detected.provider || existing?.atsProvider || '').toLowerCase(),
    atsIdentifier: String(candidate.atsIdentifier || detected.token || existing?.atsIdentifier || '').trim(),
    sourceType: String(candidate.sourceType || existing?.sourceType || 'ats').toLowerCase(),
    discoveryMethod: String(candidate.discoveryMethod || existing?.discoveryMethod || 'manual').toLowerCase(),
    discoveredAt: existing?.discoveredAt || nowIso,
    lastCheckedAt: candidate.lastCheckedAt || existing?.lastCheckedAt || '',
    status: String(candidate.status || existing?.status || 'active').toLowerCase(),
    verificationStatus: String(candidate.verificationStatus || existing?.verificationStatus || 'DISCOVERED').toUpperCase(),
    enabled: candidate.enabled !== undefined ? candidate.enabled !== false : (existing ? existing.enabled !== false : true),
    failureCount: Number(candidate.failureCount ?? existing?.failureCount ?? 0) || 0,
    updatedAt: nowIso,
  };

  if (existing) {
    // Never let a discovery pass downgrade a verified portal, and never let a
    // guessed URL replace a confirmed one.
    if (existing.verificationStatus === 'VERIFIED' && patch.verificationStatus !== 'VERIFIED' && !candidate.forceVerificationStatus) {
      patch.verificationStatus = 'VERIFIED';
    }
    if (existing.careerPageUrl && !candidate.careerPageUrl) patch.careerPageUrl = existing.careerPageUrl;
    if (existing.lastSuccessfulRun && !candidate.lastSuccessfulRun) patch.lastSuccessfulRun = existing.lastSuccessfulRun;
    Object.assign(existing, patch);
    return existing;
  }

  const record = {
    companyId: candidate.companyId || companyIdFor(patch.companyName, domain),
    ...patch,
    lastSuccessfulRun: candidate.lastSuccessfulRun || '',
    notes: String(candidate.notes || '').slice(0, 400),
    createdAt: nowIso,
  };
  // A guessed career URL is only a probe. It must not count as verified.
  if (!record.careerPageUrl) record.verificationStatus = 'DISCOVERED';
  companies.push(record);
  return record;
}

/** Update one company by id. Returns null when not found. */
export function updateCompany(companyId, patch = {}, { now = new Date() } = {}) {
  const registry = readRegistry();
  const record = registry.companies.find((entry) => entry.companyId === companyId);
  if (!record) return null;
  const allowed = ['companyName', 'officialDomain', 'officialWebsite', 'careerPageUrl', 'atsProvider', 'atsIdentifier',
    'sourceType', 'enabled', 'verificationStatus', 'status', 'failureCount', 'lastCheckedAt', 'lastSuccessfulRun', 'notes'];
  for (const key of allowed) {
    if (patch[key] !== undefined) record[key] = patch[key];
  }
  record.updatedAt = new Date(now).toISOString();
  writeRegistry(registry);
  return record;
}

export function listCompanies({ enabledOnly = false, verifiedOnly = false } = {}) {
  const registry = readRegistry();
  return registry.companies.filter((entry) => {
    if (enabledOnly && entry.enabled === false) return false;
    if (verifiedOnly && entry.verificationStatus !== 'VERIFIED') return false;
    return true;
  });
}

/** ATS providers that this registry knows how to collect from. */
export const ATS_PROVIDER_KEYS = ['greenhouse', 'lever', 'ashby', 'smartrecruiters', 'workable', 'recruitee', 'teamtailor', 'personio', 'rippling', 'workday'];

export function registryStats() {
  const registry = readRegistry();
  const companies = registry.companies;
  const byAts = {};
  const byVerification = {};
  for (const entry of companies) {
    const provider = String(entry.atsProvider || 'custom').toLowerCase();
    byAts[provider] = (byAts[provider] || 0) + 1;
    const status = String(entry.verificationStatus || 'DISCOVERED').toUpperCase();
    byVerification[status] = (byVerification[status] || 0) + 1;
  }
  return {
    total: companies.length,
    enabled: companies.filter((entry) => entry.enabled !== false).length,
    verified: companies.filter((entry) => entry.verificationStatus === 'VERIFIED').length,
    withCareerPage: companies.filter((entry) => entry.careerPageUrl).length,
    byAts,
    byVerification,
    lastUpdatedAt: registry.updatedAt || '',
  };
}

export { isIgnoredSiteDomain, registrableDomain };
