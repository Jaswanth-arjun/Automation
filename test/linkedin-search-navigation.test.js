import test from 'node:test';
import assert from 'node:assert/strict';
import { navigateLinkedInPage, runLiveSearchInBrowser } from '../lib/tracker-engine.js';

function fakeSearchPage({ failGotos = 0, failAll = false } = {}) {
  let currentUrl = 'https://www.linkedin.com/feed/';
  let gotoCalls = 0;
  return {
    client: {
      async goto() { return null; },
    },
    gotoCalls: () => gotoCalls,
    page: {
      url: () => currentUrl,
      async goto(url) {
        gotoCalls += 1;
        if (failAll || gotoCalls <= failGotos) {
          throw new Error('Navigation timeout of 35000 ms exceeded');
        }
        currentUrl = url;
        return { status: () => 200 };
      },
      async evaluate(fn) {
        const source = typeof fn === 'function' ? fn.toString() : String(fn);
        if (source.includes('selectors.nav')) {
          return {
            hasNav: true,
            hasAppShell: true,
            hasChallengeElement: false,
            hasPasswordField: false,
            bodyText: '',
          };
        }
        if (source.includes('readyState')) {
          return {
            href: currentUrl,
            ready: 'complete',
            hasMain: currentUrl.includes('/search/'),
          };
        }
        if (source.includes('anchors:')) return { noResults: true, anchors: 0 };
        if (source.includes('mutual connections')) return [];
        if (source.includes('no results found')) return true;
        return null;
      },
      async close() {},
    },
  };
}

test('a search navigation timeout is retried instead of parking the campaign', async () => {
  const fake = fakeSearchPage({ failGotos: 1 });
  const progress = [];
  const result = await runLiveSearchInBrowser(
    { newPage: async () => fake.page },
    'Google',
    { navigationTimeoutMs: 5000, onProgress: (message) => progress.push(message) },
  );
  assert.equal(result.error, null);
  assert.equal(result.complete, true);
  assert.equal(result.companyId, '1441');
  assert.equal(fake.gotoCalls(), 2, 'the timed-out page load was retried');
  assert.ok(progress.some((message) => /retrying/i.test(message)));
});

test('a final navigation timeout reports a clear retryable error, not the raw Puppeteer message', async () => {
  const fake = fakeSearchPage({ failAll: true });
  const result = await runLiveSearchInBrowser(
    { newPage: async () => fake.page },
    'Google',
    { navigationTimeoutMs: 5000 },
  );
  assert.equal(result.results.length, 0);
  assert.equal(result.transient, true);
  assert.match(result.error, /took too long to load/i);
  assert.doesNotMatch(result.error, /Navigation timeout of 35000 ms exceeded/);
  assert.equal(fake.gotoCalls(), 2);
});

test('navigateLinkedInPage keeps a usable target page after a slow load', async () => {
  const url = 'https://www.linkedin.com/search/results/people/?keywords=Harman';
  let gotoCalls = 0;
  const page = {
    async goto() {
      gotoCalls += 1;
      throw new Error('Navigation timeout of 45000 ms exceeded');
    },
    async evaluate(fn) {
      const source = typeof fn === 'function' ? fn.toString() : String(fn);
      if (source.includes('readyState')) {
        return { href: url, ready: 'interactive', hasMain: true };
      }
      return null;
    },
  };
  await navigateLinkedInPage(page, url, { timeoutMs: 5000, retryDelayMs: 1 });
  assert.equal(gotoCalls, 1, 'no second navigation is needed when the target document is usable');
});

test('navigateLinkedInPage hands a sign-in wall back to the caller instead of retrying', async () => {
  let gotoCalls = 0;
  const page = {
    async goto() {
      gotoCalls += 1;
      throw new Error('Navigation timeout of 20000 ms exceeded');
    },
    async evaluate(fn) {
      const source = typeof fn === 'function' ? fn.toString() : String(fn);
      if (source.includes('readyState')) {
        return { href: 'https://www.linkedin.com/authwall?trk=1', ready: 'complete', hasMain: false };
      }
      return null;
    },
  };
  await navigateLinkedInPage(page, 'https://www.linkedin.com/search/results/people/?keywords=Harman', {
    timeoutMs: 5000,
    retryDelayMs: 1,
  });
  assert.equal(gotoCalls, 1, 'authwall is a final destination, not a page to retry');
});

test('navigateLinkedInPage stops promptly when the campaign is stopped', async () => {
  const page = { goto: async () => { throw new Error('should not run'); } };
  await assert.rejects(
    () => navigateLinkedInPage(page, 'https://www.linkedin.com/feed/', { shouldStop: () => true }),
    (err) => err.stopped === true,
  );
});
