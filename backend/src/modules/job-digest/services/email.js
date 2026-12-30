import { dateLabelFor } from './time.js';

const HTML_ESCAPE = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => HTML_ESCAPE[ch]);
}

export function appBaseUrl(override = '') {
  const raw = String(override || process.env.APP_BASE_URL || 'https://hamzooh.com').trim();
  return raw.replace(/\/+$/, '') || 'https://hamzooh.com';
}

export function applyFlowUrl(jobId, { baseUrl = '', dayKey = '', campaign = 'daily_fresher_digest' } = {}) {
  const base = appBaseUrl(baseUrl);
  const params = new URLSearchParams({
    utm_source: 'job_digest',
    utm_medium: 'email',
    utm_campaign: campaign,
  });
  if (dayKey) params.set('utm_date', dayKey);
  return `${base}/dashboard/apply/${encodeURIComponent(String(jobId))}?${params.toString()}`;
}

function firstName(profile, user) {
  const full = String(profile?.fullName || user?.displayName || '').trim();
  if (!full) return 'there';
  return full.split(/\s+/)[0].slice(0, 40);
}

function plural(count, singular, pluralForm = `${singular}s`) {
  return count === 1 ? singular : pluralForm;
}

function safeMatchList(value, limit = 30) {
  return (Array.isArray(value) ? value : []).slice(0, limit);
}

export function buildDigestEmail({
  user = {},
  profile = {},
  digest = {},
  now = new Date(),
  baseUrl = '',
  timezone = '',
  update = false,
} = {}) {
  const base = appBaseUrl(baseUrl);
  const tz = digest.timezone || timezone || process.env.JOB_DIGEST_TIMEZONE || 'Asia/Kolkata';
  const dayKey = digest.dayKey || '';
  const dateLabel = dateLabelFor(now, tz);
  const name = firstName(profile, user);
  const postedTodayCount = Number(digest.postedTodayCount) || 0;
  const strongMatchCount = Number(digest.strongMatchCount) || 0;
  const matchedCount = Number.isFinite(Number(digest.matchedCount))
    ? Number(digest.matchedCount)
    : safeMatchList(digest.topMatches, 10).length + safeMatchList(digest.remainingMatches, 30).length;
  const batchMatchCount = Number(digest.batchMatchCount) || 0;
  const threshold = Number(digest.threshold) || 70;
  const topMatches = safeMatchList(digest.topMatches, 10);
  const remainingMatches = safeMatchList(digest.remainingMatches, 30);
  const jobsUrl = `${base}/dashboard/jobs?utm_source=job_digest&utm_medium=email&utm_campaign=daily_fresher_digest`;
  const profileUrl = `${base}/dashboard/profile?utm_source=job_digest&utm_medium=email&utm_campaign=daily_fresher_digest`;
  const dashboardUrl = `${base}/dashboard?utm_source=job_digest&utm_medium=email&utm_campaign=daily_fresher_digest`;

  const subject = update
    ? `New fresher matches added today: ${matchedCount} ${plural(matchedCount, 'match', 'matches')}${strongMatchCount ? `, ${strongMatchCount} strong` : ''}`
    : postedTodayCount || strongMatchCount || matchedCount
      ? `Daily fresher digest: ${postedTodayCount} ${plural(postedTodayCount, 'job')} today, ${strongMatchCount} strong ${plural(strongMatchCount, 'match', 'matches')}`
      : `Daily fresher digest for ${dateLabel}`;

  function renderMatchRow(match, index) {
    const applyUrl = applyFlowUrl(match.jobId, { baseUrl: base, dayKey });
    const score = Number.isFinite(Number(match.score)) ? `${Math.round(Number(match.score))}% match` : 'Matched to your profile';
    const meta = [match.company, match.location].filter(Boolean).join(' · ');
    const batchYears = Array.isArray(match.matchedBatchYears) && match.matchedBatchYears.length
      ? match.matchedBatchYears.join(', ')
      : '';
    const batchLabel = match.batchMatch
      ? `<span style="display:inline-block;margin-left:8px;padding:2px 7px;border-radius:999px;background:#e8f7ef;color:#0f7a52;font-size:11px;font-weight:700;">Batch match${batchYears ? ` (${escapeHtml(batchYears)})` : ''}</span>`
      : '';
    const skills = Array.isArray(match.matchedSkills) && match.matchedSkills.length
      ? `Matched skills: ${match.matchedSkills.slice(0, 5).join(', ')}`
      : '';
    const number = index + 1;
    return `
      <tr>
        <td style="padding:16px 0;border-bottom:1px solid #e6e8ec;">
          <div style="font-size:12px;font-weight:700;color:#7a8292;margin-bottom:4px;">#${number}${match.batchMatch ? ' · Top batch match' : ''}</div>
          <div style="font-size:16px;line-height:1.35;font-weight:700;color:#121826;">${escapeHtml(match.role || 'Fresher role')}${batchLabel}</div>
          <div style="margin-top:4px;font-size:13px;color:#5b6475;">${escapeHtml(meta)}</div>
          <div style="margin-top:8px;font-size:13px;font-weight:600;color:#0f7a52;">${escapeHtml(score)}</div>
          ${skills ? `<div style="margin-top:4px;font-size:12px;line-height:1.5;color:#5b6475;">${escapeHtml(skills)}</div>` : ''}
          <div style="margin-top:12px;">
            <a href="${escapeHtml(applyUrl)}" style="display:inline-block;background:#111827;color:#ffffff;text-decoration:none;font-size:13px;font-weight:700;padding:10px 16px;border-radius:8px;">Open apply flow</a>
          </div>
        </td>
      </tr>`;
  }

  const topRows = topMatches.map((match, index) => renderMatchRow(match, index)).join('');
  const remainingRows = remainingMatches.map((match, index) => renderMatchRow(match, topMatches.length + index)).join('');
  const hasMatches = topMatches.length > 0 || remainingMatches.length > 0;
  const topHeading = update ? 'New matches for you' : 'Top matches for you';
  const matchesBlock = hasMatches
    ? `
      <h2 style="margin:28px 0 8px;font-size:17px;line-height:1.3;color:#121826;">${topHeading}</h2>
      <p style="margin:0 0 8px;font-size:13px;line-height:1.6;color:#5b6475;">Batch-matched jobs come first, then remaining matches ranked by profile and active resume fit.</p>
      ${topMatches.length ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">${topRows}</table>` : ''}
      ${remainingMatches.length ? `
        <h2 style="margin:26px 0 8px;font-size:16px;line-height:1.3;color:#121826;">More matching jobs, ranked next</h2>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">${remainingRows}</table>` : ''}`
    : `
      <div style="margin-top:24px;padding:16px 18px;border-radius:10px;background:#f6f7f9;border:1px solid #e6e8ec;">
        <div style="font-size:14px;font-weight:700;color:#121826;">No profile-and-batch matches among today's jobs yet</div>
        <p style="margin:6px 0 0;font-size:13px;line-height:1.6;color:#5b6475;">
          ${digest.profileReady
            ? 'Today\'s jobs did not match your profile details and graduation batch. New fresher roles are collected every day.'
            : 'Complete your profile and upload your resume so the next digest can rank roles for your profile and graduation batch.'}
        </p>
      </div>`;

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background:#f3f4f6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#121826;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f4f6;">
    <tr>
      <td align="center" style="padding:24px 12px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:640px;background:#ffffff;border-radius:14px;border:1px solid #e6e8ec;overflow:hidden;">
          <tr>
            <td style="padding:22px 26px;background:#111827;">
              <div style="font-size:18px;font-weight:800;letter-spacing:0.08em;color:#ffffff;">HAMZOOH</div>
              <div style="margin-top:4px;font-size:12px;color:#c7ccd8;">${update ? 'New fresher matches added today' : 'Daily fresher jobs digest'}</div>
            </td>
          </tr>
          <tr>
            <td style="padding:24px 26px;">
              <p style="margin:0 0 6px;font-size:15px;line-height:1.6;">Hi ${escapeHtml(name)},</p>
              <p style="margin:0;font-size:14px;line-height:1.6;color:#3d4658;">${update
                ? `New jobs matching your profile and graduation batch were just published for <strong>${escapeHtml(dateLabel)}</strong>.`
                : `Here is your fresher jobs digest for <strong>${escapeHtml(dateLabel)}</strong>.`}</p>

              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:20px;border-collapse:separate;border-spacing:0;">
                <tr>
                  <td width="34%" valign="top" style="padding:16px;border-radius:10px 0 0 10px;background:#f6f7f9;border:1px solid #e6e8ec;">
                    <div style="font-size:12px;text-transform:uppercase;letter-spacing:0.06em;color:#5b6475;">Jobs posted today</div>
                    <div style="margin-top:6px;font-size:28px;font-weight:800;line-height:1.1;color:#121826;">${postedTodayCount}</div>
                  </td>
                  <td width="33%" valign="top" style="padding:16px;background:#eef4ff;border-top:1px solid #dbe7fb;border-bottom:1px solid #dbe7fb;">
                    <div style="font-size:12px;text-transform:uppercase;letter-spacing:0.06em;color:#2457a6;">Matches for you</div>
                    <div style="margin-top:6px;font-size:28px;font-weight:800;line-height:1.1;color:#2457a6;">${matchedCount}</div>
                    <div style="margin-top:4px;font-size:11px;color:#4b6fa8;">${batchMatchCount} batch-matched</div>
                  </td>
                  <td width="33%" valign="top" style="padding:16px;border-radius:0 10px 10px 0;background:#f0faf5;border:1px solid #d8f0e4;border-left:0;">
                    <div style="font-size:12px;text-transform:uppercase;letter-spacing:0.06em;color:#0f7a52;">Strong matches (${threshold}%+)</div>
                    <div style="margin-top:6px;font-size:28px;font-weight:800;line-height:1.1;color:#0f7a52;">${strongMatchCount}</div>
                  </td>
                </tr>
              </table>
              ${matchesBlock}
              <div style="margin-top:24px;padding-top:18px;border-top:1px solid #e6e8ec;font-size:13px;line-height:1.7;color:#5b6475;">
                <div>Browse all fresher jobs: <a href="${escapeHtml(jobsUrl)}" style="color:#111827;font-weight:600;">Open jobs board</a></div>
                <div>Keep match scores accurate: <a href="${escapeHtml(profileUrl)}" style="color:#111827;font-weight:600;">Update profile &amp; resume</a></div>
                <div>Open your workspace: <a href="${escapeHtml(dashboardUrl)}" style="color:#111827;font-weight:600;">Go to dashboard</a></div>
              </div>
            </td>
          </tr>
          <tr>
            <td style="padding:16px 26px;background:#fafafa;border-top:1px solid #e6e8ec;font-size:11px;line-height:1.6;color:#7a8292;">
              You are receiving this because you signed in to Hamzooh. Match scores and batch priority use the profile and active resume saved in your account.
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  const textLines = [
    `Hi ${name},`,
    '',
    update
      ? `New Hamzooh fresher jobs matching your profile and graduation batch were published for ${dateLabel}:`
      : `Your Hamzooh fresher jobs digest for ${dateLabel}:`,
    `- Jobs posted today: ${postedTodayCount}`,
    `- Matching jobs for your profile & batch: ${matchedCount} (${batchMatchCount} batch-matched)`,
    `- Strong matches (${threshold}%+): ${strongMatchCount}`,
    '',
  ];

  function appendMatchLines(matches, startIndex) {
    matches.forEach((match, index) => {
      const score = Number.isFinite(Number(match.score)) ? `${Math.round(Number(match.score))}% match` : 'Matched to your profile';
      const batch = match.batchMatch
        ? ` [batch match${Array.isArray(match.matchedBatchYears) && match.matchedBatchYears.length ? `: ${match.matchedBatchYears.join(', ')}` : ''}]`
        : '';
      textLines.push(`${startIndex + index + 1}. ${match.role || 'Fresher role'} — ${match.company || 'Company'}${match.location ? ` (${match.location})` : ''} — ${score}${batch}`);
      textLines.push(`   Apply in Hamzooh: ${applyFlowUrl(match.jobId, { baseUrl: base, dayKey })}`);
    });
  }

  if (topMatches.length) {
    textLines.push(update ? 'New matches for you (batch matches first):' : 'Top matches for you (batch matches first):');
    appendMatchLines(topMatches, 0);
    textLines.push('');
  }
  if (remainingMatches.length) {
    textLines.push('More matching jobs, ranked next:');
    appendMatchLines(remainingMatches, topMatches.length);
    textLines.push('');
  }
  if (!hasMatches) {
    textLines.push(
      digest.profileReady
        ? "Today's jobs did not match your profile details and graduation batch. New fresher roles are collected every day."
        : 'No profile matches yet. Complete your profile and upload your resume so the next digest can rank roles for you.',
    );
    textLines.push('');
  }
  textLines.push(
    `Browse all jobs: ${jobsUrl}`,
    `Update profile and resume: ${profileUrl}`,
    `Open dashboard: ${dashboardUrl}`,
    '',
    'You are receiving this because you signed in to Hamzooh. Match scores and batch priority use the profile and active resume saved in your account.',
  );

  const safeMatch = (match) => ({
    jobId: match.jobId,
    role: match.role,
    company: match.company,
    score: match.score,
    batchMatch: Boolean(match.batchMatch),
    matchedBatchYears: Array.isArray(match.matchedBatchYears) ? match.matchedBatchYears : [],
    rank: match.rank,
  });

  return {
    subject,
    text: textLines.join('\n'),
    html,
    dateLabel,
    dayKey,
    timezone: tz,
    update: Boolean(update),
    postedTodayCount,
    matchedCount,
    batchMatchCount,
    strongMatchCount,
    threshold,
    topMatches: topMatches.map(safeMatch),
    remainingMatches: remainingMatches.map(safeMatch),
  };
}

/**
 * Separate digest for jobs users added through the "Add job link" flow. It is
 * sent on a 3-hour cadence only when new user-added jobs exist in that window.
 */
export function buildNewlyPostedEmail({
  user = {},
  profile = {},
  digest = {},
  now = new Date(),
  baseUrl = '',
  timezone = '',
  windowHours = 3,
} = {}) {
  const base = appBaseUrl(baseUrl);
  const tz = timezone || process.env.JOB_DIGEST_TIMEZONE || 'Asia/Kolkata';
  const dateLabel = dateLabelFor(now, tz);
  const name = firstName(profile, user);
  const hours = Math.max(1, Number(windowHours) || 3);
  const windowLabel = hours === 1 ? 'last hour' : `last ${hours} hours`;
  const postedCount = Number(digest.postedCount) || 0;
  const matchedCount = Number.isFinite(Number(digest.matchedCount))
    ? Number(digest.matchedCount)
    : safeMatchList(digest.topMatches, 10).length + safeMatchList(digest.remainingMatches, 30).length;
  const strongMatchCount = Number(digest.strongMatchCount) || 0;
  const batchMatchCount = Number(digest.batchMatchCount) || 0;
  const threshold = Number(digest.threshold) || 70;
  const topMatches = safeMatchList(digest.topMatches, 10);
  const remainingMatches = safeMatchList(digest.remainingMatches, 30);
  const newJobs = safeMatchList(digest.newJobs, 30);
  const topMatchedCount = topMatches.length;
  const jobsUrl = `${base}/dashboard/jobs?utm_source=job_digest&utm_medium=email&utm_campaign=newly_posted_jobs`;
  const profileUrl = `${base}/dashboard/profile?utm_source=job_digest&utm_medium=email&utm_campaign=newly_posted_jobs`;

  const subject = `Newly posted jobs: ${postedCount} new ${plural(postedCount, 'job')}, ${matchedCount} matched, ${topMatchedCount} top matched`;

  function renderMatchRow(match, index) {
    const applyUrl = applyFlowUrl(match.jobId, { baseUrl: base, campaign: 'newly_posted_jobs' });
    const score = Number.isFinite(Number(match.score)) ? `${Math.round(Number(match.score))}% match` : 'Matched to your profile';
    const meta = [match.company, match.location].filter(Boolean).join(' · ');
    const skills = Array.isArray(match.matchedSkills) && match.matchedSkills.length
      ? `Matched skills: ${match.matchedSkills.slice(0, 5).join(', ')}`
      : '';
    return `
      <tr>
        <td style="padding:16px 0;border-bottom:1px solid #e6e8ec;">
          <div style="font-size:12px;font-weight:700;color:#7a8292;margin-bottom:4px;">#${index + 1}${match.batchMatch ? ' · Batch match' : ''}</div>
          <div style="font-size:16px;line-height:1.35;font-weight:700;color:#121826;">${escapeHtml(match.role || 'Fresher role')}</div>
          <div style="margin-top:4px;font-size:13px;color:#5b6475;">${escapeHtml(meta)}</div>
          <div style="margin-top:8px;font-size:13px;font-weight:600;color:#0f7a52;">${escapeHtml(score)}</div>
          ${skills ? `<div style="margin-top:4px;font-size:12px;line-height:1.5;color:#5b6475;">${escapeHtml(skills)}</div>` : ''}
          <div style="margin-top:12px;">
            <a href="${escapeHtml(applyUrl)}" style="display:inline-block;background:#111827;color:#ffffff;text-decoration:none;font-size:13px;font-weight:700;padding:10px 16px;border-radius:8px;">Open apply flow</a>
          </div>
        </td>
      </tr>`;
  }

  function renderNewJobRow(job, index) {
    const applyUrl = applyFlowUrl(job.jobId, { baseUrl: base, campaign: 'newly_posted_jobs' });
    const meta = [job.company, job.location].filter(Boolean).join(' · ');
    return `
      <tr>
        <td style="padding:14px 0;border-bottom:1px solid #e6e8ec;">
          <div style="font-size:15px;font-weight:700;color:#121826;">${index + 1}. ${escapeHtml(job.role || 'Fresher role')}</div>
          <div style="margin-top:4px;font-size:13px;color:#5b6475;">${escapeHtml(meta)}</div>
          <div style="margin-top:10px;">
            <a href="${escapeHtml(applyUrl)}" style="display:inline-block;background:#111827;color:#ffffff;text-decoration:none;font-size:13px;font-weight:700;padding:9px 14px;border-radius:8px;">Open apply flow</a>
          </div>
        </td>
      </tr>`;
  }

  const topRows = topMatches.map((match, index) => renderMatchRow(match, index)).join('');
  const remainingRows = remainingMatches.map((match, index) => renderMatchRow(match, topMatches.length + index)).join('');
  const hasMatches = topMatches.length > 0 || remainingMatches.length > 0;
  const noMatchMessage = digest.profileReady
    ? 'These jobs were posted by users in the latest window but did not match your profile details and graduation batch yet.'
    : 'Complete your profile and upload your resume so newly posted jobs can be matched to your profile and graduation batch.';
  const newJobsBlock = `
    <h2 style="margin:26px 0 8px;font-size:16px;line-height:1.3;color:#121826;">Newly posted jobs</h2>
    ${newJobs.length
      ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">${newJobs.map((job, index) => renderNewJobRow(job, index)).join('')}</table>`
      : '<p style="margin:0;font-size:13px;line-height:1.6;color:#5b6475;">No newly posted jobs in this window.</p>'}`;
  const matchedBlock = `
    <h2 style="margin:26px 0 8px;font-size:16px;line-height:1.3;color:#121826;">Matched jobs</h2>
    ${remainingMatches.length
      ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">${remainingRows}</table>`
      : `<p style="margin:0;font-size:13px;line-height:1.6;color:#5b6475;">${escapeHtml(hasMatches ? 'All matched jobs are listed in the top matched section below.' : noMatchMessage)}</p>`}`;
  const topMatchesBlock = `
    <h2 style="margin:28px 0 8px;font-size:17px;line-height:1.3;color:#121826;">Top matched jobs</h2>
    ${topMatches.length
      ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">${topRows}</table>`
      : '<p style="margin:0;font-size:13px;line-height:1.6;color:#5b6475;">No top matches in this window yet.</p>'}`;

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background:#f3f4f6;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#121826;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f4f6;">
    <tr>
      <td align="center" style="padding:24px 12px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:640px;background:#ffffff;border-radius:14px;border:1px solid #e6e8ec;overflow:hidden;">
          <tr>
            <td style="padding:22px 26px;background:#111827;">
              <div style="font-size:18px;font-weight:800;letter-spacing:0.08em;color:#ffffff;">HAMZOOH</div>
              <div style="margin-top:4px;font-size:12px;color:#c7ccd8;">Newly posted jobs added by users</div>
            </td>
          </tr>
          <tr>
            <td style="padding:24px 26px;">
              <p style="margin:0 0 6px;font-size:15px;line-height:1.6;">Hi ${escapeHtml(name)},</p>
              <p style="margin:0;font-size:14px;line-height:1.6;color:#3d4658;">New jobs were posted by users in the <strong>${escapeHtml(windowLabel)}</strong> ending <strong>${escapeHtml(dateLabel)}</strong>.</p>
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:20px;border-collapse:separate;border-spacing:0;">
                <tr>
                  <td width="34%" valign="top" style="padding:16px;border-radius:10px 0 0 10px;background:#f6f7f9;border:1px solid #e6e8ec;">
                    <div style="font-size:12px;text-transform:uppercase;letter-spacing:0.06em;color:#5b6475;">Newly posted jobs</div>
                    <div style="margin-top:6px;font-size:28px;font-weight:800;line-height:1.1;color:#121826;">${postedCount}</div>
                  </td>
                  <td width="33%" valign="top" style="padding:16px;background:#eef4ff;border-top:1px solid #dbe7fb;border-bottom:1px solid #dbe7fb;">
                    <div style="font-size:12px;text-transform:uppercase;letter-spacing:0.06em;color:#2457a6;">Matched for you</div>
                    <div style="margin-top:6px;font-size:28px;font-weight:800;line-height:1.1;color:#2457a6;">${matchedCount}</div>
                    <div style="margin-top:4px;font-size:11px;color:#4b6fa8;">${batchMatchCount} batch-matched</div>
                  </td>
                  <td width="33%" valign="top" style="padding:16px;border-radius:0 10px 10px 0;background:#f0faf5;border:1px solid #d8f0e4;border-left:0;">
                    <div style="font-size:12px;text-transform:uppercase;letter-spacing:0.06em;color:#0f7a52;">Top matched</div>
                    <div style="margin-top:6px;font-size:28px;font-weight:800;line-height:1.1;color:#0f7a52;">${topMatchedCount}</div>
                    <div style="margin-top:4px;font-size:11px;color:#3f7d63;">${strongMatchCount} strong (${threshold}%+)</div>
                  </td>
                </tr>
              </table>
              ${newJobsBlock}
              ${matchedBlock}
              ${topMatchesBlock}
              <div style="margin-top:24px;padding-top:18px;border-top:1px solid #e6e8ec;font-size:13px;line-height:1.7;color:#5b6475;">
                <div>Browse all fresher jobs: <a href="${escapeHtml(jobsUrl)}" style="color:#111827;font-weight:600;">Open jobs board</a></div>
                <div>Keep match scores accurate: <a href="${escapeHtml(profileUrl)}" style="color:#111827;font-weight:600;">Update profile &amp; resume</a></div>
              </div>
            </td>
          </tr>
          <tr>
            <td style="padding:16px 26px;background:#fafafa;border-top:1px solid #e6e8ec;font-size:11px;line-height:1.6;color:#7a8292;">
              You are receiving this because new jobs were added by users on Hamzooh. This mail is sent only when new user-added jobs exist in the window.
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  const textLines = [
    `Hi ${name},`,
    '',
    `Newly posted jobs (${windowLabel}) — ${dateLabel}:`,
    `- Newly posted jobs: ${postedCount}`,
    `- Matched for your profile & batch: ${matchedCount} (${batchMatchCount} batch-matched)`,
    `- Top matched: ${topMatchedCount} (${strongMatchCount} strong, ${threshold}%+)`,
    '',
  ];

  function appendMatchLines(matches, startIndex) {
    matches.forEach((match, index) => {
      const score = Number.isFinite(Number(match.score)) ? `${Math.round(Number(match.score))}% match` : 'Matched to your profile';
      const batch = match.batchMatch
        ? ` [batch match${Array.isArray(match.matchedBatchYears) && match.matchedBatchYears.length ? `: ${match.matchedBatchYears.join(', ')}` : ''}]`
        : '';
      textLines.push(`${startIndex + index + 1}. ${match.role || 'Fresher role'} — ${match.company || 'Company'}${match.location ? ` (${match.location})` : ''} — ${score}${batch}`);
      textLines.push(`   Apply in Hamzooh: ${applyFlowUrl(match.jobId, { baseUrl: base, campaign: 'newly_posted_jobs' })}`);
    });
  }

  textLines.push('Newly posted jobs:');
  if (newJobs.length) {
    newJobs.forEach((job, index) => {
      textLines.push(`${index + 1}. ${job.role || 'Fresher role'} — ${job.company || 'Company'}${job.location ? ` (${job.location})` : ''}`);
      textLines.push(`   Apply in Hamzooh: ${applyFlowUrl(job.jobId, { baseUrl: base, campaign: 'newly_posted_jobs' })}`);
    });
  } else {
    textLines.push('No newly posted jobs in this window.');
  }
  textLines.push('');
  textLines.push('Matched jobs:');
  if (remainingMatches.length) {
    appendMatchLines(remainingMatches, topMatches.length);
  } else {
    textLines.push(hasMatches
      ? 'All matched jobs are listed in the top matched section below.'
      : noMatchMessage);
  }
  textLines.push('');
  textLines.push('Top matched jobs:');
  if (topMatches.length) {
    appendMatchLines(topMatches, 0);
  } else {
    textLines.push('No top matches in this window yet.');
  }
  textLines.push('');
  textLines.push(
    `Browse all jobs: ${jobsUrl}`,
    `Update profile and resume: ${profileUrl}`,
    '',
    'You are receiving this because new jobs were added by users on Hamzooh. This mail is sent only when new user-added jobs exist in the window.',
  );

  const safeMatch = (match) => ({
    jobId: match.jobId,
    role: match.role,
    company: match.company,
    score: match.score,
    batchMatch: Boolean(match.batchMatch),
    matchedBatchYears: Array.isArray(match.matchedBatchYears) ? match.matchedBatchYears : [],
    rank: match.rank,
  });

  return {
    subject,
    text: textLines.join('\n'),
    html,
    dateLabel,
    timezone: tz,
    windowHours: hours,
    postedCount,
    matchedCount,
    topMatchedCount,
    batchMatchCount,
    strongMatchCount,
    threshold,
    topMatches: topMatches.map(safeMatch),
    remainingMatches: remainingMatches.map(safeMatch),
    newJobs,
  };
}
