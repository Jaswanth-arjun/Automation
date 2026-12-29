/**
 * Custom career-page extractor.
 *
 * Many companies do not publish a JSON ATS feed; they run their own careers
 * page. This module extracts real postings from those pages using only data
 * the page itself publishes:
 *
 *   1. JSON-LD JobPosting blocks (single posting or an ItemList of them)
 *   2. Detail pages linked from the listing page
 *   3. URLs from the site's own sitemap (robots.txt -> sitemap)
 *   4. RSS/Atom feeds that the page itself advertises
 *   5. An injected browser-render callback for JS-only pages
 *
 * Nothing here invents a posting. If a page yields no title + description, it
 * yields no job, and the caller sees that in the result.
 */

import { fetchText, isPathAllowed } from './http.js';
import { extractJobPostingJsonLd } from '../../../../shared/services/job-analysis.js';
import { cleanOneLine, htmlToText } from './normalize.js';
import { sitemapJobUrls } from './career-portal.js';

export const EXTRACTOR_METHODS = Object.freeze(['json-ld', 'detail-page', 'sitemap', 'rss', 'browser']);

const ROLE_HINT = /\b(?:engineer|developer|programmer|coder|analyst|scientist|intern|internship|trainee|graduate|associate|specialist|consultant|designer|architect|administrator|devops|sre|qa|sdet|tester|support|manager|lead|software|frontend|backend|full[- ]?stack|data|ml|ai|cloud|security|mobile|sde|swe)\b/i;
const NON_LISTING_HREF = /(?:^|\/)(?:login|signin|sign-in|privacy|terms|cookies?|about|contact|blog|news|press|events|legal|accessibility)(?:\/|$|[?#])/i;
const LISTING_HREF = /(?:\/(?:jobs?|positions?|openings?|vacanc(?:y|ies)|careers?|roles?|opportunit(?:y|ies))\/[a-z0-9][a-z0-9-_/]{2,}|\/job\/|\/j\/|jobId=|job_id=|gh_jid=)/i;

function absoluteUrl(href, baseUrl) {
  const value = String(href || '').trim();
  if (!value || /^(?:mailto:|tel:|javascript:)/i.test(value)) return '';
  try {
    return new URL(value, baseUrl).toString();
  } catch {
    return '';
  }
}

function decodeEntities(value) {
  return String(value || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCharCode(parseInt(code, 16)));
}

function stripTags(value) {
  return cleanOneLine(decodeEntities(String(value || '').replace(/<[^>]+>/g, ' ')), 4000);
}

/* ------------------------------------------------------------------ */
/* JSON-LD                                                             */
/* ------------------------------------------------------------------ */

function collectJobPostings(value, out = []) {
  if (!value || typeof value !== 'object') return out;
  if (Array.isArray(value)) {
    for (const item of value) collectJobPostings(item, out);
    return out;
  }
  const type = value['@type'];
  const types = (Array.isArray(type) ? type : [type]).map((entry) => String(entry || '').toLowerCase());
  if (types.includes('jobposting')) out.push(value);
  if (Array.isArray(value['@graph'])) collectJobPostings(value['@graph'], out);
  // ItemList / CollectionPage wrapping postings.
  if (Array.isArray(value.itemListElement)) {
    for (const element of value.itemListElement) {
      if (element?.item) collectJobPostings(element.item, out);
      else collectJobPostings(element, out);
    }
  }
  return out;
}

function jsonLdJobPostings(html) {
  const found = [];
  for (const match of String(html || '').matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    let parsed;
    try {
      parsed = JSON.parse(decodeEntities(match[1]).trim());
    } catch {
      continue;
    }
    collectJobPostings(parsed, found);
  }
  return found;
}

function locationFromJsonLd(item) {
  const parts = [];
  const list = Array.isArray(item?.jobLocation) ? item.jobLocation : item?.jobLocation ? [item.jobLocation] : [];
  for (const entry of list) {
    const address = entry?.address || entry;
    if (typeof address === 'string') {
      if (address.trim()) parts.push(address.trim());
      continue;
    }
    if (!address || typeof address !== 'object') continue;
    const country = typeof address.addressCountry === 'string'
      ? address.addressCountry
      : address.addressCountry?.name || '';
    const line = [address.addressLocality, address.addressRegion, country].filter(Boolean).join(', ');
    if (line) parts.push(line);
  }
  const remote = /telecommute/i.test(String(item?.jobLocationType || ''))
    || /\bremote\b/i.test(parts.join(' '));
  if (!parts.length && remote) parts.push('Remote');
  return { location: cleanOneLine(parts.join(' | '), 160), isRemote: remote };
}

function companyFromJsonLd(item, fallback) {
  const raw = item?.hiringOrganization;
  const name = typeof raw === 'string' ? raw : raw?.name || '';
  const clean = cleanOneLine(decodeEntities(name), 120);
  if (clean && !/^(?:[a-z0-9-]+\.)+(?:com|in|net|org|io|co|ai|dev|app|jobs)$/i.test(clean)) return clean;
  return cleanOneLine(fallback, 120);
}

function rawJobFromJsonLd(item, { pageUrl, companyName = '', isDetail = false } = {}) {
  const role = cleanOneLine(stripTags(item?.title || item?.name || ''), 180);
  const description = htmlToText(String(item?.description || ''));
  if (!role || !description || description.length < 60) return null;
  const { location, isRemote } = locationFromJsonLd(item);
  const employmentRaw = item?.employmentType;
  const employmentType = Array.isArray(employmentRaw) ? employmentRaw.filter(Boolean).join(', ') : String(employmentRaw || '');
  const link = absoluteUrl(item?.url || item?.sameAs || (isDetail ? pageUrl : ''), pageUrl) || (isDetail ? pageUrl : '');
  if (!link) return null;
  return {
    feedId: String(item?.identifier?.value || item?.identifier || link).slice(0, 160),
    role,
    company: companyFromJsonLd(item, companyName),
    location: location || (isRemote ? 'Remote' : ''),
    workplaceType: isRemote ? 'Remote' : '',
    isRemote,
    employmentType,
    description: description.slice(0, 12000),
    postedAt: item?.datePosted || '',
    applyLink: link,
    sourceUrl: pageUrl,
  };
}

/** Extract every JobPosting published as JSON-LD on a page. */
export function extractJsonLdJobs(html, { pageUrl = '', companyName = '', isDetail = false } = {}) {
  const jobs = [];
  const seen = new Set();
  for (const item of jsonLdJobPostings(html)) {
    const job = rawJobFromJsonLd(item, { pageUrl, companyName, isDetail });
    if (!job) continue;
    const key = `${job.applyLink}|${job.role.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    jobs.push(job);
  }
  return jobs;
}

/* ------------------------------------------------------------------ */
/* Listing links + detail pages                                        */
/* ------------------------------------------------------------------ */

/** Pull plausible job-detail links out of a careers listing page. */
export function extractJobLinks(html, baseUrl, { limit = 80 } = {}) {
  const links = [];
  const seen = new Set();
  let baseHost = '';
  try { baseHost = new URL(baseUrl).hostname.toLowerCase(); } catch { /* ignore */ }
  for (const match of String(html || '').matchAll(/<a\b[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]{0,240}?)<\/a>/gi)) {
    const resolved = absoluteUrl(match[1], baseUrl);
    if (!resolved || !/^https?:/i.test(resolved)) continue;
    let parsed;
    try { parsed = new URL(resolved); } catch { continue; }
    const text = stripTags(match[2]);
    const href = parsed.pathname + parsed.search;
    if (NON_LISTING_HREF.test(href) && !LISTING_HREF.test(href)) continue;
    const pathLike = LISTING_HREF.test(href);
    const textLike = text.length >= 3 && text.length <= 120 && ROLE_HINT.test(text);
    if (!pathLike && !textLike) continue;
    if (parsed.hostname.toLowerCase() !== baseHost && !/greenhouse|lever|ashby|workable|smartrecruiters|recruitee|teamtailor|personio|rippling|myworkdayjobs/i.test(parsed.hostname)) continue;
    const key = parsed.pathname.replace(/\/+$/, '') + parsed.search;
    if (seen.has(key)) continue;
    seen.add(key);
    links.push({ url: resolved, text });
    if (links.length >= limit) break;
  }
  return links;
}

/**
 * Extract one posting from a detail page. Prefers JSON-LD; otherwise uses the
 * page's own h1 + body text. Returns null when the page does not contain a
 * credible posting.
 */
export function extractDetailPageJob(html, { pageUrl = '', companyName = '' } = {}) {
  const ldJobs = extractJsonLdJobs(html, { pageUrl, companyName, isDetail: true });
  if (ldJobs.length) return ldJobs[0];

  // Reuse the existing analyzer as a second JSON-LD reader (handles some
  // delegation shapes this file's parser may not).
  const analyzed = extractJobPostingJsonLd(html);
  if (analyzed && analyzed.description && analyzed.description.length >= 60) {
    return {
      feedId: pageUrl,
      role: analyzed.title,
      company: analyzed.company || cleanOneLine(companyName, 120),
      location: '',
      workplaceType: '',
      isRemote: false,
      employmentType: '',
      description: analyzed.description.slice(0, 12000),
      postedAt: '',
      applyLink: pageUrl,
      sourceUrl: pageUrl,
    };
  }

  const h1 = /<h1\b[^>]*>([\s\S]{2,240}?)<\/h1>/i.exec(String(html || ''));
  const role = cleanOneLine(stripTags(h1?.[1] || ''), 180);
  if (!role || role.length < 3 || !ROLE_HINT.test(role)) return null;
  const body = htmlToText(String(html || ''));
  if (body.length < 120) return null;
  const marked = /\b(?:responsibilities|requirements|qualifications|about the role|what you(?:'ll| will) do|who you are|skills|experience)\b/i.test(body.slice(0, 8000));
  const explicitApply = /\b(?:apply (?:for this (?:job|position|role)|now|here)|job description|submit (?:your )?application)\b/i.test(body.slice(0, 6000));
  if (!marked && !explicitApply && body.length < 600) return null;
  // A non-JSON-LD fallback is only trusted on a URL that looks like one
  // individual posting, never on a service or category page.
  let pathname = '';
  let search = '';
  try {
    const parsed = new URL(pageUrl);
    pathname = parsed.pathname;
    search = parsed.search;
  } catch { /* ignore */ }
  const NOT_A_POSTING_PATH = /(?:^|\/)(?:blog|news|press|stories|articles?|career-articles|events|life|life-at|culture|benefits|perks|team|people|about|faq|contact|apply-tips|hiring-process|students?|graduates?|programs?|locations?|offices?|departments?|skill-search)(?:\/|$)/i;
  if (NOT_A_POSTING_PATH.test(pathname)) return null;
  const jobPath = /(?:\/(?:jobs?|positions?|openings?|careers?|vacanc(?:y|ies)|roles?)\/[a-z0-9][a-z0-9-_/]{2,}|\/[a-z0-9-]+\/[a-z0-9-]*\d{3,}[a-z0-9-]*)[/?#]?$/i.test(pathname)
    || /[?&](?:jobId|job_id|gh_jid|jid|postingId|id)=\d+/i.test(search);
  if (!jobPath && !(explicitApply && ROLE_HINT.test(role))) return null;
  return {
    feedId: pageUrl,
    role,
    company: cleanOneLine(companyName, 120),
    location: '',
    workplaceType: '',
    isRemote: /\bremote\b/i.test(role),
    employmentType: '',
    description: body.slice(0, 12000),
    postedAt: '',
    applyLink: pageUrl,
    sourceUrl: pageUrl,
  };
}

/* ------------------------------------------------------------------ */
/* RSS / Atom                                                          */
/* ------------------------------------------------------------------ */

/** Extract jobs from an RSS 2.0 or Atom feed the careers page advertises. */
export function extractRssJobs(xml, { companyName = '', pageUrl = '' } = {}) {
  const jobs = [];
  const source = String(xml || '');
  const entries = [...source.matchAll(/<(item|entry)\b[^>]*>([\s\S]*?)<\/\1>/gi)];
  for (const [, , block] of entries) {
    const pick = (tag) => {
      const match = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(block);
      if (!match) return '';
      const raw = match[1].replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/i, '$1');
      return stripTags(raw);
    };
    const title = pick('title');
    let link = '';
    const linkTag = /<link\b[^>]*>([\s\S]*?)<\/link>/i.exec(block);
    if (linkTag) link = stripTags(linkTag[1]);
    if (!link) {
      const href = /<link\b[^>]*href=["']([^"']+)["']/i.exec(block);
      if (href) link = absoluteUrl(decodeEntities(href[1]), pageUrl);
    }
    const description = pick('description') || pick('summary') || pick('content');
    const postedAt = pick('pubDate') || pick('published') || pick('updated');
    if (!title || !link || !description || description.length < 40) continue;
    let pathname = '';
    try { pathname = new URL(link).pathname; } catch { /* keep empty */ }
    // A careers page often advertises the company blog feed too. A blog/news
    // entry is not a job posting even though it arrived through the same RSS.
    if (/(?:^|\/)(?:blog|news|press|stories|articles?|events)(?:\/|$)/i.test(pathname)) continue;
    const jobUrl = /(?:jobs?|careers?|positions?|openings?|vacanc(?:y|ies)|roles?|apply)/i.test(link);
    if (!ROLE_HINT.test(title) && !jobUrl) continue;
    const isRemote = /\bremote\b/i.test(title) || /\bremote\b/i.test(description.slice(0, 400));
    jobs.push({
      feedId: link,
      role: title,
      company: cleanOneLine(companyName, 120),
      location: isRemote ? 'Remote' : '',
      workplaceType: isRemote ? 'Remote' : '',
      isRemote,
      employmentType: '',
      description: description.slice(0, 12000),
      postedAt,
      applyLink: link,
      sourceUrl: pageUrl,
    });
  }
  return jobs;
}

/** Feed URLs the page itself declares via <link rel="alternate"> or plain links. */
export function feedLinksFromHtml(html, baseUrl) {
  const links = [];
  for (const match of String(html || '').matchAll(/<link\b[^>]+type=["']application\/(?:rss|atom)\+xml["'][^>]*>/gi)) {
    const href = /href=["']([^"']+)["']/i.exec(match[0]);
    const resolved = absoluteUrl(href?.[1], baseUrl);
    if (resolved) links.push(resolved);
  }
  for (const match of String(html || '').matchAll(/<a\b[^>]*href=["']([^"']+\.(?:xml|rss|atom))["']/gi)) {
    const resolved = absoluteUrl(match[1], baseUrl);
    if (resolved) links.push(resolved);
  }
  return [...new Set(links)].slice(0, 5);
}

/* ------------------------------------------------------------------ */
/* Portal crawl                                                        */
/* ------------------------------------------------------------------ */

function dedupeJobs(jobs) {
  const seen = new Set();
  const out = [];
  for (const job of jobs) {
    if (!job?.applyLink || !job.role) continue;
    const key = `${String(job.applyLink).replace(/[?#].*$/, '').replace(/\/+$/, '').toLowerCase()}|${String(job.role).toLowerCase().trim()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(job);
  }
  return out;
}

async function mapBounded(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length || 1)) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      try {
        results[index] = await worker(items[index], index);
      } catch {
        results[index] = null;
      }
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Crawl one custom careers page and return raw jobs in the same shape the ATS
 * adapters produce. `renderHtml` is an optional async (url) => html function
 * (for example a Puppeteer render) used only when static extraction finds
 * nothing.
 */
export async function crawlCareerPortal({
  careerPageUrl,
  companyName = '',
  fetchImpl = fetch,
  renderHtml = null,
  maxJobs = 60,
  maxDetailPages = 25,
  concurrency = 3,
  timeoutMs = 12000,
} = {}) {
  const url = String(careerPageUrl || '').trim();
  if (!/^https?:\/\//i.test(url)) return { ok: false, error: 'invalid-career-url', method: '', jobs: [], pagesFetched: 0, errors: [] };
  const errors = [];
  let pagesFetched = 0;
  const jobs = [];
  const methods = [];

  const landing = await fetchText(url, { fetchImpl, retries: 0, timeoutMs });
  pagesFetched += 1;
  if (!landing.ok) {
    return { ok: false, error: landing.error || `HTTP ${landing.status}`, method: '', jobs: [], pagesFetched, errors: [landing.error || 'fetch-failed'] };
  }
  const landingUrl = landing.finalUrl || url;
  let landingHtml = landing.body || '';

  // 1. JSON-LD directly on the landing page (single posting or item list).
  const landingLd = extractJsonLdJobs(landingHtml, { pageUrl: landingUrl, companyName, isDetail: false });
  if (landingLd.length) {
    jobs.push(...landingLd);
    methods.push('json-ld');
  }

  // 2. Detail pages linked from the listing.
  const links = extractJobLinks(landingHtml, landingUrl, { limit: Math.max(maxDetailPages, 10) });
  if (!landingLd.length && links.length) {
    const targets = links.slice(0, maxDetailPages).map((entry) => entry.url);
    const fetched = await mapBounded(targets, concurrency, async (detailUrl) => {
      if (!(await isPathAllowed(detailUrl, { fetchImpl, timeoutMs }))) return null;
      const response = await fetchText(detailUrl, { fetchImpl, retries: 0, timeoutMs });
      pagesFetched += 1;
      if (!response.ok) {
        errors.push(`${detailUrl}: ${response.error || response.status}`);
        return null;
      }
      return extractDetailPageJob(response.body, { pageUrl: response.finalUrl || detailUrl, companyName });
    });
    const detailJobs = fetched.filter(Boolean);
    if (detailJobs.length) {
      jobs.push(...detailJobs);
      methods.push('detail-page');
    }
  }

  // 3. RSS/Atom feed advertised by the page.
  if (!jobs.length) {
    for (const feedUrl of feedLinksFromHtml(landingHtml, landingUrl)) {
      if (!(await isPathAllowed(feedUrl, { fetchImpl, timeoutMs }))) continue;
      const feed = await fetchText(feedUrl, { fetchImpl, retries: 0, timeoutMs, accept: 'application/rss+xml,application/atom+xml,application/xml,text/xml,*/*' });
      pagesFetched += 1;
      if (!feed.ok) {
        errors.push(`${feedUrl}: ${feed.error || feed.status}`);
        continue;
      }
      const rssJobs = extractRssJobs(feed.body, { companyName, pageUrl: feedUrl });
      if (rssJobs.length) {
        jobs.push(...rssJobs);
        methods.push('rss');
        break;
      }
    }
  }

  // 4. Sitemap-listed job URLs.
  if (!jobs.length) {
    let origin = '';
    try { origin = new URL(landingUrl).origin; } catch { origin = ''; }
    if (origin) {
      const sitemapUrls = await sitemapJobUrls(origin, { fetchImpl });
      const targets = sitemapUrls.slice(0, maxDetailPages);
      if (targets.length) {
        const fetched = await mapBounded(targets, concurrency, async (detailUrl) => {
          if (!(await isPathAllowed(detailUrl, { fetchImpl, timeoutMs }))) return null;
          const response = await fetchText(detailUrl, { fetchImpl, retries: 0, timeoutMs });
          pagesFetched += 1;
          if (!response.ok) return null;
          return extractDetailPageJob(response.body, { pageUrl: response.finalUrl || detailUrl, companyName });
        });
        const sitemapJobs = fetched.filter(Boolean);
        if (sitemapJobs.length) {
          jobs.push(...sitemapJobs);
          methods.push('sitemap');
        }
      }
    }
  }

  // 5. Optional browser render for JS-only pages.
  if (!jobs.length && typeof renderHtml === 'function') {
    try {
      const rendered = await renderHtml(landingUrl);
      if (rendered) {
        landingHtml = String(rendered);
        const renderedLd = extractJsonLdJobs(landingHtml, { pageUrl: landingUrl, companyName, isDetail: false });
        if (renderedLd.length) {
          jobs.push(...renderedLd);
          methods.push('browser');
        } else {
          const renderedLinks = extractJobLinks(landingHtml, landingUrl, { limit: Math.max(maxDetailPages, 10) });
          if (renderedLinks.length) {
            // Detail pages rendered on demand, bounded.
            for (const entry of renderedLinks.slice(0, Math.min(maxDetailPages, 10))) {
              try {
                const detailHtml = await renderHtml(entry.url);
                const job = detailHtml ? extractDetailPageJob(detailHtml, { pageUrl: entry.url, companyName }) : null;
                if (job) jobs.push(job);
              } catch { /* ignore single detail failure */ }
            }
            if (jobs.length) methods.push('browser');
          } else {
            const inline = extractDetailPageJob(landingHtml, { pageUrl: landingUrl, companyName });
            if (inline) {
              jobs.push(inline);
              methods.push('browser');
            }
          }
        }
      }
    } catch (error) {
      errors.push(`browser-render: ${String(error?.message || error).slice(0, 160)}`);
    }
  }

  const unique = dedupeJobs(jobs).slice(0, Math.max(1, Number(maxJobs) || 60));
  return {
    ok: true,
    landingUrl,
    method: methods[0] || '',
    methods,
    jobs: unique,
    pagesFetched,
    errors: errors.slice(0, 10),
    empty: unique.length === 0,
  };
}
