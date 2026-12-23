import test from 'node:test';
import assert from 'node:assert/strict';

import {
  companyDomainFromJob,
  companyDomainsFromText,
  isIgnoredSiteDomain,
  registrableDomain,
  sameSiteDomain,
} from '../lib/company-domain.js';

test('reads the employer website from a job posting', () => {
  // data/jobs.json — the EDMO opening at edmo.keka.com.
  const job = {
    company: 'Edmo',
    applyLink: 'https://edmo.keka.com/careers/jobdetails/149434',
    logo: 'https://logos.hunter.io/edmo.keka.com',
    description: '0-1 years\nNoida\nFull-Time\n\nDuration: 6 months\nWebsite: www.goedmo.com\n\n## About Us\n\nEDMO is an AI-powered company that serves universities.',
  };
  assert.equal(companyDomainFromJob(job), 'goedmo.com');
});

test('a job-board link is never taken as the employer website', () => {
  const job = {
    company: 'Acme',
    applyLink: 'https://acme.keka.com/careers/jobdetails/1',
    description: 'Apply at https://acme.keka.com/careers or on LinkedIn.',
  };
  assert.equal(companyDomainFromJob(job), '');
});

test('the employer careers host identifies the job when no record description exists', () => {
  assert.equal(companyDomainFromJob({ applyLink: 'https://jobsearch.harman.com/Jobs/123' }), 'jobsearch.harman.com');
  assert.equal(companyDomainFromJob({ applyLink: 'https://jobs.avature.net/harman/Job/1' }), '');
  assert.equal(companyDomainFromJob({ applyLink: 'https://www.linkedin.com/jobs/view/123' }), '');
});

test('social and tool links in the description are skipped', () => {
  const job = {
    description: 'Follow us on https://www.linkedin.com/company/acme/ and http://github.com/acme. Website - acme.dev',
  };
  assert.equal(companyDomainFromJob(job), 'acme.dev');
});

test('degree names in the text are not websites', () => {
  const job = { description: 'Requirements: B.Tech / M.Tech in Computer Science. Website: www.convin.ai' };
  assert.equal(companyDomainFromJob(job), 'convin.ai');
  assert.deepEqual(companyDomainsFromText('B.Tech or M.Tech, Node.js and React'), []);
});

test('explicit website fields win', () => {
  const job = { companyWebsite: 'https://www.edmo.ai/', description: 'Website: example.org' };
  assert.equal(companyDomainFromJob(job), 'edmo.ai');
});

test('the same site in different forms matches, a different one does not', () => {
  assert.equal(sameSiteDomain('www.goedmo.com', 'goedmo.com'), true);
  assert.equal(sameSiteDomain('https://ai.goedmo.com/about', 'goedmo.com'), true);
  assert.equal(sameSiteDomain('edmo.com', 'goedmo.com'), false);
  assert.equal(sameSiteDomain('edmo.ai', 'goedmo.com'), false);
});

test('different subdomains of the same brand belong to the same employer', () => {
  // jobsearch.harman.com (Avature posting) vs the website on HARMAN's LinkedIn page.
  assert.equal(sameSiteDomain('jobsearch.harman.com', 'harman.com'), true);
  assert.equal(sameSiteDomain('jobsearch.harman.com', 'careers.harman.com'), true);
  assert.equal(sameSiteDomain('jobsearch.harman.com', 'jobs.harman.com'), true);
  assert.equal(sameSiteDomain('jobsearch.harman.com', 'harmanindia.com'), false);
  assert.equal(sameSiteDomain('careers.acme.co.in', 'acme.co.in'), true);
  assert.equal(sameSiteDomain('careers.acme.co.in', 'acme.co.uk'), false);
});

test('tracker slug candidates include the brand page name, not the careers subdomain', async () => {
  const { companySlugCandidates } = await import('../lib/tracker-engine.js');
  const slugs = companySlugCandidates('Harman', 'jobsearch.harman.com');
  assert.equal(slugs[0], 'harman');
  assert.ok(slugs.includes('harman-international'), `expected harman-international in ${slugs.join(', ')}`);
  assert.equal(slugs.includes('jobsearch'), false);
});

test('domains normalise and job boards are ignored', () => {
  assert.equal(registrableDomain('https://www.GoEdmo.com/about?x=1'), 'goedmo.com');
  assert.equal(registrableDomain('goedmo.com'), 'goedmo.com');
  assert.equal(registrableDomain(''), '');
  assert.equal(isIgnoredSiteDomain('edmo.keka.com'), true);
  assert.equal(isIgnoredSiteDomain('linkedin.com'), true);
  assert.equal(isIgnoredSiteDomain('goedmo.com'), false);
});

test('all usable domains are returned best first', () => {
  const domains = companyDomainsFromText('Website: https://goedmo.com | Blog: blog.goedmo.com | Apply: jobs.lever.co/acme');
  assert.deepEqual(domains, ['goedmo.com', 'blog.goedmo.com']);
});
