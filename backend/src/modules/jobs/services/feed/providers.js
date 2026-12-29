import { htmlToText, cleanOneLine, parseDate, isIndiaLocation } from './normalize.js';
import { cleanCompanyName } from '../../../../../../landing-page/src/lib/jobIdentity.js';
import { EXTENDED_ADAPTERS, UNSUPPORTED_PROVIDERS } from './providers-extended.js';

/**
 * Public ATS provider adapters for the automatic fresher-job feed.
 *
 * Every provider reads a public job-board endpoint (no login, no scraping of
 * gated sites) and returns the same normalised "raw posting" shape. The
 * collector applies location, fresher and quality rules after this layer.
 */

const DEFAULT_TIMEOUT_MS = Math.max(3000, Number(process.env.JOB_FETCH_TIMEOUT_MS) || 20000);
const DEFAULT_RETRIES = Math.max(0, Math.min(3, Number(process.env.JOB_FETCH_RETRIES ?? 1)));
const USER_AGENT = 'HamzoohJobFeed/1.0 (+https://hamzooh.com; fresher-jobs)';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function retryableStatus(status) {
  return status === 429 || status === 408 || status >= 500;
}

export async function fetchJson(url, { fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS, retries = DEFAULT_RETRIES } = {}) {
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, {
        method: 'GET',
        headers: { accept: 'application/json', 'user-agent': USER_AGENT },
        signal: controller.signal,
      });
      if (!response.ok) {
        const error = new Error(`HTTP ${response.status}`);
        error.status = response.status;
        if (!retryableStatus(response.status)) throw error;
        lastError = error;
      } else {
        return await response.json();
      }
    } catch (error) {
      const normalized = error?.name === 'AbortError'
        ? Object.assign(new Error(`Request timed out after ${timeoutMs}ms`), { code: 'TIMEOUT' })
        : error;
      lastError = normalized;
      // Non-retryable HTTP statuses were thrown above; bail immediately.
      if (normalized?.status && !retryableStatus(normalized.status)) throw normalized;
    } finally {
      clearTimeout(timer);
    }
    if (attempt < retries) {
      const retryAfter = Number(lastError?.retryAfter);
      await sleep(Math.min(3000, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 350 * (attempt + 1)));
    }
  }
  throw lastError || new Error('Request failed');
}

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
/* Greenhouse                                                          */
/* ------------------------------------------------------------------ */

export function normalizeGreenhouseJob(source, job) {
  if (!job || typeof job !== 'object') return null;
  const location = cleanOneLine(job.location?.name || job.location || '', 160);
  const applyLink = String(job.absolute_url || '').trim();
  if (!job.title || !applyLink) return null;
  const description = htmlToText(job.content || '');
  return baseRaw(source, {
    feedId: job.id ?? job.internal_job_id ?? applyLink,
    role: job.title,
    company: job.company_name || source.name,
    location,
    workplaceType: /remote/i.test(location) ? 'Remote' : '',
    isRemote: /\bremote\b/i.test(location),
    employmentType: '',
    description,
    postedAt: job.first_published || job.updated_at || null,
    applyLink,
    sourceUrl: applyLink,
  });
}

async function fetchGreenhouse(source, options) {
  const token = encodeURIComponent(source.token);
  const data = await fetchJson(
    `https://boards-api.greenhouse.io/v1/boards/${token}/jobs?content=true`,
    options,
  );
  const list = Array.isArray(data?.jobs) ? data.jobs : [];
  return list.map((job) => normalizeGreenhouseJob(source, job)).filter(Boolean);
}

/* ------------------------------------------------------------------ */
/* Lever                                                               */
/* ------------------------------------------------------------------ */

export function normalizeLeverJob(source, job) {
  if (!job || typeof job !== 'object') return null;
  const categories = job.categories || {};
  const allLocations = Array.isArray(categories.allLocations)
    ? categories.allLocations.filter(Boolean).join(', ')
    : '';
  const location = cleanOneLine(categories.location || allLocations || job.workplaceType || '', 160);
  const workplaceRaw = String(job.workplaceType || '').toLowerCase();
  const applyLink = String(job.hostedUrl || job.applyUrl || '').trim();
  if (!job.text || !applyLink) return null;
  const lists = Array.isArray(job.lists)
    ? job.lists
        .map((item) => `• ${item.text || ''}\n${htmlToText(item.content || item.contentPlain || '')}`)
        .join('\n')
    : '';
  const description = [
    job.descriptionPlain || htmlToText(job.description || ''),
    job.additionalPlain || htmlToText(job.additional || ''),
    lists,
  ]
    .filter(Boolean)
    .join('\n\n');
  const country = String(job.country || '').trim().toUpperCase();
  return baseRaw(source, {
    feedId: job.id || applyLink,
    role: job.text,
    company: source.name,
    location: location || (country === 'IN' ? 'India' : ''),
    workplaceType: workplaceRaw === 'remote' ? 'Remote' : workplaceRaw === 'hybrid' ? 'Hybrid' : workplaceRaw === 'onsite' ? 'On-site' : '',
    isRemote: workplaceRaw === 'remote' || /\bremote\b/i.test(location),
    employmentType: categories.commitment || '',
    description,
    postedAt: job.createdAt || null,
    applyLink,
    sourceUrl: job.applyUrl || applyLink,
  });
}

async function fetchLever(source, options) {
  const token = encodeURIComponent(source.token);
  const data = await fetchJson(`https://api.lever.co/v0/postings/${token}?mode=json`, options);
  const list = Array.isArray(data) ? data : [];
  return list.map((job) => normalizeLeverJob(source, job)).filter(Boolean);
}

/* ------------------------------------------------------------------ */
/* Ashby                                                               */
/* ------------------------------------------------------------------ */

export function normalizeAshbyJob(source, job) {
  if (!job || typeof job !== 'object') return null;
  if (job.isListed === false) return null;
  const secondary = Array.isArray(job.secondaryLocations)
    ? job.secondaryLocations
        .map((item) => (typeof item === 'string' ? item : item?.location || item?.name || ''))
        .filter(Boolean)
    : [];
  const location = cleanOneLine([job.location, ...secondary].filter(Boolean).join('; '), 180);
  const workplaceRaw = String(job.workplaceType || '').toLowerCase();
  const applyLink = String(job.jobUrl || job.applyUrl || '').trim();
  if (!job.title || !applyLink) return null;
  return baseRaw(source, {
    feedId: job.id || applyLink,
    role: job.title,
    company: source.name,
    location,
    workplaceType: workplaceRaw === 'remote' ? 'Remote' : workplaceRaw === 'hybrid' ? 'Hybrid' : workplaceRaw === 'onsite' ? 'On-site' : '',
    isRemote: Boolean(job.isRemote) || workplaceRaw === 'remote' || /\bremote\b/i.test(location),
    employmentType: job.employmentType || '',
    description: job.descriptionPlain || htmlToText(job.descriptionHtml || ''),
    postedAt: job.publishedAt || null,
    applyLink,
    sourceUrl: job.applyUrl || applyLink,
  });
}

async function fetchAshby(source, options) {
  const token = encodeURIComponent(source.token);
  const data = await fetchJson(
    `https://api.ashbyhq.com/posting-api/job-board/${token}?includeCompensation=true`,
    options,
  );
  const list = Array.isArray(data?.jobs) ? data.jobs : Array.isArray(data) ? data : [];
  return list.map((job) => normalizeAshbyJob(source, job)).filter(Boolean);
}

/* ------------------------------------------------------------------ */
/* SmartRecruiters                                                     */
/* ------------------------------------------------------------------ */

function smartRecruitersLocation(location) {
  if (!location || typeof location !== 'object') return { label: '', remote: false, hybrid: false };
  const parts = [location.city, location.region, location.country].filter(Boolean);
  const label = cleanOneLine(location.fullLocation || parts.join(', '), 160);
  return {
    label,
    remote: Boolean(location.remote),
    hybrid: Boolean(location.hybrid),
    country: String(location.country || '').toLowerCase(),
  };
}

export function normalizeSmartRecruitersPosting(source, posting, detail = null) {
  if (!posting || typeof posting !== 'object') return null;
  const loc = smartRecruitersLocation(detail?.location || posting.location);
  const applyLink = String(detail?.applyUrl || detail?.postingUrl || `https://jobs.smartrecruiters.com/${encodeURIComponent(source.token)}/${posting.id}`).trim();
  const sections = detail?.jobAd?.sections || {};
  const description = Object.values(sections)
    .map((section) => {
      if (!section) return '';
      return htmlToText(section.text || section.content || '');
    })
    .filter(Boolean)
    .join('\n\n');
  const employment = detail?.typeOfEmployment?.label || posting.typeOfEmployment?.label || '';
  return baseRaw(source, {
    feedId: posting.id || posting.uuid || applyLink,
    role: posting.name || detail?.name,
    company: posting.company?.name || detail?.company?.name || source.name,
    location: loc.label,
    workplaceType: loc.remote ? 'Remote' : loc.hybrid ? 'Hybrid' : '',
    isRemote: loc.remote,
    employmentType: employment,
    description,
    postedAt: posting.releasedDate || detail?.releasedDate || null,
    applyLink,
    sourceUrl: detail?.postingUrl || applyLink,
  });
}

function smartRecruitersPrefilter(posting) {
  const loc = smartRecruitersLocation(posting?.location);
  if (loc.country === 'in' || isIndiaLocation(loc.label)) return true;
  if (loc.remote && !loc.label) return true;
  // Remote roles still pass; non-remote roles outside India are skipped before
  // spending a detail request on them.
  return loc.remote;
}

async function fetchSmartRecruiters(source, options) {
  const token = encodeURIComponent(source.token);
  const postings = [];
  const pageSize = 100;
  for (let offset = 0; offset < 500; offset += pageSize) {
    const page = await fetchJson(
      `https://api.smartrecruiters.com/v1/companies/${token}/postings?limit=${pageSize}&offset=${offset}`,
      options,
    );
    const content = Array.isArray(page?.content) ? page.content : [];
    postings.push(...content);
    if (content.length < pageSize) break;
    if (Number.isFinite(page?.totalFound) && postings.length >= page.totalFound) break;
  }
  const shortlist = postings.filter(smartRecruitersPrefilter);
  const detailOptions = { ...options, retries: 0 };
  const jobs = [];
  const concurrency = 4;
  let index = 0;
  const workers = Array.from({ length: Math.min(concurrency, shortlist.length) }, async () => {
    while (index < shortlist.length) {
      const posting = shortlist[index];
      index += 1;
      let detail = null;
      try {
        detail = await fetchJson(
          `https://api.smartrecruiters.com/v1/companies/${token}/postings/${encodeURIComponent(posting.id)}`,
          detailOptions,
        );
      } catch {
        // Without the ad body a posting cannot be classified as fresher; skip.
        continue;
      }
      const normalized = normalizeSmartRecruitersPosting(source, posting, detail);
      if (normalized) jobs.push(normalized);
    }
  });
  await Promise.all(workers);
  return jobs;
}

/* ------------------------------------------------------------------ */
/* Registry / dispatch                                                 */
/* ------------------------------------------------------------------ */

const ADAPTERS = {
  greenhouse: fetchGreenhouse,
  lever: fetchLever,
  ashby: fetchAshby,
  smartrecruiters: fetchSmartRecruiters,
  ...EXTENDED_ADAPTERS,
};

export const SUPPORTED_PROVIDERS = Object.freeze(Object.keys(ADAPTERS));

/**
 * Providers we deliberately do not call, with the reason. Exposed so the
 * registry and admin dashboard can report them honestly instead of silently
 * returning zero jobs.
 */
export { UNSUPPORTED_PROVIDERS, EXTENDED_ADAPTERS };

export function providerSupported(provider) {
  return Object.prototype.hasOwnProperty.call(ADAPTERS, String(provider || '').toLowerCase());
}

export function providerStatus(provider) {
  const key = String(provider || '').toLowerCase();
  if (Object.prototype.hasOwnProperty.call(ADAPTERS, key)) return { provider: key, status: 'supported' };
  if (Object.prototype.hasOwnProperty.call(UNSUPPORTED_PROVIDERS, key)) {
    return { provider: key, status: 'unsupported', reason: UNSUPPORTED_PROVIDERS[key] };
  }
  return { provider: key, status: 'unknown', reason: 'No adapter and no recorded limitation.' };
}

export async function fetchSourceJobs(source, options = {}) {
  const provider = String(source?.provider || '').toLowerCase();
  const adapter = ADAPTERS[provider];
  if (!adapter) throw new Error(`Unsupported provider: ${source?.provider || 'unknown'}`);
  if (!source?.token) throw new Error(`Source ${source?.id || provider} has no board token`);
  return adapter({ ...source, provider }, options);
}
