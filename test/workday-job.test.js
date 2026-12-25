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

  const details = workdayJobEndpoints('https://jll.wd1.myworkdayjobs.com/en-US/jllcareers/details/Software-Engineer_REQ12345?locations=abc');
  assert.ok(details);
  assert.equal(details.apiUrls[0], 'https://jll.wd1.myworkdayjobs.com/wday/cxs/jll/jllcareers/job/Software-Engineer_REQ12345');

  const locJob = workdayJobEndpoints('https://jll.wd1.myworkdayjobs.com/en-US/jllcareers/job/Bangalore-India/Software-Engineer_REQ12345');
  assert.ok(locJob);
  assert.ok(locJob.apiUrls.includes('https://jll.wd1.myworkdayjobs.com/wday/cxs/jll/jllcareers/job/Software-Engineer_REQ12345'));
});

test('Workday company name drops the internal org number and never uses a generic site name', () => {
  assert.equal(workdayCompanyName({ organizationName: '1000 KLA Corporation', site: 'Search', tenant: 'kla' }), 'KLA Corporation');
  assert.equal(workdayCompanyName({ organizationName: '303A Micron Semiconductor Technology India', site: 'External', tenant: 'micron' }), 'Micron Semiconductor Technology India');
  assert.equal(workdayCompanyName({ organizationName: '', site: 'Search', tenant: 'kla' }), 'KLA');
  assert.equal(workdayCompanyName({ organizationName: '', site: 'External_Career_Site', tenant: 'nvidia' }), 'Nvidia');
  assert.equal(workdayCompanyName({ organizationName: '', site: 'Cisco_Careers', tenant: 'cisco' }), 'Cisco Careers');
  assert.equal(workdayCompanyName({ organizationName: '', site: 'UR', tenant: 'kla' }), 'KLA');
});

test('Workday company name uses the career-site brand over a subsidiary legal name', () => {
  // Real payload: kla.wd1.myworkdayjobs.com/UR/... sends "3110 K-T India".
  assert.equal(workdayCompanyName({ organizationName: '3110 K-T India', site: 'UR', tenant: 'kla' }), 'KLA');
  assert.equal(workdayCompanyName({ organizationName: 'Acme Technologies India Pvt Ltd', site: 'External', tenant: 'acme' }), 'Acme Technologies India Pvt Ltd');
  assert.equal(workdayCompanyName({ organizationName: 'Jones Lang LaSalle', site: 'Careers', tenant: 'jll' }), 'JLL');
  assert.equal(workdayCompanyName({ organizationName: 'NVIDIA', site: 'External', tenant: 'nvidia' }), 'NVIDIA');
  // A generic tenant id never replaces the legal name from Workday.
  assert.equal(workdayCompanyName({ organizationName: 'Beta Labs India', site: 'Careers', tenant: 'careers' }), 'Beta Labs India');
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
