#!/usr/bin/env node
// Central test runner. Keeps every test file discoverable instead of relying on
// a hand-maintained list in package.json.
//
// Usage:
//   node scripts/run-tests.mjs            # all non-browser tests (full regression)
//   node scripts/run-tests.mjs regression # same as above
//   node scripts/run-tests.mjs unit       # pure/unit tests + frontend pure tests
//   node scripts/run-tests.mjs integration# module + route integration tests
//   node scripts/run-tests.mjs frontend   # landing-page pure tests
//   node scripts/run-tests.mjs api        # API smoke tests (spawns the server)
//   node scripts/run-tests.mjs e2e        # browser end-to-end tests (skips without Chrome)

import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';

const root = process.cwd();

function walkTestFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (['node_modules', 'dist', 'build', '.git'].includes(entry.name)) continue;
      out.push(...walkTestFiles(full));
    } else if (entry.name.endsWith('.test.js')) {
      out.push(path.relative(root, full).replace(/\\/g, '/'));
    }
  }
  return out;
}

const backendTests = walkTestFiles(path.join(root, 'test')).sort();
const frontendTests = walkTestFiles(path.join(root, 'landing-page', 'src')).sort();
const E2E = new Set(['test/filler-browser.test.js']);
const API = new Set(['test/api-smoke.test.js']);
// Tests that exercise multiple modules, routes, or feeds.
const INTEGRATION = new Set([
  'test/rag-assistant-engine.test.js',
  'test/two-stage-campaign.test.js',
  'test/auto-apply-autonomous.test.js',
  'test/apply-safety.test.js',
  'test/employee-directory.test.js',
  'test/job-automation.test.js',
  'test/job-discovery.test.js',
  'test/company-import.test.js',
  'test/background-jobs.test.js',
  'test/robots-rules.test.js',
  'test/linkedin-company-domains.test.js',
  'test/linkedin-session-guard.test.js',
  'test/campaign-attention.test.js',
]);

const mode = String(process.argv[2] || 'all').toLowerCase();
let files;
switch (mode) {
  case 'all':
  case 'regression':
    files = [...backendTests.filter((f) => !E2E.has(f)), ...frontendTests];
    break;
  case 'unit':
    files = [
      ...backendTests.filter((f) => !E2E.has(f) && !API.has(f) && !INTEGRATION.has(f)),
      ...frontendTests,
    ];
    break;
  case 'integration':
    files = backendTests.filter((f) => INTEGRATION.has(f));
    break;
  case 'frontend':
    files = frontendTests;
    break;
  case 'api':
    files = backendTests.filter((f) => API.has(f));
    break;
  case 'e2e':
    files = backendTests.filter((f) => E2E.has(f));
    break;
  default:
    console.error(`Unknown test mode: ${mode}`);
    process.exit(2);
}

if (!files.length) {
  console.log(`No test files selected for mode "${mode}".`);
  process.exit(0);
}

console.log(`Running ${files.length} test file(s) [${mode}]:`);
for (const file of files) console.log(`  - ${file}`);
const result = spawnSync(process.execPath, ['--test', ...files], {
  cwd: root,
  stdio: 'inherit',
  env: process.env,
});
if (result.error) {
  console.error('Could not start test runner:', result.error.message);
  process.exit(1);
}
process.exit(result.status ?? 1);
