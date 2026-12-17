#!/usr/bin/env node
import '../lib/env.js';
import { runDailyDigests, getDigestStatus } from '../lib/job-digest/service.js';

function parseArgs(argv) {
  const opts = { dryRun: false, force: false, json: false, includeHtml: false, userId: '', threshold: undefined, topN: 5 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run' || arg === '-n') opts.dryRun = true;
    else if (arg === '--force' || arg === '-f') opts.force = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--html') opts.includeHtml = true;
    else if (arg === '--user') opts.userId = argv[++i] || '';
    else if (arg.startsWith('--user=')) opts.userId = arg.slice('--user='.length);
    else if (arg === '--threshold') opts.threshold = argv[++i];
    else if (arg.startsWith('--threshold=')) opts.threshold = arg.slice('--threshold='.length);
    else if (arg === '--top') opts.topN = Number(argv[++i]) || 5;
    else if (arg.startsWith('--top=')) opts.topN = Number(arg.slice('--top='.length)) || 5;
    else if (arg === '--help' || arg === '-h') opts.help = true;
  }
  return opts;
}

const HELP = `Usage: node scripts/send-job-digests.mjs [options]

Sends each signed-in user their daily fresher jobs digest (idempotent per user per local day).
  --dry-run, -n       Preview counts and top matches without sending or recording
  --force, -f         Resend even if today's digest was already sent (also bypasses retry cooldown)
  --user ID           Only this account id
  --threshold N       Strong-match threshold percentage (default 70 or JOB_DIGEST_STRONG_MATCH_SCORE)
  --top N             Number of top matches in the email (default 5, max 10)
  --json              Print the full JSON summary
  --html              Include rendered HTML in JSON output (with --dry-run)
  --help, -h          Show this help

Requires SMTP: COMPANY_MAIL_PASS (company SMTP) or GMAIL_USER + GMAIL_APP_PASS.
The digest uses each user's profile/resume synced from the dashboard.
`;

const opts = parseArgs(process.argv.slice(2));
if (opts.help) {
  console.log(HELP);
  process.exit(0);
}

const status = getDigestStatus();
if (!opts.json) {
  console.log(`Daily digest: ${status.users} users, ${status.profilesSynced} synced profiles, threshold ${status.threshold}%, timezone ${status.timezone}, send hour ${status.hour}:00`);
  console.log(`SMTP: ${status.smtp.configured ? `${status.smtp.provider} (${status.smtp.fromEmail})` : 'NOT CONFIGURED'}`);
  if (opts.dryRun) console.log('Dry run — no emails will be sent and no send records changed.');
}

const summary = await runDailyDigests({
  dryRun: opts.dryRun,
  send: !opts.dryRun,
  force: opts.force,
  respectHour: false,
  userIds: opts.userId ? [opts.userId] : null,
  threshold: opts.threshold,
  topN: opts.topN,
  includeHtml: opts.includeHtml && opts.dryRun,
});

if (opts.json) {
  console.log(JSON.stringify(summary, null, 2));
} else if (!summary.ok && summary.code === 'SMTP_NOT_CONFIGURED') {
  console.error(summary.error);
} else {
  console.log(`\nDigest ${summary.dryRun ? '(preview) ' : ''}for ${summary.dateKey || 'today'}: ${summary.sent} sent, ${summary.skipped} skipped, ${summary.failed} failed (${summary.processed} processed)`);
  for (const result of summary.results || []) {
    if (result.status === 'preview') {
      console.log(`\n[preview] ${result.email} — ${result.subject}`);
      console.log(`  jobs today: ${result.postedTodayCount}, strong matches: ${result.strongMatchCount}${result.alreadySent ? ' (already sent today)' : ''}`);
      for (const match of result.topMatches || []) {
        console.log(`  - ${match.score ?? '?'}% ${match.role} @ ${match.company}: ${match.applyUrl}`);
      }
    } else if (result.status === 'failed') {
      console.log(`[failed] ${result.email}: ${result.error}`);
    } else if (result.status === 'sent') {
      console.log(`[sent] ${result.email} — ${result.subject}`);
    } else if (result.status === 'skipped' && result.reason !== 'before-send-hour' && result.reason !== 'already-sent') {
      console.log(`[skipped] ${result.email}: ${result.reason}`);
    }
  }
}

if (!summary.ok && !opts.dryRun) process.exit(summary.code === 'SMTP_NOT_CONFIGURED' ? 2 : 1);
