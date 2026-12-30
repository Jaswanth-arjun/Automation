import {
  scoreJobMatch,
  getProfileReadiness,
} from '../../../../../landing-page/src/lib/jobMatch.js';
import {
  rankMatchedJobs,
  extractProfileGraduationYears,
} from '../../../../../landing-page/src/lib/jobRanking.js';
import { classifyFresher } from '../../jobs/services/feed/normalize.js';
import { resolveDigestTimezone, dayKeyFor } from './time.js';

/**
 * Server-side digest matcher. Reuses the exact same deterministic scoring
 * engine and score-descending ranking as the dashboard, passing the user's
 * synced profile and active resume text explicitly so no browser
 * localStorage is touched.
 */

export const STRONG_MATCH_THRESHOLD_DEFAULT = 70;

export function strongMatchThreshold(value) {
  const raw = value !== undefined && value !== null && value !== '' ? value : process.env.JOB_DIGEST_STRONG_MATCH_SCORE;
  const num = Number(raw);
  if (!Number.isFinite(num)) return STRONG_MATCH_THRESHOLD_DEFAULT;
  return Math.max(1, Math.min(100, Math.round(num)));
}

export function scoreDigestJob(profile, resume, job, { threshold = STRONG_MATCH_THRESHOLD_DEFAULT } = {}) {
  const safeProfile = profile && typeof profile === 'object' ? profile : null;
  const safeResume = resume && typeof resume === 'object' ? resume : null;
  let result;
  try {
    result = scoreJobMatch(safeProfile, job || {}, { resume: safeResume });
  } catch (error) {
    return {
      jobId: String(job?.id || ''),
      role: String(job?.role || job?.title || '').slice(0, 180),
      company: String(job?.company || '').slice(0, 120),
      location: String(job?.filters?.location || job?.location || '').slice(0, 120),
      applyLink: String(job?.applyLink || '').slice(0, 1000),
      postedAt: job?.postedAt || '',
      score: null,
      status: 'error',
      strong: false,
      explanation: '',
      matchedSkills: [],
      missingSkills: [],
      error: String(error?.message || 'score failed').slice(0, 200),
    };
  }
  const score = Number.isFinite(result.score) ? result.score : null;
  const status = String(result.status || 'incomplete');
  const strong = status === 'scored' && score !== null && score >= threshold;
  return {
    jobId: String(job?.id || ''),
    role: String(job?.role || job?.title || '').slice(0, 180),
    company: String(job?.company || '').slice(0, 120),
    location: String(job?.filters?.location || job?.location || '').slice(0, 120),
    applyLink: String(job?.applyLink || '').slice(0, 1000),
    postedAt: job?.postedAt || '',
    score,
    status,
    strong,
    explanation: String(result.explanation || '').slice(0, 500),
    matchedSkills: (result.matchedSkills || []).slice(0, 8).map((item) => item?.skill || item).filter(Boolean),
    missingSkills: (result.missingSkills || []).slice(0, 8).map((item) => item?.skill || item).filter(Boolean),
  };
}

/**
 * Score all supplied jobs and rank eligible profile matches strictly by
 * job match score descending; newer jobs break exact score ties.
 */
export function scoreJobsForDigest(profile, resume, jobs, { threshold, topN = 5, maxMatches = 25 } = {}) {
  const activeThreshold = strongMatchThreshold(threshold);
  const scored = [];
  const rankable = [];
  for (const job of (Array.isArray(jobs) ? jobs : []).filter((item) => item && item.id)) {
    const result = scoreDigestJob(profile, resume, job, { threshold: activeThreshold });
    scored.push(result);
    if (result.status === 'scored') {
      rankable.push({
        ...job,
        id: String(job.id || result.jobId),
        role: job.role || job.title || result.role,
        title: job.title || job.role || result.role,
        matchResult: result,
      });
    }
  }

  const rankedJobs = rankMatchedJobs(rankable, profile || {}, {});
  const rankedMatches = rankedJobs.map((job) => {
    const result = job.matchResult || {};
    return {
      jobId: String(job.id || result.jobId || ''),
      role: result.role || job.role || job.title || 'Fresher role',
      company: result.company || job.company || '',
      location: result.location || job.filters?.location || job.location || '',
      applyLink: result.applyLink || job.applyLink || '',
      postedAt: result.postedAt || job.postedAt || '',
      score: result.score,
      status: result.status,
      strong: Boolean(result.strong),
      explanation: result.explanation || '',
      matchedSkills: Array.isArray(result.matchedSkills) ? result.matchedSkills : [],
      missingSkills: Array.isArray(result.missingSkills) ? result.missingSkills : [],
      batchMatch: Boolean(job.batchMatch),
      matchedBatchYears: Array.isArray(job.matchedBatchYears) ? job.matchedBatchYears : [],
      jobBatchYears: Array.isArray(job.jobBatchYears) ? job.jobBatchYears : [],
      rank: job.matchRank,
    };
  });

  const topLimit = Math.max(1, Math.min(10, Number(topN) || 5));
  const totalLimit = Math.max(topLimit, Math.min(100, Number(maxMatches) || 25));
  const strongMatches = rankedMatches.filter((match) => match.strong);
  return {
    scored,
    strongMatches,
    rankedMatches,
    topMatches: rankedMatches.slice(0, topLimit),
    remainingMatches: rankedMatches.slice(topLimit, totalLimit),
    matchedJobIds: rankedMatches.map((match) => match.jobId),
    batchMatchCount: rankedMatches.filter((match) => match.batchMatch).length,
    threshold: activeThreshold,
  };
}

function jobAvailabilityTimestamps(job) {
  const ingestion = job?.ingestion || {};
  return [
    job?.postedAt,
    ingestion.firstSeenAt,
    ingestion.reviewedAt,
    ingestion.publishedAt,
    job?.createdAt,
  ].map((value) => (value ? new Date(value) : null)).filter((date) => date && !Number.isNaN(date.getTime()));
}

/**
 * The digest is for fresher openings only. A job whose title or description
 * asks for 2+ years or senior/mid-level experience never enters a digest, even
 * if it was posted by hand with a fresher label.
 */
export function isFresherJob(job) {
  if (!job || typeof job !== 'object') return false;
  const filters = job.filters || {};
  const title = job.role || job.title || '';
  const description = job.description || '';
  if (Number(filters.experienceMin) >= 2) return false;
  // Nothing to judge (minimal fixtures): let the caller's own filters decide.
  if (!title && !description) return job.source !== 'auto';
  const cls = classifyFresher({
    title,
    description,
    employmentType: filters.type || job.employmentType || '',
    workplaceType: filters.workMode || job.workplaceType || '',
  });
  if (cls.fresher) return true;
  if (job.source === 'auto' || !['description-too-short', 'not-fresher-signal'].includes(cls.reason)) return false;
  // Manual postings can have a separately supplied experience label.
  const hint = `${filters.experience || ''} ${filters.category || ''} ${filters.experienceLabel || ''}`.toLowerCase();
  return /\b(fresher|freshers|internship|0\s*[-–]\s*[12]\s*year)/.test(hint);
}

export function latestAvailabilityMs(job) {
  const times = jobAvailabilityTimestamps(job).map((date) => date.getTime());
  return times.length ? Math.max(...times) : 0;
}

/**
 * A job is part of a day's digest if it was originally posted that day, was
 * first collected that day, or was approved/published that day. The last two
 * cases are what make late-approved review items show up automatically.
 */
export function isJobAvailableOnDay(job, dayKey, timeZone) {
  if (!job || !dayKey) return false;
  return jobAvailabilityTimestamps(job).some((date) => dayKeyFor(date, timeZone) === dayKey);
}

// Kept for backwards compatibility with older callers/tests.
export function isPostedOnDay(job, dayKey, timeZone) {
  return isJobAvailableOnDay(job, dayKey, timeZone);
}

/** Jobs added manually through the user-facing job link flow (not the ATS feed). */
export function isUserPostedJob(job) {
  if (!job || typeof job !== 'object') return false;
  return job.source !== 'auto';
}

export function postedJobTimestampMs(job) {
  const times = [job?.postedAt, job?.createdAt]
    .map((value) => (value ? new Date(value).getTime() : NaN))
    .filter((value) => Number.isFinite(value));
  return times.length ? Math.max(...times) : 0;
}

/**
 * Build the three-hourly newly-posted-jobs digest from user-added job links.
 * It reuses the exact same profile/batch scoring and ranking as the daily one.
 */
export function buildPostedJobsDigest({
  profile = null,
  resume = null,
  jobs = [],
  threshold,
  topN = 5,
  maxMatches = 25,
} = {}) {
  const activeThreshold = strongMatchThreshold(threshold);
  const postedJobs = (Array.isArray(jobs) ? jobs : [])
    .filter((job) => job && job.id && isUserPostedJob(job) && isFresherJob(job));
  const matching = scoreJobsForDigest(profile, resume, postedJobs, {
    threshold: activeThreshold,
    topN,
    maxMatches,
  });
  let profileReady = false;
  let missingProfileLabels = [];
  try {
    const readiness = getProfileReadiness(profile, resume);
    profileReady = Boolean(readiness.ready);
    missingProfileLabels = readiness.missingLabels || [];
  } catch {
    profileReady = false;
  }
  return {
    threshold: activeThreshold,
    postedCount: postedJobs.length,
    newJobs: postedJobs.map((job) => ({
      jobId: String(job.id || ''),
      role: job.role || job.title || 'Fresher role',
      company: job.company || '',
      location: job.filters?.location || job.location || '',
      applyLink: job.applyLink || '',
      postedAt: job.postedAt || job.createdAt || '',
    })),
    matchedCount: matching.rankedMatches.length,
    batchMatchCount: matching.batchMatchCount,
    strongMatchCount: matching.strongMatches.length,
    topMatches: matching.topMatches,
    remainingMatches: matching.remainingMatches,
    matchedJobIds: matching.matchedJobIds,
    graduationYears: extractProfileGraduationYears(profile || {}),
    profileReady,
    missingProfileLabels,
    scoredCount: matching.scored.length,
  };
}

/**
 * Build one user's daily digest numbers from all jobs in the store. Only jobs
 * that are eligible for the user's profile + passed-out/upcoming batch are
 * included, with batch-matching jobs ranked first.
 */
export function buildDailyDigest({
  profile = null,
  resume = null,
  jobs = [],
  now = new Date(),
  timezone = '',
  threshold,
  topN = 5,
  maxMatches = 25,
  dayKey = '',
} = {}) {
  const tz = resolveDigestTimezone(timezone);
  const todayKey = dayKey || dayKeyFor(now, tz);
  const activeThreshold = strongMatchThreshold(threshold);
  const todayJobs = (Array.isArray(jobs) ? jobs : [])
    .filter((job) => isFresherJob(job))
    .filter((job) => isJobAvailableOnDay(job, todayKey, tz));
  const matching = scoreJobsForDigest(profile, resume, todayJobs, {
    threshold: activeThreshold,
    topN,
    maxMatches,
  });
  let profileReady = false;
  let missingProfileLabels = [];
  try {
    const readiness = getProfileReadiness(profile, resume);
    profileReady = Boolean(readiness.ready);
    missingProfileLabels = readiness.missingLabels || [];
  } catch {
    profileReady = false;
  }
  return {
    timezone: tz,
    dayKey: todayKey,
    threshold: activeThreshold,
    postedTodayCount: todayJobs.length,
    matchedCount: matching.rankedMatches.length,
    batchMatchCount: matching.batchMatchCount,
    strongMatchCount: matching.strongMatches.length,
    topMatches: matching.topMatches,
    remainingMatches: matching.remainingMatches,
    matchedJobIds: matching.matchedJobIds,
    graduationYears: extractProfileGraduationYears(profile || {}),
    profileReady,
    missingProfileLabels,
    scoredCount: matching.scored.length,
  };
}
