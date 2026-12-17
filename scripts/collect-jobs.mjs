#!/usr/bin/env node
import '../lib/env.js';
import { runCollection, getFeedStatus } from '../lib/job-feed/collector.js';

function parseArgs(argv) {
  const opts = { dryRun: false, json: false, strict: false, sourceFilter: '', providers: '', limit: 0, concurrency: 4 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run' || arg === '-n') opts.dryRun = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--strict') opts.strict = true;
    else if (arg === '--sources' || arg === '--source') opts.sourceFilter = argv[++i] || '';
    else if (arg.startsWith('--sources=')) opts.sourceFilter = arg.slice('--sources='.length);
    else if (arg === '--providers') opts.providers = argv[++i] || '';
    else if (arg.startsWith('--providers=')) opts.providers = arg.slice('--providers='.length);
    else if (arg === '--limit') opts.limit = Number(argv[++i]) || 0;
    else if (arg.startsWith('--limit=')) opts.limit = Number(arg.slice('--limit='.length)) || 0;
    else if (arg === '--concurrency') opts.concurrency = Number(argv[++i]) || 4;
    else if (arg.startsWith('--concurrency=')) opts.concurrency = Number(arg.slice('--concurrency='.length)) || 4;
    else if (arg === '--help' || arg === '-h') opts.help = true;
  }
  return opts;
}

const HELP = `Usage: node scripts/collect-jobs.mjs [options]

Runs the automatic fresher-job collection from public ATS boards.
  --dry-run, -n          Fetch and merge in memory; do not write data/jobs.json or review queue
  --sources a,b,c        Only these source ids/tokens (e.g. greenhouse:groww,ashby:certa)
  --providers list       Only these providers (greenhouse,lever,ashby,smartrecruiters)
  --limit N              At most N sources from the registry
  --concurrency N        Parallel source fetches (default 4)
  --json                 Print the full JSON summary
  --strict               Exit non-zero when any selected source failed
  --help, -h             Show this help

Jobs are written to data/jobs.json and review items to data/job-feed/review-queue.json.
`;

const opts = parseArgs(process.argv.slice(2));
if (opts.help) {
  console.log(HELP);
  process.exit(0);
}

const status = getFeedStatus();
if (!opts.json) {
  console.log(`Job feed: ${status.sources.enabled} enabled sources (${Object.entries(status.sources.byProvider).map(([k, v]) => `${k}:${v}`).join(', ')}), ${status.jobs.total} jobs (${status.jobs.auto} auto), ${status.review.pending} pending review.`);
  if (opts.dryRun) console.log('Dry run — no files will be changed.');
}

const summary = await runCollection({
  dryRun: opts.dryRun,
  sourceFilter: opts.sourceFilter,
  providers: opts.providers,
  limit: opts.limit,
  concurrency: opts.concurrency,
});

if (opts.json) {
  console.log(JSON.stringify(summary, null, 2));
} else if (summary.skipped) {
  console.log(`Skipped: ${summary.reason}`);
} else {
  const t = summary.totals || {};
  console.log(`\nRun ${summary.dryRun ? '(dry run) ' : ''}finished in ${Math.round((summary.durationMs || 0) / 1000)}s`);
  console.log(`Sources: ${summary.selectedSources} selected, ${t.sourcesRun || 0} ok, ${t.sourcesFailed || 0} failed`);
  console.log(`Fetched ${t.fetched || 0} postings → ${t.eligible || 0} India/remote, ${t.published || 0} auto-published, ${t.queued || 0} queued for review, ${t.duplicates || 0} duplicates`);
  console.log(`Skipped: ${t.skippedLocation || 0} location, ${t.skippedFresher || 0} not fresher, ${t.skippedLink || 0} invalid link`);
  console.log(`Expired ${t.expired || 0} auto jobs after missed runs; ${t.jobsTotal || 0} total jobs now, ${t.pendingReview || 0} pending review`);
  const failed = (summary.sources || []).filter((source) => !source.ok);
  if (failed.length) {
    console.log('\nFailed sources:');
    for (const source of failed.slice(0, 25)) console.log(`  - ${source.id}: ${source.error}`);
    if (failed.length > 25) console.log(`  ... and ${failed.length - 25} more`);
  }
}

if (opts.strict && ((summary.totals?.sourcesFailed || 0) > 0 || !summary.ok)) process.exit(1);
