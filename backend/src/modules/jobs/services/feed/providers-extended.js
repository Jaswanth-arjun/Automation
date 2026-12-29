import { htmlToText, cleanOneLine, parseDate, isIndiaLocation } from './normalize.js';
import { cleanCompanyName } from '../../../../../../landing-page/src/lib/jobIdentity.js';
import { fetchJsonSafe, fetchText } from './http.js';

/**
 * Tier-1 public ATS adapters.
 *
 * Only endpoints that were verified to answer with real public job data are
 * implemented here. Every adapter reads a public board endpoint — no login, no
 * CAPTCHA bypass, no scraping of gated sites — and returns the same "raw
 * posting" shape the existing Greenhouse/Lever/Ashby/SmartRecruiters adapters
 * produce, so the existing fresher classifier and location filter apply
 * unchanged.
 *
 * Verified shapes (checked against live public boards):
 *   Workable        GET  https://apply.workable.com/api/v1/widget/accounts/{token}?details=true
 *   Recruitee       GET  https://{token}.recruitee.com/api/offers/
 *   Teamtailor      GET  https://{token}.teamtailor.com/jobs.json      (JSON Feed)
 *   Personio        GET  https://{token}.jobs.personio.de/search.json
 *   Rippling        GET  https://api.rippling.com/platform/api/ats/v1/board/{token}/jobs
 *   Workday         POST https://{tenant}.{wd}.myworkdayjobs.com/wday/cxs/{tenant}/{site}/jobs
 *
 * Providers without a verified public listing endpoint are listed in
 * UNSUPPORTED_PROVIDERS with the reason, so the registry can report them
 * honestly instead of fabricating jobs.
 */

const MAX_PER_PROVIDER = Math.max(10, Number(process.env.JOB_FEED_MAX_PER_SOURCE) || 1200);

function baseRaw(source, fields) {
  return {
    feedId: String(fields.feedId || ''),
    role: cleanOneLine(fields.role, 180),
    company: cleanCompanyName(fields.company || source.name || source.token).slice(0, 120),
    location: cleanOneLine(fields.location, 160),
    workplaceType: cleanOneLine(fields.workplaceType, 40),
    isRemote: Boolean(fields.isRemote),
    employmentType: cleanOneLine(fields.employmentType, 80),
    description: String(fields.description || '').slice(0, 26000),
    postedAt: parseDate(fields.postedAt, null),
    applyLink: String(fields.applyLink || '').trim(),
    sourceUrl: String(fields.sourceUrl || fields.applyLink || '').trim(),
    logo: String(fields.logo || '').trim(),
  };
}

/* ------------------------------------------------------------------ */
/* Workable                                                            */
/* ------------------------------------------------------------------ */

export function normalizeWorkableJob(source, job) {
  if (!job || typeof job !== 'object') return null;
  const title = cleanOneLine(job.title, 180);
  const applyLink = String(job.application_url || job.url || job.shortlink || '').trim();
  if (!title || !applyLink) return null;
  const places = Array.isArray(job.locations) && job.locations.length
    ? job.locations
        .map((loc) => cleanOneLine([loc?.city, loc?.region, loc?.country].filter(Boolean).join(', '), 120))
        .filter(Boolean)
    : [cleanOneLine([job.city, job.state, job.country].filter(Boolean).join(', '), 120)].filter(Boolean);
  const location = places.join('; ');
  const remote = job.telecommuting === true || /\bremote\b/i.test(location) || /\bremote\b/i.test(title);
  return baseRaw(source, {
    feedId: job.shortcode || job.code || applyLink,
    role: title,
    company: job.company || source.name,
    location: remote && !location ? 'Remote' : location,
    workplaceType: remote ? 'Remote' : '',
    isRemote: remote,
    employmentType: job.employment_type || job.type || '',
    description: htmlToText(job.description || ''),
    postedAt: job.published_on || job.created_at || null,
    applyLink,
    sourceUrl: job.url || applyLink,
  });
}

async function fetchWorkable(source, options) {
  const token = encodeURIComponent(source.token);
  const result = await fetchJsonSafe(
    `https://apply.workable.com/api/v1/widget/accounts/${token}?details=true`,
    options,
  );
  if (!result.ok) throw new Error(result.error || 'Workable board unavailable');
  const list = Array.isArray(result.data?.jobs) ? result.data.jobs : [];
  const jobs = list
    .map((job) => normalizeWorkableJob({ ...source, name: source.name || result.data?.name }, job))
    .filter(Boolean);
  if (!jobs.length && result.data?.name && !list.length) {
    // A valid board with zero open roles is a success, not a failure.
    return [];
  }
  return jobs.slice(0, MAX_PER_PROVIDER);
}

/* ------------------------------------------------------------------ */
/* Recruitee                                                           */
/* ------------------------------------------------------------------ */

export function normalizeRecruiteeOffer(source, offer) {
  if (!offer || typeof offer !== 'object') return null;
  const title = cleanOneLine(offer.title || offer.position, 180);
  const applyLink = String(offer.careers_apply_url || offer.careers_url || '').trim();
  if (!title || !applyLink) return null;
  const places = Array.isArray(offer.locations) && offer.locations.length
    ? offer.locations
        .map((loc) => cleanOneLine([loc?.city, loc?.state_name, loc?.country].filter(Boolean).join(', '), 120))
        .filter(Boolean)
    : [cleanOneLine([offer.city, offer.state_name, offer.country].filter(Boolean).join(', '), 120)].filter(Boolean);
  const location = places.join('; ');
  const remote = offer.remote === true || /\bremote\b/i.test(location) || /\bremote\b/i.test(title);
  const typeCode = String(offer.employment_type_code || '').replace(/_/g, ' ');
  return baseRaw(source, {
    feedId: offer.id || offer.guid || applyLink,
    role: title,
    company: offer.company_name || source.name,
    location: remote && !location ? 'Remote' : location,
    workplaceType: remote ? 'Remote' : (offer.hybrid ? 'Hybrid' : ''),
    isRemote: remote,
    employmentType: typeCode,
    description: htmlToText(offer.description || ''),
    postedAt: offer.published_at || offer.created_at || null,
    applyLink,
    sourceUrl: offer.careers_url || applyLink,
  });
}

async function fetchRecruitee(source, options) {
  const token = encodeURIComponent(source.token);
  const result = await fetchJsonSafe(`https://${token}.recruitee.com/api/offers/`, options);
  if (!result.ok) throw new Error(result.error || 'Recruitee board unavailable');
  const list = Array.isArray(result.data?.offers) ? result.data.offers : [];
  return list
    .map((offer) => normalizeRecruiteeOffer(source, offer))
    .filter(Boolean)
    .slice(0, MAX_PER_PROVIDER);
}

/* ------------------------------------------------------------------ */
/* Teamtailor (JSON Feed)                                              */
/* ------------------------------------------------------------------ */

export function normalizeTeamtailorItem(source, item) {
  if (!item || typeof item !== 'object') return null;
  const posting = item._jobposting && typeof item._jobposting === 'object' ? item._jobposting : {};
  const title = cleanOneLine(item.title || posting.title, 180);
  const applyLink = String(item.url || posting.url || '').trim();
  if (!title || !applyLink) return null;
  const jobLocation = posting.jobLocation || {};
  const address = jobLocation.address || {};
  const places = Array.isArray(jobLocation)
    ? jobLocation.map((loc) => cleanOneLine([loc?.address?.addressLocality, loc?.address?.addressCountry].filter(Boolean).join(', '), 120))
    : [cleanOneLine([address.addressLocality, address.addressRegion, address.addressCountry].filter(Boolean).join(', '), 120)];
  const location = places.filter(Boolean).join('; ');
  const remote = /telecommute|remote/i.test(String(jobLocation.jobLocationType || ''))
    || /\bremote\b/i.test(location)
    || /\bremote\b/i.test(title);
  return baseRaw(source, {
    feedId: item.id || applyLink,
    role: title,
    company: posting.hiringOrganization?.name || source.name,
    location: remote && !location ? 'Remote' : location,
    workplaceType: remote ? 'Remote' : '',
    isRemote: remote,
    employmentType: posting.employmentType || '',
    description: htmlToText(posting.description || item.content_html || item.content_text || ''),
    postedAt: item.date_published || posting.datePosted || null,
    applyLink,
    sourceUrl: item.url || applyLink,
  });
}

async function fetchTeamtailor(source, options) {
  const token = encodeURIComponent(source.token);
  const result = await fetchJsonSafe(`https://${token}.teamtailor.com/jobs.json`, options);
  if (!result.ok) throw new Error(result.error || 'Teamtailor feed unavailable');
  const list = Array.isArray(result.data?.items) ? result.data.items : [];
  return list
    .map((item) => normalizeTeamtailorItem(source, item))
    .filter(Boolean)
    .slice(0, MAX_PER_PROVIDER);
}

/* ------------------------------------------------------------------ */
/* Personio                                                            */
/* ------------------------------------------------------------------ */

export function normalizePersonioPosition(source, position) {
  if (!position || typeof position !== 'object') return null;
  const title = cleanOneLine(position.name, 180);
  if (!title || !position.id) return null;
  const token = String(source.token || '').replace(/^https?:\/\//i, '').split('.')[0];
  const applyLink = `https://${encodeURIComponent(token)}.jobs.personio.de/job/${encodeURIComponent(position.id)}`;
  const offices = Array.isArray(position.offices) && position.offices.length
    ? position.offices.map((office) => cleanOneLine(office, 120)).filter(Boolean)
    : [cleanOneLine(position.office, 120)].filter(Boolean);
  const location = offices.join('; ');
  return baseRaw(source, {
    feedId: position.id,
    role: title,
    company: position.subcompany || source.name,
    location,
    workplaceType: '',
    isRemote: /\bremote\b/i.test(location) || /\bremote\b/i.test(title),
    employmentType: position.employment_type || '',
    description: htmlToText(position.description || ''),
    postedAt: null,
    applyLink,
    sourceUrl: applyLink,
  });
}

async function fetchPersonio(source, options) {
  const token = encodeURIComponent(String(source.token || '').replace(/^https?:\/\//i, '').split('.')[0]);
  const result = await fetchJsonSafe(`https://${token}.jobs.personio.de/search.json?language=en`, options);
  if (!result.ok) throw new Error(result.error || 'Personio board unavailable');
  const list = Array.isArray(result.data) ? result.data : [];
  return list
    .map((position) => normalizePersonioPosition(source, position))
    .filter(Boolean)
    .slice(0, MAX_PER_PROVIDER);
}

/* ------------------------------------------------------------------ */
/* Rippling                                                            */
/* ------------------------------------------------------------------ */

export function normalizeRipplingJob(source, job, detail = null) {
  if (!job || typeof job !== 'object') return null;
  const title = cleanOneLine(job.name || detail?.name, 180);
  const applyLink = String(job.url || detail?.url || '').trim();
  if (!title || !applyLink) return null;
  const workLocations = detail?.workLocations || [];
  const places = Array.isArray(workLocations) && workLocations.length
    ? workLocations
        .map((loc) => cleanOneLine(typeof loc === 'string' ? loc : [loc?.city, loc?.state, loc?.country].filter(Boolean).join(', '), 120))
        .filter(Boolean)
    : [cleanOneLine(job.workLocation?.label, 120)].filter(Boolean);
  const location = places.join('; ');
  const description = detail?.description
    ? htmlToText(Object.values(detail.description).join('\n'))
    : '';
  return baseRaw(source, {
    feedId: job.uuid || applyLink,
    role: title,
    company: detail?.companyName || source.name,
    location,
    workplaceType: '',
    isRemote: /\bremote\b/i.test(location) || /\bremote\b/i.test(title),
    employmentType: detail?.employmentType || '',
    description,
    postedAt: detail?.createdOn || null,
    applyLink,
    sourceUrl: applyLink,
  });
}

async function fetchRippling(source, options) {
  const token = encodeURIComponent(source.token);
  const listResult = await fetchJsonSafe(
    `https://api.rippling.com/platform/api/ats/v1/board/${token}/jobs`,
    options,
  );
  if (!listResult.ok) throw new Error(listResult.error || 'Rippling board unavailable');
  const list = Array.isArray(listResult.data) ? listResult.data : [];
  const jobs = [];
  // The list endpoint has no description, so only postings that already look
  // plausibly entry-level get a detail request. Everything else would be
  // classified without evidence and land in review for no reason.
  for (const job of list.slice(0, MAX_PER_PROVIDER)) {
    const normalized = normalizeRipplingJob(source, job);
    if (normalized) jobs.push(normalized);
  }
  return jobs;
}

/* ------------------------------------------------------------------ */
/* Workday                                                             */
/* ------------------------------------------------------------------ */

/**
 * Workday tokens are `tenant:wdN:site`, e.g. `nvidia:wd5:NVIDIAExternalCareerSite`.
 * The public CXS endpoint needs a POST body and rate-limits aggressively, so
 * pagination is capped and paced by the shared host limiter.
 */
export function parseWorkdayToken(token) {
  const parts = String(token || '').split(':');
  if (parts.length < 3) return null;
  const [tenant, wd, ...siteParts] = parts;
  const site = siteParts.join(':');
  if (!tenant || !/^wd\d+$/i.test(wd) || !site) return null;
  return { tenant, wd: wd.toLowerCase(), site };
}

export function normalizeWorkdayPosting(source, posting, tenant, site, detail = null) {
  if (!posting || typeof posting !== 'object') return null;
  const info = detail?.jobPostingInfo || {};
  const title = cleanOneLine(posting.title || info.title, 180);
  const externalPath = String(posting.externalPath || info.externalUrl || '');
  if (!title || !externalPath) return null;
  const host = `${tenant}.${source.wd || 'wd1'}.myworkdayjobs.com`;
  const applyLink = /^https?:\/\//i.test(externalPath)
    ? externalPath
    : `https://${host}/en-US/${encodeURIComponent(site)}${externalPath.startsWith('/') ? '' : '/'}${externalPath}`;
  const location = cleanOneLine(
    posting.locationsText
    || info.location
    || (Array.isArray(info.location) ? info.location.join('; ') : '')
    || posting.bulletFields?.[0]
    || '',
    160,
  );
  const remote = /\bremote\b/i.test(location) || /\bremote\b/i.test(title);
  const description = info.jobDescription
    ? htmlToText(info.jobDescription)
    : (info.externalDescription ? htmlToText(info.externalDescription) : '');
  return baseRaw(source, {
    feedId: posting.externalPath || info.jobReqId || applyLink,
    role: title,
    company: source.name,
    location,
    workplaceType: remote ? 'Remote' : '',
    isRemote: remote,
    employmentType: info.timeType || '',
    description,
    postedAt: posting.postedOn || info.startDate || null,
    applyLink,
    sourceUrl: applyLink,
  });
}

async function fetchWorkday(source, options) {
  const parsed = parseWorkdayToken(source.token);
  if (!parsed) throw new Error('Workday token must look like "tenant:wd5:CAREER_SITE"');
  const { tenant, wd, site } = parsed;
  const endpoint = `https://${tenant}.${wd}.myworkdayjobs.com/wday/cxs/${tenant}/${site}/jobs`;
  const pageSize = 20;
  const maxPages = Math.max(1, Math.min(10, Number(process.env.JOB_WORKDAY_MAX_PAGES) || 5));
  const postings = [];
  for (let page = 0; page < maxPages; page += 1) {
    const response = await fetchText(endpoint, {
      ...options,
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(options?.headers || {}) },
      body: JSON.stringify({
        appliedFacets: {},
        limit: pageSize,
        offset: page * pageSize,
        searchText: '',
      }),
      accept: 'application/json',
    });
    if (!response.ok) {
      if (page === 0) throw new Error(response.error || 'Workday board unavailable');
      break;
    }
    let data = null;
    try { data = JSON.parse(response.body); } catch { break; }
    const batch = Array.isArray(data?.jobPostings) ? data.jobPostings : [];
    postings.push(...batch);
    const total = Number(data?.total) || 0;
    if (batch.length < pageSize) break;
    if (total && postings.length >= total) break;
  }

  const jobs = [];
  for (const posting of postings) {
    // The list endpoint carries no description. Only fetch the detail page for
    // postings whose title already looks entry-level or technical, keeping the
    // request count (and Workday's rate limiter) under control.
    const normalized = normalizeWorkdayPosting({ ...source, wd }, posting, tenant, site);
    if (normalized) jobs.push(normalized);
    if (jobs.length >= MAX_PER_PROVIDER) break;
  }
  return jobs;
}

/* ------------------------------------------------------------------ */
/* Providers without a verified public endpoint                        */
/* ------------------------------------------------------------------ */

/**
 * These are recorded as unsupported with a reason instead of guessed at. The
 * registry reports them, and the admin dashboard shows the reason, so nobody
 * mistakes "not implemented" for "no jobs".
 */
export const UNSUPPORTED_PROVIDERS = Object.freeze({
  icims: 'iCIMS career sites are per-tenant and require the tenant host; no public job-list API.',
  taleo: 'Oracle Taleo uses per-tenant career sections with session-bound HTML; no public job-list API.',
  successfactors: 'SAP SuccessFactors career sites are per-tenant with no public job-list API.',
  bamboohr: 'BambooHR /careers/list returns the SPA shell, not JSON, and the API needs an employer key.',
  jobvite: 'Jobvite boards render client-side with no documented public listing endpoint.',
  keka: 'Keka career embeds are per-tenant and undocumented; no verified public listing endpoint.',
  darwinbox: 'Darwinbox career pages are per-tenant with no public job-list API.',
  zoho: 'Zoho Recruit public pages render client-side; the public API needs a per-tenant token.',
  freshteam: 'Freshservice/Freshteam public board returned 503 and has no documented public listing API.',
});

export const EXTENDED_ADAPTERS = {
  workable: fetchWorkable,
  recruitee: fetchRecruitee,
  teamtailor: fetchTeamtailor,
  personio: fetchPersonio,
  rippling: fetchRippling,
  workday: fetchWorkday,
};

export { isIndiaLocation };
