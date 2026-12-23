import test from 'node:test';
import assert from 'node:assert/strict';

import { LinkedInBotEngine } from '../lib/bot-engine.js';

// Use the real prototype without running the heavy constructor (no browser,
// no profile folder, no cache files).
function bareBot() {
  const engine = Object.create(LinkedInBotEngine.prototype);
  engine.config = {
    companyName: 'ABC Technologies',
    connectionNote: '',
    useAINotes: false,
    typingDelay: 25,
    senderCollege: 'Sri Venkateswara College of Engineering',
  };
  engine.logs = [];
  engine.log = (message, level = 'info') => engine.logs.push({ message, level });
  engine.sleep = async () => {};
  engine.inferGenderFromName = async () => { throw new Error('gender inference must be skipped for alumni notes'); };
  engine.inferGenderFromImage = async () => { throw new Error('gender inference must be skipped for alumni notes'); };
  return engine;
}

function fakeProfilePage({ pending = false } = {}) {
  const calls = [];
  let url = 'about:blank';
  const page = {
    calls,
    isClosed: () => false,
    url: () => url,
    async goto(next) { url = String(next); calls.push(['goto', url]); },
    async close() { calls.push(['close']); },
    async evaluate(fn) {
      calls.push(['evaluate', String(fn).slice(0, 80)]);
      if (String(fn).includes('invitation sent')) return pending;
      return '';
    },
  };
  return page;
}

function fakeBrowser(page) {
  return {
    newPage: async () => page,
  };
}

test('connectViaProfilePage runs the alumni verification gate and passes a custom note', async () => {
  const engine = bareBot();
  const page = fakeProfilePage();
  const captured = [];
  engine.handleConnectionModal = async (modalPage, name, headline, role, genderHint, options) => {
    captured.push({ modalPage, name, headline, role, genderHint, options });
    return { success: true, note: options.noteOverride };
  };

  const note = "Hi Ravi, I'm Asha Rao, also from Sri Venkateswara College of Engineering. I'd love to connect with a fellow alumnus — I'm applying for the Software Engineer role at ABC Technologies. Thank you!";
  let verified = 0;
  const result = await engine.connectViaProfilePage(
    fakeBrowser(page),
    'https://www.linkedin.com/in/ravi-kumar',
    'Ravi Kumar',
    'Software Engineer at ABC Technologies',
    'Software Engineer',
    {
      noteOverride: note,
      requireNote: true,
      skipGenderInference: true,
      verifyProfile: async (profilePage) => {
        verified += 1;
        assert.equal(profilePage, page);
        return { ok: true };
      },
    },
  );

  assert.equal(verified, 1);
  assert.equal(result.success, true);
  assert.equal(result.note, note);
  assert.equal(captured.length, 1);
  assert.equal(captured[0].name, 'Ravi Kumar');
  assert.equal(captured[0].options.noteOverride, note);
  assert.equal(captured[0].options.requireNote, true);
  assert.equal(captured[0].genderHint, '', 'gender inference is skipped when asked');
  assert.ok(captured[0].modalPage.url().includes('/preload/custom-invite/'));
  assert.ok(page.calls.some(([kind]) => kind === 'close'));
});

test('connectViaProfilePage rejects a profile before opening the invite modal', async () => {
  const engine = bareBot();
  const page = fakeProfilePage();
  let modalCalls = 0;
  engine.handleConnectionModal = async () => { modalCalls += 1; return { success: true }; };

  const result = await engine.connectViaProfilePage(
    fakeBrowser(page),
    'https://www.linkedin.com/in/not-alumni',
    'Wrong Person',
    '',
    'Software Engineer',
    {
      noteOverride: 'Hi Wrong, also from SVCE...',
      requireNote: true,
      skipGenderInference: true,
      verifyProfile: async () => ({ ok: false, reason: 'Education does not list the college.' }),
    },
  );

  assert.equal(result.rejected, true);
  assert.match(result.error, /Education does not list/);
  assert.equal(modalCalls, 0, 'no invite modal opens for a rejected profile');
  assert.ok(page.calls.some(([kind]) => kind === 'close'));
});

test('connectViaProfilePage skips verification when a request is already pending', async () => {
  const engine = bareBot();
  const page = fakeProfilePage({ pending: true });
  let verified = 0;
  const result = await engine.connectViaProfilePage(
    fakeBrowser(page),
    'https://www.linkedin.com/in/already-pending',
    'Pending Person',
    '',
    'Software Engineer',
    {
      noteOverride: 'Hi Pending, also from SVCE...',
      requireNote: true,
      skipGenderInference: true,
      verifyProfile: async () => { verified += 1; return { ok: true }; },
    },
  );

  assert.equal(result.pending, true);
  assert.equal(verified, 0);
  assert.ok(page.calls.some(([kind]) => kind === 'close'));
});

test('connectViaProfilePage without alumni options keeps the Stage 2 flow options empty', async () => {
  const engine = bareBot();
  const page = fakeProfilePage();
  let capturedOptions = null;
  engine.handleConnectionModal = async (modalPage, name, headline, role, genderHint, options) => {
    capturedOptions = options;
    return { success: true, note: 'default note' };
  };
  // Stage 2 has no note override; stub gender lookup so this test stays in-process.
  engine.inferGenderFromName = async () => '';
  engine.inferGenderFromImage = async () => '';

  const result = await engine.connectViaProfilePage(
    fakeBrowser(page),
    'https://www.linkedin.com/in/stage2-person',
    'Stage Two',
    'Recruiter',
    'Recruiter',
  );

  assert.equal(result.success, true);
  assert.deepEqual(capturedOptions, {});
});
