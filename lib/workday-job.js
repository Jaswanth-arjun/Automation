/**
 * Workday job link helpers.
 *
 * Workday career sites (tenant.wdN.myworkdayjobs.com / myworkdaysite.com) render
 * the posting in the browser, but publish the same posting as JSON at
 * /wday/cxs/<tenant>/<site>/job/<path>. These helpers turn any copied posting
 * address — including the /apply step and locale prefixes — into API URLs, so
 * a Workday link never needs a browser.
 */

const WORKDAY_HOST = /^([a-z0-9-]+)\.(wd\d+)\.(?:myworkdayjobs|myworkdaysite)\.com$/i;

function safeDecode(value) {
  try { return decodeURIComponent(value); } catch { return value; }
}

export function workdayJobEndpoints(rawUrl) {
  let source;
  try { source = new URL(rawUrl); } catch { return null; }
  const hostMatch = source.hostname.match(WORKDAY_HOST);
  if (!hostMatch) return null;

  const parts = source.pathname.split('/').filter(Boolean);
  const jobIndex = parts.findIndex((part) => /^job$/i.test(part));
  // Accept both /<site>/job/<path> and locale-prefixed /en-US/<site>/job/<path>.
  if (jobIndex < 1) return null;
  const site = safeDecode(parts[jobIndex - 1]).trim();
  if (!site) return null;

  const tail = parts.slice(jobIndex);
  // "Apply" on a Workday posting copies the address with /apply at the end.
  // The API only serves the posting path itself, so drop the step suffix.
  while (tail.length > 1 && /^(?:apply|details|login)$/i.test(safeDecode(tail[tail.length - 1]))) tail.pop();
  if (tail.length < 2) return null;

  const tenant = hostMatch[1].toLowerCase();
  const host = source.hostname.toLowerCase();
  const path = tail.map((part) => encodeURIComponent(safeDecode(part))).join('/');
  const apiBase = `https://${host}/wday/cxs/${encodeURIComponent(tenant)}`;
  const apiUrls = [...new Set([
    `${apiBase}/${encodeURIComponent(site)}/${path}`,
    `${apiBase}/${encodeURIComponent(site.toLowerCase())}/${path}`,
  ])];

  return {
    tenant,
    site,
    host,
    apiUrls,
    finalUrl: `${source.origin}${source.pathname}`,
  };
}

const GENERIC_WORKDAY_SITE = /^(?:search|external|careers?|jobs?|jobsearch|home|apply|talent|candidates?|externalcareers?|externalcareersite|externalcareer)$/i;

export function workdayCompanyName({ organizationName = '', site = '', tenant = '' } = {}) {
  const fromOrg = String(organizationName || '')
    .replace(/^\d+\s+/, '') // Workday sends an internal org number first ("1000 KLA Corporation")
    .replace(/\s+/g, ' ')
    .trim();
  if (fromOrg) return fromOrg;

  const siteLabel = String(site || '').replace(/[_\-\s]+/g, ' ').trim();
  const siteKey = siteLabel.replace(/\s+/g, '');
  if (siteLabel && !GENERIC_WORKDAY_SITE.test(siteKey)) {
    return siteLabel.replace(/\b\w/g, (char) => char.toUpperCase());
  }
  return String(tenant || '')
    .replace(/[_\-\s]+/g, ' ')
    .trim()
    .replace(/\b\w/g, (char) => char.toUpperCase());
}
