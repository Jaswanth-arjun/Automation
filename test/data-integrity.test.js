import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { readJobs, writeJobs, normalizeJobLinkKey } from '../lib/jobs-store.js';

const ROOT = process.cwd();
const readJson = (file) => JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));
const isHttpUrl = (value) => {
  try {
    const url = new URL(String(value));
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
};

test('jobs.json data has unique ids and the fields the app reads', () => {
  const jobs = readJson('data/jobs.json');
  assert.ok(Array.isArray(jobs), 'data/jobs.json must be an array');
  assert.ok(jobs.length > 0, 'expected at least one stored job');

  const ids = new Set();
  const links = new Set();
  for (const job of jobs) {
    assert.ok(job && typeof job === 'object', 'every job must be an object');
    assert.ok(typeof job.id === 'string' && job.id.trim(), 'job.id is required');
    assert.equal(ids.has(job.id), false, `duplicate job id: ${job.id}`);
    ids.add(job.id);

    const role = String(job.role || job.title || '').trim();
    const company = String(job.company || '').trim();
    assert.ok(role.length >= 2, `job ${job.id} is missing role`);
    assert.ok(company.length >= 2, `job ${job.id} is missing company`);
    assert.ok(isHttpUrl(job.applyLink), `job ${job.id} has an invalid applyLink`);
    assert.ok(links.has(normalizeJobLinkKey(job.applyLink)) === false, `duplicate applyLink: ${job.applyLink}`);
    links.add(normalizeJobLinkKey(job.applyLink));
    assert.ok(typeof job.description === 'string' && job.description.trim().length >= 20, `job ${job.id} description is too short`);

    if (job.logo) assert.ok(isHttpUrl(job.logo) || String(job.logo).startsWith('/uploads/'), `job ${job.id} has an invalid logo`);
    if (job.jobDetails !== undefined) assert.ok(Array.isArray(job.jobDetails), `job ${job.id} jobDetails must be an array`);
    if (job.postedAt) assert.equal(Number.isNaN(new Date(job.postedAt).getTime()), false, `job ${job.id} postedAt is invalid`);
    if (job.source === 'auto') {
      assert.ok(job.ingestion && typeof job.ingestion === 'object', `auto job ${job.id} is missing ingestion metadata`);
      assert.ok(['published', 'pending-review'].includes(job.ingestion.status), `auto job ${job.id} has unknown status`);
    }
  }
});

test('other JSON data stores are valid and keep their top-level shape', () => {
  const expected = [
    ['data/job-sources.json', (value) => value && typeof value === 'object' && Array.isArray(value.sources)],
    ['data/candidates.json', (value) => Array.isArray(value)],
    ['data/sent_broadcasts.json', (value) => Array.isArray(value)],
    ['data/application_blueprints.json', (value) => value && typeof value === 'object'],
    ['data/answer_memory.json', (value) => Array.isArray(value) || (value && typeof value === 'object')],
    ['data/application_tasks.json', (value) => Array.isArray(value) || (value && typeof value === 'object')],
  ];
  for (const [file, validate] of expected) {
    const full = path.join(ROOT, file);
    if (!fs.existsSync(full)) continue;
    let value;
    assert.doesNotThrow(() => { value = readJson(file); }, `${file} must be valid JSON`);
    assert.equal(validate(value), true, `${file} has an unexpected top-level shape`);
  }
});

test('job store writes atomically and tolerates missing or corrupt files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hamzooh-store-'));
  const file = path.join(dir, 'jobs.json');
  const previous = process.env.JOBS_FILE;
  try {
    process.env.JOBS_FILE = file;
    assert.deepEqual(readJobs(), [], 'missing file reads as an empty list');

    const sample = [{ id: 'job-1', role: 'Intern', company: 'Acme', applyLink: 'https://acme.test/job/1' }];
    writeJobs(sample);
    assert.deepEqual(readJobs(), sample);
    assert.equal(fs.existsSync(`${file}.${process.pid}.tmp`), false, 'no temp file should remain');

    fs.writeFileSync(file, '{broken json', 'utf8');
    assert.deepEqual(readJobs(), [], 'corrupt file falls back to an empty list without throwing');
  } finally {
    if (previous === undefined) delete process.env.JOBS_FILE;
    else process.env.JOBS_FILE = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('job link normalizer stays stable for duplicate detection', () => {
  const base = normalizeJobLinkKey('https://Jobs.Lever.co/WeekdayWorks/abc?utm_source=x#apply');
  assert.equal(base, 'https://jobs.lever.co/weekdayworks/abc');
  assert.equal(normalizeJobLinkKey('not a url'), 'not a url');
  assert.equal(normalizeJobLinkKey(''), null);
});
