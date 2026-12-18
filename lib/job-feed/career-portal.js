/**
 * Career portal discovery.
 *
 * Given a company name and/or official domain, find the company's real career
 * page and confirm it exists. Nothing here trusts a guess: a path is only kept
 * after it was fetched and its content checked. A company whose portal cannot
 * be confirmed stays `DISCOVERED` and is never published from.
 */

import { fetchText, isPathAllowed } from './http.js';
import { detectAtsFromUrl, registrableDomain, isIgnoredSiteDomain } from './company-registry.js';
import { htmlToText } from './normalize.js';

// Common career paths, tried in order of likelihood.
export const CAREER_PATHS = ['/careers', '/careers/', '/career', '/jobs', '/join-us', '/work-with-us', '/company/careers', '/about/careers', '/en/careers', '/join'];

// A page with at least this many job-like links/headings counts as a listing.
const JOB_WORDS = /\b(?:open (?:roles|positions)|current openings|job openings|open positions|we(?:'re| are) hiring|view openings|available positions|all jobs|search jobs|apply now|job description)\b/i;
const JOB_LINK_HINT = /(?:job|career|position|opening|vacanc|apply|role)/i;

/** Extract links from `href` attributes that look career-related. */
export function careerLinksFromHtml(html, baseUrl) {
  const links = new Set();
  const source = String(html || '');
  for (const match of source.matchAll(/<a\b[^>]*href=["']([^"'#]+)["'][^>]*>([\s\S]{0,200}?)<\/a>/gi)) {
    const href = match[1].trim();
    const text = htmlToText(match[2] || '');
    if (!href || /^(?:mailto:|tel:|javascript:)/i.test(href)) continue;
    const isCareerText = /\b(?:careers?|jobs?|join us|work with us|we(?:'re| are) hiring|openings?|vacancies|opportunities)\b/i.test(text);
    const isCareerHref = /career|jobs?|join-?us|work-with-us|hiring|open-?roles|vacanc|opportunit/i.test(href);
    if (!isCareerText && !isCareerHref) continue;
    try {
      const resolved = new URL(href, baseUrl).toString();
      links.add(resolved);
    } catch { /* ignore malformed links */ }
  }
  return [...links].slice(0, 20);
}

/** Does the fetched page actually read like a careers / jobs page? */
export function looksLikeJobListingPage({ url = '', body = '' } = {}) {
  const { provider } = detectAtsFromUrl(url);
  const text = htmlToText(String(body || '').slice(0, 200000));
  if (provider && provider !== 'workday') return true;
  if (text.length < 30) return false;
  if (JOB_WORDS.test(text.slice(0, 6000))) return true;
  if (text.length < 200) return false;
  // A structured JobPosting is direct proof.
  if (/"@type"\s*:\s*"JobPosting"|"@type"\s*:\s*\[[^\]]*"JobPosting"/i.test(body)) return true;
  // A listing page with many job-ish links.
  const jobLinks = [...String(body).matchAll(/href=["']([^"']+)["']/gi)]
    .map((m) => m[1])
    .filter((href) => JOB_LINK_HINT.test(href) && /\d|\/[a-z]+-job|\/job\//i.test(href));
  return jobLinks.length >= 3;
}

/** Extract sitemap URLs from robots.txt, then job-ish URLs from a sitemap. */
export async function sitemapJobUrls(origin, { fetchImpl = fetch } = {}) {
  const sitemaps = [];
  const robots = await fetchText(`${origin}/robots.txt`, { fetchImpl, retries: 0, timeoutMs: 8000, skipRobots: true });
  if (robots.ok) {
    for (const match of robots.body.matchAll(/^\s*sitemap\s*:\s*(\S+)/gim)) sitemaps.push(match[1].trim());
  }
  if (!sitemaps.length) sitemaps.push(`${origin}/sitemap.xml`);
  const urls = [];
  for (const sitemap of sitemaps.slice(0, 3)) {
    if (!/^https?:\/\//i.test(sitemap)) continue;
    const res = await fetchText(sitemap, { fetchImpl, retries: 0, timeoutMs: 10000 });
    if (!res.ok) continue;
    for (const match of res.body.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)) {
      const loc = match[1].replace(/&amp;/g, '&');
      if (/career|job|position|opening|vacanc|hiring|apply|role/i.test(loc)) urls.push(loc);
    }
    if (urls.length >= 100) break;
  }
  return [...new Set(urls)].slice(0, 100);
}

/**
 * Probe one candidate company website for a career portal.
 *
 * `domain` is the verified official domain. Nothing is returned unless a
 * fetched page actually looked like a careers page.
 */
export async function probeCareerPortal({ domain, companyName = '', fetchImpl = fetch } = {}) {
  const site = registrableDomain(domain);
  if (!site || isIgnoredSiteDomain(site)) return { ok: false, error: 'invalid-domain' };
  const origin = `https://${site}`;
  const tried = [];
  const found = [];

  const consider = async (url) => {
    if (tried.includes(url)) return null;
    tried.push(url);
    if (!(await isPathAllowed(url, { fetchImpl }))) return null;
    const response = await fetchText(url, { fetchImpl, retries: 0, timeoutMs: 12000 });
    if (!response.ok) return null;
    const finalUrl = response.finalUrl || url;
    // Follow legitimate redirects (careers.example.com, jobs.rippling.com, ...).
    const { provider, token } = detectAtsFromUrl(finalUrl);
    if (looksLikeJobListingPage({ url: finalUrl, body: response.body })) {
      const hit = { url: finalUrl, atsProvider: provider, atsIdentifier: token, sourceType: provider ? 'ats' : 'custom' };
      found.push(hit);
      return hit;
    }
    return null;
  };

  // 1. Homepage: look for a careers link in the navigation, and detect an ATS
  //    linked straight from the homepage.
  const home = await fetchText(origin, { fetchImpl, retries: 0, timeoutMs: 12000 });
  if (home.ok) {
    const links = careerLinksFromHtml(home.body, home.finalUrl || origin);
    for (const link of links) {
      const hit = await consider(link);
      if (hit) break;
    }
  }

  // 2. Common paths.
  if (!found.length) {
    for (const path of CAREER_PATHS) {
      const hit = await consider(`${origin}${path}`);
      if (hit) break;
    }
  }

  // 3. Sitemap as a last resort.
  if (!found.length) {
    const candidates = await sitemapJobUrls(origin, { fetchImpl });
    for (const url of candidates.slice(0, 5)) {
      const hit = await consider(url);
      if (hit) break;
    }
  }

  if (!found.length) return { ok: false, error: 'no-career-portal-found', tried, companyName };
  const best = found[0];
  return { ok: true, ...best, tried, companyName };
}

/**
 * Verify an already-known career portal URL. Used when an admin edits a URL or
 * when a registry entry is rechecked.
 */
export async function verifyCareerPortalUrl(url, { fetchImpl = fetch } = {}) {
  const value = String(url || '').trim();
  if (!/^https?:\/\//i.test(value)) return { ok: false, error: 'invalid-url' };
  if (!(await isPathAllowed(value, { fetchImpl }))) return { ok: false, error: 'robots-disallowed' };
  const response = await fetchText(value, { fetchImpl, retries: 0, timeoutMs: 15000 });
  if (!response.ok) return { ok: false, error: response.error || 'unreachable', status: response.status };
  const finalUrl = response.finalUrl || value;
  const listing = looksLikeJobListingPage({ url: finalUrl, body: response.body });
  const { provider, token } = detectAtsFromUrl(finalUrl);
  return {
    ok: listing,
    error: listing ? '' : 'page-does-not-look-like-a-career-listing',
    status: response.status,
    finalUrl,
    atsProvider: provider,
    atsIdentifier: token,
    sourceType: provider ? 'ats' : 'custom',
  };
}
