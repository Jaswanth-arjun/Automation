import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';

const ROOT = process.cwd();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

test('server boots with isolated job data and preserves API contracts', { timeout: 60000 }, async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hamzooh-api-'));
  const jobsFile = path.join(tempDir, 'jobs.json');
  const fixture = [{
    id: 'api-smoke-job-1',
    logo: 'https://logos.hunter.io/example.com',
    role: 'Software Engineer Intern',
    company: 'Example Co',
    filters: { experience: 'Freshers', workMode: 'Remote', location: 'India' },
    mustHaveSkills: ['JavaScript'],
    goodToHaveSkills: [],
    applyLink: 'https://example.com/jobs/intern',
    description: 'Responsibilities\n• Build web features.\n\nQualifications\n• Final year students.',
    jobDetails: [],
    sourceUrl: 'https://example.com/jobs/intern',
    postedAt: '2026-12-20T00:00:00.000Z',
    source: 'admin',
  }];
  const originalJobs = JSON.stringify(fixture, null, 2);
  fs.writeFileSync(jobsFile, originalJobs, 'utf8');

  const port = await freePort();
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      JOBS_FILE: jobsFile,
      HAMZOOH_TEST_MODE: 'true',
      HAMZOOH_SKIP_DOTENV: 'true',
      JOB_SCHEDULER_ENABLED: 'false',
      JOB_FEED_SCHEDULER_ENABLED: 'false',
      JOB_DIGEST_ENABLED: 'false',
      AUTO_SYNC_ENABLED: 'false',
      MONGODB_URI: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (chunk) => { logs += chunk.toString(); });
  child.stderr.on('data', (chunk) => { logs += chunk.toString(); });
  let exited = false;
  child.on('exit', () => { exited = true; });

  const cleanup = async () => {
    if (!exited) {
      child.kill();
      for (let i = 0; i < 30 && !exited; i += 1) await sleep(100);
      if (!exited) child.kill('SIGKILL');
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  };

  try {
    // Wait for the server to print its actual port (it retries when a port is busy).
    let base = '';
    for (let i = 0; i < 80 && !base; i += 1) {
      const match = logs.match(/localhost:(\d+)/);
      if (match) base = `http://127.0.0.1:${match[1]}`;
      else if (exited) break;
      else await sleep(250);
    }
    if (!base) {
      t.diagnostic(logs.slice(0, 2000));
      assert.fail('Server did not start in time.');
    }
    // Wait until /api/status answers.
    let ready = false;
    for (let i = 0; i < 60 && !ready; i += 1) {
      try {
        const res = await fetch(`${base}/api/status`, { signal: AbortSignal.timeout(2000) });
        if (res.status === 200) ready = true;
      } catch { /* keep polling */ }
      if (!ready) await sleep(250);
    }
    assert.equal(ready, true, `Server did not become ready. Logs:\n${logs.slice(0, 2000)}`);

    // 1) Core read endpoints keep their response shape.
    const statusRes = await fetch(`${base}/api/status`);
    assert.equal(statusRes.status, 200);
    const status = await statusRes.json();
    assert.ok(status && typeof status === 'object');
    for (const key of ['status', 'progress', 'stats', 'analytics']) assert.ok(key in status, `missing status.${key}`);

    const jobsRes = await fetch(`${base}/api/jobs`);
    assert.equal(jobsRes.status, 200);
    assert.match(jobsRes.headers.get('content-type') || '', /application\/json/);
    const jobs = await jobsRes.json();
    assert.ok(Array.isArray(jobs));
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].id, fixture[0].id);
    assert.equal(jobs[0].role, fixture[0].role);
    assert.equal(jobs[0].company, fixture[0].company);

    // 2) Validation errors are JSON and do not mutate job data.
    const badJob = await fetch(`${base}/api/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(badJob.status, 400);
    assert.match((await badJob.json()).error, /required/i);
    assert.equal(fs.readFileSync(jobsFile, 'utf8'), originalJobs, 'invalid POST /api/jobs must not write data');

    const badImport = await fetch(`${base}/api/jobs/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'not-a-url' }),
    });
    assert.equal(badImport.status, 400);
    assert.match((await badImport.json()).error, /https:\/\//i);

    const privateImport = await fetch(`${base}/api/jobs/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'http://127.0.0.1:4599/private' }),
    });
    assert.equal(privateImport.status, 400, 'private/local URLs must be rejected');

    const linkedInListing = await fetch(`${base}/api/jobs/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://www.linkedin.com/jobs/' }),
    });
    assert.equal(linkedInListing.status, 422);

    // 3) Logo resolver returns a stable empty contract without network when no company is given.
    const logoRes = await fetch(`${base}/api/company-logo?company=`);
    assert.equal(logoRes.status, 200);
    assert.deepEqual(await logoRes.json(), { domain: '', logo: '', sources: [] });

    // 4) AI model status endpoint keeps its public shape (no secrets).
    const aiRes = await fetch(`${base}/api/ai/models`);
    assert.equal(aiRes.status, 200);
    const ai = await aiRes.json();
    assert.equal(ai.ok, true);
    assert.ok(ai.config && typeof ai.config === 'object');

    // 5) Admin routes stay protected.
    const adminRes = await fetch(`${base}/api/admin/job-feed/status`);
    assert.equal(adminRes.status, 401);
    const adminBody = await adminRes.json();
    assert.equal(adminBody.code, 'ADMIN_REQUIRED');

    // 6) Unknown API routes return JSON (never an HTML error page).
    const missing = await fetch(`${base}/api/this-route-does-not-exist`);
    assert.equal(missing.status, 404);
    assert.match(missing.headers.get('content-type') || '', /application\/json/);
    assert.match((await missing.json()).error, /not found/i);

    // 7) The served web app shell is reachable.
    const home = await fetch(`${base}/`);
    assert.equal(home.status, 200);
    assert.match(home.headers.get('content-type') || '', /text\/html/);
    assert.match(await home.text(), /<html/i);

    // 8) None of the read-only/validation calls touched the job store.
    assert.equal(fs.readFileSync(jobsFile, 'utf8'), originalJobs);
  } finally {
    await cleanup();
  }
});
