import {
  scoreJobMatch,
  getProfileReadiness,
} from '../../landing-page/src/lib/jobMatch.js';
import { resolveDigestTimezone, dayKeyFor } from './time.js';

/**
 * Server-side digest matcher. Reuses the exact same deterministic scoring
 * engine as the dashboard, passing the user's synced profile and active
 * resume text explicitly so no browser localStorage is touched.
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

function byScoreThenDate(a, b) {
  const scoreDiff = (b.score ?? -1) - (a.score ?? -1);
  if (scoreDiff !== 0) return scoreDiff;
  const aTime = new Date(a.postedAt || 0).getTime() || 0;
  const bTime = new Date(b.postedAt || 0).getTime() || 0;
  return bTime - aTime;
}

export function scoreJobsForDigest(profile, resume, jobs, { threshold = STRONG_MATCH_THRESHOLD_DEFAULT, topN = 5 } = {}) {
  const scored = (Array.isArray(jobs) ? jobs : [])
    .filter((job) => job && job.id)
    .map((job) => scoreDigestJob(profile, resume, job, { threshold }));
  const strongMatches = scored.filter((item) => item.strong).sort(byScoreThenDate);
  const topMatches = strongMatches.slice(0, Math.max(1, Math.min(10, Number(topN) || 5)));
  return { scored, strongMatches, topMatches, threshold };
}

export function isPostedOnDay(job, dayKey, timeZone) {
  if (!job?.postedAt || !dayKey) return false;
  const posted = new Date(job.postedAt);
  if (Number.isNaN(posted.getTime())) return false;
  return dayKeyFor(posted, timeZone) === dayKey;
}

/**
 * Build one user's daily digest numbers from all jobs in the store. "Posted
 * today" and strong matches are both evaluated against the user's local day.
 */
export function buildDailyDigest({
  profile = null,
  resume = null,
  jobs = [],
  now = new Date(),
  timezone = '',
  threshold,
  topN = 5,
  dayKey = '',
} = {}) {
  const tz = resolveDigestTimezone(timezone);
  const todayKey = dayKey || dayKeyFor(now, tz);
  const activeThreshold = strongMatchThreshold(threshold);
  const todayJobs = (Array.isArray(jobs) ? jobs : []).filter((job) => isPostedOnDay(job, todayKey, tz));
  const matching = scoreJobsForDigest(profile, resume, todayJobs, { threshold: activeThreshold, topN });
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
    strongMatchCount: matching.strongMatches.length,
    topMatches: matching.topMatches,
    profileReady,
    missingProfileLabels,
    scoredCount: matching.scored.length,
  };
}
