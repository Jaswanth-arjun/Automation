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
const redirect = await import('../landing-page/src/features/auth/utils/postLoginRedirect.js');
const jobRanking = await import('../landing-page/src/lib/jobRanking.js');
const jobMatch = await import('../landing-page/src/lib/jobMatch.js');
const lifecycle = await import('../landing-page/src/features/applications/utils/applicationLifecycle.js');
const jobTracker = await import('../landing-page/src/features/jobs/utils/jobTracker.js');
const resumeOrder = await import('../landing-page/src/features/profile/utils/resumeOrder.js');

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
  review: 'Support the marketing team with campaign coordination, vendor communication, content calendars and weekly reporting. Experience: 0–1 years.',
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
  assert.equal(normalize.isEligibleLocation({ location: 'Sunnyvale, CA', isRemote: true }), false);
  assert.equal(normalize.isEligibleLocation({ location: 'Austin, TX', workplaceType: 'Remote', isRemote: true }), false);
  assert.equal(normalize.isEligibleLocation({ location: 'Chennai, TN' }), true);
  assert.equal(normalize.isEligibleLocation({ location: 'Bengaluru, IN' }), true);
});

test('minimum experience parsing reads range lower bounds and skips boilerplate', () => {
  assert.equal(normalize.extractMinExperienceYears('Open to 0-1 years experience applicants'), 0);
  assert.equal(normalize.extractMinExperienceYears('Requires 2-4 years of experience'), 2);
  assert.equal(normalize.extractMinExperienceYears('Minimum 3 years experience required'), 3);
  assert.equal(normalize.extractMinExperienceYears('1+ years of experience in React'), 1);
  assert.equal(normalize.extractMinExperienceYears('Our company has 10+ years of industry experience and 5000 employees'), 0);
});

test('fresher classification separates auto-publish technical roles, review-only roles and non-fresher postings', () => {
  const high = normalize.classifyFresher({ title: 'Software Engineer - Fresher', description: DESCRIPTIONS.high });
  assert.equal(high.fresher, true);
  assert.equal(high.confidence, 'high');
  assert.equal(high.autoPublish, true);

  const intern = normalize.classifyFresher({ title: 'Frontend Intern', description: 'Work with senior engineers on React applications for six months, build reusable components and learn how production web apps are shipped and tested.' });
  assert.equal(intern.fresher, true);
  assert.equal(intern.confidence, 'high');
  assert.equal(intern.autoPublish, true);

  const unproven = normalize.classifyFresher({ title: 'Software Engineer', description: DESCRIPTIONS.medium });
  assert.equal(unproven.fresher, false);
  assert.equal(unproven.autoPublish, false);

  const mediumReview = normalize.classifyFresher({ title: 'Marketing Associate', description: DESCRIPTIONS.review });
  assert.equal(mediumReview.fresher, true);
  assert.equal(mediumReview.confidence, 'medium');
  assert.equal(mediumReview.autoPublish, false);

  const senior = normalize.classifyFresher({ title: 'Senior Software Engineer', description: DESCRIPTIONS.high });
  assert.equal(senior.fresher, false);

  const experienced = normalize.classifyFresher({ title: 'Software Engineer - Fresher', description: `${DESCRIPTIONS.high} Applicants need 4+ years of professional experience building distributed systems and leading teams.` });
  assert.equal(experienced.fresher, false);
  assert.equal(experienced.reason, 'experience-too-high');

  const tooShort = normalize.classifyFresher({ title: 'Intern', description: 'Short description' });
  assert.equal(tooShort.fresher, false);
});

test('fresher classification rejects mid-level and experienced roles without a year count', () => {
  const body = DESCRIPTIONS.medium;
  const mid = normalize.classifyFresher({ title: 'Mid-Level Software Engineer', description: body });
  assert.equal(mid.fresher, false);
  const staff = normalize.classifyFresher({ title: 'Member of Technical Staff', description: body });
  assert.equal(staff.fresher, false);
  const founding = normalize.classifyFresher({ title: 'Founding Engineer', description: body });
  assert.equal(founding.fresher, false);
  const yearsInBody = normalize.classifyFresher({
    title: 'Software Engineer',
    description: `${body} Candidates need 3+ years of software engineering experience building distributed systems and leading teams.`,
  });
  assert.equal(yearsInBody.fresher, false);
  assert.equal(yearsInBody.minYears, 3);
  const strongExperience = normalize.classifyFresher({
    title: 'Backend Developer',
    description: `${body} We want proven experience with Node.js services and strong experience designing APIs for production.`,
  });
  assert.equal(strongExperience.fresher, false);
  assert.equal(normalize.extractMinExperienceYears('Needs at least 4 yrs of backend work'), 4);
  assert.equal(normalize.extractMinExperienceYears('Minimum 5 years in fintech'), 5);
  // The daily digest only scores jobs that pass the fresher rules.
  assert.equal(matcher.isFresherJob({ role: 'Software Engineer', description: body, source: 'auto', filters: { experience: 'Freshers' } }), false);
  assert.equal(matcher.isFresherJob({ role: 'Senior Software Engineer', description: DESCRIPTIONS.high, source: 'auto' }), false);
  assert.equal(matcher.isFresherJob({ role: 'Software Engineer', description: `${body} 4+ years of experience required.`, source: 'auto' }), false);
});

test('require job-specific fresher evidence even for junior and intern postings', () => {
  for (const [title, requirement] of [
    ['Software Engineer Intern', 'You need at least two years of experience.'],
    ['Junior Developer', 'Experience required: 2–4 years.'],
    ['Graduate Engineer', '24 months of relevant experience.'],
    ['Software Engineer I', '2+ YOE required.'],
    ['Finance Content Creator', '1+ years of experience in finance.'],
    ['Associate Engineer', 'Mentor new grads and support the early-career program.'],
    ['Support Associate', 'Freshers are not eligible.'],
  ]) {
    assert.equal(normalize.classifyFresher({ title, description: `${DESCRIPTIONS.medium} ${requirement}` }).fresher, false, title);
  }
  assert.equal(normalize.classifyFresher({ title: 'Fresh Grad Engineer', description: `${DESCRIPTIONS.medium} 1+ years of backend experience through a first job or internships.` }).autoPublish, true);
  assert.equal(normalize.classifyFresher({ title: 'Junior Developer', description: `${DESCRIPTIONS.medium} No prior work experience required. Our team has 10+ years of industry experience.` }).autoPublish, true);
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

test('mergeCollection auto-publishes eligible fresher roles, queues zero-experience non-technical roles and skips unproven jobs', () => {
  const rawJobs = [
    rawJob({ feedId: 'g-high', applyLink: 'https://boards.greenhouse.io/acme/jobs/1' }),
    rawJob({ feedId: 'g-medium', role: 'Backend Developer', description: DESCRIPTIONS.medium, applyLink: 'https://boards.greenhouse.io/acme/jobs/2' }),
    rawJob({ feedId: 'g-zero', role: 'Backend Developer', description: `${DESCRIPTIONS.medium} 0–2 years of experience.`, applyLink: 'https://boards.greenhouse.io/acme/jobs/2c' }),
    rawJob({ feedId: 'g-review', role: 'Marketing Associate', description: DESCRIPTIONS.review, applyLink: 'https://boards.greenhouse.io/acme/jobs/2b' }),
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
  assert.equal(merged.totals.published, 3);
  assert.equal(merged.totals.queued, 1);
  assert.equal(merged.totals.skippedFresher, 2);
  assert.equal(merged.totals.skippedLocation, 2);
  assert.equal(merged.totals.expired, 0);
  const autoJobs = merged.jobs.filter((job) => job.source === 'auto');
  assert.equal(autoJobs.length, 3);
  assert.ok(autoJobs.every((job) => job.ingestion.status === 'published'));
  assert.equal(merged.queue.items.length, 1);
  assert.equal(merged.queue.items[0].status, 'pending');
  assert.equal(merged.queue.items[0].job.role, 'Marketing Associate');
  assert.ok(autoJobs.some((job) => job.role === 'Backend Developer' && job.ingestion.reason === 'zero-experience-required'));
  assert.equal(merged.jobs.find((job) => job.id === 'legacy-1').ingestion, undefined);
});

test('mergeCollection dedupes normalised links and role+company duplicates', () => {
  const existing = {
    id: 'existing-1',
    role: 'Software Engineer - Fresher',
    company: 'Acme',
    description: DESCRIPTIONS.high,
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

test('startup Greenhouse, Lever and Ashby postings keep fresher openings but skip experienced roles', () => {
  const gh = { id: 'greenhouse:startup', provider: 'greenhouse', name: 'Seed Startup' };
  const lever = { id: 'lever:startup', provider: 'lever', name: 'Lever Startup' };
  const ashby = { id: 'ashby:startup', provider: 'ashby', name: 'Ashby Startup' };
  const sources = [
    { source: gh, jobs: [providers.normalizeGreenhouseJob(gh, {
      id: 1, title: 'Frontend Engineer', location: { name: 'Bengaluru, India' },
      absolute_url: 'https://boards.greenhouse.io/startup/jobs/1', content: `<p>${DESCRIPTIONS.medium}</p><p>0&ndash;2 years of coding experience.</p>`,
    })] },
    { source: lever, jobs: [providers.normalizeLeverJob(lever, {
      id: '2', text: 'Graduate Engineer', categories: { location: 'Remote - India' },
      hostedUrl: 'https://jobs.lever.co/startup/2', descriptionPlain: DESCRIPTIONS.medium,
    })] },
    { source: ashby, jobs: [
      providers.normalizeAshbyJob(ashby, { id: '3', title: 'Platform Engineer', location: 'India', employmentType: 'Intern', jobUrl: 'https://jobs.ashbyhq.com/startup/3', descriptionPlain: DESCRIPTIONS.medium }),
      providers.normalizeAshbyJob(ashby, { id: '4', title: 'Forward Deployed Engineer', location: 'India', jobUrl: 'https://jobs.ashbyhq.com/startup/4', descriptionPlain: DESCRIPTIONS.medium }),
    ] },
  ];
  const { jobs, queue, totals } = collector.mergeCollection({ sourceResults: sources.map((result) => ({ ...result, ok: true })) });
  assert.deepEqual(jobs.map((job) => job.role), ['Frontend Engineer', 'Graduate Engineer', 'Platform Engineer']);
  assert.equal(queue.items.length, 0);
  assert.equal(totals.skippedFresher, 1);
});

test('stale non-fresher jobs are removed and cannot be approved from the review queue', () => {
  resetRuntime();
  const noSignal = rawJob({ role: 'Forward Deployed Engineer', description: DESCRIPTIONS.medium, feedId: 'stale' });
  const auto = normalize.buildJobRecord(noSignal, { id: 'stale', source: sourceResult().source });
  const manual = { ...auto, id: 'manual', source: 'manual' };
  const item = { id: 'review_stale', status: 'pending', job: auto };
  const queueFile = path.join(feedDir, 'review-queue.json');
  writeJobsFixture([auto, manual]);
  fs.writeFileSync(queueFile, JSON.stringify({ items: [item] }));
  assert.equal(collector.listReviewQueue().counts.pending, 0);
  assert.equal(collector.approveReviewItem(item.id).status, 409);
  const dryRun = collector.purgeNonFresherJobs({ dryRun: true });
  assert.equal(dryRun.removed, 1);
  assert.equal(dryRun.queueRemoved, 1);
  assert.equal(jobsStore.readJobs().length, 2);
  assert.equal(collector.approveAllReviewItems().approved, 0);
  fs.writeFileSync(queueFile, JSON.stringify({ items: [item] }));
  const cleaned = collector.purgeNonFresherJobs();
  assert.equal(cleaned.queueRemoved, 1);
  assert.deepEqual(collector.readReviewQueue().items, []);
  assert.deepEqual(jobsStore.readJobs().map((job) => job.id), ['manual']);
});

test('a posting edited in the ATS to require experience is removed on the next fetch', () => {
  const raw = rawJob({ feedId: 'changed' });
  const first = collector.mergeCollection({ sourceResults: [sourceResult({ jobs: [raw] })] });
  const next = collector.mergeCollection({
    existingJobs: first.jobs,
    sourceResults: [sourceResult({ jobs: [{ ...raw, description: `${DESCRIPTIONS.medium} At least 2 years of experience required.` }] })],
  });
  assert.equal(next.totals.removedNonFresher, 1);
  assert.equal(next.totals.skippedFresher, 1);
  assert.deepEqual(next.jobs, []);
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
  const mediumRaw = rawJob({ feedId: 'm1', role: 'Marketing Associate', description: DESCRIPTIONS.review, applyLink: 'https://boards.greenhouse.io/acme/jobs/m1' });
  const secondRaw = rawJob({ feedId: 'm2', role: 'Content Writer', description: DESCRIPTIONS.review, applyLink: 'https://boards.greenhouse.io/acme/jobs/m2' });
  const merged = collector.mergeCollection({
    existingJobs: [],
    sourceResults: [sourceResult({ jobs: [mediumRaw, secondRaw] })],
    now: new Date('2026-12-17T04:00:00.000Z'),
  });
  assert.equal(merged.queue.items.length, 2);
  fs.writeFileSync(path.join(feedDir, 'review-queue.json'), JSON.stringify(merged.queue, null, 2));

  const pending = collector.listReviewQueue({ status: 'pending' });
  assert.equal(pending.counts.pending, 2);

  const approve = collector.approveReviewItem(pending.items[0].id, { now: new Date('2026-12-17T04:30:00.000Z') });
  assert.equal(approve.ok, true);
  const jobs = jobsStore.readJobs();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].ingestion.status, 'published');
  assert.equal(jobs[0].ingestion.reviewedAt, '2026-12-17T04:30:00.000Z');
  assert.equal(jobs[0].ingestion.publishedAt, '2026-12-17T04:30:00.000Z');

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
  const rawA = rawJob({ feedId: 'all1', role: 'Marketing Associate', description: DESCRIPTIONS.review, applyLink: 'https://boards.greenhouse.io/acme/jobs/all1' });
  const rawB = rawJob({ feedId: 'all2', role: 'Content Writer', description: DESCRIPTIONS.review, applyLink: 'https://boards.greenhouse.io/acme/jobs/all2' });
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
    role: 'Marketing Associate',
    company: 'Acme',
    applyLink: 'https://boards.greenhouse.io/acme/jobs/all1',
    postedAt: '2026-12-17T03:00:00.000Z',
  }]);

  const bulk = collector.approveAllReviewItems({ reviewer: 'admin', now: new Date('2026-12-17T04:30:00.000Z') });
  assert.equal(bulk.ok, true);
  assert.equal(bulk.totalPending, 2);
  assert.equal(bulk.approved, 1);
  assert.equal(bulk.alreadyPublished, 1);
  assert.equal(bulk.failed, 0);
  const jobs = jobsStore.readJobs();
  assert.equal(jobs.length, 2);
  assert.ok(jobs.some((job) => job.id === 'existing-all1'));
  assert.ok(jobs.some((job) => job.role === 'Content Writer' && job.ingestion.status === 'published'));
  const counts = collector.listReviewQueue({ status: 'all' });
  assert.equal(counts.counts.pending, 0);
  assert.equal(counts.counts.approved, 2);
  assert.equal(collector.approveAllReviewItems().approved, 0);
});

test('autoPromotePendingReview publishes legacy technical queue items without admin action and keeps review-only items', () => {
  resetRuntime();
  const addedAt = '2026-12-17T02:15:00.000Z';
  const queuedItem = (id, raw, reason = 'no-minimum-stated') => {
    const record = normalize.buildJobRecord(raw, {
      source: { id: 'greenhouse:acme', provider: 'greenhouse', token: 'acme', name: 'Acme' },
      now: new Date(addedAt),
      id,
    });
    record.ingestion = {
      ...record.ingestion,
      status: 'pending-review',
      confidence: 'medium',
      autoPublish: false,
      reason,
    };
    return { id: `review_${id}`, status: 'pending', sourceId: 'greenhouse:acme', addedAt, updatedAt: addedAt, job: record };
  };
  const techRaw = rawJob({
    feedId: 'legacy-tech',
    role: 'Backend Developer',
    description: DESCRIPTIONS.high,
    applyLink: 'https://boards.greenhouse.io/acme/jobs/legacy-tech',
  });
  const reviewRaw = rawJob({
    feedId: 'legacy-review',
    role: 'Marketing Associate',
    description: DESCRIPTIONS.review,
    applyLink: 'https://boards.greenhouse.io/acme/jobs/legacy-review',
  });
  fs.writeFileSync(path.join(feedDir, 'review-queue.json'), JSON.stringify({
    version: 1,
    updatedAt: addedAt,
    items: [queuedItem('legacy-tech', techRaw), queuedItem('legacy-review', reviewRaw, 'review-only')],
  }, null, 2));

  const at = new Date('2026-12-17T04:10:00.000Z');
  const first = collector.autoPromotePendingReview({ now: at });
  assert.equal(first.promoted, 1);
  assert.equal(first.pending, 1);
  const jobs = jobsStore.readJobs();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].role, 'Backend Developer');
  assert.equal(jobs[0].ingestion.status, 'published');
  assert.equal(jobs[0].ingestion.autoApproved, true);
  assert.equal(jobs[0].ingestion.reviewedAt, at.toISOString());
  const counts = collector.listReviewQueue({ status: 'all' }).counts;
  assert.equal(counts.pending, 1);
  assert.equal(counts.approved, 1);

  const second = collector.autoPromotePendingReview({ now: new Date('2026-12-17T04:20:00.000Z') });
  assert.equal(second.promoted, 0);
  assert.equal(second.pending, 1);
  assert.equal(jobsStore.readJobs().length, 1);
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

test('digest matcher counts jobs by the user local day, ranks eligible matches and reports strong matches separately', () => {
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
  assert.equal(digest.matchedCount, 2);
  assert.equal(digest.batchMatchCount, 2);
  assert.equal(byId.job_yesterday, undefined);
  assert.equal(digest.topMatches[0].applyLink, 'https://example.com/apply/strong');

  const strict = matcher.buildDailyDigest({ profile, resume, jobs: [strongJob], now, timezone: 'Asia/Kolkata', threshold: 100 });
  assert.equal(strict.strongMatchCount, 0);
  // The job still matches profile + batch; it is simply not a "strong" match.
  assert.equal(strict.matchedCount, 1);
  assert.equal(strict.topMatches.length, 1);
  assert.equal(strict.topMatches[0].strong, false);

  const empty = matcher.buildDailyDigest({ profile: {}, resume: null, jobs: [strongJob], now, timezone: 'Asia/Kolkata' });
  assert.equal(empty.profileReady, false);
  assert.equal(empty.matchedCount, 0);
  assert.equal(empty.strongMatchCount, 0);
});

test('digest orders eligible matches strictly by job match score descending; mismatched batch is excluded', () => {
  const now = new Date('2026-12-17T04:00:00.000Z');
  const base = {
    company: 'Acme',
    location: 'Bengaluru, India',
    postedAt: '2026-12-17T02:30:00.000Z',
    filters: { location: 'Bengaluru, India', experience: 'Freshers', workMode: 'On-site', type: 'Full Time', experienceLabel: '0-1 years', experienceMin: 0, experienceMax: 1 },
  };
  const batchLowerScore = {
    ...base,
    id: 'job_batch_lower',
    role: 'Data Operations Associate',
    description: 'Fresher role for the 2026 batch. Work with SQL, Python and spreadsheets to maintain reporting.',
    applyLink: 'https://example.com/apply/batch-lower',
    mustHaveSkills: ['SQL', 'Python'],
  };
  const genericHigherScore = {
    ...base,
    id: 'job_generic_higher',
    role: 'Software Engineer - Fresher',
    description: 'We are hiring fresher software engineers with React, Node.js, JavaScript, MongoDB, SQL and Git. 0-1 years experience.',
    applyLink: 'https://example.com/apply/generic-higher',
    mustHaveSkills: ['React', 'Node.js', 'JavaScript', 'MongoDB'],
  };
  const batchMismatch = {
    ...base,
    id: 'job_batch_mismatch',
    role: 'Software Engineer - Fresher',
    description: 'Only 2025 batch graduates should apply. React, Node.js, JavaScript, MongoDB, SQL and Git. 0-1 years experience.',
    applyLink: 'https://example.com/apply/batch-mismatch',
    mustHaveSkills: ['React', 'Node.js', 'JavaScript', 'MongoDB'],
  };
  const digest = matcher.buildDailyDigest({
    profile: { ...profile, batch: '2026' },
    resume,
    jobs: [genericHigherScore, batchLowerScore, batchMismatch],
    now,
    timezone: 'Asia/Kolkata',
    threshold: 70,
    topN: 1,
    maxMatches: 5,
  });
  assert.equal(digest.graduationYears.includes(2026), true);
  assert.equal(digest.matchedCount, 2);
  assert.equal(digest.batchMatchCount, 1);
  assert.equal(digest.topMatches[0].jobId, 'job_generic_higher');
  assert.equal(digest.topMatches[0].batchMatch, false);
  assert.equal(digest.remainingMatches[0].jobId, 'job_batch_lower');
  assert.equal(digest.remainingMatches[0].batchMatch, true);
  assert.equal(digest.remainingMatches.some((m) => m.jobId === 'job_batch_mismatch'), false);
  assert.ok(digest.topMatches[0].score > digest.remainingMatches[0].score, 'higher job match score must rank first even for a newer/batch role');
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
      batchMatch: true,
      matchedBatchYears: [2026],
      matchedSkills: ['React', 'Node.js'],
    }],
    remainingMatches: [{
      jobId: 'job-2',
      role: 'Data Analyst',
      company: 'Beta',
      location: 'Hyderabad',
      score: 61,
      batchMatch: false,
      matchedSkills: ['SQL'],
    }],
    matchedCount: 2,
    batchMatchCount: 1,
  };
  const built = digestEmail.buildDigestEmail({ user: { email: 'u@example.com' }, profile, digest, now: new Date('2026-12-17T04:00:00Z') });
  assert.match(built.subject, /3 jobs today/);
  assert.match(built.subject, /2 strong matches/);
  assert.match(built.text, /Jobs posted today: 3/);
  assert.match(built.text, /Strong matches \(70%\+\): 2/);
  assert.match(built.text, /Matching jobs for your profile & batch: 2 \(1 batch-matched\)/);
  assert.match(built.text, /https:\/\/hamzooh\.com\/dashboard\/apply\/job%20id%2F1\?/);
  assert.ok(built.html.includes('&lt;b&gt;Software Engineer - Fresher&lt;/b&gt;'));
  assert.ok(built.html.includes('Acme &amp; Co'));
  assert.ok(!built.html.includes('<b>Software Engineer'));
  assert.match(built.html, /Open apply flow/);
  assert.ok(built.html.includes('Top matches for you'));
  assert.ok(built.html.includes('Batch match (2026)'));
  assert.ok(built.html.includes('More matching jobs, ranked next'));
  assert.ok(built.text.indexOf('1. <b>Software Engineer - Fresher</b>') < built.text.indexOf('2. Data Analyst'));
  assert.equal(built.topMatches[0].jobId, 'job id/1');
  assert.equal(built.remainingMatches[0].jobId, 'job-2');
  assert.equal(built.remainingMatches[0].rank, undefined);

  const updateMail = digestEmail.buildDigestEmail({ user: { email: 'u@example.com' }, profile, digest, now: new Date('2026-12-17T05:00:00Z'), update: true });
  assert.match(updateMail.subject, /New fresher matches added today: 2 matches/);
  assert.ok(updateMail.html.includes('New matches for you'));
  assert.equal(digestEmail.applyFlowUrl('abc', { baseUrl: 'https://app.example/', dayKey: '2026-12-17' }), 'https://app.example/dashboard/apply/abc?utm_source=job_digest&utm_medium=email&utm_campaign=daily_fresher_digest&utm_date=2026-12-17');
});

test('shared dashboard ranking is score-descending for all eligible jobs, newer breaks ties, and mismatched batches are excluded', () => {
  assert.deepEqual(jobRanking.extractProfileGraduationYears({ batch: '2026', education: [{ graduationYear: '2024' }] }), [2024, 2026]);
  assert.deepEqual(jobRanking.extractProfileGraduationYears({ batch: '2026' }), [2026]);
  assert.deepEqual(jobMatch.parseGraduationYears('Open to 2025/2026/2027 batch'), [2025, 2026, 2027]);
  assert.deepEqual(jobMatch.parseGraduationYears('2024-2026 graduates'), [2024, 2025, 2026]);
  assert.deepEqual(jobMatch.parseGraduationYears('Only 2025 batch graduates'), [2025]);

  const now = new Date('2026-12-17T04:00:00.000Z');
  const jobBase = {
    company: 'Acme',
    location: 'Bengaluru, India',
    postedAt: '2026-12-17T02:30:00.000Z',
    filters: { location: 'Bengaluru, India', experience: 'Freshers', workMode: 'On-site', type: 'Full Time', experienceLabel: '0-1 years', experienceMin: 0, experienceMax: 1 },
  };
  const batchJob = {
    ...jobBase,
    id: 'batch_lower',
    role: 'Data Operations Associate',
    description: 'Fresher role for the 2026 batch. Work with SQL, Python and spreadsheets to maintain reporting.',
    applyLink: 'https://example.com/apply/batch',
    mustHaveSkills: ['SQL', 'Python'],
  };
  const genericJob = {
    ...jobBase,
    id: 'generic_higher',
    role: 'Software Engineer - Fresher',
    description: 'We are hiring fresher software engineers with React, Node.js, JavaScript, MongoDB, SQL and Git. 0-1 years experience.',
    applyLink: 'https://example.com/apply/generic',
    mustHaveSkills: ['React', 'Node.js', 'JavaScript', 'MongoDB'],
  };
  const mismatchJob = {
    ...jobBase,
    id: 'mismatch',
    role: 'Software Engineer - Fresher',
    description: 'Only 2025 batch graduates should apply. React, Node.js, JavaScript, MongoDB, SQL and Git. 0-1 years experience.',
    applyLink: 'https://example.com/apply/mismatch',
    mustHaveSkills: ['React', 'Node.js', 'JavaScript', 'MongoDB'],
  };
  const scored = [genericJob, batchJob, mismatchJob].map((job) => ({
    ...job,
    matchResult: jobMatch.scoreJobMatch(profile, job, { resume }),
  }));
  const ranked = jobRanking.rankMatchedJobs(scored, profile);
  assert.equal(ranked.length, 2);
  assert.equal(ranked[0].id, 'generic_higher');
  assert.equal(ranked[0].matchRank, 1);
  assert.equal(ranked[0].batchMatch, false);
  assert.equal(ranked[1].id, 'batch_lower');
  assert.equal(ranked[1].matchRank, 2);
  assert.equal(ranked[1].batchMatch, true);
  assert.ok(ranked[0].matchResult.score > ranked[1].matchResult.score);

  // Newly posted jobs are ranked by their match score too: a newer, lower
  // score job never jumps above an older, higher score job. Exact score ties
  // use the newer posting.
  const tieOlder = {
    id: 'tie_older',
    title: 'Software Engineer - Fresher',
    company: 'Acme',
    postedAt: '2026-12-10T02:30:00.000Z',
    matchResult: { status: 'scored', score: 80 },
  };
  const tieNewer = { ...tieOlder, id: 'tie_newer', postedAt: '2026-12-17T02:30:00.000Z' };
  const newerLower = { ...tieOlder, id: 'newer_lower', postedAt: '2026-12-18T02:30:00.000Z', matchResult: { status: 'scored', score: 40 } };
  const ordered = jobRanking.rankMatchedJobs([newerLower, tieOlder, tieNewer], {});
  assert.deepEqual(ordered.map((job) => job.id), ['tie_newer', 'tie_older', 'newer_lower']);

  // Application/activity rows share the same ordering (score descending, then
  // newer activity), and unscored rows stay below scored rows.
  const appRows = [
    { company: 'A', title: 'Support', matchScore: null, lastActivityAt: '2026-12-18T00:00:00.000Z' },
    { company: 'B', title: 'QA', matchScore: 55, lastActivityAt: '2026-12-17T00:00:00.000Z' },
    { company: 'C', title: 'Backend', matchScore: 69, lastActivityAt: '2026-12-10T00:00:00.000Z' },
  ].sort(jobRanking.compareByMatchScore);
  assert.deepEqual(appRows.map((row) => row.company), ['C', 'B', 'A']);

  // A profile that stores only `batch` (no education year) still passes the
  // mandatory graduation-year eligibility check.
  const batchOnlyProfile = { ...profile, batch: '2026', education: [] };
  const batchOnlyScore = jobMatch.scoreJobMatch(batchOnlyProfile, batchJob, { resume });
  assert.equal(batchOnlyScore.status, 'scored');
  assert.equal(batchOnlyScore.eligibility.checks.find((check) => check.label === 'Graduation year')?.status, 'pass');
  assert.ok(typeof now.getTime() === 'number');
});

test('resume versions keep the active resume first, then remaining versions newest-first', () => {
  const versions = [
    { id: 'old', name: 'old.pdf', uploadedAt: '2026-12-10T10:00:00.000Z', isActive: false },
    { id: 'active', name: 'active.pdf', uploadedAt: '2026-12-15T10:00:00.000Z', isActive: true },
    { id: 'newest', name: 'newest.pdf', uploadedAt: '2026-12-19T10:00:00.000Z', isActive: false },
    { id: 'middle', name: 'middle.pdf', uploadedAt: '2026-12-18T10:00:00.000Z', isActive: false },
  ];
  assert.deepEqual(
    resumeOrder.activeFirstThenNewest(versions).map((item) => item.id),
    ['active', 'newest', 'middle', 'old'],
  );
  assert.deepEqual(
    resumeOrder.newestFirst(versions).map((item) => item.id),
    ['newest', 'middle', 'active', 'old'],
  );
  // Selection changes move the active card to the top without reordering the rest.
  const switched = versions.map((item) => ({ ...item, isActive: item.id === 'old' }));
  assert.deepEqual(
    resumeOrder.activeFirstThenNewest(switched).map((item) => item.id),
    ['old', 'newest', 'middle', 'active'],
  );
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
    source: 'auto',
    postedAt: '2026-12-17T02:30:00.000Z',
    description: 'We are hiring fresher software engineers with React, Node.js, JavaScript, MongoDB, SQL and Git. 0-1 years experience. Bachelor degree 2026 batch.',
    applyLink: `https://example.com/apply/${id}`,
    mustHaveSkills: ['React', 'Node.js', 'JavaScript', 'MongoDB'],
    filters: { location: 'Bengaluru, India', experience: 'Freshers', workMode: 'On-site', type: 'Full Time', experienceLabel: '0-1 years', experienceMin: 0, experienceMax: 1 },
    ...overrides,
  });
  jobsStore.writeJobs(jobs);
}

function seedPostedJob(id = 'job_user', postedAt = '2026-12-17T02:30:00.000Z', overrides = {}) {
  seedTodayJob(id, {
    source: undefined,
    role: 'Frontend Developer - Fresher',
    company: 'User Posted Co',
    postedAt,
    applyLink: `https://example.com/user-posted/${id}`,
    ...overrides,
  });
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

  seedTodayJob('job_next_day', { postedAt: '2026-12-18T02:30:00.000Z' });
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

test('late-approved matching job sends a same-day digest update without duplicate emails', async () => {
  resetRuntime();
  setupDigestUser('usr_late');
  seedTodayJob('job_initial');
  const outbox = [];
  const transporter = {
    sendMail: async (message) => {
      outbox.push(message);
      return { messageId: `<late-${outbox.length}@test>` };
    },
  };
  const initial = await digestService.runDailyDigests({
    now: new Date('2026-12-17T04:00:00.000Z'),
    userIds: ['usr_late'],
    transporter,
    smtpConfig: FAKE_SMTP,
  });
  assert.equal(initial.sent, 1);
  assert.equal(outbox.length, 1);
  assert.match(outbox[0].html, /dashboard\/apply\/job_initial/);

  const addedAt = '2026-12-17T02:10:00.000Z';
  const queueItem = (reviewId, jobId, raw) => {
    const record = normalize.buildJobRecord(raw, {
      source: { id: 'greenhouse:acme', provider: 'greenhouse', token: 'acme', name: 'Acme' },
      now: new Date('2026-12-15T10:00:00.000Z'),
      id: jobId,
    });
    record.ingestion = { ...record.ingestion, status: 'pending-review', autoPublish: false, confidence: 'medium' };
    return { id: reviewId, status: 'pending', sourceId: 'greenhouse:acme', addedAt, updatedAt: addedAt, job: record };
  };

  const mismatchRaw = rawJob({
    feedId: 'late-mismatch',
    role: 'Software Engineer - Fresher',
    company: 'Beta Labs',
    description: `${DESCRIPTIONS.medium} Only 2025 batch graduates should apply.`,
    postedAt: '2026-12-15T10:00:00.000Z',
    applyLink: 'https://boards.greenhouse.io/acme/jobs/late-mismatch',
  });
  const matchRaw = rawJob({
    feedId: 'late-match',
    role: 'Software Engineer - Fresher',
    company: 'Gamma Tech',
    description: `${DESCRIPTIONS.high} This role targets the 2026 batch.`,
    postedAt: '2026-12-15T10:00:00.000Z',
    applyLink: 'https://boards.greenhouse.io/acme/jobs/late-match',
  });
  const mismatchItem = queueItem('review_mismatch', 'job_late_mismatch', mismatchRaw);
  const matchItem = queueItem('review_match', 'job_late_match', matchRaw);
  fs.writeFileSync(path.join(feedDir, 'review-queue.json'), JSON.stringify({
    version: 1,
    updatedAt: addedAt,
    items: [mismatchItem, matchItem],
  }, null, 2));

  // Approving a job for a different batch must not send a pointless update.
  const approvedMismatch = collector.approveReviewItem('review_mismatch', { now: new Date('2026-12-17T04:15:00.000Z') });
  assert.equal(approvedMismatch.ok, true);
  const afterMismatch = await digestService.runDailyDigests({
    now: new Date('2026-12-17T04:16:00.000Z'),
    userIds: ['usr_late'],
    transporter,
    smtpConfig: FAKE_SMTP,
    respectHour: true,
  });
  assert.equal(afterMismatch.sent, 0);
  assert.equal(afterMismatch.results[0].reason, 'already-sent');
  assert.equal(afterMismatch.results[0].newJobsChecked, 1);
  assert.equal(outbox.length, 1);

  // Approving after the 8 AM digest publishes a same-day update email.
  const approvedMatch = collector.approveReviewItem('review_match', { now: new Date('2026-12-17T04:30:00.000Z') });
  assert.equal(approvedMatch.ok, true);
  const update = await digestService.runDailyDigests({
    now: new Date('2026-12-17T04:31:00.000Z'),
    userIds: ['usr_late'],
    transporter,
    smtpConfig: FAKE_SMTP,
    respectHour: true,
  });
  assert.equal(update.sent, 1);
  assert.equal(update.results[0].update, true);
  assert.equal(update.results[0].matchedCount, 1);
  assert.match(update.results[0].subject, /New fresher matches added today: 1 match/);
  assert.equal(outbox.length, 2);
  assert.match(outbox[1].html, /dashboard\/apply\/job_late_match/);
  assert.doesNotMatch(outbox[1].html, /dashboard\/apply\/job_initial/);
  const record = digestStore.getDigestSendRecord('usr_late', '2026-12-17');
  assert.equal(record.status, 'sent');
  assert.ok(record.deliveredJobIds.includes('job_initial'));
  assert.ok(record.deliveredJobIds.includes('job_late_match'));
  assert.equal(record.update, true);

  // No new matching jobs -> no duplicate update on the next tick.
  const nextTick = await digestService.runDailyDigests({
    now: new Date('2026-12-17T04:40:00.000Z'),
    userIds: ['usr_late'],
    transporter,
    smtpConfig: FAKE_SMTP,
    respectHour: true,
  });
  assert.equal(nextTick.sent, 0);
  assert.equal(nextTick.results[0].reason, 'already-sent');
  assert.equal(outbox.length, 2);
});

test('daily digest sends no mail when no auto jobs posted today and ignores user-added links', async () => {
  resetRuntime();
  setupDigestUser('usr_zero');
  seedPostedJob('job_user_only');
  const outbox = [];
  const transporter = {
    sendMail: async (message) => {
      outbox.push(message);
      return { messageId: `<zero-${outbox.length}@test>` };
    },
  };
  const summary = await digestService.runDailyDigests({
    now: new Date('2026-12-17T04:00:00.000Z'),
    userIds: ['usr_zero'],
    transporter,
    smtpConfig: FAKE_SMTP,
    respectHour: true,
  });
  assert.equal(summary.sent, 0);
  assert.equal(outbox.length, 0);
  assert.equal(summary.results[0].status, 'skipped');
  assert.equal(summary.results[0].reason, 'no-new-jobs');
  assert.equal(summary.results[0].postedTodayCount, 0);
  assert.equal(digestStore.getDigestSendRecord('usr_zero', '2026-12-17'), null);
});

test('user-added job link after the daily digest does not send an immediate daily update mail', async () => {
  resetRuntime();
  setupDigestUser('usr_quiet');
  seedTodayJob('job_auto_am');
  const outbox = [];
  const transporter = {
    sendMail: async (message) => {
      outbox.push(message);
      return { messageId: `<quiet-${outbox.length}@test>` };
    },
  };
  const initial = await digestService.runDailyDigests({
    now: new Date('2026-12-17T04:00:00.000Z'),
    userIds: ['usr_quiet'],
    transporter,
    smtpConfig: FAKE_SMTP,
    respectHour: true,
  });
  assert.equal(initial.sent, 1);
  assert.equal(outbox.length, 1);

  seedPostedJob('job_user_pm', '2026-12-17T05:00:00.000Z');
  const afterPost = await digestService.runDailyDigests({
    now: new Date('2026-12-17T05:30:00.000Z'),
    userIds: ['usr_quiet'],
    transporter,
    smtpConfig: FAKE_SMTP,
    respectHour: true,
  });
  assert.equal(afterPost.sent, 0);
  assert.equal(afterPost.results[0].reason, 'already-sent');
  assert.equal(outbox.length, 1);
});

test('three-hourly newly posted mail covers only user-added jobs in the window, with new style, and never repeats', async () => {
  resetRuntime();
  setupDigestUser('usr_posted');
  seedTodayJob('job_auto_window', { postedAt: '2026-12-17T03:00:00.000Z' });
  seedPostedJob('job_user_window', '2026-12-17T03:30:00.000Z');
  seedPostedJob('job_user_old', '2026-12-16T20:00:00.000Z');
  const outbox = [];
  const transporter = {
    sendMail: async (message) => {
      outbox.push(message);
      return { messageId: `<posted-${outbox.length}@test>` };
    },
  };
  const now = new Date('2026-12-17T04:00:00.000Z');
  const first = await digestService.runNewlyPostedDigests({
    now,
    userIds: ['usr_posted'],
    transporter,
    smtpConfig: FAKE_SMTP,
  });
  assert.equal(first.ok, true);
  assert.equal(first.posted, 1);
  assert.equal(first.sent, 1);
  assert.equal(outbox.length, 1);
  assert.equal(outbox[0].to, 'usr_posted@example.com');
  assert.equal(outbox[0].subject, 'Newly posted jobs: 1 new job, 1 matched, 1 top matched');
  assert.match(outbox[0].html, /Newly posted jobs/);
  assert.match(outbox[0].html, /Matched jobs/);
  assert.match(outbox[0].html, /Top matched jobs/);
  assert.match(outbox[0].html, /dashboard\/apply\/job_user_window/);
  assert.doesNotMatch(outbox[0].html, /dashboard\/apply\/job_user_old/);
  assert.doesNotMatch(outbox[0].html, /dashboard\/apply\/job_auto_window/);
  assert.match(outbox[0].text, /Newly posted jobs:/);
  assert.match(outbox[0].text, /Matched jobs:/);
  assert.match(outbox[0].text, /Top matched jobs:/);
  assert.equal(digestStore.getPostedSendRecord('usr_posted').postedCount, 1);

  const repeat = await digestService.runNewlyPostedDigests({
    now: new Date('2026-12-17T04:10:00.000Z'),
    userIds: ['usr_posted'],
    transporter,
    smtpConfig: FAKE_SMTP,
  });
  assert.equal(repeat.sent, 0);
  assert.equal(repeat.results[0].reason, 'already-sent');
  assert.equal(outbox.length, 1);

  const quiet = await digestService.runNewlyPostedDigests({
    now: new Date('2026-12-17T08:00:00.000Z'),
    userIds: ['usr_posted'],
    transporter,
    smtpConfig: FAKE_SMTP,
  });
  assert.equal(quiet.posted, 0);
  assert.equal(quiet.sent, 0);
  assert.equal(quiet.results[0].reason, 'no-new-jobs');
  assert.equal(outbox.length, 1);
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
  seedTodayJob('job_hour');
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

/* ------------------------------------------------------------------ */
/* Applied-job lifecycle: visibility, expiry, per-user isolation      */
/* ------------------------------------------------------------------ */

test('application deadline parsing supports direct fields, jobDetails and description formats', () => {
  assert.equal(
    lifecycle.extractDeadlineAt({ description: 'Fresher role\n⏳ Deadline\n30 Dec 2026' }),
    '2026-12-30T23:59:59.999Z',
  );
  assert.equal(
    lifecycle.extractDeadlineAt({ description: 'Apply before 30 Dec 2026' }),
    '2026-12-30T23:59:59.999Z',
  );
  assert.equal(
    lifecycle.extractDeadlineAt({ jobDetails: [{ label: 'Application Deadline', value: '15 Jan 2027' }] }),
    '2027-01-15T23:59:59.999Z',
  );
  assert.equal(lifecycle.extractDeadlineAt({ deadlineAt: '2027-02-03' }), '2027-02-03T23:59:59.999Z');
  assert.equal(lifecycle.extractDeadlineAt({ description: 'No closing date mentioned here.' }), null);
});

test('closed posting without deadline expires 7 days after closure; non-authoritative sync keeps it open', () => {
  const job = {
    id: 'job_no_deadline',
    title: 'Analyst',
    company: 'Acme',
    applyLink: 'https://example.com/apply/no-deadline',
    description: 'Fresher analyst role',
  };
  const app = {
    id: 'app_nd',
    jobId: job.id,
    title: job.title,
    company: job.company,
    status: 'Applied',
    appliedAt: '2026-12-10T00:00:00.000Z',
    jobSnapshot: lifecycle.buildJobSnapshot(job),
  };

  // A partial local list (not authoritative) must not close a missing posting.
  const nonAuth = lifecycle.reconcileApplications([app], {
    activeJobs: [],
    authoritative: false,
    now: new Date('2026-12-20T00:00:00.000Z'),
  });
  assert.equal(nonAuth.apps.length, 1);
  assert.equal(nonAuth.apps[0].closedAt, undefined);

  // Admin removal passes explicit closedJobIds.
  const explicit = lifecycle.reconcileApplications([app], {
    activeJobs: [],
    authoritative: false,
    closedJobIds: [job.id],
    now: new Date('2026-12-20T00:00:00.000Z'),
  });
  assert.equal(explicit.apps[0].closedAt, '2026-12-20T00:00:00.000Z');

  // Authoritative server sync marks the missing posting closed.
  const closed = lifecycle.reconcileApplications([app], {
    activeJobs: [],
    authoritative: true,
    now: new Date('2026-12-20T00:00:00.000Z'),
  });
  assert.equal(closed.apps.length, 1);
  assert.equal(closed.apps[0].closedAt, '2026-12-20T00:00:00.000Z');
  assert.equal(closed.apps[0].expiresAt, '2026-12-27T00:00:00.000Z');

  const shaped = lifecycle.applicationToJob(closed.apps[0]);
  assert.equal(shaped.applied, true);
  assert.equal(shaped.closed, true);
  assert.equal(shaped.expiresAt, '2026-12-27T00:00:00.000Z');

  // Stays visible through 7 days, expires at the 7-day boundary.
  assert.equal(lifecycle.isApplicationExpired(closed.apps[0], new Date('2026-12-26T23:59:59.999Z')), false);
  assert.equal(lifecycle.isApplicationExpired(closed.apps[0], new Date('2026-12-27T00:00:00.000Z')), true);

  const expired = lifecycle.reconcileApplications(closed.apps, {
    activeJobs: [],
    authoritative: true,
    now: new Date('2026-12-27T00:00:00.000Z'),
  });
  assert.equal(expired.apps.length, 0);
  assert.equal(expired.removed.length, 1);
  assert.equal(expired.tombstones[0].jobId, job.id);
  assert.equal(expired.tombstones[0].reason, 'closed');

  // A live posting that reappears clears the closure marker.
  const reopened = lifecycle.reconcileApplications(closed.apps, {
    activeJobs: [job],
    authoritative: true,
    now: new Date('2026-12-21T00:00:00.000Z'),
  });
  assert.equal(reopened.apps.length, 1);
  assert.equal(reopened.apps[0].closedAt, undefined);
  assert.equal(reopened.apps[0].expiresAt, undefined);
});

test('expired applied job is removed per user, tombstoned, hidden from tracker, and not resurrected', () => {
  const memory = new Map();
  const previousStorage = globalThis.localStorage;
  const previousWindow = globalThis.window;
  globalThis.localStorage = {
    getItem: (key) => (memory.has(key) ? memory.get(key) : null),
    setItem: (key, value) => memory.set(key, String(value)),
    removeItem: (key) => memory.delete(key),
    key: (index) => [...memory.keys()][index] ?? null,
    get length() { return memory.size; },
  };
  globalThis.window = { dispatchEvent: () => true };

  const signIn = (id) => globalThis.localStorage.setItem('wayin_user', JSON.stringify({ id }));
  const job = {
    id: 'job_lifecycle',
    title: 'Software Engineer - Fresher',
    company: 'Acme',
    location: 'Bengaluru',
    applyLink: 'https://example.com/apply/lifecycle',
    description: 'Fresher role\n⏳ Deadline\n30 Dec 2026',
    skills: ['React'],
    requiredSkills: ['React'],
  };
  const appPayload = {
    title: job.title,
    company: job.company,
    jobId: job.id,
    jobUrl: job.applyLink,
    status: 'Applied',
    stage: 'apply',
  };

  try {
    signIn('user_a');
    api.applyProgressStore.mark(job.id, 'tailor');
    api.applyProgressStore.mark(job.id, 'apply');
    api.applicationStore.add(appPayload, { job });
    assert.equal(api.applicationStore.getApplied().length, 1);
    assert.equal(api.applicationStore.getAppliedJobs()[0].deadlineAt, '2026-12-30T23:59:59.999Z');

    // User B has their own application for the same posting.
    signIn('user_b');
    api.applicationStore.add(appPayload, { job });
    assert.equal(api.applicationStore.getApplied().length, 1);

    signIn('user_a');
    // Live posting: snapshot refreshed, not closed.
    let result = api.applicationStore.reconcile({
      activeJobs: [job],
      authoritative: true,
      now: new Date('2026-12-20T00:00:00.000Z'),
    });
    assert.equal(result.remaining.length, 1);
    assert.equal(result.remaining[0].closedAt, undefined);

    // Posting removed server-side: kept as Applied + closed through the deadline.
    result = api.applicationStore.reconcile({
      activeJobs: [],
      authoritative: true,
      now: new Date('2026-12-21T00:00:00.000Z'),
    });
    assert.equal(result.removed.length, 0);
    const shaped = api.applicationStore.getAppliedJobs(new Date('2026-12-22T00:00:00.000Z'))[0];
    assert.equal(shaped.applied, true);
    assert.equal(shaped.closed, true);
    assert.equal(shaped.id, job.id);
    assert.equal(shaped.expiresAt, '2026-12-30T23:59:59.999Z');

    const entriesClosed = jobTracker.buildTrackerEntries({});
    assert.equal(entriesClosed.length, 1);
    assert.equal(entriesClosed[0].closed, true);
    assert.equal(entriesClosed[0].status, 'Applied');
    assert.equal(entriesClosed[0].expiresAt, '2026-12-30T23:59:59.999Z');

    // Still visible one millisecond before the deadline.
    api.applicationStore.reconcile({
      activeJobs: [],
      authoritative: true,
      now: new Date('2026-12-30T23:59:59.000Z'),
    });
    assert.equal(api.applicationStore.getApplied().length, 1);

    // After the deadline: removed for user A only; apply stage cleared; resume stage kept.
    result = api.applicationStore.reconcile({
      activeJobs: [],
      authoritative: true,
      now: new Date('2026-12-31T00:00:00.000Z'),
    });
    assert.equal(result.removed.length, 1);
    assert.equal(api.applicationStore.getApplied().length, 0);
    assert.equal(api.applyProgressStore.get(job.id).apply, undefined);
    assert.ok(api.applyProgressStore.get(job.id).tailor);
    assert.equal(jobTracker.buildTrackerEntries({}).length, 0);

    const tombstonesA = JSON.parse(localStorage.getItem('hamzooh_acct:user_a:wayin_expired_applications') || '[]');
    assert.equal(tombstonesA.length, 1);
    assert.equal(tombstonesA[0].jobId, job.id);
    assert.equal(tombstonesA[0].reason, 'deadline');
    assert.equal(localStorage.getItem('hamzooh_acct:user_b:wayin_expired_applications'), null);

    // Stale reconciliation (email/task/detection) cannot recreate the expired application.
    api.applicationStore.add(
      { ...appPayload, appliedViaExtension: true },
      { job, reconcile: true },
    );
    assert.equal(api.applicationStore.getApplied().length, 0);

    // User B's own record is untouched by A's expiry.
    signIn('user_b');
    assert.equal(api.applicationStore.getApplied().length, 1);

    // An explicit re-apply clears the old tombstone for that user.
    signIn('user_a');
    api.applicationStore.add(appPayload, { job });
    assert.equal(api.applicationStore.getApplied().length, 1);
    assert.equal(api.applicationStore.isTombstoned({ jobId: job.id }), false);
  } finally {
    globalThis.localStorage = previousStorage;
    globalThis.window = previousWindow;
  }
});

test('job tracker shows sent LinkedIn outreach on the matching job, including LinkedIn-only jobs', () => {
  const memory = new Map();
  const previousStorage = globalThis.localStorage;
  const previousWindow = globalThis.window;
  globalThis.localStorage = {
    getItem: (key) => (memory.has(key) ? memory.get(key) : null),
    setItem: (key, value) => memory.set(key, String(value)),
    removeItem: (key) => memory.delete(key),
    clear: () => memory.clear(),
    get length() { return memory.size; },
    key: (index) => [...memory.keys()][index] ?? null,
  };
  globalThis.window = { dispatchEvent: () => true };
  const signIn = (id) => globalThis.localStorage.setItem('wayin_user', JSON.stringify({ id }));

  try {
    signIn('user_a');
    api.resumeStore.add({
      name: 'sw-resume.pdf',
      title: 'Software Engineer',
      company: 'Acme',
      jobId: 'job_sw',
      jobUrl: 'https://acme.example/jobs/sw',
      isActive: true,
    });
    api.resumeStore.add({
      name: 'da-resume.pdf',
      title: 'Data Analyst',
      company: 'Acme',
      jobId: 'job_da',
      jobUrl: 'https://acme.example/jobs/da',
      isActive: false,
    });

    const linkedin = [
      {
        id: 'li_sw',
        name: 'Ravi Kumar',
        company: 'Acme',
        role: 'Software Engineer',
        status: 'pending',
        sentDate: '2026-12-22T10:00:00.000Z',
        jobId: 'job_sw',
        jobRecordId: 'job_sw',
        jobUrl: 'https://acme.example/jobs/sw',
        jobTitle: 'Software Engineer',
        jobCompany: 'Acme',
        campaignId: 'camp_sw',
      },
      {
        // Stage 1.5 alumni request for the other Acme job.
        id: 'li_da_alumni',
        name: 'Priya Sharma',
        company: 'Acme',
        role: 'Data Analyst',
        status: 'accepted',
        sentDate: '2026-12-22T11:00:00.000Z',
        jobId: 'job_da',
        jobRecordId: 'job_da',
        jobUrl: 'https://acme.example/jobs/da',
        jobTitle: 'Data Analyst',
        jobCompany: 'Acme',
        campaignId: 'camp_da',
      },
      {
        // Outreach for a job that has no resume/application saved yet.
        id: 'li_globex',
        name: 'Arjun Rao',
        company: 'Globex',
        role: 'Backend Intern',
        status: 'pending',
        sentDate: '2026-12-22T12:00:00.000Z',
        jobId: 'job_globex',
        jobRecordId: 'job_globex',
        jobUrl: 'https://globex.example/jobs/backend-intern',
        jobTitle: 'Backend Intern',
        jobCompany: 'Globex',
        campaignId: 'camp_globex',
      },
      {
        // Same job as job_da, identified by posting URL only.
        id: 'li_da_url',
        name: 'Neha Verma',
        company: 'Acme',
        role: 'Data Analyst',
        status: 'pending',
        sentDate: '2026-12-22T13:00:00.000Z',
        jobUrl: 'https://acme.example/jobs/da?utm_source=linkedin',
        jobTitle: 'Data Analyst',
        jobCompany: 'Acme',
      },
    ];

    const entries = jobTracker.buildTrackerEntries({ linkedin });
    const sw = entries.find((entry) => entry.jobId === 'job_sw');
    const da = entries.find((entry) => entry.jobId === 'job_da');
    const globex = entries.find((entry) => entry.jobId === 'job_globex');

    assert.ok(sw, 'resume-tracked Software Engineer job still exists');
    assert.equal(sw.title, 'Software Engineer');
    assert.equal(sw.resumeCount, 1);
    assert.equal(sw.linkedin.sent, 1, 'only the Software Engineer request counts for this job');
    assert.deepEqual(sw.linkedin.contacts.map((contact) => contact.name), ['Ravi Kumar']);
    assert.equal(sw.status, 'Outreach');
    assert.equal(sw.stages.linkedin, true);

    assert.ok(da, 'resume-tracked Data Analyst job still exists');
    assert.equal(da.linkedin.sent, 2, 'alumni note + URL-only record attach to Data Analyst');
    assert.equal(da.linkedin.accepted, 1);
    assert.deepEqual(
      da.linkedin.contacts.map((contact) => contact.name).sort(),
      ['Neha Verma', 'Priya Sharma'],
    );
    assert.equal(da.status, 'Outreach');

    assert.ok(globex, 'LinkedIn outreach seeds a tracker entry even without a saved resume');
    assert.equal(globex.title, 'Backend Intern');
    assert.equal(globex.company, 'Globex');
    assert.equal(globex.jobUrl, 'https://globex.example/jobs/backend-intern');
    assert.equal(globex.resumeCount, 0);
    assert.equal(globex.linkedin.sent, 1);
    assert.equal(globex.linkedin.pending, 1);
    assert.deepEqual(globex.linkedin.contacts.map((contact) => contact.name), ['Arjun Rao']);
    assert.equal(globex.status, 'Outreach');
    assert.equal(globex.stages.linkedin, true);

    // Local tracker storage stays per-account.
    signIn('user_b');
    assert.equal(jobTracker.buildTrackerEntries({}).length, 0);
  } finally {
    globalThis.localStorage = previousStorage;
    globalThis.window = previousWindow;
  }
});

test('tracker in-progress LinkedIn records without job context keep legacy company matching', () => {
  const memory = new Map();
  const previousStorage = globalThis.localStorage;
  const previousWindow = globalThis.window;
  globalThis.localStorage = {
    getItem: (key) => (memory.has(key) ? memory.get(key) : null),
    setItem: (key, value) => memory.set(key, String(value)),
    removeItem: (key) => memory.delete(key),
    clear: () => memory.clear(),
    get length() { return memory.size; },
    key: (index) => [...memory.keys()][index] ?? null,
  };
  globalThis.window = { dispatchEvent: () => true };
  try {
    globalThis.localStorage.setItem('wayin_user', JSON.stringify({ id: 'user_a' }));
    api.resumeStore.add({
      name: 'resume.pdf',
      title: 'Software Engineer',
      company: 'Acme',
      jobId: 'job_legacy',
      jobUrl: 'https://acme.example/jobs/legacy',
      isActive: true,
    });
    const entries = jobTracker.buildTrackerEntries({
      linkedin: [
        { id: 'old_1', name: 'Legacy Contact', company: 'Acme', role: 'Outreach', status: 'pending' },
        {
          id: 'other_job',
          name: 'Other Job Contact',
          company: 'Acme',
          role: 'Data Analyst',
          status: 'pending',
          jobId: 'job_other',
          jobUrl: 'https://acme.example/jobs/other',
          jobTitle: 'Data Analyst',
          jobCompany: 'Acme',
        },
      ],
    });
    assert.equal(entries.length, 2, 'job-aware record stays separate from the legacy entry');
    const legacy = entries.find((entry) => entry.jobId === 'job_legacy');
    // Legacy record has no job identity, so it stays company-level as before;
    // the job-aware record must not leak onto the other job.
    assert.deepEqual(legacy.linkedin.contacts.map((contact) => contact.name), ['Legacy Contact']);
    const other = entries.find((entry) => entry.jobId === 'job_other');
    assert.deepEqual(
      other.linkedin.contacts.map((contact) => contact.name).sort(),
      ['Legacy Contact', 'Other Job Contact'],
    );
  } finally {
    globalThis.localStorage = previousStorage;
    globalThis.window = previousWindow;
  }
});

test('tracker keeps distinct jobs with similar URLs or the same title separate', () => {
  const memory = new Map();
  const previousStorage = globalThis.localStorage;
  const previousWindow = globalThis.window;
  globalThis.localStorage = {
    getItem: (key) => (memory.has(key) ? memory.get(key) : null),
    setItem: (key, value) => memory.set(key, String(value)),
    removeItem: (key) => memory.delete(key),
    clear: () => memory.clear(),
    get length() { return memory.size; },
    key: (index) => [...memory.keys()][index] ?? null,
  };
  globalThis.window = { dispatchEvent: () => true };
  try {
    globalThis.localStorage.setItem('wayin_user', JSON.stringify({ id: 'user_a' }));
    api.resumeStore.add({
      name: 'resume.pdf',
      title: 'Software Engineer',
      company: 'Acme',
      jobId: 'job_10',
      jobUrl: 'https://acme.example/jobs/10?utm_source=linkedin',
      isActive: true,
    });
    const entries = jobTracker.buildTrackerEntries({
      linkedin: [
        {
          id: 'a',
          name: 'Contact Ten',
          company: 'Acme',
          role: 'Software Engineer',
          status: 'pending',
          jobId: 'job_10',
          jobUrl: 'https://acme.example/jobs/10?utm_source=linkedin',
          jobTitle: 'Software Engineer',
          jobCompany: 'Acme',
        },
        {
          id: 'b',
          name: 'Contact One',
          company: 'Acme',
          role: 'Software Engineer',
          status: 'pending',
          jobId: 'job_1',
          jobUrl: 'https://acme.example/jobs/1',
          jobTitle: 'Software Engineer',
          jobCompany: 'Acme',
        },
        {
          id: 'c',
          name: 'Contact Eleven',
          company: 'Acme',
          role: 'Software Engineer',
          status: 'pending',
          jobId: 'job_11',
          jobUrl: 'https://acme.example/jobs/11',
          jobTitle: 'Software Engineer',
          jobCompany: 'Acme',
        },
      ],
    });

    assert.equal(entries.length, 3, 'same company + title must not merge distinct postings');
    const ten = entries.find((entry) => entry.jobId === 'job_10');
    const one = entries.find((entry) => entry.jobId === 'job_1');
    const eleven = entries.find((entry) => entry.jobId === 'job_11');
    assert.deepEqual(ten.linkedin.contacts.map((contact) => contact.name), ['Contact Ten']);
    assert.deepEqual(one.linkedin.contacts.map((contact) => contact.name), ['Contact One']);
    assert.deepEqual(eleven.linkedin.contacts.map((contact) => contact.name), ['Contact Eleven']);
    assert.equal(ten.resumeCount, 1);
    assert.equal(one.resumeCount, 0);
    assert.equal(eleven.resumeCount, 0);
  } finally {
    globalThis.localStorage = previousStorage;
    globalThis.window = previousWindow;
  }
});
