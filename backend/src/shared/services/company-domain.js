/**
 * The employer's real website domain, taken from the job posting.
 *
 * Two companies can share one name ("EDMO" was one of them): a job at
 * edmo.keka.com belongs to EDMO (goedmo.com), not to any other LinkedIn page
 * whose display name also reads "EDMO". The website domain is the only signal
 * that tells those pages apart, so the campaign resolves it once from the job
 * text and then refuses any LinkedIn company page whose website differs.
 */

// Job boards and applicant tracking systems host many employers, so their own
// domain never identifies the hiring company.
const JOB_BOARD_DOMAINS = new Set([
  'keka.com', 'greenhouse.io', 'greenhouse-mail.io', 'lever.co', 'workday.com',
  'myworkdayjobs.com', 'smartrecruiters.com', 'icims.com', 'taleo.net',
  'successfactors.com', 'ashbyhq.com', 'hackerrank.com', 'codility.com',
  'hirevue.com', 'naukri.com', 'unstop.com', 'linkedin.com', 'indeed.com',
  'glassdoor.com', 'wellfound.com', 'internshala.com', 'mynexthire.com',
  'jobvite.com', 'bamboohr.com', 'recruitee.com', 'freshteam.com',
  'zohorecruit.com', 'darwinbox.com', 'rippling.com', 'instahyre.com',
  'cutshort.io', 'hirist.com', 'foundit.in', 'monster.com', 'shine.com',
  'timesjobs.com', 'bio.space', 'angellist.com', 'ycombinator.com',
  'workatastartup.com', 'ziprecruiter.com', 'simplyhired.com', 'dice.com',
  'turbohire.co', 'recruiterbox.com', 'zoho.com', 'google.com', 'docs.google.com',
  'forms.gle', 'bit.ly', 'tinyurl.com', 'logos.hunter.io', 'clearbit.com',
  'gravatar.com', 'w3.org', 'schema.org', 'example.com',
  'avature.net', 'phenompeople.com', 'teamtailor.com', 'personio.de',
  'personio.com', 'jobdexo.com', 'jobgether.com',
  'sensehq.com', 'workable.com', 'applytojob.com', 'jazzhr.com', 'gem.com',
  'dover.com', 'kula.ai', 'pyjamahr.com', 'springrecruit.com',
  'joinsuperset.com', 'superset.com', 'hackerearth.com', 'apna.co',
  'workindia.in', 'mycareernet.in', 'eightfold.ai', 'oraclecloud.com',
  'ultipro.com', 'paylocity.com', 'paycomonline.net', 'breezy.hr',
  'pinpointhq.com', 'trakstar.com', 'comeet.com', 'careers-page.com',
]);

// Consumer platforms that show up in job text but are not the employer.
const PLATFORM_DOMAINS = new Set([
  'facebook.com', 'instagram.com', 'twitter.com', 'x.com', 'youtube.com',
  'github.com', 'gitlab.com', 'medium.com', 'notion.so', 'slack.com',
  'microsoft.com', 'apple.com', 'amazon.com', 'cloudflare.com', 'adobe.com',
  'atlassian.com', 'meta.com', 'wa.me', 'whatsapp.com', 'telegram.me',
  't.me', 'discord.com', 'spotify.com', 'netflix.com', 'paypal.com',
]);

// A bare domain seen in plain text: "goedmo.com", "www.goedmo.com".
const BARE_DOMAIN = /\b((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:com|org|net|in|io|ai|co|us|uk|ca|de|dev|app|tech|xyz|me|info|biz|edu|so|to|site|online|store|company|global|solutions|systems|cloud|careers|jobs))\b/gi;

// "Website: ...", "Company website - ...", "Web: ...", "Site: ...".
const LABELLED_SITE = /(?:company\s+)?(?:website|web\s*site|web|site|url)\s*[:\-–]\s*([^\s,;|)]+)/gi;

export function registrableDomain(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  let host = raw;
  try {
    host = new URL(/^https?:\/\//i.test(raw) ? raw : `http://${raw}`).hostname;
  } catch {
    host = raw.split('/')[0].split('?')[0];
  }
  return String(host || '').toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
}

export function isIgnoredSiteDomain(domain) {
  const host = registrableDomain(domain);
  if (!host || !host.includes('.')) return true;
  if (JOB_BOARD_DOMAINS.has(host) || PLATFORM_DOMAINS.has(host)) return true;
  for (const known of JOB_BOARD_DOMAINS) {
    if (host.endsWith(`.${known}`)) return true;
  }
  for (const known of PLATFORM_DOMAINS) {
    if (host.endsWith(`.${known}`)) return true;
  }
  // Image/logo endpoints, tracking links and mail domains never identify a site.
  if (/^(logos?|images?|cdn|static|assets|media|track|click|email|mail|newsletter)\./i.test(host)) return true;
  return false;
}

// Common two-part public suffixes (acme.co.in, acme.co.uk) so the brand root of
// "careers.acme.co.in" stays "acme.co.in", not "co.in".
const MULTI_PART_SUFFIXES = new Set([
  'co.in', 'net.in', 'org.in', 'ac.in', 'com.in', 'co.uk', 'org.uk', 'ac.uk',
  'com.au', 'net.au', 'org.au', 'co.jp', 'ne.jp', 'com.br', 'com.mx', 'com.sg',
  'com.hk', 'com.my', 'co.za', 'com.pk', 'com.bd', 'com.np', 'co.id', 'co.kr',
  'com.tw', 'com.cn', 'com.tr', 'com.ae', 'co.nz', 'co.il',
]);

/**
 * The brand-level domain for a host: "jobsearch.harman.com" → "harman.com",
 * "careers.acme.co.in" → "acme.co.in".
 */
export function siteRootDomain(value) {
  const host = registrableDomain(value);
  if (!host) return '';
  const parts = host.split('.');
  if (parts.length <= 2) return host;
  const lastTwo = parts.slice(-2).join('.');
  if (MULTI_PART_SUFFIXES.has(lastTwo) && parts.length >= 3) return parts.slice(-3).join('.');
  return lastTwo;
}

/**
 * Two domains describe the same company when they share the same brand root:
 * "harman.com", "www.harman.com", "careers.harman.com" and "jobsearch.harman.com"
 * all belong to Harman. A different brand ("goedmo.com" vs "edmo.com") still does not match.
 */
export function sameSiteDomain(a, b) {
  const left = siteRootDomain(a);
  const right = siteRootDomain(b);
  if (!left || !right) return false;
  return left === right;
}

/** Every usable company-website domain found in one block of text, best first. */
export function companyDomainsFromText(text, { includeIgnored = false } = {}) {
  const body = String(text || '');
  if (!body) return [];
  const found = [];
  const push = (value, { bare = false } = {}) => {
    const domain = registrableDomain(value);
    if (!domain || (!includeIgnored && isIgnoredSiteDomain(domain)) || found.includes(domain)) return;
    // A bare match inside normal prose is often a degree or product name
    // ("B.Tech", "Node.js"), so it needs a real-looking name or a www prefix.
    const label = domain.split('.')[0];
    if (bare && !String(value).toLowerCase().includes('www.') && label.length < 3) return;
    found.push(domain);
  };

  // 1. An explicit "Website: …" line is the employer's own claim.
  LABELLED_SITE.lastIndex = 0;
  let match;
  while ((match = LABELLED_SITE.exec(body))) push(match[1]);

  // 2. Any remaining bare domain in the text.
  BARE_DOMAIN.lastIndex = 0;
  while ((match = BARE_DOMAIN.exec(body))) push(match[1], { bare: true });

  return found;
}

const HTML_SITE_LABEL = /^(?:home|website|company website|official website|visit website|visit our website|our website|company site|official site|about us|about)$/i;
const HTML_SITE_ATTR = /\b(?:navbar-brand|org-logo|brand|logo|site-header|header-logo|company-website|company-site|website-link|org-top-card)\b/i;

function decodeHtmlEntities(value) {
  return String(value || '')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

function htmlText(fragment) {
  return decodeHtmlEntities(String(fragment || '').replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The employer's own website link on an ATS/careers page.
 *
 * A Keka page (inheritx.keka.com) renders the employer link in its header
 * ("<a href=\"https://www.inheritx.com\" ...>Home</a>"). The ATS host itself is
 * never the employer's site, so only external, non-job-board links count. The
 * header/brand link is checked first, then an explicit "website/home" link,
 * and finally JSON-LD hiringOrganization.url when present.
 */
export function employerSiteFromHtml(html, baseUrl = '') {
  const raw = String(html || '');
  if (!raw) return '';
  const baseHref = /^https?:\/\//i.test(String(baseUrl)) ? String(baseUrl) : '';
  const baseUrlObj = (() => { try { return new URL(baseHref); } catch { return null; } })();
  const baseHost = baseUrlObj ? baseUrlObj.hostname.replace(/^www\./i, '').toLowerCase() : '';

  const usable = (href) => {
    if (!href) return '';
    try {
      const resolved = new URL(decodeHtmlEntities(href), baseHref || 'https://placeholder.invalid/');
      if (!/^https?:$/i.test(resolved.protocol)) return '';
      const host = resolved.hostname.replace(/^www\./i, '').toLowerCase();
      if (!host || host === baseHost) return '';
      const domain = registrableDomain(resolved.hostname);
      if (!domain || isIgnoredSiteDomain(domain)) return '';
      return resolved.href;
    } catch {
      return '';
    }
  };

  const cleaned = raw
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');

  const collect = (fragment, priority) => {
    const out = [];
    for (const match of String(fragment || '').matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
      const attrs = match[1] || '';
      const hrefMatch = attrs.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
      const href = usable(hrefMatch?.[1] || hrefMatch?.[2] || hrefMatch?.[3] || '');
      if (!href) continue;
      const text = htmlText(match[2]);
      const idClass = attrs.match(/\b(?:id|class|aria-label)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)?.join(' ') || '';
      const isLabel = HTML_SITE_LABEL.test(text);
      const isBrand = HTML_SITE_ATTR.test(idClass) || /<(?:img|svg|picture)\b/i.test(match[2]);
      if (priority === 1 || isLabel || isBrand) {
        out.push({ href, priority: isBrand ? Math.min(priority, 2) : priority });
      }
    }
    return out;
  };

  const candidates = [];
  for (const header of cleaned.matchAll(/<(header|nav)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
    candidates.push(...collect(header[2], 1));
  }
  // Explicit JSON-LD hiringOrganization.url is authoritative when present
  // (some ATS pages have no header link at all).
  for (const block of raw.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const parsed = JSON.parse(block[1]);
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        const orgUrl = item?.hiringOrganization?.url || item?.['@graph']?.find?.((n) => n?.['@type'] === 'JobPosting')?.hiringOrganization?.url;
        const href = usable(orgUrl);
        if (href) candidates.push({ href, priority: 2 });
      }
    } catch { /* not this block */ }
  }
  candidates.push(...collect(cleaned, 3));
  candidates.sort((a, b) => a.priority - b.priority);
  return candidates[0]?.href || '';
}

/**
 * Does a domain look like it belongs to this company name? "Zycus" owns
 * zycus.com, while skilate.com is an outside job site that only carried the
 * posting. Text and link guesses are checked with this before they are used to
 * reject a name-matched LinkedIn company page.
 */
export function domainRelatedToCompany(domain, companyName) {
  const label = (siteRootDomain(domain).split('.')[0] || '').replace(/[^a-z0-9]/g, '');
  const words = String(companyName || '').toLowerCase().replace(/&/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  if (!label || label.length < 3 || !words.length) return false;
  const generic = new Set([
    'inc', 'incorporated', 'corp', 'corporation', 'company', 'co', 'limited', 'ltd',
    'llc', 'llp', 'plc', 'pvt', 'private', 'the', 'and', 'technologies', 'technology',
    'solutions', 'services', 'systems', 'software', 'labs', 'group', 'global', 'india',
    'international', 'industries', 'enterprises', 'consulting', 'consultants',
  ]);
  const core = words.filter((word) => word.length >= 3 && !generic.has(word));
  const tokens = core.length ? core : words.filter((word) => word.length >= 3);
  if (tokens.some((word) => label.includes(word) || word.includes(label))) return true;
  // Name initials: "L&T Technology Services" → ltts.com.
  const acronym = words.map((word) => word[0]).join('');
  if (acronym.length >= 2 && (label === acronym || label.startsWith(acronym) || acronym.startsWith(label))) return true;
  return false;
}

/** A usable employer domain for this company name, or '' when it looks unrelated. */
export function trustedCompanyDomain(domain, companyName = '') {
  const clean = registrableDomain(domain);
  if (!clean || isIgnoredSiteDomain(clean)) return '';
  if (!String(companyName || '').trim()) return clean;
  return domainRelatedToCompany(clean, companyName) ? clean : '';
}

/**
 * The employer's website domain for a job record. Returns '' when the posting
 * gives no usable site (a job-board link alone is not the employer's site).
 */
export function companyDomainFromJob(job) {
  if (!job) return '';
  const direct = [
    job.companyWebsite, job.website, job.companySite, job.companyDomain, job.companyUrl,
  ].filter(Boolean);
  for (const value of direct) {
    const domain = registrableDomain(value);
    if (domain && !isIgnoredSiteDomain(domain)) return domain;
  }
  // A domain read from the description or the posting link must look like the
  // employer's own name; an unknown job-board host (skilate.com for "Zycus")
  // is ignored instead of blocking the right LinkedIn company page later.
  const belongs = (domain) => !domain || !String(job.company || '').trim()
    || domainRelatedToCompany(domain, job.company);
  const domains = companyDomainsFromText(job.description || job.jobDescription || '');
  if (domains[0] && belongs(domains[0])) return domains[0];
  // An employer's own careers host (jobsearch.harman.com) identifies it, while
  // job-board/ATS hosts (acme.keka.com, *.avature.net) stay ignored above.
  for (const value of [job.applyLink, job.sourceUrl, job.url]) {
    const domain = registrableDomain(value);
    if (domain && !isIgnoredSiteDomain(domain) && belongs(domain)) return domain;
  }
  return '';
}
