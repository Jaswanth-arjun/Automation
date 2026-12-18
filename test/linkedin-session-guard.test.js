import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectLinkedInPage, isLinkedInBlocked } from '../lib/linkedin-session-guard.js';

function fakePage(url, dom) {
  return {
    url: () => url,
    evaluate: async () => dom,
  };
}

test('signed-in feed with "security check" words in posts is not a challenge', async () => {
  const page = fakePage('https://www.linkedin.com/feed/', { state: 'ok' });
  assert.equal((await inspectLinkedInPage(page)).state, 'ok');
  assert.equal(await isLinkedInBlocked(page), false);
});

test('login URL is logged out', async () => {
  const page = fakePage('https://www.linkedin.com/login', { state: 'ok' });
  assert.equal((await inspectLinkedInPage(page)).state, 'logged_out');
  assert.equal(await isLinkedInBlocked(page), true);
});

test('authwall URL is blocked', async () => {
  const page = fakePage('https://www.linkedin.com/authwall?trk=bf', { state: 'unknown' });
  assert.equal((await inspectLinkedInPage(page)).state, 'logged_out');
});

test('checkpoint URL is a challenge', async () => {
  const page = fakePage('https://www.linkedin.com/checkpoint/challenge/123', { state: 'unknown' });
  assert.equal((await inspectLinkedInPage(page)).state, 'challenge');
  assert.equal(await isLinkedInBlocked(page), true);
});

test('challenge page without nav is detected', async () => {
  const page = fakePage('https://www.linkedin.com/feed/', { state: 'challenge' });
  assert.equal((await inspectLinkedInPage(page)).state, 'challenge');
});

test('page still loading is unknown, not blocked', async () => {
  const page = fakePage('https://www.linkedin.com/feed/', { state: 'unknown' });
  assert.equal((await inspectLinkedInPage(page)).state, 'unknown');
  assert.equal(await isLinkedInBlocked(page), false);
});
