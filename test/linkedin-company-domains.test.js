import test from 'node:test';
import assert from 'node:assert/strict';
import {
  linkedInCompanyDomainsFromEvidence,
  readLinkedInCompanyDomains,
} from '../lib/linkedin-company-domains.js';

test('company domain evidence is normalised, deduped and filtered', () => {
  const domains = linkedInCompanyDomainsFromEvidence({
    hrefs: [
      'https://www.drivetrain.ai/',
      'https://drivetrain.ai/about',
      'https://www.linkedin.com/redir/redirect?url=https%3A%2F%2Fdrivetrain.ai%2F',
      'https://www.acme.io/careers',
      'https://abcd.keka.com/careers',
      'https://twitter.com/drivetrainai',
    ],
    texts: ['drivetrain.ai', 'WWW.DRIVETRAIN.AI'],
    jsonUrls: ['https://drivetrain.ai/?trk=abc', 'https://media.licdn.com/logo.png'],
  });
  assert.deepEqual(domains, ['drivetrain.ai', 'acme.io']);
});

test('a company page with a LinkedIn redirect or embedded JSON website is still read', async () => {
  const evidence = { hrefs: ['https://www.drivetrain.ai/?trk=x'], texts: [], jsonUrls: [] };
  const page = { evaluate: async () => evidence };
  assert.deepEqual(await readLinkedInCompanyDomains(page), ['drivetrain.ai']);
});

test('a failing page read retries once and then reports no domains', async () => {
  let calls = 0;
  const page = {
    evaluate: async () => {
      calls += 1;
      if (calls === 1) throw new Error('Execution context was destroyed');
      return { hrefs: ['https://drivetrain.ai'], texts: [], jsonUrls: [] };
    },
  };
  assert.deepEqual(await readLinkedInCompanyDomains(page), ['drivetrain.ai']);
  assert.equal(calls, 2);
});

function fakeCompanyPage({ candidates = [], about = {}, headings = {} }) {
  let currentUrl = '';
  return {
    url: () => currentUrl,
    async goto(url) {
      currentUrl = url;
    },
    async waitForFunction() {
      return true;
    },
    async evaluate(fn) {
      const source = typeof fn === 'function' ? fn.toString() : String(fn);
      if (source.includes('createTreeWalker')) {
        const match = currentUrl.match(/\/company\/([^/]+)\/about/);
        const slug = match ? decodeURIComponent(match[1]) : '';
        return about[slug] || { hrefs: [], texts: [], jsonUrls: [] };
      }
      if (source.includes('skipSlugs')) {
        return candidates;
      }
      if (source.includes('data-entity-urn')) {
        const match = currentUrl.match(/\/company\/([^/]+)\/about/);
        const slug = match ? decodeURIComponent(match[1]) : '';
        return about[`${slug}:id`] || '';
      }
      if (source.includes('org-top-card-summary__title')) {
        const match = currentUrl.match(/\/company\/([^/]+)\/about/);
        const slug = match ? decodeURIComponent(match[1]) : '';
        return headings[slug] || '';
      }
      // Heading-readiness check.
      return true;
    },
  };
}

test('resolveLinkedInCompanyId checks the website on the company about page, not the search page', async () => {
  const { resolveLinkedInCompanyId } = await import('../lib/tracker-engine.js');
  const page = fakeCompanyPage({
    candidates: [{ slug: 'drivetrain', id: '', matches: true }],
    about: {
      drivetrain: {
        hrefs: [],
        texts: [],
        jsonUrls: ['https://www.drivetrain.ai/?trk=organization_guest_main-feed-card'],
      },
      'drivetrain:id': '27039067',
    },
  });
  const id = await resolveLinkedInCompanyId(page, 'Drivetrain', { companyDomain: 'drivetrain.ai' });
  assert.equal(id, '27039067');
});

test('resolveLinkedInCompanyId rejects a same-named company whose about page lists another website', async () => {
  const { resolveLinkedInCompanyId } = await import('../lib/tracker-engine.js');
  const page = fakeCompanyPage({
    candidates: [{ slug: 'otherdrivetrain', id: '', matches: true }],
    about: {
      otherdrivetrain: {
        hrefs: ['https://someoneelse.com/'],
        texts: [],
        jsonUrls: [],
      },
      'otherdrivetrain:id': '111',
    },
  });
  const id = await resolveLinkedInCompanyId(page, 'Drivetrain', { companyDomain: 'drivetrain.ai' });
  assert.equal(id, '');
});

test('resolveLinkedInCompanyId uses the id from the search card when the about page id is not exposed', async () => {
  const { resolveLinkedInCompanyId } = await import('../lib/tracker-engine.js');
  const page = fakeCompanyPage({
    candidates: [{ slug: 'drivetrain', id: '27039067', matches: true }],
    about: {
      drivetrain: {
        hrefs: [],
        texts: ['drivetrain.ai'],
        jsonUrls: [],
      },
    },
  });
  const id = await resolveLinkedInCompanyId(page, 'Drivetrain', { companyDomain: 'drivetrain.ai' });
  assert.equal(id, '27039067');
});

test('resolveLinkedInCompanyId uses a name-matched page when its website is not readable', async () => {
  const { resolveLinkedInCompanyId } = await import('../lib/tracker-engine.js');
  const page = fakeCompanyPage({
    candidates: [{ slug: 'ritual', id: '', matches: true }],
    about: {
      ritual: { hrefs: [], texts: [], jsonUrls: [] },
      'ritual:id': '15185142',
    },
  });
  const outcome = {};
  const id = await resolveLinkedInCompanyId(page, 'Ritual', {
    companyDomain: 'ritual.global',
    onOutcome: (value) => Object.assign(outcome, value),
  });
  assert.equal(id, '15185142');
  assert.equal(outcome.websiteConfirmed, false);
  assert.equal(outcome.mismatch, false);
  assert.equal(outcome.slug, 'ritual');
  assert.equal(outcome.linkedinCompanyUrl, 'https://www.linkedin.com/company/ritual/');
});

test('resolveLinkedInCompanyId ignores an unrelated job-site domain and uses the name-matched page', async () => {
  const { resolveLinkedInCompanyId } = await import('../lib/tracker-engine.js');
  const page = fakeCompanyPage({
    candidates: [{ slug: 'zycus', id: '', matches: true }],
    about: {
      zycus: { hrefs: ['https://www.zycus.com/'], texts: [], jsonUrls: [] },
      'zycus:id': '12496',
    },
  });
  const outcome = {};
  const id = await resolveLinkedInCompanyId(page, 'Zycus', {
    companyDomain: 'skilate.com',
    onOutcome: (value) => Object.assign(outcome, value),
  });
  assert.equal(id, '12496');
  assert.equal(outcome.mismatch, false);
});

test('resolveLinkedInCompanyId skips a product page and uses the main Zycus company page', async () => {
  const { resolveLinkedInCompanyId } = await import('../lib/tracker-engine.js');
  const page = fakeCompanyPage({
    candidates: [
      { slug: 'zycus-icontract', id: '', matches: true },
      { slug: 'zycus', id: '', matches: true },
    ],
    about: {
      'zycus-icontract': { hrefs: ['https://www.zycus.com/'], texts: [], jsonUrls: [] },
      'zycus-icontract:id': '999',
      zycus: { hrefs: ['https://www.zycus.com/'], texts: [], jsonUrls: [] },
      'zycus:id': '12496',
    },
    headings: { 'zycus-icontract': 'Zycus-iContract', zycus: 'Zycus' },
  });
  const id = await resolveLinkedInCompanyId(page, 'Zycus', { companyDomain: 'zycus.com' });
  assert.equal(id, '12496');
});

test('resolveLinkedInCompanyId still returns a company id when no domain is required', async () => {
  const { resolveLinkedInCompanyId } = await import('../lib/tracker-engine.js');
  const page = fakeCompanyPage({
    candidates: [{ slug: 'drivetrain', id: '27039067', matches: true }],
    about: {
      drivetrain: { hrefs: ['https://www.drivetrain.ai/'], texts: [], jsonUrls: [] },
      'drivetrain:id': '27039067',
    },
  });
  assert.equal(await resolveLinkedInCompanyId(page, 'Drivetrain', {}), '27039067');
});

test('resolveLinkedInCompanyId tries the likely slug first, reports progress and stops when asked', async () => {
  const { resolveLinkedInCompanyId } = await import('../lib/tracker-engine.js');
  const page = fakeCompanyPage({
    candidates: [{ slug: 'otherdrivetrain', id: '', matches: true }],
    about: {
      drivetrain: { hrefs: ['https://drivetrain.ai/'], texts: [], jsonUrls: [] },
      'drivetrain:id': '27039067',
    },
  });
  const progress = [];
  const id = await resolveLinkedInCompanyId(page, 'Drivetrain', {
    companyDomain: 'drivetrain.ai',
    onProgress: (message) => progress.push(message),
    shouldStop: () => false,
  });
  assert.equal(id, '27039067');
  assert.ok(progress.some((message) => /likely LinkedIn page/i.test(message)));
  assert.ok(progress.some((message) => /Confirmed the LinkedIn company page/i.test(message)));
  assert.equal(progress.some((message) => /company directory/i.test(message)), false);

  const stoppedBeforeStart = await resolveLinkedInCompanyId(page, 'Drivetrain', {
    companyDomain: 'drivetrain.ai',
    shouldStop: () => true,
  });
  assert.equal(stoppedBeforeStart, '');
});

test('resolveLinkedInCompanyId stops immediately on the /company/unavailable placeholder', async () => {
  const { resolveLinkedInCompanyId } = await import('../lib/tracker-engine.js');
  let currentUrl = '';
  const visited = [];
  let companyReadyWaits = 0;
  const page = {
    url: () => currentUrl,
    async goto(url) {
      visited.push(url);
      currentUrl = /\/company\//.test(url)
        ? 'https://www.linkedin.com/company/unavailable/'
        : url;
    },
    async waitForFunction() {
      if (/\/company\//.test(currentUrl)) companyReadyWaits += 1;
      return true;
    },
    async evaluate() {
      return [];
    },
  };
  const started = Date.now();
  const id = await resolveLinkedInCompanyId(page, 'Inheritx', {
    companyDomain: 'inheritx.com',
    timeoutMs: 5000,
  });
  assert.equal(id, '');
  assert.equal(companyReadyWaits, 0, 'placeholder pages must not enter the ready-page wait loop');
  assert.ok(Date.now() - started < 3000, 'placeholder slugs should be skipped quickly');
  assert.ok(visited.some((url) => url.includes('/company/inheritx-solutions/about/')));
});

test('resolveLinkedInCompanyId handles Pvt Ltd suffix and careers subdomain via directory search', async () => {
  const { resolveLinkedInCompanyId } = await import('../lib/tracker-engine.js');
  const visited = [];
  const page = {
    url: () => visited[visited.length - 1] || '',
    async goto(url) {
      visited.push(url);
    },
    async waitForFunction() {
      return true;
    },
    async evaluate(fn) {
      const source = typeof fn === 'function' ? fn.toString() : String(fn);
      const currentUrl = visited[visited.length - 1] || '';
      if (source.includes('skipSlugs')) {
        return [{ slug: 'greendzine-technologies-private-limited', id: '99887766', matches: true }];
      }
      if (source.includes('createTreeWalker')) {
        if (currentUrl.includes('/company/greendzine-technologies-private-limited/about')) {
          return { hrefs: ['https://greendzine.in/'], texts: [], jsonUrls: [] };
        }
        return { hrefs: [], texts: [], jsonUrls: [] };
      }
      if (source.includes('data-entity-urn')) {
        if (currentUrl.includes('/company/greendzine-technologies-private-limited/about')) {
          return '99887766';
        }
        return '';
      }
      if (source.includes("this linkedin page isn't available")) {
        if (currentUrl.includes('/company/greendzine-technologies-private-limited/about')) return 'ready';
        return 'missing';
      }
      return true;
    },
  };
  const id = await resolveLinkedInCompanyId(page, 'Greendzine Technologies Pvt Ltd', {
    companyDomain: 'careers.greendzine.in',
  });
  assert.equal(id, '99887766');
  assert.ok(visited.some((url) => url.includes('search/results/companies/?keywords=Greendzine%20Technologies')));
});

test('resolveLinkedInCompanyId accepts same-brand alternate TLD as fallback when exact domain is absent', async () => {
  const { resolveLinkedInCompanyId } = await import('../lib/tracker-engine.js');
  const page = fakeCompanyPage({
    candidates: [{ slug: 'ritual', id: '55443322', matches: true }],
    about: {
      ritual: { hrefs: ['https://ritual.net/'], texts: [], jsonUrls: [] },
      'ritual:id': '55443322',
    },
  });
  let outcome = null;
  const id = await resolveLinkedInCompanyId(page, 'Ritual', {
    companyDomain: 'ritual.global',
    onOutcome: (value) => { outcome = value; },
  });
  assert.equal(id, '55443322');
  assert.equal(outcome?.mismatch, false);
});
