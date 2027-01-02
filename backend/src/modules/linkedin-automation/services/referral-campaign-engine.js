/**
 * Two-stage LinkedIn campaign.
 *
 * STAGE 1 — company-wise network referral (runStage1):
 *   Search by Current company + 1st-degree connections ONLY. No job-title, job
 *   function, experience-level or role filter is ever applied, and there is ONE
 *   referral target for the whole company (config.referralTarget). Candidates
 *   are ordered by conversation history (replied → seen → unseen → never
 *   messaged) so an existing conversation is continued instead of restarted,
 *   but every candidate draws from the same company-wide count.
 *
 * STAGE 2 — role-wise connection requests (runInviteStage):
 *   The existing connection-request bot, run once per configured role, each
 *   with its own independent quota (config.perRole).
 *
 * The two stages never share, reduce, consume or redistribute each other's
 * targets: Stage 1 finishing with 0 eligible connections still continues to
 * Stage 2, and a Stage 1 shortfall is never added to a role.
 *
 * Everything is persisted in data/campaigns.json after every single action, so
 * the campaign survives page navigation, refreshes and server restarts.
 */

import { EventEmitter } from 'events';
import { existsSync } from 'fs';
import { join } from 'path';

// A campaign count may be 0: that turns the stage off instead of falling back
// to the default. Anything missing or not a number keeps the default.
function clampCampaignCount(value, fallback) {
  const parsed = parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(40, Math.max(0, parsed));
}

import { campaignStore, STAGE_ORDER, STAGE_LABELS } from './campaign-store.js';
import {
  setLiveSearchSessionDir,
  searchLiveConnections,
  searchLiveAlumni,
  getLiveMessageThreads,
  readLinkedInThread,
  sendLinkedInMessage,
} from './tracker-engine.js';
import {
  primaryCollege,
  cleanCollegeName,
  matchesCollege,
  matchesCompany,
  buildAlumniNote,
  MAX_LINKEDIN_NOTE_LENGTH,
} from '../../../shared/services/alumni.js';
import { launchProfileBrowser, safeGoto, isBrowserAlive } from '../../../shared/services/chrome-profile.js';
import { getSystemChromePath } from '../../../shared/services/chrome-path.js';
import { LINKEDIN_FEED_URL, inspectLinkedInPage } from './linkedin-session-guard.js';
import { LinkedInBotEngine } from './bot-engine.js';
import { db, extractCompanyName } from '../../../shared/services/db.js';
import { askFreeLLM, askNara, askRadox, hasFreeLLMAPI } from '../../ai/services/ai-provider.js';

// Puppeteer says this when LinkedIn re-rendered the page underneath a read.
// Nothing is lost, so the read is repeated instead of failing the campaign.
const TRANSIENT_READ_ERROR = /detached frame|detached from target|frame was detached|execution context was destroyed|cannot find context with specified id|target closed|page has been closed|connection closed|protocol error|session closed|navigation timeout|timeout of \d+ ?ms exceeded|timed out|took too long to load|navigation failed because browser|browser has disconnected|ERR_TIMED_OUT|ERR_CONNECTION_(?:RESET|ABORTED|CLOSED)|ERR_NETWORK_CHANGED|ERR_INTERNET_DISCONNECTED|ERR_EMPTY_RESPONSE|reused campaign browser failed|dedicated browser launch failed|ECONNREFUSED|ECONNRESET|socket hang up/i;

function isTransientReadError(message) {
  return TRANSIENT_READ_ERROR.test(String(message || ''));
}

const MESSAGE_DELAY = { min: 10000, max: 18000 };
const STAGE_DELAY = { min: 4000, max: 7000 };
const DEEP_READ_CAP = 15;
// Bump when alumni matching/verification changes so previously completed
// campaigns retry Stage 1.5 without re-requesting already contacted alumni.
export const STAGE_ALUMNI_VERSION = 2;

function norm(value) {
  return String(value || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function tokens(value) {
  return norm(value).split(' ').filter((word) => word.length > 1);
}

const COMPANY_ALIASES = {
  'google': ['google', 'alphabet', 'google llc', 'google india', 'google inc', 'google cloud', 'youtube'],
  'alphabet': ['google', 'alphabet', 'google llc', 'google india', 'google inc'],
  'meta': ['meta', 'facebook', 'instagram', 'whatsapp'],
  'facebook': ['meta', 'facebook', 'instagram', 'whatsapp'],
  'microsoft': ['microsoft', 'msft', 'microsoft corporation', 'microsoft india'],
  'msft': ['microsoft', 'msft', 'microsoft corporation', 'microsoft india'],
  'amazon': ['amazon', 'aws', 'amazon web services', 'amazon development center'],
  'aws': ['amazon', 'aws', 'amazon web services'],
  'apple': ['apple', 'apple inc'],
};

function normalizedCompany(value) {
  return norm(value).replace(/&/g, ' and ')
    .replace(/\b(incorporated|inc|corporation|corp|company|co|limited|ltd|llc|plc|pvt|private|technologies|technology|india|global|services|solutions)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function companyMatches(candidate, target) {
  const left = normalizedCompany(candidate);
  const right = normalizedCompany(target);
  if (!left || !right) return false;
  if (left === right) return true;
  if (COMPANY_ALIASES[right]?.some((a) => normalizedCompany(a) === left)) return true;
  if (COMPANY_ALIASES[left]?.some((a) => normalizedCompany(a) === right)) return true;
  return Boolean(left.length >= 4 && right.length >= 4 && (left.includes(right) || right.includes(left)));
}

/** Strict full-name match (same rule the tracker uses to avoid false positives). */
function sameName(a, b) {
  const na = norm(a);
  const nb = norm(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (na.includes(nb) || nb.includes(na)) return true;
  const ta = tokens(a);
  const tb = tokens(b);
  return ta.length >= 2 && tb.length >= 2 && ta[0] === tb[0] && ta[ta.length - 1] === tb[tb.length - 1];
}

function firstNameOf(name) {
  return String(name || '').replace(/[,(].*$/, '').trim().split(/\s+/)[0] || 'there';
}

function cleanMessage(raw, personName) {
  let text = String(raw || '').trim();
  if (!text) return '';
  text = text.replace(/^```[\s\S]*?```$/gm, '');
  text = text.replace(/^(subject|message)\s*:\s*/i, '');
  text = text.replace(/^["'`]+|["'`]+$/g, '').trim();
  text = text.replace(/\[\s*name\s*\]|\{\s*name\s*\}/gi, firstNameOf(personName));
  text = text.replace(/\n{3,}/g, '\n\n');
  if (text.length > 700) {
    const cut = text.slice(0, 700);
    const stop = Math.max(cut.lastIndexOf('.'), cut.lastIndexOf('!'), cut.lastIndexOf('?'));
    text = stop > 120 ? cut.slice(0, stop + 1) : cut;
  }
  return text.trim();
}

function fallbackMessage(stage, person, ctx) {
  const first = firstNameOf(person.name);
  const role = ctx.jobRole || 'this role';
  const company = ctx.company || 'your company';
  const sender = ctx.senderName && ctx.senderName !== 'Student' ? ctx.senderName : 'a student';
  const study = [ctx.senderYear, ctx.senderField].filter(Boolean).join(' ');
  const college = ctx.senderCollege && ctx.senderCollege !== 'college' ? ctx.senderCollege : '';

  if (stage === 'replied') {
    return `Hi ${first}, thanks for the earlier conversation! I noticed ${company} is hiring for a ${role} position and I'd really value your referral. ${ctx.senderField ? `My background in ${ctx.senderField} lines up with the role — ` : ''}happy to share my resume if it helps. Thank you!`;
  }
  if (stage === 'seen') {
    return `Hi ${first}, just a quick follow-up on my previous note. I'm very interested in the ${role} opening at ${company} and would be grateful for a referral if you're comfortable with it. No pressure at all — thank you for your time!`;
  }
  if (stage === 'unseen') {
    return `Hi ${first}, I'm ${sender} — I'm keen on the ${role} role at ${company} and would be grateful for a referral if you're open to it. Thanks so much!`;
  }
  const intro = study || college
    ? `I'm ${sender}, ${study ? `a ${study}` : 'a'}${college ? ` student at ${college}` : ' student'}.`
    : `I'm ${sender}.`;
  return `Hi ${first}, ${intro} I saw the ${role} opening at ${company} and would love a referral if you think my profile fits. Happy to send my resume — thank you!`;
}

export class ReferralCampaignEngine extends EventEmitter {
  constructor(campaign) {
    super();
    this.campaignId = campaign.id;
    this.campaignConfig = campaign.config || {};
    const statsVersion = Number(campaign.stats?.stageAlumniVersion || 0);
    const alumniMarkedComplete = campaign.stats?.stageAlumniComplete === true;
    this.config = {
      company: campaign.company || '',
      role: campaign.role || '',
      jobRole: campaign.role || '',
      // Job board id shown in the connection note, e.g. "Job ID: 4512".
      jobId: campaign.config?.jobId || '',
      // Saved job record + posting context so Job Tracker can attach sent
      // LinkedIn requests to the exact job application.
      jobRecordId: campaign.config?.jobRecordId || '',
      jobUrl: campaign.config?.jobUrl || '',
      jobTitle: campaign.config?.jobTitle || '',
      jobCompany: campaign.config?.jobCompany || '',
      companyId: campaign.config?.companyId || '',
      roles: Array.isArray(campaign.config?.roles) ? campaign.config.roles : [],
      // 0 is a valid target here: it disables that stage instead of falling
      // back to the default count.
      perRole: clampCampaignCount(campaign.config?.perRole, 10),
      // The employer's website from the job posting; the invite bot refuses a
      // same-named LinkedIn page that lists a different website.
      companyDomain: campaign.config?.companyDomain || '',
      linkedinCompanyUrl: campaign.config?.linkedinCompanyUrl || '',
      // Stage 1 target: ONE count for the entire company. It is never derived
      // from the role list and is never added to a role's Stage 2 quota.
      referralTarget: clampCampaignCount(campaign.config?.referralTarget, 5),
      // Stage 1.5 target: same-college alumni connection notes sent before
      // Stage 2. Separate from both stages.
      alumniTarget: clampCampaignCount(
        campaign.config?.alumniTarget,
        Math.max(1, clampCampaignCount(campaign.config?.referralTarget, 5)),
      ),
      // Optional per-campaign college filter from the user. Empty means use
      // the college saved in the user's own Profile education.
      collegeName: cleanCollegeName(campaign.config?.collegeName || ''),
      sendInvites: campaign.config?.sendInvites !== false,
      useAINotes: campaign.config?.useAINotes !== false,
      connectionNote: campaign.config?.connectionNote || '',
      userProfile: campaign.config?.userProfile || {},
      userId: campaign.userId || null,
      sessionDir: campaign.config?.sessionDir || '',
      headless: campaign.config?.headless !== false,
    };
    this.people = Array.isArray(campaign.people) ? [...campaign.people] : [];
    // A campaign started before its employer website was checked may hold people
    // found on a same-named company page. They are never messaged until the
    // company page is confirmed.
    if (campaign.config?.companyDomainWasUnconfirmed && this.config.companyDomain) {
      let held = 0;
      for (const person of this.people) {
        if (person.phase === 'invite' || person.result || person.action === 'message') continue;
        if (person.eligible === false) continue;
        person.eligible = false;
        person.error = `Not messaged: found before the LinkedIn company page was confirmed against ${this.config.companyDomain}.`;
        held += 1;
      }
      if (held) this.heldForCompanyCheck = held;
    }
    this.isRunning = false;
    this.isPaused = false;
    this.shouldStop = false;
    // Skip controls: Skip User skips the person being processed now (or the
    // next candidate when clicked between people); Skip this Stage finishes
    // the current stage early and lets the campaign continue to the next one.
    this.skipUserRequested = false;
    this.skipStageRequested = false;
    this.activePerson = null;
    this.browser = null;
    this.botEngine = null;
    this.deepReads = 0;
    this.messagedBefore = new Set();
    this.needsAttention = false;
    this.attentionReason = '';
    this.currentStage = '';
    this.inviteProgress = { totalTarget: 0, complete: false };
    // Persisted per-stage completion so a resumed campaign still reports the
    // real Stage 1 / Stage 2 state instead of looking untouched.
    this.stage1Done = campaign.stats?.stage1Complete === true;
    this.stage2Done = campaign.stats?.stage2Complete === true;
    // Older campaigns were marked complete before the institution-aware
    // matcher/profile verification existed. They must retry Stage 1.5 once,
    // and the already-recorded alumni rows keep it duplicate-free.
    this.alumniStaleComplete = alumniMarkedComplete && statsVersion < STAGE_ALUMNI_VERSION;
    this.alumniDone = alumniMarkedComplete && !this.alumniStaleComplete;
    this.alumniVersion = statsVersion;
    this.companyId = String(campaign.config?.companyId || '');
    this.exhaustedRoles = new Set(
      (campaign.stats?.stage2?.roles || [])
        .filter((r) => r.status === 'completed')
        .map((r) => r.role),
    );
    if (this.heldForCompanyCheck) {
      this.save();
      this.log(
        `🛡️ Held back ${this.heldForCompanyCheck} previously found ${this.heldForCompanyCheck === 1 ? 'person' : 'people'}: they were found before the company page was confirmed against ${this.config.companyDomain}. The confirmed page is searched again.`,
        'warning',
      );
    }
  }

  log(message, level = 'info') {
    const timestamp = new Date().toLocaleTimeString('en-IN', { hour12: true });
    this.emit('log', { timestamp, message, level });
    // Watch Automation prints this as a readable caption of the current step,
    // so the person watching knows what the agent is doing right now.
    this.currentStep = { message, level, timestamp, at: Date.now() };
    campaignStore.update(this.campaignId, { lastActivity: message });
  }

  sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  randomBetween(min, max) {
    return Math.floor(Math.random() * (max - min + 1)) + min;
  }

  async pauseGap(min, max) {
    const total = this.randomBetween(min, max);
    const until = Date.now() + total;
    while (Date.now() < until) {
      if (this.shouldStop || this.skipStageRequested || this.skipUserRequested) return;
      // Freeze the delay while paused instead of letting it tick away in the
      // background; the gap resumes once the user presses Resume.
      await this.waitIfPaused();
      if (this.shouldStop || this.skipStageRequested || this.skipUserRequested) return;
      await this.sleep(Math.min(1000, Math.max(0, until - Date.now())));
    }
  }

  async waitIfPaused() {
    if (!this.isPaused) return;
    while (this.isPaused && !this.shouldStop) {
      await this.sleep(1000);
    }
  }

  save(statsPatch = {}) {
    const stats = { ...this.statsPatch(), ...statsPatch };
    const campaign = campaignStore.savePeople(this.campaignId, this.people, stats);
    this.emit('update', campaign);
    return campaign;
  }

  /** Persist engine-discovered config (company facet id) on the campaign. */
  persistConfig(patch = {}) {
    const current = campaignStore.get(this.campaignId);
    const currentConfig = current?.config || this.campaignConfig || {};
    const config = { ...currentConfig, ...patch };
    this.campaignConfig = config;
    return campaignStore.update(this.campaignId, { config });
  }

  /**
   * Save the LinkedIn company page once it has been confirmed so every later
   * stage (alumni step, Stage 2 invite bot, resume) navigates straight to it
   * instead of searching for / probing the same company again.
   */
  rememberResolvedCompany(found) {
    if (!found) return {};
    const resolvedId = String(found.companyId || '').trim();
    const resolvedSlug = String(found.companySlug || '').trim().toLowerCase();
    const resolvedUrl = String(
      found.linkedinCompanyUrl
      || (resolvedSlug ? `https://www.linkedin.com/company/${resolvedSlug}/` : ''),
    ).trim();
    const patch = {};
    if (resolvedId && resolvedId !== this.companyId) {
      this.companyId = resolvedId;
      this.config.companyId = resolvedId;
      patch.companyId = resolvedId;
    }
    if (resolvedUrl && resolvedUrl !== this.config.linkedinCompanyUrl) {
      this.config.linkedinCompanyUrl = resolvedUrl;
      patch.linkedinCompanyUrl = resolvedUrl;
    }
    if (Object.keys(patch).length) this.persistConfig(patch);
    return patch;
  }

  /** Roles Stage 2 must cover — each one keeps its own quota. */
  inviteRoles() {
    const configured = Array.isArray(this.campaignConfig?.roles) ? this.campaignConfig.roles.filter(Boolean) : [];
    const fallback = this.config.roles.filter(Boolean);
    const roles = configured.length ? configured : (fallback.length ? fallback : [this.config.jobRole || 'Recruiter']);
    return [...new Set(roles)];
  }

  /**
   * People Stage 1 may contact: confirmed 1st-degree connections at the target
   * company. Designation never matters here — a recruiter or an HR manager is
   * as eligible as an engineer.
   */
  stage1Candidates() {
    return this.people.filter((person) => (
      person.phase !== 'invite'
      && person.phase !== 'alumni'
      && person.connection === 'connected'
      && person.eligible !== false
      && person.stage !== 'pending_invite'
    ));
  }

  stage1Stats() {
    const target = this.config.referralTarget;
    // Pending invitations, declined requests and alumni rows are not Stage 1
    // candidates, so they never inflate the company-wide referral counters.
    const rows = this.people.filter((person) => person.phase !== 'invite' && person.phase !== 'alumni' && person.connection === 'connected');
    const candidates = this.stage1Candidates();
    const sent = rows.filter((person) => person.action === 'message' && person.result === 'success').length;
    const failed = rows.filter((person) => person.action === 'message' && person.result === 'failed').length;
    const skipped = rows.filter((person) => person.result === 'skipped').length;
    const attempted = rows.filter((person) => person.action === 'message').length;
    const remaining = candidates.filter((person) => !person.result).length;
    let status = 'pending';
    if (this.stage1Done) {
      status = rows.length === 0 ? 'no_connections' : (sent >= target ? 'completed' : 'partially_completed');
    } else if (attempted > 0) {
      status = 'in_progress';
    }
    return {
      target,
      matched: rows.length,
      eligible: candidates.length,
      sent,
      failed,
      skipped,
      remaining,
      status,
    };
  }

  stageAlumniStats() {
    const target = this.config.alumniTarget;
    const rows = this.people.filter((person) => person.phase === 'alumni');
    const sent = rows.filter((person) => person.action === 'alumni_invite' && person.result === 'success').length;
    const failed = rows.filter((person) => person.action === 'alumni_invite' && person.result === 'failed').length;
    const skipped = rows.filter((person) => person.result === 'skipped').length;
    let status = 'pending';
    if (this.alumniDone) {
      status = rows.length === 0
        ? 'no_alumni'
        : (sent >= target ? 'completed' : 'partially_completed');
    } else if (rows.length) {
      status = 'in_progress';
    }
    return { target, matched: rows.length, sent, failed, skipped, status, complete: this.alumniDone === true };
  }

  stage2Stats() {
    const target = this.config.perRole;
    const roles = this.inviteRoles().map((role) => {
      const rows = this.people.filter((person) => person.phase === 'invite' && person.inviteRole === role);
      const sent = rows.filter((person) => person.action === 'invite' && person.result === 'success').length;
      const failed = rows.filter((person) => person.action === 'invite' && person.result === 'failed').length;
      const skipped = rows.filter((person) => person.action === 'invite' && person.result === 'skipped').length;
      let status = 'pending';
      if (sent >= target || this.stage2Done || this.exhaustedRoles.has(role)) status = 'completed';
      else if (rows.length) status = 'in_progress';
      return { role, target, sent, failed, skipped, status };
    });
    return {
      roles,
      target: roles.reduce((sum, row) => sum + row.target, 0),
      sent: roles.reduce((sum, row) => sum + row.sent, 0),
      failed: roles.reduce((sum, row) => sum + row.failed, 0),
      skipped: roles.reduce((sum, row) => sum + row.skipped, 0),
      status: this.stage2Done
        ? 'completed'
        : (roles.some((row) => row.status !== 'pending') ? 'in_progress' : 'pending'),
    };
  }

  statsPatch() {
    const stage1 = this.stage1Stats();
    const stageAlumni = this.stageAlumniStats();
    const stage2 = this.stage2Stats();
    // Stage 1/2 progress counters stay unchanged: alumni rows are reported in
    // their own stage block and never consume Stage 1 or Stage 2 quotas.
    const connectionRows = this.people.filter((person) => person.phase !== 'invite' && person.phase !== 'alumni');
    const inviteRows = this.people.filter((person) => person.phase === 'invite');
    const knownConnections = connectionRows.length;
    const inviteTarget = this.inviteProgress.complete
      ? inviteRows.length
      : Math.max(inviteRows.length, this.inviteProgress.totalTarget || 0);
    const totalEligible = knownConnections + inviteTarget;
    const processed = this.people.filter((p) => p.phase !== 'alumni' && Boolean(p.result)).length;
    return {
      totalEligible,
      processed,
      messagesSent: stage1.sent,
      invitesSent: stage2.sent,
      alumniSent: stageAlumni.sent,
      skipped: this.people.filter((p) => p.result === 'skipped').length,
      failed: this.people.filter((p) => p.result === 'failed').length,
      remaining: Math.max(0, totalEligible - processed),
      stage1,
      stageAlumni,
      stage2,
      stage1Complete: this.stage1Done === true,
      stageAlumniComplete: this.alumniDone === true,
      stageAlumniVersion: this.alumniDone === true ? STAGE_ALUMNI_VERSION : this.alumniVersion,
      stage2Complete: this.stage2Done === true,
    };
  }

  setStatus(status, extra = {}) {
    if (extra.stage) this.currentStage = extra.stage;
    const campaign = campaignStore.update(this.campaignId, { status, ...extra });
    this.emit('update', campaign);
    return campaign;
  }

  setPerson(person, patch) {
    Object.assign(person, patch, { updatedAt: new Date().toISOString() });
    this.save();
  }

  /**
   * Skip the current person (or the next candidate when clicked between
   * people). The running stage loop records them as skipped and moves on.
   */
  async skipCurrentUser() {
    if (this.isPaused) {
      return { ok: false, error: 'Resume the campaign before skipping the current user.' };
    }
    this.skipUserRequested = true;
    const activeName = this.activePerson?.name || this.botEngine?.activePerson?.name || '';
    this.log(
      activeName
        ? `⏭️ Skip user requested — skipping ${activeName}.`
        : '⏭️ Skip user requested — skipping the current person.',
      'warning',
    );
    return { ok: true, campaign: campaignStore.get(this.campaignId) };
  }

  /** Skip the current stage and continue with the next one. */
  async skipCurrentStage() {
    if (this.isPaused) {
      return { ok: false, error: 'Resume the campaign before skipping this stage.' };
    }
    const stored = campaignStore.get(this.campaignId);
    const stage = this.currentStage || stored?.stage || '';
    if (
      this.currentStage === 'stage2_invites'
      || stored?.stage === 'stage2_invites'
      || stored?.stage === 'done'
      || this.stage2Done
    ) {
      return { ok: false, error: 'The final stage cannot be skipped.' };
    }
    this.skipStageRequested = true;
    this.skipUserRequested = false;
    const label = stage === 'stage_alumni'
      ? 'the alumni step'
      : (stage === 'stage1_referral' || stage === 'discovery' ? 'Stage 1' : 'the current stage');
    this.log(`⏭️ Skip stage requested — skipping ${label} and moving to the next stage.`, 'warning');
    return { ok: true, campaign: stored };
  }

  /** Mark Stage 1 finished early and leave its remaining people uncontacted. */
  finishSkippedStage1() {
    let left = 0;
    for (const person of this.stage1Candidates()) {
      if (person.result) continue;
      Object.assign(person, {
        action: 'skip',
        result: 'skipped',
        error: 'Stage skipped by user.',
        updatedAt: new Date().toISOString(),
      });
      left += 1;
    }
    this.stage1Done = true;
    this.skipStageRequested = false;
    this.skipUserRequested = false;
    this.save();
    this.log(
      `⏭️ Stage 1 skipped by user — moving on to the next stage${left ? ` (${left} ${left === 1 ? 'person' : 'people'} left uncontacted)` : ''}.`,
      'warning',
    );
  }

  /** Mark the alumni step finished early and continue to Stage 2. */
  finishSkippedAlumniStage() {
    this.alumniDone = true;
    this.alumniVersion = STAGE_ALUMNI_VERSION;
    this.skipStageRequested = false;
    this.skipUserRequested = false;
    this.save();
    this.log('⏭️ Alumni step skipped by user — moving on to Stage 2.', 'warning');
  }

  async pause() {
    if (!this.isRunning) return this.setStatus('paused');
    this.isPaused = true;
    return this.setStatus('paused', { lastActivity: 'Paused by user.' });
  }

  async resume() {
    if (this.isPaused) {
      this.isPaused = false;
      this.setStatus('running', { error: '', errorStage: '' });
      this.log('▶️ Campaign resumed.', 'info');
      return this.setStatus('running');
    }
    return this.setStatus('running');
  }

  /** A stopped campaign keeps its saved people/progress but is no longer shown
   *  as an active campaign. Starting the same job again resumes from here. */
  markStopped({ force = false } = {}) {
    this.isPaused = false;
    const current = campaignStore.get(this.campaignId);
    // If the user already restarted this campaign, a finishing old run must not
    // flip the fresh run back to "stopped".
    if (!force && current && ['queued', 'running'].includes(current.status)) {
      return current;
    }
    return this.setStatus('stopped', {
      lastActivity: 'Stopped by user. Start this campaign again to continue from where it stopped.',
      finishedAt: null,
    });
  }

  async stop() {
    this.shouldStop = true;
    this.isPaused = false;
    if (this.botEngine) {
      try { await this.botEngine.stop(); } catch { }
      this.botEngine = null;
    }
    await this.closeBrowser();
    const campaign = this.markStopped({ force: true });
    return campaign;
  }

  async closeBrowser() {
    if (!this.browser) return;
    try { await this.browser.close(); } catch { }
    this.browser = null;
  }

  // ─── browser ────────────────────────────────────────────────

  /**
   * The page the automation is working in right now — what "Watch Automation"
   * mirrors into the dashboard. Stage 2 runs on the connection-request engine's
   * own browser, and single-profile tabs (a new connection request) are the most
   * recently opened tab, so the last usable page is the one receiving clicks.
   */
  async livePage() {
    const usable = (page) => {
      if (!page || typeof page.url !== 'function') return null;
      try {
        if (typeof page.isClosed === 'function' && page.isClosed()) return null;
        const url = String(page.url() || '');
        if (!url || url === 'about:blank' || url.startsWith('devtools://')) return null;
      } catch {
        return null;
      }
      return page;
    };

    const browsers = [this.botEngine && this.botEngine.browser, this.browser].filter(Boolean);
    for (const browser of browsers) {
      let pages = [];
      try { pages = await browser.pages(); } catch { pages = []; }
      for (let index = pages.length - 1; index >= 0; index -= 1) {
        const page = usable(pages[index]);
        if (page) return page;
      }
    }

    return usable(this.botEngine && this.botEngine.page) || usable(this.startPage) || null;
  }

  async launchBrowser() {
    const chromePath = getSystemChromePath();
    if (!chromePath) throw new Error('Chrome browser not found on this machine.');
    const userDataDir = this.config.sessionDir || join(process.cwd(), '.chrome-data');

    // A Chrome left behind by an earlier run keeps this profile open, so Chrome
    // refuses to start again with it ("Failed to launch the browser process").
    // The helper closes that abandoned browser and clears stale lock files.
    this.browser = await launchProfileBrowser({
      chromePath,
      userDataDir,
      headless: this.config.headless !== false,
      defaultViewport: { width: 1365, height: 900 },
    });

    const pages = await this.browser.pages();
    this.startPage = pages[0] || (await this.browser.newPage());
  }

  /** Reopen the campaign browser after it crashed or was closed externally. */
  async ensureBrowserForRetry() {
    if (isBrowserAlive(this.browser)) return;
    await this.closeBrowser();
    await this.launchBrowser();
    await this.verifySession();
  }

  hasAnyProgress() {
    if (this.people.length > 0) return true;
    const stats = campaignStore.get(this.campaignId)?.stats || {};
    return Number(stats.totalEligible || 0) > 0
      || Number(stats.processed || 0) > 0
      || Number(stats.messagesSent || 0) > 0
      || Number(stats.invitesSent || 0) > 0;
  }

  async verifySession() {
    let lastState = 'unknown';
    let lastError = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        await safeGoto(this.startPage, LINKEDIN_FEED_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
      } catch (err) {
        lastError = err;
        await this.sleep(1500 * attempt);
        continue;
      }
      // The feed is a single-page app: wait for the signed-in navigation bar
      // instead of failing on the first paint.
      for (let wait = 0; wait < 4; wait += 1) {
        const check = await inspectLinkedInPage(this.startPage);
        lastState = check.state;
        if (lastState === 'ok') break;
        if (lastState === 'logged_out' || lastState === 'challenge') {
          // One more look after a short wait: a redirect can settle on its own.
          if (wait < 2) await this.sleep(1500);
          continue;
        }
        await this.sleep(1200);
      }
      if (lastState === 'ok') {
        this.emit('session_ok', { at: new Date().toISOString() });
        return;
      }
      if (attempt < 3) await this.sleep(1500 * attempt);
    }

    if (lastState === 'logged_out') {
      this.emit('session_expired', { reason: 'logged_out' });
      throw Object.assign(
        new Error('Your LinkedIn session has expired. Reconnect LinkedIn on the LinkedIn page, then resume the campaign.'),
        { needsAttention: true },
      );
    }
    if (lastState === 'challenge') {
      this.emit('session_expired', { reason: 'challenge' });
      throw Object.assign(
        new Error('LinkedIn asked for a verification check. Reconnect LinkedIn from the LinkedIn page, then resume the campaign.'),
        { needsAttention: true },
      );
    }
    if (lastError) {
      throw new Error(`Could not open LinkedIn to check your session: ${lastError.message}`);
    }
    // Page loaded without a clear logout or challenge marker. Let discovery run:
    // it reports the same condition with the exact search context if it is real.
    this.log('⚠️ LinkedIn feed did not show the signed-in navigation bar yet — continuing and checking again on the search page.', 'warning');
  }

  // ─── AI message writing ────────────────────────────────────

  candidateBrief() {
    const profile = this.config.userProfile || {};
    const resume = profile.resume && profile.resume.text ? String(profile.resume.text) : '';
    const skills = Array.isArray(profile.skills) ? profile.skills.join(', ') : (profile.skills || '');
    const experience = Array.isArray(profile.experience)
      ? profile.experience.map((item) => `${item.role || item.title || ''} at ${item.company || ''} (${item.duration || ''})`).join('; ')
      : (profile.experience || '');
    const college = primaryCollege(profile);
    return [
      `Candidate name: ${profile.fullName || 'the sender'}`,
      `College: ${college.name || ''}`,
      `Graduation year: ${college.year || ''}`,
      `Field: ${college.branch || ''}`,
      `Skills: ${skills}`,
      `Experience: ${experience}`,
      resume ? `Resume excerpt: ${resume.slice(0, 1200)}` : '',
    ].filter(Boolean).join('\n');
  }

  stageInstruction(stage, person) {
    const role = this.config.jobRole || 'the open role';
    const company = this.config.company || 'their company';
    const first = firstNameOf(person.name);
    const preset = person.previous || stage;
    if (preset === 'replied') {
      return `You have already exchanged messages with ${first} before, and they replied. Write a personalised referral request: mention the ${role} opportunity at ${company}, explain briefly why your background fits it, and ask if they would refer you. Reference the earlier conversation naturally. 2-3 short sentences.`;
    }
    if (preset === 'seen') {
      return `You messaged ${first} before and they read it but did not reply. Write a short, polite follow-up asking for a referral for the ${role} role at ${company}. Do not repeat the earlier message, do not sound demanding or repetitive. 2 sentences.`;
    }
    if (preset === 'unseen') {
      return `You messaged ${first} before but they have not opened it. Write a very short polite note (1-2 sentences) that restates your interest in the ${role} role at ${company} and asks for a referral.`;
    }
    return `This is your first message to ${first}, an existing LinkedIn connection. Introduce yourself briefly using your real background and ask if they would be open to referring you for the ${role} role at ${company}. 2-3 short sentences.`;
  }

  async askAI(prompt) {
    const messages = [{ role: 'user', content: prompt }];
    const withTimeout = (promise) => Promise.race([
      promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 25000)),
    ]);
    try {
      const out = await withTimeout(askRadox(messages, { maxTokens: 600, temperature: 0.6 }));
      if (out && out.trim()) return out;
    } catch { }
    try {
      const out = await withTimeout(askNara(messages, { maxTokens: 600, temperature: 0.6 }));
      if (out && out.trim()) return out;
    } catch { }
    try {
      if (hasFreeLLMAPI()) {
        const out = await withTimeout(askFreeLLM(messages, { maxTokens: 600, temperature: 0.6 }));
        if (out && out.trim()) return out;
      }
    } catch { }
    return '';
  }

  /** Accessible tail of the existing conversation, oldest → newest. */
  conversationBrief(person) {
    const history = Array.isArray(person.conversation) ? person.conversation : [];
    if (history.length) {
      return history
        .map((message) => `${message.direction === 'in' ? (person.name || 'Them') : 'You'}: ${message.text}`)
        .join('\n');
    }
    const snippet = String(person.lastMessageSnippet || '').replace(/\s+/g, ' ').trim();
    if (snippet) return `Most recent message in the existing thread: ${snippet}`;
    return '';
  }

  async writeMessage(person) {
    const conversation = this.conversationBrief(person);
    const prompt = [
      'You write short LinkedIn messages from a job seeker to a professional contact.',
      'Rules: no placeholders in brackets, no emojis, no links, no markdown, no subject line.',
      'Never invent employers, experience or promises that are not in the candidate details.',
      'Write only the message body, plain text, maximum 80 words.',
      '',
      this.candidateBrief(),
      '',
      `Recipient: ${person.name}${person.headline ? ` — ${person.headline}` : ''}${person.company ? ` at ${person.company}` : ''}`,
      conversation ? `\nExisting conversation (oldest to newest):\n${conversation}\n` : '',
      conversation === '' ? '' : 'Continue this conversation naturally: do not repeat the introduction, and do not claim they promised anything.',
      '',
      this.stageInstruction(person.stage, person),
      '',
      'Message:',
    ].join('\n');

    const ai = await this.askAI(prompt);
    const cleaned = cleanMessage(ai, person.name);
    if (cleaned.length >= 40) return cleaned;
    const college = primaryCollege(this.config.userProfile || {});
    return cleanMessage(fallbackMessage(person.stage, person, {
      jobRole: this.config.jobRole,
      company: this.config.company,
      senderName: this.config.userProfile?.fullName,
      senderCollege: college.name,
      senderYear: college.year,
      senderField: college.branch,
    }), person.name);
  }

  // ─── discovery & classification ────────────────────────────

  /**
   * Stage 1 is company-wide, so its duplicate guard is company-wide too: anyone
   * who already received a referral message or a connection request for this
   * company (in any role, any campaign) is never contacted again.
   */
  loadPreviousCampaignMessages() {
    this.messagedBefore = new Set();
    const companyKey = norm(extractCompanyName(this.config.company));
    for (const other of campaignStore.list(this.config.userId || undefined)) {
      if (other.id === this.campaignId) continue;
      if (norm(extractCompanyName(other.company)) !== companyKey) continue;
      for (const item of other.people || []) {
        const reached = (item.action === 'message' && item.result === 'success')
          || (item.action === 'invite' && item.result === 'success')
          || (item.action === 'alumni_invite' && item.result === 'success');
        if (reached) this.messagedBefore.add(norm(item.profileUrl || item.name));
      }
    }
    if (this.messagedBefore.size) {
      this.log(`🛡️ ${this.messagedBefore.size} people were already contacted for ${this.config.company} — they will be skipped.`, 'info');
    }
  }

  async discover() {
    await this.waitIfPaused();
    if (this.shouldStop || this.skipStageRequested) return [];
    this.setStatus('running', { stage: 'discovery' });
    this.log(`🔎 Stage 1 — searching your network for people who currently work at ${this.config.company} (Current company + 1st-degree connections only; no role filters)…`, 'info');

    let found;
    const companyName = extractCompanyName(this.config.company);
    if (!companyName) {
      throw Object.assign(new Error('The campaign has no company name to search for.'), { needsAttention: true });
    }
    try {
      this.log(`🔍 Searching LinkedIn connections for company: "${companyName}"`, 'debug');
      // The website domain keeps the company filter on the right "EDMO"-style
      // page when several companies share one name.
      // LinkedIn swaps the page frame while its results load. That read failure
      // is transient, so the same search runs again instead of parking the whole
      // campaign on "Needs attention".
      for (let attempt = 1; ; attempt += 1) {
        if (this.shouldStop || this.skipStageRequested) return [];
        if (attempt > 1) {
          this.log('↻ Retrying the LinkedIn search…', 'warning');
          await this.ensureBrowserForRetry();
          if (this.shouldStop || this.skipStageRequested) return [];
        }
        found = await searchLiveConnections(
          companyName,
          isBrowserAlive(this.browser) ? this.browser : null,
          {
            companyDomain: this.config.companyDomain,
            // A confirmed company id is reused so a resumed campaign does not
            // repeat the company-page check (or its failure).
            companyId: this.config.companyId || '',
            // Company-page checks can take a few seconds. Reporting each step
            // keeps the dashboard mirror and activity line moving instead of
            // leaving "Searching LinkedIn connections" frozen on screen.
            onProgress: (message) => {
              if (!this.shouldStop && !this.skipStageRequested) this.log(message, 'debug');
            },
            shouldStop: () => this.shouldStop || this.skipStageRequested,
          },
        );
        if (this.shouldStop || this.skipStageRequested || found?.stopped) return [];
        const readError = String(found?.error || '');
        if ((!found?.transient && !isTransientReadError(readError)) || attempt >= 3) break;
        const slowPage = /took too long to load|navigation timeout|timed out|timeout/i.test(readError);
        this.log(
          slowPage
            ? '↻ LinkedIn was slow to load the search page — trying again…'
            : '↻ LinkedIn reloaded the page while the results were read — reading them again…',
          'warning',
        );
        await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
      }
    } catch (searchError) {
      this.log(`❌ LinkedIn search failed: ${searchError.message}`, 'error');
      throw Object.assign(new Error(`LinkedIn connection search failed: ${searchError.message}. Try closing other Chrome windows and resume the campaign.`), { needsAttention: true });
    }

    // Keep the confirmed company page for the alumni step (Stage 1.5), the
    // Stage 2 invite bot and any resume — the same company must not be searched
    // again after Stage 1 already confirmed it.
    this.rememberResolvedCompany(found);

    // When LinkedIn resolved the company facet, the "Current company" filter
    // really was applied to the result set — every card is a current employee.
    const facetApplied = found.companyFacetApplied === true;
    if (found.error) {
      if (/session not active|authwall|\/login|log in|sign in/i.test(found.error)) {
        this.emit('session_expired', { reason: 'logged_out' });
        throw Object.assign(
          new Error('Your LinkedIn session has expired. Reconnect LinkedIn on the LinkedIn page, then resume the campaign.'),
          { needsAttention: true },
        );
      }
      if (/search page loaded but no readable result cards found/i.test(found.error)) {
        this.log(`⚠️ ${found.error}`, 'warning');
      } else {
        // Provide more actionable error message
        const errorMsg = found.error.includes('Too many arguments')
          ? 'LinkedIn search encountered a technical issue. This usually happens when the browser profile is locked. Close any other Chrome automation windows and try again.'
          : found.error;
        throw Object.assign(new Error(`Could not safely inspect LinkedIn connections: ${errorMsg}`), { needsAttention: true });
      }
    }
    const liveConnections = Array.isArray(found.results) ? found.results : [];
    this.log(`👥 ${liveConnections.length} first-degree connections found for ${this.config.company}.`, 'info');

    let threads = [];
    if (liveConnections.length > 0) {
      let threadsResult = null;
      for (let attempt = 1; ; attempt += 1) {
        if (this.shouldStop || this.skipStageRequested) return [];
        if (attempt > 1) {
          this.log('↻ Reopening the LinkedIn browser and reloading message history…', 'warning');
          await this.ensureBrowserForRetry();
          if (this.shouldStop || this.skipStageRequested) return [];
        }
        threadsResult = await getLiveMessageThreads(isBrowserAlive(this.browser) ? this.browser : null);
        if (this.shouldStop || this.skipStageRequested) return [];
        const threadError = String(threadsResult?.error || '');
        if (!isTransientReadError(threadError) || attempt >= 3) break;
        this.log('↻ LinkedIn reloaded the page while the message list was read — reading it again…', 'warning');
        await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
      }
      if (threadsResult.error) {
        if (/session not active|authwall|\/login|log in|sign in/i.test(threadsResult.error)) {
          this.emit('session_expired', { reason: 'logged_out' });
          throw Object.assign(
            new Error('Your LinkedIn session has expired. Reconnect LinkedIn on the LinkedIn page, then resume the campaign.'),
            { needsAttention: true },
          );
        }
        throw Object.assign(new Error(`Could not safely inspect LinkedIn message history: ${threadsResult.error}`), { needsAttention: true });
      }
      threads = Array.isArray(threadsResult.threads) ? threadsResult.threads : [];
      this.log(`💬 ${threads.length} existing LinkedIn conversations loaded.`, 'info');
    } else {
      this.log('💬 0 connections at company — skipping message thread scan for faster Stage 2 handoff.', 'info');
    }

    const companyKey = norm(extractCompanyName(this.config.company));
    const existing = db.getAllConnections({ userId: this.config.userId || undefined }).filter((record) => {
      const recordCompany = norm(extractCompanyName(record.company));
      return recordCompany && (recordCompany.includes(companyKey) || companyKey.includes(recordCompany));
    });

    const people = [];
    const seenKeys = new Set();

    const pushPerson = (base) => {
      const key = norm(base.profileUrl || base.name);
      if (!key || seenKeys.has(key)) return;
      seenKeys.add(key);
      people.push(base);
    };

    // Live first-degree connections → Stage 1 candidates. The search itself is
    // company-wise only, so no title/role filtering happens here.
    for (const item of liveConnections) {
      const rejectedByHeadline = item.employerRejected === true;
      // The Current-company facet confirms the employer. Only an explicitly
      // non-employee headline (former/ex/student/job seeker) overrides it.
      const isVerified = rejectedByHeadline ? false : (Boolean(item.employerVerified) || facetApplied);
      pushPerson({
        id: `p_${people.length + 1}_${Math.random().toString(36).slice(2, 7)}`,
        name: item.name || '',
        profileUrl: item.url || '',
        headline: item.headline || '',
        currentEmployer: item.currentEmployer || (facetApplied ? this.config.company : ''),
        employerVerified: isVerified,
        employerEvidence: item.employerEvidence
          || (isVerified ? `Verified by LinkedIn "Current company" filter: ${this.config.company}` : 'Current employer not verified from search result'),
        company: isVerified ? (item.currentEmployer || this.config.company) : '',
        employerRejected: rejectedByHeadline,
        connection: 'connected',
        fromLive: true,
        phase: 'referral',
        eligible: isVerified,
        previous: 'never_messaged',
        stage: 'never_messaged',
        action: rejectedByHeadline ? 'skip' : '',
        message: '',
        result: rejectedByHeadline ? 'skipped' : '',
        error: rejectedByHeadline
          ? 'Not an active employee - Skipped. Headline indicates former employment, student status, GDSC, or job seeker.'
          : '',
        at: null,
      });
    }

    // Database records: pending invites / declined / previously tracked connections
    for (const record of existing) {
      const already = people.find((p) => sameName(p.name, record.name));
      const status = String(record.status || '').toLowerCase();
      if (already) {
        if (!already.profileUrl && record.profileUrl) already.profileUrl = record.profileUrl;
        if (!already.headline && record.headline) already.headline = record.headline;
        // Historical database records do not prove current employment.
        // A live first-degree card wins over a stale "pending" database row —
        // they accepted the invite since the last status sync.
        if (!already.fromLive && (status === 'pending' || status === 'seen')) {
          already.connection = 'pending';
          already.stage = 'pending_invite';
        }
        continue;
      }
      if (status === 'pending' || status === 'seen') {
        pushPerson({
          id: `p_${people.length + 1}_${Math.random().toString(36).slice(2, 7)}`,
          name: record.name || '',
          profileUrl: record.profileUrl || '',
          headline: record.headline || '',
          company: record.company || this.config.company,
          connection: 'pending',
          phase: 'referral',
          eligible: false,
          previous: 'none',
          stage: 'pending_invite',
          action: '',
          message: '',
          result: '',
          error: '',
          at: null,
        });
      } else if (status === 'declined') {
        pushPerson({
          id: `p_${people.length + 1}_${Math.random().toString(36).slice(2, 7)}`,
          name: record.name || '',
          profileUrl: record.profileUrl || '',
          headline: record.headline || '',
          company: record.company || this.config.company,
          connection: 'declined',
          phase: 'referral',
          eligible: false,
          previous: 'none',
          stage: 'pending_invite',
          action: 'skip',
          message: '',
          result: 'skipped',
          error: 'Previous invitation was declined — no new request sent.',
          at: new Date().toISOString(),
        });
      } else if (status === 'accepted' || status === 'replied') {
        pushPerson({
          id: `p_${people.length + 1}_${Math.random().toString(36).slice(2, 7)}`,
          name: record.name || '',
          profileUrl: record.profileUrl || '',
          headline: record.headline || '',
          company: record.company || this.config.company,
          employerVerified: false,
          employerEvidence: 'Stored connection record does not verify current employer',
          connection: 'connected',
          phase: 'referral',
          eligible: false,
          previous: status === 'replied' ? 'replied' : 'never_messaged',
          stage: status === 'replied' ? 'replied' : 'never_messaged',
          action: 'skip',
          message: '',
          result: 'skipped',
          error: 'Current employer could not be verified from the stored connection record; held for manual review.',
          at: null,
        });
      }
    }

    // Classify connected people by their conversation history. Read receipts
    // are unreliable in the list view, so open the thread once per person
    // (capped) and fall back to the tracker's stored "seen" status.
    const seenRecords = new Set(
      existing
        .filter((record) => ['seen', 'replied'].includes(String(record.status || '').toLowerCase()))
        .map((record) => norm(record.name)),
    );
    let classified = 0;
    for (const person of people) {
      await this.waitIfPaused();
      if (this.shouldStop || this.skipStageRequested) return people;
      if (person.connection !== 'connected') continue;
      if (person.stage === 'replied') continue;
      const thread = threads.find((t) => sameName(t.participants, person.name));
      if (!thread) {
        person.previous = 'never_messaged';
        person.stage = 'never_messaged';
        continue;
      }
      person.hasThread = true;
      person.lastMessageSnippet = String(thread.lastMessageSnippet || '').replace(/\s+/g, ' ').trim();
      if (thread.lastMessageFromMe === false) {
        // They spoke last — no need to open the thread to know they replied.
        person.previous = 'replied';
        person.stage = 'replied';
      } else if (this.deepReads >= DEEP_READ_CAP) {
        // The inbox list proves there is a prior thread. If the deep-read budget
        // is exhausted, treat it as an existing conversation so we never send
        // an initial message to someone we may already have contacted.
        person.previous = 'seen';
        person.stage = 'seen';
        if (!this.deepReadLimitLogged) {
          this.deepReadLimitLogged = true;
          this.log(`📖 Deep-read limit reached; remaining existing threads will use a safe follow-up classification.`, 'warning');
        }
      } else {
        // Last message was ours. Open the thread to check for an earlier reply
        // and for the read receipt, which decides seen vs unseen.
        const read = await readLinkedInThread(person.name, this.browser);
        // Keep the tail of the conversation: the referral message is written
        // from it so it continues the thread instead of restarting it.
        const history = (Array.isArray(read.messages) ? read.messages : [])
          .slice(-6)
          .map((message) => ({
            direction: message.direction === 'in' ? 'in' : 'out',
            text: String(message.text || '').replace(/\s+/g, ' ').trim().slice(0, 300),
            at: message.at || '',
          }))
          .filter((message) => message.text);
        if (history.length) person.conversation = history;
        const repliedBefore = Array.isArray(read.messages) && read.messages.some((m) => m.direction === 'in');
        if (repliedBefore) {
          person.previous = 'replied';
          person.stage = 'replied';
        } else {
          const seenByThem = read.seenByThem === true || seenRecords.has(norm(person.name));
          person.previous = seenByThem ? 'seen' : 'unseen';
          person.stage = seenByThem ? 'seen' : 'unseen';
        }
        this.deepReads += 1;
      }
      classified += 1;
      if (classified % 5 === 0) this.log(`🗂️ Classified ${classified} conversations so far…`, 'info');
    }

    // Threads we did not open still need a stage: the last message was ours,
    // so treat them as seen (a follow-up) rather than a fresh introduction.
    for (const person of people) {
      if (person.connection !== 'connected' || person.result) continue;
      if (!['replied', 'seen', 'unseen', 'never_messaged'].includes(person.stage)) {
        const hasThread = threads.some((t) => sameName(t.participants, person.name));
        person.previous = hasThread ? 'seen' : 'never_messaged';
        person.stage = hasThread ? 'seen' : 'never_messaged';
      }
    }

    // Never message the same person twice for the same company + role
    this.loadPreviousCampaignMessages();

    const counts = STAGE_ORDER.map((stage) => `${STAGE_LABELS[stage]}: ${people.filter((p) => p.stage === stage).length}`);
    this.log(`🧭 Conversation context → ${counts.join(' · ')}`, 'info');

    if (people.length === 0) {
      this.log(`Stage 1 found no existing ${this.config.company} connections — no referral messages will be sent; checking same-college alumni before Stage 2.`, 'warning');
    }

    this.people = people;
    this.save();
    return people;
  }

  // ─── messaging stages ──────────────────────────────────────

  async sendToExistingThread(person, text) {
    const result = await sendLinkedInMessage(person.name, text, this.browser);
    if (result?.ok) {
      return { ok: true, warning: result.warning || '' };
    }
    if (result?.uncertain) {
      return { ok: false, uncertain: true, error: result.error || 'LinkedIn did not confirm the message.' };
    }
    if (/not active|authwall|sign in|reconnect/i.test(result?.error || '')) {
      throw Object.assign(new Error(result.error), { needsAttention: true });
    }
    return { ok: false, error: result?.error || 'Message could not be sent.' };
  }

  async verifyCurrentEmployer(person) {
    if (person.employerVerified === true && (person.company || person.currentEmployer)) {
      if (companyMatches(person.currentEmployer || person.company || person.headline, this.config.company)) {
        return true;
      }
    }
    if (!person.profileUrl) return false;
    const url = person.profileUrl.startsWith('http') ? person.profileUrl : `https://www.linkedin.com${person.profileUrl}`;
    const page = await this.browser.newPage();
    try {
      await safeGoto(page, url, { waitUntil: 'domcontentloaded', timeout: 35000 });
      await this.sleep(2000);
      const result = await page.evaluate(() => {
        const sections = Array.from(document.querySelectorAll('section'));
        const experience = sections.find((section) => /^(experience|work experience)$/i.test(
          (section.querySelector('h2')?.innerText || section.querySelector('h3')?.innerText || '').trim(),
        ));
        if (!experience) return { employer: '', evidence: 'LinkedIn profile has no readable Experience section' };
        const items = Array.from(experience.querySelectorAll('li, [data-view-name]'));
        for (const item of items) {
          const text = (item.innerText || '').replace(/\s+/g, ' ').trim();
          if (!/\b(present|current)\b/i.test(text)) continue;
          const companyLink = item.querySelector('a[href*="/company/"]');
          let employer = (companyLink?.innerText || '').replace(/\s+/g, ' ').trim();
          if (!employer) {
            const lines = (item.innerText || '').split('\n').map((line) => line.trim()).filter(Boolean);
            employer = lines.find((line) => !/\b(present|current|\d{4}|month|year|·|full-time|part-time|contract|internship)\b/i.test(line)) || '';
          }
          if (employer) return { employer, evidence: `Current Experience entry: ${text.slice(0, 240)}` };
        }
        return { employer: '', evidence: 'No current Experience entry could be verified on the profile' };
      });
      person.currentEmployer = result.employer || '';
      person.employerVerified = companyMatches(result.employer, this.config.company);
      person.employerEvidence = result.evidence;
      person.employerVerifiedAt = new Date().toISOString();
      return person.employerVerified;
    } catch {
      return false;
    } finally {
      try { await page.close(); } catch { }
    }
  }

  async verifyPendingPeople() {
    for (const person of this.people) {
      await this.waitIfPaused();
      if (this.shouldStop) return;
      if (person.result || person.stage === 'pending_invite' || person.stage === 'not_connected' || person.phase === 'alumni') continue;
      try {
        const verified = await this.verifyCurrentEmployer(person);
        if (!verified) {
          this.setPerson(person, {
            action: 'skip',
            result: 'skipped',
            error: `Not an active employee - Skipped. ${person.employerEvidence || 'Current employer could not be verified; held for manual review.'}`,
          });
        } else {
          this.setPerson(person, { company: person.currentEmployer, employerVerified: true });
        }
      } catch (err) {
        this.setPerson(person, {
          action: 'skip',
          result: 'skipped',
          error: `Not an active employee - Skipped. Profile verification failed; held for manual review (${err.message}).`,
        });
      }
    }
  }

  async sendNewThread(person, text) {
    if (!person.profileUrl) {
      return { ok: false, error: 'No profile URL to open a new conversation.' };
    }
    const url = person.profileUrl.startsWith('http') ? person.profileUrl : `https://www.linkedin.com${person.profileUrl}`;
    const page = await this.browser.newPage();
    try {
      await safeGoto(page, url, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await this.sleep(3500);

      const sessionCheck = await inspectLinkedInPage(page);
      if (sessionCheck.state === 'logged_out') {
        this.emit('session_expired', { reason: 'logged_out' });
        throw Object.assign(
          new Error('Your LinkedIn session has expired. Reconnect LinkedIn on the LinkedIn page, then resume the campaign.'),
          { needsAttention: true },
        );
      }
      if (sessionCheck.state === 'challenge') {
        this.emit('session_expired', { reason: 'challenge' });
        throw Object.assign(
          new Error('LinkedIn asked for a verification check. Reconnect LinkedIn from the LinkedIn page, then resume the campaign.'),
          { needsAttention: true },
        );
      }

      const button = await page.evaluate(() => {
        const visible = (el) => {
          const style = getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden') return false;
          const rect = el.getBoundingClientRect();
          return rect.width > 5 && rect.height > 5;
        };
        const scope = document.querySelector('.pv-top-card, main') || document.body;
        const buttons = Array.from(scope.querySelectorAll('button, a[role="button"], div[role="button"]')).filter(visible);
        const target = buttons.find((el) => {
          const text = (el.textContent || '').trim().toLowerCase();
          const aria = (el.getAttribute('aria-label') || '').toLowerCase();
          return text === 'message' || aria === 'message' || aria.includes('send a message');
        });
        if (!target) return null;
        target.scrollIntoView({ block: 'center' });
        const rect = target.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      });

      if (!button) return { ok: false, error: 'No Message button on this profile (messaging not available).' };

      await page.mouse.click(button.x, button.y);
      await this.sleep(2500);

      const box = await page.evaluate(() => {
        const visible = (el) => {
          const style = getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden') return false;
          const rect = el.getBoundingClientRect();
          return rect.width > 20 && rect.height > 10;
        };
        const candidates = Array.from(document.querySelectorAll(
          'div[contenteditable="true"][role="textbox"], .msg-form__contenteditable, [contenteditable="true"]',
        )).filter(visible);
        const target = candidates[candidates.length - 1];
        if (!target) return null;
        target.scrollIntoView({ block: 'center' });
        const rect = target.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      });

      if (!box) return { ok: false, error: 'LinkedIn message box did not open for this profile.' };

      await page.mouse.click(box.x, box.y);
      await this.sleep(700);
      for (const [index, line] of text.split('\n').entries()) {
        if (index > 0) {
          await page.keyboard.down('Shift');
          await page.keyboard.press('Enter');
          await page.keyboard.up('Shift');
        }
        await page.keyboard.type(line, { delay: 12 });
      }
      await this.sleep(700);

      const clicked = await page.evaluate(() => {
        const buttons = Array.from(document.querySelectorAll(
          'button.msg-form__send-button, button[type="submit"], .msg-form__send-btn',
        ));
        const button2 = buttons.find((el) => {
          const style = getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden') return false;
          return el.getBoundingClientRect().width > 5 && !el.disabled;
        });
        if (!button2) return false;
        button2.click();
        return true;
      });
      if (!clicked) await page.keyboard.press('Enter');
      await this.sleep(2500);

      const appeared = await page.evaluate((needle) => {
        const texts = Array.from(document.querySelectorAll('[class*="event-listitem__body"], [class*="msg-s-event-listitem__body"]'))
          .map((el) => String(el.textContent || '').replace(/\s+/g, ' ').trim());
        const probe = needle.replace(/\s+/g, ' ').trim().slice(0, 60);
        return texts.some((text) => text.includes(probe));
      }, text).catch(() => false);

      return appeared
        ? { ok: true }
        : {
          ok: false,
          uncertain: true,
          error: 'LinkedIn did not confirm the message in the conversation. Check the thread before trying again.',
        };
    } finally {
      try { await page.close(); } catch { }
    }
  }

  // ─── stage 1 — company-wise referral messages ──────────────

  /**
   * STAGE 1. One target for the whole company (config.referralTarget). Ordering
   * is by conversation history so an existing thread is continued, but every
   * candidate is charged against the same company-wide count — nothing is
   * split per job role, and the count never flows into Stage 2.
   */
  async runStage1() {
    const target = this.config.referralTarget;
    const alreadySent = this.stage1Stats().sent;
    await this.waitIfPaused();
    if (this.shouldStop) return;
    if (this.skipStageRequested) {
      this.finishSkippedStage1();
      return;
    }
    this.setStatus('running', { stage: 'stage1_referral' });

    if (alreadySent >= target) {
      this.stage1Done = true;
      this.save();
      this.log(`✅ Stage 1 target already met (${alreadySent}/${target}) — continuing to Stage 2.`, 'info');
      return;
    }

    const queues = ['replied', 'seen', 'unseen', 'never_messaged'];
    let sent = alreadySent;

    for (const stage of queues) {
      if (this.shouldStop || sent >= target || this.skipStageRequested) break;
      await this.waitIfPaused();
      if (this.shouldStop || sent >= target || this.skipStageRequested) break;

      const queue = this.stage1Candidates().filter((person) => person.stage === stage && !person.result);
      if (!queue.length) continue;

      this.log(`▶️ Stage 1 · ${STAGE_LABELS[stage]} — ${queue.length} ${queue.length === 1 ? 'person' : 'people'} (${sent}/${target} referral messages sent).`, 'info');

      for (const person of queue) {
        await this.waitIfPaused();
        if (this.shouldStop || sent >= target) break;
        if (this.skipStageRequested) break;
        if (this.skipUserRequested) {
          this.skipUserRequested = false;
          if (!person.result) {
            this.setPerson(person, {
              action: 'skip',
              result: 'skipped',
              error: 'Skipped by user.',
            });
            this.log(`⏭️ ${person.name} skipped by user.`, 'skip');
          }
          continue;
        }

        const key = norm(person.profileUrl || person.name);
        if (this.messagedBefore.has(key)) {
          this.setPerson(person, {
            action: 'skip',
            result: 'skipped',
            error: 'Already received a referral message or connection request for this company in an earlier campaign.',
          });
          this.log(`↩️ ${person.name} skipped — already contacted for ${this.config.company}.`, 'skip');
          continue;
        }

        try {
          this.activePerson = person;
          this.setPerson(person, { action: 'message', contactStage: 'stage1', at: new Date().toISOString() });
          const text = await this.writeMessage(person);
          if (this.skipStageRequested) break;
          if (this.skipUserRequested) {
            this.skipUserRequested = false;
            this.setPerson(person, { action: 'skip', result: 'skipped', message: '', error: 'Skipped by user.' });
            this.log(`⏭️ ${person.name} skipped by user.`, 'skip');
            continue;
          }
          if (!text) throw new Error('Could not generate a referral message for this person.');

          const send = person.previous === 'never_messaged' || !person.profileUrl
            ? (person.profileUrl ? await this.sendNewThread(person, text) : { ok: false, error: 'No profile URL for a new conversation.' })
            : await this.sendToExistingThread(person, text);

          if (send.uncertain) {
            this.setPerson(person, {
              result: 'failed',
              message: text,
              error: `${send.error} This contact was held to prevent a duplicate send.`,
              uncertain: true,
            });
            throw Object.assign(new Error(send.error), { needsAttention: true });
          }

          if (send.ok) {
            sent += 1;
            this.setPerson(person, { result: 'success', message: text, error: send.warning || '' });
            this.log(`✉️ Referral message ${sent}/${target} sent to ${person.name} (${STAGE_LABELS[stage]}).`, 'success');
          } else {
            this.setPerson(person, { result: 'failed', message: text, error: send.error || 'Send failed.' });
            this.log(`⚠️ Could not message ${person.name}: ${send.error}`, 'warning');
          }
        } catch (err) {
          if (err.needsAttention) throw err;
          this.setPerson(person, { result: 'failed', error: err.message || 'Unexpected error.' });
          this.log(`⚠️ Referral message to ${person.name} failed: ${err.message}`, 'warning');
        } finally {
          if (this.activePerson === person) this.activePerson = null;
        }

        if (this.skipStageRequested) break;
        // A Skip User click that arrived while this message was already being
        // sent refers to this person, whose outcome is now recorded. Do not
        // carry it over to the next candidate.
        if (this.skipUserRequested && person.result) this.skipUserRequested = false;
        if (!this.shouldStop && sent < target) await this.pauseGap(MESSAGE_DELAY.min, MESSAGE_DELAY.max);
      }

      if (this.skipStageRequested) break;
      if (!this.shouldStop && sent < target) await this.pauseGap(STAGE_DELAY.min, STAGE_DELAY.max);
    }

    if (this.skipStageRequested) {
      this.finishSkippedStage1();
      return;
    }

    if (this.shouldStop) {
      this.log('⏸️ Stage 1 stopped. Resume to continue from the same point.', 'warning');
      return;
    }

    // The count belongs to the company, not to any role: whoever is left over is
    // recorded as uncontacted instead of being pushed into Stage 2.
    if (sent >= target) {
      const leftOver = this.stage1Candidates().filter((item) => !item.result);
      for (const person of leftOver) {
        Object.assign(person, {
          action: 'skip',
          result: 'skipped',
          error: 'Stage 1 referral target reached — left uncontacted.',
          updatedAt: new Date().toISOString(),
        });
      }
      if (leftOver.length) {
        this.save();
        this.log(`✋ ${leftOver.length} more ${leftOver.length === 1 ? 'connection was' : 'connections were'} left uncontacted — the Stage 1 target of ${target} is company-wide, not per role.`, 'info');
      }
    }

    this.stage1Done = true;
    this.save();

    const summary = this.stage1Stats();
    this.log(
      `📊 Stage 1 summary — target ${summary.target} · ${summary.matched} matching 1st-degree connections · ${summary.eligible} eligible · ${summary.sent} referral messages sent · ${summary.failed} failed · ${summary.skipped} skipped · status: ${summary.status === 'no_connections' ? 'no eligible connections' : summary.status}.`,
      summary.failed > 0 ? 'warning' : 'success',
    );
  }

  // ─── stage 1.5 — same-college alumni connection requests ───

  /** Read the candidate's Education / Experience sections from an open profile. */
  async readAlumniProfileSections(page) {
    // Profile sections lazy-load below the fold. Scroll through the page and
    // wait briefly for a heading before reading so a real alumnus is not
    // rejected only because Education had not rendered yet.
    try {
      if (typeof page?.evaluate === 'function') {
        await page.evaluate(async () => {
          const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
          const height = Math.min(Number(document.body?.scrollHeight || 0) || 0, 9000);
          for (let y = 0; y < height; y += 650) {
            window.scrollBy(0, 650);
            await sleep(200);
          }
          window.scrollTo(0, 0);
          await sleep(120);
        }).catch(() => {});
      }
      if (typeof page?.waitForFunction === 'function') {
        await page.waitForFunction(() => {
          const headings = Array.from(document.querySelectorAll('h1, h2, h3, h4, [role="heading"]'));
          return headings.some((heading) => /^(education|academic background|academics|experience|work experience|professional experience|work history)$/i
            .test((heading.innerText || heading.textContent || '').replace(/\s+/g, ' ').trim()));
        }, { timeout: 3500 }).catch(() => {});
      }
    } catch { /* fall through to the read below */ }

    return page.evaluate(() => {
      const main = document.querySelector('main') || document.body;
      const headings = Array.from(main.querySelectorAll('h1, h2, h3, h4, [role="heading"]'));
      const multiline = (value) => String(value || '')
        .split(/\r?\n/)
        .map((line) => line.replace(/\s+/g, ' ').trim())
        .filter(Boolean)
        .join('\n')
        .trim();
      const findSections = (matcher) => {
        const parts = [];
        const seen = new Set();
        for (const heading of headings) {
          const title = (heading.innerText || heading.textContent || '').replace(/\s+/g, ' ').trim();
          if (!matcher.test(title)) continue;
          const section = heading.closest('section')
            || heading.closest('[data-view-name]')
            || heading.parentElement?.parentElement
            || heading.parentElement;
          if (!section || seen.has(section)) continue;
          seen.add(section);
          const text = multiline(section.innerText || section.textContent || '');
          if (text) parts.push(text);
        }
        return parts.join('\n');
      };
      return {
        education: findSections(/^(education|academic background|academics|education (?:and|&) training|educational background)$/i),
        experience: findSections(/^(experience|work experience|professional experience|employment|work history)$/i),
        profileText: multiline(main?.innerText || '').slice(0, 14000),
      };
    }).catch(() => ({ education: '', experience: '', profileText: '' }));
  }

  /**
   * Gate before an alumni connection note: the profile itself must show the
   * candidate's college in Education, and (when the search did not use the
   * confirmed company facet) a current role at the target company.
   */
  async verifyAlumniCandidate(profilePage, candidate, college, found) {
    const sections = await this.readAlumniProfileSections(profilePage);
    const education = sections.education || '';
    const profileText = sections.profileText || '';
    let collegeOk = matchesCollege(education, college.name);
    // Fall back to the whole profile only when no Education section could be
    // read (lazy/missing markup). An Education section that names another
    // college is a genuine rejection, never overridden by stray page text.
    if (!collegeOk && !education) {
      collegeOk = matchesCollege(profileText, college.name);
    }
    if (!collegeOk) {
      return { ok: false, reason: `Education does not list ${college.name}.` };
    }
    const experience = sections.experience || profileText;
    const pastFacet = Boolean(candidate?.pastCompanyFacetApplied || found?.pastCompanyFacetApplied);
    let companyOk = Boolean(found?.companyFacetApplied);
    if (!companyOk && pastFacet) {
      // Past company facet: the profile must still show the company in its
      // experience, but a current role is not required.
      companyOk = matchesCompany(experience, this.config.company);
    } else if (!companyOk) {
      companyOk = this.experienceConfirmsCurrentEmployer(experience);
    }
    if (!companyOk) {
      return {
        ok: false,
        reason: pastFacet
          ? `Experience does not list ${this.config.company}.`
          : `Current employer is not confirmed as ${this.config.company}.`,
      };
    }
    return { ok: true };
  }

  /**
   * True when a Present/Current experience entry — and not merely a past
   * entry elsewhere in the section — names the target employer. Scanning
   * backwards from the Present line stops at an earlier role's closed date
   * range, so "ABC Technologies (2022 - 2024)" followed by "Other Labs
   * (2024 - Present)" is not treated as a current ABC role.
   */
  experienceConfirmsCurrentEmployer(experienceText) {
    const lines = String(experienceText || '')
      .split(/\r?\n/)
      .map((line) => line.replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    if (!lines.length) return false;
    const currentMarker = /\b(present|current)\b/i;
    const yearRange = /\b(?:19|20)\d{2}\b/;
    const closedRange = /\b(?:19|20)\d{2}\s*(?:[-–—]|to)\s*(?:19|20)\d{2}\b/i;
    for (let index = 0; index < lines.length; index += 1) {
      const markerLine = lines[index];
      if (!currentMarker.test(markerLine)) continue;
      const windowLines = [markerLine];
      let windowText = markerLine;
      if (matchesCompany(windowText, this.config.company)) return true;
      for (let back = 1; back <= 3 && index - back >= 0; back += 1) {
        const line = lines[index - back];
        // A previous role's closed date range is a hard boundary: anything
        // above it belongs to an older job, not the current one.
        if (closedRange.test(line) || (yearRange.test(line) && !currentMarker.test(line))) break;
        windowLines.unshift(line);
        windowText = windowLines.join(' ');
        if (matchesCompany(windowText, this.config.company)) return true;
      }
    }
    return false;
  }

  /** Job application context saved on every sent LinkedIn request. */
  jobContextRecord() {
    return {
      jobId: this.config.jobRecordId || '',
      jobRecordId: this.config.jobRecordId || '',
      jobUrl: this.config.jobUrl || '',
      jobTitle: this.config.jobTitle || this.config.role || this.config.jobRole || '',
      jobCompany: this.config.jobCompany || this.config.company || '',
      campaignId: this.campaignId,
    };
  }

  saveAlumniConnection(record) {
    try {
      db.saveConnection(record);
    } catch { /* tracking is best-effort */ }
  }

  writeAlumniNote(person, college) {
    const profile = this.config.userProfile || {};
    const note = buildAlumniNote({
      name: person.name || '',
      collegeName: college.name,
      senderName: profile.fullName || '',
      senderField: college.branch || profile.field || profile.department || '',
      senderYear: college.year || profile.year || profile.batch || '',
      role: this.config.role || this.config.jobRole || '',
      company: this.config.company || '',
    });
    return String(note || '').slice(0, MAX_LINKEDIN_NOTE_LENGTH).trim();
  }

  recordAlumniPerson(candidate, college, patch = {}) {
    const profileUrl = candidate.url || candidate.profileUrl || '';
    const key = norm(String(profileUrl).split('?')[0].replace(/\/$/, '') || candidate.name);
    let person = this.people.find((item) => item.phase === 'alumni'
      && norm(String(item.profileUrl || item.name).split('?')[0].replace(/\/$/, '') || item.name) === key);
    if (!person) {
      person = {
        id: `p_${this.people.length + 1}_${Math.random().toString(36).slice(2, 7)}`,
        name: candidate.name || '',
        profileUrl,
        headline: candidate.headline || '',
        company: this.config.company,
        connection: 'not_connected',
        phase: 'alumni',
        stage: 'alumni',
        action: 'alumni_invite',
        message: '',
        result: '',
        error: '',
        at: null,
      };
      this.people.push(person);
    }
    Object.assign(person, {
      name: candidate.name || person.name,
      profileUrl: profileUrl || person.profileUrl,
      headline: candidate.headline || person.headline,
      company: this.config.company,
      phase: 'alumni',
      stage: 'alumni',
      action: 'alumni_invite',
      alumniCollege: college.name,
      alumniVerified: true,
      alumniSource: candidate.alumniSource || '',
      connection: patch.connection || person.connection || 'not_connected',
      message: patch.note || '',
      result: patch.result || '',
      error: patch.error || '',
      at: patch.at || new Date().toISOString(),
    }, { updatedAt: new Date().toISOString() });
    this.save();
    return person;
  }

  /** Search same-college alumni at the company (retry transient browser errors once). */
  async findAlumni(companyName, college) {
    let found = null;
    for (let attempt = 1; ; attempt += 1) {
      if (this.shouldStop || this.skipStageRequested) return { results: [], stopped: true };
      if (attempt > 1) {
        this.log('↻ Reopening the LinkedIn browser and trying the alumni search again…', 'warning');
        await this.ensureBrowserForRetry();
        if (this.shouldStop || this.skipStageRequested) return { results: [], stopped: true };
      }
      found = await searchLiveAlumni(
        companyName,
        college.name,
        isBrowserAlive(this.browser) ? this.browser : null,
        {
          companyId: this.companyId || '',
          companyDomain: this.config.companyDomain || '',
          onProgress: (message) => {
            if (!this.shouldStop && !this.skipStageRequested) this.log(message, 'debug');
          },
          shouldStop: () => this.shouldStop || this.skipStageRequested,
        },
      );
      if (this.shouldStop || this.skipStageRequested || found?.stopped) {
        return found || { results: [], stopped: true };
      }
      const readError = String(found?.error || '');
      if (!isTransientReadError(readError) || attempt >= 2) return found;
    }
  }

  createAlumniInviteEngine() {
    const engine = new LinkedInBotEngine({
      company: this.config.company,
      companyId: this.config.companyId || '',
      companyDomain: this.config.companyDomain || '',
      linkedinCompanyUrl: this.config.linkedinCompanyUrl || '',
      roles: this.inviteRoles(),
      jobRole: this.config.role || this.config.jobRole || '',
      // Job Tracker context (record id/url/title) first; the note's board id
      // stays on config.jobId so the generated note still shows the posting.
      ...this.jobContextRecord(),
      jobId: this.config.jobId || '',
      connectionNote: '',
      useAINotes: false,
      sessionDir: this.config.sessionDir,
      userProfile: this.config.userProfile,
      headless: this.config.headless !== false,
      verifyEmployment: false,
      excludeProfiles: [],
    });
    engine.on('log', (entry) => this.log(entry.message, entry.level));
    return engine;
  }

  sendAlumniInvite(inviteEngine, candidate, note, college, found) {
    const profileUrl = candidate.url || candidate.profileUrl || '';
    const roleTitle = this.config.role || this.config.jobRole || '';
    return inviteEngine.connectViaProfilePage(
      this.browser,
      profileUrl,
      candidate.name || 'LinkedIn member',
      candidate.headline || '',
      roleTitle,
      {
        noteOverride: note,
        requireNote: true,
        skipGenderInference: true,
        verifyProfile: (profilePage) => {
          if (this.skipUserRequested) {
            this.skipUserRequested = false;
            return { ok: false, reason: 'Skipped by user.' };
          }
          return this.verifyAlumniCandidate(profilePage, candidate, college, found);
        },
      },
    );
  }

  /**
   * STAGE 1.5. Runs after Stage 1 and before Stage 2 for every campaign,
   * whether or not Stage 1 found first-degree connections. It searches for
   * same-college alumni at the company, verifies each profile's Education
   * (and employer when the company facet was not used), and sends a
   * personalised connection request note that mentions the shared college.
   * If no verified alumni are found, it finishes and Stage 2 starts directly.
   * Its target/rows are kept separate from both Stage 1 and Stage 2.
   */
  async runAlumniStage() {
    if (this.alumniDone || (this.stage2Done && !this.alumniStaleComplete)) return;
    await this.waitIfPaused();
    if (this.shouldStop) return;
    if (this.skipStageRequested) {
      this.finishSkippedAlumniStage();
      return;
    }

    if (!this.config.sendInvites) {
      this.alumniDone = true;
      this.alumniVersion = STAGE_ALUMNI_VERSION;
      this.save();
      this.log('⏭️ Alumni step skipped — connection requests are disabled for this campaign.', 'info');
      return;
    }

    const target = this.config.alumniTarget;
    if (target <= 0) {
      this.alumniDone = true;
      this.alumniVersion = STAGE_ALUMNI_VERSION;
      this.save();
      return;
    }

    const profileCollege = primaryCollege(this.config.userProfile || {});
    // A campaign can name its own college filter (for any user's college).
    // When it is empty, use the college saved in the user's Profile.
    const college = this.config.collegeName
      ? { ...profileCollege, name: this.config.collegeName }
      : profileCollege;
    if (!college.name) {
      this.alumniDone = true;
      this.alumniVersion = STAGE_ALUMNI_VERSION;
      this.save();
      this.log(`🎓 Alumni step skipped because your Profile has no college/university name — add it in Profile and restart/resume to use alumni requests. Continuing to Stage 2.`, 'warning');
      return;
    }

    const alreadySent = this.stageAlumniStats().sent;
    if (alreadySent >= target) {
      this.alumniDone = true;
      this.alumniVersion = STAGE_ALUMNI_VERSION;
      this.save();
      this.log(`✅ Alumni target already met (${alreadySent}/${target}) — continuing to Stage 2.`, 'info');
      return;
    }

    this.setStatus('running', { stage: 'stage_alumni' });
    this.log(`🎓 Stage 1.5 — looking for ${college.name} alumni at ${this.config.company} for personalised connection-request notes (target ${target})…`, 'info');

    const companyName = extractCompanyName(this.config.company);
    const found = await this.findAlumni(companyName, college);
    if (this.skipStageRequested) {
      this.finishSkippedAlumniStage();
      return;
    }
    if (this.shouldStop || found?.stopped) return;
    this.rememberResolvedCompany(found);

    if (this.shouldStop) return;
    if (found?.error) {
      if (/session not active|authwall|\/login|log in|sign in/i.test(found.error)) {
        this.emit('session_expired', { reason: 'logged_out' });
        throw Object.assign(
          new Error('Your LinkedIn session has expired. Reconnect LinkedIn on the LinkedIn page, then resume the campaign.'),
          { needsAttention: true },
        );
      }
      this.alumniDone = true;
      this.alumniVersion = STAGE_ALUMNI_VERSION;
      this.save();
      this.log(`⚠️ Alumni search could not finish (${found.error}). Skipping the alumni step so Stage 2 still runs.`, 'warning');
      return;
    }

    const profileKey = (value) => norm(String(value || '').split('?')[0].replace(/\/$/, ''));
    const knownKeys = new Set();
    const remember = (value) => {
      const key = profileKey(value);
      if (key) knownKeys.add(key);
    };
    for (const person of this.people) {
      remember(person.profileUrl);
      remember(person.name);
    }
    const batchSeen = new Set();
    const candidates = [];
    for (const item of Array.isArray(found.results) ? found.results : []) {
      const url = item.url || item.profileUrl || '';
      const urlKey = profileKey(url);
      const nameKey = profileKey(item.name);
      if (!url || !urlKey || batchSeen.has(urlKey)) continue;
      if (knownKeys.has(urlKey) || (nameKey && knownKeys.has(nameKey))) continue;
      if (this.messagedBefore.has(urlKey) || this.messagedBefore.has(norm(url))
        || (nameKey && this.messagedBefore.has(nameKey))) continue;
      batchSeen.add(urlKey);
      candidates.push(item);
    }

    if (!candidates.length) {
      this.alumniDone = true;
      this.alumniVersion = STAGE_ALUMNI_VERSION;
      this.save();
      this.log(`🎓 No same-college alumni candidates were found at ${this.config.company} for ${college.name} — continuing to Stage 2.`, 'info');
      return;
    }

    const inviteEngine = this.createAlumniInviteEngine();

    let sent = alreadySent;
    const roleTitle = this.config.role || this.config.jobRole || '';
    for (const candidate of candidates) {
      await this.waitIfPaused();
      if (this.shouldStop || sent >= target) break;
      if (this.skipStageRequested) break;
      const profileUrl = candidate.url || candidate.profileUrl || '';
      const displayName = candidate.name || 'LinkedIn member';
      const note = this.writeAlumniNote(candidate, college);
      if (this.skipUserRequested) {
        this.skipUserRequested = false;
        this.recordAlumniPerson(candidate, college, {
          result: 'skipped',
          error: 'Skipped by user.',
          at: new Date().toISOString(),
          connection: 'not_connected',
        });
        this.log(`⏭️ ${displayName} skipped by user.`, 'skip');
        continue;
      }
      let result;
      try {
        this.activePerson = { name: displayName, profileUrl };
        result = await this.sendAlumniInvite(inviteEngine, candidate, note, college, found);
      } catch (err) {
        if (err?.needsAttention) throw err;
        result = { error: err?.message || 'Connection request failed.' };
      } finally {
        this.activePerson = null;
      }

      if (result?.rejected) {
        const skippedByUser = /Skipped by user/i.test(result.error || '');
        if (skippedByUser) {
          this.recordAlumniPerson(candidate, college, {
            result: 'skipped',
            error: 'Skipped by user.',
            at: new Date().toISOString(),
            connection: 'not_connected',
          });
          this.log(`⏭️ ${displayName} skipped by user.`, 'skip');
        } else {
          this.log(`⏭️ ${displayName} skipped — ${result.error || `not confirmed as a ${college.name} alumnus at ${this.config.company}`}`, 'skip');
        }
        if (this.skipStageRequested) break;
        if (this.skipUserRequested) this.skipUserRequested = false;
        // Small human-like gap even after a rejected profile, so profiles are
        // never opened in a fast burst that LinkedIn could flag.
        if (!this.shouldStop && !skippedByUser) await this.pauseGap(STAGE_DELAY.min, STAGE_DELAY.max);
        continue;
      }

      const at = new Date().toISOString();
      if (result && result.success) {
        sent += 1;
        const sentNote = result.note || note;
        this.recordAlumniPerson(candidate, college, { result: 'success', note: sentNote, at, connection: 'pending' });
        this.saveAlumniConnection({
          name: displayName,
          company: this.config.company,
          url: profileUrl,
          profileUrl,
          headline: candidate.headline || '',
          role: roleTitle,
          note: sentNote,
          status: 'pending',
          timestamp: new Date().toLocaleTimeString('en-IN', { hour12: true }),
          sentDate: at,
          ...this.jobContextRecord(),
        });
        this.log(`🎓 Alumni connection request ${sent}/${target} sent to ${displayName} (same college: ${college.name}).`, 'success');
      } else if (result && result.pending) {
        this.recordAlumniPerson(candidate, college, {
          result: 'skipped',
          note,
          at,
          connection: 'pending',
          error: 'A connection request is already pending.',
        });
        this.log(`⏸️ ${displayName} already has a pending connection request — skipped.`, 'skip');
      } else if (result && result.alreadyConnected) {
        this.recordAlumniPerson(candidate, college, {
          result: 'skipped',
          note,
          at,
          connection: 'connected',
          error: 'Already connected — no connection request needed.',
        });
        this.log(`🤝 ${displayName} is already connected — skipped.`, 'skip');
      } else {
        // Keep the specific reason from the bot engine (login redirect, no
        // Connect button, note not verified in the invite box, etc.) instead
        // of a generic error that hides why the request failed.
        const engineError = result === false ? String(inviteEngine.lastInviteError || '').trim() : '';
        const error = (result && result.error) || engineError || 'Could not send the alumni connection request.';
        this.recordAlumniPerson(candidate, college, {
          result: 'failed',
          note,
          at,
          connection: 'not_connected',
          error,
        });
        this.log(`⚠️ Alumni connection request to ${displayName} failed: ${error}`, 'warning');
      }

      if (this.skipStageRequested) break;
      // A Skip User click that arrived while this request was already being
      // sent is about this person, who is now handled — do not skip the next.
      if (this.skipUserRequested) this.skipUserRequested = false;
      // The human-like message gap is only for an invitation that was actually
      // sent. Already-pending / already-connected / skipped alumni sent nothing,
      // so move to the next candidate immediately instead of wasting 10-18s.
      const sentThisCandidate = Boolean(result && result.success);
      if (!this.shouldStop && sent < target && sentThisCandidate) {
        await this.pauseGap(MESSAGE_DELAY.min, MESSAGE_DELAY.max);
      }
    }

    if (this.skipStageRequested) {
      this.finishSkippedAlumniStage();
      return;
    }

    if (this.shouldStop) {
      this.log('⏸️ Alumni step stopped. Resume to continue before Stage 2.', 'warning');
      return;
    }

    this.alumniDone = true;
    this.alumniVersion = STAGE_ALUMNI_VERSION;
    this.save();
    const summary = this.stageAlumniStats();
    this.log(
      `🎓 Alumni summary — target ${summary.target} · ${summary.matched} same-college alumni matched · ${summary.sent} connection requests sent · ${summary.failed} failed · ${summary.status === 'no_alumni' ? 'no verified alumni' : summary.status}.`,
      summary.failed > 0 ? 'warning' : 'success',
    );
  }

  // ─── pending invites (skip) ────────────────────────────────

  async markPendingSkipped() {
    const pending = this.people.filter((p) => p.stage === 'pending_invite' && !p.result);
    if (!pending.length) return;
    for (const person of pending) {
      this.setPerson(person, {
        action: 'skip',
        result: 'skipped',
        error: 'Connection request still pending — nothing sent.',
        at: new Date().toISOString(),
      });
    }
    this.log(`⏸️ ${pending.length} pending invitation ${pending.length === 1 ? 'is' : 'are'} left untouched.`, 'info');
  }

  // ─── stage 6 — existing connection-request automation ─────

  async runInviteStage() {
    await this.waitIfPaused();
    if (this.shouldStop) return;
    // Stage 2 is the final stage and can never be skipped.
    this.skipStageRequested = false;
    if (!this.config.sendInvites) {
      this.stage2Done = true;
      this.save();
      this.log('⏭️ Stage 2 (connection requests) is disabled for this campaign.', 'info');
      return;
    }

    // Each invite role has an exact quota. Invites already sent in earlier runs
    // count against it, so resuming never over-sends for a role.
    const allRoles = Array.isArray(this.campaignConfig?.roles) && this.campaignConfig.roles.length
      ? this.campaignConfig.roles
      : (this.config.roles.length ? this.config.roles : [this.config.jobRole || 'Recruiter']);

    const sentByRole = new Map();
    for (const person of this.people) {
      if (person.action !== 'invite' || person.result !== 'success') continue;
      const key = person.inviteRole || this.config.jobRole || 'outreach';
      sentByRole.set(key, (sentByRole.get(key) || 0) + 1);
    }

    const totalStage2Target = allRoles.length * this.config.perRole;
    const alreadySentTotal = this.people.filter((p) => p.phase === 'invite' && p.action === 'invite' && p.result === 'success').length;
    const totalRemaining = Math.max(0, totalStage2Target - alreadySentTotal);

    if (totalRemaining <= 0) {
      this.stage2Done = true;
      this.save();
      this.log('✅ Stage 2 total connection-request target already reached — nothing more to send.', 'info');
      return;
    }

    const pendingRoles = allRoles.map((role) => {
      const done = sentByRole.get(role) || 0;
      const remaining = Math.max(0, this.config.perRole - done);
      return { role, remaining };
    });

    this.setStatus('running', { stage: 'stage2_invites' });
    this.log(
      `🚀 Stage 2 — role-wise connection requests (total remaining ${totalRemaining}/${totalStage2Target}): ${allRoles.map((role) => `${role} ${sentByRole.get(role) || 0}/${this.config.perRole}`).join(' · ')}.`,
      'info',
    );
    this.inviteProgress = {
      totalTarget: totalStage2Target,
      complete: false,
    };
    this.save();

    await this.closeBrowser();

    const excludeProfiles = this.people
      .filter((person) => (
        person.phase === 'alumni'
        || person.result === 'success'
        || person.action === 'message'
        || (person.phase !== 'invite' && person.connection === 'connected')
      ))
      .flatMap((person) => [person.name, person.profileUrl].filter(Boolean));

    const roleTargets = Object.fromEntries(pendingRoles.map((item) => [item.role, item.remaining]));
    const engine = new LinkedInBotEngine({
      company: this.config.company,
      companyId: this.config.companyId || '',
      companyDomain: this.config.companyDomain || '',
      linkedinCompanyUrl: this.config.linkedinCompanyUrl || '',
      roles: allRoles,
      // The note names the exact opening being applied for.
      jobRole: this.config.role || this.config.jobRole || '',
      ...this.jobContextRecord(),
      jobId: this.config.jobId || '',
      roleTargets,
      totalTarget: totalRemaining,
      connectionsPerFilter: this.config.perRole,
      useAINotes: this.config.useAINotes,
      connectionNote: this.config.connectionNote,
      sessionDir: this.config.sessionDir,
      userProfile: this.config.userProfile,
      headless: this.config.headless !== false,
      verifyEmployment: false,
      excludeProfiles,
    });
    this.botEngine = engine;
    let inviteStatus = '';
    let inviteError = '';

    const recordInviteOutcome = (record, result) => {
      const itemRole = record.role || pendingRoles[0]?.role || '';
      const profileKey = norm(record.url || record.profileUrl || record.name);
      const existing = this.people.find((person) => person.stage === 'not_connected'
        && norm(person.profileUrl || person.name) === profileKey);
      if (existing) {
        Object.assign(existing, {
          name: record.name || existing.name,
          profileUrl: record.url || record.profileUrl || existing.profileUrl,
          headline: record.headline || existing.headline,
          company: this.config.company,
          connection: result === 'success' ? 'pending' : 'not_connected',
          previous: 'none',
          phase: 'invite',
          stage: 'not_connected',
          inviteRole: itemRole,
          action: 'invite',
          message: record.note || '',
          result,
          error: record.error || '',
          at: record.at || new Date().toISOString(),
        });
        this.save();
        return;
      }
      this.people.push({
        id: `p_${this.people.length + 1}_${Math.random().toString(36).slice(2, 7)}`,
        name: record.name || '',
        profileUrl: record.url || record.profileUrl || '',
        headline: record.headline || '',
        company: this.config.company,
        connection: result === 'success'
          ? 'pending'
          : (result === 'skipped' && !/Skipped by user/i.test(record.error || '') ? 'pending' : 'not_connected'),
        previous: 'none',
        phase: 'invite',
        stage: 'not_connected',
        inviteRole: itemRole,
        action: 'invite',
        message: record.note || '',
        result,
        error: record.error || '',
        at: record.at || new Date().toISOString(),
      });
      this.save();
    };

    engine.on('log', (entry) => this.log(entry.message, entry.level));
    engine.on('sent', (record) => recordInviteOutcome(record, 'success'));
    engine.on('skipped', (record) => recordInviteOutcome(record, 'skipped'));
    engine.on('failed', (record) => recordInviteOutcome(record, 'failed'));
    engine.on('filter_complete', ({ role }) => {
      if (role) {
        this.exhaustedRoles.add(role);
        this.save();
      }
    });
    engine.on('progress', ({ stats } = {}) => {
      if (stats) this.inviteProgress.totalTarget = Math.max(this.inviteProgress.totalTarget, Number(stats.totalTarget) || 0);
      this.save();
    });
    engine.on('status_change', ({ status, error }) => {
      inviteStatus = status || inviteStatus;
      inviteError = error || inviteError;
      if (status === 'requires_login') {
        this.needsAttention = true;
        this.attentionReason = error || 'LinkedIn asked for a sign-in during the connection-request stage.';
        this.emit('session_expired', { reason: 'requires_login' });
      }
    });

    const pauseWatcher = setInterval(() => {
      engine.isPaused = this.isPaused;
      engine.shouldStop = this.shouldStop;
      if (this.skipUserRequested) {
        engine.skipUserRequested = true;
        this.skipUserRequested = false;
      }
    }, 500);

    try {
      await engine.start();
    } finally {
      clearInterval(pauseWatcher);
      this.skipUserRequested = false;
      try { await engine.browser?.close(); } catch { }
      this.botEngine = null;
    }

    // If the invite bot itself had to resolve the company page (older campaign
    // with no saved page), keep it so a resume or the next campaign reuses it.
    const botSlug = String(engine.config?.companySlug || '').trim().toLowerCase();
    const botCompanyUrl = String(
      engine.config?.companyProfileUrl
      || (botSlug ? `https://www.linkedin.com/company/${botSlug}/` : ''),
    ).trim();
    if (botCompanyUrl) this.rememberResolvedCompany({ linkedinCompanyUrl: botCompanyUrl });

    if (inviteError && !this.needsAttention && !this.shouldStop) {
      throw new Error(`Connection-request stage failed: ${inviteError}`);
    }
    if (inviteStatus === 'stopped' && !this.shouldStop && !this.needsAttention) {
      throw new Error('The existing connection-request automation stopped before completing this role.');
    }

    if (this.needsAttention) {
      throw Object.assign(new Error(this.attentionReason), { needsAttention: true });
    }

    if (this.shouldStop) {
      this.log('⏸️ Invite stage stopped. Resume to continue sending connection requests.', 'warning');
      return;
    }

    this.inviteProgress = { totalTarget: this.people.filter((p) => p.stage === 'not_connected').length, complete: true };
    this.stage2Done = true;
    this.save();

    const invited = this.people.filter((p) => p.action === 'invite' && p.result === 'success').length;
    this.log(`🤝 Stage 2 finished — ${invited} connection requests sent in total.`, 'success');
  }

  // ─── main run ──────────────────────────────────────────────

  async start() {
    if (this.isRunning) return;
    this.isRunning = true;
    this.shouldStop = false;

    try {
      const campaign = campaignStore.get(this.campaignId);
      this.setStatus('running', {
        startedAt: campaign?.startedAt || new Date().toISOString(),
        finishedAt: null,
        error: '',
        errorStage: '',
      });

      if (this.config.userId) {
        setLiveSearchSessionDir(this.config.sessionDir || null);
      }

      // Campaigns created before Stage 1 existed have no company-wide referral
      // target saved; persist the default the run actually uses so the dashboard
      // and the engine can never disagree about it.
      if (campaign?.config && campaign.config.referralTarget == null) {
        campaignStore.update(this.campaignId, {
          config: { ...campaign.config, referralTarget: this.config.referralTarget },
        });
      }

      this.log(
        `🚀 Campaign "${campaign?.name || this.config.company}" starting — Stage 1: company-wide referral messages (target ${this.config.referralTarget}) → Alumni step: same-college connection notes before Stage 2 (up to ${this.config.alumniTarget}; skipped when no alumni match) → Stage 2: role-wise connection requests (${this.inviteRoles().map((role) => `${role} ${this.config.perRole}`).join(' · ')}).`,
        'info',
      );

      await this.launchBrowser();
      await this.verifySession();

      await this.waitIfPaused();
      if (this.shouldStop) return this.markStopped();

      // Campaigns saved before the two-stage split have no phase: their message
      // rows belong to Stage 1 and their invite rows to Stage 2.
      const phaseMissing = this.people.filter((person) => !person.phase);
      if (phaseMissing.length) {
        for (const person of phaseMissing) {
          person.phase = person.action === 'invite' ? 'invite' : 'referral';
        }
        this.save();
      }

      if (!this.people.length && !this.stage1Done) {
        await this.discover();
        if (this.shouldStop) return this.markStopped();
        if (this.skipStageRequested) this.finishSkippedStage1();
      } else if (this.people.length) {
        // A person whose action was started but never recorded may already have
        // received the message. Never risk a duplicate — hold them for review.
        let held = 0;
        for (const person of this.people) {
          if (person.action === 'message' && !person.result) {
            person.result = 'failed';
            person.error = 'Interrupted before LinkedIn confirmed this send. Check the thread, then re-run if it never arrived.';
            held += 1;
          }
          if (person.action === 'invite' && !person.result) {
            person.result = 'failed';
            person.error = 'Interrupted before LinkedIn confirmed this invitation.';
            held += 1;
          }
        }
        if (held) {
          this.save();
          this.log(`⚠️ ${held} interrupted ${held === 1 ? 'action was' : 'actions were'} held back to avoid duplicate messages.`, 'warning');
        }
        const remaining = this.people.filter((p) => !p.result).length;
        this.log(`♻️ Resuming with ${remaining} remaining ${remaining === 1 ? 'person' : 'people'}.`, 'info');
      }

      // Stage 1 now trusts LinkedIn's "Current company" filter instead of
      // opening every profile, so people the old per-profile check skipped are
      // put back in the Stage 1 queue rather than being lost for good.
      const staleReferralSkips = this.people.filter((person) => person.phase !== 'invite'
        && person.result === 'skipped'
        && /Not an active employee - Skipped/i.test(person.error || ''));
      if (staleReferralSkips.length) {
        for (const person of staleReferralSkips) {
          person.action = '';
          person.result = '';
          person.error = '';
          person.at = null;
          person.eligible = true;
          person.employerVerified = true;
          person.company = person.company || this.config.company;
          if (!['replied', 'seen', 'unseen', 'never_messaged'].includes(person.stage)) {
            person.stage = 'never_messaged';
          }
        }
        this.save();
        this.log(`🔁 ${staleReferralSkips.length} ${staleReferralSkips.length === 1 ? 'connection' : 'connections'} skipped by the old per-profile check are back in the Stage 1 queue for ${this.config.company}.`, 'info');
      }

      // Stage 6 no longer verifies employment on each profile, so skips recorded
      // by that old check are stale. Put those people back in the invite queue
      // instead of leaving the campaign stuck at "0 invites, everyone skipped".
      const staleInviteSkips = this.people.filter((person) => person.action === 'invite'
        && person.result === 'skipped'
        && /Not an active employee - Skipped/i.test(person.error || ''));
      if (staleInviteSkips.length) {
        for (const person of staleInviteSkips) {
          person.action = '';
          person.result = '';
          person.error = '';
          person.at = null;
          person.stage = 'not_connected';
        }
        this.save();
        this.log(`🔁 ${staleInviteSkips.length} people skipped by the old per-profile check are back in the invite queue.`, 'info');
      }

      // Re-validate saved records on resume as current employment can change.
      await this.verifyPendingPeople();

      // Duplicate guard must survive a resume, not only a fresh discovery.
      this.loadPreviousCampaignMessages();

      // STAGE 1 — company-wise referral messages, one target for the company.
      await this.runStage1();
      if (this.shouldStop) return this.markStopped();
      // A skip-stage click that landed just as Stage 1 was finishing still
      // means "move past the current stage", never skip the final stage.
      if (this.skipStageRequested && !this.stage2Done) {
        const storedStage = campaignStore.get(this.campaignId)?.stage || this.currentStage;
        if (storedStage === 'stage_alumni') this.finishSkippedAlumniStage();
        else this.finishSkippedStage1();
      }
      await this.markPendingSkipped();
      if (this.shouldStop) return this.markStopped();

      // STAGE 1.5 — search same-college alumni at the company and send
      // personalised connection notes before Stage 2 starts. If no alumni are
      // found, Stage 2 starts directly.
      if (!this.shouldStop) {
        await this.runAlumniStage();
      }
      if (this.shouldStop) return this.markStopped();
      if (this.skipStageRequested && !this.stage2Done) {
        const storedStage = campaignStore.get(this.campaignId)?.stage || this.currentStage;
        if (storedStage === 'stage_alumni') this.finishSkippedAlumniStage();
      }

      // STAGE 2 — the existing role-wise connection-request automation. It runs
      // however Stage 1 ended: full target, partial target, or no connections.
      if (!this.shouldStop) {
        await this.runInviteStage();
      }
      if (this.shouldStop) return this.markStopped();

      const stats = this.statsPatch();
      if (this.needsAttention) {
        this.setStatus('needs_attention', {
          stage: this.currentStage || 'discovery',
          error: this.attentionReason || 'LinkedIn needs your input before the campaign can continue.',
          finishedAt: null,
        });
        this.log(`🛑 Campaign paused: ${this.attentionReason}`, 'error');
      } else if (this.shouldStop) {
        this.markStopped();
      } else if (stats.failed > 0 && stats.messagesSent + stats.invitesSent > 0) {
        this.setStatus('partially_completed', {
          finishedAt: new Date().toISOString(),
          error: `${stats.failed} ${stats.failed === 1 ? 'action' : 'actions'} could not be completed. Everything else finished.`,
        });
        this.log(`⚠️ Campaign partially completed — ${stats.messagesSent} referral messages, ${stats.invitesSent} connection requests, ${stats.failed} failed.`, 'warning');
      } else if (stats.failed > 0) {
        this.setStatus('failed', {
          finishedAt: new Date().toISOString(),
          error: `All ${stats.failed} actions failed. Check your LinkedIn session and resume.`,
        });
      } else {
        const alumniFragment = stats.alumniSent ? ` · Alumni: ${stats.alumniSent} same-college requests` : '';
        this.setStatus('completed', {
          finishedAt: new Date().toISOString(),
          stage: 'done',
          lastActivity: `Campaign completed — Stage 1: ${stats.messagesSent} referral messages${alumniFragment} · Stage 2: ${stats.invitesSent} connection requests.`,
        });
        this.log(`🎉 Campaign completed — ${stats.messagesSent} referral messages, ${stats.alumniSent || 0} alumni requests, ${stats.invitesSent} connection requests, ${stats.skipped} skipped.`, 'success');
      }
    } catch (err) {
      if (this.shouldStop) {
        this.markStopped();
      } else if (err.needsAttention) {
        if (isTransientReadError(err.message) && !this.hasAnyProgress()) {
          // A browser/tab glitch before any person was found or contacted is
          // retryable, not something to park forever on "Needs attention".
          this.setStatus('stopped', {
            stage: this.currentStage || 'discovery',
            error: '',
            errorStage: '',
            lastActivity: 'LinkedIn browser interrupted the search before any outreach started. Start the job again to retry.',
            finishedAt: null,
          });
          this.log(`⚠️ LinkedIn browser interrupted the search — this empty attempt was archived instead of sticking on screen: ${err.message}`, 'warning');
        } else {
          this.setStatus('needs_attention', {
            stage: this.currentStage || 'discovery',
            errorStage: this.currentStage || 'discovery',
            error: err.message,
          });
          this.log(`🛑 Needs attention: ${err.message}`, 'error');
        }
      } else {
        this.setStatus('failed', {
          stage: this.currentStage || 'discovery',
          errorStage: this.currentStage || 'discovery',
          error: err.message || 'Campaign failed.',
          finishedAt: new Date().toISOString(),
        });
        this.log(`❌ Campaign failed: ${err.message}`, 'error');
      }
    } finally {
      this.isRunning = false;
      await this.closeBrowser();
      this.emit('update', campaignStore.get(this.campaignId));
    }
  }
}
