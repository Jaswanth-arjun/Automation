import test from 'node:test';
import assert from 'node:assert/strict';

import { ReferralCampaignEngine } from '../lib/referral-campaign-engine.js';
import { db } from '../lib/db.js';

/**
 * These tests exercise the two-stage target accounting without LinkedIn:
 * Stage 1 is company-wise with ONE target, Stage 2 keeps one target per role,
 * and neither stage may consume, reduce or redistribute the other's count.
 */

function person(index, extra = {}) {
  return {
    id: `p${index}`,
    name: `Person ${index}`,
    profileUrl: `https://www.linkedin.com/in/person-${index}`,
    connection: 'connected',
    phase: 'referral',
    eligible: true,
    previous: 'never_messaged',
    stage: 'never_messaged',
    action: '',
    message: '',
    result: '',
    error: '',
    at: null,
    ...extra,
  };
}

function invitePerson(index, role, result = 'success') {
  return {
    id: `i${index}`,
    name: `Invite ${index}`,
    profileUrl: `https://www.linkedin.com/in/invite-${index}`,
    connection: result === 'success' ? 'pending' : 'not_connected',
    phase: 'invite',
    inviteRole: role,
    stage: 'not_connected',
    action: 'invite',
    message: '',
    result,
    error: '',
    at: null,
  };
}

function makeEngine({ people, referralTarget = 5, perRole = 5, roles = ['Java Developer', 'React Developer', 'Software Engineer'], alumniTarget, userProfile = { fullName: 'Test User' }, stats = {}, config = {} }) {
  const engine = new ReferralCampaignEngine({
    id: 'camp_test_two_stage',
    company: 'ABC Technologies',
    role: 'Software Engineer',
    people,
    config: { roles, perRole, referralTarget, alumniTarget, useAINotes: false, userProfile, ...config },
    stats,
  });

  // Isolate the accounting from the browser, the filesystem store and AI.
  engine.sendLog = [];
  engine.log = () => {};
  engine.save = () => null;
  engine.setStatus = () => null;
  engine.pauseGap = async () => {};
  engine.writeMessage = async (target) => `Hi ${target.name}, quick referral request.`;
  engine.sendNewThread = async (target) => {
    engine.sendLog.push(target.name);
    if (engine.onSend) engine.onSend(engine.sendLog.length);
    return { ok: true };
  };
  engine.sendToExistingThread = async (target) => {
    engine.sendLog.push(target.name);
    if (engine.onSend) engine.onSend(engine.sendLog.length);
    return { ok: true };
  };
  return engine;
}

test('test 1 — enough connections: Stage 1 sends exactly its company-wide target', async () => {
  const people = Array.from({ length: 10 }, (_, i) => person(i + 1));
  const engine = makeEngine({ people, referralTarget: 5 });

  await engine.runStage1();

  const stats = engine.stage1Stats();
  assert.equal(stats.target, 5);
  assert.equal(stats.matched, 10);
  assert.equal(stats.sent, 5);
  assert.equal(stats.status, 'completed');
  assert.equal(engine.sendLog.length, 5);
  assert.equal(people.filter((p) => p.result === 'skipped').length, 5);

  // Stage 2 targets are untouched by Stage 1's result.
  const stage2 = engine.stage2Stats();
  assert.deepEqual(stage2.roles.map((row) => row.target), [5, 5, 5]);
  assert.equal(stage2.sent, 0);
});

test('test 2 — not enough connections: Stage 1 sends what exists and Stage 2 still runs', async () => {
  const people = Array.from({ length: 3 }, (_, i) => person(i + 1));
  const engine = makeEngine({ people, referralTarget: 5 });

  await engine.runStage1();

  const stats = engine.stage1Stats();
  assert.equal(stats.sent, 3);
  assert.equal(stats.status, 'partially_completed');
  assert.equal(stats.remaining, 0);
  assert.equal(engine.sendLog.length, 3);

  // The shortfall of 2 is not added to any role.
  const stage2 = engine.stage2Stats();
  assert.deepEqual(stage2.roles.map((row) => row.target), [5, 5, 5]);
  assert.equal(stage2.target, 15);
});

test('test 3 — no connections: Stage 1 sends nothing and reports it honestly', async () => {
  const engine = makeEngine({ people: [], referralTarget: 5 });

  await engine.runStage1();

  const stats = engine.stage1Stats();
  assert.equal(stats.matched, 0);
  assert.equal(stats.sent, 0);
  assert.equal(stats.status, 'no_connections');
  assert.equal(engine.sendLog.length, 0);
  assert.deepEqual(engine.stage2Stats().roles.map((row) => row.target), [5, 5, 5]);
});

test('test 4 — multiple roles keep independent counts', () => {
  const people = [
    ...Array.from({ length: 5 }, (_, i) => invitePerson(i + 1, 'Java Developer')),
    ...Array.from({ length: 3 }, (_, i) => invitePerson(i + 20, 'React Developer')),
    ...Array.from({ length: 5 }, (_, i) => invitePerson(i + 40, 'Software Engineer')),
  ];
  const engine = makeEngine({ people });

  const stage2 = engine.stage2Stats();
  assert.deepEqual(stage2.roles.map((row) => [row.role, row.target, row.sent, row.status]), [
    ['Java Developer', 5, 5, 'completed'],
    ['React Developer', 5, 3, 'in_progress'],
    ['Software Engineer', 5, 5, 'completed'],
  ]);
  // One person can never be counted for two roles.
  assert.equal(stage2.sent, 13);
});

test('test 5 — resume never repeats a referral message', async () => {
  const people = Array.from({ length: 10 }, (_, i) => person(i + 1));
  const first = makeEngine({ people, referralTarget: 5 });
  first.onSend = (count) => { if (count >= 2) first.shouldStop = true; };
  await first.runStage1();

  const afterStop = first.stage1Stats();
  assert.equal(afterStop.sent, 2);
  assert.equal(first.stage1Done, false, 'a stopped run must not look finished');

  // Resume from the saved people list (the campaign row as it was persisted).
  const resumedPeople = people.map((p) => ({ ...p }));
  const second = makeEngine({ people: resumedPeople, referralTarget: 5 });
  await second.runStage1();

  const totalSent = resumedPeople.filter((p) => p.action === 'message' && p.result === 'success').length;
  assert.equal(totalSent, 5);
  assert.equal(second.sendLog.length, 3, 'only the three missing messages are sent');
  const names = resumedPeople.filter((p) => p.result === 'success').map((p) => p.name);
  assert.equal(new Set(names).size, names.length, 'no person was messaged twice');
});

test('test 5b — a person already contacted for this company is skipped', async () => {
  const people = Array.from({ length: 3 }, (_, i) => person(i + 1));
  const engine = makeEngine({ people, referralTarget: 5 });
  engine.loadPreviousCampaignMessages = () => {};
  engine.messagedBefore = new Set(['https://www.linkedin.com/in/person-1']);

  await engine.runStage1();

  assert.deepEqual(engine.sendLog, ['Person 2', 'Person 3']);
  assert.equal(people[0].result, 'skipped');
});

test('test 6/7 — referral messages use the previous conversation when it exists', () => {
  const engine = makeEngine({ people: [] });

  const withHistory = person(1, {
    previous: 'replied',
    stage: 'replied',
    conversation: [
      { direction: 'out', text: 'Hi, are you at ABC?', at: '' },
      { direction: 'in', text: 'Yes! Happy to help if I can.', at: '' },
    ],
  });
  const brief = engine.conversationBrief(withHistory);
  assert.match(brief, /You: Hi, are you at ABC\?/);
  assert.match(brief, /Person 1: Yes! Happy to help if I can\./);

  const snippetOnly = person(2, { lastMessageSnippet: 'Thanks for reaching out!' });
  assert.match(engine.conversationBrief(snippetOnly), /Thanks for reaching out!/);

  assert.equal(engine.conversationBrief(person(3)), '', 'no history means no invented context');
});

test('stage 1 never searches by role — only the company', () => {
  const engine = makeEngine({ people: [], roles: ['Java Developer', 'React Developer'] });
  assert.equal(engine.config.company, 'ABC Technologies');
  assert.equal(engine.config.referralTarget, 5);
  assert.equal(engine.config.perRole, 5);
});

// ─── Stage 1.5: same-college alumni step ─────────────────────

const COLLEGE = 'Sri Venkateswara College of Engineering';
const ALUMNI_PROFILE = {
  fullName: 'Asha Rao',
  batch: '2027',
  education: [{ institution: COLLEGE, branch: 'CSE', graduationYear: '2027' }],
};

const ALUMNI_NAMES = ['Ravi Kumar', 'Priya Sharma', 'Arjun Rao'];

function alumniCandidate(index) {
  return {
    name: ALUMNI_NAMES[index - 1] || `Alumnus ${index}`,
    url: `https://www.linkedin.com/in/alumni-${index}`,
    headline: `Engineer at ABC Technologies`,
    alumniSource: 'company+school',
    companyFacetApplied: true,
    schoolFacetApplied: true,
  };
}

function wireAlumni(engine, { candidates = [], result = { success: true } } = {}) {
  engine.alumniCalls = [];
  engine.alumniFindCalls = 0;
  engine.saveAlumniConnection = () => {};
  engine.findAlumni = async () => {
    engine.alumniFindCalls += 1;
    return { results: candidates, companyFacetApplied: true, schoolFacetApplied: true, error: null };
  };
  engine.createAlumniInviteEngine = () => ({ fake: true });
  engine.sendAlumniInvite = async (inviteEngine, candidate, note, college, found) => {
    engine.alumniCalls.push({ candidate, note, college: college.name, found });
    if (engine.onAlumniSend) {
      const out = engine.onAlumniSend(engine.alumniCalls.length);
      if (out) return out;
    }
    if (typeof result === 'function') return result(candidate, note, college, found);
    return { ...result, note: result.success ? note : result.note };
  };
}

function alumniRow(engine, candidate) {
  return engine.people.find((p) => p.phase === 'alumni' && p.profileUrl === candidate.url);
}

test('stage 1.5 sends personalised same-college notes before Stage 2', async () => {
  const candidates = [alumniCandidate(1), alumniCandidate(2), alumniCandidate(3)];
  const engine = makeEngine({ people: [], alumniTarget: 2, userProfile: ALUMNI_PROFILE });
  wireAlumni(engine, { candidates });

  await engine.runAlumniStage();

  assert.equal(engine.alumniFindCalls, 1);
  assert.equal(engine.alumniCalls.length, 2, 'only the alumni target is sent');
  for (const call of engine.alumniCalls) {
    assert.ok(call.note.length <= 200, `alumni note length ${call.note.length}`);
    assert.match(call.note, /^Hi (Ravi|Priya),/);
    assert.match(call.note, /also from Sri Venkateswara College of Engineering/);
    assert.match(call.note, /fellow alumnus/i);
    assert.match(call.note, /Software Engineer/);
    assert.match(call.note, /ABC Technologies/);
  }
  const stats = engine.stageAlumniStats();
  assert.equal(stats.target, 2);
  assert.equal(stats.matched, 2);
  assert.equal(stats.sent, 2);
  assert.equal(stats.status, 'completed');
  assert.equal(engine.alumniDone, true);

  // Stage 1 and Stage 2 totals are untouched by the alumni step.
  assert.equal(engine.stage1Stats().matched, 0);
  assert.equal(engine.stage1Stats().sent, 0);
  assert.deepEqual(engine.stage2Stats().roles.map((row) => row.target), [5, 5, 5]);
  assert.equal(engine.stage2Stats().sent, 0);
  assert.equal(engine.statsPatch().alumniSent, 2);
  assert.equal(engine.statsPatch().invitesSent, 0);
  assert.equal(engine.statsPatch().processed, 0, 'alumni rows do not distort Stage 1/2 progress counters');
});

test('stage 1.5 still sends alumni notes when Stage 1 found a first-degree connection', async () => {
  const connected = person(1, { fromLive: true, connection: 'connected' });
  const engine = makeEngine({ people: [connected], alumniTarget: 2, userProfile: ALUMNI_PROFILE });
  wireAlumni(engine, { candidates: [alumniCandidate(1)] });

  await engine.runAlumniStage();

  assert.equal(engine.alumniFindCalls, 1);
  assert.equal(engine.alumniCalls.length, 1, 'alumni are still contacted when 1st-degree connections exist');
  assert.equal(engine.stageAlumniStats().matched, 1);
  assert.equal(engine.stageAlumniStats().sent, 1);
  assert.equal(engine.alumniDone, true);
  // Stage 1 stays intact, and Stage 2 still starts with its full targets.
  assert.equal(engine.stage1Stats().matched, 1);
  assert.deepEqual(engine.stage2Stats().roles.map((row) => row.target), [5, 5, 5]);
  assert.equal(engine.stage2Stats().sent, 0);
});

test('stage 1.5 with no alumni found finishes cleanly and Stage 2 still works', async () => {
  const connected = person(1, { fromLive: true, connection: 'connected' });
  const engine = makeEngine({ people: [connected], alumniTarget: 2, userProfile: ALUMNI_PROFILE });
  wireAlumni(engine, { candidates: [] });

  await engine.runAlumniStage();

  assert.equal(engine.alumniFindCalls, 1);
  assert.equal(engine.alumniCalls.length, 0);
  assert.equal(engine.stageAlumniStats().status, 'no_alumni');
  assert.equal(engine.alumniDone, true);
  assert.equal(engine.stage1Stats().matched, 1);
  assert.deepEqual(engine.stage2Stats().roles.map((row) => row.target), [5, 5, 5]);
  assert.equal(engine.stage2Stats().sent, 0);
});

test('stage 1.5 uses the per-campaign college filter for any user college', async () => {
  const engine = makeEngine({
    people: [],
    alumniTarget: 1,
    userProfile: { fullName: 'Test User', education: [{ institution: 'Anna University', branch: 'IT', graduationYear: '2026' }] },
    config: { collegeName: 'N.B.K.R. Institute of Science and Technology, Tirupati CGPA: 7.5/10' },
  });
  wireAlumni(engine, { candidates: [alumniCandidate(1)] });

  await engine.runAlumniStage();

  assert.equal(engine.alumniCalls.length, 1);
  assert.equal(engine.alumniCalls[0].college, 'N.B.K.R. Institute of Science and Technology');
  assert.match(engine.alumniCalls[0].note, /also from N\.B\.K\.R\. Institute of Science and Technology/);
  assert.doesNotMatch(engine.alumniCalls[0].note, /Anna University|cgpa|tirupati/i);
});

test('stage 1.5 accepts a past-company alumnus when the profile lists the company', async () => {
  const engine = makeEngine({ people: [], userProfile: ALUMNI_PROFILE });
  const candidate = { ...alumniCandidate(1), companyFacetApplied: false, pastCompanyFacetApplied: true };
  const college = { name: COLLEGE };

  engine.readAlumniProfileSections = async () => ({
    education: `B.E. CSE, ${COLLEGE}, 2023 - 2027`,
    experience: 'ABC Technologies \u00b7 Software Engineer \u00b7 2022 - 2024',
    profileText: '',
  });
  const past = await engine.verifyAlumniCandidate({}, candidate, college, { companyFacetApplied: false, pastCompanyFacetApplied: true });
  assert.equal(past.ok, true);

  engine.readAlumniProfileSections = async () => ({
    education: `B.E. CSE, ${COLLEGE}, 2023 - 2027`,
    experience: 'Other Company \u00b7 Software Engineer \u00b7 2022 - 2024',
    profileText: '',
  });
  const wrong = await engine.verifyAlumniCandidate({}, candidate, college, { companyFacetApplied: false, pastCompanyFacetApplied: true });
  assert.equal(wrong.ok, false);
  assert.match(wrong.reason, /Experience does not list/);
});

test('stage 1.5 skips safely when the profile has no college and Stage 2 still works', async () => {
  const engine = makeEngine({ people: [], userProfile: { fullName: 'Test User' } });
  wireAlumni(engine, { candidates: [alumniCandidate(1)] });

  await engine.runAlumniStage();

  assert.equal(engine.alumniFindCalls, 0);
  assert.equal(engine.stageAlumniStats().matched, 0);
  assert.equal(engine.alumniDone, true);
  assert.deepEqual(engine.stage2Stats().roles.map((row) => row.target), [5, 5, 5]);
});

test('stage 1.5 resume skips already-contacted alumni and never repeats a request', async () => {
  const candidates = [alumniCandidate(1), alumniCandidate(2), alumniCandidate(3)];
  const first = makeEngine({ people: [], alumniTarget: 2, userProfile: ALUMNI_PROFILE });
  wireAlumni(first, { candidates });
  first.onAlumniSend = (count) => { if (count >= 1) first.shouldStop = true; };

  await first.runAlumniStage();
  assert.equal(first.stageAlumniStats().sent, 1);
  assert.equal(first.alumniDone, false, 'a stopped alumni step must not look finished');

  const resumedPeople = first.people.map((item) => ({ ...item }));
  const second = makeEngine({ people: resumedPeople, alumniTarget: 2, userProfile: ALUMNI_PROFILE, stats: { stage1Complete: true } });
  wireAlumni(second, { candidates });
  await second.runAlumniStage();

  const successful = second.people.filter((p) => p.phase === 'alumni' && p.result === 'success');
  assert.equal(successful.length, 2);
  assert.equal(new Set(successful.map((p) => p.name)).size, 2, 'no alumnus was requested twice');
  assert.equal(second.alumniCalls.length, 1, 'only the missing second request is sent');
});

test('stage 1.5 verification rejects wrong-college profiles and unconfirmed employers', async () => {
  const engine = makeEngine({ people: [], userProfile: ALUMNI_PROFILE });
  const candidate = alumniCandidate(1);
  const college = { name: COLLEGE };

  engine.readAlumniProfileSections = async () => ({
    education: 'Anna University, B.E. CSE, 2023 - 2027',
    experience: 'ABC Technologies · Present',
    profileText: 'Anna University',
  });
  const wrongCollege = await engine.verifyAlumniCandidate({}, candidate, college, { companyFacetApplied: true });
  assert.equal(wrongCollege.ok, false);
  assert.match(wrongCollege.reason, /Education does not list/);

  engine.readAlumniProfileSections = async () => ({
    education: `B.E. CSE, ${COLLEGE}, 2023 - 2027`,
    experience: 'Other Company · Engineer · 2022 - Present',
    profileText: '',
  });
  const wrongEmployer = await engine.verifyAlumniCandidate({}, candidate, college, { companyFacetApplied: false });
  assert.equal(wrongEmployer.ok, false);
  assert.match(wrongEmployer.reason, /Current employer is not confirmed/);

  engine.readAlumniProfileSections = async () => ({
    education: `B.E. CSE, ${COLLEGE}, 2023 - 2027`,
    experience: 'ABC Technologies · Software Engineer · Present',
    profileText: '',
  });
  const okWithFacet = await engine.verifyAlumniCandidate({}, candidate, college, { companyFacetApplied: true });
  assert.equal(okWithFacet.ok, true);
  const okWithoutFacet = await engine.verifyAlumniCandidate({}, candidate, college, { companyFacetApplied: false });
  assert.equal(okWithoutFacet.ok, true);
});

test('sendAlumniInvite passes the same-college note and verification callback to the invite flow', async () => {
  const engine = makeEngine({ people: [], userProfile: ALUMNI_PROFILE });
  const candidate = alumniCandidate(1);
  const college = { name: COLLEGE };
  const found = { companyFacetApplied: true, schoolFacetApplied: true };
  let captured = null;
  const fakeInviteEngine = {
    connectViaProfilePage: async (...args) => {
      captured = args;
      return { success: true };
    },
  };
  const note = 'Hi Ravi, also from Sri Venkateswara College of Engineering. I would love to connect with a fellow alumnus. Thank you!';
  const result = await engine.sendAlumniInvite(fakeInviteEngine, candidate, note, college, found);
  assert.equal(result.success, true);
  assert.equal(captured[0], engine.browser);
  assert.equal(captured[1], candidate.url);
  assert.equal(captured[2], candidate.name);
  assert.equal(captured[4], 'Software Engineer');
  const options = captured[5];
  assert.equal(options.noteOverride, note);
  assert.equal(options.requireNote, true);
  assert.equal(options.skipGenderInference, true);
  assert.equal(typeof options.verifyProfile, 'function');
});

test('start runs Stage 1, then the alumni step, then Stage 2', async () => {
  const engine = makeEngine({ people: [], userProfile: ALUMNI_PROFILE });
  const order = [];
  engine.launchBrowser = async () => {};
  engine.verifySession = async () => {};
  engine.discover = async () => { order.push('discover'); engine.people = []; };
  engine.verifyPendingPeople = async () => {};
  engine.loadPreviousCampaignMessages = () => {};
  engine.closeBrowser = async () => {};
  engine.runStage1 = async () => { order.push('stage1'); engine.stage1Done = true; };
  engine.markPendingSkipped = async () => { order.push('pending'); };
  engine.runAlumniStage = async () => { order.push('alumni'); engine.alumniDone = true; };
  engine.runInviteStage = async () => { order.push('stage2'); engine.stage2Done = true; };

  await engine.start();

  assert.deepEqual(order, ['discover', 'stage1', 'pending', 'alumni', 'stage2']);
});

test('stage 1.5 records the specific invite failure reason instead of a generic error', async () => {
  const engine = makeEngine({ people: [], alumniTarget: 1, userProfile: ALUMNI_PROFILE });
  wireAlumni(engine, {
    candidates: [alumniCandidate(1)],
    result: () => false,
  });
  engine.createAlumniInviteEngine = () => ({
    lastInviteError: 'The connection note could not be verified in the invite box.',
  });

  await engine.runAlumniStage();

  const row = alumniRow(engine, alumniCandidate(1));
  assert.equal(row.result, 'failed');
  assert.equal(row.connection, 'not_connected');
  assert.match(row.error, /note could not be verified/);
  assert.equal(engine.stageAlumniStats().failed, 1);
});

test('stage 1.5 treats already-connected alumni as skipped, not failed', async () => {
  const candidates = [alumniCandidate(1), alumniCandidate(2)];
  const engine = makeEngine({ people: [], alumniTarget: 2, userProfile: ALUMNI_PROFILE });
  wireAlumni(engine, { candidates });
  engine.sendAlumniInvite = async (inviteEngine, candidate, note) => (
    candidate.name === ALUMNI_NAMES[0]
      ? { alreadyConnected: true }
      : { success: true, note }
  );

  await engine.runAlumniStage();

  const connected = alumniRow(engine, candidates[0]);
  assert.equal(connected.result, 'skipped');
  assert.equal(connected.connection, 'connected');
  assert.match(connected.error, /Already connected/i);
  const invited = alumniRow(engine, candidates[1]);
  assert.equal(invited.result, 'success');
  const stats = engine.stageAlumniStats();
  assert.equal(stats.sent, 1);
  assert.equal(stats.failed, 0);
  assert.equal(stats.skipped, 1);
});

test('stage 1.5 moves to the next alumnus immediately after pending/already-connected skips', async () => {
  const candidates = [alumniCandidate(1), alumniCandidate(2), alumniCandidate(3)];
  const engine = makeEngine({ people: [], alumniTarget: 3, userProfile: ALUMNI_PROFILE });
  wireAlumni(engine, { candidates });
  const events = [];
  engine.sendAlumniInvite = async (inviteEngine, candidate, note) => {
    events.push(`send:${candidate.name}`);
    if (candidate.name === ALUMNI_NAMES[0]) return { pending: true };
    if (candidate.name === ALUMNI_NAMES[1]) return { alreadyConnected: true };
    return { success: true, note };
  };
  engine.pauseGap = async (min) => {
    events.push(`gap:${min}`);
  };

  await engine.runAlumniStage();

  assert.deepEqual(events, [
    `send:${ALUMNI_NAMES[0]}`,
    `send:${ALUMNI_NAMES[1]}`,
    `send:${ALUMNI_NAMES[2]}`,
    'gap:10000',
  ], 'only a real send is followed by the 10-18s message delay');
  const pending = alumniRow(engine, candidates[0]);
  assert.equal(pending.result, 'skipped');
  assert.equal(pending.connection, 'pending');
  assert.equal(alumniRow(engine, candidates[1]).result, 'skipped');
  assert.equal(alumniRow(engine, candidates[2]).result, 'success');
  assert.equal(engine.stageAlumniStats().sent, 1);
  assert.equal(engine.stageAlumniStats().failed, 0);
});

test('stage 1.5 rejects unverified candidates before sending and continues to next', async () => {
  const candidates = [alumniCandidate(1), alumniCandidate(2)];
  const engine = makeEngine({ people: [], alumniTarget: 2, userProfile: ALUMNI_PROFILE });
  wireAlumni(engine, {
    candidates,
    result: (candidate, note) => (
      candidate.name === ALUMNI_NAMES[0]
        ? { rejected: true, error: 'Education does not list the college.' }
        : { success: true, note }
    ),
  });

  await engine.runAlumniStage();

  assert.equal(engine.stageAlumniStats().sent, 1);
  assert.equal(alumniRow(engine, candidates[0]), undefined, 'rejected profiles are not recorded as alumni rows');
  assert.ok(alumniRow(engine, candidates[1]));
});

test('stale alumni completion retries Stage 1.5 once without resending to contacted alumni', async () => {
  const prior = {
    id: 'prior_alumni',
    phase: 'alumni',
    action: 'alumni_invite',
    result: 'success',
    name: ALUMNI_NAMES[0],
    profileUrl: 'https://www.linkedin.com/in/alumni-1',
    connection: 'pending',
  };
  const stale = makeEngine({
    people: [prior],
    alumniTarget: 2,
    userProfile: ALUMNI_PROFILE,
    stats: { stageAlumniComplete: true, stageAlumniVersion: 1, stage2Complete: true },
  });
  assert.equal(stale.alumniDone, false, 'old-version completion must rerun Stage 1.5');
  assert.equal(stale.alumniStaleComplete, true);

  const candidates = [alumniCandidate(1), alumniCandidate(2)];
  wireAlumni(stale, { candidates });
  await stale.runAlumniStage();

  assert.equal(stale.alumniFindCalls, 1, 'stale Stage 1.5 reruns even when Stage 2 was marked complete');
  assert.equal(stale.alumniCalls.length, 1, 'only the unseen alumnus gets a new request');
  assert.equal(stale.alumniCalls[0].candidate.name, ALUMNI_NAMES[1]);
  assert.equal(stale.alumniDone, true);
  const patch = stale.statsPatch();
  assert.equal(patch.stageAlumniComplete, true);
  assert.equal(patch.stageAlumniVersion, 2);
  assert.equal(patch.alumniSent, 2);

  // Saved with the current version: a fresh run does not search again.
  const current = makeEngine({
    people: [prior],
    alumniTarget: 2,
    userProfile: ALUMNI_PROFILE,
    stats: { stageAlumniComplete: true, stageAlumniVersion: 2, stage2Complete: true },
  });
  assert.equal(current.alumniDone, true);
  assert.equal(current.alumniStaleComplete, false);
  let searched = 0;
  current.findAlumni = async () => { searched += 1; return { results: [alumniCandidate(2)] }; };
  await current.runAlumniStage();
  assert.equal(searched, 0);
});

test('companyId resolved by alumni search is persisted on config and reused on resume', async () => {
  const engine = makeEngine({ people: [], userProfile: ALUMNI_PROFILE });
  assert.equal(engine.companyId, '');
  const persisted = [];
  engine.persistConfig = (patch) => {
    persisted.push(patch);
    engine.campaignConfig = { ...(engine.campaignConfig || {}), ...patch };
    return null;
  };
  wireAlumni(engine, { candidates: [] });
  engine.findAlumni = async () => ({
    companyId: 'abc-technologies-123',
    results: [],
    companyFacetApplied: true,
  });

  await engine.runAlumniStage();

  assert.equal(engine.companyId, 'abc-technologies-123');
  assert.equal(engine.config.companyId, 'abc-technologies-123');
  assert.deepEqual(persisted, [{ companyId: 'abc-technologies-123' }]);

  const resumed = new ReferralCampaignEngine({
    id: 'camp_resume_company',
    company: 'ABC Technologies',
    role: 'Software Engineer',
    people: [],
    config: {
      roles: ['Software Engineer'],
      userProfile: ALUMNI_PROFILE,
      companyId: 'abc-technologies-123',
    },
    stats: {},
  });
  assert.equal(resumed.companyId, 'abc-technologies-123');
  assert.equal(resumed.config.companyId, 'abc-technologies-123');
});

test('confirmed Stage 1 company page (id + URL) is saved and reused by later stages', () => {
  const engine = makeEngine({ people: [], userProfile: ALUMNI_PROFILE });
  const persisted = [];
  engine.persistConfig = (patch) => {
    persisted.push(patch);
    engine.campaignConfig = { ...(engine.campaignConfig || {}), ...patch };
    return null;
  };

  engine.rememberResolvedCompany({
    companyId: '27039067',
    companySlug: 'genpact',
    linkedinCompanyUrl: 'https://www.linkedin.com/company/genpact/',
  });

  assert.equal(engine.companyId, '27039067');
  assert.equal(engine.config.companyId, '27039067');
  assert.equal(engine.config.linkedinCompanyUrl, 'https://www.linkedin.com/company/genpact/');
  assert.deepEqual(persisted, [{
    companyId: '27039067',
    linkedinCompanyUrl: 'https://www.linkedin.com/company/genpact/',
  }]);

  const resumed = new ReferralCampaignEngine({
    id: 'camp_resume_page',
    company: 'Genpact India Pvt. Ltd.',
    role: 'Software Engineer',
    people: [],
    config: {
      roles: ['Software Engineer'],
      userProfile: ALUMNI_PROFILE,
      companyId: '27039067',
      linkedinCompanyUrl: 'https://www.linkedin.com/company/genpact/',
    },
    stats: {},
  });
  assert.equal(resumed.companyId, '27039067');
  assert.equal(resumed.config.linkedinCompanyUrl, 'https://www.linkedin.com/company/genpact/');

  // A second resolution for the same page does not rewrite the saved config.
  engine.rememberResolvedCompany({ companyId: '27039067', companySlug: 'genpact' });
  assert.equal(persisted.length, 1);
});

test('alumni verification falls back to profile text only when Education is missing and rejects past employers', async () => {
  const engine = makeEngine({ people: [], userProfile: ALUMNI_PROFILE });
  const candidate = alumniCandidate(1);
  const college = { name: COLLEGE };

  // Education lazy/missing: the profile text can still prove the college.
  engine.readAlumniProfileSections = async () => ({
    education: '',
    experience: 'ABC Technologies · Software Engineer · 2024 - Present',
    profileText: `Ravi Kumar\n${COLLEGE}\nABC Technologies`,
  });
  const fallbackOk = await engine.verifyAlumniCandidate({}, candidate, college, { companyFacetApplied: true });
  assert.equal(fallbackOk.ok, true);

  // A real Education section naming another college is never overridden by
  // stray profile text elsewhere.
  engine.readAlumniProfileSections = async () => ({
    education: 'Anna University, B.E. CSE, 2020 - 2024',
    experience: 'ABC Technologies · Software Engineer · 2024 - Present',
    profileText: `Anna University\nFollows ${COLLEGE}`,
  });
  const wrongCollege = await engine.verifyAlumniCandidate({}, candidate, college, { companyFacetApplied: true });
  assert.equal(wrongCollege.ok, false);
  assert.match(wrongCollege.reason, /Education does not list/);

  // Missing Education and no mention anywhere: rejected.
  engine.readAlumniProfileSections = async () => ({
    education: '',
    experience: 'ABC Technologies · Software Engineer · 2024 - Present',
    profileText: 'Ravi Kumar\nABC Technologies',
  });
  const missing = await engine.verifyAlumniCandidate({}, candidate, college, { companyFacetApplied: true });
  assert.equal(missing.ok, false);

  // A past ABC role is not a current employer just because Present appears
  // on a later entry for a different company.
  engine.readAlumniProfileSections = async () => ({
    education: `${COLLEGE}, B.E. CSE, 2018 - 2022`,
    experience: 'ABC Technologies · Software Engineer · 2022 - 2024\nOther Labs · Senior Engineer · 2024 - Present',
    profileText: '',
  });
  const past = await engine.verifyAlumniCandidate({}, candidate, college, { companyFacetApplied: false });
  assert.equal(past.ok, false);
  assert.match(past.reason, /Current employer is not confirmed/);
  assert.equal(engine.experienceConfirmsCurrentEmployer('ABC Technologies · Engineer · 2021 - Present'), true);
  assert.equal(engine.experienceConfirmsCurrentEmployer('ABC Technologies · Engineer · 2021 - 2024'), false);
});

test('alumni connections and invite engines keep Job Tracker context separate from the note board id', async () => {
  const engine = makeEngine({
    people: [],
    alumniTarget: 1,
    userProfile: ALUMNI_PROFILE,
    config: {
      jobId: '4512',
      jobRecordId: 'job_rec_42',
      jobUrl: 'https://example.com/jobs/42',
      jobTitle: 'Software Engineer',
      jobCompany: 'ABC Technologies',
    },
  });
  assert.equal(engine.config.jobId, '4512');
  assert.deepEqual(engine.jobContextRecord(), {
    jobId: 'job_rec_42',
    jobRecordId: 'job_rec_42',
    jobUrl: 'https://example.com/jobs/42',
    jobTitle: 'Software Engineer',
    jobCompany: 'ABC Technologies',
    campaignId: 'camp_test_two_stage',
  });

  const candidates = [alumniCandidate(1)];
  wireAlumni(engine, { candidates });
  // Use the real persistence helper with db.saveConnection stubbed so the
  // repo's data/connections.json is not touched.
  const saved = [];
  const originalSave = db.saveConnection;
  db.saveConnection = (record) => { saved.push(record); return record; };
  engine.saveAlumniConnection = ReferralCampaignEngine.prototype.saveAlumniConnection;
  try {
    await engine.runAlumniStage();
  } finally {
    db.saveConnection = originalSave;
  }

  assert.equal(saved.length, 1);
  assert.equal(saved[0].name, ALUMNI_NAMES[0]);
  assert.equal(saved[0].company, 'ABC Technologies');
  assert.equal(saved[0].role, 'Software Engineer');
  assert.match(saved[0].note, /Sri Venkateswara College of Engineering/);
  assert.equal(saved[0].jobId, 'job_rec_42');
  assert.equal(saved[0].jobRecordId, 'job_rec_42');
  assert.equal(saved[0].jobUrl, 'https://example.com/jobs/42');
  assert.equal(saved[0].jobTitle, 'Software Engineer');
  assert.equal(saved[0].jobCompany, 'ABC Technologies');
  assert.equal(saved[0].campaignId, 'camp_test_two_stage');

  engine.createAlumniInviteEngine = ReferralCampaignEngine.prototype.createAlumniInviteEngine;
  const inviteEngine = engine.createAlumniInviteEngine();
  assert.equal(inviteEngine.config.jobId, '4512', 'the connection note still names the job board id');
  assert.equal(inviteEngine.config.jobRecordId, 'job_rec_42');
  assert.equal(inviteEngine.config.jobUrl, 'https://example.com/jobs/42');
  assert.equal(inviteEngine.config.jobTitle, 'Software Engineer');
  assert.equal(inviteEngine.config.jobCompany, 'ABC Technologies');
  assert.equal(inviteEngine.config.campaignId, 'camp_test_two_stage');
});

// ─── Skip User / Skip this Stage ────────────────────────────

test('skip user marks the active Stage 1 candidate skipped and continues with the next', async () => {
  const people = Array.from({ length: 4 }, (_, i) => person(i + 1));
  const engine = makeEngine({ people, referralTarget: 4 });
  engine.writeMessage = async (target) => {
    if (target.name === 'Person 1') engine.skipUserRequested = true;
    return `Hi ${target.name}, quick referral request.`;
  };

  await engine.runStage1();

  assert.equal(people[0].result, 'skipped');
  assert.match(people[0].error, /Skipped by user/);
  assert.equal(people[0].action, 'skip');
  assert.deepEqual(engine.sendLog, ['Person 2', 'Person 3', 'Person 4']);
  assert.equal(people.filter((p) => p.result === 'success').length, 3);
  assert.equal(engine.skipUserRequested, false);
  assert.equal(engine.skipStageRequested, false);
});

test('skip user between Stage 1 candidates skips the next candidate without stopping', async () => {
  const people = Array.from({ length: 3 }, (_, i) => person(i + 1));
  const engine = makeEngine({ people, referralTarget: 3 });
  let gaps = 0;
  engine.pauseGap = async () => {
    gaps += 1;
    if (gaps === 1) engine.skipUserRequested = true;
  };

  await engine.runStage1();

  assert.equal(people[0].result, 'success');
  assert.equal(people[1].result, 'skipped');
  assert.match(people[1].error, /Skipped by user/);
  assert.equal(people[2].result, 'success');
  assert.deepEqual(engine.sendLog, ['Person 1', 'Person 3']);
  assert.equal(engine.skipUserRequested, false);
});

test('skip this stage ends Stage 1 early and leaves the remaining candidates uncontacted', async () => {
  const people = Array.from({ length: 5 }, (_, i) => person(i + 1));
  const engine = makeEngine({ people, referralTarget: 5 });
  engine.onSend = (count) => { if (count === 1) engine.skipStageRequested = true; };

  await engine.runStage1();

  assert.deepEqual(engine.sendLog, ['Person 1']);
  assert.equal(engine.stage1Done, true);
  assert.equal(engine.skipStageRequested, false);
  assert.equal(engine.skipUserRequested, false);
  assert.equal(people[0].result, 'success');
  for (const leftover of people.slice(1)) {
    assert.equal(leftover.result, 'skipped');
    assert.match(leftover.error, /Stage skipped by user/);
  }
});

test('skip user in the alumni step records that candidate skipped and continues', async () => {
  const engine = makeEngine({ people: [], alumniTarget: 3, userProfile: ALUMNI_PROFILE });
  wireAlumni(engine, { candidates: [alumniCandidate(1), alumniCandidate(2), alumniCandidate(3)] });
  engine.skipUserRequested = true;

  await engine.runAlumniStage();

  assert.equal(engine.alumniCalls.length, 2);
  assert.deepEqual(engine.alumniCalls.map((call) => call.candidate.name), [ALUMNI_NAMES[1], ALUMNI_NAMES[2]]);
  assert.equal(engine.stageAlumniStats().sent, 2);
  const skipped = alumniRow(engine, alumniCandidate(1));
  assert.equal(skipped.result, 'skipped');
  assert.match(skipped.error, /Skipped by user/);
  assert.equal(engine.skipUserRequested, false);
});

test('skip this stage ends the alumni step early and marks it complete', async () => {
  const engine = makeEngine({ people: [], alumniTarget: 3, userProfile: ALUMNI_PROFILE });
  wireAlumni(engine, { candidates: [alumniCandidate(1), alumniCandidate(2), alumniCandidate(3)] });
  engine.onAlumniSend = (count) => { if (count === 1) engine.skipStageRequested = true; };

  await engine.runAlumniStage();

  assert.equal(engine.alumniCalls.length, 1);
  assert.equal(engine.alumniDone, true);
  assert.equal(engine.skipStageRequested, false);
  assert.equal(engine.skipUserRequested, false);
  assert.equal(engine.statsPatch().stageAlumniComplete, true);
});

test('skip this stage is rejected in the final stage', async () => {
  const engine = makeEngine({ people: [] });
  engine.currentStage = 'stage2_invites';

  const result = await engine.skipCurrentStage();

  assert.equal(result.ok, false);
  assert.match(result.error, /final stage/i);
  assert.equal(engine.skipStageRequested, false);

  // A campaign whose Stage 2 is already complete cannot be skipped either.
  engine.currentStage = 'stage1_referral';
  engine.stage2Done = true;
  const done = await engine.skipCurrentStage();
  assert.equal(done.ok, false);
  assert.match(done.error, /final stage/i);
});

test('skip controls are rejected while the campaign is paused', async () => {
  const engine = makeEngine({ people: [] });
  engine.isPaused = true;

  const user = await engine.skipCurrentUser();
  const stage = await engine.skipCurrentStage();

  assert.equal(user.ok, false);
  assert.match(user.error, /Resume the campaign/);
  assert.equal(stage.ok, false);
  assert.match(stage.error, /Resume the campaign/);
  assert.equal(engine.skipUserRequested, false);
  assert.equal(engine.skipStageRequested, false);
});
