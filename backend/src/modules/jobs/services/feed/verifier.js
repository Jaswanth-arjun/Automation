/**
 * Centralised job verification gate.
 *
 * A live URL that returns HTTP 200 is not proof that a job is open. Career
 * sites answer 200 with a "this posting is closed" page, an SPA shell, a login
 * wall, or an unrelated homepage. So every signal here is read from the page
 * itself, and a posting only becomes VERIFIED when the evidence is positive.
 *
 * Pure analysis lives in `analyzeJobPage`, so the whole decision table can be
 * tested against fixtures. `verifyJobLinks` is the only part that touches the
 * network.
 */

import { fetchText } from './http.js';
import { cleanOneLine, htmlToText, classifyFresher } from './normalize.js';
import { classifyItRole } from './it-roles.js';

export const VERIFICATION_STATUSES = Object.freeze([
  'VERIFIED',
  'REVIEW_REQUIRED',
  'REJECTED',
  'EXPIRED',
]);

/* ------------------------------------------------------------------ */
/* Scam signals                                                        */
/* ------------------------------------------------------------------ */

// Payment requests are the single clearest scam marker in a job ad.
const FEE_BEFORE_LINK = /\b(?:security deposit|refundable deposit|registration fee|joining fee|training fee|placement fee|processing fee|onboarding fee|verification fee|pay(?:ment)? (?:a|the) (?:fee|deposit|amount)|pay (?:us|now|directly)|transfer (?:the )?(?:amount|money)|send (?:money|payment))\b/i;
const FEE_AFTER_PAY = /\b(?:pay|deposit|transfer|send)\b[^.\n]{0,40}\b(?:rs\.?|inr|₹|\$|usd)\b[^.\n]{0,40}\b(?:registration|training|security|joining|processing|onboarding|placement|deposit)\b/i;
const FEE_AFTER_AMOUNT = /\b(?:rs\.?|inr|₹|\$|usd)\s?[\d,]+[^.\n]{0,30}\b(?:registration|training|security|joining|processing|onboarding|placement|deposit)\b/i;
const FEE_SHORT = /\b(?:pay|deposit|fee)\b[^.\n]{0,25}(?:₹|inr|rs\.?)\s?[\d,]{3,}/i;

export const SCAM_PATTERNS = [
  { key: 'deposit-or-fee', pattern: FEE_BEFORE_LINK },
  { key: 'pay-for-fee', pattern: FEE_AFTER_PAY },
  { key: 'amount-for-fee', pattern: FEE_AFTER_AMOUNT },
  { key: 'short-fee-amount', pattern: FEE_SHORT },
  // "No fee will ever be charged" is the legitimate disclaimer, so a plain
  // "fee" mention is never enough — only a request to pay.
];

/**
 * Returns the scam reason found in the posting text, or ''. Legitimate
 * disclaimers ("we never charge candidates") must pass, so the pattern needs
 * an actual payment instruction, not the word "fee" on its own.
 */
export function detectScamSignals(text) {
  const body = String(text || '');
  if (!body) return '';
  // A clear disclaimer anywhere in the ad cancels the softer patterns.
  const disclaimer = /\b(?:never|do not|don't|no)\s+(?:charge|ask|request|require)[^.\n]{0,60}\b(?:fee|fees|payment|money)\b|\b(?:free )?no (?:registration|training|placement) fee\b/i.test(body);
  for (const { key, pattern } of SCAM_PATTERNS) {
    const match = pattern.exec(body);
    if (!match) continue;
    if (disclaimer && key !== 'short-fee-amount') continue;
    return key;
  }
  return '';
}

/* ------------------------------------------------------------------ */
/* Page signals                                                        */
/* ------------------------------------------------------------------ */

const CLOSED_TEXT = /\b(?:no longer accepting applications?|applications? (?:are |is )?closed|this (?:job|position|posting|opening|role) (?:has been|is now|was) (?:filled|closed|removed|archived|expired)|position (?:has been|was) filled|job (?:has )?expired|posting (?:is )?closed|role (?:has been|is) (?:filled|closed)|we are no longer hiring|this job posting is no longer active|page you(?:'re| are) looking for (?:isn't|is not) available|job you are looking for (?:is|was) (?:not found|removed|closed))\b/i;

const NOT_FOUND_TEXT = /\b(?:(?:404|410) (?:error|not found)|page not found|this page (?:does not|doesn't) exist|the page you requested (?:could not|cannot|can't) be found)\b/i;

const AUTH_WALL_URL = /\/(?:login|signin|sign-in|auth|logout|register)/i;
const AUTH_WALL_TEXT = /\b(?:sign in|log in|create an account|join now|sign in to continue|session expired)\b/i;

const CHALLENGE_URL = /\/(?:checkpoint|challenge|captcha|uas\/login)/i;
const CHALLENGE_TEXT = /\b(?:captcha|are you a robot|verify you are human|complete the security check|unusual activity|access denied)\b/i;

const JOB_MARKERS = /\b(?:job description|responsibilities|requirements|qualifications|about the role|who you are|what you(?:'ll| will) do|apply now|apply for this job|job details|employment type|years? of experience)\b/i;

/**
 * Analyse a fetched page against the job it is supposed to be.
 *
 * Returns a list of flags and a verdict on whether the page is a live job
 * posting. `expectedCompany` is used for the identity match.
 */
export function analyzeJobPage({
  status = 0,
  finalUrl = '',
  body = '',
  contentType = '',
  expectedTitle = '',
  expectedCompany = '',
  jobId = '',
} = {}) {
  const html = String(body || '');
  const text = htmlToText(html);
  const isJson = /application\/json/i.test(String(contentType || ''));
  const url = String(finalUrl || '');
  const title = cleanOneLine(expectedTitle, 180);
  const company = cleanOneLine(expectedCompany, 120);

  const result = {
    httpOk: status >= 200 && status < 300,
    isJobPage: false,
    isClosed: false,
    notFound: false,
    authWall: false,
    challenge: false,
    companyMatch: false,
    titleMatch: false,
    jobIdMatch: false,
    contentType: String(contentType || '').split(';')[0],
    evidence: [],
  };

  if (status === 404 || status === 410) {
    result.notFound = true;
    result.evidence.push(`http-${status}`);
    return result;
  }
  if (!result.httpOk) {
    result.evidence.push(status ? `http-${status}` : 'no-response');
    return result;
  }
  if (CHALLENGE_URL.test(url) || CHALLENGE_TEXT.test(text.slice(0, 4000))) {
    result.challenge = true;
    result.evidence.push('challenge-page');
    return result;
  }
  if (AUTH_WALL_URL.test(url) && !isJson) {
    // A login URL is only a wall when the job isn't in the payload.
    if (!JOB_MARKERS.test(text.slice(0, 8000))) {
      result.authWall = true;
      result.evidence.push('auth-wall');

      return result;
    }
  }
  if (NOT_FOUND_TEXT.test(text.slice(0, 2000)) && text.length < 4000) {
    result.notFound = true;
    result.evidence.push('not-found-text');
    return result;
  }

  // A closed notice wins over everything else: the page loaded fine and says
  // applications are shut. Check JSON payloads as well.
  if (CLOSED_TEXT.test(text.slice(0, 6000)) || CLOSED_TEXT.test(html.slice(0, 20000))) {
    result.isClosed = true;
    result.evidence.push('closed-notice');
  }

  // Structured data (JSON-LD JobPosting) is the strongest positive signal.
  const jsonLd = extractJobPostingMarker(html);
  if (jsonLd) {
    result.isJobPage = true;
    result.evidence.push('jsonld-jobposting');
    if (jsonLd.validThrough) {
      const until = new Date(jsonLd.validThrough).getTime();
      if (Number.isFinite(until) && until < Date.now()) {
        result.isClosed = true;
        result.evidence.push('validThrough-past');
      }
    }
    if (jsonLd.title && title) result.titleMatch = similarity(jsonLd.title, title) >= 0.55;
    if (jsonLd.company && company) result.companyMatch = companyMatches(jsonLd.company, company);
    if (jobId && jsonLd.identifier) result.jobIdMatch = String(jsonLd.identifier).includes(String(jobId));
  }

  // A plain HTML job page: title + description markers.
  if (!result.isJobPage) {
    const hasMarkers = JOB_MARKERS.test(text.slice(0, 12000));
    const titleOnPage = title && normalizeForCompare(text).includes(normalizeForCompare(title));
    if (hasMarkers && (titleOnPage || text.length > 600 || isJson)) {
      result.isJobPage = true;
      result.evidence.push('job-markers');
      if (titleOnPage) result.titleMatch = true;
    }
  }

  // Search-page or listing-page guard: a board homepage is not a posting.
  if (result.isJobPage && !result.titleMatch && !jsonLd) {
    const titleOnPage = title && normalizeForCompare(text).includes(normalizeForCompare(title));
    if (!titleOnPage) result.evidence.push('title-not-on-page');
  }

  if (!result.companyMatch && company) {
    // Company identity: the page must name the employer somewhere, unless it
    // is a first-party ATS board that only carries the job (then the host
    // token is the identity and that was already checked at the provider).
    const cmp = normalizeForCompare(company);
    if (cmp && cmp.length >= 3 && normalizeForCompare(text.slice(0, 20000)).includes(cmp)) {
      result.companyMatch = true;
      result.evidence.push('company-on-page');
    }
  }

  return result;
}

function extractJobPostingMarker(html) {
  for (const match of String(html || '').matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const parsed = JSON.parse(match[1]);
      const found = findJobPosting(parsed);
      if (found) {
        return {
          title: String(found.title || found.name || ''),
          company: typeof found.hiringOrganization === 'string'
            ? found.hiringOrganization
            : String(found.hiringOrganization?.name || ''),
          validThrough: found.validThrough || '',
          identifier: found.identifier?.value || found.identifier || '',
        };
      }
    } catch { /* malformed JSON-LD is not evidence */ }
  }
  return null;
}

function findJobPosting(value) {
  if (!value || typeof value !== 'object') return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findJobPosting(item);
      if (found) return found;
    }
    return null;
  }
  const type = String(value['@type'] || '').toLowerCase().split(/\s+/);
  if (type.includes('jobposting')) return value;
  if (Array.isArray(value['@graph'])) return findJobPosting(value['@graph']);
  return null;
}

function normalizeForCompare(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function similarity(a, b) {
  const left = normalizeForCompare(a);
  const right = normalizeForCompare(b);
  if (!left || !right) return 0;
  if (left === right) return 1;
  if (left.includes(right) || right.includes(left)) return 0.85;
  const leftWords = new Set(left.split(' ').filter((w) => w.length > 2));
  const rightWords = new Set(right.split(' ').filter((w) => w.length > 2));
  if (!leftWords.size || !rightWords.size) return 0;
  let shared = 0;
  for (const word of leftWords) if (rightWords.has(word)) shared += 1;
  return shared / Math.max(leftWords.size, rightWords.size);
}

export function companyMatches(a, b) {
  const left = normalizeForCompare(a);
  const right = normalizeForCompare(b);
  if (!left || !right) return false;
  if (left === right) return true;
  if (left.includes(right) || right.includes(left)) return true;
  // "Bank of America" vs "Bank of America Corporation"
  const shortLeft = left.split(' ').filter((w) => !['inc', 'ltd', 'llc', 'pvt', 'private', 'limited', 'corp', 'corporation', 'technologies', 'technology', 'solutions', 'services', 'labs'].includes(w)).join(' ');
  const shortRight = right.split(' ').filter((w) => !['inc', 'ltd', 'llc', 'pvt', 'private', 'limited', 'corp', 'corporation', 'technologies', 'technology', 'solutions', 'services', 'labs'].includes(w)).join(' ');
  return Boolean(shortLeft && shortRight && (shortLeft === shortRight || shortLeft.includes(shortRight) || shortRight.includes(shortLeft)));
}

/* ------------------------------------------------------------------ */
/* Verification gate                                                    */
/* ------------------------------------------------------------------ */

/**
 * Decide the verification status from the page analysis plus the job's own
 * classification. This is pure so the policy is readable in one place.
 *
 * Rules:
 *   - 404/410, closed notice, or scam  -> EXPIRED (closed) / REJECTED (scam)
 *   - auth wall, challenge, not a job page -> REVIEW_REQUIRED
 *   - missing fresher / IT evidence     -> REJECTED
 *   - location ineligible               -> REJECTED
 *   - everything positive               -> VERIFIED
 */
export function classifyVerification({
  analysis,
  fresher,
  itRole,
  locationEligible,
  scamReason = '',
  isActiveClosed = false,
} = {}) {
  const evidence = Array.isArray(analysis?.evidence) ? [...analysis.evidence] : [];
  const reason = {
    status: 'REVIEW_REQUIRED',
    reason: '',
    evidence,
  };

  if (scamReason) {
    return { status: 'REJECTED', reason: `scam-signal:${scamReason}`, evidence: [...evidence, `scam:${scamReason}`] };
  }
  if (analysis?.notFound) {
    return { status: 'EXPIRED', reason: 'posting-page-not-found', evidence: [...evidence, 'not-found'] };
  }
  if (analysis?.isClosed || isActiveClosed) {
    return { status: 'EXPIRED', reason: 'posting-closed', evidence: [...evidence, 'closed'] };
  }
  if (analysis?.challenge) {
    return { status: 'REVIEW_REQUIRED', reason: 'challenge-page-needs-manual-check', evidence };
  }
  if (analysis?.authWall) {
    return { status: 'REVIEW_REQUIRED', reason: 'login-wall-needs-manual-check', evidence };
  }
  if (!analysis?.httpOk) {
    return { status: 'REVIEW_REQUIRED', reason: 'posting-url-unreachable', evidence };
  }
  if (!analysis?.isJobPage) {
    return { status: 'REVIEW_REQUIRED', reason: 'page-is-not-a-job-posting', evidence };
  }
  if (!fresher?.fresher) {
    return { status: 'REJECTED', reason: `not-fresher:${fresher?.reason || 'unknown'}`, evidence };
  }
  if (!itRole?.isIt) {
    return { status: 'REJECTED', reason: `not-it-role:${itRole?.reason || 'unknown'}`, evidence };
  }
  if (!locationEligible) {
    return { status: 'REJECTED', reason: 'location-not-eligible', evidence };
  }
  if (analysis?.titleMatch === false && !analysis?.jobIdMatch) {
    // The page exists but does not show this role. Could be a reused URL or a
    // board redirect; a human should look before it goes out.
    return { status: 'REVIEW_REQUIRED', reason: 'title-not-confirmed-on-page', evidence };
  }
  return { status: 'VERIFIED', reason: 'all-checks-passed', evidence: [...evidence, 'verified'] };
}

/**
 * Verify a job record end to end: fetch its application page, analyse it, and
 * classify. Returns the full verification evidence object that gets stored.
 */
export async function verifyJob(job, {
  fetchImpl = fetch,
  now = new Date(),
  timeoutMs,
} = {}) {
  const url = String(job?.applyLink || '').trim();
  const checkedAt = new Date(now).toISOString();

  const fresher = job?.classification?.fresher !== undefined
    ? job.classification
    : classifyFresher({
        title: job?.role || job?.title || '',
        description: job?.description || '',
        employmentType: job?.filters?.type || job?.employmentType || '',
        workplaceType: job?.filters?.workMode || job?.workplaceType || '',
      });
  const itRole = job?.itRole || classifyItRole({ title: job?.role, description: job?.description });
  const locationEligible = job?.locationEligible ?? true;

  const base = {
    verificationStatus: 'REVIEW_REQUIRED',
    verifiedAt: checkedAt,
    verificationMethod: 'http-page-check',
    officialSourceUrl: String(job?.sourceUrl || url),
    finalApplyUrl: url,
    httpStatus: 0,
    companyMatch: false,
    activeStatus: 'unknown',
    freshnessStatus: 'unknown',
    fresherEligibility: Boolean(fresher?.fresher),
    itRoleFamily: itRole?.family || '',
    itRoleEligible: Boolean(itRole?.isIt),
    locationEligibility: locationEligible,
    verificationReason: '',
    evidence: [],
  };

  if (!url) {
    return { ...base, verificationReason: 'missing-apply-url', evidence: ['no-apply-url'] };
  }
  const scam = detectScamSignals(job?.description || '');
  if (scam) {
    return {
      ...base,
      verificationStatus: 'REJECTED',
      activeStatus: 'rejected',
      verificationReason: `scam-signal:${scam}`,
      evidence: ['scam-signal', scam],
    };
  }

  const response = await fetchText(url, {
    fetchImpl,
    timeoutMs: timeoutMs || 12000,
    retries: 0,
    accept: 'text/html,application/json;q=0.9,*/*;q=0.8',
  });
  const analysis = analyzeJobPage({
    status: response.status,
    finalUrl: response.finalUrl,
    body: response.body,
    contentType: response.contentType,
    expectedTitle: job?.role,
    expectedCompany: job?.company,
    jobId: job?.ingestion?.feedJobId || '',
  });
  const verdict = classifyVerification({
    analysis,
    fresher,
    itRole,
    locationEligible,
    scamReason: '',
  });

  return {
    ...base,
    verificationStatus: verdict.status,
    finalApplyUrl: response.finalUrl || url,
    httpStatus: response.status,
    companyMatch: analysis.companyMatch,
    activeStatus: verdict.status === 'VERIFIED' ? 'open' : (verdict.status === 'EXPIRED' ? 'closed' : 'unknown'),
    freshnessStatus: job?.postedAt ? 'dated' : 'undated',
    verificationReason: verdict.reason,
    evidence: verdict.evidence || analysis.evidence,
    titleMatch: analysis.titleMatch,
  };
}

/**
 * Bounded concurrency helper shared by verification and discovery. Never
 * throws for a single failure; returns per-item outcomes.
 */
export async function mapWithConcurrency(items, limit, worker) {
  const list = Array.isArray(items) ? items : [];
  const results = new Array(list.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(Number(limit) || 1, list.length || 1)) }, async () => {
    while (cursor < list.length) {
      const index = cursor;
      cursor += 1;
      try {
        results[index] = { ok: true, value: await worker(list[index], index) };
      } catch (error) {
        results[index] = { ok: false, error: error?.message || 'failed' };
      }
    }
  });
  await Promise.all(workers);
  return results;
}
