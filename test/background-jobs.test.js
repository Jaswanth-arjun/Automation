import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hamzooh-bg-jobs-'));
const feedDir = path.join(tmpRoot, 'job-feed');
const jobsFile = path.join(tmpRoot, 'jobs.json');
const sourcesFile = path.join(tmpRoot, 'job-sources.json');
const employeesFile = path.join(tmpRoot, 'employees.json');

Object.assign(process.env, {
  JOB_FEED_DIR: feedDir,
  JOBS_FILE: jobsFile,
  JOB_SOURCES_FILE: sourcesFile,
  EMPLOYEES_FILE: employeesFile,
  ADMIN_API_KEY: 'test-admin-key',
  JOB_DISCOVERY_PIPELINE_ENABLED: 'true',
  JOB_ATS_STAGE_ENABLED: 'false',
});
delete process.env.ADMIN_DEV_BYPASS;

const bg = await import('../lib/job-feed/background-jobs.js');
const routes = await import('../lib/job-automation-routes.js');

async function waitUntil(label, predicate, timeoutMs = 3000) {
  const started = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

test('startBackgroundJob runs work in the background and rejects duplicates', async () => {
  bg.resetBackgroundJobs();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const started = bg.startBackgroundJob('unit', 'Unit job', async () => {
    await gate;
    return { ok: true, value: 42 };
  });
  assert.equal(started.ok, true);
  assert.equal(started.started, true);
  assert.equal(started.job.running, true);
  assert.equal(started.job.key, 'unit');
  assert.equal(bg.isBackgroundJobRunning('unit'), true);

  const duplicate = bg.startBackgroundJob('unit', 'Unit job', async () => ({ ok: true }));
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.conflict, true);
  assert.equal(duplicate.running, true);

  release();
  await waitUntil('unit job to finish', () => !bg.isBackgroundJobRunning('unit'));
  const done = bg.getBackgroundJob('unit');
  assert.equal(done.running, false);
  assert.equal(done.ok, true);
  assert.deepEqual(done.result, { ok: true, value: 42 });
  assert.equal(typeof done.durationMs, 'number');

  const list = bg.listBackgroundJobs();
  assert.equal(list.length, 1);
  assert.equal('result' in list[0], false);
  assert.equal(bg.getBackgroundJob('missing'), null);
});

test('background job failures are captured instead of thrown', async () => {
  bg.resetBackgroundJobs();
  const started = bg.startBackgroundJob('bad', 'Bad job', async () => {
    throw new Error('boom');
  });
  assert.equal(started.ok, true);
  await waitUntil('bad job to fail', () => !bg.isBackgroundJobRunning('bad'));
  const job = bg.getBackgroundJob('bad');
  assert.equal(job.running, false);
  assert.equal(job.ok, false);
  assert.match(job.error, /boom/);
});

test('structured failures keep their status and payload for polling', async () => {
  bg.resetBackgroundJobs();
  const started = bg.startBackgroundJob('structured', 'Structured job', async () => ({
    ok: false,
    status: 400,
    payload: { error: 'Provide the candidate resume text for this tailoring request.' },
  }));
  assert.equal(started.ok, true);
  await waitUntil('structured job to finish', () => !bg.isBackgroundJobRunning('structured'));
  const job = bg.getBackgroundJob('structured');
  assert.equal(job.running, false);
  assert.equal(job.ok, false);
  assert.equal(job.result.status, 400);
  assert.match(job.result.payload.error, /candidate resume text/i);
});

test('background jobs expose progress updates while running', async () => {
  bg.resetBackgroundJobs();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const started = bg.startBackgroundJob('progress', 'Progress job', async () => {
    await gate;
    return { ok: true };
  });
  assert.equal(started.ok, true);
  assert.equal(started.job.progress, null);
  const updated = bg.updateBackgroundJob('progress', { stage: 'Writing tailored resume', percent: 20 });
  assert.equal(updated.progress.stage, 'Writing tailored resume');
  assert.equal(updated.progress.percent, 20);
  assert.equal(bg.getBackgroundJob('progress').progress.stage, 'Writing tailored resume');
  // Updates after the job finishes are ignored.
  release();
  await waitUntil('progress job to finish', () => !bg.isBackgroundJobRunning('progress'));
  assert.equal(bg.updateBackgroundJob('progress', { stage: 'Late', percent: 99 }), null);
});

test('pipeline admin route answers immediately and exposes pollable job status', async () => {
  bg.resetBackgroundJobs();
  fs.rmSync(feedDir, { recursive: true, force: true });
  fs.mkdirSync(feedDir, { recursive: true });
  fs.writeFileSync(jobsFile, '[]');
  fs.writeFileSync(sourcesFile, JSON.stringify({ version: 1, sources: [] }));
  fs.writeFileSync(employeesFile, '[]');

  const app = express();
  app.use(express.json({ limit: '15mb' }));
  routes.registerJobAutomationRoutes(app);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { 'x-admin-key': 'test-admin-key', 'content-type': 'application/json' };
  try {
    const unauth = await fetch(`${base}/api/admin/job-feed/jobs/pipeline`);
    assert.equal(unauth.status, 401);
    const unauthStart = await fetch(`${base}/api/admin/job-feed/pipeline/run`, { method: 'POST' });
    assert.equal(unauthStart.status, 401);

    const startedRes = await fetch(`${base}/api/admin/job-feed/pipeline/run`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ dryRun: true }),
    });
    assert.equal(startedRes.status, 202);
    const started = await startedRes.json();
    assert.equal(started.ok, true);
    assert.equal(started.started, true);
    assert.equal(started.job.key, 'pipeline');
    assert.equal(started.job.running, true);

    let job = null;
    for (let i = 0; i < 150; i += 1) {
      const res = await fetch(`${base}/api/admin/job-feed/jobs/pipeline`, { headers });
      assert.equal(res.status, 200);
      job = (await res.json()).job;
      if (!job.running) break;
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    assert.equal(job.running, false);
    assert.equal(job.ok, true);
    assert.ok(job.result && Array.isArray(job.result.stages));
    assert.ok(job.result.stages.some((stage) => stage.stage === 'health'));
    assert.ok(job.result.stages.some((stage) => stage.stage === 'ats-collection' && stage.skipped));

    const list = await (await fetch(`${base}/api/admin/job-feed/jobs`, { headers })).json();
    assert.equal(list.ok, true);
    const listed = list.jobs.find((entry) => entry.key === 'pipeline');
    assert.ok(listed);
    assert.equal(listed.running, false);
    assert.equal('result' in listed, false);

    const unknown = await fetch(`${base}/api/admin/job-feed/jobs/does-not-exist`, { headers });
    assert.equal(unknown.status, 404);

    const overview = await (await fetch(`${base}/api/admin/job-feed/discovery`, { headers })).json();
    assert.equal(overview.ok, true);
    assert.ok(Array.isArray(overview.jobs));
    assert.ok(overview.jobs.some((entry) => entry.key === 'pipeline'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
