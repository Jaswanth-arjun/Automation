/**
 * Reads the employer website listed on a LinkedIn company page.
 *
 * LinkedIn renders the site in several different ways depending on the page
 * layout and session: a direct "Visit website" link, a link whose text is the
 * domain, plain text in a details row, a `linkedin.com/redir/redirect?url=...`
 * wrapper, or a `companyPageUrl` field inside the server-rendered <code> JSON
 * payloads. All of those are read here; nothing is guessed from the company
 * name. Both the referral tracker and the invite bot use this reader so a real
 * page is confirmed the same way everywhere.
 */

import { registrableDomain, isIgnoredSiteDomain } from '../../../shared/services/company-domain.js';

/**
 * Runs inside the LinkedIn page. Must stay self-contained (no imports or outer
 * references) because Puppeteer serializes it with `page.evaluate`.
 */
function collectCompanyPageDomainEvidence(wide) {
  const isLinkedInHost = (host) => {
    const value = String(host || '').toLowerCase();
    return /(^|\.)linkedin\.com$/.test(value) || /(^|\.)licdn\.com$/.test(value);
  };
  const unwrapRedirect = (href) => {
    try {
      const parsed = new URL(href, location.href);
      if (isLinkedInHost(parsed.hostname) && /redir|away|\/safety\/go/i.test(parsed.pathname)) {
        const target = parsed.searchParams.get('url')
          || parsed.searchParams.get('u')
          || parsed.searchParams.get('target');
        if (target) {
          let decoded = target;
          try { decoded = decodeURIComponent(target); } catch { /* already plain */ }
          if (/^https?:\/\//i.test(decoded)) return decoded;
        }
      }
    } catch { /* ignore */ }
    return href;
  };
  const externalUrl = (href) => {
    try {
      const parsed = new URL(href, location.href);
      if (!/^https?:$/i.test(parsed.protocol) || isLinkedInHost(parsed.hostname)) return '';
      return parsed.href;
    } catch {
      return '';
    }
  };
  const looksLikeDomain = (text) => /^(?:website\s*[:\-]\s*)?(?:https?:\/\/)?(?:www\.)?[a-z0-9][a-z0-9.-]*\.[a-z]{2,}(?:\/\S*)?$/i.test(String(text || '').trim());
  const domainText = (text) => {
    const rawText = String(text || '').trim();
    if (!rawText || rawText.length > 120) return '';
    const stripped = rawText.replace(/^website\s*[:\-]\s*/i, '').trim();
    return looksLikeDomain(stripped) ? stripped : '';
  };

  const hrefs = [];
  const pushHref = (href) => {
    const url = externalUrl(unwrapRedirect(href));
    if (url && !hrefs.includes(url)) hrefs.push(url);
  };

  for (const link of document.querySelectorAll('a[href]')) {
    const rawHref = link.getAttribute('href') || '';
    const attributed = [
      link.innerText,
      link.getAttribute('aria-label'),
      link.getAttribute('title'),
    ].filter(Boolean).join(' ');
    const detail = link.closest(
      'dd, .org-page-details__definition-text, [data-test-id="about-us__website"], '
      + '.org-about-company-module__company-page-url, .link-without-visited-state, '
      + '[class*="website" i]',
    );
    const detailLabel = detail && detail.previousElementSibling
      ? String(detail.previousElementSibling.innerText || '')
      : '';
    if (wide
      || /website|visit|homepage|company site|site/i.test(`${attributed} ${detailLabel}`)
      || detail
      || looksLikeDomain(attributed)) {
      pushHref(rawHref);
    }
  }

  const texts = [];
  try {
    const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    let scanned = 0;
    while (node && scanned < 20000 && texts.length < 40) {
      scanned += 1;
      const parent = node.parentElement;
      const tag = parent ? parent.tagName : '';
      if (parent && tag !== 'SCRIPT' && tag !== 'STYLE' && tag !== 'NOSCRIPT') {
        const text = domainText(node.nodeValue);
        if (text && !texts.includes(text)) texts.push(text);
      }
      node = walker.nextNode();
    }
  } catch { /* ignore */ }

  const jsonUrls = [];
  try {
    const blobs = Array.from(document.querySelectorAll('code, script[type="application/json"]'))
      .map((el) => el.textContent || '')
      .join(' ');
    const pattern = /"(?:[a-z0-9_]*website[a-z0-9_]*|companyPageUrl|companyUrl|company_url|homepage)"\s*:\s*"([^"]{4,300})"/gi;
    let match = pattern.exec(blobs);
    while (match && jsonUrls.length < 40) {
      const candidate = String(match[1] || '').replace(/\\\//g, '/').replace(/\\u002F/gi, '/').trim();
      const normalized = /^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}(?:\/\S*)?$/i.test(candidate)
        ? `https://${candidate}`
        : candidate;
      const url = externalUrl(normalized);
      if (url && !jsonUrls.includes(url)) jsonUrls.push(url);
      match = pattern.exec(blobs);
    }
  } catch { /* ignore */ }

  return {
    hrefs: hrefs.slice(0, 60),
    texts: texts.slice(0, 30),
    jsonUrls: jsonUrls.slice(0, 40),
  };
}

/** Map raw evidence from the page to clean employer domains. */
export function linkedInCompanyDomainsFromEvidence(raw = {}) {
  const values = [
    ...(Array.isArray(raw.hrefs) ? raw.hrefs : []),
    ...(Array.isArray(raw.texts) ? raw.texts : []),
    ...(Array.isArray(raw.jsonUrls) ? raw.jsonUrls : []),
  ];
  const domains = values
    .map((value) => registrableDomain(value))
    .filter((domain) => domain && !isIgnoredSiteDomain(domain));
  return [...new Set(domains)];
}

/** Read the employer website domains shown on the currently open LinkedIn page. */
export async function readLinkedInCompanyDomains(page, { all = false } = {}) {
  let raw = { hrefs: [], texts: [], jsonUrls: [] };
  try {
    raw = await page.evaluate(collectCompanyPageDomainEvidence, Boolean(all));
  } catch {
    // LinkedIn swaps the frame while its SPA renders; one retry is enough.
    try {
      await new Promise((resolve) => setTimeout(resolve, 800));
      raw = await page.evaluate(collectCompanyPageDomainEvidence, Boolean(all));
    } catch {
      raw = { hrefs: [], texts: [], jsonUrls: [] };
    }
  }
  return linkedInCompanyDomainsFromEvidence(raw);
}
