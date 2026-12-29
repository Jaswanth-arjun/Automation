#!/usr/bin/env node
// Lightweight static checks with no extra dependencies:
//   1. JavaScript syntax check (node --check) for every .js file in the repo.
//   2. JSON files parse and are not broken by a hand edit.
//   3. Relative imports resolve to real files.
//   4. No duplicate Express route (same method + path) is registered twice.
//   5. No circular imports in lib/.

import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';

const root = process.cwd();
const errors = [];
const stats = { checkedJs: 0, skippedJsx: 0, checkedJson: 0, checkedImports: 0, routes: 0 };

function walk(dir, exts) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', 'dist', 'build', '.git', 'temp', 'temp_scripts', 'sessions', 'uploads', '.cloud-attachments', '.chrome-data', '.chrome-data-autoapply', '.chrome-data-tracker', '.freebuff', '.opencode', 'linkdin-automation', 'github-profile', 'hc', 'hr', 'HR-Email', 'MailMind AI'].includes(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full, exts));
    else if (exts.some((ext) => entry.name.endsWith(ext))) out.push(full);
  }
  return out;
}

const rel = (file) => path.relative(root, file).replace(/\\/g, '/');

const jsFiles = [
  path.join(root, 'server.js'),
  ...walk(path.join(root, 'lib'), ['.js']),
  ...walk(path.join(root, 'backend'), ['.js']),
  ...walk(path.join(root, 'scripts'), ['.mjs', '.js']),
  ...walk(path.join(root, 'test'), ['.js']),
  ...walk(path.join(root, 'public'), ['.js']),
  ...walk(path.join(root, 'extension'), ['.js']),
  ...walk(path.join(root, 'landing-page', 'src'), ['.js']),
];

for (const file of jsFiles) {
  if (!fs.existsSync(file)) continue;
  const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  stats.checkedJs += 1;
  if (result.status !== 0) {
    errors.push(`Syntax error in ${rel(file)}:\n${(result.stderr || result.stdout || '').trim()}`);
  }
}
stats.skippedJsx = walk(path.join(root, 'landing-page', 'src'), ['.jsx']).length;

const jsonFiles = [
  'package.json',
  'landing-page/package.json',
  'extension/manifest.json',
  'data/jobs.json',
  'data/job-sources.json',
  'data/candidates.json',
  'data/sent_broadcasts.json',
  'data/application_blueprints.json',
  'public/manifest.json',
].filter((file) => fs.existsSync(path.join(root, file)));
for (const file of jsonFiles) {
  stats.checkedJson += 1;
  try {
    JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
  } catch (error) {
    errors.push(`Invalid JSON in ${file}: ${error.message}`);
  }
}

function resolveImport(fromFile, spec) {
  const base = path.resolve(path.dirname(fromFile), spec);
  const candidates = [base, `${base}.js`, `${base}.jsx`, `${base}.mjs`, path.join(base, 'index.js')];
  return candidates.find((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile()) || '';
}

const importFiles = [
  ...walk(path.join(root, 'lib'), ['.js']),
  ...walk(path.join(root, 'backend'), ['.js']),
  ...walk(path.join(root, 'landing-page', 'src'), ['.js', '.jsx']),
  ...walk(path.join(root, 'scripts'), ['.mjs', '.js']),
];
const libGraph = new Map();
for (const file of importFiles) {
  const source = fs.readFileSync(file, 'utf8');
  const graphDeps = [];
  for (const match of source.matchAll(/(?:import|export)[\s\S]*?from\s+['"](\.[^'"]+)['"]|import\s*\(\s*['"](\.[^'"]+)['"]\s*\)/g)) {
    const spec = match[1] || match[2];
    stats.checkedImports += 1;
    const resolved = resolveImport(file, spec);
    if (!resolved) {
      errors.push(`Unresolved import "${spec}" in ${rel(file)}`);
    } else if (rel(file).startsWith('lib/') || rel(file).startsWith('backend/')) {
      graphDeps.push(rel(resolved));
    }
  }
  if (rel(file).startsWith('lib/') || rel(file).startsWith('backend/')) libGraph.set(rel(file), graphDeps);
}

// Circular dependency guard for lib/.
const visitState = new Map();
const stack = [];
const reportedCycles = new Set();
function visit(node) {
  const state = visitState.get(node);
  if (state === 1) {
    const cycle = [...stack.slice(stack.indexOf(node)), node].join(' -> ');
    if (!reportedCycles.has(cycle)) {
      reportedCycles.add(cycle);
      errors.push(`Circular import in lib/: ${cycle}`);
    }
    return;
  }
  if (state === 2) return;
  visitState.set(node, 1);
  stack.push(node);
  for (const dep of libGraph.get(node) || []) {
    if (libGraph.has(dep)) visit(dep);
  }
  stack.pop();
  visitState.set(node, 2);
}
for (const node of libGraph.keys()) visit(node);

const routeSources = [
  'server.js',
  'backend/src/modules/linkedin-automation/routes/index.js',
  'backend/src/modules/jobs/routes/index.js',
  'backend/src/modules/jobs/routes/jobs.js',
  'backend/src/modules/jobs/routes/employees.js',
  'backend/src/modules/billing/routes/index.js',
  'backend/src/modules/applications/routes/index.js',
  'backend/src/modules/resume/routes/index.js',
  'backend/src/modules/mail/routes/index.js',
  'backend/src/modules/auth/routes/index.js',
  'backend/src/modules/admin/routes/index.js',
  'backend/src/modules/ai/routes/index.js',
];
for (const file of routeSources) {
  const full = path.join(root, file);
  if (!fs.existsSync(full)) continue;
  const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);
  const seen = new Map();
  lines.forEach((line, index) => {
    for (const match of line.matchAll(/app\.(get|post|put|delete|patch)\(\s*['"]([^'"]+)['"]/g)) {
      const key = `${match[1].toUpperCase()} ${match[2]}`;
      stats.routes += 1;
      if (seen.has(key)) {
        errors.push(`Duplicate route ${key} in ${file}: lines ${seen.get(key)} and ${index + 1}`);
      } else {
        seen.set(key, index + 1);
      }
    }
  });
}

if (errors.length) {
  console.error(`Lint failed with ${errors.length} problem(s):`);
  for (const error of errors) console.error(`  - ${error}`);
  process.exit(1);
}

console.log(`Lint passed: ${stats.checkedJs} JS files, ${stats.checkedJson} JSON files, ${stats.checkedImports} imports, ${stats.routes} routes, 0 duplicate routes, 0 circular lib imports.`);
console.log(`Info: ${stats.skippedJsx} JSX files were not syntax-checked (Vite build covers them).`);
