import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

/* ------------------------------------------------------------------ */
/* Isolated runtime directories + deterministic env                    */
/* ------------------------------------------------------------------ */

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hamzooh-job-automation-'));
const jobsFile = path.join(tmpRoot, 'jobs.json');
const feedDir = path.join(tmpRoot, 'job-feed');
const digestDir = path.join(tmpRoot, 'digests');
const sourcesFile = path.join(tmpRoot, 'job-sources.json');

Object.assign(process.env, {
  JOBS_FILE: jobsFile,
  JOB_FEED_DIR: feedDir,
  JOB_DIGEST_DIR: digestDir,
  JOB_SOURCES_FILE: sourcesFile,
  JOB_DIGEST_TIMEZONE: 'Asia/Kolkata',
  JOB_DIGEST_HOUR: '8',
  JOB_DIGEST_STRONG_MATCH_SCORE: '70',
  JOB_DIGEST_RETRY_MINUTES: '30',
  JOB_FEED_MISS_LIMIT: '2',
  JOB_FEED_HOUR: '2',
  JOB_SCHEDULER_ENABLED: 'true',
  APP_BASE_URL: 'https://hamzooh.com',
  ADMIN_API_KEY: 'test-admin-key',
});
for (const key of ['COMPANY_MAIL_PASS', 'GMAIL_USER', 'GMAIL_APP_PASS', 'ADMIN_DEV_BYPASS']) delete process.env[key];

const normalize = await import('../lib/job-feed/normalize.js');
const providers = await import('../lib/job-feed/providers.js');
const collector = await import('../lib/job-feed/collector.js');
const jobsStore = await import('../lib/jobs-store.js');
const digestStore = await import('../lib/job-digest/store.js');
const digestTime = await import('../lib/job-digest/time.js');
const matcher = await import('../lib/job-digest/matcher.js');
const digestEmail = await import('../lib/job-digest/email.js');
const digestService = await import('../lib/job-digest/service.js');
const scheduler = await import('../lib/job-scheduler.js');
const routes = await import('../lib/job-automation-routes.js');
const api = await import('../landing-page/src/lib/api.js');
const redirect = await import('../landing-page/src/lib/postLoginRedirect.js');

/* ------------------------------------------------------------------ */
/* Fixtures                                                           */
/* ------------------------------------------------------------------ */

const profile = {
  fullName: 'Test User',
  email: 'test.user@example.com',
  location: 'Bengaluru',
  batch: '2026',
  skills: ['JavaScript', 'React', 'Node.js', 'MongoDB', 'Python', 'SQL', 'Git', 'HTML', 'CSS'],
  yearsOfExperience: 0,
  education: [{ institution: 'Test Institute', degree: 'B.E.', branch: 'Computer Science', graduationYear: '2026', cgpa: '8.5' }],
  experience: [],
  projects: [{ title: 'Job Portal', technologies: 'React, Node.js, MongoDB', description: 'Built a full stack job portal with React and Node.js' }],
};
const resume = {
  name: 'resume.pdf',
  uploadedAt: '2026-12-01T10:00:00.000Z',
  text: 'Test User\nB.E. Computer Science 2026\nSkills: JavaScript, React, Node.js, MongoDB, Python, SQL, Git, HTML, CSS\nProjects: Job Portal - Built a full stack job portal with React, Node.js and MongoDB.\nEducation: Test Institute, B.E. Computer Science, 2026',
};

const DESCRIPTIONS = {
  high: 'We are hiring fresher software engineers to build web applications with React, Node.js, JavaScript, MongoDB and SQL. This is an entry level role for 2026 graduates with 0-1 years experience. You will work with senior engineers on real products and learn full stack development.',
  medium: 'Build and maintain web applications with React, Node.js, JavaScript, MongoDB and SQL. Collaborate with product and design teams to deliver reliable customer experiences every sprint.',
};

function rawJob(overrides = {}) {
  return {
    feedId: overrides.feedId || `feed-${Math.random().toString(36).slice(2)}`,
    role: 'Software Engineer - Fresher',
    company: 'Acme',
    location: 'Bengaluru, India',
    workplaceType: 'On-site',
    isRemote: false,
    employmentType: 'Full-time',
    description: DESCRIPTIONS.high,
    postedAt: '2026-12-17T02:30:00.000Z',
    applyLink: `https://boards.greenhouse.io/acme/jobs/${Math.random().toString(36).slice(2)}`,
    sourceUrl: '',
    logo: '',
    ...overrides,
  };
}

function sourceResult(overrides = {}) {
  return {
    source: { id: 'greenhouse:acme', provider: 'greenhouse', token: 'acme', name: 'Acme', enabled: true },
    ok: true,
    jobs: [],
    ...overrides,
  };
}

function writeJobsFixture(jobs) {
  fs.mkdirSync(path.dirname(jobsFile), { recursive: true });
  fs.writeFileSync(jobsFile, JSON.stringify(jobs, null, 2));
}

function resetRuntime() {
  for (const dir of [feedDir, digestDir]) fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(feedDir, { recursive: true });
  fs.mkdirSync(digestDir, { recursive: true });
  writeJobsFixture([]);
  fs.writeFileSync(sourcesFile, JSON.stringify({ version: 1, sources: [] }, null, 2));
}

/* ------------------------------------------------------------------ */
/* Normalisation + classification                                     */
/* ------------------------------------------------------------------ */

test('HTML decoding handles double-encoded Greenhouse markup', () => {
  const text = normalize.htmlToText('&lt;p&gt;Build &amp;amp; ship &lt;b&gt;APIs&lt;/b&gt;&lt;/p&gt;&lt;ul&gt;&lt;li&gt;React&lt;/li&gt;&lt;/ul&gt;');
  assert.match(text, /Build & ship APIs/);
  assert.match(text, /React/);
  assert.doesNotMatch(text, /<|&lt;/);
});

test('location eligibility keeps India + global remote and rejects other countries', () => {
  assert.equal(normalize.isEligibleLocation({ location: 'Bengaluru, India' }), true);
  assert.equal(normalize.isEligibleLocation({ location: 'Tamil Nadu' }), true);
  assert.equal(normalize.isEligibleLocation({ location: 'Remote - India' }), true);
  assert.equal(normalize.isEligibleLocation({ location: 'Remote', isRemote: true }), true);
  assert.equal(normalize.isEligibleLocation({ location: 'Remote - US', isRemote: true }), false);
  assert.equal(normalize.isEligibleLocation({ location: 'New York, United States' }), false);
  assert.equal(normalize.isEligibleLocation({ location: 'Berlin, Germany', workplaceType: 'Remote', isRemote: true }), false);
});

test('minimum experience parsing reads range lower bounds and skips boilerplate', () => {
  assert.equal(normalize.extractMinExperienceYears('Open to 0-1 years experience applicants'), 0);
  assert.equal(normalize.extractMinExperienceYears('Requires 2-4 years of experience'), 2);
  assert.equal(normalize.extractMinExperienceYears('Minimum 3 years experience required'), 3);
  assert.equal(normalize.extractMinExperienceYears('1+ years of experience in React'), 1);
  assert.equal(normalize.extractMinExperienceYears('Our company has 10+ years of industry experience and 5000 employees'), 0);
});

test('fresher classification separates high, medium and non-fresher postings', () => {
  const high = normalize.classifyFresher({ title: 'Software Engineer - Fresher', description: DESCRIPTIONS.high });
  assert.equal(high.fresher, true);
  assert.equal(high.confidence, 'high');

  const intern = normalize.classifyFresher({ title: 'Frontend Intern', description: 'Work with senior engineers on React applications for six months, build reusable components and learn how production web apps are shipped and tested.' });
  assert.equal(intern.fresher, true);
  assert.equal(intern.confidence, 'high');

  const medium = normalize.classifyFresher({ title: 'Software Engineer', description: DESCRIPTIONS.medium });
  assert.equal(medium.fresher, true);
  assert.equal(medium.confidence, 'medium');

  const senior = normalize.classifyFresher({ title: 'Senior Software Engineer', description: DESCRIPTIONS.high });
  assert.equal(senior.fresher, false);

  const experienced = normalize.classifyFresher({ title: 'Software Engineer - Fresher', description: `${DESCRIPTIONS.high} Applicants need 4+ years of professional experience building distributed systems and leading teams.` });
  assert.equal(experienced.fresher, false);
  assert.equal(experienced.reason, 'experience-too-high');

  const tooShort = normalize.classifyFresher({ title: 'Intern', description: 'Short description' });
  assert.equal(tooShort.fresher, false);
});

test('skill extraction and job record shape stay compatible with the dashboard', () => {
  const record = normalize.buildJobRecord(rawJob({ applyLink: 'https://boards.greenhouse.io/acme/jobs/1' }), {
    source: { id: 'greenhouse:acme', provider: 'greenhouse', token: 'acme', name: 'Acme' },
    now: new Date('2026-12-17T04:00:00.000Z'),
    id: 'job-1',
  });
  assert.equal(record.id, 'job-1');
  assert.equal(record.source, 'auto');
  assert.equal(record.ingestion.status, 'published');
  assert.equal(record.filters.experience, 'Freshers');
  assert.equal(record.filters.type, 'Full Time');
  assert.match(record.mustHaveSkills.join(','), /React/);
  assert.match(record.mustHaveSkills.join(','), /MongoDB/);
  assert.equal(record.postedAt, '2026-12-17T02:30:00.000Z');
  assert.equal(normalize.isUsableApplyLink('https://boards.greenhouse.io/acme/jobs/1'), true);
  assert.equal(normalize.isUsableApplyLink('javascript:alert(1)'), false);
  assert.equal(normalize.isUsableApplyLink('not a url'), false);
});

/* ------------------------------------------------------------------ */
/* Provider adapters                                                  */
/* ------------------------------------------------------------------ */

test('provider adapters normalise Greenhouse, Lever, Ashby and SmartRecruiters payloads', () => {
  const source = { id: 'greenhouse:acme', provider: 'greenhouse', token: 'acme', name: 'Acme' };
  const greenhouse = providers.normalizeGreenhouseJob(source, {
    id: 10,
    title: 'Software Engineer - Fresher',
    location: { name: 'Bengaluru, India' },
    absolute_url: 'https://boards.greenhouse.io/acme/jobs/10',
    content: '&lt;p&gt;React and Node.js fresher role&lt;/p&gt;',
    first_published: '2026-12-10T10:00:00Z',
  });
  assert.equal(greenhouse.role, 'Software Engineer - Fresher');
  assert.equal(greenhouse.isRemote, false);
  assert.match(greenhouse.description, /React and Node.js/);
  assert.equal(greenhouse.postedAt, '2026-12-10T10:00:00.000Z');

  const lever = providers.normalizeLeverJob(source, {
    id: 'abc',
    text: 'Graduate Software Engineer',
    categories: { location: 'Remote - India', allLocations: ['Remote - India'], commitment: 'Full-time' },
    descriptionPlain: 'Build web apps with React.',
    lists: [{ text: 'Requirements', content: '<li>0-2 years experience</li>' }],
    createdAt: 1765000000000,
    hostedUrl: 'https://jobs.lever.co/cred/abc',
    applyUrl: 'https://jobs.lever.co/cred/abc/apply',
  });
  assert.equal(lever.role, 'Graduate Software Engineer');
  assert.equal(lever.isRemote, true);
  assert.equal(lever.employmentType, 'Full-time');
  assert.match(lever.description, /0-2 years experience/);
  assert.equal(lever.applyLink, 'https://jobs.lever.co/cred/abc');

  const ashby = providers.normalizeAshbyJob(source, {
    id: 'a1',
    title: 'Software Engineer Intern',
    location: 'India',
    isListed: true,
    workplaceType: 'Onsite',
    publishedAt: '2026-12-11T10:00:00Z',
    jobUrl: 'https://jobs.ashbyhq.com/certa/a1',
    descriptionPlain: 'Internship on our platform team.',
  });
  assert.equal(ashby.role, 'Software Engineer Intern');
  assert.equal(ashby.applyLink, 'https://jobs.ashbyhq.com/certa/a1');
  assert.equal(providers.normalizeAshbyJob(source, { id: 'hidden', title: 'Hidden', jobUrl: 'https://jobs.ashbyhq.com/certa/hidden', isListed: false }), null);

  const posting = {
    id: 'p1',
    name: 'Fresher Data Analyst',
    company: { name: 'Wise' },
    releasedDate: '2026-12-12T08:00:00Z',
    location: { city: 'Hyderabad', country: 'in', remote: false, hybrid: false, fullLocation: 'Hyderabad, India' },
    typeOfEmployment: { label: 'Full-time' },
  };
  const detail = {
    postingUrl: 'https://jobs.smartrecruiters.com/Wise/p1',
    applyUrl: 'https://jobs.smartrecruiters.com/Wise/p1/apply',
    location: posting.location,
    typeOfEmployment: { label: 'Full-time' },
    jobAd: { sections: { jobDescription: { text: '<p>Analyse data with SQL and Python.</p>' } } },
  };
  const smart = providers.normalizeSmartRecruitersPosting({ id: 'smartrecruiters:Wise', provider: 'smartrecruiters', token: 'Wise', name: 'Wise' }, posting, detail);
  assert.equal(smart.company, 'Wise');
  assert.equal(smart.role, 'Fresher Data Analyst');
  assert.equal(smart.location, 'Hyderabad, India');
  assert.match(smart.description, /SQL and Python/);
  assert.equal(smart.applyLink, 'https://jobs.smartrecruiters.com/Wise/p1/apply');
});

test('fetchJson retries retryable statuses and fetchSourceJobs rejects unsupported providers', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    if (calls === 1) return { ok: false, status: 429 };
    return { ok: true, json: async () => ({ ok: 1 }) };
  };
  const data = await providers.fetchJson('https://example.test/jobs', { fetchImpl, retries: 1, timeoutMs: 1000 });
  assert.deepEqual(data, { ok: 1 });
  assert.equal(calls, 2);

  await assert.rejects(
    () => providers.fetchJson('https://example.test/missing', { fetchImpl: async () => ({ ok: false, status: 404 }), retries: 3, timeoutMs: 1000 }),
    /HTTP 404/,
  );
  await assert.rejects(() => providers.fetchSourceJobs({ provider: 'unknown', token: 'x' }), /Unsupported provider/);
});

/* ------------------------------------------------------------------ */
/* Collection merge, dedupe, review queue, expiry                     */
/* ------------------------------------------------------------------ */

test('mergeCollection publishes high-confidence jobs, queues medium ones and skips ineligible jobs', () => {
  const rawJobs = [
    rawJob({ feedId: 'g-high', applyLink: 'https://boards.greenhouse.io/acme/jobs/1' }),
    rawJob({ feedId: 'g-medium', role: 'Software Engineer', description: DESCRIPTIONS.medium, applyLink: 'https://boards.greenhouse.io/acme/jobs/2' }),
    rawJob({ feedId: 'g-remote', role: 'Frontend Engineer - Fresher', applyLink: 'https://boards.greenhouse.io/acme/jobs/3', location: 'Remote', isRemote: true, workplaceType: 'Remote' }),
    rawJob({ feedId: 'g-senior', role: 'Senior Software Engineer', applyLink: 'https://boards.greenhouse.io/acme/jobs/4' }),
    rawJob({ feedId: 'g-us', location: 'New York, United States', applyLink: 'https://boards.greenhouse.io/acme/jobs/5' }),
    rawJob({ feedId: 'g-remote-us', location: 'Remote - US', isRemote: true, applyLink: 'https://boards.greenhouse.io/acme/jobs/6' }),
  ];
  const legacy = {
    id: 'legacy-1',
    role: 'Existing Job',
    company: 'Old Co',
    applyLink: 'https://boards.greenhouse.io/acme/jobs/999?utm_source=site',
    postedAt: '2026-11-01T00:00:00.000Z',
  };
  const merged = collector.mergeCollection({
    existingJobs: [legacy],
    sourceResults: [sourceResult({ jobs: rawJobs })],
    now: new Date('2026-12-17T04:00:00.000Z'),
  });
  assert.equal(merged.totals.published, 2);
  assert.equal(merged.totals.queued, 1);
  assert.equal(merged.totals.skippedFresher, 1);
  assert.equal(merged.totals.skippedLocation, 2);
  assert.equal(merged.totals.expired, 0);
  const autoJobs = merged.jobs.filter((job) => job.source === 'auto');
  assert.equal(autoJobs.length, 2);
  assert.ok(autoJobs.every((job) => job.ingestion.status === 'published'));
  assert.equal(merged.queue.items.length, 1);
  assert.equal(merged.queue.items[0].status, 'pending');
  assert.equal(merged.queue.items[0].job.role, 'Software Engineer');
  assert.equal(merged.jobs.find((job) => job.id === 'legacy-1').ingestion, undefined);
});

test('mergeCollection dedupes normalised links and role+company duplicates', () => {
  const existing = {
    id: 'existing-1',
    role: 'Software Engineer - Fresher',
    company: 'Acme',
    applyLink: 'https://boards.greenhouse.io/acme/jobs/100?utm_source=x',
    postedAt: '2026-12-01T00:00:00.000Z',
    source: 'auto',
    ingestion: { sourceId: 'greenhouse:acme', feedJobId: 'g-100', confidence: 'high', misses: 0, status: 'published' },
  };
  const merged = collector.mergeCollection({
    existingJobs: [existing],
    sourceResults: [sourceResult({
      jobs: [
        rawJob({ feedId: 'g-100', applyLink: 'https://boards.greenhouse.io/acme/jobs/100' }),
        rawJob({ feedId: 'g-101', applyLink: 'https://boards.greenhouse.io/acme/jobs/101' }),
        rawJob({ feedId: 'g-102', role: 'Different Title', applyLink: 'https://boards.greenhouse.io/acme/jobs/102' }),
      ],
    })],
    now: new Date('2026-12-17T04:00:00.000Z'),
  });
  assert.equal(merged.totals.published, 1);
  assert.equal(merged.totals.duplicates, 2);
  assert.equal(merged.jobs.length, 2);
});

test('auto-published jobs expire only after two missed successful fetches; failed fetches never count', () => {
  const now = new Date('2026-12-17T04:00:00.000Z');
  const raw = rawJob({ feedId: 'g-keep', applyLink: 'https://boards.greenhouse.io/acme/jobs/keep' });
  const first = collector.mergeCollection({
    existingJobs: [],
    sourceResults: [sourceResult({ jobs: [raw] })],
    now,
  });
  assert.equal(first.totals.published, 1);
  const job = first.jobs[0];
  assert.equal(job.ingestion.misses, 0);

  const failed = collector.mergeCollection({
    existingJobs: first.jobs,
    sourceResults: [sourceResult({ ok: false, error: 'HTTP 500', jobs: [] })],
    now,
  });
  assert.equal(failed.jobs.length, 1);
  assert.equal(failed.jobs[0].ingestion.misses, 0);

  const missOne = collector.mergeCollection({
    existingJobs: failed.jobs,
    sourceResults: [sourceResult({ jobs: [] })],
    now,
  });
  assert.equal(missOne.jobs.length, 1);
  assert.equal(missOne.jobs[0].ingestion.misses, 1);
  assert.equal(missOne.totals.expired, 0);

  const missTwo = collector.mergeCollection({
    existingJobs: missOne.jobs,
    sourceResults: [sourceResult({ jobs: [] })],
    now,
  });
  assert.equal(missTwo.jobs.length, 0);
  assert.equal(missTwo.totals.expired, 1);
});

test('loadSources sanitises duplicates and ignore invalid entries', () => {
  const file = path.join(tmpRoot, 'sources-test.json');
  fs.writeFileSync(file, JSON.stringify({
    sources: [
      { id: 'greenhouse:acme', provider: 'Greenhouse', token: 'acme', name: 'Acme' },
      { id: 'greenhouse:acme', provider: 'greenhouse', token: 'acme', name: 'Duplicate' },
      { id: 'bad', provider: '', token: 'x' },
      { provider: 'lever', token: 'cred', enabled: false },
    ],
  }));
  const list = collector.loadSources(file);
  assert.equal(list.length, 2);
  assert.equal(list[0].provider, 'greenhouse');
  assert.equal(list[0].enabled, true);
  assert.equal(list[1].id, 'lever:cred');
  assert.equal(list[1].enabled, false);
});

test('runCollection writes jobs/state on live run and writes nothing on dry run', async () => {
  resetRuntime();
  const source = { id: 'greenhouse:acme', provider: 'greenhouse', token: 'acme', name: 'Acme', enabled: true };
  const ghResponse = {
    jobs: [{
      id: 77,
      title: 'Software Engineer - Fresher',
      location: { name: 'Bengaluru, India' },
      absolute_url: 'https://boards.greenhouse.io/acme/jobs/77',
      content: `<p>${DESCRIPTIONS.high}</p>`,
      first_published: '2026-12-17T02:00:00Z',
    }],
  };
  const fetchImpl = async (url) => {
    assert.match(String(url), /boards-api\.greenhouse\.io\/v1\/boards\/acme\/jobs/);
    return { ok: true, json: async () => ghResponse };
  };
  const before = fs.readFileSync(jobsFile, 'utf8');
  const dry = await collector.runCollection({ sources: [source], fetchImpl, dryRun: true, now: new Date('2026-12-17T04:00:00.000Z') });
  assert.equal(dry.ok, true);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.totals.published, 1);
  assert.equal(fs.readFileSync(jobsFile, 'utf8'), before);
  assert.equal(fs.existsSync(path.join(feedDir, 'review-queue.json')), false);
  assert.equal(fs.existsSync(path.join(feedDir, 'state.json')), false);

  const live = await collector.runCollection({ sources: [source], fetchImpl, now: new Date('2026-12-17T04:00:00.000Z') });
  assert.equal(live.ok, true);
  assert.equal(live.totals.published, 1);
  const jobs = JSON.parse(fs.readFileSync(jobsFile, 'utf8'));
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].source, 'auto');
  assert.equal(jobs[0].company, 'Acme');
  const state = JSON.parse(fs.readFileSync(path.join(feedDir, 'state.json'), 'utf8'));
  assert.equal(state.sources['greenhouse:acme'].lastCount, 1);
  assert.equal(state.lastRun.totals.published, 1);

  const status = collector.getFeedStatus();
  assert.equal(status.jobs.auto, 1);
  assert.equal(status.sources.total, 0);
});

test('review queue approve publishes the job and reject keeps it out', async () => {
  resetRuntime();
  const mediumRaw = rawJob({ feedId: 'm1', role: 'Software Engineer', description: DESCRIPTIONS.medium, applyLink: 'https://boards.greenhouse.io/acme/jobs/m1' });
  const secondRaw = rawJob({ feedId: 'm2', role: 'Backend Developer', description: DESCRIPTIONS.medium, applyLink: 'https://boards.greenhouse.io/acme/jobs/m2' });
  const merged = collector.mergeCollection({
    existingJobs: [],
    sourceResults: [sourceResult({ jobs: [mediumRaw, secondRaw] })],
    now: new Date('2026-12-17T04:00:00.000Z'),
  });
  assert.equal(merged.queue.items.length, 2);
  fs.writeFileSync(path.join(feedDir, 'review-queue.json'), JSON.stringify(merged.queue, null, 2));

  const pending = collector.listReviewQueue({ status: 'pending' });
  assert.equal(pending.counts.pending, 2);

  const approve = collector.approveReviewItem(pending.items[0].id);
  assert.equal(approve.ok, true);
  const jobs = jobsStore.readJobs();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].ingestion.status, 'published');

  const reject = collector.rejectReviewItem(pending.items[1].id, { reason: 'Not a fresher role' });
  assert.equal(reject.ok, true);
  const counts = collector.listReviewQueue({ status: 'all' });
  assert.equal(counts.counts.pending, 0);
  assert.equal(counts.counts.approved, 1);
  assert.equal(counts.counts.rejected, 1);
  assert.equal(jobsStore.readJobs().length, 1);
});

test('approveAllReviewItems publishes every pending item and skips already-published duplicates', () => {
  resetRuntime();
  const rawA = rawJob({ feedId: 'all1', role: 'Software Engineer', description: DESCRIPTIONS.medium, applyLink: 'https://boards.greenhouse.io/acme/jobs/all1' });
  const rawB = rawJob({ feedId: 'all2', role: 'Backend Developer', description: DESCRIPTIONS.medium, applyLink: 'https://boards.greenhouse.io/acme/jobs/all2' });
  const merged = collector.mergeCollection({
    existingJobs: [],
    sourceResults: [sourceResult({ jobs: [rawA, rawB] })],
    now: new Date('2026-12-17T04:00:00.000Z'),
  });
  assert.equal(merged.queue.items.length, 2);
  fs.writeFileSync(path.join(feedDir, 'review-queue.json'), JSON.stringify(merged.queue, null, 2));

  // Simulate the first queued job already being published by another path.
  writeJobsFixture([{
    id: 'existing-all1',
    role: 'Software Engineer',
    company: 'Acme',
    applyLink: 'https://boards.greenhouse.io/acme/jobs/all1',
    postedAt: '2026-12-17T03:00:00.000Z',
  }]);

  const bulk = collector.approveAllReviewItems({ reviewer: 'admin' });
  assert.equal(bulk.ok, true);
  assert.equal(bulk.totalPending, 2);
  assert.equal(bulk.approved, 1);
  assert.equal(bulk.alreadyPublished, 1);
  assert.equal(bulk.failed, 0);
  const jobs = jobsStore.readJobs();
  assert.equal(jobs.length, 2);
  assert.ok(jobs.some((job) => job.id === 'existing-all1'));
  assert.ok(jobs.some((job) => job.role === 'Backend Developer' && job.ingestion.status === 'published'));
  const counts = collector.listReviewQueue({ status: 'all' });
  assert.equal(counts.counts.pending, 0);
  assert.equal(counts.counts.approved, 2);
  assert.equal(collector.approveAllReviewItems().approved, 0);
});

/* ------------------------------------------------------------------ */
/* Digest sanitizer, matching, email                                  */
/* ------------------------------------------------------------------ */

test('sanitizeProfile strips base64 data URLs and oversized/binary payloads', () => {
  const dirty = {
    fullName: '  Test User  ',
    email: 'TEST@Example.com',
    resume: { dataUrl: 'data:application/pdf;base64,AAAABBBBCCCC', pdfBase64: 'AAAABBBBCCCC' },
    skills: ['React', { name: 'React' }, 'Node.js', '  '],
    education: [{ institution: 'Test Institute', degree: 'B.E.', branch: 'CSE', graduationYear: '2026', cgpa: '8.5' }],
    projects: [{ title: 'Portal', technologies: 'React', description: `Uses React data:image/png;base64,${'A'.repeat(500)}`, link: 'javascript:alert(1)' }],
    links: { github: 'https://github.com/test', linkedin: 'javascript:alert(1)' },
    preferences: { roles: ['Frontend'], locations: ['Bengaluru'], jobTypes: ['Full Time'], minExperience: '0' },
    yearsOfExperience: '0',
  };
  const clean = digestStore.sanitizeProfile(dirty);
  assert.equal(clean.email, 'test@example.com');
  assert.deepEqual(clean.skills, ['React', 'Node.js']);
  assert.equal(clean.projects[0].link, '');
  assert.doesNotMatch(clean.projects[0].description, /base64/);
  assert.equal(clean.links.github, 'https://github.com/test');
  assert.equal(clean.links.linkedin, '');
  assert.equal(clean.resume, undefined);
  assert.equal(JSON.stringify(clean).includes('AAAABBBBCCCC'), false);
});

test('sanitizeResume drops data URLs and empty resumes', () => {
  assert.equal(digestStore.sanitizeResume(null), null);
  assert.equal(digestStore.sanitizeResume({ text: '   ' }), null);
  const clean = digestStore.sanitizeResume({ name: 'cv.pdf', text: `Skills: React data:application/pdf;base64,${'A'.repeat(100)} Node.js`, uploadedAt: '2026-12-01' });
  assert.match(clean.text, /React/);
  assert.doesNotMatch(clean.text, /base64/);
});

test('digest matcher counts jobs by the user local day and keeps only strong matches', () => {
  const now = new Date('2026-12-17T04:00:00.000Z'); // 09:30 IST
  const strongJob = {
    id: 'job_strong',
    role: 'Software Engineer - Fresher',
    company: 'Acme',
    location: 'Bengaluru, India',
    postedAt: '2026-12-17T02:30:00.000Z',
    description: 'We are hiring fresher software engineers with React, Node.js, JavaScript, MongoDB, SQL and Git. 0-1 years experience. Bachelor degree 2026 batch.',
    applyLink: 'https://example.com/apply/strong',
    mustHaveSkills: ['React', 'Node.js', 'JavaScript', 'MongoDB'],
    filters: { location: 'Bengaluru, India', experience: 'Freshers', workMode: 'On-site', type: 'Full Time', experienceLabel: '0-1 years', experienceMin: 0, experienceMax: 1 },
  };
  const strongEarlierLocalDay = { ...strongJob, id: 'job_local_same_day', postedAt: '2026-12-16T20:30:00.000Z', applyLink: 'https://example.com/apply/local' };
  const yesterday = { ...strongJob, id: 'job_yesterday', postedAt: '2026-12-16T10:00:00.000Z', applyLink: 'https://example.com/apply/yesterday' };

  const digest = matcher.buildDailyDigest({
    profile,
    resume,
    jobs: [strongJob, strongEarlierLocalDay, yesterday],
    now,
    timezone: 'Asia/Kolkata',
    threshold: 70,
    topN: 5,
  });
  assert.equal(digest.dayKey, '2026-12-17');
  assert.equal(digest.postedTodayCount, 2);
  assert.equal(digest.profileReady, true);
  const byId = Object.fromEntries(digest.topMatches.map((match) => [match.jobId, match]));
  assert.ok(byId.job_strong.score >= 70, `expected strong score, got ${byId.job_strong.score}`);
  assert.equal(digest.strongMatchCount, 2);
  assert.equal(byId.job_yesterday, undefined);
  assert.equal(digest.topMatches[0].applyLink, 'https://example.com/apply/strong');

  const strict = matcher.buildDailyDigest({ profile, resume, jobs: [strongJob], now, timezone: 'Asia/Kolkata', threshold: 100 });
  assert.equal(strict.strongMatchCount, 0);
  assert.equal(strict.topMatches.length, 0);

  const empty = matcher.buildDailyDigest({ profile: {}, resume: null, jobs: [strongJob], now, timezone: 'Asia/Kolkata' });
  assert.equal(empty.profileReady, false);
  assert.equal(empty.strongMatchCount, 0);
});

test('digest day boundary follows the requested timezone', () => {
  const now = new Date('2026-12-17T02:00:00.000Z'); // 07:30 IST on 17th; 21:00 EST on 16th
  const jobs = [
    { id: 'a', postedAt: '2026-12-17T01:00:00.000Z' },
    { id: 'b', postedAt: '2026-12-16T14:00:00.000Z' },
    { id: 'c', postedAt: '2026-12-17T06:00:00.000Z' },
  ];
  const ny = matcher.buildDailyDigest({ jobs, now, timezone: 'America/New_York' });
  assert.equal(ny.dayKey, '2026-12-16');
  assert.equal(ny.postedTodayCount, 2);
  const ist = matcher.buildDailyDigest({ jobs, now, timezone: 'Asia/Kolkata' });
  assert.equal(ist.dayKey, '2026-12-17');
  assert.equal(ist.postedTodayCount, 2);
  assert.equal(digestTime.resolveDigestTimezone('Not/AZone'), 'Asia/Kolkata');
});

test('digest email contains counts and apply-flow links that escape HTML', () => {
  const digest = {
    timezone: 'Asia/Kolkata',
    dayKey: '2026-12-17',
    threshold: 70,
    postedTodayCount: 3,
    strongMatchCount: 2,
    profileReady: true,
    topMatches: [{
      jobId: 'job id/1',
      role: '<b>Software Engineer - Fresher</b>',
      company: 'Acme & Co',
      location: 'Bengaluru',
      score: 84,
      matchedSkills: ['React', 'Node.js'],
    }],
  };
  const built = digestEmail.buildDigestEmail({ user: { email: 'u@example.com' }, profile, digest, now: new Date('2026-12-17T04:00:00Z') });
  assert.match(built.subject, /3 jobs today/);
  assert.match(built.subject, /2 strong matches/);
  assert.match(built.text, /Jobs posted today: 3/);
  assert.match(built.text, /Strong matches \(70%\+\): 2/);
  assert.match(built.text, /https:\/\/hamzooh\.com\/dashboard\/apply\/job%20id%2F1\?/);
  assert.ok(built.html.includes('&lt;b&gt;Software Engineer - Fresher&lt;/b&gt;'));
  assert.ok(built.html.includes('Acme &amp; Co'));
  assert.ok(!built.html.includes('<b>Software Engineer'));
  assert.match(built.html, /Open apply flow/);
  assert.equal(built.topMatches[0].jobId, 'job id/1');
  assert.equal(digestEmail.applyFlowUrl('abc', { baseUrl: 'https://app.example/', dayKey: '2026-12-17' }), 'https://app.example/dashboard/apply/abc?utm_source=job_digest&utm_medium=email&utm_campaign=daily_fresher_digest&utm_date=2026-12-17');
});

/* ------------------------------------------------------------------ */
/* Digest service: preview, idempotency, errors                       */
/* ------------------------------------------------------------------ */

function setupDigestUser(userId, overrides = {}) {
  digestStore.saveUserDigestProfile(userId, {
    email: `${userId}@example.com`,
    profile: overrides.profile || profile,
    resume: overrides.resume === undefined ? resume : overrides.resume,
  });
}

function seedTodayJob(id = 'job_today', overrides = {}) {
  const jobs = jobsStore.readJobs();
  jobs.push({
    id,
    role: 'Software Engineer - Fresher',
    company: 'Acme',
    location: 'Bengaluru, India',
    postedAt: '2026-12-17T02:30:00.000Z',
    description: 'We are hiring fresher software engineers with React, Node.js, JavaScript, MongoDB, SQL and Git. 0-1 years experience. Bachelor degree 2026 batch.',
    applyLink: `https://example.com/apply/${id}`,
    mustHaveSkills: ['React', 'Node.js', 'JavaScript', 'MongoDB'],
    filters: { location: 'Bengaluru, India', experience: 'Freshers', workMode: 'On-site', type: 'Full Time', experienceLabel: '0-1 years', experienceMin: 0, experienceMax: 1 },
    ...overrides,
  });
  jobsStore.writeJobs(jobs);
}

const FAKE_SMTP = {
  provider: 'test-smtp',
  host: 'localhost',
  port: 465,
  secure: true,
  fromEmail: 'digest@example.com',
  fromName: 'Hamzooh Careers',
  replyTo: 'digest@example.com',
  auth: { user: 'digest@example.com', pass: 'secret' },
};

test('digest preview writes no send records and no files', async () => {
  resetRuntime();
  setupDigestUser('usr_preview');
  seedTodayJob();
  const summary = await digestService.runDailyDigests({
    now: new Date('2026-12-17T04:00:00.000Z'),
    dryRun: true,
    userIds: ['usr_preview'],
    appBaseUrl: 'https://hamzooh.com',
  });
  assert.equal(summary.dryRun, true);
  assert.equal(summary.processed, 1);
  assert.equal(summary.sent, 0);
  const result = summary.results[0];
  assert.equal(result.status, 'preview');
  assert.equal(result.postedTodayCount, 1);
  assert.equal(result.strongMatchCount, 1);
  assert.match(result.topMatches[0].applyUrl, /^https:\/\/hamzooh\.com\/dashboard\/apply\/job_today\?utm_source=job_digest/);
  assert.equal(fs.existsSync(path.join(digestDir, 'sends.json')), false);

  const preview = await digestService.previewDigestForUser('usr_preview', { now: new Date('2026-12-17T04:00:00.000Z') });
  assert.equal(preview.ok, true);
  assert.equal(preview.preview.status, 'preview');
  assert.equal(fs.existsSync(path.join(digestDir, 'sends.json')), false);
});

test('digest live send is idempotent per user/day, supports force and records failures', async () => {
  resetRuntime();
  setupDigestUser('usr_live');
  seedTodayJob();
  const outbox = [];
  const transporter = {
    sendMail: async (message) => {
      outbox.push(message);
      return { messageId: `<msg-${outbox.length}@test>` };
    },
  };
  const now = new Date('2026-12-17T04:00:00.000Z');

  const first = await digestService.runDailyDigests({
    now,
    userIds: ['usr_live'],
    transporter,
    smtpConfig: FAKE_SMTP,
  });
  assert.equal(first.ok, true);
  assert.equal(first.sent, 1);
  assert.equal(outbox.length, 1);
  assert.equal(outbox[0].to, 'usr_live@example.com');
  assert.match(outbox[0].html, /dashboard\/apply\/job_today/);
  assert.equal(digestStore.getDigestSendRecord('usr_live', '2026-12-17').status, 'sent');

  const second = await digestService.runDailyDigests({
    now,
    userIds: ['usr_live'],
    transporter,
    smtpConfig: FAKE_SMTP,
  });
  assert.equal(second.sent, 0);
  assert.equal(second.skipped, 1);
  assert.equal(second.results[0].reason, 'already-sent');
  assert.equal(outbox.length, 1);

  const forced = await digestService.runDailyDigests({
    now,
    userIds: ['usr_live'],
    transporter,
    smtpConfig: FAKE_SMTP,
    force: true,
  });
  assert.equal(forced.sent, 1);
  assert.equal(outbox.length, 2);
  assert.equal(digestStore.getDigestSendRecord('usr_live', '2026-12-17').attempts, 2);

  const nextDay = await digestService.runDailyDigests({
    now: new Date('2026-12-18T04:00:00.000Z'),
    userIds: ['usr_live'],
    transporter,
    smtpConfig: FAKE_SMTP,
  });
  assert.equal(nextDay.sent, 1);
  assert.equal(outbox.length, 3);

  setupDigestUser('usr_fail');
  const failing = { sendMail: async () => { throw new Error('550 mailbox unavailable'); } };
  const failRun = await digestService.runDailyDigests({
    now,
    userIds: ['usr_fail'],
    transporter: failing,
    smtpConfig: FAKE_SMTP,
  });
  assert.equal(failRun.ok, false);
  assert.equal(failRun.failed, 1);
  assert.equal(failRun.results[0].status, 'failed');
  assert.equal(digestStore.getDigestSendRecord('usr_fail', '2026-12-17').status, 'failed');

  const cooled = await digestService.runDailyDigests({
    now: new Date(now.getTime() + 5 * 60000),
    userIds: ['usr_fail'],
    transporter,
    smtpConfig: FAKE_SMTP,
  });
  assert.equal(cooled.sent, 0);
  assert.equal(cooled.results[0].reason, 'retry-cooldown');

  const afterCooldown = await digestService.runDailyDigests({
    now: new Date(now.getTime() + 31 * 60000),
    userIds: ['usr_fail'],
    transporter,
    smtpConfig: FAKE_SMTP,
  });
  assert.equal(afterCooldown.sent, 1);
  assert.equal(digestStore.getDigestSendRecord('usr_fail', '2026-12-17').status, 'sent');
});

test('digest service reports SMTP_NOT_CONFIGURED instead of pretending to send', async () => {
  resetRuntime();
  setupDigestUser('usr_no_smtp');
  const summary = await digestService.runDailyDigests({
    now: new Date('2026-12-17T04:00:00.000Z'),
    userIds: ['usr_no_smtp'],
  });
  assert.equal(summary.ok, false);
  assert.equal(summary.status, 503);
  assert.equal(summary.code, 'SMTP_NOT_CONFIGURED');
  assert.equal(summary.sent, 0);
  assert.equal(fs.existsSync(path.join(digestDir, 'sends.json')), false);
});

test('digest service honours respectHour without writing duplicate records', async () => {
  resetRuntime();
  setupDigestUser('usr_hour');
  const transporter = { sendMail: async () => ({ messageId: '<m@test>' }) };
  const early = await digestService.runDailyDigests({
    now: new Date('2026-12-17T01:00:00.000Z'), // 06:30 IST, before 08:00
    userIds: ['usr_hour'],
    transporter,
    smtpConfig: FAKE_SMTP,
    respectHour: true,
  });
  assert.equal(early.sent, 0);
  assert.equal(early.results[0].reason, 'before-send-hour');
  const later = await digestService.runDailyDigests({
    now: new Date('2026-12-17T03:00:00.000Z'), // 08:30 IST
    userIds: ['usr_hour'],
    transporter,
    smtpConfig: FAKE_SMTP,
    respectHour: true,
  });
  assert.equal(later.sent, 1);
});

test('digest status never exposes SMTP secrets', () => {
  resetRuntime();
  setupDigestUser('usr_status');
  const status = digestService.getDigestStatus({ now: new Date('2026-12-17T04:00:00.000Z') });
  assert.equal(status.enabled, true);
  assert.equal(status.threshold, 70);
  assert.equal(status.hour, 8);
  assert.equal(status.profilesSynced, 1);
  assert.equal(status.smtp.configured, false);
  assert.equal(JSON.stringify(status).includes('COMPANY_MAIL_PASS'), false);
  assert.equal(JSON.stringify(status).includes('GMAIL_APP_PASS'), false);
});

/* ------------------------------------------------------------------ */
/* Scheduler + routes                                                 */
/* ------------------------------------------------------------------ */

test('job scheduler starts disabled when configured off and tick is safe when both tasks are off', async () => {
  const savedScheduler = process.env.JOB_SCHEDULER_ENABLED;
  const savedDigest = process.env.JOB_DIGEST_ENABLED;
  process.env.JOB_SCHEDULER_ENABLED = 'false';
  try {
    assert.deepEqual(scheduler.startJobScheduler(), { started: false, disabled: true });
  } finally {
    process.env.JOB_SCHEDULER_ENABLED = savedScheduler;
  }
  process.env.JOB_FEED_SCHEDULER_ENABLED = 'false';
  process.env.JOB_DIGEST_ENABLED = 'false';
  try {
    const tick = await scheduler.runSchedulerTick(new Date('2026-12-17T04:00:00.000Z'));
    assert.equal(tick.ok, true);
    assert.equal(tick.collection, null);
    assert.equal(tick.digest, null);
  } finally {
    delete process.env.JOB_FEED_SCHEDULER_ENABLED;
    process.env.JOB_DIGEST_ENABLED = savedDigest;
  }
});

test('job automation routes require admin/user authentication', async () => {
  resetRuntime();
  const app = express();
  app.use(express.json({ limit: '15mb' }));
  routes.registerJobAutomationRoutes(app);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const unauthFeed = await fetch(`${base}/api/admin/job-feed/status`);
    assert.equal(unauthFeed.status, 401);
    assert.equal((await unauthFeed.json()).code, 'ADMIN_REQUIRED');

    const unauthDigestStatus = await fetch(`${base}/api/admin/job-digest/status`);
    assert.equal(unauthDigestStatus.status, 401);

    const authFeed = await fetch(`${base}/api/admin/job-feed/status`, { headers: { 'x-admin-key': 'test-admin-key' } });
    assert.equal(authFeed.status, 200);
    const feedBody = await authFeed.json();
    assert.equal(feedBody.ok, true);
    assert.ok(feedBody.sources);

    const authDigest = await fetch(`${base}/api/admin/job-digest/status`, { headers: { 'x-admin-key': 'test-admin-key' } });
    assert.equal(authDigest.status, 200);
    const digestBody = await authDigest.json();
    assert.equal(digestBody.ok, true);
    assert.equal(digestBody.smtp.configured, false);
    assert.equal(JSON.stringify(digestBody).includes('secret'), false);

    const unauthMe = await fetch(`${base}/api/me/digest`);
    assert.equal(unauthMe.status, 401);
    assert.equal((await unauthMe.json()).code, 'SIGN_IN_REQUIRED');

    const putUnauth = await fetch(`${base}/api/me/digest`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profile }),
    });
    assert.equal(putUnauth.status, 401);

    const preview = await fetch(`${base}/api/admin/job-digest/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-key': 'test-admin-key' },
      body: JSON.stringify({ dryRun: true, userId: 'usr_missing_route_test' }),
    });
    assert.equal(preview.status, 200);
    const previewBody = await preview.json();
    assert.equal(previewBody.processed, 0);

    const approveAll = await fetch(`${base}/api/admin/job-feed/review/approve-all`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-key': 'test-admin-key' },
      body: '{}',
    });
    assert.equal(approveAll.status, 200);
    assert.equal((await approveAll.json()).totalPending, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

/* ------------------------------------------------------------------ */
/* Frontend helpers (pure functions tested under Node)                */
/* ------------------------------------------------------------------ */

test('buildDigestPayload strips base64 PDFs and keeps the fields the matcher needs', () => {
  const dirtyProfile = {
    ...profile,
    resume: { text: `Skills React data:application/pdf;base64,${'A'.repeat(200)}`, dataUrl: 'data:application/pdf;base64,AAAABBBB' },
    summary: 'Fresher software engineer',
  };
  const dirtyResume = {
    name: 'cv.pdf',
    uploadedAt: '2026-12-01T10:00:00Z',
    text: `Test User\nReact data:application/pdf;base64,${'B'.repeat(200)}\nNode.js`,
    pdfBase64: 'CCCCDDDD',
  };
  const payload = api.buildDigestPayload(dirtyProfile, dirtyResume);
  const serialized = JSON.stringify(payload);
  assert.equal(payload.profile.email, 'test.user@example.com');
  assert.deepEqual(payload.profile.skills, profile.skills);
  assert.equal(payload.resume.name, 'cv.pdf');
  assert.match(payload.resume.text, /Test User/);
  assert.match(payload.resume.text, /Node\.js/);
  assert.equal(serialized.includes('base64'), false);
  assert.equal(serialized.includes('pdfBase64'), false);
  assert.equal(serialized.includes('CCCCDDDD'), false);
  assert.equal(payload.profile.resume, undefined);
});

test('safePostLoginPath only accepts same-app dashboard paths', () => {
  assert.equal(redirect.safePostLoginPath('/dashboard/apply/job-1?utm_source=job_digest&utm_date=2026-12-17'), '/dashboard/apply/job-1?utm_source=job_digest&utm_date=2026-12-17');
  assert.equal(redirect.safePostLoginPath('https://evil.example/dashboard'), '');
  assert.equal(redirect.safePostLoginPath('//evil.example/dashboard'), '');
  assert.equal(redirect.safePostLoginPath('/dashboard\\evil'), '');
  assert.equal(redirect.safePostLoginPath('/login'), '');
  assert.equal(redirect.safePostLoginPath('/dashboard\r\nx'), '');

  const memory = new Map();
  const previousStorage = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (key) => (memory.has(key) ? memory.get(key) : null),
    setItem: (key, value) => memory.set(key, String(value)),
    removeItem: (key) => memory.delete(key),
  };
  try {
    assert.equal(redirect.rememberPostLoginRedirect('/dashboard/apply/job-1'), '/dashboard/apply/job-1');
    assert.equal(redirect.peekPostLoginRedirect(), '/dashboard/apply/job-1');
    assert.equal(redirect.consumePostLoginRedirect(), '/dashboard/apply/job-1');
    assert.equal(redirect.peekPostLoginRedirect(), '');
    assert.equal(redirect.rememberPostLoginRedirect('https://evil.example'), '');
    assert.equal(memory.size, 0);
  } finally {
    globalThis.localStorage = previousStorage;
  }
});
