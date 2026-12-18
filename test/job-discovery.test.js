import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

/* ------------------------------------------------------------------ */
/* Isolated runtime                                                    */
/* ------------------------------------------------------------------ */

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hamzooh-discovery-'));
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
  JOB_SCHEDULER_ENABLED: 'true',
});
for (const key of [
  'BRAVE_SEARCH_API_KEY', 'BRAVE_API_KEY', 'SERPAPI_KEY', 'SERPAPI_API_KEY',
  'BING_SEARCH_API_KEY', 'BING_SEARCH_V7_SUBSCRIPTION_KEY', 'BING_API_KEY',
  'TAVILY_API_KEY', 'EXA_API_KEY', 'GOOGLE_CSE_API_KEY', 'GOOGLE_SEARCH_API_KEY',
  'GOOGLE_CSE_CX', 'GOOGLE_SEARCH_CX', 'ADMIN_DEV_BYPASS',
]) delete process.env[key];

const itRoles = await import('../lib/job-feed/it-roles.js');
const verifier = await import('../lib/job-feed/verifier.js');
const http = await import('../lib/job-feed/http.js');
const registryMod = await import('../lib/job-feed/company-registry.js');
const portal = await import('../lib/job-feed/career-portal.js');
const extractor = await import('../lib/job-feed/extractor.js');
const discovery = await import('../lib/job-feed/discovery.js');
const collector = await import('../lib/job-feed/collector.js');
const pipeline = await import('../lib/job-feed/pipeline.js');
const providers = await import('../lib/job-feed/providers.js');
const normalize = await import('../lib/job-feed/normalize.js');
const routes = await import('../lib/job-automation-routes.js');

function resetRuntime() {
  fs.rmSync(feedDir, { recursive: true, force: true });
  fs.mkdirSync(feedDir, { recursive: true });
  fs.writeFileSync(jobsFile, '[]');
  fs.writeFileSync(sourcesFile, JSON.stringify({ version: 1, sources: [] }));
  fs.writeFileSync(employeesFile, '[]');
  http.resetHostState();
}

function mockResponse({ status = 200, body = '', url = '', contentType = 'text/html' } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    url,
    headers: { get: (name) => String(name).toLowerCase() === 'content-type' ? contentType : '' },
    text: async () => body,
    json: async () => JSON.parse(body),
  };
}

const FRESH_DESC = 'We are hiring fresher software engineers to build web applications with React, Node.js, JavaScript, MongoDB and SQL. This is an entry level role for 2026 graduates with 0-1 years experience. You will work with senior engineers on real products and learn full stack development.';

/* ------------------------------------------------------------------ */
/* IT role gate                                                        */
/* ------------------------------------------------------------------ */

test('IT role classifier accepts technical roles and rejects non-IT titles even with tech descriptions', () => {
  assert.equal(itRoles.classifyItRole({ title: 'Software Engineer - Fresher', description: FRESH_DESC }).isIt, true);
  assert.equal(itRoles.classifyItRole({ title: 'Backend Developer', description: FRESH_DESC }).family, 'backend');
  assert.equal(itRoles.classifyItRole({ title: 'Data Analyst', description: '' }).family, 'data');
  assert.equal(itRoles.classifyItRole({ title: 'QA Engineer', description: '' }).family, 'qa');
  assert.equal(itRoles.classifyItRole({ title: 'Machine Learning Engineer', description: '' }).family, 'ai-ml');
  assert.equal(itRoles.classifyItRole({ title: 'DevOps Engineer', description: '' }).family, 'devops-cloud');
  assert.equal(itRoles.classifyItRole({ title: 'Android Developer', description: '' }).family, 'mobile');

  const marketing = itRoles.classifyItRole({ title: 'Marketing Associate', description: FRESH_DESC });
  assert.equal(marketing.isIt, false);
  assert.equal(marketing.reason, 'non-it-title');
  assert.equal(itRoles.classifyItRole({ title: 'People Operations Intern', description: 'Python SQL Git React' }).isIt, false);
  assert.equal(itRoles.classifyItRole({ title: 'Technical Recruiter', description: FRESH_DESC }).isIt, false);
  assert.equal(itRoles.classifyItRole({ title: 'Business Analyst', description: '' }).isIt, false);
  // A generic title needs real technical evidence in the description.
  assert.equal(itRoles.classifyItRole({ title: 'Graduate Trainee', description: 'We offer training and mentorship.' }).isIt, false);
  assert.equal(itRoles.classifyItRole({ title: 'Graduate Engineer', description: 'Work with React, Node.js, SQL and AWS.' }).isIt, true);
});

/* ------------------------------------------------------------------ */
/* Verification gate                                                   */
/* ------------------------------------------------------------------ */

test('scam detector flags fee requests but allows legitimate no-fee disclaimers', () => {
  assert.equal(verifier.detectScamSignals('Selected candidates must pay a refundable security deposit of Rs. 5000 before joining.'), 'deposit-or-fee');
  assert.equal(verifier.detectScamSignals('Great opportunity, no experience needed'), '');
  const disclaimer = 'Hamzooh never charges candidates any fee. We do not ask for a registration fee or payment of any kind.';
  assert.equal(verifier.detectScamSignals(disclaimer), '');
  assert.equal(verifier.detectScamSignals('This is a free training program with no training fee.'), '');
});

test('page analyser treats closed notices, 404s and auth walls as not-open postings', () => {
  const closed = verifier.analyzeJobPage({
    status: 200,
    finalUrl: 'https://jobs.acme.test/software-engineer',
    body: '<html><body><h1>Software Engineer</h1><p>This job posting is no longer accepting applications.</p></body></html>',
    expectedTitle: 'Software Engineer',
    expectedCompany: 'Acme',
  });
  assert.equal(closed.isClosed, true);
  assert.equal(verifier.classifyVerification({
    analysis: closed,
    fresher: { fresher: true },
    itRole: { isIt: true },
    locationEligible: true,
  }).status, 'EXPIRED');

  const missing = verifier.analyzeJobPage({ status: 404, finalUrl: 'https://jobs.acme.test/x', body: 'Not found' });
  assert.equal(missing.notFound, true);
  assert.equal(verifier.classifyVerification({ analysis: missing, fresher: { fresher: true }, itRole: { isIt: true }, locationEligible: true }).status, 'EXPIRED');

  const wall = verifier.analyzeJobPage({
    status: 200,
    finalUrl: 'https://jobs.acme.test/login',
    body: '<html><body><h2>Sign in to continue</h2></body></html>',
  });
  assert.equal(wall.authWall, true);
  assert.equal(verifier.classifyVerification({ analysis: wall, fresher: { fresher: true }, itRole: { isIt: true }, locationEligible: true }).status, 'REVIEW_REQUIRED');

  const challenge = verifier.analyzeJobPage({
    status: 200,
    finalUrl: 'https://jobs.acme.test/careers',
    body: '<html><body><p>Complete the security check: are you a robot?</p></body></html>',
  });
  assert.equal(challenge.challenge, true);
  assert.equal(verifier.classifyVerification({ analysis: challenge, fresher: { fresher: true }, itRole: { isIt: true }, locationEligible: true }).status, 'REVIEW_REQUIRED');
});

test('verification decision table never verifies without positive page + fresher + IT + location evidence', () => {
  const good = {
    httpOk: true,
    isJobPage: true,
    isClosed: false,
    notFound: false,
    authWall: false,
    challenge: false,
    evidence: ['jsonld-jobposting'],
    titleMatch: true,
  };
  assert.equal(verifier.classifyVerification({
    analysis: good, fresher: { fresher: true }, itRole: { isIt: true }, locationEligible: true,
  }).status, 'VERIFIED');
  assert.equal(verifier.classifyVerification({
    analysis: good, fresher: { fresher: false, reason: 'requires-experience' }, itRole: { isIt: true }, locationEligible: true,
  }).status, 'REJECTED');
  assert.equal(verifier.classifyVerification({
    analysis: good, fresher: { fresher: true }, itRole: { isIt: false, reason: 'non-it-title' }, locationEligible: true,
  }).status, 'REJECTED');
  assert.equal(verifier.classifyVerification({
    analysis: good, fresher: { fresher: true }, itRole: { isIt: true }, locationEligible: false,
  }).status, 'REJECTED');
  assert.equal(verifier.classifyVerification({
    analysis: { ...good, isJobPage: false }, fresher: { fresher: true }, itRole: { isIt: true }, locationEligible: true,
  }).status, 'REVIEW_REQUIRED');
  assert.equal(verifier.classifyVerification({
    analysis: good, fresher: { fresher: true }, itRole: { isIt: true }, locationEligible: true, scamReason: 'deposit-or-fee',
  }).status, 'REJECTED');
});

test('verifyJob verifies a real JSON-LD posting page and rejects a scam description', async () => {
  const job = normalize.buildJobRecord({
    feedId: 'gh-1',
    role: 'Software Engineer - Fresher',
    company: 'Acme',
    location: 'Bengaluru, India',
    description: FRESH_DESC,
    applyLink: 'https://boards.greenhouse.io/acme/jobs/1',
  }, { source: { id: 'greenhouse:acme', provider: 'greenhouse', token: 'acme', name: 'Acme' }, now: new Date('2026-12-17T00:00:00Z') });
  const ld = JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'JobPosting',
    title: 'Software Engineer - Fresher',
    description: `<p>${FRESH_DESC}</p>`,
    hiringOrganization: { '@type': 'Organization', name: 'Acme' },
    jobLocation: { '@type': 'Place', address: { addressLocality: 'Bengaluru', addressCountry: 'IN' } },
    datePosted: '2026-12-16',
  });
  const html = `<html><head><script type="application/ld+json">${ld}</script></head><body><h1>Software Engineer - Fresher</h1><p>Acme is hiring.</p></body></html>`;
  const fetchImpl = async () => mockResponse({ body: html, url: job.applyLink });
  const verified = await verifier.verifyJob(job, { fetchImpl, now: new Date('2026-12-17T04:00:00Z') });
  assert.equal(verified.verificationStatus, 'VERIFIED');
  assert.equal(verified.httpStatus, 200);
  assert.ok(verified.evidence.includes('jsonld-jobposting'));
  assert.equal(verified.itRoleEligible, true);
  assert.equal(verified.fresherEligibility, true);

  const scamJob = { ...job, description: `${FRESH_DESC} Candidates must pay a registration fee of Rs 2000.` };
  const scam = await verifier.verifyJob(scamJob, { fetchImpl, now: new Date('2026-12-17T04:00:00Z') });
  assert.equal(scam.verificationStatus, 'REJECTED');
  assert.match(scam.verificationReason, /scam-signal/);
});

/* ------------------------------------------------------------------ */
/* Company registry + ATS detection                                    */
/* ------------------------------------------------------------------ */

test('registry detects ATS providers from career URLs and dedupes companies without downgrading verified entries', () => {
  assert.deepEqual(registryMod.detectAtsFromUrl('https://boards.greenhouse.io/acme'), { provider: 'greenhouse', token: 'acme' });
  assert.equal(registryMod.detectAtsFromUrl('https://jobs.lever.co/acme/123').provider, 'lever');
  assert.equal(registryMod.detectAtsFromUrl('https://jobs.ashbyhq.com/acme/123').provider, 'ashby');
  assert.equal(registryMod.detectAtsFromUrl('https://jobs.smartrecruiters.com/Acme/123').provider, 'smartrecruiters');
  assert.equal(registryMod.detectAtsFromUrl('https://apply.workable.com/acme/').provider, 'workable');
  assert.equal(registryMod.detectAtsFromUrl('https://acme.recruitee.com/o/dev').provider, 'recruitee');
  assert.equal(registryMod.detectAtsFromUrl('https://acme.teamtailor.com/jobs').provider, 'teamtailor');
  assert.equal(registryMod.detectAtsFromUrl('https://acme.jobs.personio.de/job/1').provider, 'personio');
  assert.equal(registryMod.detectAtsFromUrl('https://ats.rippling.com/acme/jobs').provider, 'rippling');
  assert.deepEqual(registryMod.detectAtsFromUrl('https://acme.wd5.myworkdayjobs.com/External'), { provider: 'workday', token: 'acme:wd5:External' });
  assert.deepEqual(registryMod.detectAtsFromUrl('https://acme.com/careers'), { provider: '', token: '' });

  resetRuntime();
  const registry = registryMod.readRegistry();
  const first = registryMod.upsertCompany(registry, {
    companyName: 'Acme India Pvt Ltd',
    officialDomain: 'https://www.acme.com/about',
    careerPageUrl: 'https://boards.greenhouse.io/acme',
    verificationStatus: 'VERIFIED',
  });
  assert.equal(first.verificationStatus, 'VERIFIED');
  assert.equal(first.officialDomain, 'acme.com');
  assert.equal(first.atsProvider, 'greenhouse');
  assert.equal(first.atsIdentifier, 'acme');

  const second = registryMod.upsertCompany(registry, {
    companyName: 'Acme',
    officialDomain: 'acme.com',
    discoveryMethod: 'employees',
  });
  assert.equal(second.companyId, first.companyId);
  assert.equal(second.verificationStatus, 'VERIFIED');
  assert.equal(second.careerPageUrl, 'https://boards.greenhouse.io/acme');
  registryMod.writeRegistry(registry);
  const stats = registryMod.registryStats();
  assert.equal(stats.total, 1);
  assert.equal(stats.verified, 1);
  assert.equal(stats.byAts.greenhouse, 1);
});

test('providers report supported vs explicitly unsupported with reasons', () => {
  const supported = providers.providerStatus('workable');
  assert.equal(supported.status, 'supported');
  const workday = providers.providerStatus('workday');
  assert.equal(workday.status, 'supported');
  const bamboohr = providers.providerStatus('bamboohr');
  assert.equal(bamboohr.status, 'unsupported');
  assert.ok(bamboohr.reason);
  assert.ok(providers.SUPPORTED_PROVIDERS.includes('workable'));
  assert.ok(providers.SUPPORTED_PROVIDERS.includes('recruitee'));
  assert.ok(providers.SUPPORTED_PROVIDERS.includes('teamtailor'));
  assert.ok(providers.SUPPORTED_PROVIDERS.includes('personio'));
  assert.ok(providers.SUPPORTED_PROVIDERS.includes('rippling'));
  assert.ok(providers.SUPPORTED_PROVIDERS.includes('workday'));
});

/* ------------------------------------------------------------------ */
/* Career portal + extractor                                           */
/* ------------------------------------------------------------------ */

test('career portal helpers find career links and recognise listing pages', () => {
  const links = portal.careerLinksFromHtml(
    '<a href="/about">About us</a><a href="/careers">Careers</a><a href="/jobs">Open roles</a><a href="mailto:hr@acme.com">Email</a>',
    'https://acme.test/',
  );
  assert.ok(links.includes('https://acme.test/careers'));
  assert.ok(links.includes('https://acme.test/jobs'));
  assert.equal(links.some((link) => link.startsWith('mailto:')), false);
  assert.equal(portal.looksLikeJobListingPage({ url: 'https://acme.test/careers', body: '<html><body><h1>Current openings</h1><p>Apply now for our open roles</p></body></html>' }), true);
  assert.equal(portal.looksLikeJobListingPage({ url: 'https://acme.test/careers', body: '<html><body><p>Short.</p></body></html>' }), false);
  assert.equal(portal.looksLikeJobListingPage({ url: 'https://boards.greenhouse.io/acme', body: '<html></html>' }), true);
});

test('extractor reads JSON-LD, RSS and linked detail pages without inventing jobs', async () => {
  const ld = JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'JobPosting',
    title: 'Data Analyst - Fresher',
    description: `<p>${FRESH_DESC}</p>`,
    hiringOrganization: { '@type': 'Organization', name: 'Acme' },
    jobLocation: { '@type': 'Place', address: { addressLocality: 'Pune', addressRegion: 'Maharashtra', addressCountry: 'IN' } },
    employmentType: 'FULL_TIME',
    datePosted: '2026-12-15',
    url: 'https://acme.test/careers/data-analyst',
  });
  const listing = `<html><body><script type="application/ld+json">${ld}</script><a href="/careers/data-analyst">Data Analyst - Fresher</a></body></html>`;
  const jsonLdJobs = extractor.extractJsonLdJobs(listing, { pageUrl: 'https://acme.test/careers', companyName: 'Acme' });
  assert.equal(jsonLdJobs.length, 1);
  assert.equal(jsonLdJobs[0].role, 'Data Analyst - Fresher');
  assert.equal(jsonLdJobs[0].location, 'Pune, Maharashtra, IN');
  assert.equal(jsonLdJobs[0].company, 'Acme');

  const rss = `<rss><channel><item><title>Software Engineer - Fresher</title><link>https://acme.test/jobs/1</link><description>${FRESH_DESC}</description><pubDate>Mon, 15 Dec 2026 00:00:00 GMT</pubDate></item></channel></rss>`;
  const rssJobs = extractor.extractRssJobs(rss, { companyName: 'Acme', pageUrl: 'https://acme.test/feed' });
  assert.equal(rssJobs.length, 1);
  assert.equal(rssJobs[0].applyLink, 'https://acme.test/jobs/1');

  const links = extractor.extractJobLinks(
    '<a href="/careers/software-engineer-fresher">Software Engineer - Fresher</a><a href="/privacy">Privacy Policy</a>',
    'https://acme.test/careers',
  );
  assert.deepEqual(links.map((entry) => entry.url), ['https://acme.test/careers/software-engineer-fresher']);

  // A page with no posting must yield nothing.
  assert.deepEqual(extractor.extractJsonLdJobs('<html><body>Hello</body></html>', { pageUrl: 'https://acme.test/' }), []);
  assert.equal(extractor.extractDetailPageJob('<html><body><h1>About us</h1><p>A short page.</p></body></html>', { pageUrl: 'https://acme.test/about', companyName: 'Acme' }), null);

  const careersHtml = `<html><body><h1>Careers at Acme</h1><a href="/careers/software-engineer-fresher">Software Engineer - Fresher</a></body></html>`;
  const detailHtml = `<html><head><script type="application/ld+json">${JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'JobPosting',
    title: 'Software Engineer - Fresher',
    description: `<p>${FRESH_DESC}</p>`,
    hiringOrganization: { '@type': 'Organization', name: 'Acme' },
    jobLocation: { '@type': 'Place', address: { addressLocality: 'Bengaluru', addressCountry: 'IN' } },
  })}</script></head><body><h1>Software Engineer - Fresher</h1></body></html>`;
  const fetchImpl = async (url) => {
    if (String(url).endsWith('/robots.txt')) return mockResponse({ status: 404, body: '' });
    if (String(url) === 'https://acme.test/careers') return mockResponse({ url: 'https://acme.test/careers', body: careersHtml });
    if (String(url) === 'https://acme.test/careers/software-engineer-fresher') return mockResponse({ url: 'https://acme.test/careers/software-engineer-fresher', body: detailHtml });
    return mockResponse({ status: 404, body: '' });
  };
  const crawl = await extractor.crawlCareerPortal({
    careerPageUrl: 'https://acme.test/careers',
    companyName: 'Acme',
    fetchImpl,
  });
  assert.equal(crawl.ok, true);
  assert.equal(crawl.method, 'detail-page');
  assert.equal(crawl.jobs.length, 1);
  assert.equal(crawl.jobs[0].role, 'Software Engineer - Fresher');
});

/* ------------------------------------------------------------------ */
/* Discovery                                                           */
/* ------------------------------------------------------------------ */

test('company seeding derives candidates from existing jobs, configured sources and recruiter emails', () => {
  const candidates = discovery.seedCompanyCandidates({
    jobs: [{
      company: 'Certa',
      applyLink: 'https://jobs.ashbyhq.com/certa/123',
      description: 'Visit https://certa.ai for more',
    }],
    sources: [{ id: 'greenhouse:hackerrank', provider: 'greenhouse', token: 'hackerrank', name: 'HackerRank', enabled: true }],
    employees: [
      { name: 'A', company: 'Gvrinfotek', companies: ['Gvrinfotek'], email: 'hr@gvrinfotek.com' },
      { name: 'B', company: 'Gvrinfotek', companies: ['Gvrinfotek'], email: 'jobs@gvrinfotek.com' },
      { name: 'C', company: 'Some Person', companies: ['Some Person'], email: 'someone@gmail.com' },
    ],
  });
  const certa = candidates.find((entry) => entry.companyName === 'Certa');
  assert.equal(certa.atsProvider, 'ashby');
  assert.equal(certa.atsIdentifier, 'certa');
  assert.equal(certa.officialDomain, 'certa.ai');
  const hacker = candidates.find((entry) => entry.companyName === 'HackerRank');
  assert.equal(hacker.atsProvider, 'greenhouse');
  assert.ok(hacker.careerPageUrl.includes('hackerrank'));
  const gvr = candidates.find((entry) => entry.companyName === 'Gvrinfotek');
  assert.equal(gvr.officialDomain, 'gvrinfotek.com');
  assert.ok(gvr.mentions >= 2);
  const person = candidates.find((entry) => entry.companyName === 'Some Person');
  assert.equal(person.officialDomain, '');
});

test('search degrades honestly when no search provider key is configured, and works when a key is present', async () => {
  const none = await discovery.searchCareerPages('Acme careers', { fetchImpl: async () => { throw new Error('should not fetch'); } });
  assert.equal(none.configured, false);
  assert.deepEqual(none.results, []);
  assert.ok(none.unconfigured.includes('brave'));
  const status = discovery.searchProviderStatus();
  assert.equal(status.some((provider) => provider.configured), false);

  process.env.BRAVE_SEARCH_API_KEY = 'test-key';
  try {
    const fetchImpl = async (url, init) => {
      assert.match(String(url), /api\.search\.brave\.com\/res\/v1\/web\/search/);
      assert.equal(init.headers['X-Subscription-Token'], 'test-key');
      return mockResponse({
        contentType: 'application/json',
        body: JSON.stringify({ web: { results: [{ title: 'Acme Careers', url: 'https://acme.test/careers', description: 'Open roles' }] } }),
      });
    };
    const found = await discovery.searchCareerPages('Acme careers', { fetchImpl });
    assert.equal(found.configured, true);
    assert.equal(found.results.length, 1);
    assert.equal(found.results[0].url, 'https://acme.test/careers');
  } finally {
    delete process.env.BRAVE_SEARCH_API_KEY;
  }
});

test('discoverCompany only marks VERIFIED after the career page is actually fetched and read as a listing', async () => {
  resetRuntime();
  const careersHtml = '<html><body><h1>Current openings</h1><a href="/jobs/1">Software Engineer - Fresher</a><a href="/jobs/2">Data Analyst</a><a href="/jobs/3">QA Engineer</a><p>Apply now for our open roles.</p></body></html>';
  const fetchImpl = async (url) => {
    if (String(url) === 'https://acme.test/careers') return mockResponse({ url: 'https://acme.test/careers', body: careersHtml });
    return mockResponse({ status: 404, body: '' });
  };
  const good = await discovery.discoverCompany({
    companyName: 'Acme',
    officialDomain: 'acme.test',
    careerPageUrl: 'https://acme.test/careers',
    discoveryMethod: 'manual',
  }, { fetchImpl });
  assert.equal(good.ok, true);
  assert.equal(good.verificationStatus, 'VERIFIED');
  assert.equal(good.company.verificationStatus, 'VERIFIED');
  assert.equal(good.company.careerPageUrl, 'https://acme.test/careers');

  const broken = await discovery.discoverCompany({
    companyName: 'Broken Co',
    officialDomain: 'broken.test',
  }, { fetchImpl: async () => mockResponse({ status: 404, body: '' }) });
  assert.equal(broken.ok, false);
  assert.equal(broken.verificationStatus, 'DISCOVERED');
  const registry = registryMod.readRegistry();
  assert.equal(registry.companies.filter((entry) => entry.verificationStatus === 'VERIFIED').length, 1);
});

/* ------------------------------------------------------------------ */
/* Collector IT gate + verification integration                        */
/* ------------------------------------------------------------------ */

function rawBox(overrides = {}) {
  return {
    feedId: overrides.feedId || `feed-${Math.random().toString(36).slice(2)}`,
    role: 'Software Engineer - Fresher',
    company: 'Acme',
    location: 'Bengaluru, India',
    workplaceType: 'On-site',
    isRemote: false,
    employmentType: 'Full-time',
    description: FRESH_DESC,
    postedAt: '2026-12-17T02:30:00.000Z',
    applyLink: `https://boards.greenhouse.io/acme/jobs/${Math.random().toString(36).slice(2)}`,
    sourceUrl: '',
    logo: '',
    ...overrides,
  };
}

test('mergeCollection only auto-publishes fresher IT roles and queues fresher non-IT roles for review', () => {
  const merged = collector.mergeCollection({
    existingJobs: [],
    sourceResults: [{
      source: { id: 'greenhouse:acme', provider: 'greenhouse', token: 'acme', name: 'Acme', enabled: true },
      ok: true,
      jobs: [
        rawBox({ feedId: 'it-1', role: 'Backend Developer', description: FRESH_DESC }),
        rawBox({ feedId: 'it-2', role: 'Software Engineer - Fresher' }),
        rawBox({ feedId: 'nonit-1', role: 'People Operations Intern', description: `${FRESH_DESC} Coordinate onboarding and office events.` }),
        rawBox({ feedId: 'nonit-2', role: 'Marketing Associate', description: 'Support the marketing team with campaign coordination. Experience: 0-1 years.' }),
      ],
    }],
    now: new Date('2026-12-17T04:00:00.000Z'),
  });
  assert.equal(merged.totals.published, 2);
  assert.equal(merged.totals.queued, 2);
  assert.equal(merged.totals.queuedNonIt, 2);
  const published = merged.jobs.filter((job) => job.ingestion.status === 'published');
  assert.equal(published.length, 2);
  assert.ok(published.every((job) => job.itRole?.isIt === true));
  assert.ok(published.every((job) => job.ingestion.itRoleFamily));
  const queued = merged.queue.items.filter((item) => item.status === 'pending');
  assert.equal(queued.length, 2);
  assert.ok(queued.every((item) => item.job.itRole?.isIt === false));
  assert.ok(queued.some((item) => String(item.job.ingestion.queueReason || '').startsWith('non-it-role')));
  assert.ok(queued.every((item) => item.job.ingestion.autoPublish === false));
});

test('runCollection with verify demotes new jobs that fail verification and keeps verified ones published', async () => {
  resetRuntime();
  const source = { id: 'greenhouse:acme', provider: 'greenhouse', token: 'acme', name: 'Acme', enabled: true };
  const ghResponse = {
    jobs: [
      {
        id: 1,
        title: 'Software Engineer - Fresher',
        location: { name: 'Bengaluru, India' },
        absolute_url: 'https://boards.greenhouse.io/acme/jobs/1',
        content: `<p>${FRESH_DESC}</p>`,
        first_published: '2026-12-17T02:00:00Z',
      },
      {
        id: 2,
        title: 'Data Analyst - Fresher',
        location: { name: 'Pune, India' },
        absolute_url: 'https://boards.greenhouse.io/acme/jobs/2',
        content: `<p>${FRESH_DESC}</p>`,
        first_published: '2026-12-17T02:00:00Z',
      },
    ],
  };
  const verifyImpl = async (job) => (job.applyLink.endsWith('/1')
    ? { verificationStatus: 'VERIFIED', verifiedAt: '2026-12-17T04:05:00.000Z', verificationReason: 'all-checks-passed', evidence: ['fixture-verified'] }
    : { verificationStatus: 'REVIEW_REQUIRED', verifiedAt: '2026-12-17T04:05:00.000Z', verificationReason: 'title-not-confirmed-on-page', evidence: ['title-not-confirmed-on-page'] });
  const result = await collector.runCollection({
    sources: [source],
    fetchImpl: async () => mockResponse({ body: JSON.stringify(ghResponse), contentType: 'application/json' }),
    verify: true,
    verifyImpl,
    now: new Date('2026-12-17T04:00:00.000Z'),
  });
  assert.equal(result.totals.published, 2);
  assert.equal(result.verification.verified, 1);
  assert.equal(result.verification.review, 1);
  const jobs = JSON.parse(fs.readFileSync(jobsFile, 'utf8'));
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].applyLink, 'https://boards.greenhouse.io/acme/jobs/1');
  assert.equal(jobs[0].ingestion.status, 'published');
  assert.equal(jobs[0].verification.verificationStatus, 'VERIFIED');
  const queue = collector.readReviewQueue();
  assert.equal(queue.items.filter((item) => item.status === 'pending').length, 1);
  assert.equal(queue.items.find((item) => item.status === 'pending').job.applyLink, 'https://boards.greenhouse.io/acme/jobs/2');
});

/* ------------------------------------------------------------------ */
/* Pipeline                                                            */
/* ------------------------------------------------------------------ */

test('pipeline crawls verified custom portals, verifies new jobs, writes report and respects dryRun', async () => {
  resetRuntime();
  const now = new Date('2026-12-17T04:00:00.000Z');
  const registry = registryMod.readRegistry();
  registryMod.upsertCompany(registry, {
    companyName: 'Acme',
    officialDomain: 'acme.test',
    careerPageUrl: 'https://acme.test/careers',
    verificationStatus: 'VERIFIED',
    sourceType: 'custom',
    lastSuccessfulRun: '2026-12-16T04:00:00.000Z',
  }, { now });
  registryMod.writeRegistry(registry);

  const careersHtml = '<html><body><h1>Careers at Acme</h1><a href="/careers/software-engineer-fresher">Software Engineer - Fresher</a></body></html>';
  const detailHtml = `<html><head><script type="application/ld+json">${JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'JobPosting',
    title: 'Software Engineer - Fresher',
    description: `<p>${FRESH_DESC}</p>`,
    hiringOrganization: { '@type': 'Organization', name: 'Acme' },
    jobLocation: { '@type': 'Place', address: { addressLocality: 'Bengaluru', addressRegion: 'Karnataka', addressCountry: 'IN' } },
    datePosted: '2026-12-16',
  })}</script></head><body><h1>Software Engineer - Fresher</h1></body></html>`;
  const fetchImpl = async (url) => {
    if (String(url).endsWith('/robots.txt')) return mockResponse({ status: 404, body: '' });
    if (String(url) === 'https://acme.test/careers') return mockResponse({ url: 'https://acme.test/careers', body: careersHtml });
    if (String(url) === 'https://acme.test/careers/software-engineer-fresher') return mockResponse({ url: 'https://acme.test/careers/software-engineer-fresher', body: detailHtml });
    return mockResponse({ status: 404, body: '' });
  };
  const verifyImpl = async () => ({
    verificationStatus: 'VERIFIED',
    verifiedAt: now.toISOString(),
    verificationMethod: 'http-page-check',
    verificationReason: 'all-checks-passed',
    evidence: ['fixture-verified'],
  });

  const dry = await pipeline.runDiscoveryPipeline({
    now,
    dryRun: true,
    fetchImpl,
    verifyImpl,
    enableAts: false,
    enableDiscovery: false,
    enableRegistryRecheck: false,
    enableReverify: false,
    budgetMs: 60000,
  });
  assert.equal(dry.ok, true);
  assert.equal(dry.custom.jobsFound, 1);
  assert.equal(JSON.parse(fs.readFileSync(jobsFile, 'utf8')).length, 0);
  assert.equal(fs.existsSync(path.join(feedDir, 'pipeline-report.json')), false);

  const live = await pipeline.runDiscoveryPipeline({
    now,
    fetchImpl,
    verifyImpl,
    enableAts: false,
    enableDiscovery: false,
    enableRegistryRecheck: false,
    enableReverify: false,
    budgetMs: 60000,
  });
  assert.equal(live.ok, true);
  assert.equal(live.custom.jobsFound, 1);
  assert.equal(live.jobs.total, 1);
  const jobs = JSON.parse(fs.readFileSync(jobsFile, 'utf8'));
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].ingestion.status, 'published');
  assert.equal(jobs[0].ingestion.provider, 'custom');
  assert.equal(jobs[0].verification.verificationStatus, 'VERIFIED');
  assert.equal(jobs[0].itRole.family, 'software-engineering');
  assert.ok(fs.existsSync(path.join(feedDir, 'pipeline-report.json')));
  const savedReport = pipeline.readPipelineReport();
  assert.equal(savedReport.jobs.total, 1);
  assert.ok(savedReport.stages.some((stage) => stage.stage === 'custom-careers'));

  const registryAfter = registryMod.readRegistry();
  assert.ok(registryAfter.companies[0].lastSuccessfulRun);
});

test('pipeline reverify pass expires jobs whose posting page now says closed', async () => {
  resetRuntime();
  const now = new Date('2026-12-18T04:00:00.000Z');
  const staleJob = normalize.buildJobRecord(rawBox({ feedId: 'gh-old', applyLink: 'https://boards.greenhouse.io/acme/jobs/old' }), {
    source: { id: 'greenhouse:acme', provider: 'greenhouse', token: 'acme', name: 'Acme' },
    now: new Date('2026-12-16T04:00:00.000Z'),
  });
  staleJob.id = 'job-old';
  staleJob.source = 'auto';
  staleJob.ingestion = {
    ...staleJob.ingestion,
    status: 'published',
    verifiedAt: '2026-12-16T04:00:00.000Z',
  };
  fs.writeFileSync(jobsFile, JSON.stringify([staleJob], null, 2));

  const verifyImpl = async (job) => verifier.verifyJob(job, {
    fetchImpl: async () => mockResponse({
      url: job.applyLink,
      body: '<html><body><h1>Software Engineer - Fresher</h1><p>This job posting is no longer accepting applications.</p></body></html>',
    }),
    now,
  });
  const report = await pipeline.runDiscoveryPipeline({
    now,
    fetchImpl: async () => mockResponse({ status: 404, body: '' }),
    verifyImpl,
    enableAts: false,
    enableDiscovery: false,
    enableRegistryRecheck: false,
    enableCustomCrawl: false,
    enableReverify: true,
    budgetMs: 60000,
  });
  assert.equal(report.ok, true);
  assert.equal(report.jobs.total, 0);
  assert.equal(report.stages.find((stage) => stage.stage === 'reverify').expired, 1);
  const queue = collector.readReviewQueue();
  assert.ok(queue.items.some((item) => item.status === 'rejected' && item.autoRejected && /closed/.test(item.reviewReason)));
});

/* ------------------------------------------------------------------ */
/* Admin routes                                                        */
/* ------------------------------------------------------------------ */

test('admin discovery and registry routes require auth and expose company/verification views', async () => {
  resetRuntime();
  const app = express();
  app.use(express.json({ limit: '15mb' }));
  routes.registerJobAutomationRoutes(app);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { 'x-admin-key': 'test-admin-key', 'content-type': 'application/json' };
  try {
    assert.equal((await fetch(`${base}/api/admin/job-feed/discovery`)).status, 401);
    assert.equal((await fetch(`${base}/api/admin/job-feed/companies`)).status, 401);

    const overview = await (await fetch(`${base}/api/admin/job-feed/discovery`, { headers })).json();
    assert.equal(overview.ok, true);
    assert.ok(overview.registry);
    assert.ok(Array.isArray(overview.providers.supported));
    assert.ok(overview.providers.unsupported.some((entry) => entry.provider === 'bamboohr'));
    assert.ok(Array.isArray(overview.search));

    const created = await (await fetch(`${base}/api/admin/job-feed/companies`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ companyName: 'Manual Co', officialDomain: 'manual.test', careerPageUrl: 'https://manual.test/careers' }),
    })).json();
    assert.equal(created.ok, true);
    assert.equal(created.company.verificationStatus, 'DISCOVERED');
    const companyId = created.company.companyId;

    const list = await (await fetch(`${base}/api/admin/job-feed/companies?q=manual`, { headers })).json();
    assert.equal(list.total, 1);
    assert.equal(list.companies[0].companyName, 'Manual Co');

    const patched = await (await fetch(`${base}/api/admin/job-feed/companies/${companyId}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ enabled: false, notes: 'paused by admin' }),
    })).json();
    assert.equal(patched.ok, true);
    assert.equal(patched.company.enabled, false);
    assert.equal(patched.company.notes, 'paused by admin');

    const verification = await (await fetch(`${base}/api/admin/job-feed/verification`, { headers })).json();
    assert.equal(verification.ok, true);
    assert.equal(Array.isArray(verification.items), true);

    const unauthPipeline = await fetch(`${base}/api/admin/job-feed/pipeline/run`, { method: 'POST' });
    assert.equal(unauthPipeline.status, 401);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
