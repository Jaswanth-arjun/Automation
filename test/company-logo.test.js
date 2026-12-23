import test from 'node:test';
import assert from 'node:assert/strict';

import {
  isAtsHost,
  isAtsLogoUrl,
  companyDomainFromName,
  companyDomainFromJob,
  companyLogoSources,
} from '../landing-page/src/lib/companyLogo.js';
import {
  rootDomain,
  candidateCompanyDomains,
  extractLogoUrlsFromHtml,
  resolveCompanyLogo,
} from '../lib/company-logo-resolver.js';

test('ATS and job-board hosts are never used as the employer domain or logo', () => {
  assert.equal(isAtsHost('jobs.lever.co'), true);
  assert.equal(isAtsHost('jobs.ashbyhq.com'), true);
  assert.equal(isAtsHost('harmanglobal.avature.net'), true);
  assert.equal(isAtsHost('jobsearch.harman.com'), false);

  assert.equal(isAtsLogoUrl('https://logos.hunter.io/lever.co'), true);
  assert.equal(isAtsLogoUrl('https://logo.clearbit.com/greenhouse.io'), false);
  assert.equal(isAtsLogoUrl('https://logos.hunter.io/weekday.works'), false);
  assert.equal(isAtsLogoUrl('https://jobsearch.harman.com/portal/16/images/logo--hiring-organization.png'), false);
});

test('company name to domain helper keeps existing behaviour', () => {
  assert.equal(companyDomainFromName('Weekday Works'), 'weekdayworks.com');
  assert.equal(companyDomainFromName('Stackular Hyderabad'), 'stackular.com');
  assert.equal(companyDomainFromName('Edmo Pvt Ltd'), 'edmo.com');
  assert.equal(companyDomainFromName('123'), '');
});

test('logo sources prefer the stored employer logo and fall back to domain services', () => {
  const job = {
    company: 'Harman',
    logo: 'https://jobsearch.harman.com/portal/16/images/logo--hiring-organization.png',
    applyLink: 'https://jobsearch.harman.com/en_US/careers/JobDetail/Intern/33582',
  };
  const sources = companyLogoSources(job);
  assert.equal(sources[0], job.logo);
  assert.ok(sources.includes('https://logos.hunter.io/harman.com'));
  assert.ok(sources.includes('https://www.google.com/s2/favicons?domain=harman.com&sz=128'));

  const providerLogoJob = {
    company: 'Weekday Works',
    logo: 'https://logos.hunter.io/weekdayworks.com',
    applyLink: 'https://jobs.lever.co/weekdayworks/x',
  };
  const weekdaySources = companyLogoSources(providerLogoJob);
  assert.equal(companyDomainFromJob(providerLogoJob), 'weekdayworks.com');
  assert.ok(weekdaySources.includes('https://logos.hunter.io/weekdayworks.com'));
  assert.ok(!weekdaySources.some((url) => url.includes('lever.co')));
});

test('resolver root domain and candidate domains cover real brand domains', () => {
  assert.equal(rootDomain('https://www.weekday.works/about'), 'weekday.works');
  assert.equal(rootDomain('https://careers.acme.co.in/jobs/1'), 'acme.co.in');
  assert.equal(rootDomain('example.com'), 'example.com');
  assert.equal(rootDomain(''), '');

  const weekday = candidateCompanyDomains({ company: 'Weekday Works' });
  assert.ok(weekday.some((item) => item.domain === 'weekday.works' && item.guessed));
  assert.ok(weekday.some((item) => item.domain === 'weekdayworks.com' && item.guessed));
  assert.ok(!weekday.some((item) => item.domain.includes('lever.co')));

  const hinted = candidateCompanyDomains({
    company: 'Weekday Works',
    logo: 'https://logos.hunter.io/weekdayworks.com',
    applyLink: 'https://jobs.lever.co/weekdayworks/123',
  });
  assert.equal(hinted[0].domain, 'weekdayworks.com');
  assert.ok(hinted.some((item) => item.domain === 'weekday.works'));
  assert.ok(!hinted.some((item) => item.domain.includes('lever.co')));
});

test('site logo extraction prefers brand images and skips social icons', () => {
  const html = `
    <header>
      <img class="social-facebook" src="/fb.png" alt="Facebook logo">
      <img class="brand-logo" src="/assets/site-logo.svg" alt="Acme logo">
      <img class="brand-logo" src="/assets/second-logo.svg" alt="Second logo">
    </header>
    <link rel="apple-touch-icon" href="/apple-icon.png">
    <link rel="shortcut icon" href="/favicon.ico">
    <meta property="og:image" content="https://cdn.example.com/brand-logo-share.png">
  `;
  const urls = extractLogoUrlsFromHtml(html, 'https://acme.example.com/about');
  assert.equal(urls[0], 'https://acme.example.com/assets/site-logo.svg');
  assert.ok(!urls.some((url) => url.includes('fb.png')));
  assert.ok(urls.includes('https://acme.example.com/apple-icon.png'));
  assert.ok(urls.includes('https://acme.example.com/favicon.ico'));
});

test('resolver returns an empty result without network for missing input', async () => {
  assert.deepEqual(await resolveCompanyLogo({ company: '' }), { domain: '', logo: '', sources: [] });
});
