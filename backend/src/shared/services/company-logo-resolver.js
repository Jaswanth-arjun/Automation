// Server-side company logo resolver.
//
// A logo guessed from the company name can miss the real domain
// ("Weekday Works" is weekday.works, not weekdayworks.com). When every logo URL
// on a job card fails, the app asks this resolver. It finds the employer's real
// domain, verifies logo URLs that actually load, and caches the answer so the
// same company is never looked up twice.

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { companyDomainFromName, isAtsHost } from '../../../../landing-page/src/lib/companyLogo.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const CACHE_FILE = path.join(ROOT_DIR, 'data', 'company-logos.json');
const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const EMPTY_CACHE_TTL_MS = 30 * 60 * 1000;
const LOGO_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'text/html,image/avif,image/webp,image/png,image/svg+xml,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
};

const memoryCache = new Map();
let diskLoaded = false;

function loadDiskCache() {
  if (diskLoaded) return;
  diskLoaded = true;
  try {
    const parsed = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      for (const [key, entry] of Object.entries(parsed)) {
        if (entry && typeof entry === 'object') memoryCache.set(key, entry);
      }
    }
  } catch { /* no cache yet */ }
}

function saveDiskCache() {
  try {
    const out = {};
    let count = 0;
    for (const [key, entry] of memoryCache) {
      if (count >= 2000) break;
      // Do not persist empty results: a temporary network failure must not hide
      // a logo for weeks.
      if (!entry?.result?.sources?.length) continue;
      out[key] = entry;
      count += 1;
    }
    fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
    fs.writeFileSync(CACHE_FILE, JSON.stringify(out, null, 2), 'utf8');
  } catch { /* cache is best-effort */ }
}

export function rootDomain(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  let host = raw;
  try {
    host = new URL(/^https?:\/\//i.test(raw) ? raw : `http://${raw}`).hostname;
  } catch {
    host = raw.split('/')[0].split('?')[0];
  }
  const parts = String(host || '').toLowerCase().replace(/^www\./, '').replace(/\.$/, '').split('.').filter(Boolean);
  if (parts.length < 2) return '';
  const secondLevel = new Set(['co', 'com', 'net', 'org', 'gov', 'edu', 'ac']);
  const take = parts.length >= 3 && secondLevel.has(parts[parts.length - 2]) && parts[parts.length - 1].length === 2 ? 3 : 2;
  return parts.slice(-take).join('.');
}

function domainFromUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const host = (() => {
    try { return new URL(/^https?:\/\//i.test(raw) ? raw : `http://${raw}`).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; }
  })();
  if (!host || !host.includes('.') || isAtsHost(host)) return '';
  return rootDomain(host);
}

function logoUrlDomain(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (host === 'logos.hunter.io') {
      return rootDomain(decodeURIComponent(parsed.pathname.replace(/^\/+/, '')).toLowerCase());
    }
    if (host === 'google.com' || host.endsWith('.google.com') || host === 'gstatic.com' || host.endsWith('.gstatic.com')) {
      return rootDomain(String(parsed.searchParams.get('domain') || '').toLowerCase());
    }
    return rootDomain(String(parsed.searchParams.get('domain') || '').toLowerCase());
  } catch {
    return '';
  }
}

function domainFromLogoUrl(value) {
  const domain = logoUrlDomain(value);
  return domain && !isAtsHost(domain) ? domain : '';
}

function nameWords(company) {
  return String(company || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/\b(inc|llc|ltd|limited|pvt|private|corp|corporation|co|technologies|technology|solutions|systems|labs|group|holdings|company|careers|jobs|recruitment|hiring|india|remote)\b/g, ' ')
    .replace(/\b(hyderabad|bangalore|bengaluru|pune|mumbai|chennai|delhi|noida|gurgaon|gurugram|kolkata|ahmedabad)\b/g, ' ')
    .replace(/[^a-z0-9 ]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

const BRAND_TLDS = new Set(['works', 'jobs', 'tech', 'studio', 'labs', 'ai', 'io', 'co', 'app', 'dev']);

/** Domains worth trying, most reliable hint first. Guesses need a live site. */
export function candidateCompanyDomains({ company = '', website = '', logo = '', applyLink = '' } = {}) {
  const list = [];
  const push = (domain, guessed = false) => {
    if (!domain || !domain.includes('.') || isAtsHost(domain)) return;
    if (list.some((item) => item.domain === domain)) return;
    list.push({ domain, guessed });
  };
  push(domainFromUrl(website));
  push(domainFromLogoUrl(logo));
  push(domainFromUrl(applyLink));

  const words = nameWords(company);
  const joined = words.join('');
  if (joined.length >= 3 && !/\d/.test(joined)) {
    for (const tld of ['com', 'io', 'ai', 'co', 'in', 'tech', 'jobs', 'works', 'app', 'dev']) {
      push(`${joined}.${tld}`, true);
    }
  }
  if (words.length >= 2) {
    const first = words[0];
    const last = words[words.length - 1];
    if (first.length >= 3 && BRAND_TLDS.has(last)) {
      // "Weekday Works" → weekday.works; only TLD-like second words, so a
      // generic name cannot grab an unrelated short domain.
      push(`${first}.${last}`, true);
    }
  }
  // Final safety net: the plain single-domain guess used by the frontend.
  const fallback = companyDomainFromName(company);
  if (fallback) push(fallback, true);
  return list;
}

const decodeAttr = (value) => String(value || '')
  .replace(/&amp;/gi, '&')
  .replace(/&#x2f;|&#47;/gi, '/')
  .replace(/&quot;/gi, '"');

/** Logo-like image URLs from a company homepage, in preference order. */
export function extractLogoUrlsFromHtml(html, pageUrl = '') {
  const source = String(html || '');
  const base = pageUrl || '';
  const out = [];
  const push = (raw) => {
    let value = decodeAttr(String(raw || '').trim());
    if (!value || /^data:/i.test(value)) return;
    try { value = new URL(value, base).toString(); } catch { return; }
    if (!/^https?:\/\//i.test(value)) return;
    if (/\.(?:css|js)(\?|$)/i.test(value)) return;
    if (!out.includes(value)) out.push(value);
  };
  const attr = (tag, name) => {
    const match = String(tag).match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
    return match ? (match[1] || match[2] || match[3] || '') : '';
  };
  const srcFromTag = (tag) => {
    const src = attr(tag, 'src');
    if (src) return src;
    const dataSrc = attr(tag, 'data-src');
    if (dataSrc) return dataSrc;
    const srcset = attr(tag, 'srcset');
    if (srcset) return srcset.split(',').map((part) => part.trim().split(/\s+/)[0]).filter(Boolean).pop() || '';
    return '';
  };

  // Header/brand images are the clearest company logo on most sites.
  for (const match of source.matchAll(/<img\b[^>]*>/gi)) {
    const tag = match[0];
    const hint = `${attr(tag, 'class')} ${attr(tag, 'id')} ${attr(tag, 'alt')} ${attr(tag, 'src')}`.toLowerCase();
    if (!/\b(logo|brand)\b/.test(hint)) continue;
    if (/\b(social|facebook|instagram|twitter|youtube|linkedin|trust|cookie|partner|client|customer|badge|award|payment)\b/.test(hint)) continue;
    push(srcFromTag(tag));
    if (out.length >= 1) break;
  }

  for (const match of source.matchAll(/<link\b[^>]*>/gi)) {
    const tag = match[0];
    const rel = attr(tag, 'rel').toLowerCase();
    if (!rel) continue;
    if (/\bapple-touch-icon(?:-precomposed)?\b/.test(rel)) push(attr(tag, 'href'));
    else if (/\b(?:shortcut\s+)?icon\b/.test(rel)) push(attr(tag, 'href'));
  }

  for (const match of source.matchAll(/<meta\b[^>]*>/gi)) {
    const tag = match[0];
    const key = (attr(tag, 'property') || attr(tag, 'name')).toLowerCase();
    if (key !== 'og:image' && key !== 'twitter:image') continue;
    const value = attr(tag, 'content');
    if (/\b(logo|brand)\b/i.test(value)) push(value);
  }
  return out.slice(0, 8);
}

async function imageOk(url) {
  try {
    const response = await fetch(url, {
      headers: { ...LOGO_HEADERS, Accept: 'image/*,*/*;q=0.8' },
      redirect: 'follow',
      signal: AbortSignal.timeout(7000),
    });
    const type = String(response.headers.get('content-type') || '').toLowerCase();
    const ok = response.ok && /(?:image\/|application\/octet-stream)/.test(type);
    try { await response.body?.cancel(); } catch { /* body already closed */ }
    return ok;
  } catch {
    return false;
  }
}

async function fetchHomePage(domain) {
  for (const url of [`https://${domain}`, `https://www.${domain}`]) {
    try {
      const response = await fetch(url, {
        headers: LOGO_HEADERS,
        redirect: 'follow',
        signal: AbortSignal.timeout(8000),
      });
      const type = String(response.headers.get('content-type') || '').toLowerCase();
      if (!response.ok || !/text\/html|application\/xhtml/.test(type)) {
        try { await response.body?.cancel(); } catch { /* ignore */ }
        continue;
      }
      return { html: await response.text(), finalUrl: response.url || url };
    } catch { /* try the next host */ }
  }
  return null;
}

async function clearbitDomain(company) {
  const cleanName = String(company || '')
    .replace(/\([^)]*\)/g, '')
    .replace(/\b(?:inc|ltd|llc|corp|technologies|the)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleanName.length < 2) return '';
  try {
    const response = await fetch(`https://autocomplete.clearbit.com/v1/companies/suggest?query=${encodeURIComponent(cleanName)}`, {
      headers: { 'User-Agent': LOGO_HEADERS['User-Agent'], Accept: 'application/json' },
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return '';
    const data = await response.json().catch(() => null);
    if (!Array.isArray(data) || !data.length) return '';
    const norm = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const wanted = norm(cleanName);
    const domainBase = (item) => norm(rootDomain(item?.domain || '').split('.')[0]);
    // Exact name or exact domain slug wins ("Certa" → Certa, not CertainTeed).
    const exact = data.find((item) => norm(item?.name) === wanted || domainBase(item) === wanted);
    // Otherwise accept a shorter brand name ("Weekday Works" → Weekday).
    const prefix = exact || data.find((item) => {
      const name = norm(item?.name);
      return name.length >= 4 && wanted.startsWith(name);
    });
    const domain = rootDomain(prefix?.domain || '');
    return domain && !isAtsHost(domain) ? domain : '';
  } catch {
    return '';
  }
}

async function resolveLogoForDomain(domain, { requireSite = false } = {}) {
  const sources = [];
  const push = (url) => { if (url && !sources.includes(url)) sources.push(url); };

  const hunter = `https://logos.hunter.io/${domain}`;
  if (await imageOk(hunter)) push(hunter);

  const page = await fetchHomePage(domain);
  if (requireSite && !page && !sources.length) return [];
  if (page) {
    for (const url of extractLogoUrlsFromHtml(page.html, page.finalUrl)) {
      if (sources.length >= 4) break;
      if (await imageOk(url)) push(url);
    }
  }
  if (sources.length < 3) {
    const google = `https://www.google.com/s2/favicons?domain=${domain}&sz=128`;
    if (await imageOk(google)) push(google);
    const duck = `https://icons.duckduckgo.com/ip3/${domain}.ico`;
    if (await imageOk(duck)) push(duck);
  }
  return sources.slice(0, 5);
}

function cacheKeyFor({ company, website, logo, applyLink }) {
  return [
    String(company || '').toLowerCase().trim(),
    domainFromUrl(website),
    domainFromLogoUrl(logo),
    domainFromUrl(applyLink),
  ].join('|');
}

/**
 * Find working logo URLs for a company. Returns
 * `{ domain, logo, sources }` — sources is ordered best-first and only holds
 * URLs that were verified to load an image.
 */
export async function resolveCompanyLogo(input = {}) {
  const company = String(input.company || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!company && !input.website) return { domain: '', logo: '', sources: [] };

  loadDiskCache();
  const key = cacheKeyFor(input);
  const cached = memoryCache.get(key);
  const ttl = cached?.result?.sources?.length ? CACHE_TTL_MS : EMPTY_CACHE_TTL_MS;
  if (cached && Date.now() - Number(cached.at || 0) < ttl) {
    return cached.result || { domain: '', logo: '', sources: [] };
  }

  const seen = new Set();
  const ordered = [];
  const companySlug = nameWords(company).join('');
  const add = (domain, requireSite) => {
    const clean = rootDomain(domain);
    if (!clean || seen.has(clean)) return;
    // A job board's own domain (Jobdexo) is still the employer when the company
    // has that exact name.
    const selfNamed = companySlug && clean.split('.')[0] === companySlug;
    if (isAtsHost(clean) && !selfNamed) return;
    seen.add(clean);
    ordered.push({ domain: clean, requireSite });
  };

  // Trusted hints first: explicit website, stored logo domain, non-ATS apply link.
  for (const item of candidateCompanyDomains({ ...input, company: '' })) {
    add(item.domain, false);
  }
  // A company whose own name is in the job-board list (Jobdexo) still owns its
  // domain; allow that one when the stored logo names it.
  const storedLogoDomain = logoUrlDomain(input.logo || '');
  if (storedLogoDomain && companySlug && storedLogoDomain.split('.')[0] === companySlug) {
    add(storedLogoDomain, false);
  }
  // Real-world domain lookup by company name (Clearbit autocomplete).
  const verified = await clearbitDomain(company);
  if (verified) add(verified, false);
  // Name guesses last; these must have a live homepage.
  for (const item of candidateCompanyDomains({ ...input, website: '', logo: '', applyLink: '' })) {
    add(item.domain, true);
  }

  let result = { domain: '', logo: '', sources: [] };
  const FAVICON_ONLY = /^https?:\/\/(?:www\.google\.com\/s2\/favicons|icons\.duckduckgo\.com)\//i;
  for (const candidate of ordered.slice(0, 14)) {
    let sources = [];
    try {
      sources = await resolveLogoForDomain(candidate.domain, { requireSite: candidate.requireSite });
    } catch {
      sources = [];
    }
    if (!sources.length) continue;
    const found = { domain: candidate.domain, logo: sources[0], sources };
    // A favicon-only match is kept as a fallback, but a real brand logo from
    // another candidate domain (or the real domain found via Clearbit) wins.
    // A name-guessed domain needs a real logo: a random parked site's favicon
    // must never replace the company initial.
    const hasRealLogo = sources.some((url) => !FAVICON_ONLY.test(url));
    if (candidate.requireSite && !hasRealLogo) continue;
    if (hasRealLogo || !result.sources.length) result = found;
    if (hasRealLogo) break;
  }

  memoryCache.set(key, { at: Date.now(), result });
  if (result.sources.length) saveDiskCache();
  return result;
}
