#!/usr/bin/env node
// Select and run the tests affected by a change.
//
// Usage:
//   node scripts/test-related.mjs                     # uses git status (changed + untracked)
//   node scripts/test-related.mjs lib/job-import.js   # explicit file list
//   npm run test:related -- lib/job-import.js
//
// Rules:
//   - A changed file selects every test that imports it directly or through
//     another module (transitive import closure).
//   - Shared/high-risk files (server.js, package scripts, test runner) select
//     the complete core regression suite.
//   - UI/data/extension files have explicit mappings because JSX is not part
//     of the Node import graph.
//   - An unmapped code change falls back to the full suite so a change can
//     never silently skip testing.

import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';

const root = process.cwd();
const rel = (file) => path.relative(root, file).replace(/\\/g, '/');
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.git', 'temp', 'temp_scripts', 'sessions', 'uploads', '.cloud-attachments', '.chrome-data', '.chrome-data-autoapply', '.chrome-data-tracker', '.freebuff', '.opencode', 'linkdin-automation', 'github-profile', 'hc', 'hr', 'HR-Email', 'MailMind AI']);

function walk(dir, exts) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full, exts));
    else if (exts.some((ext) => entry.name.endsWith(ext))) out.push(full);
  }
  return out;
}

function resolveImport(fromFile, spec) {
  const base = path.resolve(path.dirname(fromFile), spec);
  const candidates = [base, `${base}.js`, `${base}.jsx`, `${base}.mjs`, path.join(base, 'index.js')];
  return candidates.find((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile()) || '';
}

const codeFiles = [
  path.join(root, 'server.js'),
  ...walk(path.join(root, 'lib'), ['.js']),
  ...walk(path.join(root, 'landing-page', 'src'), ['.js', '.jsx']),
];
const testFiles = walk(path.join(root, 'test'), ['.test.js']).map(rel).sort();
const frontendTests = walk(path.join(root, 'landing-page', 'src'), ['.test.js']).map(rel).sort();
const allTests = [...testFiles, ...frontendTests];

const importsOf = new Map();
for (const file of [...codeFiles, ...allTests.map((f) => path.join(root, f))]) {
  if (!fs.existsSync(file)) continue;
  const source = fs.readFileSync(file, 'utf8');
  const deps = [];
  for (const match of source.matchAll(/(?:import|export)[\s\S]*?from\s+['"](\.[^'"]+)['"]|import\s*\(\s*['"](\.[^'"]+)['"]\s*\)|(?:require)\(\s*['"](\.[^'"]+)['"]\s*\)/g)) {
    const spec = match[1] || match[2] || match[3];
    const resolved = resolveImport(file, spec);
    if (resolved) deps.push(rel(resolved));
  }
  importsOf.set(rel(file), deps);
}

const EXPLICIT_MAP = {
  'landing-page/src/components/CompanyLogo.jsx': ['test/company-logo.test.js', 'test/company-domain.test.js'],
  'landing-page/src/lib/companyLogo.js': ['test/company-logo.test.js', 'test/company-domain.test.js'],
  'landing-page/src/lib/jobIdentity.js': ['test/job-import.test.js', 'test/company-domain.test.js'],
  'landing-page/src/lib/atsScore.js': ['test/ats-score.test.js', 'test/job-analysis.test.js'],
  'landing-page/src/lib/referralEmail.js': ['test/referral-email.test.js'],
  'data/jobs.json': ['test/data-integrity.test.js'],
  'data/job-sources.json': ['test/data-integrity.test.js', 'test/job-automation.test.js'],
  'data/company-logos.json': ['test/data-integrity.test.js'],
  'extension': ['test/filler-browser.test.js'],
  'public/mock-apply-form.html': ['test/filler-browser.test.js'],
  'public/mock-apply-form-2.html': ['test/filler-browser.test.js'],
  'public/mock-apply-google.html': ['test/filler-browser.test.js'],
  'public/mock-apply-mdc.html': ['test/filler-browser.test.js'],
  'public/mock-apply-workday.html': ['test/filler-browser.test.js'],
  'public/mock-google-signin.html': ['test/filler-browser.test.js'],
  'public/mock-job-with-anchor-apply.html': ['test/filler-browser.test.js'],
};
const SHARED_TRIGGERS = new Set(['package.json', 'landing-page/package.json', 'scripts/run-tests.mjs', 'scripts/lint.mjs']);
const UI_PREFIXES = ['landing-page/src/pages/', 'landing-page/src/components/', 'landing-page/src/App.jsx', 'landing-page/src/main.jsx'];

let changed;
const explicit = process.argv.slice(2).filter((arg) => !arg.startsWith('--'));
if (explicit.length) {
  changed = explicit.map((file) => rel(path.resolve(root, file)));
} else {
  const status = spawnSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' });
  if (status.status !== 0) {
    console.error('Could not read git status. Pass file paths explicitly.');
    process.exit(2);
  }
  changed = status.stdout.split(/\r?\n/).filter(Boolean).map((line) => {
    const raw = line.slice(3).trim();
    return rel(path.resolve(root, raw.includes(' -> ') ? raw.split(' -> ').pop() : raw.replace(/^"|"$/g, '')));
  });
}

if (!changed.length) {
  console.log('No changed files found. Nothing to run.');
  process.exit(0);
}

console.log('Changed files:');
for (const file of changed) console.log(`  - ${file}`);

const selected = new Set();
let runFull = false;

function closureOf(testFile) {
  const seen = new Set();
  const queue = [testFile];
  while (queue.length) {
    const file = queue.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    for (const dep of importsOf.get(file) || []) {
      if (!seen.has(dep)) queue.push(dep);
    }
  }
  return seen;
}

for (const file of changed) {
  if (SHARED_TRIGGERS.has(file) || file === 'server.js') {
    runFull = true;
    continue;
  }
  if (file.startsWith('docs/') || file === 'README.md' || file.startsWith('.github/')) continue;
  if (EXPLICIT_MAP[file]) {
    for (const test of EXPLICIT_MAP[file]) selected.add(test);
    continue;
  }
  const prefixMatch = Object.keys(EXPLICIT_MAP).find((key) => file.startsWith(key.endsWith('/') ? key : `${key}/`));
  if (prefixMatch) {
    for (const test of EXPLICIT_MAP[prefixMatch]) selected.add(test);
    continue;
  }
  let matched = false;
  for (const testFile of allTests) {
    if (testFile === file || closureOf(testFile).has(file)) {
      selected.add(testFile);
      matched = true;
    }
  }
  if (!matched) {
    if (UI_PREFIXES.some((prefix) => file.startsWith(prefix))) {
      for (const testFile of frontendTests) selected.add(testFile);
      console.warn(`No direct test for ${file}; running frontend tests and noting manual UI check.`);
    } else if (file.startsWith('lib/') || file.startsWith('landing-page/src/') || file.startsWith('extension/') || file.startsWith('scripts/') || file.startsWith('data/')) {
      console.warn(`No mapped test for ${file}; falling back to the full regression suite.`);
      runFull = true;
      break;
    }
  }
}

if (runFull) {
  console.log('Shared/high-impact change detected: running full regression suite.');
  const result = spawnSync(process.execPath, ['scripts/run-tests.mjs', 'regression'], { cwd: root, stdio: 'inherit' });
  process.exit(result.status ?? 1);
}

const selectedList = [...selected].filter((file) => fs.existsSync(path.join(root, file))).sort();
if (!selectedList.length) {
  console.log('No tests are mapped to these changes.');
  process.exit(0);
}
console.log('Running related tests:');
for (const file of selectedList) console.log(`  - ${file}`);
const result = spawnSync(process.execPath, ['--test', ...selectedList], { cwd: root, stdio: 'inherit' });
process.exit(result.status ?? 1);
