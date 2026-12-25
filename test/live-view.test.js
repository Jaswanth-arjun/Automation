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

function fakeCdpPage({ url = 'https://www.linkedin.com/feed/', seedData = '' } = {}) {
  const calls = [];
  const listeners = new Map();
  const client = {
    calls,
    on(event, fn) {
      listeners.set(event, [...(listeners.get(event) || []), fn]);
    },
    off(event, fn) {
      listeners.set(event, (listeners.get(event) || []).filter((item) => item !== fn));
    },
    emit(event, payload) {
      for (const fn of listeners.get(event) || []) fn(payload);
    },
    async send(command, params) {
      calls.push({ command, params });
      if (command === 'Page.captureScreenshot') return { data: seedData };
      return undefined;
    },
    async detach() {
      calls.push({ command: 'detach' });
    },
  };
  let currentUrl = url;
  const page = {
    url: () => currentUrl,
    title: async () => 'LinkedIn',
    screenshot: async () => { throw new Error('screenshot must not run while streaming'); },
    isClosed: () => false,
    createCDPSession: async () => client,
  };
  return {
    page,
    client,
    calls,
    setUrl(next) { currentUrl = next; },
  };
}

const wait = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms));

test('live snapshot streams CDP frames from memory without calling screenshot', async () => {
  const { page, client, calls } = fakeCdpPage();
  const engine = { campaignId: 's1', livePage: async () => page };
  const live = new LiveView({ seedDelayMs: 10000 });
  const first = await live.snapshot(engine);
  assert.equal(first.available, false);
  assert.match(first.reason, /Starting live view/);
  await wait();
  assert.ok(calls.some((call) => call.command === 'Page.startScreencast'));
  const start = calls.find((call) => call.command === 'Page.startScreencast');
  assert.equal(start.params.format, 'jpeg');
  assert.equal(start.params.everyNthFrame, 1);
  const enableIndex = calls.findIndex((call) => call.command === 'Page.enable');
  const startIndex = calls.findIndex((call) => call.command === 'Page.startScreencast');
  assert.ok(enableIndex >= 0, 'Page domain is enabled before streaming');
  assert.ok(enableIndex < startIndex, 'Page.enable must precede Page.startScreencast');

  const frameA = Buffer.from([0xff, 0xd8, 0x01, 0x02, 0xff, 0xd9]);
  client.emit('Page.screencastFrame', { data: frameA.toString('base64'), sessionId: 7 });
  await wait(1);
  const second = await live.snapshot(engine);
  assert.equal(second.available, true);
  assert.equal(second.streaming, true);
  assert.equal(second.url, 'https://www.linkedin.com/feed/');
  assert.deepEqual(Buffer.from(second.jpeg), frameA);
  assert.ok(second.frameId);
  const same = await live.snapshot(engine);
  assert.equal(same.frameId, second.frameId, 'an unchanged frame keeps the same id');

  const frameB = Buffer.from([0xff, 0xd8, 0x03, 0x04, 0xff, 0xd9]);
  client.emit('Page.screencastFrame', { data: frameB.toString('base64'), sessionId: 8 });
  await wait(1);
  const third = await live.snapshot(engine);
  assert.notEqual(third.frameId, second.frameId, 'a new painted frame gets a new id');
  assert.deepEqual(Buffer.from(third.jpeg), frameB);
  assert.ok(calls.some((call) => call.command === 'Page.screencastFrameAck' && call.params.sessionId === 7));
  assert.equal(calls.some((call) => call.command === 'Page.captureScreenshot'), false, 'no screenshot is needed while frames stream');
  assert.equal(calls.some((call) => call.command === 'screenshot'), false);

  await live.forget('s1');
  assert.ok(calls.some((call) => call.command === 'Page.stopScreencast'));
  assert.ok(calls.some((call) => call.command === 'detach'));
});

test('live stream seeds a static page once when no screencast frame arrives', async () => {
  const seed = Buffer.from([0xff, 0xd8, 0xaa, 0xbb, 0xff, 0xd9]);
  const { page, calls } = fakeCdpPage({ seedData: seed.toString('base64') });
  const engine = { campaignId: 's2', livePage: async () => page };
  const live = new LiveView({ seedDelayMs: 5, captureTimeoutMs: 500 });
  await live.snapshot(engine);
  await wait(35);
  const snap = await live.snapshot(engine);
  assert.equal(snap.available, true);
  assert.deepEqual(Buffer.from(snap.jpeg), seed);
  assert.equal(calls.filter((call) => call.command === 'Page.captureScreenshot').length, 1);
  await live.snapshot(engine);
  await live.snapshot(engine);
  assert.equal(calls.filter((call) => call.command === 'Page.captureScreenshot').length, 1, 'seed capture is bounded to once per URL');
  await live.forget('s2');
});

test('live stream never pairs a stale frame with a new page URL', async () => {
  const { page, client, setUrl } = fakeCdpPage({ url: 'https://www.linkedin.com/company/harman/about/' });
  const engine = { campaignId: 's3', livePage: async () => page };
  const live = new LiveView({ seedDelayMs: 10000 });
  await live.snapshot(engine);
  await wait();
  const companyFrame = Buffer.from([0xff, 0xd8, 0x11, 0xff, 0xd9]);
  client.emit('Page.screencastFrame', { data: companyFrame.toString('base64'), sessionId: 1 });
  await wait(1);
  const company = await live.snapshot(engine);
  assert.equal(company.available, true);
  assert.equal(company.syncing, false);

  setUrl('https://www.linkedin.com/search/results/people/');
  const navigating = await live.snapshot(engine);
  assert.equal(navigating.available, true);
  assert.equal(navigating.syncing, true);
  assert.equal(navigating.url, 'https://www.linkedin.com/company/harman/about/');
  assert.deepEqual(Buffer.from(navigating.jpeg), companyFrame, 'old frame must keep its own URL while the new page loads');

  const searchFrame = Buffer.from([0xff, 0xd8, 0x22, 0xff, 0xd9]);
  client.emit('Page.screencastFrame', { data: searchFrame.toString('base64'), sessionId: 2 });
  await wait(1);
  const search = await live.snapshot(engine);
  assert.equal(search.syncing, false);
  assert.equal(search.url, 'https://www.linkedin.com/search/results/people/');
  assert.deepEqual(Buffer.from(search.jpeg), searchFrame);
  await live.forget('s3');
});

test('a brief page lookup stall keeps the last frame instead of blinking the mirror', async () => {
  const { page, client, calls } = fakeCdpPage({ url: 'https://www.linkedin.com/search/results/people/' });
  let stall = false;
  const engine = {
    campaignId: 's5',
    livePage: () => (stall ? new Promise(() => {}) : Promise.resolve(page)),
  };
  const live = new LiveView({ seedDelayMs: 10000, metaTimeoutMs: 20 });
  await live.snapshot(engine);
  await wait();
  const frame = Buffer.from([0xff, 0xd8, 0x55, 0xff, 0xd9]);
  client.emit('Page.screencastFrame', { data: frame.toString('base64'), sessionId: 5 });
  await wait(1);
  const first = await live.snapshot(engine);
  assert.equal(first.available, true);

  stall = true;
  const started = Date.now();
  const stalled = await live.snapshot(engine);
  assert.ok(Date.now() - started < 500);
  assert.equal(stalled.available, true);
  assert.equal(stalled.streaming, true);
  assert.equal(stalled.stalled, true);
  assert.equal(stalled.frameId, first.frameId);
  assert.deepEqual(Buffer.from(stalled.jpeg), frame);
  assert.equal(calls.filter((call) => call.command === 'Page.startScreencast').length, 1, 'the stream is not restarted');
  assert.equal(calls.some((call) => call.command === 'Page.stopScreencast'), false);

  stall = false;
  const resumed = await live.snapshot(engine);
  assert.equal(resumed.available, true);
  assert.equal(resumed.frameId, first.frameId);
  await live.forget('s5');
});

test('a tab switch keeps the last frame on screen until the new tab paints', async () => {
  const first = fakeCdpPage({ url: 'https://www.linkedin.com/search/results/people/' });
  const second = fakeCdpPage({ url: 'https://www.linkedin.com/in/someone/' });
  let current = first.page;
  const engine = { campaignId: 's4', livePage: async () => current };
  const live = new LiveView({ seedDelayMs: 10000 });
  await live.snapshot(engine);
  await wait();
  first.client.emit('Page.screencastFrame', { data: Buffer.from('page-one').toString('base64'), sessionId: 1 });
  await wait(1);
  assert.equal((await live.snapshot(engine)).available, true);

  current = second.page;
  const switching = await live.snapshot(engine);
  assert.equal(switching.available, true, 'the mirror must not blink off during a tab switch');
  assert.equal(switching.syncing, true);
  assert.equal(switching.url, 'https://www.linkedin.com/search/results/people/', 'the old frame keeps its own URL');
  assert.deepEqual(Buffer.from(switching.jpeg), Buffer.from('page-one'));
  assert.ok(first.calls.some((call) => call.command === 'Page.stopScreencast'));
  first.client.emit('Page.screencastFrame', { data: Buffer.from('late').toString('base64'), sessionId: 99 });
  await wait(1);
  assert.equal(first.calls.some((call) => call.command === 'Page.screencastFrameAck' && call.params.sessionId === 99), false, 'old tab frames are ignored after switching');
  await wait();
  second.client.emit('Page.screencastFrame', { data: Buffer.from('page-two').toString('base64'), sessionId: 2 });
  await wait(1);
  const next = await live.snapshot(engine);
  assert.equal(next.available, true);
  assert.equal(next.syncing, false);
  assert.deepEqual(Buffer.from(next.jpeg), Buffer.from('page-two'));
  assert.equal(next.url, 'https://www.linkedin.com/in/someone/');
  await live.forget('s4');
});

test('a closed tab followed by a new tab keeps the last frame instead of blinking off', async () => {
  const first = fakeCdpPage({ url: 'https://www.linkedin.com/school/nbkr/posts/' });
  const second = fakeCdpPage({ url: 'https://www.linkedin.com/in/someone/' });
  let current = first.page;
  const engine = { campaignId: 's7', livePage: async () => current };
  const live = new LiveView({ seedDelayMs: 10000 });
  await live.snapshot(engine);
  await wait();
  first.client.emit('Page.screencastFrame', { data: Buffer.from('school').toString('base64'), sessionId: 1 });
  await wait(1);
  assert.equal((await live.snapshot(engine)).available, true);

  // Profile check closes the tab; the next poll has no usable page yet.
  current = null;
  const closed = await live.snapshot(engine);
  assert.equal(closed.available, true);
  assert.deepEqual(Buffer.from(closed.jpeg), Buffer.from('school'));

  // A fresh tab opens. The old frame must stay until the new tab paints.
  current = second.page;
  const reopening = await live.snapshot(engine);
  assert.equal(reopening.available, true, 'the mirror must not blink off when a closed tab is replaced');
  assert.equal(reopening.syncing, true);
  assert.equal(reopening.url, 'https://www.linkedin.com/school/nbkr/posts/');
  assert.deepEqual(Buffer.from(reopening.jpeg), Buffer.from('school'));

  await wait();
  second.client.emit('Page.screencastFrame', { data: Buffer.from('profile').toString('base64'), sessionId: 2 });
  await wait(1);
  const next = await live.snapshot(engine);
  assert.equal(next.available, true);
  assert.equal(next.syncing, false);
  assert.equal(next.url, 'https://www.linkedin.com/in/someone/');
  assert.deepEqual(Buffer.from(next.jpeg), Buffer.from('profile'));
  await live.forget('s7');
});

test('a closed tab keeps the last frame briefly, then drops it after the grace period', async () => {
  const first = fakeCdpPage({ url: 'https://www.linkedin.com/school/nbkr/posts/' });
  let current = first.page;
  const engine = { campaignId: 's6', livePage: async () => current };
  const live = new LiveView({ seedDelayMs: 10000, frameGraceMs: 40 });
  await live.snapshot(engine);
  await wait();
  first.client.emit('Page.screencastFrame', { data: Buffer.from('school').toString('base64'), sessionId: 1 });
  await wait(1);
  assert.equal((await live.snapshot(engine)).available, true);

  current = null;
  const closed = await live.snapshot(engine);
  assert.equal(closed.available, true);
  assert.equal(closed.syncing, true);
  assert.deepEqual(Buffer.from(closed.jpeg), Buffer.from('school'));

  await wait(70);
  const expired = await live.snapshot(engine);
  assert.equal(expired.available, false);
  assert.equal(expired.jpeg, null);
  await live.forget('s6');
});

test('repeated polls do not keep extending the closed-tab frame grace window', async () => {
  const first = fakeCdpPage({ url: 'https://www.linkedin.com/school/nbkr/posts/' });
  let current = first.page;
  const engine = { campaignId: 's8', livePage: async () => current };
  const live = new LiveView({ seedDelayMs: 10000, frameGraceMs: 60 });
  await live.snapshot(engine);
  await wait();
  first.client.emit('Page.screencastFrame', { data: Buffer.from('school').toString('base64'), sessionId: 1 });
  await wait(1);
  assert.equal((await live.snapshot(engine)).available, true);

  current = null;
  assert.equal((await live.snapshot(engine)).available, true, 'the frame is kept while grace begins');
  for (let i = 0; i < 3; i += 1) {
    await wait(10);
    // Every poll during the grace period must not reset the deadline.
    assert.equal((await live.snapshot(engine)).available, true);
  }
  await wait(45);
  const expired = await live.snapshot(engine);
  assert.equal(expired.available, false, 'polling itself must not extend the grace window');
  assert.equal(expired.jpeg, null);
  await live.forget('s8');
});

test('live frames notify watchers only for newly painted frames', async () => {
  const { page, client } = fakeCdpPage({ url: 'https://www.linkedin.com/feed/' });
  const engine = { campaignId: 's9', livePage: async () => page };
  const live = new LiveView({ seedDelayMs: 10000 });
  const seen = [];
  const stop = live.watch((info) => seen.push(info));
  await live.snapshot(engine);
  await wait();
  client.emit('Page.screencastFrame', { data: Buffer.from('one').toString('base64'), sessionId: 1 });
  await wait(1);
  await live.snapshot(engine);
  await live.snapshot(engine);
  client.emit('Page.screencastFrame', { data: Buffer.from('two').toString('base64'), sessionId: 2 });
  await wait(1);
  await live.snapshot(engine);
  assert.equal(seen.length, 2, 'repeated snapshots of the same frame emit nothing');
  assert.ok(seen.every((info) => info.campaignId === 's9'));
  assert.notEqual(seen[0].frameId, seen[1].frameId);
  stop();
  await live.forget('s9');
});
