/**
 * Official LinkedIn company page discovery and identity verification.
 *
 * Given a job application URL (Greenhouse, Lever, Ashby, SmartRecruiters,
 * Workday, or any custom career page), this module:
 *   1. Extracts company identity from the job page (JSON-LD, Open Graph,
 *      embedded ATS metadata, explicit website lines, canonical URLs).
 *   2. Follows official company website redirects to capture the canonical
 *      website and reads header/footer/JSON-LD social links for direct
 *      `linkedin.com/company/...` links.
 *   3. Falls back to the project's existing search providers (Brave, SerpAPI,
 *      Bing, Tavily, Exa, Google CSE) when the website does not link directly.
 *   4. Scores every candidate strictly (0-100) and refuses to let a high score
 *      override a contradictory identity signal (e.g. Ritual Vitamins vs Ritual).
 *   5. Caches results with timestamps and evidence, and supports manual
 *      corrections that automated runs never overwrite.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { fetchText } from '../../modules/jobs/services/feed/http.js';
import { searchCareerPages } from '../../modules/jobs/services/feed/discovery.js';
import { detectAtsFromUrl } from '../../modules/jobs/services/feed/company-registry.js';
import {
  registrableDomain,
  siteRootDomain,
  sameSiteDomain,
  isIgnoredSiteDomain,
  companyDomainsFromText,
} from './company-domain.js';
import { cleanOneLine, htmlToText, decodeHtml } from '../../modules/jobs/services/feed/normalize.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
const DEFAULT_CACHE_FILE = path.join(ROOT_DIR, 'data', 'company-linkedin-cache.json');
const VERIFIED_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const UNRESOLVED_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

const PLACEHOLDER_SLUGS = new Set([
  'unavailable', 'unknown', 'not-found', 'not_found', 'none', 'null',
  'undefined', 'company', 'feed', 'jobs', 'people', 'about', 'posts',
  'setup', 'admin', 'search', 'share', 'login', 'signup',
]);

const LEGAL_SUFFIX_RE = /\b(incorporated|inc\.?|corporation|corp\.?|company|co\.?|limited|ltd\.?|llc|plc|pvt\.?|private|technologies|technology|solutions|services|labs|group|holdings)\b/gi;

const INDUSTRY_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'were',
  'have', 'has', 'had', 'will', 'would', 'about', 'your', 'our', 'their',
  'team', 'work', 'role', 'company', 'build', 'building', 'help', 'world',
  'people', 'new', 'more', 'most', 'into', 'over', 'some', 'such', 'than',
  'then', 'they', 'them', 'also', 'can', 'all', 'not', 'but', 'you', 'who',
  'looking', 'join', 'experience', 'years', 'skills', 'required', 'preferred',
  'apply', 'job', 'position', 'opportunity', 'full', 'time', 'remote', 'office',
  'based', 'located', 'benefits', 'salary', 'equity', 'health', 'software',
  'engineer', 'engineering', 'developer', 'product', 'senior', 'junior',
  'intern', 'internship', 'global', 'india', 'united', 'states', 'california',
]);

/* ------------------------------------------------------------------ */
/* Normalization & URL helpers                                         */
/* ------------------------------------------------------------------ */

export function normalizeCompanyLabel(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(LEGAL_SUFFIX_RE, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function companyNamesMatch(a, b) {
  const left = normalizeCompanyLabel(a);
  const right = normalizeCompanyLabel(b);
  if (!left || !right) return false;
  if (left === right) return true;
  if (left.length >= 4 && right.length >= 4 && (left.includes(right) || right.includes(left))) {
    return true;
  }
  const leftTokens = new Set(left.split(' ').filter((t) => t.length >= 3));
  const rightTokens = new Set(right.split(' ').filter((t) => t.length >= 3));
  if (!leftTokens.size || !rightTokens.size) return false;
  let shared = 0;
  for (const token of leftTokens) {
    if (rightTokens.has(token)) shared += 1;
  }
  return shared > 0 && shared >= Math.min(leftTokens.size, rightTokens.size);
}

/**
 * Normalize a LinkedIn URL and ensure it points to a real company page
 * (`/company/<slug>`), never a personal profile (`/in/...`) or placeholder.
 */
export function normalizeLinkedInCompanyUrl(rawUrl) {
  const input = String(rawUrl || '').trim();
  if (!input) return '';
  let candidate = input.replace(/\\\//g, '/').replace(/\\u002F/gi, '/');
  if (/^linkedin\.com\//i.test(candidate) || /^www\.linkedin\.com\//i.test(candidate)) {
    candidate = `https://${candidate}`;
  }
  try {
    const parsed = new URL(candidate);
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (host !== 'linkedin.com' && !host.endsWith('.linkedin.com')) return '';
    // Reject personal profiles, posts, jobs, schools, etc.
    const match = parsed.pathname.match(/^\/company\/([^/?#]+)/i);
    if (!match) return '';
    const slug = decodeURIComponent(match[1]).toLowerCase().trim();
    if (!slug || PLACEHOLDER_SLUGS.has(slug)) return '';
    return `https://www.linkedin.com/company/${slug}`;
  } catch {
    return '';
  }
}

export function linkedInCompanySlug(url) {
  const normalized = normalizeLinkedInCompanyUrl(url);
  if (!normalized) return '';
  return normalized.match(/\/company\/([^/?#]+)/i)?.[1] || '';
}

function normalizeWebsiteUrl(raw) {
  const input = String(raw || '').trim();
  if (!input) return '';
  try {
    const parsed = new URL(/^https?:\/\//i.test(input) ? input : `https://${input}`);
    if (!/^https?:$/i.test(parsed.protocol)) return '';
    const domain = registrableDomain(parsed.hostname);
    if (!domain || isIgnoredSiteDomain(domain)) return '';
    return `https://${domain}`;
  } catch {
    return '';
  }
}

function brandLabelOf(domain) {
  const root = siteRootDomain(domain);
  const label = root ? root.split('.')[0] : '';
  return label && label.length >= 3 ? label : '';
}

function significantKeywords(text, limit = 24) {
  const counts = new Map();
  const words = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 4 && !INDUSTRY_STOPWORDS.has(w) && !/^\d+$/.test(w));
  for (const word of words) {
    counts.set(word, (counts.get(word) || 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([word]) => word);
}

/* ------------------------------------------------------------------ */
/* HTML / Metadata Extraction                                          */
/* ------------------------------------------------------------------ */

function parseJsonLdBlocks(html) {
  const blocks = [];
  const re = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = re.exec(String(html || '')))) {
    const raw = String(match[1] || '').trim();
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw);
      const items = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.['@graph'])
          ? parsed['@graph']
          : [parsed];
      for (const item of items) {
        if (item && typeof item === 'object') blocks.push(item);
      }
    } catch { /* ignore malformed JSON-LD */ }
  }
  return blocks;
}

function readMetaContent(html, key) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re1 = new RegExp(`<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']+)["']`, 'i');
  const re2 = new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${escaped}["']`, 'i');
  const m = String(html || '').match(re1) || String(html || '').match(re2);
  return m ? decodeHtml(m[1]).trim() : '';
}

function readCanonicalUrl(html) {
  const m1 = String(html || '').match(/<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/i);
  const m2 = String(html || '').match(/<link[^>]+href=["']([^"']+)["'][^>]+rel=["']canonical["']/i);
  return m1?.[1] || m2?.[1] || '';
}

function readTitleTag(html) {
  const m = String(html || '').match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? cleanOneLine(decodeHtml(m[1]), 180) : '';
}

/** Extract all valid `linkedin.com/company/...` URLs from HTML + JSON-LD `sameAs`. */
export function extractLinkedInCompanyLinksFromHtml(html) {
  const body = String(html || '');
  const found = [];
  const push = (raw, source) => {
    const normalized = normalizeLinkedInCompanyUrl(raw);
    if (!normalized) return;
    if (found.some((item) => item.url === normalized)) return;
    found.push({ url: normalized, source });
  };

  // 1. JSON-LD `sameAs` links are the strongest structured self-declaration.
  for (const block of parseJsonLdBlocks(body)) {
    const sameAs = Array.isArray(block.sameAs) ? block.sameAs : block.sameAs ? [block.sameAs] : [];
    for (const link of sameAs) push(link, 'jsonld_sameAs');
  }

  // 2. Anchor hrefs (prioritize footer/header links by inspecting full HTML).
  const anchorRe = /<a[^>]+href=["']([^"']*linkedin\.com\/company\/[^"']+)["'][^>]*>/gi;
  let match;
  while ((match = anchorRe.exec(body))) {
    push(decodeHtml(match[1]), 'website_link');
  }

  // 3. Embedded/escaped LinkedIn URLs inside scripts or metadata.
  const rawRe = /https?:\\?\/\\?\/(?:www\.)?linkedin\.com\\?\/company\\?\/[a-z0-9_%-]+/gi;
  while ((match = rawRe.exec(body))) {
    push(match[0], 'embedded_url');
  }

  return found;
}

/** Extract brand/logo URLs from HTML metadata, JSON-LD, and icons. */
export function extractLogoUrlsFromHtml(html, baseUrl = '') {
  const logos = [];
  const push = (raw) => {
    const value = String(raw || '').trim();
    if (!value || value.startsWith('data:')) return;
    try {
      const resolved = baseUrl ? new URL(value, baseUrl).href : value;
      if (/^https?:\/\//i.test(resolved) && !logos.includes(resolved)) logos.push(resolved);
    } catch { /* ignore invalid URL */ }
  };

  for (const block of parseJsonLdBlocks(html)) {
    if (typeof block.logo === 'string') push(block.logo);
    else if (block.logo?.url) push(block.logo.url);
    if (typeof block.hiringOrganization?.logo === 'string') push(block.hiringOrganization.logo);
    else if (block.hiringOrganization?.logo?.url) push(block.hiringOrganization.logo.url);
  }
  push(readMetaContent(html, 'og:image'));
  push(readMetaContent(html, 'twitter:image'));

  const iconRe = /<link[^>]+rel=["'][^"']*icon[^"']*["'][^>]+href=["']([^"']+)["']/gi;
  let match;
  while ((match = iconRe.exec(String(html || '')))) push(decodeHtml(match[1]));

  return logos.slice(0, 10);
}

/**
 * Parse company identity fields from an ATS/career page HTML body.
 */
export function parseCompanyIdentityFromHtml(html, jobUrl = '') {
  const body = String(html || '');
  const jsonLd = parseJsonLdBlocks(body);
  const jobPosting = jsonLd.find((item) => {
    const type = Array.isArray(item['@type']) ? item['@type'].join(' ') : String(item['@type'] || '');
    return /JobPosting/i.test(type);
  }) || null;
  const org = (jobPosting?.hiringOrganization && typeof jobPosting.hiringOrganization === 'object')
    ? jobPosting.hiringOrganization
    : jsonLd.find((item) => /Organization/i.test(String(item['@type'] || ''))) || null;

  const title = cleanOneLine(
    jobPosting?.title || readMetaContent(body, 'og:title') || readTitleTag(body),
    180,
  );

  let companyName = cleanOneLine(
    org?.name || readMetaContent(body, 'og:site_name') || '',
    120,
  );
  if (!companyName && title) {
    const atMatch = title.match(/\bat\s+([^|\-–—]+)$/i);
    if (atMatch) companyName = cleanOneLine(atMatch[1], 120);
  }

  const websiteCandidates = [];
  const pushSite = (raw) => {
    const url = normalizeWebsiteUrl(raw);
    if (url && !websiteCandidates.includes(url)) websiteCandidates.push(url);
  };
  if (org?.sameAs) {
    const sameAs = Array.isArray(org.sameAs) ? org.sameAs : [org.sameAs];
    for (const item of sameAs) pushSite(item);
  }
  pushSite(org?.url);
  pushSite(readCanonicalUrl(body));
  pushSite(jobUrl);

  const plainText = htmlToText(body);
  for (const domain of companyDomainsFromText(plainText)) pushSite(domain);

  const description = cleanOneLine(
    htmlToText(jobPosting?.description || '')
      || readMetaContent(body, 'og:description')
      || readMetaContent(body, 'description')
      || org?.description
      || '',
    1600,
  );
  const industry = cleanOneLine(
    jobPosting?.industry || org?.industry || '',
    160,
  );
  const location = cleanOneLine(
    jobPosting?.jobLocation?.address?.addressLocality
      || jobPosting?.jobLocation?.[0]?.address?.addressLocality
      || '',
    160,
  );

  const linkedInLinks = extractLinkedInCompanyLinksFromHtml(body);
  const logos = extractLogoUrlsFromHtml(body, jobUrl);

  return {
    job_title: title,
    company_name: companyName,
    company_website: websiteCandidates[0] || '',
    website_candidates: websiteCandidates,
    description,
    industry,
    location,
    logos,
    linkedin_links: linkedInLinks,
  };
}

function parseGreenhouseJobUrl(url) {
  try {
    const parsed = new URL(String(url));
    if (!/(?:boards|job-boards)(?:\.eu)?\.greenhouse\.io$/i.test(parsed.hostname)) return null;
    const match = parsed.pathname.match(/^\/([^/]+)\/jobs\/(\d+)/i);
    if (!match) return null;
    return { token: decodeURIComponent(match[1]), jobId: match[2] };
  } catch {
    return null;
  }
}

/**
 * Step 1: Fetch & inspect the job application URL to extract company identity.
 */
export async function extractCompanyIdentityFromJobUrl(jobUrl, {
  fetchImpl = fetch,
  timeoutMs = 15000,
  knownCompanyName = '',
  knownWebsite = '',
} = {}) {
  const ats = detectAtsFromUrl(jobUrl);
  let identity = {
    job_url: String(jobUrl || '').trim(),
    ats_provider: ats?.provider || '',
    ats_token: ats?.token || '',
    job_title: '',
    company_name: cleanOneLine(knownCompanyName, 120),
    company_website: normalizeWebsiteUrl(knownWebsite),
    website_candidates: knownWebsite ? [normalizeWebsiteUrl(knownWebsite)].filter(Boolean) : [],
    description: '',
    industry: '',
    location: '',
    logos: [],
    linkedin_links: [],
  };

  // Fetch the job HTML page.
  try {
    const response = await fetchText(jobUrl, {
      fetchImpl,
      timeoutMs,
      retries: 1,
      skipRobots: true,
    });
    if (response.ok && response.body) {
      const parsed = parseCompanyIdentityFromHtml(response.body, response.url || jobUrl);
      identity = {
        ...identity,
        job_title: parsed.job_title || identity.job_title,
        company_name: parsed.company_name || identity.company_name,
        company_website: parsed.company_website || identity.company_website,
        website_candidates: [...new Set([...identity.website_candidates, ...parsed.website_candidates])],
        description: parsed.description || identity.description,
        industry: parsed.industry || identity.industry,
        location: parsed.location || identity.location,
        logos: [...new Set([...identity.logos, ...parsed.logos])],
        linkedin_links: [...identity.linkedin_links, ...parsed.linkedin_links],
      };
    }
  } catch { /* fallback to ATS API below */ }

  // Enrich from Greenhouse public JSON API when applicable.
  const gh = parseGreenhouseJobUrl(jobUrl);
  if (gh) {
    identity.ats_provider = 'greenhouse';
    identity.ats_token = gh.token;
    try {
      const boardRes = await fetchText(
        `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(gh.token)}`,
        { fetchImpl, timeoutMs, retries: 1, skipRobots: true, headers: { accept: 'application/json' } },
      );
      if (boardRes.ok && boardRes.body) {
        const board = JSON.parse(boardRes.body);
        if (!identity.company_name && board?.name) identity.company_name = cleanOneLine(board.name, 120);
        if (board?.content) {
          const text = htmlToText(board.content);
          const extraDomains = companyDomainsFromText(text);
          for (const d of extraDomains) {
            const url = normalizeWebsiteUrl(d);
            if (url && !identity.website_candidates.includes(url)) identity.website_candidates.push(url);
          }
          if (!identity.company_website && identity.website_candidates[0]) {
            identity.company_website = identity.website_candidates[0];
          }
        }
      }
    } catch { /* best-effort enrichment */ }

    try {
      const jobRes = await fetchText(
        `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(gh.token)}/jobs/${encodeURIComponent(gh.jobId)}`,
        { fetchImpl, timeoutMs, retries: 1, skipRobots: true, headers: { accept: 'application/json' } },
      );
      if (jobRes.ok && jobRes.body) {
        const job = JSON.parse(jobRes.body);
        if (!identity.job_title && job?.title) identity.job_title = cleanOneLine(job.title, 180);
        if (!identity.company_name && job?.company_name) identity.company_name = cleanOneLine(job.company_name, 120);
        if (!identity.location && job?.location?.name) identity.location = cleanOneLine(job.location.name, 160);
        const bodyText = htmlToText(job?.content || '');
        if (bodyText && bodyText.length > identity.description.length) {
          identity.description = cleanOneLine(bodyText, 1600);
        }
        for (const d of companyDomainsFromText(bodyText)) {
          const url = normalizeWebsiteUrl(d);
          if (url && !identity.website_candidates.includes(url)) identity.website_candidates.push(url);
        }
        if (!identity.company_website && identity.website_candidates[0]) {
          identity.company_website = identity.website_candidates[0];
        }
      }
    } catch { /* best-effort enrichment */ }
  }

  return identity;
}

/* ------------------------------------------------------------------ */
/* Official website inspection (redirect + canonical + social links)   */
/* ------------------------------------------------------------------ */

export async function inspectOfficialWebsite(websiteUrl, { fetchImpl = fetch, timeoutMs = 12000 } = {}) {
  const startUrl = normalizeWebsiteUrl(websiteUrl);
  if (!startUrl) {
    return { ok: false, input_url: websiteUrl || '', canonical_url: '', domains: [], linkedin_links: [], logos: [], title: '', description: '' };
  }
  const domains = new Set([registrableDomain(startUrl)]);
  try {
    const response = await fetchText(startUrl, {
      fetchImpl,
      timeoutMs,
      retries: 1,
      skipRobots: true,
    });
    if (!response.ok || !response.body) {
      return {
        ok: false,
        input_url: startUrl,
        canonical_url: startUrl,
        domains: [...domains].filter(Boolean),
        linkedin_links: [],
        logos: [],
        title: '',
        description: '',
      };
    }
    const finalUrl = response.url || startUrl;
    const canonical = readCanonicalUrl(response.body);
    const finalDomain = registrableDomain(finalUrl);
    const canonicalDomain = registrableDomain(canonical);
    if (finalDomain && !isIgnoredSiteDomain(finalDomain)) domains.add(finalDomain);
    if (canonicalDomain && !isIgnoredSiteDomain(canonicalDomain)) domains.add(canonicalDomain);

    return {
      ok: true,
      input_url: startUrl,
      canonical_url: normalizeWebsiteUrl(canonical || finalUrl) || startUrl,
      domains: [...domains].filter(Boolean),
      linkedin_links: extractLinkedInCompanyLinksFromHtml(response.body),
      logos: extractLogoUrlsFromHtml(response.body, finalUrl),
      title: readTitleTag(response.body),
      description: cleanOneLine(
        readMetaContent(response.body, 'og:description') || readMetaContent(response.body, 'description'),
        800,
      ),
    };
  } catch {
    return {
      ok: false,
      input_url: startUrl,
      canonical_url: startUrl,
      domains: [...domains].filter(Boolean),
      linkedin_links: [],
      logos: [],
      title: '',
      description: '',
    };
  }
}

/* ------------------------------------------------------------------ */
/* Confidence scoring & contradiction rules                            */
/* ------------------------------------------------------------------ */

export function classifyConfidenceScore(score, { contradictory = false } = {}) {
  if (contradictory || score < 50) return 'rejected';
  if (score >= 90) return 'verified';
  if (score >= 75) return 'high_confidence';
  return 'possible_match';
}

/**
 * Score a single LinkedIn company page candidate (0-100) using independent
 * verification signals. A contradictory domain or identity signal always
 * forces rejection regardless of score.
 */
export function scoreLinkedInCandidate({
  companyName = '',
  verifiedDomains = [],
  companyDescription = '',
  companyIndustry = '',
  companyLogos = [],
  candidate = {},
} = {}) {
  const url = normalizeLinkedInCompanyUrl(candidate.url);
  if (!url) {
    return {
      url: '',
      score: 0,
      status: 'rejected',
      contradictory: true,
      domain_match: false,
      logo_match: false,
      evidence: ['Not a valid LinkedIn company page URL (personal profiles and placeholders are rejected)'],
    };
  }

  let score = 0;
  let contradictory = false;
  let domainMatch = false;
  let logoMatch = false;
  const evidence = [];
  const domains = [...new Set((verifiedDomains || []).map((d) => registrableDomain(d)).filter(Boolean))];

  // 1. Official website directly links to this LinkedIn page (+40).
  if (candidate.linkedFromOfficialWebsite) {
    score += 40;
    evidence.push('Official website links to this LinkedIn page');
  }

  // 2. Domain matches the LinkedIn company website (+25).
  const candidateWebsiteDomain = registrableDomain(candidate.website || '');
  if (candidateWebsiteDomain && domains.length > 0) {
    const exactMatch = domains.some((d) => sameSiteDomain(d, candidateWebsiteDomain));
    if (exactMatch) {
      score += 25;
      domainMatch = true;
      evidence.push(`Company domain matches (${candidateWebsiteDomain})`);
    } else {
      contradictory = true;
      evidence.push(`Contradictory website domain: LinkedIn shows ${candidateWebsiteDomain}, expected ${domains[0]}`);
    }
  } else if (candidate.linkedFromOfficialWebsite && domains.length > 0) {
    // Official website itself declared this LinkedIn page; treat domain as verified relationship.
    score += 25;
    domainMatch = true;
    evidence.push(`Verified relationship via official domain (${domains[0]})`);
  }

  // 3. Company name matches (+15).
  const candidateName = cleanOneLine(candidate.name || '', 160);
  const slug = linkedInCompanySlug(url);
  if (candidateName && companyNamesMatch(companyName, candidateName)) {
    score += 15;
    evidence.push(`Company name matches ("${candidateName}")`);
  } else if (!candidateName && slug && companyNamesMatch(companyName, slug.replace(/-/g, ' '))) {
    score += 15;
    evidence.push(`LinkedIn slug matches company name (${slug})`);
  } else if (candidateName) {
    evidence.push(`Company name differs ("${candidateName}" vs "${companyName}")`);
  }

  // 4. Logo and branding match (+10).
  const candidateLogo = String(candidate.logo || '').trim();
  const knownLogos = (companyLogos || []).filter(Boolean);
  if (candidate.logoMatch === true) {
    score += 10;
    logoMatch = true;
    evidence.push('Logo and branding match');
  } else if (candidateLogo && knownLogos.length > 0) {
    const candDomain = registrableDomain(candidateLogo);
    const sameAsset = knownLogos.some((l) => l === candidateLogo || (candDomain && sameSiteDomain(candDomain, registrableDomain(l))));
    if (sameAsset) {
      score += 10;
      logoMatch = true;
      evidence.push('Logo and branding match official asset');
    }
  } else if (candidate.linkedFromOfficialWebsite && knownLogos.length > 0) {
    score += 10;
    logoMatch = true;
    evidence.push('Branding verified through official website link');
  }

  // 5. Industry and description match (+10).
  const expectedText = `${companyIndustry} ${companyDescription}`.trim();
  const candidateText = `${candidate.industry || ''} ${candidate.description || ''} ${candidate.snippet || ''}`.trim();
  if (candidate.industryMatch === true) {
    score += 10;
    evidence.push('Industry and description are consistent');
  } else if (expectedText && candidateText) {
    const expectedKw = new Set(significantKeywords(expectedText, 30));
    const candidateKw = significantKeywords(candidateText, 30);
    const overlap = candidateKw.filter((w) => expectedKw.has(w));
    if (overlap.length >= 2) {
      score += 10;
      evidence.push(`Industry and description are consistent (${overlap.slice(0, 3).join(', ')})`);
    } else if (candidate.linkedFromOfficialWebsite && domains.length > 0) {
      score += 10;
      evidence.push('Company description tied to official website declaration');
    }
  } else if (candidate.linkedFromOfficialWebsite && domains.length > 0) {
    score += 10;
    evidence.push('Company identity corroborated by official website');
  }

  const finalScore = Math.max(0, Math.min(100, score));
  const status = classifyConfidenceScore(finalScore, { contradictory });

  return {
    url,
    name: candidateName,
    score: finalScore,
    status,
    contradictory,
    domain_match: domainMatch,
    logo_match: logoMatch,
    evidence,
  };
}

/* ------------------------------------------------------------------ */
/* Cache + manual overrides                                            */
/* ------------------------------------------------------------------ */

function cacheKeyFor({ companyName = '', companyWebsite = '', jobUrl = '' } = {}) {
  const domain = siteRootDomain(companyWebsite || '');
  const name = normalizeCompanyLabel(companyName);
  if (domain && name) return `${name}|${domain}`;
  if (domain) return `domain:${domain}`;
  if (name) return `name:${name}`;
  return `url:${String(jobUrl || '').trim().toLowerCase()}`;
}

export function readLinkedInCache(cacheFile = DEFAULT_CACHE_FILE) {
  try {
    const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function writeLinkedInCache(cache, cacheFile = DEFAULT_CACHE_FILE) {
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    const temp = `${cacheFile}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(cache, null, 2), 'utf8');
    fs.renameSync(temp, cacheFile);
  } catch { /* best-effort cache */ }
}

export function setManualLinkedInCompanyOverride({
  companyName = '',
  companyWebsite = '',
  jobUrl = '',
  linkedinCompanyUrl = '',
  notes = '',
  cacheFile = DEFAULT_CACHE_FILE,
} = {}) {
  const normalizedUrl = normalizeLinkedInCompanyUrl(linkedinCompanyUrl);
  if (!normalizedUrl) {
    throw new Error('Provide a valid LinkedIn company page URL (https://www.linkedin.com/company/<slug>).');
  }
  const key = cacheKeyFor({ companyName, companyWebsite, jobUrl });
  const cache = readLinkedInCache(cacheFile);
  const record = {
    job_url: String(jobUrl || '').trim(),
    company_name: cleanOneLine(companyName, 120),
    company_website: normalizeWebsiteUrl(companyWebsite),
    linkedin_company_url: normalizedUrl,
    linkedin_company_name: cleanOneLine(companyName, 120),
    logo_match: false,
    domain_match: Boolean(companyWebsite),
    confidence_score: 100,
    verification_status: 'verified',
    evidence: [
      'Manually verified and saved by user',
      ...(notes ? [cleanOneLine(notes, 200)] : []),
    ],
    verified_at: new Date().toISOString(),
    source: 'manual',
  };
  cache[key] = record;
  writeLinkedInCache(cache, cacheFile);
  return record;
}

/* ------------------------------------------------------------------ */
/* Main discovery pipeline                                             */
/* ------------------------------------------------------------------ */

export function buildLinkedInSearchQueries(companyName, websiteDomain = '') {
  const queries = [];
  const name = cleanOneLine(companyName, 100);
  const domain = siteRootDomain(websiteDomain);
  if (name && domain) {
    queries.push(`site:linkedin.com/company "${name}" "${domain}"`);
  }
  if (name) {
    queries.push(`"${name}" official LinkedIn`);
  }
  if (domain) {
    queries.push(`"${domain}" LinkedIn company page`);
  }
  return queries;
}

/**
 * Discover and verify the official LinkedIn company page for a job URL.
 */
export async function discoverOfficialLinkedInCompany({
  jobUrl = '',
  companyName = '',
  companyWebsite = '',
  description = '',
  industry = '',
  logos = [],
  fetchImpl = fetch,
  searchFn = searchCareerPages,
  cacheFile = DEFAULT_CACHE_FILE,
  useCache = true,
  timeoutMs = 15000,
} = {}) {
  const initialKey = cacheKeyFor({ companyName, companyWebsite, jobUrl });
  if (useCache && initialKey) {
    const cache = readLinkedInCache(cacheFile);
    const cached = cache[initialKey];
    if (cached) {
      if (cached.source === 'manual') return cached;
      const age = Date.now() - new Date(cached.verified_at || 0).getTime();
      const ttl = cached.verification_status === 'verified' ? VERIFIED_CACHE_TTL_MS : UNRESOLVED_CACHE_TTL_MS;
      if (Number.isFinite(age) && age >= 0 && age < ttl) return cached;
    }
  }

  // 1. Extract company identity from the job URL (when provided).
  const identity = jobUrl
    ? await extractCompanyIdentityFromJobUrl(jobUrl, {
      fetchImpl,
      timeoutMs,
      knownCompanyName: companyName,
      knownWebsite: companyWebsite,
    })
    : {
      job_url: '',
      company_name: cleanOneLine(companyName, 120),
      company_website: normalizeWebsiteUrl(companyWebsite),
      website_candidates: companyWebsite ? [normalizeWebsiteUrl(companyWebsite)].filter(Boolean) : [],
      description: cleanOneLine(description, 1600),
      industry: cleanOneLine(industry, 160),
      logos: Array.isArray(logos) ? logos.filter(Boolean) : [],
      linkedin_links: [],
    };

  const resolvedName = identity.company_name || cleanOneLine(companyName, 120);
  const resolvedDescription = identity.description || cleanOneLine(description, 1600);
  const resolvedIndustry = identity.industry || cleanOneLine(industry, 160);
  const resolvedLogos = [...new Set([...(identity.logos || []), ...(Array.isArray(logos) ? logos : [])])].filter(Boolean);

  // Check manual override again once identity is resolved from the job URL.
  const resolvedKey = cacheKeyFor({
    companyName: resolvedName,
    companyWebsite: identity.company_website || companyWebsite,
    jobUrl,
  });
  if (useCache && resolvedKey && resolvedKey !== initialKey) {
    const cache = readLinkedInCache(cacheFile);
    const cached = cache[resolvedKey];
    if (cached && cached.source === 'manual') return cached;
  }

  // 2. Follow official company website(s) to resolve redirects/canonical URLs
  //    and read header/footer/JSON-LD social links.
  const verifiedDomains = new Set();
  const siteCandidates = [...new Set([
    normalizeWebsiteUrl(companyWebsite),
    identity.company_website,
    ...(identity.website_candidates || []),
  ].filter(Boolean))];

  let canonicalWebsite = siteCandidates[0] || '';
  const directLinkedInLinks = new Map();
  let extraSiteDescription = '';
  for (const link of identity.linkedin_links || []) {
    const normalized = normalizeLinkedInCompanyUrl(link.url);
    if (normalized) {
      directLinkedInLinks.set(normalized, { url: normalized, linkedFromOfficialWebsite: false, source: link.source });
    }
  }

  for (const siteUrl of siteCandidates.slice(0, 2)) {
    const site = await inspectOfficialWebsite(siteUrl, { fetchImpl, timeoutMs });
    for (const d of site.domains) verifiedDomains.add(d);
    if (site.ok) {
      canonicalWebsite = site.canonical_url || canonicalWebsite;
      if (!extraSiteDescription && site.description) extraSiteDescription = site.description;
      for (const l of site.logos) {
        if (!resolvedLogos.includes(l)) resolvedLogos.push(l);
      }
      for (const link of site.linkedin_links) {
        const normalized = normalizeLinkedInCompanyUrl(link.url);
        if (normalized) {
          directLinkedInLinks.set(normalized, {
            url: normalized,
            linkedFromOfficialWebsite: true,
            source: link.source,
            website: site.canonical_url || siteUrl,
            name: resolvedName,
            description: site.description,
          });
        }
      }
      if ([...directLinkedInLinks.values()].some((c) => c.linkedFromOfficialWebsite)) break;
    }
  }

  // 3. Score candidates linked directly from the official website first.
  const candidateMap = new Map(directLinkedInLinks);

  const scoreAll = () => [...candidateMap.values()].map((candidate) => scoreLinkedInCandidate({
    companyName: resolvedName,
    verifiedDomains: [...verifiedDomains],
    companyDescription: `${resolvedDescription} ${extraSiteDescription}`.trim(),
    companyIndustry: resolvedIndustry,
    companyLogos: resolvedLogos,
    candidate,
  })).sort((a, b) => b.score - a.score);

  let scored = scoreAll();
  let best = scored[0] || null;

  // 4. Fallback: search existing configured search providers if not verified yet.
  if ((!best || best.status !== 'verified') && typeof searchFn === 'function') {
    const queries = buildLinkedInSearchQueries(resolvedName, canonicalWebsite);
    for (const query of queries) {
      try {
        const searchRes = await searchFn(query, { fetchImpl, maxResults: 8 });
        if (!searchRes || searchRes.configured === false) break;
        for (const item of searchRes.results || []) {
          const normalized = normalizeLinkedInCompanyUrl(item.url);
          if (!normalized) continue;
          const existing = candidateMap.get(normalized);
          candidateMap.set(normalized, {
            url: normalized,
            name: cleanOneLine((item.title || '').replace(/\s*\|\s*LinkedIn.*$/i, ''), 120) || existing?.name || '',
            snippet: cleanOneLine(item.snippet || '', 300),
            website: item.website || existing?.website || '',
            linkedFromOfficialWebsite: Boolean(existing?.linkedFromOfficialWebsite),
          });
        }
      } catch { /* search provider failure is non-fatal */ }
    }
    scored = scoreAll();
    best = scored[0] || null;
  }

  const verifiedAt = new Date().toISOString();
  const isAccepted = Boolean(best && best.status !== 'rejected' && best.url);
  const result = {
    job_url: String(jobUrl || '').trim(),
    company_name: resolvedName,
    company_website: canonicalWebsite,
    linkedin_company_url: isAccepted ? best.url : null,
    linkedin_company_name: isAccepted ? (best.name || resolvedName) : '',
    logo_match: isAccepted ? Boolean(best.logo_match) : false,
    domain_match: isAccepted ? Boolean(best.domain_match) : false,
    confidence_score: best ? best.score : 0,
    verification_status: best ? best.status : 'rejected',
    evidence: best?.evidence?.length ? best.evidence : ['Official LinkedIn page not verified'],
    ...(isAccepted ? {} : { message: 'Official LinkedIn page not verified' }),
    verified_at: verifiedAt,
    source: 'auto',
  };

  if (useCache && resolvedKey) {
    const cache = readLinkedInCache(cacheFile);
    if (cache[resolvedKey]?.source !== 'manual') {
      cache[resolvedKey] = result;
      writeLinkedInCache(cache, cacheFile);
    }
  }

  return result;
}

