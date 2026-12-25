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
  let jobIndex = parts.findIndex((part) => /^(?:job|details)$/i.test(part));
  // Accept /<site>/job/<path>, /en-US/<site>/job/<path>, and /<site>/details/<path>.
  if (jobIndex < 1) return null;
  const site = safeDecode(parts[jobIndex - 1]).trim();
  if (!site) return null;

  const tail = parts.slice(jobIndex);
  // Workday's newer UI links to /details/<slug> (or /job/details/<slug>).
  // The CXS JSON API always serves the posting under /job/<slug>.
  if (/^details$/i.test(safeDecode(tail[0]))) tail[0] = 'job';
  if (tail.length > 2 && /^details$/i.test(safeDecode(tail[1]))) tail.splice(1, 1);
  // "Apply" on a Workday posting copies the address with /apply at the end.
  // The API only serves the posting path itself, so drop the step suffix.
  while (tail.length > 1 && /^(?:apply|details|login)$/i.test(safeDecode(tail[tail.length - 1]))) tail.pop();
  if (tail.length < 2) return null;

  const tenant = hostMatch[1].toLowerCase();
  const host = source.hostname.toLowerCase();
  const path = tail.map((part) => encodeURIComponent(safeDecode(part))).join('/');
  const apiBase = `https://${host}/wday/cxs/${encodeURIComponent(tenant)}`;
  const shortTail = tail.length > 2 ? ['job', tail[tail.length - 1]].map((part) => encodeURIComponent(safeDecode(part))).join('/') : '';
  const apiUrls = [...new Set([
    `${apiBase}/${encodeURIComponent(site)}/${path}`,
    `${apiBase}/${encodeURIComponent(site.toLowerCase())}/${path}`,
    ...(shortTail ? [
      `${apiBase}/${encodeURIComponent(site)}/${shortTail}`,
      `${apiBase}/${encodeURIComponent(site.toLowerCase())}/${shortTail}`,
    ] : []),
  ])];

  return {
    tenant,
    site,
    host,
    apiUrls,
    finalUrl: `${source.origin}${source.pathname}`,
  };
}

const GENERIC_WORKDAY_SITE = /^(?:search|external|careers?|jobs?|jobsearch|home|apply|talent|candidates?|externalcareers?|externalcareersite|externalcareer|ur|hr|staff|internal|employees?|campus|universit(?:y|ies)|students?|graduates?|grads?|recruit(?:ing|ment)?)$/i;

function brandKey(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** Display form for the tenant brand: short IDs are acronyms (kla → KLA). */
function tenantBrand(tenant) {
  const raw = String(tenant || '').trim();
  if (!raw) return '';
  const key = raw.replace(/[_\-\s]+/g, ' ').trim();
  if (key.length <= 4) return key.toUpperCase();
  return key.replace(/\b\w/g, (char) => char.toUpperCase());
}

export function workdayCompanyName({ organizationName = '', site = '', tenant = '' } = {}) {
  const fromOrg = String(organizationName || '')
    .replace(/^\d+[A-Za-z]{0,2}\s+(?=[A-Za-z])/, '') // Workday sends an internal org/site code first ("1000 KLA Corporation", "303A Micron...")
    .replace(/^[A-Z]{2,5}-(?=[A-Z][a-z])/, '') // Internal entity prefix ("ESB-Jones Lang LaSalle...")
    .replace(/\s+/g, ' ')
    .trim();
  const tenantKey = brandKey(tenant);
  const usableTenant = tenantKey.length >= 2 && !/^\d+$/.test(tenantKey) && !GENERIC_WORKDAY_SITE.test(tenantKey);
  if (fromOrg) {
    // Workday names the hiring legal entity, which can be a regional subsidiary
    // of the brand shown on the career site ("3110 K-T India" on kla.wd1...).
    // When the tenant brand is not part of that name, the tenant is the real
    // employer name; when it is, keep Workday's fuller name ("1000 KLA Corporation").
    if (!usableTenant || brandKey(fromOrg).includes(tenantKey)) return fromOrg;
    return tenantBrand(tenant);
  }

  const siteLabel = String(site || '').replace(/[_\-\s]+/g, ' ').trim();
  const siteKey = siteLabel.replace(/\s+/g, '');
  if (siteLabel && !GENERIC_WORKDAY_SITE.test(siteKey)) {
    return siteLabel.replace(/\b\w/g, (char) => char.toUpperCase());
  }
  return tenantBrand(tenant);
}
