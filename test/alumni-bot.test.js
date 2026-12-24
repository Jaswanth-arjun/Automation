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

function noteModalPage({
  noteAreaVisible = true,
  addNoteClickable = true,
  sendClickable = true,
  directSendClickable = true,
  swallowTypes = 0,
  forceWorks = true,
  closeOnSend = true,
} = {}) {
  const state = {
    modalOpen: true,
    noteAreaVisible,
    addNoteClickable,
    sendClickable,
    directSendClickable,
    directSendVisible: directSendClickable,
    swallowTypes,
    forceWorks,
    closeOnSend,
    noteValue: '',
    typeCalls: 0,
    sendClicks: 0,
    directSendClicks: 0,
    ctrlDown: false,
    selectedAll: false,
    clicks: [],
  };
  const page = {
    state,
    async evaluate(fn, arg) {
      const src = String(fn);
      if (src.includes('hasSendWithout')) {
        // Modal shows "Add a note" and/or "Send without a note".
        return state.modalOpen && (state.addNoteClickable || state.directSendVisible);
      }
      if (src.includes('modalText: (modal.innerText')) return { modalText: '' };
      if (src.includes("text === 'add a note'")) {
        return state.addNoteClickable ? { x: 10, y: 10 } : null;
      }
      if (src.includes('Object.getOwnPropertyDescriptor(proto')) {
        if (!state.forceWorks) return false;
        state.noteValue = String(arg || '');
        return true;
      }
      if (src.includes('return !!ta')) return state.noteAreaVisible;
      if (src.includes('ta.tagName')) return state.noteValue;
      if (src.includes("new Event('input'")) return undefined;
      if (src.includes('targetBtn')) {
        return state.sendClickable && state.modalOpen ? { x: 30, y: 30 } : null;
      }
      if (src.includes('return !Array.from(')) return !state.modalOpen;
      if (src.includes('textarea, #custom-message') || src.includes('ta.getBoundingClientRect')) {
        return state.noteAreaVisible ? { x: 20, y: 20 } : null;
      }
      if (src.includes("send without a note")) {
        return state.directSendVisible && state.modalOpen ? { x: 40, y: 40 } : null;
      }
      return null;
    },
    mouse: {
      async move() {},
      async click(x, y) {
        state.clicks.push([x, y]);
        if (x === 10) state.noteAreaVisible = true;
        if (x === 30) {
          state.sendClicks += 1;
          if (state.closeOnSend) state.modalOpen = false;
        }
        if (x === 40) {
          state.directSendClicks += 1;
          state.modalOpen = false;
        }
      },
    },
    keyboard: {
      async down() { state.ctrlDown = true; },
      async up() { state.ctrlDown = false; },
      async press(key) {
        if (key === 'A' && state.ctrlDown) state.selectedAll = true;
        if (key === 'Backspace' && state.selectedAll) {
          state.noteValue = '';
          state.selectedAll = false;
        }
      },
      async type(text) {
        state.typeCalls += 1;
        if (state.typeCalls <= state.swallowTypes) return;
        if (state.selectedAll) {
          state.noteValue = String(text || '');
          state.selectedAll = false;
        } else {
          state.noteValue += String(text || '');
        }
      },
    },
  };
  return page;
}

const MODAL_NOTE = "Hi Ravi, I'm Asha Rao, also from Sri Venkateswara College of Engineering. I'd love to connect for the Software Engineer role at ABC Technologies. Thank you!";

test('connectionNoteMatches normalizes whitespace and rejects a missing/different note', () => {
  const engine = bareBot();
  assert.equal(engine.connectionNoteMatches(MODAL_NOTE, MODAL_NOTE), true);
  assert.equal(engine.connectionNoteMatches(`  ${MODAL_NOTE}\n`, MODAL_NOTE), true);
  assert.equal(engine.connectionNoteMatches(MODAL_NOTE.replace(/ /g, '  '), MODAL_NOTE), true);
  assert.equal(engine.connectionNoteMatches('', MODAL_NOTE), false);
  assert.equal(engine.connectionNoteMatches('Hi Ravi, plain note', MODAL_NOTE), false);
  assert.equal(engine.connectionNoteMatches(null, MODAL_NOTE), false);
});

test('handleConnectionModal verifies the personalised note is in the field before clicking Send', async () => {
  const engine = bareBot();
  const page = noteModalPage();
  const result = await engine.handleConnectionModal(
    page,
    'Ravi Kumar',
    'Software Engineer at ABC Technologies',
    'Software Engineer',
    '',
    { noteOverride: MODAL_NOTE, requireNote: true },
  );

  assert.equal(result.success, true);
  assert.equal(result.note, MODAL_NOTE);
  assert.equal(page.state.noteValue, MODAL_NOTE);
  assert.equal(page.state.sendClicks, 1);
  assert.equal(page.state.directSendClicks, 0);
});

test('handleConnectionModal retries typing and repairs the note field when text is swallowed', async () => {
  const engine = bareBot();
  // First keyboard type is swallowed; the retry typing succeeds.
  const retryPage = noteModalPage({ swallowTypes: 1 });
  const retried = await engine.handleConnectionModal(
    retryPage,
    'Ravi Kumar',
    '',
    'Software Engineer',
    '',
    { noteOverride: MODAL_NOTE, requireNote: true },
  );
  assert.equal(retried.success, true);
  assert.equal(retried.note, MODAL_NOTE);
  assert.ok(retryPage.state.typeCalls >= 2, 'typing is retried when the first value is missing');
  assert.equal(retryPage.state.sendClicks, 1);

  // Keyboard typing is always swallowed; the native value setter repairs it.
  const repairPage = noteModalPage({ swallowTypes: 99 });
  const repaired = await engine.handleConnectionModal(
    repairPage,
    'Ravi Kumar',
    '',
    'Software Engineer',
    '',
    { noteOverride: MODAL_NOTE, requireNote: true },
  );
  assert.equal(repaired.success, true);
  assert.equal(repairPage.state.noteValue, MODAL_NOTE);
  assert.equal(repairPage.state.sendClicks, 1);
});

test('handleConnectionModal refuses to send when the intended note cannot be verified', async () => {
  const engine = bareBot();
  const page = noteModalPage({ swallowTypes: 99, forceWorks: false });
  const result = await engine.handleConnectionModal(
    page,
    'Ravi Kumar',
    '',
    'Software Engineer',
    '',
    { noteOverride: MODAL_NOTE, requireNote: true },
  );

  assert.equal(result, false);
  assert.equal(page.state.sendClicks, 0, 'Send must not be clicked for an unverified note');
  assert.ok(engine.logs.some((entry) => /Refusing to send without the intended note/.test(entry.message)));
});

test('handleConnectionModal never falls back to Send without a note for required alumni notes', async () => {
  const engine = bareBot();
  const page = noteModalPage({
    noteAreaVisible: false,
    addNoteClickable: false,
    directSendClickable: true,
  });
  const result = await engine.handleConnectionModal(
    page,
    'Ravi Kumar',
    '',
    'Software Engineer',
    '',
    { noteOverride: MODAL_NOTE, requireNote: true },
  );

  assert.equal(result, false);
  assert.equal(page.state.sendClicks, 0);
  assert.equal(page.state.directSendClicks, 0, 'alumni notes must never send without the note');
});

test('handleConnectionModal keeps the plain direct-send path for Stage 2 when no note is required', async () => {
  const engine = bareBot();
  const page = noteModalPage({
    noteAreaVisible: false,
    addNoteClickable: false,
    directSendClickable: true,
  });
  const result = await engine.handleConnectionModal(
    page,
    'Stage Two',
    '',
    'Recruiter',
  );

  assert.equal(result.success, true);
  assert.equal(result.note, '(Sent without note)');
  assert.equal(page.state.directSendClicks, 1);
});
