/**
 * Application lifecycle helpers (pure, shared by browser + Node tests).
 *
 * Rules:
 *   - An applied job keeps a compact snapshot of the posting so it can stay
 *     visible in that user's Dashboard / Jobs / Job Tracker even after the
 *     posting disappears from the server feed.
 *   - With an application deadline, the application expires at the end of
 *     that deadline day.
 *   - Without a deadline, a closed/removed posting expires 7 days after it
 *     was first observed closed.
 *   - Expired applications are removed for that user only and a per-user
 *     tombstone stops stale emails/tasks/detections from recreating them.
 */

export const EXPIRED_AFTER_CLOSED_MS = 7 * 24 * 60 * 60 * 1000;
export const EXPIRED_APPLICATIONS_KEY = 'wayin_expired_applications';

const APPLIED_STATUSES = new Set(['applied', 'shortlisted', 'assessment', 'interview', 'offer', 'rejected']);
const NON_APPLIED_STATUSES = new Set(['outreach', 'saved', 'not applied']);

const MONTHS = {
  jan: 0,
  january: 0,
  feb: 1,
  february: 1,
  mar: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  jun: 5,
  june: 5,
  jul: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  december: 11,
};

const MONTH_TOKEN = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*';
const DATE_TOKEN = [
  '\\d{4}-\\d{1,2}-\\d{1,2}(?:[T ]\\d{1,2}:\\d{2}(?::\\d{2})?(?:\\.\\d+)?(?:Z|[+-]\\d{2}:?\\d{2})?)?',
  `\\d{1,2}(?:st|nd|rd|th)?[\\s,/-]+${MONTH_TOKEN}[\\s,/-]+\\d{2,4}`,
  `${MONTH_TOKEN}[\\s.-]+\\d{1,2}(?:st|nd|rd|th)?[\\s,/-]+\\d{2,4}`,
  '\\d{1,2}[\\/.-]\\d{1,2}[\\/.-]\\d{2,4}',
].join('|');

const DATE_TOKEN_RE = new RegExp(DATE_TOKEN, 'gi');
const DEADLINE_KEYWORD = '(?:application\\s+deadline|deadline|last\\s+date(?:\\s+to\\s+apply)?|apply\\s+(?:before|by)|applications?\\s+(?:close|closes|closing|end)(?:\\s+(?:on|by))?|closing\\s+date|closes?\\s+(?:on|by)|valid\\s+through)';
const DEADLINE_TEXT_RE = new RegExp(`${DEADLINE_KEYWORD}[^0-9\\n]{0,40}\\n?[^0-9\\n]{0,24}(${DATE_TOKEN})`, 'i');

export const normText = (value) => String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');

function normUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  try {
    const url = new URL(raw);
    if (!/^https?:$/.test(url.protocol)) return raw.toLowerCase();
    url.hash = '';
    const path = url.pathname.replace(/\/+$/, '');
    return `${url.hostname.replace(/^www\./i, '').toLowerCase()}${path.toLowerCase()}${url.search.toLowerCase()}`;
  } catch {
    return raw.toLowerCase().replace(/\/+$/, '');
  }
}

function toIso(value) {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

function endOfUtcDay(year, monthIndex, day) {
  if (!Number.isFinite(year) || !Number.isFinite(monthIndex) || !Number.isFinite(day)) return null;
  const date = new Date(Date.UTC(year, monthIndex, day, 23, 59, 59, 999));
  if (
    date.getUTCFullYear() !== year
    || date.getUTCMonth() !== monthIndex
    || date.getUTCDate() !== day
  ) {
    return null;
  }
  return date;
}

function normalizeYear(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return NaN;
  return num < 100 ? 2000 + num : num;
}

function parseExactDate(value) {
  if (value == null || value === '') return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : new Date(value.getTime());
  if (typeof value === 'number') {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  if (typeof value !== 'string') return null;

  let text = value.trim();
  if (!text) return null;
  text = text.replace(/^[\s:–—-]+/, '').replace(/[\s.]+$/, '');
  if (!text) return null;

  // Full ISO timestamp (with or without milliseconds/timezone).
  if (/^\d{4}-\d{1,2}-\d{1,2}[T ]\d{1,2}:\d{2}/.test(text)) {
    const date = new Date(text);
    return Number.isNaN(date.getTime()) ? null : date;
  }

  // YYYY-MM-DD is a calendar day, so it runs until the end of that day UTC.
  let match = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (match) return endOfUtcDay(Number(match[1]), Number(match[2]) - 1, Number(match[3]));

  // 30/12/2026, 30-12-2026, 30.12.2026 (day-first unless only month-first fits).
  match = text.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/);
  if (match) {
    const year = normalizeYear(match[3]);
    let day = Number(match[1]);
    let month = Number(match[2]);
    if (month > 12 && day <= 12) {
      const swap = day;
      day = month;
      month = swap;
    }
    return endOfUtcDay(year, month - 1, day);
  }

  // 30 Dec 2026 / 30th December, 2026 / 30-Dec-26
  match = text.match(/^(\d{1,2})(?:st|nd|rd|th)?[\s,/-]+([a-zA-Z]{3,9})[\s,/-]+(\d{2,4})$/);
  if (match) {
    const month = MONTHS[match[2].toLowerCase()];
    if (month === undefined) return null;
    return endOfUtcDay(normalizeYear(match[3]), month, Number(match[1]));
  }

  // Dec 30, 2026 / December 30th 2026
  match = text.match(/^([a-zA-Z]{3,9})[\s.-]+(\d{1,2})(?:st|nd|rd|th)?[\s,/-]+(\d{2,4})$/);
  if (match) {
    const month = MONTHS[match[1].toLowerCase()];
    if (month === undefined) return null;
    return endOfUtcDay(normalizeYear(match[3]), month, Number(match[2]));
  }

  return null;
}

/** Parse a date value or the first date mentioned inside a short string. */
export function parseDeadlineDate(value) {
  const exact = parseExactDate(value);
  if (exact) return exact;
  if (typeof value !== 'string') return null;
  const tokens = value.match(DATE_TOKEN_RE) || [];
  for (const token of tokens) {
    const parsed = parseExactDate(token);
    if (parsed) return parsed;
  }
  return null;
}

/** Extract a job posting's application deadline as an ISO string (or null). */
export function extractDeadlineAt(job) {
  if (!job || typeof job !== 'object') return null;

  const directFields = [
    'deadlineAt',
    'applicationDeadline',
    'applicationDeadlineAt',
    'deadline',
    'applyDeadline',
    'closingDate',
    'closesAt',
    'closingAt',
    'validThrough',
    'lastDateToApply',
    'applicationClosingDate',
  ];
  for (const key of directFields) {
    const value = job[key];
    if (value == null || value === '') continue;
    const parsed = parseDeadlineDate(value);
    if (parsed) return parsed.toISOString();
  }

  const details = Array.isArray(job.jobDetails) ? job.jobDetails : [];
  for (const item of details) {
    if (!item) continue;
    const label = String(item.label || item.name || item.key || '').trim();
    const value = String(item.value || item.text || '').trim();
    if (!label || !value) continue;
    if (/(?:deadline|last\s*date|apply\s*(?:before|by)|closing|closes|valid\s*through|applications?\s*(?:close|end))/i.test(label)) {
      const parsed = parseDeadlineDate(value);
      if (parsed) return parsed.toISOString();
    }
  }

  const parts = [
    job.description,
    job.jobDescription,
    job.summary,
    ...(Array.isArray(job.qualifications) ? job.qualifications : []),
  ].filter(Boolean);
  if (!parts.length) return null;

  const plain = parts
    .join('\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\r\n?/g, '\n');

  const match = plain.match(DEADLINE_TEXT_RE);
  if (match) {
    const parsed = parseDeadlineDate(match[1]);
    if (parsed) return parsed.toISOString();
  }

  // Some descriptions put the date a line away from the label with extra
  // decoration between them (e.g. "⏳ Deadline\n👍\n30 Dec 2026").
  const looseRe = new RegExp(`${DEADLINE_KEYWORD}(?:[^\\n]{0,40}\\n){0,2}[^0-9]{0,24}(${DATE_TOKEN})`, 'gi');
  let loose = looseRe.exec(plain);
  while (loose) {
    const parsed = parseDeadlineDate(loose[1]);
    if (parsed) return parsed.toISOString();
    loose = looseRe.exec(plain);
  }
  return null;
}

/** Compact, serializable copy of the posting stored with an application. */
export function buildJobSnapshot(job, now = new Date()) {
  if (!job || typeof job !== 'object') return null;
  const filters = job.filters && typeof job.filters === 'object' ? job.filters : {};
  const title = String(job.title || job.role || '').trim();
  const company = String(job.company || '').trim();
  if (!title && !company) return null;

  const requiredSkills = Array.isArray(job.requiredSkills)
    ? job.requiredSkills
    : Array.isArray(job.mustHaveSkills) ? job.mustHaveSkills : [];
  const preferredSkills = Array.isArray(job.preferredSkills)
    ? job.preferredSkills
    : Array.isArray(job.goodToHaveSkills) ? job.goodToHaveSkills : [];
  const allSkills = Array.isArray(job.skills) && job.skills.length
    ? job.skills
    : [...requiredSkills, ...preferredSkills];
  const jobDetails = Array.isArray(job.jobDetails)
    ? job.jobDetails
      .map((item) => ({
        label: String(item?.label || item?.name || '').trim(),
        value: String(item?.value || item?.text || '').trim(),
      }))
      .filter((item) => item.label || item.value)
      .slice(0, 20)
    : [];
  const description = String(job.description || job.jobDescription || '').trim();

  const snapshot = {
    id: job.id != null ? String(job.id) : '',
    title: title || 'Role not specified',
    company: company || 'Unknown company',
    companyLogoUrl: String(job.companyLogoUrl || job.logo || '').trim(),
    location: String(job.location || filters.location || filters.workMode || '').trim(),
    type: String(job.type || filters.type || 'Full Time').trim(),
    category: String(job.category || filters.category || filters.experience || filters.visibility || 'Freshers').trim(),
    experienceLabel: String(job.experienceLabel || filters.experienceLabel || '').trim(),
    applyLink: String(job.applyLink || '').trim(),
    sourceUrl: String(job.sourceUrl || '').trim(),
    source: job.source || 'admin',
    description: description.length > 8000 ? `${description.slice(0, 8000)}…` : description,
    skills: allSkills.filter(Boolean).slice(0, 80),
    requiredSkills: requiredSkills.filter(Boolean).slice(0, 60),
    preferredSkills: preferredSkills.filter(Boolean).slice(0, 60),
    jobDetails,
    postedAt: job.postedAt || job.createdAt || '',
    createdAt: job.createdAt || job.postedAt || '',
    snapshotAt: toIso(now),
  };
  const experienceMin = job.experienceMin ?? filters.experienceMin;
  const experienceMax = job.experienceMax ?? filters.experienceMax;
  if (experienceMin !== undefined && experienceMin !== null && Number.isFinite(Number(experienceMin))) {
    snapshot.experienceMin = Number(experienceMin);
  }
  if (experienceMax !== undefined && experienceMax !== null && Number.isFinite(Number(experienceMax))) {
    snapshot.experienceMax = Number(experienceMax);
  }
  const deadlineAt = extractDeadlineAt(job);
  if (deadlineAt) snapshot.deadlineAt = deadlineAt;
  return snapshot;
}

function snapshotSignature(snapshot) {
  if (!snapshot) return '';
  const { snapshotAt: _snapshotAt, ...rest } = snapshot;
  return JSON.stringify(rest);
}

/** Keep existing snapshot data when the refreshed job object is missing a field. */
export function mergeJobSnapshot(previous, next) {
  if (!next) return previous || null;
  if (!previous) return next;
  const merged = { ...next };
  for (const [key, value] of Object.entries(previous)) {
    if (key === 'snapshotAt') continue;
    const valueMissing = value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0);
    const nextMissing = merged[key] === undefined || merged[key] === null || merged[key] === '' || (Array.isArray(merged[key]) && merged[key].length === 0);
    if (nextMissing && !valueMissing) merged[key] = value;
  }
  if (!merged.deadlineAt && previous.deadlineAt) merged.deadlineAt = previous.deadlineAt;
  if (snapshotSignature(merged) === snapshotSignature(previous)) return previous;
  merged.snapshotAt = next.snapshotAt || toIso(new Date());
  return merged;
}

export function isAppliedApplication(app) {
  if (!app || typeof app !== 'object') return false;
  const status = normText(app.status || 'Applied');
  if (NON_APPLIED_STATUSES.has(status)) return false;
  if (app.referralSentTo && !app.appliedViaExtension && !app.directAppliedAt && !app.appliedViaDetectedPage && !app.appliedViaEmail && !app.taskId) {
    return false;
  }
  if (APPLIED_STATUSES.has(status)) return true;
  return Boolean(
    app.stage === 'apply'
    || app.appliedViaExtension
    || app.directAppliedAt
    || app.appliedViaDetectedPage
    || app.appliedViaEmail
    || app.taskId,
  );
}

/** Deadline date for an application record (stored or parsed from snapshot). */
export function applicationDeadline(app) {
  if (!app) return null;
  const direct = parseDeadlineDate(app.deadlineAt);
  if (direct) return direct;
  const fromSnapshot = extractDeadlineAt(app.jobSnapshot);
  if (fromSnapshot) return new Date(fromSnapshot);
  return null;
}

/** ISO timestamp when this application expires, or '' when it has no expiry yet. */
export function applicationExpiresAt(app) {
  if (!app) return '';
  const deadline = applicationDeadline(app);
  if (deadline) return deadline.toISOString();
  const closedAt = parseDeadlineDate(app.closedAt);
  if (closedAt) return new Date(closedAt.getTime() + EXPIRED_AFTER_CLOSED_MS).toISOString();
  return '';
}

export function applicationExpiryReason(app) {
  if (!app) return '';
  if (applicationDeadline(app)) return 'deadline';
  if (app.closedAt) return 'closed';
  return '';
}

export function isApplicationExpired(app, now = new Date()) {
  if (!isAppliedApplication(app)) return false;
  const expiry = applicationExpiresAt(app);
  if (!expiry) return false;
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  if (!Number.isFinite(nowMs)) return false;
  return nowMs >= new Date(expiry).getTime();
}

export function tombstoneForApplication(app, { now = new Date(), reason = '' } = {}) {
  const snapshot = app?.jobSnapshot || {};
  return {
    jobId: String(app?.jobId || snapshot.id || '').trim(),
    jobUrl: String(app?.jobUrl || snapshot.applyLink || snapshot.sourceUrl || '').trim(),
    company: String(app?.company || snapshot.company || '').trim(),
    title: String(app?.title || snapshot.title || '').trim(),
    appliedAt: app?.appliedAt || '',
    expiredAt: toIso(now),
    deadlineAt: app?.deadlineAt || snapshot.deadlineAt || '',
    closedAt: app?.closedAt || '',
    reason: reason || applicationExpiryReason(app) || 'expired',
  };
}

export function tombstoneMatches(tombstone, candidate) {
  if (!tombstone || !candidate) return false;
  const tId = String(tombstone.jobId || '').trim();
  const cId = String(candidate.jobId || candidate.jobSnapshot?.id || candidate.job?.id || '').trim();
  if (tId && cId && tId === cId) return true;

  const tUrl = normUrl(tombstone.jobUrl);
  const cUrl = normUrl(candidate.jobUrl || candidate.applyLink || candidate.jobSnapshot?.applyLink || candidate.jobSnapshot?.sourceUrl);
  if (tUrl && cUrl && tUrl === cUrl) return true;

  const tCompany = normText(tombstone.company);
  const tTitle = normText(tombstone.title);
  const cCompany = normText(candidate.company || candidate.jobSnapshot?.company);
  const cTitle = normText(candidate.title || candidate.jobSnapshot?.title);
  return Boolean(tCompany && tTitle && tCompany === cCompany && tTitle === cTitle);
}

function jobIdOf(job) {
  return String(job?.id ?? job?._id ?? '').trim();
}

function buildActiveJobIndex(jobs) {
  const byId = new Map();
  const byUrl = new Map();
  const byRole = new Map();
  for (const job of Array.isArray(jobs) ? jobs : []) {
    if (!job || typeof job !== 'object') continue;
    const id = jobIdOf(job);
    if (id) byId.set(id, job);
    const url = normUrl(job.applyLink || job.sourceUrl || job.url || '');
    if (url) byUrl.set(url, job);
    const role = `${normText(job.company)}::${normText(job.title || job.role)}`;
    if (role !== '::' && !byRole.has(role)) byRole.set(role, job);
  }
  return { byId, byUrl, byRole };
}

function findActiveJobForApplication(app, index) {
  const id = String(app?.jobId || app?.jobSnapshot?.id || '').trim();
  if (id && index.byId.has(id)) return index.byId.get(id);
  for (const rawUrl of [app?.jobUrl, app?.applyLink, app?.jobSnapshot?.applyLink, app?.jobSnapshot?.sourceUrl]) {
    const url = normUrl(rawUrl || '');
    if (url && index.byUrl.has(url)) return index.byUrl.get(url);
  }
  if (!id) {
    const role = `${normText(app?.company || app?.jobSnapshot?.company)}::${normText(app?.title || app?.jobSnapshot?.title)}`;
    if (role !== '::' && index.byRole.has(role)) return index.byRole.get(role);
  }
  return null;
}

/**
 * Pure reconciliation for one user's application list.
 *
 * Returns the surviving records enriched with the latest active posting data,
 * plus tombstones for expired applied jobs. `authoritative` must be true only
 * when `activeJobs` is the complete server list; otherwise missing jobs are
 * not mistaken for closed postings.
 */
export function reconcileApplications(apps, {
  activeJobs = [],
  authoritative = false,
  closedJobIds = [],
  now = new Date(),
} = {}) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowIso = toIso(nowDate) || new Date().toISOString();
  const index = buildActiveJobIndex(activeJobs);
  const explicitlyClosed = new Set((Array.isArray(closedJobIds) ? closedJobIds : []).map((id) => String(id)));

  const kept = [];
  const removed = [];
  const tombstones = [];
  let changed = false;

  for (const original of Array.isArray(apps) ? apps : []) {
    if (!original || typeof original !== 'object') continue;
    let app = { ...original };
    let appChanged = false;

    const activeJob = findActiveJobForApplication(app, index);
    if (activeJob) {
      const activeSnapshot = buildJobSnapshot(activeJob, nowDate);
      if (activeSnapshot) {
        const merged = mergeJobSnapshot(app.jobSnapshot, activeSnapshot);
        if (merged && merged !== app.jobSnapshot) {
          app.jobSnapshot = merged;
          appChanged = true;
        }
      }
      if (!app.jobId && activeSnapshot?.id) {
        app.jobId = activeSnapshot.id;
        appChanged = true;
      }
      if (app.closedAt) {
        delete app.closedAt;
        appChanged = true;
      }
    } else {
      const appJobId = String(app.jobId || app.jobSnapshot?.id || '').trim();
      const hasIdentity = Boolean(appJobId || app.jobUrl || app.jobSnapshot || app.company || app.title);
      const shouldClose = hasIdentity && (
        authoritative || (appJobId && explicitlyClosed.has(appJobId))
      );
      if (shouldClose && !app.closedAt) {
        app.closedAt = nowIso;
        appChanged = true;
      }
    }

    const snapshotDeadline = extractDeadlineAt(app.jobSnapshot);
    const deadline = parseDeadlineDate(snapshotDeadline || app.deadlineAt);
    if (deadline) {
      const iso = deadline.toISOString();
      if (!app.deadlineAt || new Date(app.deadlineAt).getTime() !== deadline.getTime()) {
        app.deadlineAt = iso;
        appChanged = true;
      }
    }

    const expiry = isAppliedApplication(app) ? applicationExpiresAt(app) : '';
    if ((app.expiresAt || '') !== expiry) {
      if (expiry) app.expiresAt = expiry;
      else delete app.expiresAt;
      appChanged = true;
    }

    if (isApplicationExpired(app, nowDate)) {
      const tombstone = tombstoneForApplication(app, { now: nowDate });
      tombstones.push(tombstone);
      removed.push({ app, tombstone });
      changed = true;
      continue;
    }

    if (appChanged) changed = true;
    kept.push(appChanged ? app : original);
  }

  return { apps: kept, removed, tombstones, changed };
}

/** Shape an application record as a frontend job object for cards/detail pages. */
export function applicationToJob(app, now = new Date()) {
  if (!app || typeof app !== 'object') return null;
  const snapshot = app.jobSnapshot && typeof app.jobSnapshot === 'object' ? app.jobSnapshot : {};
  const deadline = applicationDeadline(app);
  const expiry = applicationExpiresAt(app);
  const closed = Boolean(app.closedAt);
  const title = snapshot.title || app.title || 'Role not specified';
  const company = snapshot.company || app.company || '';
  const requiredSkills = Array.isArray(snapshot.requiredSkills)
    ? snapshot.requiredSkills
    : Array.isArray(snapshot.mustHaveSkills) ? snapshot.mustHaveSkills : [];
  const preferredSkills = Array.isArray(snapshot.preferredSkills)
    ? snapshot.preferredSkills
    : Array.isArray(snapshot.goodToHaveSkills) ? snapshot.goodToHaveSkills : [];
  const skills = Array.isArray(snapshot.skills) && snapshot.skills.length
    ? snapshot.skills
    : [...requiredSkills, ...preferredSkills];

  return {
    ...snapshot,
    id: String(app.jobId || snapshot.id || app.id || ''),
    title,
    company,
    companyLogoUrl: snapshot.companyLogoUrl || snapshot.logo || app.companyLogo || app.logo || '',
    location: snapshot.location || app.location || '',
    type: snapshot.type || app.type || 'Full Time',
    category: snapshot.category || app.category || 'Freshers',
    experienceLabel: snapshot.experienceLabel || app.experienceLabel || '',
    applyLink: snapshot.applyLink || app.jobUrl || '',
    sourceUrl: snapshot.sourceUrl || '',
    description: snapshot.description || app.description || '',
    jobDetails: Array.isArray(snapshot.jobDetails) ? snapshot.jobDetails : [],
    skills,
    requiredSkills,
    preferredSkills,
    postedAt: snapshot.postedAt || snapshot.createdAt || app.appliedAt || '',
    createdAt: snapshot.createdAt || snapshot.postedAt || app.appliedAt || '',
    source: snapshot.source || 'admin',
    applied: true,
    appliedAt: app.appliedAt || '',
    applicationId: app.id || '',
    applicationStatus: app.status || 'Applied',
    deadlineAt: deadline ? deadline.toISOString() : (app.deadlineAt || ''),
    expiresAt: expiry || '',
    closedAt: app.closedAt || '',
    closed,
    postingClosed: closed,
    isAppliedSnapshot: true,
    matchScore: typeof app.matchScore === 'number' ? app.matchScore : snapshot.matchScore,
  };
}

export function findAppliedApplicationForJob(job, apps) {
  if (!job || typeof job !== 'object') return null;
  const list = Array.isArray(apps) ? apps.filter(isAppliedApplication) : [];
  const jobId = jobIdOf(job) || String(job.jobId || '');
  if (jobId) {
    const byId = list.find((app) => String(app.jobId || app.jobSnapshot?.id || '') === jobId);
    if (byId) return byId;
  }
  const url = normUrl(job.applyLink || job.sourceUrl || '');
  if (url) {
    const byUrl = list.find((app) => normUrl(app.jobUrl || app.jobSnapshot?.applyLink || app.jobSnapshot?.sourceUrl) === url);
    if (byUrl) return byUrl;
  }
  const company = normText(job.company);
  const title = normText(job.title);
  if (company && title) {
    return list.find((app) => normText(app.company || app.jobSnapshot?.company) === company && normText(app.title || app.jobSnapshot?.title) === title) || null;
  }
  return null;
}

/** Add Applied/closed metadata onto a live job object for card display. */
export function decorateJobWithApplication(job, apps, now = new Date()) {
  if (!job || typeof job !== 'object') return job;
  const app = findAppliedApplicationForJob(job, apps);
  if (!app) return job;
  const deadline = applicationDeadline(app);
  const expiry = applicationExpiresAt(app);
  return {
    ...job,
    applied: true,
    applicationId: app.id || '',
    applicationStatus: app.status || 'Applied',
    appliedAt: app.appliedAt || '',
    deadlineAt: deadline ? deadline.toISOString() : (app.deadlineAt || ''),
    expiresAt: expiry || '',
    closed: Boolean(app.closedAt),
    closedAt: app.closedAt || '',
    postingClosed: Boolean(app.closedAt),
  };
}
