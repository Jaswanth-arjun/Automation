import test from 'node:test';
import assert from 'node:assert/strict';

import { LinkedInBotEngine } from '../lib/bot-engine.js';
import { guardPage, isPageStallError, isRecoverablePageError } from '../lib/chrome-profile.js';

function bareBot() {
  const engine = Object.create(LinkedInBotEngine.prototype);
  engine.config = {
    companyName: 'ABC Technologies',
    roles: ['Referral'],
    connectionsPerFilter: 7,
    useAINotes: false,
    headless: true,
  };
  engine.logs = [];
  engine.log = (message, level = 'info') => engine.logs.push({ message, level });
  engine.sleep = async () => {};
  engine.shouldStop = false;
  engine.lastInviteError = '';
  engine.lastInviteStalled = false;
  engine.sentList = [];
  engine.stats = { sent: 0 };
  return engine;
}

function stallError(message = 'Runtime.callFunctionOn timed out. Increase the \'protocolTimeout\' setting in launch/connect calls for a higher timeout if needed.') {
  return new Error(message);
}

function fakeProfilePage() {
  const calls = [];
  let url = 'about:blank';
  return {
    calls,
    isClosed: () => false,
    url: () => url,
    async goto(next) {
      url = String(next);
      calls.push(['goto', url]);
      return { status: () => 200 };
    },
    async close() { calls.push(['close']); },
    async evaluate(fn) {
      const source = String(fn);
      calls.push(['evaluate', source.slice(0, 80)]);
      if (source.includes('dist-value')) return false;
      if (source.includes('invitation sent')) return false;
      return '';
    },
    mouse: { async move() {}, async click() {} },
  };
}

test('guardPage fails fast on a stalled page call and blocks further calls on that page', async () => {
  const raw = {
    async evaluate() { return new Promise(() => {}); },
    async close() {},
  };
  const page = guardPage(raw, { actionTimeoutMs: 30, label: 'Test page' });

  const started = Date.now();
  await assert.rejects(
    () => page.evaluate(() => 1),
    (err) => {
      assert.equal(err.code, 'LINKEDIN_PAGE_STALLED');
      assert.match(err.message, /Test page evaluate\(\) stopped responding/);
      return true;
    },
  );
  assert.ok(Date.now() - started < 2000, 'a stalled evaluate should fail in milliseconds, not minutes');
  assert.ok(page.__pageStalled, 'page is marked stalled after the watchdog fires');

  const secondStarted = Date.now();
  await assert.rejects(() => page.evaluate(() => 2), (err) => err.code === 'LINKEDIN_PAGE_STALLED');
  assert.ok(Date.now() - secondStarted < 250, 'later calls fail immediately instead of waiting again');
});

test('guardPage treats Puppeteer protocol timeouts as page stalls', async () => {
  const raw = {
    async evaluate() { throw stallError(); },
  };
  const page = guardPage(raw, { actionTimeoutMs: 5000 });

  await assert.rejects(() => page.evaluate(() => 1), (err) => isPageStallError(err));
  assert.ok(page.__pageStalled);
  assert.equal(isRecoverablePageError(page.__pageStalled), true);
});

test('guardPage honours an explicit long waitForFunction timeout', async () => {
  const raw = {
    waitForFunction: () => new Promise((resolve) => setTimeout(resolve, 50)),
  };
  const page = guardPage(raw, { actionTimeoutMs: 15 });
  // The human login wait passes 300000; the 15ms action watchdog must not cut it short.
  await page.waitForFunction(() => true, { timeout: 300000 });
});

test('guardPage unwraps guarded handles passed back into page.evaluate', async () => {
  const rawHandle = { id: 'raw-handle' };
  const seen = [];
  const raw = {
    async $() { return rawHandle; },
    async evaluate(fn, arg) {
      seen.push(arg);
      return arg === rawHandle;
    },
  };
  const page = guardPage(raw, { actionTimeoutMs: 100 });
  const handle = await page.$('#search');
  assert.equal(await page.evaluate((el) => el, handle), true);
  assert.equal(seen[0], rawHandle, 'Puppeteer receives the real handle, not the guard proxy');
});

test('isPageStallError follows wrapped navigation errors to the stalled page cause', () => {
  const wrapped = new Error('Profile page for X took too long to load after 2 attempts.');
  wrapped.code = 'LINKEDIN_NAVIGATION_FAILED';
  wrapped.cause = Object.assign(stallError('Profile page for X goto() stopped responding after 30s.'), { code: 'LINKEDIN_PAGE_STALLED' });
  assert.equal(isPageStallError(wrapped), true);
  assert.equal(isRecoverablePageError(wrapped), true);
});

test('processRoleFilterWithRecovery retries a stalled role on a fresh tab with only the remaining quota', async () => {
  const engine = bareBot();
  engine.page = { id: 'p1' };
  const seenPages = [];
  const quotas = [];

  engine.navigateToRoleFilterPage = async (page) => {
    seenPages.push(page.id);
    return true;
  };
  let processCalls = 0;
  engine.process10ConnectionsForFilter = async (page, role, sentProfiles, failedProfiles, quota) => {
    processCalls += 1;
    quotas.push(quota);
    if (processCalls === 1) {
      // One invite was already sent before the page froze mid-role.
      engine.sentList.push({ name: 'First Person', role });
      engine.stats.sent += 1;
      const err = new Error('LinkedIn page evaluate() stopped responding after 20s.');
      err.code = 'LINKEDIN_PAGE_STALLED';
      throw err;
    }
    engine.sentList.push({ name: 'Second Person', role });
    engine.stats.sent += 1;
    return 1;
  };
  let recoveries = 0;
  engine.recoverPageFromStall = async () => {
    recoveries += 1;
    engine.page = { id: 'p2' };
    return engine.page;
  };

  const result = await engine.processRoleFilterWithRecovery('Referral', 1, 2, new Set(), new Set());

  assert.equal(result.stopped, false);
  assert.equal(result.pageInvalid, false);
  assert.equal(result.sentThisFilter, 2);
  assert.equal(recoveries, 1, 'stuck tab was replaced once');
  assert.deepEqual(seenPages, ['p1', 'p2']);
  assert.deepEqual(quotas, [2, 1], 'retry only asks for the quota not already sent in this role');
  assert.equal(engine.stats.sent, 2);
  assert.ok(engine.logs.some((entry) => /opening a fresh tab and retrying/i.test(entry.message)));
});

test('processRoleFilterWithRecovery gives up after repeated stalls without restarting the role quota', async () => {
  const engine = bareBot();
  engine.page = { id: 'p1' };
  let recoveries = 0;
  engine.navigateToRoleFilterPage = async () => true;
  engine.process10ConnectionsForFilter = async () => {
    const err = new Error('LinkedIn page evaluate() stopped responding after 20s.');
    err.code = 'LINKEDIN_PAGE_STALLED';
    throw err;
  };
  engine.recoverPageFromStall = async () => {
    recoveries += 1;
    engine.page = { id: `p${recoveries + 1}` };
  };

  await assert.rejects(
    () => engine.processRoleFilterWithRecovery('Referral', 1, 2, new Set(), new Set()),
    (err) => isPageStallError(err),
  );
  assert.equal(recoveries, 2, 'two recoveries happen before the third and final attempt fails');
});

test('runWithPageRecovery retries once and reports a clear non-raw error after repeated protocol stalls', async () => {
  const engine = bareBot();
  engine.page = { id: 'p1' };
  let recoveries = 0;
  engine.recoverPageFromStall = async () => {
    recoveries += 1;
    engine.page = { id: `p${recoveries + 1}` };
  };

  let calls = 0;
  const value = await engine.runWithPageRecovery(async () => {
    calls += 1;
    if (calls === 1) throw stallError();
    return engine.page.id;
  }, { label: 'Test task' });
  assert.equal(value, 'p2');
  assert.equal(recoveries, 1);

  let failingCalls = 0;
  await assert.rejects(
    () => engine.runWithPageRecovery(async () => {
      failingCalls += 1;
      throw stallError();
    }, { label: 'Test task', attempts: 3 }),
    (err) => isPageStallError(err),
  );
  assert.equal(failingCalls, 3);
  assert.equal(recoveries, 3);

  const friendly = engine.friendlyPageError(stallError());
  assert.match(friendly, /LinkedIn stopped responding repeatedly/i);
  assert.doesNotMatch(friendly, /Runtime\.callFunctionOn|protocolTimeout/i);
  assert.match(engine.logs.map((entry) => entry.message).join('\n'), /opening a fresh LinkedIn tab and retrying/i);
});

test('recoverPageFromStall closes a wedged tab quickly and opens a fresh guarded page', async () => {
  const engine = bareBot();
  let newPages = 0;
  const rawFresh = {
    isClosed: () => false,
    async evaluate() { return 'ok'; },
    async close() {},
  };
  engine.browser = {
    connected: true,
    async newPage() {
      newPages += 1;
      return rawFresh;
    },
  };
  engine.page = {
    async close() { return new Promise(() => {}); },
  };

  const started = Date.now();
  const fresh = await engine.recoverPageFromStall({ closeTimeoutMs: 100, newPageTimeoutMs: 100 });

  assert.ok(Date.now() - started < 2000, 'a wedged tab close is bounded and does not hang recovery');
  assert.equal(newPages, 1);
  assert.equal(engine.page, fresh);
  assert.equal(fresh.__guardedPage, true);
  assert.equal(await fresh.evaluate(() => 1), 'ok');
});

test('recoverPageFromStall relaunches Chrome when the browser connection is dead', async () => {
  const engine = bareBot();
  let relaunched = 0;
  const rawFresh = { isClosed: () => false, async close() {} };
  engine.browser = { connected: false, async close() {} };
  engine.page = null;
  engine.launchAutomationBrowser = async () => {
    relaunched += 1;
    return { connected: true, async newPage() { return rawFresh; } };
  };

  const fresh = await engine.recoverPageFromStall({ closeTimeoutMs: 100, newPageTimeoutMs: 100 });
  assert.equal(relaunched, 1);
  assert.equal(engine.browser.connected, true);
  assert.equal(engine.page, fresh);
  assert.equal(fresh.__guardedPage, true);
});

test('connectViaProfilePage closes a stalled profile tab fast and reports a clear retry reason', async () => {
  const previous = process.env.CHROME_PAGE_ACTION_TIMEOUT_MS;
  process.env.CHROME_PAGE_ACTION_TIMEOUT_MS = '60';
  try {
    const engine = bareBot();
    const calls = [];
    const profileUrl = 'https://www.linkedin.com/in/hung-person';
    const page = {
      calls,
      isClosed: () => false,
      url: () => profileUrl,
      async goto(next) {
        calls.push(['goto', String(next)]);
        return { status: () => 200 };
      },
      async evaluate(fn) {
        const source = String(fn);
        // Let navigation settle checks through; freeze on the action-bar read.
        if (source.includes('readyState')) return { href: profileUrl, ready: 'complete', hasMain: true };
        return new Promise(() => {});
      },
      async close() { calls.push(['close']); },
      mouse: { async move() {}, async click() {} },
    };

    const started = Date.now();
    const result = await engine.connectViaProfilePage(
      { async newPage() { return page; } },
      profileUrl,
      'Hung Person',
      '',
      'Software Engineer',
      { requireNote: true },
    );
    const elapsed = Date.now() - started;

    assert.equal(result, false);
    assert.equal(engine.lastInviteStalled, true);
    assert.match(engine.lastInviteError, /LinkedIn stopped responding for Hung Person/);
    assert.doesNotMatch(engine.lastInviteError, /Runtime\.callFunctionOn|protocolTimeout/i);
    assert.ok(calls.some(([kind]) => kind === 'close'), 'the stuck tab is closed');
    assert.ok(elapsed < 3000, `the stalled profile attempt should fail fast (took ${elapsed}ms)`);
  } finally {
    if (previous === undefined) delete process.env.CHROME_PAGE_ACTION_TIMEOUT_MS;
    else process.env.CHROME_PAGE_ACTION_TIMEOUT_MS = previous;
  }
});

test('connectViaProfilePageWithRetry retries a stalled profile once in a fresh tab', async () => {
  const previous = process.env.CHROME_PAGE_ACTION_TIMEOUT_MS;
  process.env.CHROME_PAGE_ACTION_TIMEOUT_MS = '60';
  try {
    const engine = bareBot();
    const profileUrl = 'https://www.linkedin.com/in/retry-after-stall';
    const firstCalls = [];
    const stuckPage = {
      isClosed: () => false,
      url: () => profileUrl,
      async goto() { return { status: () => 200 }; },
      async evaluate() { return new Promise(() => {}); },
      async close() { firstCalls.push('close'); },
      mouse: { async move() {}, async click() {} },
    };
    const secondPage = fakeProfilePage();
    const pages = [stuckPage, secondPage];
    let opened = 0;
    const browser = {
      async newPage() {
        const page = pages[opened];
        opened += 1;
        return page;
      },
    };
    engine.handleConnectionModal = async () => ({ success: true });
    engine.inferGenderFromName = async () => 'neutral';
    engine.config.useAINotes = false;
    engine.config.connectionNote = '';

    const result = await engine.connectViaProfilePageWithRetry(
      browser,
      profileUrl,
      'Retry Person',
      '',
      'Software Engineer',
      {},
    );

    assert.equal(opened, 2, 'a fresh tab is opened for the retry');
    assert.ok(firstCalls.includes('close'), 'the stalled tab is closed');
    assert.ok(secondPage.calls.some(([kind]) => kind === 'close'), 'the fresh tab is cleaned up');
    assert.ok(result && result.success, 'the retry can still send the invite');
  } finally {
    if (previous === undefined) delete process.env.CHROME_PAGE_ACTION_TIMEOUT_MS;
    else process.env.CHROME_PAGE_ACTION_TIMEOUT_MS = previous;
  }
});
