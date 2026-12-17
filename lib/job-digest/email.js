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

export function applyFlowUrl(jobId, { baseUrl = '', dayKey = '' } = {}) {
  const base = appBaseUrl(baseUrl);
  const params = new URLSearchParams({
    utm_source: 'job_digest',
    utm_medium: 'email',
    utm_campaign: 'daily_fresher_digest',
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

export function buildDigestEmail({
  user = {},
  profile = {},
  digest = {},
  now = new Date(),
  baseUrl = '',
  timezone = '',
} = {}) {
  const base = appBaseUrl(baseUrl);
  const tz = digest.timezone || timezone || process.env.JOB_DIGEST_TIMEZONE || 'Asia/Kolkata';
  const dayKey = digest.dayKey || '';
  const dateLabel = dateLabelFor(now, tz);
  const name = firstName(profile, user);
  const postedTodayCount = Number(digest.postedTodayCount) || 0;
  const strongMatchCount = Number(digest.strongMatchCount) || 0;
  const threshold = Number(digest.threshold) || 70;
  const topMatches = Array.isArray(digest.topMatches) ? digest.topMatches.slice(0, 5) : [];
  const jobsUrl = `${base}/dashboard/jobs?utm_source=job_digest&utm_medium=email&utm_campaign=daily_fresher_digest`;
  const profileUrl = `${base}/dashboard/profile?utm_source=job_digest&utm_medium=email&utm_campaign=daily_fresher_digest`;
  const dashboardUrl = `${base}/dashboard?utm_source=job_digest&utm_medium=email&utm_campaign=daily_fresher_digest`;

  const subject = postedTodayCount || strongMatchCount
    ? `Daily fresher digest: ${postedTodayCount} ${plural(postedTodayCount, 'job')} today, ${strongMatchCount} strong ${plural(strongMatchCount, 'match', 'matches')}`
    : `Daily fresher digest for ${dateLabel}`;

  const matchRows = topMatches.map((match) => {
    const applyUrl = applyFlowUrl(match.jobId, { baseUrl: base, dayKey });
    const score = Number.isFinite(Number(match.score)) ? `${Math.round(Number(match.score))}% match` : 'Strong match';
    const meta = [match.company, match.location].filter(Boolean).join(' · ');
    const skills = Array.isArray(match.matchedSkills) && match.matchedSkills.length
      ? `Matched skills: ${match.matchedSkills.slice(0, 5).join(', ')}`
      : '';
    return `
      <tr>
        <td style="padding:16px 0;border-bottom:1px solid #e6e8ec;">
          <div style="font-size:16px;line-height:1.35;font-weight:700;color:#121826;">${escapeHtml(match.role || 'Fresher role')}</div>
          <div style="margin-top:4px;font-size:13px;color:#5b6475;">${escapeHtml(meta)}</div>
          <div style="margin-top:8px;font-size:13px;font-weight:600;color:#0f7a52;">${escapeHtml(score)}</div>
          ${skills ? `<div style="margin-top:4px;font-size:12px;line-height:1.5;color:#5b6475;">${escapeHtml(skills)}</div>` : ''}
          <div style="margin-top:12px;">
            <a href="${escapeHtml(applyUrl)}" style="display:inline-block;background:#111827;color:#ffffff;text-decoration:none;font-size:13px;font-weight:700;padding:10px 16px;border-radius:8px;">Open apply flow</a>
          </div>
        </td>
      </tr>`;
  }).join('');

  const matchesBlock = topMatches.length
    ? `
      <h2 style="margin:28px 0 8px;font-size:17px;line-height:1.3;color:#121826;">Top matches for you</h2>
      <p style="margin:0 0 8px;font-size:13px;line-height:1.6;color:#5b6475;">Scored ${threshold}% or higher against your profile and active resume.</p>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">${matchRows}</table>`
    : `
      <div style="margin-top:24px;padding:16px 18px;border-radius:10px;background:#f6f7f9;border:1px solid #e6e8ec;">
        <div style="font-size:14px;font-weight:700;color:#121826;">No strong matches among today's jobs yet</div>
        <p style="margin:6px 0 0;font-size:13px;line-height:1.6;color:#5b6475;">
          ${digest.profileReady
            ? 'Jobs posted today did not cross your strong-match threshold. New fresher roles are collected every day.'
            : 'Complete your profile and upload your resume so tomorrow\'s digest can rank roles for you.'}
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
              <div style="margin-top:4px;font-size:12px;color:#c7ccd8;">Daily fresher jobs digest</div>
            </td>
          </tr>
          <tr>
            <td style="padding:24px 26px;">
              <p style="margin:0 0 6px;font-size:15px;line-height:1.6;">Hi ${escapeHtml(name)},</p>
              <p style="margin:0;font-size:14px;line-height:1.6;color:#3d4658;">Here is your fresher jobs digest for <strong>${escapeHtml(dateLabel)}</strong>.</p>

              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:20px;border-collapse:separate;border-spacing:0;">
                <tr>
                  <td width="50%" valign="top" style="padding:16px;border-radius:10px 0 0 10px;background:#f6f7f9;border:1px solid #e6e8ec;">
                    <div style="font-size:12px;text-transform:uppercase;letter-spacing:0.06em;color:#5b6475;">Jobs posted today</div>
                    <div style="margin-top:6px;font-size:28px;font-weight:800;line-height:1.1;color:#121826;">${postedTodayCount}</div>
                  </td>
                  <td width="50%" valign="top" style="padding:16px;border-radius:0 10px 10px 0;background:#f0faf5;border:1px solid #d8f0e4;border-left:0;">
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
              You are receiving this because you signed in to Hamzooh. Match scores use the profile and active resume saved in your account.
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
    `Your Hamzooh fresher jobs digest for ${dateLabel}:`,
    `- Jobs posted today: ${postedTodayCount}`,
    `- Strong matches (${threshold}%+): ${strongMatchCount}`,
    '',
  ];
  if (topMatches.length) {
    textLines.push('Top matches for you:');
    topMatches.forEach((match, index) => {
      const score = Number.isFinite(Number(match.score)) ? `${Math.round(Number(match.score))}% match` : 'Strong match';
      textLines.push(`${index + 1}. ${match.role || 'Fresher role'} — ${match.company || 'Company'}${match.location ? ` (${match.location})` : ''} — ${score}`);
      textLines.push(`   Apply in Hamzooh: ${applyFlowUrl(match.jobId, { baseUrl: base, dayKey })}`);
    });
    textLines.push('');
  } else {
    textLines.push(
      digest.profileReady
        ? "No jobs posted today crossed your strong-match threshold. New fresher roles are collected every day."
        : "No strong matches yet. Complete your profile and upload your resume so the next digest can rank roles for you.",
    );
    textLines.push('');
  }
  textLines.push(
    `Browse all jobs: ${jobsUrl}`,
    `Update profile and resume: ${profileUrl}`,
    `Open dashboard: ${dashboardUrl}`,
    '',
    'You are receiving this because you signed in to Hamzooh. Match scores use the profile and active resume saved in your account.',
  );

  const safeTopMatches = topMatches.map((match) => ({
    jobId: match.jobId,
    role: match.role,
    company: match.company,
    score: match.score,
  }));

  return {
    subject,
    text: textLines.join('\n'),
    html,
    dateLabel,
    dayKey,
    timezone: tz,
    postedTodayCount,
    strongMatchCount,
    threshold,
    topMatches: safeTopMatches,
  };
}
