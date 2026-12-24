import test from 'node:test';
import assert from 'node:assert/strict';
import { workdayJobEndpoints, workdayCompanyName } from '../lib/workday-job.js';
import { extractJobPostingJsonLd } from '../lib/job-analysis.js';

test('Workday posting links build API URLs with locale and without /apply', () => {
  const endpoints = workdayJobEndpoints('https://kla.wd1.myworkdayjobs.com/en-US/Search/job/Mechanical-Design-Engineer_2640834/apply?source=linkedin');
  assert.ok(endpoints);
  assert.equal(endpoints.tenant, 'kla');
  assert.equal(endpoints.site, 'Search');
  assert.equal(endpoints.apiUrls[0], 'https://kla.wd1.myworkdayjobs.com/wday/cxs/kla/Search/job/Mechanical-Design-Engineer_2640834');
  assert.equal(endpoints.apiUrls[1], 'https://kla.wd1.myworkdayjobs.com/wday/cxs/kla/search/job/Mechanical-Design-Engineer_2640834');
  assert.equal(endpoints.finalUrl, 'https://kla.wd1.myworkdayjobs.com/en-US/Search/job/Mechanical-Design-Engineer_2640834/apply');
});

test('Workday endpoint parser accepts plain and myworkdaysite links', () => {
  const plain = workdayJobEndpoints('https://kla.wd1.myworkdayjobs.com/Search/job/Milpitas-CA/Software-Applications-Engineering-Intern_2642337-1');
  assert.equal(plain.apiUrls[0], 'https://kla.wd1.myworkdayjobs.com/wday/cxs/kla/Search/job/Milpitas-CA/Software-Applications-Engineering-Intern_2642337-1');
  assert.equal(plain.finalUrl, 'https://kla.wd1.myworkdayjobs.com/Search/job/Milpitas-CA/Software-Applications-Engineering-Intern_2642337-1');

  const site = workdayJobEndpoints('https://acme.wd5.myworkdaysite.com/en-US/External/job/Role_R123');
  assert.ok(site);
  assert.equal(site.apiUrls[0], 'https://acme.wd5.myworkdaysite.com/wday/cxs/acme/External/job/Role_R123');

  assert.equal(workdayJobEndpoints('https://example.com/careers/job/123'), null);
  assert.equal(workdayJobEndpoints('https://kla.wd1.myworkdayjobs.com/job/Role_R1'), null);
});

test('Workday company name drops the internal org number and never uses a generic site name', () => {
  assert.equal(workdayCompanyName({ organizationName: '1000 KLA Corporation', site: 'Search', tenant: 'kla' }), 'KLA Corporation');
  assert.equal(workdayCompanyName({ organizationName: '', site: 'Search', tenant: 'kla' }), 'Kla');
  assert.equal(workdayCompanyName({ organizationName: '', site: 'External_Career_Site', tenant: 'nvidia' }), 'Nvidia');
  assert.equal(workdayCompanyName({ organizationName: '', site: 'Cisco_Careers', tenant: 'cisco' }), 'Cisco Careers');
});

test('Workday JSON-LD company drops the internal org number', () => {
  const description = 'Build inspection tools and test them with the team. '.repeat(4);
  const html = `<script type="application/ld+json">${JSON.stringify({
    '@type': 'JobPosting',
    title: 'Engineer',
    hiringOrganization: { name: '1000 KLA Corporation' },
    description,
  })}</script>`;
  assert.equal(extractJobPostingJsonLd(html).company, 'KLA Corporation');
});
