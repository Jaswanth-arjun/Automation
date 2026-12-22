import test from 'node:test';
import assert from 'node:assert/strict';
import { LiveView } from '../lib/live-view.js';

function fakePage({ screenshot = async () => Buffer.from('jpeg'), title = async () => 'LinkedIn' } = {}) {
  return {
    url: () => 'https://www.linkedin.com/feed/',
    title,
    screenshot,
    isClosed: () => false,
  };
}

test('live snapshot returns promptly when the page screenshot never settles', async () => {
  const page = fakePage({
    screenshot: () => new Promise(() => {}),
    title: () => new Promise(() => {}),
  });
  const engine = { campaignId: 'c1', livePage: async () => page };
  const live = new LiveView({ ttl: 0, metaTimeoutMs: 20, captureTimeoutMs: 25 });
  const started = Date.now();
  const snap = await live.snapshot(engine);
  assert.ok(Date.now() - started < 500);
  assert.equal(snap.available, false);
  assert.equal(snap.jpeg, null);
  assert.match(snap.reason, /finish loading/);
});

test('live snapshot keeps the last frame when a later capture stalls', async () => {
  let slow = false;
  const page = fakePage({
    screenshot: async () => {
      if (slow) return new Promise(() => {});
      return Buffer.from('frame-1');
    },
    title: async () => 'Feed',
  });
  const engine = { campaignId: 'c2', livePage: async () => page };
  const live = new LiveView({ ttl: 0, metaTimeoutMs: 20, captureTimeoutMs: 25 });
  const first = await live.snapshot(engine);
  assert.equal(first.available, true);
  assert.deepEqual(Buffer.from(first.jpeg), Buffer.from('frame-1'));
  slow = true;
  const started = Date.now();
  const second = await live.snapshot(engine);
  assert.ok(Date.now() - started < 500);
  assert.equal(second.available, false);
  assert.deepEqual(Buffer.from(second.jpeg), Buffer.from('frame-1'));
});

test('live snapshot does not hang when the engine page lookup never settles', async () => {
  const engine = { campaignId: 'c3', livePage: () => new Promise(() => {}) };
  const live = new LiveView({ ttl: 0, metaTimeoutMs: 20, captureTimeoutMs: 25 });
  const started = Date.now();
  const snap = await live.snapshot(engine);
  assert.ok(Date.now() - started < 500);
  assert.equal(snap.available, false);
  assert.match(snap.reason, /starting up/);
});
