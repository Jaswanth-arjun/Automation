/**
 * Shared ordering for every user-facing job list (dashboard, jobs page and
 * daily email digest).
 *
 * Rules:
 *   1. Only jobs the user is eligible for are included (`matchResult.status ===
 *      'scored'`). Jobs that fail graduation-year/experience eligibility or
 *      cannot be scored are not shown as matches.
 *   2. Mismatched graduation batches are excluded, including on the digest.
 *   3. Every remaining eligible job is ordered strictly by job match score
 *      descending — newly posted jobs never jump ahead of a higher match.
 *   4. Newer jobs break exact score ties.
 */
import { parseGraduationYears } from './jobMatch.js';
import { graduationYearFrom } from './educationYears.js';

export function extractProfileGraduationYears(profile) {
  const source = profile && typeof profile === 'object' ? profile : {};
  const years = new Set();
  const addYears = (value) => {
    const matches = String(value || '').match(/\b20\d{2}\b/g) || [];
    matches.forEach((year) => {
      const num = Number(year);
      if (Number.isFinite(num) && num >= 2015 && num <= 2035) years.add(num);
    });
  };
  // Graduation year is the end of a range ("2023 – 2027" → 2027).
  addYears(graduationYearFrom(source.batch));
  (Array.isArray(source.education) ? source.education : []).forEach((item) => {
    addYears(graduationYearFrom(item?.graduationYear || item?.endYear || item?.year || item?.dates));
  });
  return [...years].sort((a, b) => a - b);
}

export function jobGraduationYears(job) {
  if (!job || typeof job !== 'object') return [];
  if (Array.isArray(job.gradYears) && job.gradYears.length) {
    return [...new Set(job.gradYears.map(Number).filter((year) => year >= 2015 && year <= 2035))].sort((a, b) => a - b);
  }
  const filters = job.filters || {};
  const text = [
    job.role,
    job.title,
    job.description,
    job.location,
    job.experienceLabel,
    filters.experience,
    ...(Array.isArray(job.qualifications) ? job.qualifications : []),
  ]
    .filter(Boolean)
    .join('\n');
  return parseGraduationYears(text);
}

export function batchFitForJob(job, profileOrYears) {
  const userYears = Array.isArray(profileOrYears)
    ? profileOrYears
    : extractProfileGraduationYears(profileOrYears || {});
  const jobYears = jobGraduationYears(job);
  if (!jobYears.length) {
    return { fit: 'open', matchedYears: [], jobYears: [] };
  }
  if (!userYears.length) {
    return { fit: 'open', matchedYears: [], jobYears };
  }
  const matchedYears = jobYears.filter((year) => userYears.includes(year));
  return {
    fit: matchedYears.length ? 'match' : 'mismatch',
    matchedYears,
    jobYears,
  };
}

/** Numeric job match score for a job card, tracker entry or activity row. */
export function matchScoreOf(job) {
  const raw = job?.matchResult?.score ?? job?.matchScore;
  if (raw === null || raw === undefined || raw === '') return null;
  const score = Number(raw);
  return Number.isFinite(score) ? score : null;
}

export function matchTimestampOf(job) {
  const raw = job?.postedAt
    || job?.createdAt
    || job?.ingestion?.firstSeenAt
    || job?.appliedAt
    || job?.lastActivityAt
    || 0;
  const time = new Date(raw).getTime();
  return Number.isFinite(time) ? time : 0;
}

/**
 * Shared user-facing ordering: job match score descending, then newer first.
 * Items without a numeric score stay below scored items. Works on job cards
 * (`matchResult.score`), tracker entries and activity rows (`matchScore`).
 */
export function compareByMatchScore(a, b) {
  const aScore = matchScoreOf(a);
  const bScore = matchScoreOf(b);
  if (aScore === null && bScore !== null) return 1;
  if (aScore !== null && bScore === null) return -1;
  if (aScore !== null && bScore !== null && bScore !== aScore) return bScore - aScore;
  return matchTimestampOf(b) - matchTimestampOf(a);
}

/**
 * Filter and rank scored jobs. Works on items shaped like the frontend job
 * objects (`matchResult` attached) and returns copies annotated with
 * `matchRank`, `batchMatch` and `matchedBatchYears`.
 */
export function rankMatchedJobs(scoredJobs, profileOrYears, { limit = 0 } = {}) {
  const userYears = Array.isArray(profileOrYears)
    ? profileOrYears
    : extractProfileGraduationYears(profileOrYears || {});
  const ranked = (Array.isArray(scoredJobs) ? scoredJobs : [])
    .filter((job) => job && job.matchResult?.status === 'scored')
    .map((job) => ({ job, batch: batchFitForJob(job, userYears) }))
    .filter(({ batch }) => batch.fit !== 'mismatch')
    .sort((a, b) => compareByMatchScore(a.job, b.job))
    .map(({ job, batch }, index) => ({
      ...job,
      matchResult: {
        ...(job.matchResult || {}),
        rank: index + 1,
        batchMatch: batch.fit === 'match',
        matchedBatchYears: batch.matchedYears,
        jobBatchYears: batch.jobYears,
      },
      matchRank: index + 1,
      batchMatch: batch.fit === 'match',
      matchedBatchYears: batch.matchedYears,
      jobBatchYears: batch.jobYears,
    }));

  const max = Number(limit) || 0;
  return max > 0 ? ranked.slice(0, max) : ranked;
}
