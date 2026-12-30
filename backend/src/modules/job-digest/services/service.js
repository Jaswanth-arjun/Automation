import { listUsers } from '../../billing/services/store.js';
import { readJobs } from '../../jobs/services/jobs-store.js';
import {
  readDigestProfiles,
  getDigestSendRecord,
  markDigestSent,
  markDigestFailed,
  recordDigestRun,
  pruneDigestSends,
  readDigestSends,
  readPostedSends,
  getPostedSendRecord,
  markPostedSent,
  markPostedFailed,
  recordPostedDigestRun,
  prunePostedSends,
} from './store.js';
import {
  buildDailyDigest,
  buildPostedJobsDigest,
  strongMatchThreshold,
  isFresherJob,
  isJobAvailableOnDay,
  isUserPostedJob,
  postedJobTimestampMs,
  latestAvailabilityMs,
} from './matcher.js';
import { buildDigestEmail, buildNewlyPostedEmail, appBaseUrl, applyFlowUrl } from './email.js';
import { resolveSmtpConfig, smtpConfigured, sendMail, publicSmtpStatus } from './mailer.js';
import {
  resolveDigestTimezone,
  zonedParts,
  dateLabelFor,
} from './time.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function digestHour() {
  const raw = Number(process.env.JOB_DIGEST_HOUR ?? 8);
  if (!Number.isFinite(raw)) return 8;
  return Math.max(0, Math.min(23, Math.floor(raw)));
}

export function isDigestEnabled() {
  return String(process.env.JOB_DIGEST_ENABLED ?? 'true').toLowerCase() !== 'false';
}

export function retryCooldownMs() {
  const minutes = Number(process.env.JOB_DIGEST_RETRY_MINUTES ?? 30);
  if (!Number.isFinite(minutes) || minutes < 0) return 30 * 60000;
  return Math.min(24 * 60, minutes) * 60000;
}

function digestUsers(profiles, userIds = null) {
  const filter = Array.isArray(userIds) && userIds.length
    ? new Set(userIds.map((id) => String(id)))
    : null;
  const users = new Map();
  for (const user of listUsers()) {
    if (!user?.id || !user?.email) continue;
    users.set(String(user.id), {
      id: String(user.id),
      email: String(user.email).trim().toLowerCase(),
      displayName: user.displayName || '',
    });
  }
  // A synced profile can outlive a billing-store reset; include it as fallback.
  for (const record of Object.values(profiles.users || {})) {
    if (!record?.userId || !record?.email) continue;
    const id = String(record.userId);
    if (!users.has(id)) {
      users.set(id, {
        id,
        email: String(record.email).trim().toLowerCase(),
        displayName: record.profile?.fullName || '',
      });
    }
  }
  return [...users.values()].filter((user) => !filter || filter.has(user.id));
}

function publicMatch(match, { baseUrl = '', dayKey = '', campaign = 'daily_fresher_digest' } = {}) {
  return {
    jobId: match.jobId,
    role: match.role,
    company: match.company,
    location: match.location || '',
    score: match.score,
    batchMatch: Boolean(match.batchMatch),
    matchedBatchYears: Array.isArray(match.matchedBatchYears) ? match.matchedBatchYears : [],
    rank: match.rank,
    applyUrl: applyFlowUrl(match.jobId, { baseUrl, dayKey, campaign }),
  };
}

export async function runDailyDigests(options = {}) {
  const {
    now = new Date(),
    dryRun = false,
    send = true,
    force = false,
    respectHour = false,
    userIds = null,
    timezone = '',
    threshold,
    topN = 5,
    appBaseUrl: baseOverride = '',
    transporter = null,
    smtpConfig = null,
    includeHtml = false,
  } = options;
  const nowDate = now instanceof Date ? now : new Date(now);
  const activeThreshold = strongMatchThreshold(threshold);
  const defaultTimezone = resolveDigestTimezone(timezone);
  const previewOnly = Boolean(dryRun || send === false);

  if (!previewOnly && !transporter && !smtpConfigured()) {
    return {
      ok: false,
      status: 503,
      code: 'SMTP_NOT_CONFIGURED',
      error: 'Email sending is not configured. Add COMPANY_MAIL_PASS (company SMTP) or GMAIL_USER + GMAIL_APP_PASS to .env.',
      dryRun: previewOnly,
      sent: 0,
      skipped: 0,
      failed: 0,
      processed: 0,
      results: [],
    };
  }

  const profiles = readDigestProfiles();
  // Daily 8am digest covers jobs collected from the internet (auto feed).
  // User-added job links are delivered by the separate 3-hourly mail.
  const jobs = readJobs().filter((job) => !isUserPostedJob(job));
  const users = digestUsers(profiles, userIds);
  const hourCutoff = digestHour();
  const base = appBaseUrl(baseOverride);
  const results = [];
  let sent = 0;
  let skipped = 0;
  let failed = 0;
  let primaryDayKey = '';
  let primaryTimezone = defaultTimezone;

  for (const user of users) {
    const record = profiles.users[String(user.id)] || null;
    const tz = resolveDigestTimezone(record?.timezone || defaultTimezone);
    const parts = zonedParts(nowDate, tz);
    const dateKey = parts.dayKey;
    if (!dateKey) {
      skipped += 1;
      results.push({ userId: user.id, email: user.email, status: 'skipped', reason: 'invalid-date' });
      continue;
    }
    if (!primaryDayKey) {
      primaryDayKey = dateKey;
      primaryTimezone = tz;
    }
    if (!EMAIL_RE.test(user.email)) {
      skipped += 1;
      results.push({ userId: user.id, email: user.email, status: 'skipped', reason: 'invalid-email' });
      continue;
    }
    if (respectHour && parts.hour < hourCutoff) {
      skipped += 1;
      results.push({
        userId: user.id,
        email: user.email,
        status: 'skipped',
        reason: 'before-send-hour',
        dateKey,
        timezone: tz,
      });
      continue;
    }

    const existing = getDigestSendRecord(user.id, dateKey);
    const alreadySent = existing?.status === 'sent';
    if (existing?.status === 'failed' && !force && !previewOnly) {
      const lastAttempt = new Date(existing.lastAttemptAt || 0).getTime();
      const elapsed = nowDate.getTime() - lastAttempt;
      if (Number.isFinite(lastAttempt) && elapsed >= 0 && elapsed < retryCooldownMs()) {
        skipped += 1;
        results.push({
          userId: user.id,
          email: user.email,
          status: 'skipped',
          reason: 'retry-cooldown',
          dateKey,
          timezone: tz,
          lastAttemptAt: existing.lastAttemptAt || '',
        });
        continue;
      }
    }

    const profile = record?.profile || null;
    const resume = record?.resume || null;
    const legacyDelivered = alreadySent && !Array.isArray(existing.deliveredJobIds);
    let targetJobs = jobs;
    let updateMode = false;

    if (alreadySent && !force && !previewOnly) {
      const deliveredIds = new Set(
        Array.isArray(existing.deliveredJobIds) ? existing.deliveredJobIds.map((id) => String(id)) : [],
      );
      const legacySentMs = new Date(existing.sentAt || 0).getTime();
      targetJobs = jobs.filter((job) => {
        if (!isJobAvailableOnDay(job, dateKey, tz)) return false;
        const id = String(job?.id || '');
        if (!id || deliveredIds.has(id)) return false;
        if (legacyDelivered) {
          return Number.isFinite(legacySentMs) && latestAvailabilityMs(job) > legacySentMs;
        }
        return true;
      });
      if (!targetJobs.length) {
        skipped += 1;
        results.push({
          userId: user.id,
          email: user.email,
          status: 'skipped',
          reason: 'already-sent',
          dateKey,
          timezone: tz,
          sentAt: existing.sentAt || '',
        });
        continue;
      }
      updateMode = true;
    }

    const digest = buildDailyDigest({
      profile,
      resume,
      jobs: targetJobs,
      now: nowDate,
      timezone: tz,
      threshold: activeThreshold,
      topN,
      dayKey: dateKey,
    });
    if (!previewOnly && !updateMode && digest.postedTodayCount === 0) {
      skipped += 1;
      results.push({
        userId: user.id,
        email: user.email,
        status: 'skipped',
        reason: 'no-new-jobs',
        dateKey,
        timezone: tz,
        postedTodayCount: 0,
        matchedCount: digest.matchedCount,
        threshold: digest.threshold,
      });
      continue;
    }
    if (updateMode && digest.matchedCount === 0) {
      skipped += 1;
      results.push({
        userId: user.id,
        email: user.email,
        status: 'skipped',
        reason: 'already-sent',
        dateKey,
        timezone: tz,
        sentAt: existing.sentAt || '',
        newJobsChecked: targetJobs.length,
      });
      continue;
    }
    const email = buildDigestEmail({
      user,
      profile: profile || {},
      digest,
      now: nowDate,
      baseUrl: base,
      timezone: tz,
      update: updateMode,
    });
    const baseResult = {
      userId: user.id,
      email: user.email,
      dateKey,
      timezone: tz,
      subject: email.subject,
      update: updateMode,
      postedTodayCount: digest.postedTodayCount,
      matchedCount: digest.matchedCount,
      batchMatchCount: digest.batchMatchCount,
      strongMatchCount: digest.strongMatchCount,
      threshold: digest.threshold,
      topMatches: email.topMatches.map((match) => publicMatch(match, { baseUrl: base, dayKey: dateKey })),
      remainingMatches: email.remainingMatches.map((match) => publicMatch(match, { baseUrl: base, dayKey: dateKey })),
      graduationYears: digest.graduationYears,
      profileReady: digest.profileReady,
      missingProfileLabels: digest.missingProfileLabels,
      profileSynced: Boolean(record?.profile),
      resumeSynced: Boolean(record?.resume),
      alreadySent,
      sentAt: alreadySent ? existing?.sentAt || '' : '',
    };

    if (previewOnly) {
      skipped += 0;
      results.push({
        ...baseResult,
        status: 'preview',
        html: includeHtml ? email.html : undefined,
        text: includeHtml ? email.text : undefined,
      });
      continue;
    }

    let deliveredJobIds = digest.matchedJobIds;
    if (updateMode && legacyDelivered) {
      // A ledger from an older version only stored top matches. Capture every
      // match already available today so the next update cannot resend them.
      const fullDigest = buildDailyDigest({
        profile,
        resume,
        jobs,
        now: nowDate,
        timezone: tz,
        threshold: activeThreshold,
        topN,
        dayKey: dateKey,
      });
      deliveredJobIds = fullDigest.matchedJobIds;
    }
    const previousDelivered = Array.isArray(existing?.deliveredJobIds)
      ? existing.deliveredJobIds.map((id) => String(id))
      : (Array.isArray(existing?.topMatches) ? existing.topMatches.map((match) => String(match.jobId || '')).filter(Boolean) : []);
    const mergedDeliveredJobIds = [...new Set([...previousDelivered, ...deliveredJobIds.map((id) => String(id))])];

    try {
      const info = await sendMail(
        { to: user.email, subject: email.subject, text: email.text, html: email.html },
        { config: smtpConfig || resolveSmtpConfig(), transporter },
      );
      markDigestSent(user.id, dateKey, {
        email: user.email,
        timezone: tz,
        subject: email.subject,
        messageId: info?.messageId || '',
        postedTodayCount: digest.postedTodayCount,
        matchedCount: digest.matchedCount,
        batchMatchCount: digest.batchMatchCount,
        strongMatchCount: digest.strongMatchCount,
        topMatches: email.topMatches,
        remainingMatches: email.remainingMatches,
        deliveredJobIds: mergedDeliveredJobIds,
        update: updateMode,
        sentAt: nowDate.toISOString(),
      });
      sent += 1;
      results.push({ ...baseResult, status: 'sent', messageId: info?.messageId || '' });
    } catch (error) {
      const message = String(error?.message || 'Send failed').slice(0, 300);
      markDigestFailed(user.id, dateKey, { email: user.email, timezone: tz, error: message, failedAt: nowDate.toISOString() });
      failed += 1;
      results.push({ ...baseResult, status: 'failed', error: message, code: error?.code || '' });
    }
  }

  const summary = {
    ok: failed === 0,
    dryRun: previewOnly,
    forced: Boolean(force),
    dateKey: primaryDayKey,
    dateLabel: primaryDayKey ? dateLabelFor(nowDate, primaryTimezone) : '',
    timezone: primaryTimezone,
    threshold: activeThreshold,
    hour: hourCutoff,
    processed: results.length,
    sent,
    skipped,
    failed,
    results,
  };

  if (!previewOnly) {
    if (failed > 0) summary.ok = false;
    recordDigestRun(summary);
    pruneDigestSends({ now: nowDate });
  }
  return summary;
}

export function postedDigestIntervalHours() {
  const raw = Number(process.env.JOB_POSTED_DIGEST_INTERVAL_HOURS ?? 3);
  if (!Number.isFinite(raw)) return 3;
  return Math.max(1, Math.min(24, Math.floor(raw)));
}

export function isNewlyPostedDigestEnabled() {
  return String(process.env.JOB_POSTED_DIGEST_ENABLED ?? 'true').toLowerCase() !== 'false';
}

export function postedDigestBucketKey(now = new Date(), timezone = '', intervalHours = postedDigestIntervalHours()) {
  const tz = resolveDigestTimezone(timezone);
  const parts = zonedParts(now, tz);
  const hours = Math.max(1, Math.min(24, Math.floor(Number(intervalHours) || 3)));
  return `${parts.dayKey}:${Math.floor(parts.hour / hours)}`;
}

/**
 * 3-hourly mail for job links added by users. Sends only when at least one
 * new user-added job exists in the window and has not been delivered yet.
 * Jobs from the automatic ATS feed never enter this mail.
 */
export async function runNewlyPostedDigests(options = {}) {
  const {
    now = new Date(),
    dryRun = false,
    send = true,
    force = false,
    userIds = null,
    timezone = '',
    threshold,
    topN = 5,
    maxMatches = 25,
    windowHours,
    windowStart: windowStartOption = '',
    appBaseUrl: baseOverride = '',
    transporter = null,
    smtpConfig = null,
    includeHtml = false,
  } = options;
  const nowDate = now instanceof Date ? now : new Date(now);
  const activeThreshold = strongMatchThreshold(threshold);
  const defaultTimezone = resolveDigestTimezone(timezone);
  const previewOnly = Boolean(dryRun || send === false);
  const rawHours = Number(windowHours);
  const hours = Number.isFinite(rawHours) && rawHours > 0
    ? Math.max(1, Math.min(24, Math.floor(rawHours)))
    : postedDigestIntervalHours();

  if (!previewOnly && !transporter && !smtpConfigured()) {
    return {
      ok: false,
      status: 503,
      code: 'SMTP_NOT_CONFIGURED',
      error: 'Email sending is not configured. Add COMPANY_MAIL_PASS (company SMTP) or GMAIL_USER + GMAIL_APP_PASS to .env.',
      dryRun: previewOnly,
      posted: 0,
      sent: 0,
      skipped: 0,
      failed: 0,
      processed: 0,
      results: [],
    };
  }

  const windowEndMs = nowDate.getTime();
  let windowStartMs = windowStartOption ? new Date(windowStartOption).getTime() : NaN;
  const defaultSpan = hours * 3600000;
  if (!Number.isFinite(windowStartMs) || windowStartMs >= windowEndMs || windowEndMs - windowStartMs > 24 * 3600000) {
    windowStartMs = windowEndMs - defaultSpan;
  }
  const windowStartIso = new Date(windowStartMs).toISOString();
  const windowEndIso = nowDate.toISOString();

  const jobsInWindow = readJobs()
    .filter((job) => isUserPostedJob(job) && isFresherJob(job))
    .filter((job) => {
      const at = postedJobTimestampMs(job);
      return at >= windowStartMs && at <= windowEndMs;
    });

  const profiles = readDigestProfiles();
  const users = digestUsers(profiles, userIds);
  const base = appBaseUrl(baseOverride);
  const results = [];
  let sent = 0;
  let skipped = 0;
  let failed = 0;

  for (const user of users) {
    const record = profiles.users[String(user.id)] || null;
    const tz = resolveDigestTimezone(record?.timezone || defaultTimezone);
    if (!EMAIL_RE.test(user.email)) {
      skipped += 1;
      results.push({ userId: user.id, email: user.email, status: 'skipped', reason: 'invalid-email' });
      continue;
    }
    const existing = getPostedSendRecord(user.id);
    const deliveredIds = new Set(
      Array.isArray(existing?.deliveredJobIds) ? existing.deliveredJobIds.map((id) => String(id)) : [],
    );
    const pendingJobs = jobsInWindow.filter((job) => !deliveredIds.has(String(job.id)));
    if (!pendingJobs.length) {
      skipped += 1;
      results.push({
        userId: user.id,
        email: user.email,
        status: 'skipped',
        reason: jobsInWindow.length ? 'already-sent' : 'no-new-jobs',
        windowStart: windowStartIso,
        windowEnd: windowEndIso,
        postedCount: jobsInWindow.length,
      });
      continue;
    }
    if (existing?.status === 'failed' && !force && !previewOnly) {
      const lastAttempt = new Date(existing.lastAttemptAt || 0).getTime();
      const elapsed = nowDate.getTime() - lastAttempt;
      if (Number.isFinite(lastAttempt) && elapsed >= 0 && elapsed < retryCooldownMs()) {
        skipped += 1;
        results.push({
          userId: user.id,
          email: user.email,
          status: 'skipped',
          reason: 'retry-cooldown',
          windowStart: windowStartIso,
          windowEnd: windowEndIso,
          lastAttemptAt: existing.lastAttemptAt || '',
        });
        continue;
      }
    }

    const profile = record?.profile || null;
    const resume = record?.resume || null;
    const digest = buildPostedJobsDigest({
      profile,
      resume,
      jobs: pendingJobs,
      threshold: activeThreshold,
      topN,
      maxMatches,
    });
    if (!digest.postedCount) {
      skipped += 1;
      results.push({
        userId: user.id,
        email: user.email,
        status: 'skipped',
        reason: 'no-new-jobs',
        windowStart: windowStartIso,
        windowEnd: windowEndIso,
      });
      continue;
    }
    const email = buildNewlyPostedEmail({
      user,
      profile: profile || {},
      digest,
      now: nowDate,
      baseUrl: base,
      timezone: tz,
      windowHours: hours,
    });
    const baseResult = {
      userId: user.id,
      email: user.email,
      timezone: tz,
      subject: email.subject,
      postedCount: digest.postedCount,
      matchedCount: digest.matchedCount,
      topMatchedCount: email.topMatchedCount,
      batchMatchCount: digest.batchMatchCount,
      strongMatchCount: digest.strongMatchCount,
      threshold: digest.threshold,
      topMatches: email.topMatches.map((match) => publicMatch(match, { baseUrl: base, campaign: 'newly_posted_jobs' })),
      remainingMatches: email.remainingMatches.map((match) => publicMatch(match, { baseUrl: base, campaign: 'newly_posted_jobs' })),
      graduationYears: digest.graduationYears,
      profileReady: digest.profileReady,
      missingProfileLabels: digest.missingProfileLabels,
      profileSynced: Boolean(record?.profile),
      resumeSynced: Boolean(record?.resume),
      windowStart: windowStartIso,
      windowEnd: windowEndIso,
      windowHours: hours,
    };

    if (previewOnly) {
      results.push({
        ...baseResult,
        status: 'preview',
        html: includeHtml ? email.html : undefined,
        text: includeHtml ? email.text : undefined,
      });
      continue;
    }

    try {
      const info = await sendMail(
        { to: user.email, subject: email.subject, text: email.text, html: email.html },
        { config: smtpConfig || resolveSmtpConfig(), transporter },
      );
      markPostedSent(user.id, {
        email: user.email,
        timezone: tz,
        subject: email.subject,
        messageId: info?.messageId || '',
        postedCount: digest.postedCount,
        matchedCount: digest.matchedCount,
        batchMatchCount: digest.batchMatchCount,
        strongMatchCount: digest.strongMatchCount,
        topMatchedCount: email.topMatchedCount,
        topMatches: email.topMatches,
        remainingMatches: email.remainingMatches,
        deliveredJobIds: pendingJobs.map((job) => String(job.id)),
        windowStart: windowStartIso,
        windowEnd: windowEndIso,
        sentAt: nowDate.toISOString(),
      });
      sent += 1;
      results.push({ ...baseResult, status: 'sent', messageId: info?.messageId || '' });
    } catch (error) {
      const message = String(error?.message || 'Send failed').slice(0, 300);
      markPostedFailed(user.id, { email: user.email, timezone: tz, error: message, failedAt: nowDate.toISOString() });
      failed += 1;
      results.push({ ...baseResult, status: 'failed', error: message, code: error?.code || '' });
    }
  }

  const summary = {
    ok: failed === 0,
    dryRun: previewOnly,
    windowStart: windowStartIso,
    windowEnd: windowEndIso,
    windowHours: hours,
    timezone: defaultTimezone,
    threshold: activeThreshold,
    posted: jobsInWindow.length,
    processed: results.length,
    sent,
    skipped,
    failed,
    results,
  };
  if (!previewOnly) {
    if (failed > 0) summary.ok = false;
    recordPostedDigestRun(summary);
    prunePostedSends({ now: nowDate });
  }
  return summary;
}

export async function previewDigestForUser(userId, options = {}) {
  const summary = await runDailyDigests({
    ...options,
    userIds: [userId],
    dryRun: true,
    send: false,
    force: true,
    respectHour: false,
    includeHtml: Boolean(options.includeHtml),
  });
  const result = summary.results[0] || null;
  return {
    ok: Boolean(result),
    error: result ? '' : 'No digest user record found for that account.',
    preview: result,
  };
}

export function getDigestStatus({ now = new Date(), timezone = '' } = {}) {
  const tz = resolveDigestTimezone(timezone);
  const today = zonedParts(now, tz).dayKey;
  const profiles = readDigestProfiles();
  const sends = (() => {
    try {
      return readDigestSends();
    } catch {
      return { records: {}, meta: {} };
    }
  })();
  const todayRecords = Object.values(sends.records || {}).filter((record) => record.dateKey === today);
  const postedSends = (() => {
    try {
      return readPostedSends();
    } catch {
      return { records: {}, meta: {} };
    }
  })();
  return {
    enabled: isDigestEnabled(),
    smtp: publicSmtpStatus(),
    threshold: strongMatchThreshold(),
    timezone: tz,
    hour: digestHour(),
    users: listUsers().length,
    profilesSynced: Object.keys(profiles.users || {}).length,
    today: {
      dateKey: today,
      sent: todayRecords.filter((record) => record.status === 'sent').length,
      failed: todayRecords.filter((record) => record.status === 'failed').length,
    },
    lastRun: sends.meta?.lastRun || null,
    newlyPosted: {
      enabled: isNewlyPostedDigestEnabled(),
      intervalHours: postedDigestIntervalHours(),
      lastRun: postedSends.meta?.lastRun || null,
    },
  };
}
