/**
 * Public job page reader.
 *
 * Reads a job posting from ATS APIs, JSON-LD or a rendered page and returns
 * normalized posting text/metadata. Extracted from server.js so jobs import,
 * admin tooling and resume tailoring share one implementation.
 */
import https from 'https';
import net from 'net';
import vm from 'vm';
import puppeteer from 'puppeteer-core';
import { getSystemChromePath } from '../../../shared/services/chrome-path.js';
import { workdayJobEndpoints, workdayCompanyName } from '../../../shared/services/workday-job.js';
import { employerSiteFromHtml, companyDomainsFromText, registrableDomain, isIgnoredSiteDomain } from '../../../shared/services/company-domain.js';
import { extractJobPostingJsonLd, extractJobPostingDescriptionHtml, validateJobDescription } from '../../../shared/services/job-analysis.js';
import { buildJobDraft, cleanJobDescriptionText, extractJobDescriptionContainerHtml } from '../../../shared/services/job-import.js';
import { isAvatureJobDetailPage, buildAvaturePostingPage } from '../../../shared/services/avature.js';
import { remember, hashKey } from '../../../shared/services/job-cache.js';
import { escapeHtml } from '../../../shared/utils/html.js';
import { cleanCompanyName, cleanRoleTitle } from '../../../../../landing-page/src/lib/jobIdentity.js';

function isPrivateHostname(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')
    || host.endsWith('.internal') || host.endsWith('.home.arpa') || host === 'metadata') return true;
  const kind = net.isIP(host);
  if (kind === 4) {
    const [a, b] = host.split('.').map(Number);
    return a === 0 || a === 10 || a === 127
      || (a === 169 && b === 254)          // link-local, cloud metadata
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 100 && b >= 64 && b <= 127) // CGNAT
      || a >= 224;
  }
  if (kind === 6) {
    return host === '::' || host === '::1' || /^f[cd]/.test(host) || host.startsWith('fe80') || host.startsWith('::ffff:');
  }
  return false;
}

function publicJobUrl(raw) {
  if (!String(raw || '').trim()) return null;
  let url;
  try { url = new URL(raw); } catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol)) return null;
  if (isPrivateHostname(url.hostname)) return null;
  return url;
}

function isJobErrorPage(pageUrl, html) {
  let path = '';
  try { path = new URL(pageUrl).pathname.toLowerCase(); } catch { path = ''; }
  if (/\/error(\/|$)|\/500(\/|$)/.test(path)) return true;
  const title = String(html || '').match(/<title>([^<]*)<\/title>/i)?.[1] || '';
  return /server error|500 internal|page not found|access denied/i.test(title);
}

const NON_APPLY_ASSET_RE = /\.(png|jpe?g|gif|svg|webp|ico|bmp|css|js|mjs|woff2?|ttf|eot|otf|pdf|json|xml|map)(\?|#|$)|\/(?:api\/images|images|assets|static|favicon|org-theme-logo|_next|error|500)(\/|$)/i;

function isValidApplyUrl(url, hostsRegex) {
  try {
    const parsed = new URL(url);
    if (!/^https?:$/i.test(parsed.protocol)) return false;
    if (!hostsRegex.test(parsed.hostname)) return false;
    if (NON_APPLY_ASSET_RE.test(parsed.pathname + parsed.search)) return false;
    if (/^\/api\//i.test(parsed.pathname)) return false;
    return true;
  } catch {
    return false;
  }
}

function extractApplyUrl(html, baseUrl) {
  const hosts = /greenhouse\.io|lever\.co|myworkdayjobs\.com|ashbyhq\.com|smartrecruiters\.com|icims\.com|workable\.com|jobvite\.com|taleo\.net/i;
  const baseIsAts = isValidApplyUrl(baseUrl, hosts);
  const anchorHrefs = [...String(html || '').matchAll(/<a\b[^>]*\bhref=["']([^"']+)["']/gi)].map((item) => item[1]);
  const texts = baseIsAts ? [] : [...String(html || '').matchAll(/https?:\/\/[^\s"'<>]+/gi)].map((item) => item[0]);
  for (const href of [...anchorHrefs, ...texts]) {
    try {
      const next = new URL(href, baseUrl).toString();
      if (isValidApplyUrl(next, hosts)) return next;
    } catch { }
  }
  return baseIsAts ? String(baseUrl || '') : '';
}

function prettifyCompanySlug(slug) {
  const key = String(slug || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const known = {
    angelone: 'Angel One',
    angel1: 'Angel One',
  };
  if (known[key]) return known[key];
  return String(slug || '')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

const ATS_HOST_HINTS = new Set([
  'greenhouse', 'lever', 'ashbyhq', 'ashby', 'myworkdayjobs', 'workday',
  'smartrecruiters', 'icims', 'workable', 'jobvite', 'taleo', 'mynexthire',
  'nextHire'.toLowerCase(), 'successfactors', 'oraclecloud', 'eightfold',
  'phenom', 'zoho', 'breezy', 'workable', 'careers',
]);

function companyFromHostname(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^www\./, '');
  if (!host) return '';
  const parts = host.split('.').filter(Boolean);
  // drop TLD + eTLD-ish tail (com, io, co, in...)
  const tlds = new Set(['com', 'io', 'co', 'in', 'org', 'net', 'ai', 'jobs', 'careers']);
  while (parts.length > 1 && tlds.has(parts[parts.length - 1])) parts.pop();
  // drop known ATS middle labels
  const filtered = parts.filter((p) => !ATS_HOST_HINTS.has(p));
  const slug = filtered[0] || parts[0] || '';
  if (!slug || slug === 'localhost' || /^\d+\.\d+\.\d+\.\d+$/.test(slug)) return '';
  return prettifyCompanySlug(slug);
}

function domainFromHostname(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^www\./, '');
  if (!host || host === 'localhost' || host.startsWith('127.') || host.startsWith('10.') || host.startsWith('192.168.')) return '';
  return host;
}

function cleanTitleText(str) {
  if (!str) return '';
  return String(str)
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/<[^>]+>/g, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/^(?:<|&lt;)?\s*Back to jobs\s*/i, '')
    .replace(/^Job Application for\s+/i, '')
    .replace(/^(?:application for|apply for)\s+/i, '')
    .replace(/^will require you to be based in [^.]*\.?\s*/i, '')
    .replace(/About the\s*(?:Department)?/i, '')
    .replace(/\s*-\s*Job Details.*/i, '')
    .replace(/\s*\|\s*Careers.*/i, '')
    .replace(/\s*-\s*Careers.*/i, '')
    .replace(/\s*-\s*Cloudflare.*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Read a <meta> value without tripping over the other quote character.
 * content="Intern (Bachelor's)" used to be cut at the apostrophe.
 */
function metaContent(html, names) {
  const wanted = names.map((name) => name.toLowerCase());
  for (const tag of String(html || '').matchAll(/<meta\b[^>]*>/gi)) {
    const raw = tag[0];
    const keyMatch = raw.match(/\b(?:property|name)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s">]+))/i) || [];
    const key = String(keyMatch[1] || keyMatch[2] || keyMatch[3] || '').trim().toLowerCase();
    if (!key || !wanted.includes(key)) continue;
    const contentMatch = raw.match(/\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s">]+))/i) || [];
    const value = String(contentMatch[1] || contentMatch[2] || contentMatch[3] || '').trim();
    if (value) return value;
  }
  return '';
}

const BRAND_EXTENSION_STOP = new Set([
  'is', 'are', 'was', 'were', 'and', 'or', 'the', 'for', 'with', 'has', 'had', 'will', 'can', 'not',
  'careers', 'career', 'jobs', 'job', 'team', 'teams', 'inc', 'ltd', 'limited', 'llc', 'corporation',
  'corp', 'news', 'blog', 'support', 'help', 'global', 'india', 'employees', 'values', 'benefits',
]);

/**
 * A careers site often brands the employer with a longer name than the ATS
 * tenant ("Honeywell" page whose text says "Honeywell Technologies"). Use the
 * longer form only when the posting itself repeats it.
 */
function expandBrandName(name, body) {
  const base = String(name || '').trim();
  if (!base || base.split(/\s+/).length > 2) return base;
  const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const counts = new Map();
  for (const match of String(body || '').matchAll(new RegExp(`\\b${escaped}\\s+([A-Z][A-Za-z&.'\u2019-]{2,24})\\b`, 'g'))) {
    const word = match[1];
    if (BRAND_EXTENSION_STOP.has(word.toLowerCase())) continue;
    counts.set(word, (counts.get(word) || 0) + 1);
  }
  let best = '';
  let bestCount = 0;
  for (const [word, count] of counts) {
    if (count > bestCount) { best = word; bestCount = count; }
  }
  return bestCount >= 2 ? `${base} ${best}` : base;
}

function extractJobMetadata(html, rawUrl, plainText = '', domLogo = '') {
  let title = '';
  let company = '';
  let logo = '';
  let location = '';
  let companyWebsite = '';
  let companyDomain = '';

  try {
    const urlObj = new URL(rawUrl);
    const hostname = urlObj.hostname.replace(/^www\./, '');
    const domain = domainFromHostname(hostname);

    // 1) Company: prefer ATS path slug (greenhouse/lever/ashby/workday), then the
    // site's own branding, else hostname.
    // e.g. angelone.mynexthire.com -> "Angel One" (NOT mynexthire, NOT Cloudflare)
    // An ATS host (ibqbjb.fa.ocs.oraclecloud.com) carries a tenant id, never a name.
    const hostLabels = hostname.split('.').filter(Boolean);
    // "careers.<brand>.com" is the employer's own site, not an ATS tenant host:
    // the brand label is what names the company (careers.wipro.com → Wipro).
    const atsHost = hostLabels.some((label) => ATS_HOST_HINTS.has(label) && label !== 'careers');
    const ogSiteName = metaContent(html, ['og:site_name', 'application-name']);
    const siteSegment = urlObj.pathname.match(/\/sites\/([^/]+)/i)?.[1] || '';
    if (hostname.includes('greenhouse.io') || hostname.includes('lever.co') || hostname.includes('ashbyhq.com') || hostname.includes('myworkdayjobs.com')) {
      const parts = urlObj.pathname.split('/').filter(Boolean);
      if (parts.length > 0 && !['jobs', 'embed'].includes(parts[0])) {
        company = prettifyCompanySlug(parts[0]);
      }
    }
    // "/sites/careers/" names the board, not the employer: skip generic labels.
    const genericSiteLabel = /^(?:careers?|jobs?|job|jobsearch|external|externalcareer|site|cxs?|home|en|us|in|candidateexperience|search|talent|apply)$/i;
    let siteName = '';
    if (siteSegment) {
      try { siteName = decodeURIComponent(siteSegment); } catch { siteName = siteSegment; }
    }
    if (!company && siteName && !genericSiteLabel.test(siteName)) company = prettifyCompanySlug(siteName);
    // Job boards brand themselves in og:site_name; the employer is in the page.
    const jobBoardHost = /(?:^|\.)(?:linkedin|indeed|glassdoor|naukri|instahyre|wellfound|foundit|shine|timesjobs|monster|ziprecruiter|simplyhired|dice)\./i.test(hostname);
    if (!company && !jobBoardHost && ogSiteName && !genericSiteLabel.test(ogSiteName)) company = ogSiteName;
    if (!company && !atsHost) company = companyFromHostname(hostname);
    if (!company && ogSiteName) company = ogSiteName;

    // 2) Company hint from page text: "About Angel One:" / "at Angel One" beats hostname guess.
    const atMatch = (html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] || '').match(/\s+at\s+([A-Z][A-Za-z0-9&.'\- ]{2,50})/i);
    if (atMatch && atMatch[1] && !/department|role|job|team|work|home/i.test(atMatch[1])) {
      company = atMatch[1].trim();
    }
    const aboutMatch = (plainText || html).match(/About\s+([A-Z][A-Za-z0-9&.'\- ]{2,40})\s*:/);
    if (aboutMatch && aboutMatch[1] && !/department|role|job|team/i.test(aboutMatch[1])) {
      company = aboutMatch[1].trim();
    }
    company = expandBrandName(company, plainText || '');

    // 2b) Employer website. On an ATS tenant host (inheritx.keka.com) the
    // employer's own site link lives in the page header; without it the
    // campaign could not tell same-named LinkedIn company pages apart.
    const siteFromHtml = employerSiteFromHtml(html, rawUrl);
    if (siteFromHtml) {
      companyWebsite = siteFromHtml;
      companyDomain = registrableDomain(siteFromHtml);
    }
    if (!companyDomain) {
      const fromText = companyDomainsFromText(plainText || '');
      if (fromText[0]) {
        companyDomain = fromText[0];
        companyWebsite = `https://${fromText[0]}`;
      }
    } else if (isIgnoredSiteDomain(companyDomain)) {
      companyWebsite = '';
      companyDomain = '';
    }

    // 3) Title candidates, in priority order (covers SPA shells like mynexthire).
    const candidates = [];
    const pushCandidate = (value, source = 'text') => {
      if (value) candidates.push({ value, source });
    };
    const ogTitle = metaContent(html, ['og:title', 'twitter:title']);
    if (ogTitle) pushCandidate(ogTitle, 'meta');
    // JSON-LD: "jobTitle" / "title" / "name"
    const ldBlocks = [...String(html).matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
    for (const block of ldBlocks) {
      try {
        const json = JSON.parse(block);
        const items = Array.isArray(json) ? json : [json];
        for (const item of items) {
          const t = item?.jobTitle || item?.title || (typeof item?.name === 'string' && item.name);
          if (t && String(t).length < 120) pushCandidate(String(t), 'jsonld');
          const hiringOrg = item?.hiringOrganization?.name;
          if (hiringOrg && !company) company = String(hiringOrg).trim();
        }
      } catch { }
    }
    // __NEXT_DATA__ / embedded state (mynexthire, Next.js boards)
    const nextData = html.match(/<script[^>]*id=["']__NEXT_DATA__["'[^>]*>([\s\S]*?)<\/script>/i);
    if (nextData?.[1]) {
      const m = nextData[1].match(/"(?:jobTitle|title|job_title|positionName)"\s*:\s*"([^"]{3,100})"/);
      if (m?.[1]) pushCandidate(m[1], 'state');
    }
    const anyJobKey = html.match(/"(?:jobTitle|job_title|positionName)"\s*:\s*"([^"]{3,100})"/);
    if (anyJobKey?.[1]) pushCandidate(anyJobKey[1], 'state');
    const h1 = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
    if (h1?.[1]) pushCandidate(h1[1], 'h1');
    const h2job = html.match(/<h2[^>]*>([^<]{4,100}(?:Intern|Engineer|Developer|Manager|Executive|Analyst|Designer|Specialist|Lead|Associate)[^<]{0,40})<\/h2>/i);
    if (h2job?.[1]) pushCandidate(h2job[1], 'h2');
    const titleTag = html.match(/<title[^>]*>([^<]*)<\/title>/i);
    if (titleTag?.[1]) pushCandidate(titleTag[1], 'title');
    // Plain-text pattern: "Agentic AI Intern" + "ID: 7189 | Fresher | Bengaluru"
    const textBlob = String(plainText || '');
    const idLine = textBlob.match(/^([A-Z][A-Za-z0-9&+\-./ ]{3,80})\s*\n\s*ID\s*:/m);
    if (idLine?.[1]) pushCandidate(idLine[1], 'text');

    for (const cand of candidates) {
      const cleaned = cleanTitleText(cand.value);
      if (!cleaned || cleaned.length < 3 || cleaned.length > 110) continue;
      if (/^(home|jobs|careers|job search|back to jobs)$/i.test(cleaned)) continue;
      // An h1 is the posting's own heading ("Software Engineering Intern -
      // Client (Mobile)"), so keep role qualifiers instead of cutting at the
      // first dash. Metadata/title tags usually carry "Role - Company" and are
      // trimmed to the first segment below.
      let t = cand.source === 'h1' ? cleanRoleTitle(cleaned) : cleaned;
      if (cand.source !== 'h1') {
        if (t.includes(' - ')) t = t.split(' - ')[0].trim();
        else if (t.includes(' | ')) t = t.split(' | ')[0].trim();
        else if (/\s+at\s+/i.test(t)) t = t.split(/\s+at\s+/i)[0].trim();
      }
      if (t.length >= 3) { title = t; break; }
    }

    // 4) Logo: og:image else clearbit of the REAL domain (not hardcoded). On an
    // ATS host the rendered header logo is the employer's own logo, while
    // og:image is often a square brand mark that looks broken on a job card.
    const ogImage = metaContent(html, ['og:image', 'og:image:url', 'twitter:image']);
    if (ogImage && /^https?:\/\//i.test(ogImage) && !ogImage.includes('default') && !ogImage.includes('avatar')) {
      logo = ogImage;
    } else if (domain && !atsHost) {
      // An ATS tenant host has no public logo to look up.
      logo = `https://logos.hunter.io/${domain}`;
    }
    const shareImage = /(?:social|share|banner|opengraph|og[-_]?image|preview|hero)/i.test(logo || '');
    if (domLogo && /^https?:\/\//i.test(domLogo) && (atsHost || !logo || shareImage)) {
      logo = domLogo;
    } else if (shareImage) {
      // A share banner is not a logo: fall back to the brand domain behind it.
      let brandHost = '';
      try { brandHost = new URL(logo).hostname.replace(/^www\./, ''); } catch { brandHost = ''; }
      const rootDomain = brandHost.split('.').slice(-2).join('.');
      if (rootDomain && rootDomain.includes('.')) logo = `https://logos.hunter.io/${rootDomain}`;
    }

    // 5) Location from text (default Hybrid only when nothing found).
    if (/hybrid/i.test(textBlob)) location = 'Hybrid';
    else if (/remote/i.test(textBlob)) location = 'Remote';
    else if (/on-site|onsite|in-office/i.test(textBlob)) location = 'On-site';
    else if (/bengaluru|bangalore/i.test(textBlob)) location = 'Bengaluru';
    else if (/hyderabad/i.test(textBlob)) location = 'Hyderabad';
    else if (/mumbai/i.test(textBlob)) location = 'Mumbai';
    else if (/chennai|delhi|gurugram|pune|kolkata|ahmedabad/i.test(textBlob)) location = textBlob.match(/chennai|delhi|gurugram|pune|kolkata|ahmedabad/i)[0].replace(/^\w/, (c) => c.toUpperCase());

  } catch (e) {
    console.warn('Metadata extraction warning:', e.message);
  }

  return {
    title: cleanTitleText(title) || 'Software Engineer',
    company: cleanCompanyName(company, 'Company'),
    logo: logo || '',
    location: location || 'Hybrid',
    companyWebsite,
    companyDomain,
  };
}

// Many career portals (Avature sites such as jobsearch.harman.com do this) serve
// an incomplete TLS chain. Node's built-in fetch rejects it with
// UNABLE_TO_VERIFY_LEAF_SIGNATURE, while browsers and curl repair the chain
// themselves. Retry those public job pages without chain verification (no
// cookies or credentials are sent).
const JOB_PAGE_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml',
  'Accept-Language': 'en-US,en;q=0.9',
};
const INCOMPLETE_TLS_CHAIN = /UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_GET_ISSUER_CERT_LOCALLY|CERT_UNTRUSTED|DEPTH_ZERO_SELF_SIGNED_CERT/;

function fetchPublicPageWithRelaxedTls(targetUrl, { headers = JOB_PAGE_HEADERS, timeoutMs = 20000, maxRedirects = 5 } = {}) {
  return new Promise((resolve, reject) => {
    let current;
    try { current = new URL(targetUrl); } catch { reject(new Error('Invalid URL')); return; }
    if (current.protocol !== 'https:') { reject(new Error('Only https job pages can use the relaxed reader.')); return; }
    const req = https.get(current, {
      headers: { ...headers, 'Accept-Encoding': 'identity' },
      rejectUnauthorized: false,
      timeout: timeoutMs,
    }, (response) => {
      const status = response.statusCode || 0;
      if (status >= 300 && status < 400 && response.headers.location && maxRedirects > 0) {
        response.resume();
        let nextUrl;
        try { nextUrl = new URL(response.headers.location, current).toString(); } catch { reject(new Error('Bad redirect')); return; }
        fetchPublicPageWithRelaxedTls(nextUrl, { headers, timeoutMs, maxRedirects: maxRedirects - 1 }).then(resolve, reject);
        return;
      }
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({
        ok: status >= 200 && status < 300,
        status,
        url: current.toString(),
        text: Buffer.concat(chunks).toString('utf8'),
      }));
      response.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

// Some ATS APIs (notably Workday) answer Node's fetch client with an HTTP 429
// challenge page while the same request over a plain https.get returns JSON.
// This small reader keeps the request simple so those APIs stay readable.
function httpsGetText(targetUrl, { headers = {}, timeoutMs = 20000, maxRedirects = 3 } = {}) {
  return new Promise((resolve, reject) => {
    let current;
    try { current = new URL(targetUrl); } catch { reject(new Error('Invalid URL')); return; }
    if (current.protocol !== 'https:') { reject(new Error('Only https links are supported.')); return; }
    const req = https.get(current, {
      headers: { 'Accept-Encoding': 'identity', ...headers },
      timeout: timeoutMs,
    }, (response) => {
      const status = response.statusCode || 0;
      if (status >= 300 && status < 400 && response.headers.location && maxRedirects > 0) {
        response.resume();
        let nextUrl;
        try { nextUrl = new URL(response.headers.location, current).toString(); } catch { reject(new Error('Bad redirect')); return; }
        httpsGetText(nextUrl, { headers, timeoutMs, maxRedirects: maxRedirects - 1 }).then(resolve, reject);
        return;
      }
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({
        ok: status >= 200 && status < 300,
        status,
        text: Buffer.concat(chunks).toString('utf8'),
      }));
      response.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

async function fetchJobPageHtml(url) {
  try {
    const response = await fetch(url, {
      headers: JOB_PAGE_HEADERS,
      redirect: 'follow',
      signal: AbortSignal.timeout(15000),
    });
    const text = await response.text();
    if (response.ok) return { ok: true, status: response.status, url: response.url || url, text };
    // Some career sites block Node's fetch client with 429/403 while a plain
    // https.get request succeeds (same reader as the Workday API below).
    if (response.status === 429 || response.status === 403) {
      const plain = await httpsGetText(url, { headers: JOB_PAGE_HEADERS, timeoutMs: 15000 }).catch(() => null);
      if (plain?.ok) return { ok: true, status: plain.status, url, text: plain.text };
    }
    return { ok: false, status: response.status, url: response.url || url, text };
  } catch (error) {
    const code = String(error?.cause?.code || error?.code || '');
    if (!INCOMPLETE_TLS_CHAIN.test(code)) throw error;
    return fetchPublicPageWithRelaxedTls(url);
  }
}

async function fetchJobTextUncached(url) {
  const greenhouseJob = async () => {
    let source;
    try { source = new URL(url); } catch { return null; }
    if (!/^(?:www\.)?hackerrank\.com$/i.test(source.hostname) || source.pathname !== '/careers/job') return null;
    const id = source.searchParams.get('id');
    if (!/^\d+$/.test(String(id || ''))) return null;

    const response = await fetch(`https://boards-api.greenhouse.io/v1/boards/hackerrank/jobs/${id}`, {
      headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(15000),
    });
    if (response.status === 404) throw new Error('That HackerRank job could not be found. Check that the job link is still active.');
    if (!response.ok) throw new Error(`HackerRank job service returned ${response.status}.`);
    const data = await response.json();
    if (!data || String(data.id) !== String(id) || typeof data.content !== 'string') {
      throw new Error('HackerRank returned an incomplete job posting.');
    }
    // HackerRank now hosts its careers page on Sherpa, but the page itself
    // loads the real posting from this public Greenhouse endpoint. Fetching
    // the source directly avoids receiving only the "Untitled" shell page.
    const decode = (value) => String(value || '')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;|&#x27;/gi, "'")
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>');
    const content = decode(data.content);
    const applyUrl = typeof data.absolute_url === 'string' ? data.absolute_url : '';
    return {
      html: `<h1>${decode(data.title)}</h1><meta property="og:title" content="${decode(data.title)}"><a href="${applyUrl}">Apply</a>${content}`,
      finalUrl: url,
    };
  };

  const browserJob = async () => {
    const executablePath = getSystemChromePath();
    if (!executablePath) throw new Error('A browser is required to read this job page. Paste the complete job description instead.');

    const browser = await puppeteer.launch({ headless: true, executablePath, args: ['--no-sandbox', '--disable-setuid-sandbox'] });
    try {
      const page = await browser.newPage();
      await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36');
      await page.goto(url, { waitUntil: 'networkidle2', timeout: 45000 }).catch(() => {});
      // Some career sites (notably IBM) first return an AWS WAF shell and
      // populate the actual posting asynchronously after the challenge is
      // solved. Do not treat that short shell as a usable job description.
      await page.waitForFunction(() => {
        const text = document.body?.innerText?.trim() || '';
        return text.length >= 600 && /responsibilities|required technical|preferred technical|qualifications|about the role|your role|job description/i.test(text);
      }, { timeout: 45000 }).catch(() => {});
      const dom = await page.evaluate(() => {
        const pick = (selectors) => {
          for (const selector of selectors) {
            const el = document.querySelector(selector);
            const value = (el && el.innerText) || '';
            if (value.trim().length > 200) return value;
          }
          return '';
        };
        // The posting itself, without the page's navigation/footer. LinkedIn
        // uses .show-more-less-html__markup; many ATS pages use similar wrappers.
        const pickBody = (selectors) => {
          for (const selector of selectors) {
            const el = document.querySelector(selector);
            if (el && (el.innerText || '').trim().length > 200) {
              return { html: el.innerHTML, text: el.innerText };
            }
          }
          return null;
        };
        const badLogo = /icons8|social|facebook|instagram|twitter|linkedin icon|youtube|data:|sprite|placeholder|avatar|spinner|cookielaw|onetrust|trustarc|cookiebot|consent/i;
        let domLogo = '';
        for (const img of [...document.querySelectorAll('header img, nav img, img')]) {
          const src = img.currentSrc || img.src || '';
          if (!/^https?:\/\//i.test(src) || badLogo.test(src)) continue;
          // Cookie-consent widgets carry their own vendor logos.
          if (img.closest('[id*="onetrust"], [class*="onetrust"], [id*="cookie"], [class*="cookie"], [id*="consent"], [class*="consent"]')) continue;
          const alt = String(img.alt || '');
          if (!/logo|brand/i.test(alt) && !/logo|brand/i.test(src)) continue;
          if (img.naturalWidth && img.naturalWidth < 24) continue;
          domLogo = src;
          break;
        }
        return {
          domLogo,
          jobBody: pickBody([
            '.job-description-container',
            '.show-more-less-html__markup',
            '.description__text',
            '.jobs-description__content',
            '.jobs-description',
            '[data-testid="job-description"]',
            '.job-description',
            '#job-description',
          ]),
          article: pick(['article']),
          main: pick(['main', '[role="main"]', '#content', '#main']),
          body: document.body?.innerText || '',
        };
      });
      return {
        html: await page.content(),
        text: dom.body,
        domLogo: dom.domLogo,
        domRoot: { article: dom.article, main: dom.main },
        jobBody: dom.jobBody,
        finalUrl: page.url(),
      };
    } finally {
      await browser.close().catch(() => {});
    }
  };

  // Keep the block structure of the page: the admin panel formats the posting
  // into headings and bullets, which is impossible once everything is one line.
  const htmlNamedEntities = {
    nbsp: ' ', amp: '&', quot: '"', apos: "'", lt: '<', gt: '>',
    rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', mdash: '—', ndash: '–',
    hellip: '…', bull: '•', middot: '·', copy: '©', reg: '®', trade: '™', times: '×',
  };
  const decodeNumericEntities = (value) => String(value || '')
    .replace(/&#x([0-9a-f]+);/gi, (match, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    })
    .replace(/&#(\d+);/g, (match, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    });
  const decodeNamedEntities = (value) => String(value || '')
    .replace(/&([a-z][a-z0-9]+);/gi, (match, name) => {
      const lower = name.toLowerCase();
      return Object.prototype.hasOwnProperty.call(htmlNamedEntities, lower) ? htmlNamedEntities[lower] : match;
    });

  const htmlToLines = (source) => decodeNamedEntities(decodeNumericEntities(String(source || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li[^>]*>/gi, '\n• ')
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article|ul|ol|table)>/gi, '\n')
    .replace(/<h([1-6])[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')))
    .split('\n')
    .map((line) => line.replace(/[ \t\u00a0]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');

  // JSON-LD descriptions arrive either as markup or as escaped markup; decode
  // it first so htmlToLines still sees the real <li>/<h2> structure.
  const decodeEntities = (value) => decodeNamedEntities(decodeNumericEntities(String(value || '')))
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&#x27;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&');

  // Prose lines a real posting has. SPA shells only send theme/config blobs,
  // so their page text scores zero here even when the HTML is large.
  const proseScore = (value) => String(value || '')
    .split('\n')
    .filter((line) => {
      const trimmed = line.trim();
      if (trimmed.length < 50 || trimmed.length > 600) return false;
      if (/[{}]/.test(trimmed) || trimmed.split(':').length > 3) return false;
      return /[.!?]$/.test(trimmed) || trimmed.startsWith('• ');
    }).length;

  const parse = ({ html, text, finalUrl, domLogo = '', domRoot = {}, jobBody = null, metaOverride = null }) => {
    if (isJobErrorPage(finalUrl || url, html)) throw new Error('That link opened an error page instead of the job. Paste the job posting address from the browser address bar.');
    const jsonLd = extractJobPostingJsonLd(html);
    const bodyText = text ? String(text) : htmlToLines(html);
    // Career pages repeat their navigation and consent banner in the footer.
    // Prefer the rendered article/main, but never let a "preview card" fragment
    // win over the full posting: the candidate with the most real prose wins.
    const bestText = [
      { text: bodyText.trim(), score: proseScore(bodyText) },
      { text: String(domRoot?.article || '').trim(), score: proseScore(domRoot?.article) + 2 },
      { text: String(domRoot?.main || '').trim(), score: proseScore(domRoot?.main) + 2 },
    ]
      .filter((candidate) => candidate.text.length >= 800)
      .sort((a, b) => b.score - a.score)[0];
    const pageText = (bestText?.text || bodyText).slice(0, 30000);

    // Career sites built as single-page apps (Twilio/Eightfold and other ATS
    // shells) ship an empty body and render the posting with JavaScript, so the
    // fetched text is only the site's theme/navigation blob. Their JSON-LD
    // JobPosting still carries the whole posting, so use that copy whenever it
    // describes the job better than the page markup does.
    const jsonLdHtml = extractJobPostingDescriptionHtml(html);
    const jsonLdText = jsonLdHtml ? htmlToLines(decodeEntities(jsonLdHtml)).slice(0, 30000) : '';
    // A dedicated job-body container (Keka's .job-description-container,
    // LinkedIn's .show-more-less-html__markup, common ATS description wrappers)
    // is the posting itself. Prefer it over the full page, which also carries
    // navigation, sign-in prompts and job lists.
    const staticJobBodyHtml = jobBody?.html ? '' : extractJobDescriptionContainerHtml(html);
    const containerText = jobBody?.html
      ? htmlToLines(jobBody.html)
      : (staticJobBodyHtml ? htmlToLines(staticJobBodyHtml) : String(jobBody?.text || '').trim());
    const useContainer = containerText.length >= 300 && proseScore(containerText) >= 2;
    // A valid JobPosting JSON-LD carries the posting's own copy. Job boards and
    // aggregator pages wrap the same posting in navigation, promo blocks and
    // footer menus, so the clean structured copy is preferred over the page
    // text whenever it is substantial.
    const jsonLdLines = jsonLdText.split('\n').filter((line) => line.trim().length >= 20).length;
    const preferJsonLd = jsonLdText.length >= 300 && (proseScore(jsonLdText) >= 2 || jsonLdLines >= 4);
    const plainText = useContainer
      ? containerText.slice(0, 30000)
      : (preferJsonLd ? jsonLdText : (pageText.length >= 300 ? pageText : (jsonLdText || pageText)));
    const meta = {
      ...extractJobMetadata(html, finalUrl || url, plainText, domLogo),
      ...(metaOverride || {}),
    };

    // The rendered page still carries navigation, sign-in prompts, applicant
    // counts and "People also viewed" lists. Keep only the posting itself so the
    // saved description and the keyword analysis never see site chrome.
    const cleanedText = cleanJobDescriptionText(plainText) || plainText;
    const posting = validateJobDescription({
      title: jsonLd?.title || meta.title,
      company: jsonLd?.company || meta.company,
      description: jsonLd?.description || cleanedText,
    });
    return {
      text: posting.description,
      rawText: plainText,
      posting,
      openUrl: finalUrl || url,
      applyUrl: extractApplyUrl(html, finalUrl || url),
      meta,
    };
  };

  // Workday career sites (company.wdN.myworkdayjobs.com) render the posting in
  // the browser, and the shell page carries no readable text at all — a plain
  // fetch and a headless render both come back empty, which used to make every
  // Workday link look unreadable. Each Workday site publishes the same posting
  // as JSON at /wday/cxs/<tenant>/<site>/job/<path>, so read that instead.
  const workdayJob = async () => {
    const workday = workdayJobEndpoints(url);
    if (!workday) return null;

    let data = null;
    for (const apiUrl of workday.apiUrls) {
      const response = await httpsGetText(apiUrl, {
        headers: {
          Accept: 'application/json',
          'Accept-Language': 'en-US,en;q=0.9',
          Referer: workday.finalUrl,
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        },
      });
      if (response.status === 404 || response.status === 400 || response.status === 406) continue;
      if (!response.ok) throw new Error(`Workday returned ${response.status} for that job link.`);
      try { data = JSON.parse(response.text); } catch { data = null; }
      const foundBody = typeof data?.jobPostingInfo?.jobDescription === 'string' ? data.jobPostingInfo.jobDescription.trim() : '';
      if (foundBody) break;
    }
    const info = data?.jobPostingInfo;
    const body = typeof info?.jobDescription === 'string' ? info.jobDescription.trim() : '';
    if (!body) return null;

    const title = String(info.title || '').trim();
    const locations = [info.location, ...(Array.isArray(info.additionalLocations) ? info.additionalLocations : [])]
      .map((value) => String(value || '').trim())
      .filter(Boolean);
    const location = [...new Set(locations)].join(', ');
    const company = prettifyCompanySlug(workdayCompanyName({
      organizationName: data?.hiringOrganization?.name,
      site: workday.site,
      tenant: workday.tenant,
    })) || prettifyCompanySlug(workday.tenant);

    // A JSON-LD JobPosting carries the real description markup, so the shared
    // parser keeps the headings and bullets Workday sends.
    const posting = {
      '@context': 'https://schema.org/',
      '@type': 'JobPosting',
      title,
      description: body,
      hiringOrganization: { '@type': 'Organization', name: company },
      ...(location ? { jobLocation: { '@type': 'Place', address: { '@type': 'PostalAddress', addressLocality: location } } } : {}),
      ...(info.jobReqId || info.jobRequisitionId ? { identifier: { '@type': 'PropertyValue', name: company, value: String(info.jobReqId || info.jobRequisitionId) } } : {}),
      ...(info.timeType ? { employmentType: String(info.timeType) } : {}),
      ...(info.postedOn ? { datePosted: String(info.postedOn) } : {}),
    };
    const titleHtml = escapeHtml(title);
    return {
      html: `<!doctype html><html><head><title>${titleHtml}</title>`
        + `<meta property="og:title" content="${titleHtml}">`
        + `<meta property="og:site_name" content="${escapeHtml(company)}">`
        + `<script type="application/ld+json">${JSON.stringify(posting).replace(/</g, '\\u003c')}</script>`
        + `</head><body><h1>${titleHtml}</h1>`
        + `<p>${escapeHtml(company)} · ${escapeHtml(location)}</p>${body}</body></html>`,
      text: `${title}\n${company} · ${location}\n${htmlToLines(body)}`,
      metaOverride: location ? { location } : null,
      // Drop tracking params (fbclid/utm…) so the stored apply link is the
      // canonical posting address.
      finalUrl: workday.finalUrl,
    };
  };

  // Only the employer's own header logo is wanted here; the page text comes
  // from the HCM API below.
  const renderedLogo = async (pageUrl) => {
    const executablePath = getSystemChromePath();
    if (!executablePath) return '';
    let browser;
    try {
      browser = await puppeteer.launch({ headless: true, executablePath, args: ['--no-sandbox', '--disable-setuid-sandbox'] });
      const page = await browser.newPage();
      await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
      await page.waitForSelector('header img, nav img, [class*="logo"] img', { timeout: 8000 }).catch(() => {});
      return await page.evaluate(() => {
        const bad = /icons8|social|facebook|instagram|twitter|youtube|data:|sprite|placeholder|avatar|cookielaw|onetrust|consent/i;
        for (const img of [...document.querySelectorAll('header img, nav img, [class*="logo"] img')]) {
          const src = img.currentSrc || img.src || '';
          if (!/^https?:\/\//i.test(src) || bad.test(src)) continue;
          const alt = String(img.alt || '');
          if (!/logo|brand/i.test(alt) && !/logo|brand/i.test(src)) continue;
          return src;
        }
        return '';
      });
    } catch {
      return '';
    } finally {
      await browser.close().catch(() => {});
    }
  };

  // Oracle Cloud HCM (Candidate Experience) renders its postings in the browser
  // and sometimes serves only a preview card — which produced a half posting plus
  // the site's footer menu. Every CE site publishes the full requisition at
  // /hcmRestApi/.../recruitingCEJobRequisitionDetails, so read that instead.
  const oracleJob = async () => {
    let source;
    try { source = new URL(url); } catch { return null; }
    if (!/(?:^|\.)oraclecloud\.com$/i.test(source.hostname)) return null;
    const segments = source.pathname.match(/\/hcmUI\/CandidateExperience\/[^/]+\/sites\/([^/]+)\/job\/([^/?#]+)/i);
    if (!segments) return null;
    const decodePart = (value) => { try { return decodeURIComponent(value); } catch { return value; } };
    const siteName = decodePart(segments[1]);
    const jobId = decodePart(segments[2]);

    let siteNumber = '';
    try {
      const pageRes = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'text/html' },
        signal: AbortSignal.timeout(15000),
      });
      if (pageRes.ok) {
        const pageHtml = await pageRes.text();
        siteNumber = (pageHtml.match(/siteNumber["'\s:=]+["']?(CX_\d+)/i) || pageHtml.match(/sites\/(CX_\d+)/i) || [])[1] || '';
      }
    } catch { /* fall back to the defaults */ }

    let item = null;
    let usedSite = siteNumber;
    for (const candidate of [...new Set([siteNumber, 'CX_1', 'CX_1001', 'CX_2'].filter(Boolean))]) {
      const apiUrl = `https://${source.hostname}/hcmRestApi/resources/latest/recruitingCEJobRequisitionDetails`
        + `?expand=all&onlyData=true&finder=ById;Id=%22${encodeURIComponent(jobId)}%22,siteNumber=${encodeURIComponent(candidate)}`;
      try {
        const res = await fetch(apiUrl, {
          headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0' },
          signal: AbortSignal.timeout(20000),
        });
        if (!res.ok) continue;
        const data = await res.json().catch(() => null);
        const found = data?.items?.[0];
        if (found && String(found.Id || '') === jobId) { item = found; usedSite = candidate; break; }
      } catch { /* try the next site number */ }
    }
    if (!item) return null;

    let siteLogo = '';
    try {
      const settingsRes = await fetch(`https://${source.hostname}/hcmRestApi/CandidateExperience/en/siteSettings/${encodeURIComponent(usedSite)}`, {
        headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(15000),
      });
      if (settingsRes.ok) {
        const settings = await settingsRes.json().catch(() => null);
        const logo = String(settings?.app?.logo || settings?.logo || '').trim();
        // Staging hosts (…-dev1…) are not reachable from the public app.
        if (/^https?:\/\//i.test(logo) && !/-dev\d*\./i.test(new URL(logo).hostname)) siteLogo = logo;
      }
    } catch { /* the logo is optional */ }

    const section = (heading, value) => (String(value || '').trim() ? `<h2>${heading}</h2>${value}` : '');
    const bodyHtml = [
      section('Job Description', item.ExternalDescriptionStr),
      section('Responsibilities', item.ExternalResponsibilitiesStr),
      section('Qualifications', item.ExternalQualificationsStr),
      section('About Us', item.CorporateDescriptionStr || item.OrganizationDescriptionStr),
    ].join('\n');
    const title = String(item.Title || '').trim();
    const location = String(item.PrimaryLocation || '').trim();
    const titleHtml = escapeHtml(title);

    return {
      html: `<!doctype html><html><head><title>${titleHtml}</title>`
        + `<meta property="og:title" content="${titleHtml}">`
        + `<meta property="og:site_name" content="${escapeHtml(siteName)}">`
        + `${siteLogo ? `<meta property="og:image" content="${escapeHtml(siteLogo)}">` : ''}`
        + `</head><body><h1>${titleHtml}</h1><p>${escapeHtml(location)}</p>${bodyHtml}</body></html>`,
      domLogo: siteLogo,
      finalUrl: `${source.origin}${source.pathname}`,
    };
  };

  // Zoho Recruit career sites (company.zohorecruit.com/jobs/Careers/...) embed the
  // posting as structured JSON in a script tag (`var jobs = JSON.parse('...')`).
  const zohoJob = async () => {
    let source;
    try { source = new URL(url); } catch { return null; }
    if (!/(?:^|\.)zohorecruit\.(?:com|in|eu|com\.au)$/i.test(source.hostname)) return null;

    const response = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) return null;
    const pageHtml = await response.text();

    const match = pageHtml.match(/(var\s+jobs\s*=\s*JSON\.parse\('[\s\S]*?'\);)/);
    if (!match) return null;

    let jobs = null;
    try {
      const sandbox = {};
      vm.runInNewContext(match[1], sandbox);
      jobs = sandbox.jobs;
    } catch {
      return null;
    }
    const job = Array.isArray(jobs) ? jobs[0] : jobs;
    if (!job || typeof job !== 'object') return null;

    const title = String(job.Posting_Title || job.Job_Opening_Name || '').trim();
    const descHtml = String(job.Job_Description || job.Description || '').trim();
    if (!descHtml) return null;

    const companyMeta = pageHtml.match(/<meta\s+property=["']og:site_name["']\s+content=["'](.*?)["']/i)
      || pageHtml.match(/<meta\s+name=["']application-name["']\s+content=["'](.*?)["']/i);
    let company = companyMeta ? companyMeta[1].trim() : '';
    if (!company) {
      const titleTag = pageHtml.match(/<title>(.*?)<\/title>/i);
      if (titleTag && titleTag[1].includes(' - ')) {
        company = titleTag[1].split(' - ')[0].trim();
      }
    }
    if (!company) {
      const sub = source.hostname.split('.')[0];
      company = sub.charAt(0).toUpperCase() + sub.slice(1);
    }

    const locParts = [job.City, job.State, job.Country].map((v) => String(v || '').trim()).filter(Boolean);
    const location = locParts.join(', ') || 'India';

    const posting = {
      '@context': 'https://schema.org/',
      '@type': 'JobPosting',
      title,
      description: descHtml,
      hiringOrganization: { '@type': 'Organization', name: company },
      ...(location ? { jobLocation: { '@type': 'Place', address: { '@type': 'PostalAddress', addressLocality: location } } } : {}),
      ...(job.Job_Type ? { employmentType: String(job.Job_Type) } : {}),
    };

    const titleHtml = escapeHtml(title);
    return {
      html: `<!doctype html><html><head><title>${titleHtml}</title>`
        + `<meta property="og:title" content="${titleHtml}">`
        + `<meta property="og:site_name" content="${escapeHtml(company)}">`
        + `<script type="application/ld+json">${JSON.stringify(posting).replace(/</g, '\\u003c')}</script>`
        + `</head><body><h1>${titleHtml}</h1><p>${escapeHtml(location)}</p>${descHtml}</body></html>`,
      text: `${title}\n${company} · ${location}\n${htmlToLines(descHtml)}`,
      finalUrl: `${source.origin}${source.pathname}`,
    };
  };

  let fetchError;
  try {
    const workday = await workdayJob();
    if (workday) return parse(workday);
  } catch (error) {
    fetchError = error;
  }

  try {
    const oracle = await oracleJob();
    if (oracle) {
      // The REST payload is authoritative; the rendered page only supplies the
      // employer's own header logo when it loads in time.
      const logo = await renderedLogo(url).catch(() => '');
      return parse({ ...oracle, domLogo: logo || oracle.domLogo });
    }
  } catch (error) {
    fetchError = error;
  }

  try {
    const greenhouse = await greenhouseJob();
    if (greenhouse) return parse(greenhouse);
  } catch (error) {
    fetchError = error;
  }

  try {
    const zoho = await zohoJob();
    if (zoho) return parse(zoho);
  } catch (error) {
    fetchError = error;
  }

  let staticParsed = null;
  try {
    const page = await fetchJobPageHtml(url);
    const html = page.text;
    if (page.ok && !isJobErrorPage(page.url || url, html)) {
      // Avature-hosted career portals (for example jobsearch.harman.com) ship
      // the whole posting server-rendered, with label/value job facts and a
      // description article. Read that structure directly instead of the page
      // chrome, so no headless browser is needed.
      if (isAvatureJobDetailPage(html)) {
        const avature = buildAvaturePostingPage(html, page.url || url);
        if (avature) return parse(avature);
      }
      const parsed = parse({ html, finalUrl: page.url || url });
      // A WAF/cookie shell (notably careers.ibm.com) can be long enough to pass
      // the length check while carrying no posting at all. Accept the static
      // read only when it has real job prose; otherwise render it in Chrome
      // below, which waits for the posting to load.
      if (proseScore(parsed.text) >= 5 || parsed.text.length >= 2500) return parsed;
      // Keep a short-but-valid read as a last resort in case Chrome is missing.
      if (parsed.text.length >= 800) staticParsed = parsed;
    }
    fetchError = new Error('The job page was blocked or did not contain a usable posting.');
  } catch (error) {
    fetchError = error;
  }

  // Career sites such as HackerRank render the actual posting in the browser.
  // Retry those pages with a real headless Chrome before asking the user to paste text.
  try { return parse(await browserJob()); } catch (browserError) {
    if (staticParsed) return staticParsed;
    const browserUnavailable = browserError?.message?.includes('browser is required')
      || /failed to launch|browser process|ENOENT|spawn/i.test(browserError?.message || '');
    if (browserUnavailable) {
      // Report the specific reader failure (for example a closed Workday link)
      // before falling back to the browser hint.
      if (fetchError?.message && !/blocked or did not contain a usable posting/i.test(fetchError.message)) throw fetchError;
      throw new Error('The job page needs a browser to render, but the server browser is not available. Paste the complete job description instead.');
    }
    throw fetchError?.message?.includes('timeout')
      ? new Error('The job page timed out before its description could be read. Paste the complete job description or try again.')
      : new Error('That page is not a usable job posting. Paste the job description and role title.');
  }
}

/**
 * 24h cache + single-flight around the expensive job reader.
 *
 * Ten candidates opening the same Amazon/Google posting in the same minute now
 * share one fetch (and at most one headless Chrome), instead of ten browsers
 * and ten identical parses. `remember()` never caches a rejection, so a real
 * fetch error still surfaces and can be retried.
 */
const JOB_TEXT_TTL_MS = Number(process.env.JOB_TEXT_CACHE_TTL_MS || 24 * 60 * 60 * 1000);

function fetchJobText(url) {
  const key = `job:fetch:${hashKey(String(url || '').trim().toLowerCase())}`;
  return remember(key, () => fetchJobTextUncached(url), { ttlMs: JOB_TEXT_TTL_MS });
}


export { fetchJobText, publicJobUrl, extractJobMetadata, cleanTitleText, NON_APPLY_ASSET_RE, companyFromHostname };
