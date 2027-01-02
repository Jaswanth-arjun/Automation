import test from 'node:test';
import assert from 'node:assert/strict';

import {
  companyDomainFromJob,
  companyDomainsFromText,
  employerSiteFromHtml,
  isIgnoredSiteDomain,
  registrableDomain,
  sameSiteDomain,
  domainRelatedToCompany,
  trustedCompanyDomain,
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

test('an outside job-site domain is not taken as the employer website', () => {
  // Zycus posted on skilate.com; the real LinkedIn page lists zycus.com.
  const job = {
    company: 'Zycus',
    applyLink: 'https://skilate.com/jobs/zycus-software-engineer-intern',
    description: 'Job posted on skilate.com. Apply now.',
  };
  assert.equal(companyDomainFromJob(job), '');
  assert.equal(companyDomainFromJob({ company: 'Zycus', description: 'Website: www.zycus.com' }), 'zycus.com');
  assert.equal(domainRelatedToCompany('skilate.com', 'Zycus'), false);
  assert.equal(domainRelatedToCompany('zycus.com', 'Zycus'), true);
  assert.equal(domainRelatedToCompany('goedmo.com', 'Edmo'), true);
  assert.equal(domainRelatedToCompany('ltts.com', 'L&T Technology Services'), true);
  assert.equal(trustedCompanyDomain('skilate.com', 'Zycus'), '');
  assert.equal(trustedCompanyDomain('zycus.com', 'Zycus'), 'zycus.com');
});

test('domains normalise and job boards are ignored', () => {
  assert.equal(registrableDomain('https://www.GoEdmo.com/about?x=1'), 'goedmo.com');
  assert.equal(registrableDomain('goedmo.com'), 'goedmo.com');
  assert.equal(registrableDomain(''), '');
  assert.equal(isIgnoredSiteDomain('edmo.keka.com'), true);
  assert.equal(isIgnoredSiteDomain('zycus.sensehq.com'), true);
  assert.equal(companyDomainFromJob({ applyLink: 'https://zycus.sensehq.com/careers/jobs/57729' }), '');
  assert.equal(isIgnoredSiteDomain('linkedin.com'), true);
  assert.equal(isIgnoredSiteDomain('goedmo.com'), false);
});

test('all usable domains are returned best first', () => {
  const domains = companyDomainsFromText('Website: https://goedmo.com | Blog: blog.goedmo.com | Apply: jobs.lever.co/acme');
  assert.deepEqual(domains, ['goedmo.com', 'blog.goedmo.com']);
});

test('a Keka posting exposes the employer website from its header link', async () => {
  const html = `<!doctype html><html><head>
    <meta name="portalName" content="">
    <title>QA Fresher - Inheritx</title>
  </head><body>
    <div class="header"><a href="https://www.keka.com/" class="logo"><img alt="Keka Hire" src="/logo.png"></a>
      <a href="https://www.inheritx.com" target="_blank" class="text-link header-3">Home</a>
    </div>
    <h1>QA Fresher</h1>
    <div class="job-description-container"><p>We are looking for a QA Fresher at Inheritx.</p></div>
  </body></html>`;
  const url = 'https://inheritx.keka.com/careers/jobdetails/175100';
  const site = employerSiteFromHtml(html, url);
  assert.equal(site, 'https://www.inheritx.com/');
  const domain = registrableDomain(site);
  assert.equal(domain, 'inheritx.com');
  assert.equal(companyDomainFromJob({ companyWebsite: site }), 'inheritx.com');

  const { buildJobDraft } = await import('../lib/job-import.js');
  const draft = buildJobDraft({
    posting: { title: 'QA Fresher', description: 'We are looking for a QA Fresher at Inheritx.' },
    meta: { title: 'QA Fresher', company: 'Inheritx', companyWebsite: site, companyDomain: domain },
    applyUrl: url,
    openUrl: url,
  });
  assert.equal(draft.company, 'Inheritx');
  assert.equal(draft.companyWebsite, 'https://www.inheritx.com/');
  assert.equal(draft.companyDomain, 'inheritx.com');
});

test('employer website extraction skips the posting host, job boards and social links', () => {
  const html = `<html><body>
    <a href="https://acme.keka.com/careers">Careers</a>
    <a href="https://www.linkedin.com/company/acme/">LinkedIn</a>
    <a href="https://www.keka.com/">Keka</a>
    <a href="https://www.facebook.com/acme">Follow us</a>
    <a href="https://www.acme.com/about">Website</a>
  </body></html>`;
  assert.equal(employerSiteFromHtml(html, 'https://acme.keka.com/careers/jobdetails/1'), 'https://www.acme.com/about');
});

test('Inheritx slug candidates include LinkedIn suffix variants', async () => {
  const { companySlugCandidates } = await import('../lib/tracker-engine.js');
  const slugs = companySlugCandidates('Inheritx', 'inheritx.com');
  assert.ok(slugs.includes('inheritx'));
  assert.ok(slugs.includes('inheritx-solutions'), `expected inheritx-solutions in ${slugs.join(', ')}`);
  assert.ok(slugs.includes('inheritx-solutions-pvt-ltd'), `expected inheritx-solutions-pvt-ltd in ${slugs.join(', ')}`);

  const { LinkedInBotEngine } = await import('../lib/bot-engine.js');
  const bot = new LinkedInBotEngine({ company: 'Inheritx', companyDomain: 'inheritx.com' });
  const botSlugs = bot.companySlugCandidates('Inheritx');
  assert.ok(botSlugs.includes('inheritx-solutions'));
  assert.ok(botSlugs.includes('inheritx-solutions-pvt-ltd'));
});

test('Stage 2 bot uses the saved company page id/URL and does not search the company again', async () => {
  const { LinkedInBotEngine } = await import('../lib/bot-engine.js');
  const withUrl = new LinkedInBotEngine({
    company: 'Genpact India Pvt. Ltd.',
    companyDomain: 'genpact.com',
    linkedinCompanyUrl: 'https://www.linkedin.com/company/genpact/',
  });
  assert.equal(withUrl.config.companyUrlProvided, true);
  assert.equal(withUrl.config.basePeopleUrl, 'https://www.linkedin.com/company/genpact/people/');
  let aiCalled = false;
  let pageOpened = 0;
  withUrl.resolveCanonicalCompany = async () => { aiCalled = true; return null; };
  const fakePage = { async goto() { pageOpened += 1; } };
  assert.equal(await withUrl.resolveCompanyPeopleUrl(fakePage), true);
  assert.equal(aiCalled, false, 'AI company lookup must be skipped when the page is already saved');
  assert.equal(pageOpened, 0, 'company/directory pages must not be opened again');

  const withId = new LinkedInBotEngine({
    company: 'Google',
    companyDomain: 'google.com',
    companyId: '1441',
  });
  assert.equal(withId.config.companyUrlProvided, true);
  assert.equal(withId.config.basePeopleUrl, 'https://www.linkedin.com/company/1441/people/');
});
