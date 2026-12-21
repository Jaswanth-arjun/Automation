import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectLinkedInPage, isLinkedInBlocked, classifyLinkedInPageState } from '../lib/linkedin-session-guard.js';
import { buildLiAtCookie } from '../lib/session-manager.js';

// `dom` is what page.evaluate returns: the markers found on the page.
function fakePage(url, dom) {
  return {
    url: () => url,
    evaluate: async () => dom,
  };
}

const signedIn = { hasNav: true, hasAppShell: true };
const loading = {};

test('a synced li_at cookie is persisted for the later campaign browser', () => {
  const now = Date.UTC(2026, 11, 21, 10, 0, 0);
  const cookie = buildLiAtCookie('  li-at-value  ', { now, ttlDays: 30 });
  assert.equal(cookie.name, 'li_at');
  assert.equal(cookie.value, 'li-at-value');
  assert.equal(cookie.domain, '.linkedin.com');
  assert.equal(cookie.httpOnly, true);
  assert.equal(cookie.secure, true);
  // Without an expiry Chrome treats it as a session cookie and drops it when
  // the short-lived verification browser closes, so every resume looked like
  // an expired LinkedIn session.
  assert.equal(cookie.expires, Math.floor(now / 1000) + 30 * 24 * 60 * 60);
  assert.ok(cookie.expires > Math.floor(now / 1000));
});

test('signed-in feed with "security check" words in posts is not a challenge', async () => {
  const page = fakePage('https://www.linkedin.com/feed/', signedIn);
  assert.equal((await inspectLinkedInPage(page)).state, 'ok');
  assert.equal(await isLinkedInBlocked(page), false);
});

test('login URL is logged out', async () => {
  const page = fakePage('https://www.linkedin.com/login', signedIn);
  assert.equal((await inspectLinkedInPage(page)).state, 'logged_out');
  assert.equal(await isLinkedInBlocked(page), true);
});

test('authwall URL is blocked', async () => {
  const page = fakePage('https://www.linkedin.com/authwall?trk=bf', loading);
  assert.equal((await inspectLinkedInPage(page)).state, 'logged_out');
});

test('checkpoint URL is a challenge', async () => {
  const page = fakePage('https://www.linkedin.com/checkpoint/challenge/123', loading);
  assert.equal((await inspectLinkedInPage(page)).state, 'challenge');
  assert.equal(await isLinkedInBlocked(page), true);
});

test('challenge page without nav is detected', async () => {
  const page = fakePage('https://www.linkedin.com/feed/', { hasChallengeElement: true });
  assert.equal((await inspectLinkedInPage(page)).state, 'challenge');
});

test('page still loading is unknown, not blocked', async () => {
  const page = fakePage('https://www.linkedin.com/feed/', loading);
  assert.equal((await inspectLinkedInPage(page)).state, 'unknown');
  assert.equal(await isLinkedInBlocked(page), false);
});

/* ── regression: wording must never be treated as a login wall ─────────── */

test('challenge wording alone is not a challenge (the reconnect loop bug)', () => {
  const result = classifyLinkedInPageState({
    url: 'https://www.linkedin.com/company/bankofamerica/people/',
    hasNav: false,
    hasAppShell: false,
    hasChallengeElement: false,
    hasPasswordField: false,
    // A help link or an article on the page mentions these words.
    bodyText: 'Help Center · Security check · Verify your identity · Report unusual activity',
  });
  assert.equal(result.state, 'unknown');
  assert.equal(result.evidence, 'challenge-wording-only');
});

test('signed-in nav wins over captcha wording in page text', () => {
  const result = classifyLinkedInPageState({
    url: 'https://www.linkedin.com/feed/',
    hasNav: true,
    bodyText: 'Security check: verify your identity to keep your account safe',
  });
  assert.equal(result.state, 'ok');
});

test('signed-in app shell without the nav bar is still signed in', () => {
  const result = classifyLinkedInPageState({
    url: 'https://www.linkedin.com/company/bankofamerica/people/',
    hasNav: false,
    hasAppShell: true,
    bodyText: 'unusual activity',
  });
  assert.equal(result.state, 'ok');
  assert.equal(result.evidence, 'app-shell');
});

test('a real captcha element is still a challenge', () => {
  const result = classifyLinkedInPageState({
    url: 'https://www.linkedin.com/company/bankofamerica/people/',
    hasChallengeElement: true,
  });
  assert.equal(result.state, 'challenge');
});

test('a captcha on the login URL is still logged out', () => {
  const result = classifyLinkedInPageState({
    url: 'https://www.linkedin.com/uas/login-submit',
    hasChallengeElement: true,
  });
  assert.equal(result.state, 'logged_out');
});

test('a password field means logged out', () => {
  const result = classifyLinkedInPageState({
    url: 'https://www.linkedin.com/uas/login',
    hasPasswordField: true,
  });
  assert.equal(result.state, 'logged_out');
});

test('a company people page with no markers is unknown, never blocked', () => {
  const result = classifyLinkedInPageState({
    url: 'https://www.linkedin.com/company/bankofamerica/people/',
    bodyText: 'Bank of America people',
  });
  assert.equal(result.state, 'unknown');
  assert.equal(result.state === 'logged_out' || result.state === 'challenge', false);
});

test('a failed page read does not invent a logout', async () => {
  const page = {
    url: () => 'https://www.linkedin.com/feed/',
    evaluate: async () => { throw new Error('Attempted to use detached Frame'); },
  };
  const result = await inspectLinkedInPage(page);
  assert.equal(result.state, 'unknown');
  assert.equal(await isLinkedInBlocked(page), false);
});
