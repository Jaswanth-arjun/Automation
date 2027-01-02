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

function fakeProfilePage({ pending = false, connected = false } = {}) {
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
      if (String(fn).includes('dist-value')) return connected;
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

// Profile page double that can simulate Puppeteer navigation timeouts and
// reports whether the document is usable after such a timeout.
function scriptedProfilePage({ gotoError = false, usable = false } = {}) {
  const calls = [];
  let url = 'about:blank';
  let gotoCount = 0;
  const page = {
    calls,
    isClosed: () => false,
    url: () => url,
    async goto(next) {
      gotoCount += 1;
      const target = String(next);
      calls.push(['goto', target]);
      const failed = typeof gotoError === 'function' ? gotoError(target, gotoCount) : Boolean(gotoError);
      url = target;
      if (failed) throw new Error('Navigation timeout of 30000 ms exceeded');
      return { status: () => 200 };
    },
    async close() { calls.push(['close']); },
    async evaluate(fn) {
      const source = String(fn);
      calls.push(['evaluate', source.slice(0, 90)]);
      if (source.includes('readyState')) {
        return { href: url, ready: usable ? 'interactive' : 'loading', hasMain: usable };
      }
      if (source.includes('dist-value')) return false;
      if (source.includes('invitation sent')) return false;
      if (source.includes('clicked_direct')) return { status: 'clicked_direct', rect: null };
      return '';
    },
    mouse: { async move() {}, async click() {} },
  };
  return page;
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
        assert.equal(profilePage.__rawPage || profilePage, page);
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

test('connectViaProfilePage skips already-connected profiles instead of failing the invite', async () => {
  const engine = bareBot();
  const page = fakeProfilePage({ connected: true });
  let verified = 0;
  let modalCalls = 0;
  engine.handleConnectionModal = async () => { modalCalls += 1; return { success: true }; };

  const result = await engine.connectViaProfilePage(
    fakeBrowser(page),
    'https://www.linkedin.com/in/already-connected',
    'Connected Alumnus',
    '',
    'Software Engineer',
    {
      noteOverride: 'Hi Connected, also from SVCE...',
      requireNote: true,
      skipGenderInference: true,
      verifyProfile: async () => { verified += 1; return { ok: true }; },
    },
  );

  assert.equal(result.alreadyConnected, true);
  assert.equal(verified, 0, 'an existing connection has nothing to verify or invite');
  assert.equal(modalCalls, 0, 'no invite modal opens for an existing connection');
  assert.equal(engine.lastInviteError, '', 'skipping is not a failure');
  assert.ok(page.calls.some(([kind]) => kind === 'close'));
});

test('connectViaProfilePage retries a transient navigation timeout and still sends', async () => {
  const engine = bareBot();
  const profileUrl = 'https://www.linkedin.com/in/retry-person';
  const page = scriptedProfilePage({
    gotoError: (target, count) => target === profileUrl && count === 1,
  });
  let modalCalls = 0;
  engine.handleConnectionModal = async () => { modalCalls += 1; return { success: true, note: 'Hi Retry, ...' }; };

  const result = await engine.connectViaProfilePage(
    fakeBrowser(page),
    profileUrl,
    'Retry Person',
    '',
    'Software Engineer',
    { noteOverride: 'Hi Retry, ...', requireNote: true, skipGenderInference: true },
  );

  assert.equal(result.success, true);
  assert.equal(modalCalls, 1, 'the invite still runs after the retry succeeds');
  assert.equal(page.calls.filter(([kind, value]) => kind === 'goto' && value === profileUrl).length, 2);
  assert.ok(page.calls.some(([kind, value]) => kind === 'goto' && value.includes('/preload/custom-invite/')));
  assert.equal(engine.lastInviteError, '');
  assert.ok(engine.logs.some((entry) => /retrying \(2\/2\)/i.test(entry.message)));
});

test('connectViaProfilePage continues when a slow profile navigation left a usable page', async () => {
  const engine = bareBot();
  const profileUrl = 'https://www.linkedin.com/in/slow-person';
  const page = scriptedProfilePage({
    gotoError: (target) => target === profileUrl,
    usable: true,
  });
  let modalCalls = 0;
  engine.handleConnectionModal = async () => { modalCalls += 1; return { success: true, note: 'Hi Slow, ...' }; };

  const result = await engine.connectViaProfilePage(
    fakeBrowser(page),
    profileUrl,
    'Slow Person',
    '',
    'Software Engineer',
    { noteOverride: 'Hi Slow, ...', requireNote: true, skipGenderInference: true },
  );

  assert.equal(result.success, true);
  assert.equal(modalCalls, 1);
  assert.equal(page.calls.filter(([kind, value]) => kind === 'goto' && value === profileUrl).length, 1, 'a usable page is reused without another load');
  assert.ok(engine.logs.some((entry) => /loaded slowly; continuing with the visible page/i.test(entry.message)));
});

test('connectViaProfilePage reports a clear error when the profile page never loads', async () => {
  const engine = bareBot();
  const profileUrl = 'https://www.linkedin.com/in/blocked-person';
  const page = scriptedProfilePage({
    gotoError: (target) => target === profileUrl,
    usable: false,
  });
  let modalCalls = 0;
  engine.handleConnectionModal = async () => { modalCalls += 1; return { success: true }; };

  const result = await engine.connectViaProfilePage(
    fakeBrowser(page),
    profileUrl,
    'Blocked Person',
    '',
    'Software Engineer',
    { noteOverride: 'Hi Blocked, ...', requireNote: true, skipGenderInference: true },
  );

  assert.equal(result, false);
  assert.equal(modalCalls, 0);
  assert.match(engine.lastInviteError, /Profile page for Blocked Person took too long to load after 2 attempts/i);
  assert.doesNotMatch(engine.lastInviteError, /Navigation timeout of 30000 ms exceeded/);
  assert.equal(page.calls.filter(([kind, value]) => kind === 'goto' && value === profileUrl).length, 2);
  assert.ok(page.calls.some(([kind]) => kind === 'close'));
});

test('connectViaProfilePage falls back to the profile flow when the custom-invite URL times out', async () => {
  const engine = bareBot();
  const profileUrl = 'https://www.linkedin.com/in/fallback-person';
  const inviteUrl = 'https://www.linkedin.com/preload/custom-invite/?vanityName=fallback-person';
  const page = scriptedProfilePage({
    gotoError: (target) => target === inviteUrl,
  });
  let modalCalls = 0;
  engine.handleConnectionModal = async () => { modalCalls += 1; return { success: true, note: 'Hi Fallback, ...' }; };

  const result = await engine.connectViaProfilePage(
    fakeBrowser(page),
    profileUrl,
    'Fallback Person',
    '',
    'Software Engineer',
    { noteOverride: 'Hi Fallback, ...', requireNote: true, skipGenderInference: true },
  );

  assert.equal(result.success, true);
  assert.equal(modalCalls, 1);
  const gotos = page.calls.filter(([kind]) => kind === 'goto').map(([, value]) => value);
  assert.deepEqual(gotos, [profileUrl, inviteUrl, profileUrl]);
  assert.ok(engine.logs.some((entry) => /Custom-invite page did not load/i.test(entry.message)));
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
  modalOpen = true,
  noteAreaVisible = true,
  addNoteClickable = true,
  sendClickable = true,
  directSendClickable = true,
  swallowTypes = 0,
  forceWorks = true,
  closeOnSend = true,
} = {}) {
  const state = {
    modalOpen,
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
        // Modal shows "Add a note", "Send without a note", or opens straight
        // into the note textarea with a Send button.
        return state.modalOpen && (state.addNoteClickable || state.directSendVisible || state.noteAreaVisible);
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

test('handleConnectionModal sends a note when the dialog opens straight into the textarea (no Add-a-note step)', async () => {
  const engine = bareBot();
  const page = noteModalPage({
    noteAreaVisible: true,
    addNoteClickable: false,
    directSendClickable: false,
    sendClickable: true,
  });
  const result = await engine.handleConnectionModal(
    page,
    'Ravi Kumar',
    '',
    'Software Engineer',
    '',
    { noteOverride: MODAL_NOTE, requireNote: true },
  );

  assert.equal(result.success, true);
  assert.equal(result.note, MODAL_NOTE);
  assert.equal(page.state.noteValue, MODAL_NOTE);
  assert.equal(page.state.sendClicks, 1);
  assert.equal(page.state.clicks.some(([x]) => x === 10), false, 'Add-a-note button is not needed/clicked');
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

test('handleConnectionModal records why the invite dialog did not open', async () => {
  const engine = bareBot();
  const page = noteModalPage({ modalOpen: false });
  const result = await engine.handleConnectionModal(
    page,
    'Ravi Kumar',
    '',
    'Software Engineer',
    '',
    { noteOverride: MODAL_NOTE, requireNote: true, modalWaitMs: 1000 },
  );

  assert.equal(result, false);
  assert.match(engine.lastInviteError, /invite dialog did not open/i);
  assert.equal(page.state.sendClicks, 0);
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
  assert.match(engine.lastInviteError, /note could not be verified/i);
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

test('fitConnectionNote keeps a long alumni note inside the 200-char free limit and preserves the college', () => {
  const engine = bareBot();
  const longNote =
    "Hi Sravan, I'm NELLURU JASWANTH (2027), also from N.B.K.R. Institute of Science and Technology. Applying for the Software Engineer role at Genpact - would appreciate your referral or advice as a fellow alumnus. Thank you very much!";
  const fitted = engine.fitConnectionNote(longNote, 200);
  assert.ok(fitted.length <= 200, `fitted length ${fitted.length}`);
  assert.match(fitted, /^Hi Sravan,/);
  assert.match(fitted, /also from N\.B\.K\.R\. Institute of Science and Technology/);
  assert.match(fitted, /[.!]$/);
  // Premium field limit is respected when LinkedIn advertises it.
  assert.equal(engine.fitConnectionNote(longNote, 300), longNote);
});

test('handleConnectionModal fits an over-limit note before typing and still verifies it', async () => {
  const engine = bareBot();
  const page = noteModalPage();
  const longNote =
    "Hi Ravi, I'm Asha Rao, also from Sri Venkateswara College of Engineering. Applying for the Software Engineer role at ABC Technologies - I would love to connect with a fellow alumnus and would appreciate your referral or advice. Thank you very much!";
  assert.ok(longNote.length > 200, 'test note must exceed the free limit');

  const result = await engine.handleConnectionModal(
    page,
    'Ravi Kumar',
    '',
    'Software Engineer',
    '',
    { noteOverride: longNote, requireNote: true },
  );

  assert.equal(result.success, true);
  assert.ok(result.note.length <= 200, `sent note length ${result.note.length}`);
  assert.match(result.note, /Sri Venkateswara College of Engineering/);
  assert.equal(page.state.noteValue, result.note, 'the typed note matches the fitted verified note');
  assert.equal(page.state.sendClicks, 1);
});

test('readConnectionNoteLimit reads the field maxlength and falls back to the free limit', async () => {
  const engine = bareBot();
  const premiumPage = {
    async evaluate() { return 300; },
  };
  assert.equal(await engine.readConnectionNoteLimit(premiumPage), 300);
  const freePage = {
    async evaluate() { return 0; },
  };
  assert.equal(await engine.readConnectionNoteLimit(freePage), 200);
  const brokenPage = {
    async evaluate() { throw new Error('no modal'); },
  };
  assert.equal(await engine.readConnectionNoteLimit(brokenPage), 200);
});

test('Stage 2 bot skip user records the skipped candidate and excludes it from retries', () => {
  const engine = bareBot();
  engine.stats = { skipped: 0 };
  engine.events = [];
  engine.emit = (name, payload) => engine.events.push({ name, payload });
  engine.updateProgress = (role, sent) => engine.events.push({ name: 'progress', role, sent });
  const failedProfiles = new Set();

  engine.skipCandidateByUser({
    name: 'Ravi Kumar',
    url: 'https://www.linkedin.com/in/ravi-kumar',
    headline: 'Engineer at ABC Technologies',
    roleKeyword: 'Software Engineer',
    failedProfiles,
    filterSentCount: 2,
  });

  assert.equal(engine.stats.skipped, 1);
  const skipped = engine.events.find((event) => event.name === 'skipped');
  assert.ok(skipped, 'a skipped event is emitted for the campaign mirror');
  assert.equal(skipped.payload.name, 'Ravi Kumar');
  assert.equal(skipped.payload.error, 'Skipped by user.');
  assert.equal(skipped.payload.role, 'Software Engineer');
  assert.equal(failedProfiles.has('Ravi Kumar'), true);
  assert.equal(failedProfiles.has('https://www.linkedin.com/in/ravi-kumar'), true);
  assert.ok(engine.events.some((event) => event.name === 'progress' && event.role === 'Software Engineer' && event.sent === 2));
  assert.ok(engine.logs.some((entry) => /Ravi Kumar skipped by user/.test(entry.message)));
});

test('Stage 2 bot waiting ends early when Skip User is requested', async () => {
  const engine = bareBot();
  let ticks = 0;
  engine.sleep = async () => {
    ticks += 1;
    if (ticks === 1) engine.skipUserRequested = true;
  };

  await engine.waitRandom(5000, 5000);

  assert.equal(ticks, 1, 'the delay stops as soon as Skip User is requested');
  assert.equal(engine.skipUserRequested, true, 'the flag stays set for the next candidate boundary');
});
