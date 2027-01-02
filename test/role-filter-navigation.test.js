import test from 'node:test';
import assert from 'node:assert/strict';

import { LinkedInBotEngine } from '../lib/bot-engine.js';

const BASE_PEOPLE = 'https://www.linkedin.com/company/acme/people/';
const BASE_PROFILE = 'https://www.linkedin.com/company/acme/';

function bareBot() {
  const engine = Object.create(LinkedInBotEngine.prototype);
  engine.config = {
    companyName: 'Acme',
    companySlug: 'acme',
    basePeopleUrl: BASE_PEOPLE,
    companyProfileUrl: BASE_PROFILE,
    roles: ['Hiring', 'Referral'],
    connectionsPerFilter: 7,
    headless: true,
    useGlobalSearch: false,
  };
  engine.logs = [];
  engine.log = (message, level = 'info') => engine.logs.push({ message, level });
  engine.emit = () => {};
  engine.sleep = async () => {};
  engine.shouldStop = false;
  engine.hasSecurityChallenge = async () => false;
  engine.sentList = [];
  engine.stats = { sent: 0 };
  return engine;
}

/**
 * Fake company People page. `onGoto` and `onEnter` let each test choose how
 * LinkedIn behaves (keep the URL keyword, strip it, show a filter pill, etc.).
 */
function fakeRolePage({ initialUrl = BASE_PEOPLE, onGoto, onEnter } = {}) {
  let url = initialUrl;
  const state = {
    inputValue: '',
    inputDisabled: false,
    clearAll: false,
    activePillKeyword: '',
  };
  const calls = [];
  let clearAllClicks = 0;
  let waitForFunctionCalls = 0;

  const keyboard = {
    async press(key) {
      calls.push(['keyboard.press', key]);
      if (key === 'Enter' && typeof onEnter === 'function') {
        await onEnter({ page: fake, state, setUrl: (next) => { url = next; } });
      }
    },
  };

  const inputHandle = {
    get disabled() { return state.inputDisabled; },
    getAttribute(name) {
      if (name === 'aria-disabled') return state.inputDisabled ? 'true' : null;
      return null;
    },
    async click(options) {
      calls.push(['input.click', options]);
    },
    async type(text) {
      calls.push(['input.type', text]);
      state.inputValue = text;
    },
  };

  const fake = {
    calls,
    state,
    keyboard,
    get clearAllClicks() { return clearAllClicks; },
    get waitForFunctionCalls() { return waitForFunctionCalls; },
    url: () => url,
    async bringToFront() { calls.push(['bringToFront']); },
    async goto(next) {
      calls.push(['goto', String(next)]);
      url = String(next);
      if (typeof onGoto === 'function') {
        await onGoto({ url, setUrl: (value) => { url = value; }, state });
      }
      return { status: () => 200 };
    },
    async $(selector) {
      calls.push(['$', selector]);
      return selector.includes('people-search-keywords') ? inputHandle : null;
    },
    async waitForFunction() {
      waitForFunctionCalls += 1;
      return true;
    },
    async evaluate(fn, arg) {
      const source = String(fn);
      // readRoleFilterState
      if (source.includes('people-search-keywords') && source.includes('activePill')) {
        const wanted = String(arg || '').trim().toLowerCase();
        return {
          inputValue: state.inputValue,
          hasInput: true,
          disabled: state.inputDisabled,
          clearAll: state.clearAll,
          activePill: Boolean(state.activePillKeyword) && state.activePillKeyword.trim().toLowerCase() === wanted,
        };
      }
      // Disabled check on the input handle.
      if (source.includes('aria-disabled') && arg && typeof arg === 'object') {
        return Boolean(arg.disabled || arg.getAttribute('aria-disabled') === 'true');
      }
      // Clear-all click inside the search-box fallback.
      if (source.includes('clear\\s+all')) {
        if (!state.clearAll) return false;
        clearAllClicks += 1;
        state.clearAll = false;
        state.inputDisabled = false;
        state.inputValue = '';
        state.activePillKeyword = '';
        return true;
      }
      // inspectLinkedInPage()
      if (source.includes('selectors') || source.includes('global-nav')) {
        return {
          hasNav: true,
          hasAppShell: true,
          hasChallengeElement: false,
          hasPasswordField: false,
          bodyText: '',
        };
      }
      // The remaining calls are scrolling/tab-click helpers.
      return undefined;
    },
  };

  return fake;
}

function keywordFromUrl(value) {
  try {
    return new URL(value).searchParams.get('keywords') || '';
  } catch {
    return '';
  }
}

test('role filter navigates directly to the filtered company People URL instead of clicking Clear all', async () => {
  const engine = bareBot();
  const page = fakeRolePage({
    onGoto: ({ url, state }) => {
      const keyword = keywordFromUrl(url);
      state.inputValue = keyword;
      state.inputDisabled = true;
      state.clearAll = true;
    },
  });

  const ok = await engine.navigateToRoleFilterPage(page, 'Hiring');

  assert.equal(ok, true);
  assert.ok(page.calls.some(([name, value]) => name === 'goto' && value === `${BASE_PEOPLE}?keywords=Hiring`));
  assert.equal(page.clearAllClicks, 0, 'direct filter URL must not clear the active filter first');
  assert.equal(page.waitForFunctionCalls, 1, 'verified page continues to wait for member cards');
});

test('role filter falls back to the People search box and accepts an active keyword pill as verification', async () => {
  const engine = bareBot();
  const page = fakeRolePage({
    // Simulate LinkedIn stripping ?keywords= from the address bar on load.
    onGoto: ({ setUrl }) => setUrl(BASE_PEOPLE),
    onEnter: ({ state }) => {
      state.activePillKeyword = state.inputValue;
      state.inputDisabled = true;
      state.clearAll = true;
    },
  });

  const ok = await engine.navigateToRoleFilterPage(page, 'Referral');

  assert.equal(ok, true);
  assert.ok(page.calls.some(([name, value]) => name === 'input.type' && value === 'Referral'));
  assert.ok(page.calls.some(([name, value]) => name === 'keyboard.press' && value === 'Enter'));
  assert.equal(page.clearAllClicks, 0, 'an enabled input does not need Clear all');
  assert.equal(page.waitForFunctionCalls, 1);
});

test('role filter clears a locked previous keyword and verifies the newly typed keyword in the URL', async () => {
  const engine = bareBot();
  const page = fakeRolePage({
    onGoto: ({ setUrl }) => {
      setUrl(BASE_PEOPLE);
    },
    onEnter: ({ state, setUrl }) => {
      setUrl(`${BASE_PEOPLE}?keywords=${encodeURIComponent(state.inputValue)}`);
      state.inputDisabled = true;
      state.clearAll = true;
    },
  });
  // A previous "Hiring" keyword is still active and locks the input.
  page.state.inputValue = 'Hiring';
  page.state.inputDisabled = true;
  page.state.clearAll = true;
  page.state.activePillKeyword = 'Hiring';

  const ok = await engine.navigateToRoleFilterPage(page, 'Recruiter');

  assert.equal(ok, true);
  assert.equal(page.clearAllClicks, 1, 'locked keyword input is cleared before typing the next role');
  assert.ok(page.calls.some(([name, value]) => name === 'input.type' && value === 'Recruiter'));
  assert.equal(keywordFromUrl(page.url()), 'Recruiter');
  assert.equal(page.waitForFunctionCalls, 1);
});

test('an unverified role filter returns false and never continues with unfiltered people', async () => {
  const engine = bareBot();
  const page = fakeRolePage({
    // LinkedIn strips the keyword query and the search box does not apply it.
    onGoto: ({ setUrl }) => setUrl(BASE_PEOPLE),
    onEnter: () => {},
  });

  const ok = await engine.navigateToRoleFilterPage(page, 'Talent Acquisition');

  assert.equal(ok, false);
  assert.ok(
    engine.logs.some((entry) => /Could not confirm the "Talent Acquisition" filter stayed applied/i.test(entry.message)),
    'failure is logged clearly',
  );
  assert.equal(page.waitForFunctionCalls, 0, 'unfiltered results are never scraped or invited');
  assert.equal(page.clearAllClicks, 0, 'no destructive clear was performed on an enabled input');
});

test('processRoleFilterWithRecovery skips the role without processing when the filter cannot be verified', async () => {
  const engine = bareBot();
  engine.page = fakeRolePage({
    onGoto: ({ setUrl }) => setUrl(BASE_PEOPLE),
    onEnter: () => {},
  });
  let processCalls = 0;
  engine.process10ConnectionsForFilter = async () => {
    processCalls += 1;
    return 1;
  };

  const result = await engine.processRoleFilterWithRecovery('Hiring', 1, 2, new Set(), new Set());

  assert.equal(result.stopped, false);
  assert.equal(result.pageInvalid, true);
  assert.equal(result.sentThisFilter, 0);
  assert.equal(processCalls, 0, 'no invites are sent from an unfiltered People page');
});
