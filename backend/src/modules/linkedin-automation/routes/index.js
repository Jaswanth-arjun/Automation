/**
 * LinkedIn Automation API routes.
 *
 * Extracted from server.js: account connection, status sync, legacy
 * connection-request bot, live conversation, and persistent multi-stage
 * referral campaigns.
 */
import fs from 'fs';
import path from 'path';
import { db, setConnectionsOwner } from '../../../shared/services/db.js';
import { resolveUser, accessFromRequest, consumeFeature, upgradePayload } from '../../billing/services/entitlements.js';
import { FEATURE_KEYS } from '../../billing/services/plans.js';
import { readJobs, normalizeJobLinkKey } from '../../jobs/services/jobs-store.js';
import { companyDomainFromJob, registrableDomain } from '../../../shared/services/company-domain.js';
import { discoverOfficialLinkedInCompany } from '../../../shared/services/company-linkedin-discovery.js';
import { cleanCompanyName, cleanRoleTitle, roleFilterKeyword } from '../../../../../landing-page/src/lib/jobIdentity.js';
import { cleanCollegeName } from '../../../shared/services/alumni.js';
import { linkedInUserId, linkedInUserIdOrReject } from '../../../shared/utils/requestIdentity.js';
import { campaignStore, isStaleUnfinishedCampaign } from '../services/campaign-store.js';
import { LinkedInBotEngine } from '../services/bot-engine.js';
import { setLiveSearchSessionDir, readLinkedInThread, sendLinkedInMessage } from '../services/tracker-engine.js';
import { ReferralCampaignEngine } from '../services/referral-campaign-engine.js';
import {
  sessionManager,
  runtime,
  liveView,
  pushLog,
  broadcast,
  broadcastToUser,
  broadcastConnections,
  broadcastCampaign,
  liveBrowserForReuse,
  liveProfileOwner,
  liveStatusSnapshot,
  attachCampaignEngine,
  stopBackgroundTracker,
  releaseLinkedInProfileForCampaign,
  triggerStatusSync,
} from '../services/runtime.js';

/**
 * A saved thread can hold each message twice (a row plus its inner body node),
 * and those copies are already on disk for every user who read one. Collapse
 * them on the way out so a repaired conversation shows each line once.
 */
function dedupeLinkedInThread(messages) {
  const clockOf = (value) => {
    const match = String(value || '').match(/(\d{1,2}):(\d{2})\s*([ap]m)?/i);
    return match ? `${match[1]}:${match[2]}${match[3] ? match[3].toLowerCase() : ''}` : '';
  };
  const unique = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    const text = String(message?.text || '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const duplicate = unique.some((entry) => entry.direction === message.direction
      && String(entry.text || '').replace(/\s+/g, ' ').trim() === text
      && (entry.at === message.at || !entry.at || !message.at || clockOf(entry.at) === clockOf(message.at)));
    if (!duplicate) unique.push(message);
  }
  return unique;
}

// Company/role matching has to survive encoding noise (– vs —, curly quotes,
// stray punctuation), otherwise the same job starts a second campaign and
// messages the same people twice.
function campaignKey(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/[\u2018\u2019\u201c\u201d]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

// Campaign counts accept 0 (that stage is turned off) and fall back to the
// default only when the value is missing or not a number.
function clampCampaignCount(value, fallback) {
  const parsed = parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(40, Math.max(0, parsed));
}

function sameCampaignTarget(a, b) {
  const left = campaignKey(a);
  const right = campaignKey(b);
  return Boolean(left && right && left === right);
}

/**
 * A step line turned into a plain caption: emoji, bullets and arrows are
 * dropped, so the mirror reads like a sentence ("Searching people at Edmo for
 * Software Engineer") instead of a log prefix.
 */
function readableCaption(text) {
  return String(text || '')
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{20E3}]/gu, ' ')
    .replace(/[\u2190-\u21FF\u25A0-\u25FF]/g, ' ')
    .replace(/^[\s•·\-–—:]+/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

function liveEngineFor(campaignId) {
  const engine = runtime.activeCampaignEngine;
  if (!engine || !campaignId) return null;
  if (engine.campaignId !== campaignId) return null;
  return engine;
}

function liveIdleReason(campaign) {
  const status = String(campaign?.status || '');
  if (status === 'paused') return 'Campaign is paused. Resume it to keep watching the automation browser.';
  if (status === 'needs_attention') return 'Automation needs your attention. Resume or start the campaign again to continue watching the browser.';
  if (status === 'completed' || status === 'partially_completed') return 'Campaign finished. The automation browser is closed.';
  if (status === 'failed') return 'Campaign failed. The automation browser is closed.';
  if (status === 'stopped') return 'Campaign stopped. The automation browser is closed.';
  return 'No automation is running for this campaign.';
}

// A campaign belongs to the account that started it. Another account reads a
// 404, exactly as if the campaign did not exist.
function ownedCampaign(req, res) {
  const campaign = campaignStore.get(req.params.id);
  if (!campaign) return null;
  const owner = linkedInUserId(req, req.query.userId);
  if (campaignStore.ownerOf(campaign) !== owner) return null;
  return campaign;
}

export function registerLinkedInRoutes(app) {
  // ─── Live LinkedIn conversation ─────────────────────────────

  /**
   * Live LinkedIn conversation with one contact (read from the user's own account).
   */
  app.post('/api/linkedin/thread', async (req, res) => {
    try {
      const { personName, profileUrl, refresh = false } = req.body || {};
      const name = String(personName || '').trim();
      if (!name) return res.status(400).json({ error: 'A contact name is required.' });

      const userId = sessionManager.resolveActiveUser();
      if (!userId) {
        return res.status(400).json({ error: 'Connect your LinkedIn account first, then try again.' });
      }
      setLiveSearchSessionDir(sessionManager.getSessionDir(userId));

      const cacheDir = path.join(sessionManager.sessionsRoot, String(userId).replace(/[^a-z0-9_-]/gi, '_'));
      const cacheFile = path.join(cacheDir, 'linkedin-threads.json');
      const cacheKey = String(profileUrl || name).split('?')[0].replace(/\/$/, '').toLowerCase();
      const readCache = () => {
        try {
          const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
          return cache && typeof cache === 'object' ? cache : {};
        } catch { return {}; }
      };
      const cache = readCache();
      const cachedThread = cache[cacheKey];
      if (cachedThread && !refresh) {
        return res.json({ messages: dedupeLinkedInThread(cachedThread.messages), cached: true, syncedAt: cachedThread.syncedAt });
      }

      // Whichever engine already owns the Chrome profile must hand over its
      // browser. Launching a second Chrome on the same profile fails with a
      // locked-profile error, and a stale reference dies mid-read.
      const existingBrowser = liveBrowserForReuse();
      if (!existingBrowser && liveProfileOwner()) {
        return res.status(409).json({
          error: 'LinkedIn is busy with a running sync. Wait for it to finish, or stop it, then try again.',
        });
      }

      const result = await readLinkedInThread(name, existingBrowser, String(profileUrl || ''));
      if (result.code === 'no_thread') {
        return res.json({ messages: dedupeLinkedInThread(cachedThread?.messages), cached: Boolean(cachedThread), noThread: !cachedThread, notice: result.error });
      }
      if (result.error) {
        if (cachedThread) return res.json({ messages: dedupeLinkedInThread(cachedThread.messages), cached: true, refreshError: result.error });
        return res.status(502).json({ error: result.error });
      }
      const byId = new Map();
      for (const message of [...(cachedThread?.messages || []), ...(result.messages || [])]) {
        const key = message.id || `${message.at || ''}|${message.direction || ''}|${message.text || message.body || ''}`;
        byId.set(key, message);
      }
      const messages = dedupeLinkedInThread([...byId.values()]).sort((a, b) => new Date(a.at || 0) - new Date(b.at || 0));
      fs.mkdirSync(cacheDir, { recursive: true });
      cache[cacheKey] = { personName: name, profileUrl: String(profileUrl || ''), messages, syncedAt: new Date().toISOString() };
      fs.writeFileSync(cacheFile, JSON.stringify(cache, null, 2), 'utf8');
      res.json({ messages, cached: false, syncedAt: cache[cacheKey].syncedAt });
    } catch (err) {
      // Puppeteer transport text ("Attempted to use detached Frame …") means the
      // tab went away mid-read, not that anything is broken for the user.
      const raw = String(err?.message || '').trim();
      const transport = /protocol error|detached|target closed|session closed|execution context|browser has disconnected|page has been closed/i.test(raw);
      res.status(500).json({
        error: transport
          ? 'LinkedIn closed the tab while the conversation was loading. Nothing was lost — tap Refresh to load the full thread.'
          : (raw || 'Could not read the LinkedIn conversation.'),
      });
    }
  });

  /**
   * Send a reply from the user's own LinkedIn account.
   */
  app.post('/api/linkedin/send-message', async (req, res) => {
    try {
      const { personName, message, profileUrl } = req.body || {};
      const name = String(personName || '').trim();
      const body = String(message || '').trim();
      if (!name) return res.status(400).json({ error: 'A contact name is required.' });
      if (!body) return res.status(400).json({ error: 'Write a message before sending.' });

      const userId = sessionManager.resolveActiveUser();
      if (!userId) {
        return res.status(400).json({ error: 'Connect your LinkedIn account first, then try again.' });
      }
      setLiveSearchSessionDir(sessionManager.getSessionDir(userId));

      const existingBrowser = liveBrowserForReuse();
      if (!existingBrowser && liveProfileOwner()) {
        return res.status(409).json({ error: 'LinkedIn is busy with a running sync. Wait for it to finish, then send this reply.' });
      }

      const result = await sendLinkedInMessage(name, body, existingBrowser, String(profileUrl || ''));
      if (!result.ok) return res.status(502).json({ error: result.error || 'LinkedIn did not accept the message.', uncertain: Boolean(result.uncertain) });
      res.json({ ok: true, sent: result.sent, warning: result.warning || '' });
    } catch (err) {
      res.status(500).json({ error: err.message || 'Could not send the LinkedIn message.' });
    }
  });

  // ─── Status, connections & analytics ────────────────────────

  app.get('/api/status', (req, res) => {
    const live = liveStatusSnapshot();
    const campaignStats = runtime.activeCampaignEngine && runtime.activeCampaignEngine.isRunning
      ? (campaignStore.get(runtime.activeCampaignEngine.campaignId)?.stats || null)
      : null;
    const ownerId = linkedInUserId(req, req.query.userId);
    res.json({
      status: live.status,
      progress: live.progress,
      stats: campaignStats || (runtime.activeBotInstance ? runtime.activeBotInstance.stats : { sent: 0, skipped: 0, failed: 0, totalTarget: 0 }),
      campaign: campaignStore.findActive(ownerId),
      analytics: db.getAnalytics('all', ownerId),
    });
  });

  app.get('/api/connections', (req, res) => {
    const ownerId = linkedInUserId(req, req.query.userId);
    if (!ownerId) return res.json([]);
    const filter = {
      company: req.query.company || 'all',
      status: req.query.status || 'all',
      search: req.query.search || '',
      userId: ownerId,
    };
    res.json(db.getAllConnections(filter));
  });

  app.get('/api/analytics', (req, res) => {
    const ownerId = linkedInUserId(req, req.query.userId);
    const company = req.query.company || 'all';
    res.json(db.getAnalytics(company, ownerId));
  });

  // ─── Per-User LinkedIn Account Connect API ──────────────────
  // User clicks "Connect" in the dashboard → LinkedIn login window opens →
  // they log in with THEIR OWN LinkedIn account (2FA supported) → session saved
  // under sessions/<userId>/.chrome-data and used by all future campaigns.

  app.get('/api/linkedin-account', (req, res) => {
    const userId = linkedInUserId(req, req.query.userId);
    // No account means no session. Reading a shared profile here is what showed
    // one user's LinkedIn name on another user's dashboard.
    if (!userId) return res.json({ userId: '', connected: false, status: 'signed_out' });
    res.json(sessionManager.getAccount(userId));
  });

  // Method 1: one-click LinkedIn login window
  app.post('/api/linkedin/connect', async (req, res) => {
    const userId = linkedInUserIdOrReject(req, (req.body || {}).userId, res);
    if (!userId) return;

    if (runtime.activeBotInstance && runtime.activeBotInstance.isRunning) {
      return res.status(400).json({ error: 'Stop the running campaign before connecting a new LinkedIn account.' });
    }
    if (runtime.activeCampaignEngine && runtime.activeCampaignEngine.isRunning) {
      return res.status(400).json({ error: 'Stop the running referral campaign before connecting a new LinkedIn account.' });
    }

    try {
      await stopBackgroundTracker();
      const result = await sessionManager.startLoginFlow(userId);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.get('/api/linkedin/login-frame', async (req, res) => {
    const userId = linkedInUserId(req, req.query.userId);
    if (!userId) return res.status(400).end();
    const frame = await sessionManager.getLoginFrame(userId);
    if (!frame.ok || !frame.buffer) return res.status(204).end();
    res.setHeader('Content-Type', 'image/jpeg');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.send(frame.buffer);
  });

  app.post('/api/linkedin/login-input', async (req, res) => {
    const { kind, x, y, text, key } = req.body || {};
    const userId = linkedInUserIdOrReject(req, (req.body || {}).userId, res);
    if (!userId) return;
    try {
      const result = await sessionManager.sendLoginInput(userId, { kind, x, y, text, key });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // Method 2: li_at cookie sync (industry-standard method used by Waalaxy/Expandi)
  app.post('/api/linkedin/connect-cookie', async (req, res) => {
    const { liAt, freshLogin } = req.body || {};
    const userId = linkedInUserIdOrReject(req, (req.body || {}).userId, res);
    if (!userId) return;
    if (!liAt) return res.status(400).json({ error: 'li_at cookie value is required' });

    if (runtime.activeBotInstance && runtime.activeBotInstance.isRunning) {
      return res.status(400).json({ error: 'Stop the running campaign before connecting a new LinkedIn account.' });
    }
    if (runtime.activeCampaignEngine && runtime.activeCampaignEngine.isRunning) {
      return res.status(400).json({ error: 'Stop the running referral campaign before connecting a new LinkedIn account.' });
    }

    try {
      await stopBackgroundTracker();
      const result = await sessionManager.connectWithCookie(userId, liAt, { freshLogin: freshLogin === true });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/linkedin/disconnect', async (req, res) => {
    const userId = linkedInUserIdOrReject(req, (req.body || {}).userId, res);
    if (!userId) return;

    if (runtime.activeBotInstance && runtime.activeBotInstance.isRunning) {
      return res.status(400).json({ error: 'Stop the running campaign before disconnecting LinkedIn.' });
    }
    if (runtime.activeCampaignEngine && runtime.activeCampaignEngine.isRunning) {
      return res.status(400).json({ error: 'Stop the running referral campaign before disconnecting LinkedIn.' });
    }

    try {
      await stopBackgroundTracker();
      const result = await sessionManager.disconnect(userId);
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.post('/api/linkedin/verify', async (req, res) => {
    const userId = linkedInUserIdOrReject(req, (req.body || {}).userId, res);
    if (!userId) return;

    if (runtime.activeBotInstance && runtime.activeBotInstance.isRunning) {
      return res.status(400).json({ error: 'Campaign is running — session lock active. Verify after it finishes.' });
    }
    if (runtime.activeCampaignEngine && runtime.activeCampaignEngine.isRunning) {
      return res.status(400).json({ error: 'Referral campaign is running — session lock active. Verify after it finishes.' });
    }

    try {
      await stopBackgroundTracker();
      const result = await sessionManager.verifySession(userId);
      res.json({ ...sessionManager.getAccount(userId), verification: result });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // ─── Background status sync ─────────────────────────────────

  app.post('/api/sync-status', async (req, res) => {
    try {
      const userId = linkedInUserId(req, (req.body || {}).userId) || null;
      if (userId) {
        const account = sessionManager.getAccount(userId);
        if (account.connected) {
          sessionManager.setActiveUser(userId);
          setLiveSearchSessionDir(sessionManager.getSessionDir(userId));
        }
      }
      await triggerStatusSync(false);
      res.json({ message: 'Background Connection Status Sync started...' });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.get('/api/logs', (req, res) => {
    res.json(runtime.logBuffer);
  });

  // ─── Legacy single-stage connection-request campaign ────────

  app.post('/api/start', async (req, res) => {
    if (runtime.activeBotInstance && runtime.activeBotInstance.isRunning) {
      return res.status(400).json({ error: 'Automation is already running!' });
    }

    const rawConfig = req.body || {};
    // The run uses the signed-in account's own LinkedIn profile.
    const userId = linkedInUserId(req, rawConfig.userId) || null;
    if (!userId) {
      return res.status(401).json({
        error: 'Sign in to your own account before starting a campaign.',
        code: 'auth_required',
      });
    }

    // Per-user session resolution
    {
      const account = sessionManager.getAccount(userId);
      if (!account.connected) {
        return res.status(400).json({ error: 'Connect your LinkedIn account first (Connected Accounts → Connect).' });
      }
      if (sessionManager.isLoginPending(userId)) {
        return res.status(400).json({ error: 'Complete or cancel the pending LinkedIn login window first.' });
      }
      sessionManager.setActiveUser(userId);
      setConnectionsOwner(userId);
      setLiveSearchSessionDir(sessionManager.getSessionDir(userId));
      rawConfig.sessionDir = sessionManager.getSessionDir(userId);
      rawConfig.accountName = account.memberName;
    }

    // Reset buffers
    runtime.logBuffer.length = 0;
    runtime.currentProgress = {
      stats: { sent: 0, skipped: 0, failed: 0, totalTarget: 0 },
      currentRole: '',
      currentRoleSent: 0,
      targetPerRole: parseInt(rawConfig.connectionsPerFilter, 10) || 10,
      totalRoles: Array.isArray(rawConfig.roles) ? rawConfig.roles.length : 5,
    };

    const bot = new LinkedInBotEngine(rawConfig);
    runtime.activeBotInstance = bot;

    if (rawConfig.accountName) {
      pushLog({
        timestamp: new Date().toLocaleTimeString('en-IN', { hour12: true }),
        message: `👤 Using connected LinkedIn account: ${rawConfig.accountName}`,
        level: 'info',
      });
    }

    bot.on('log', (logObj) => {
      pushLog(logObj);
    });

    bot.on('progress', (progressData) => {
      runtime.currentProgress = progressData;
      broadcast('progress', progressData);
    });

    bot.on('sent', (sentRecord) => {
      broadcast('sent', sentRecord);
      broadcastConnections(runtime.activeBotInstance?.config?.userId || '');
    });

    bot.on('status_change', ({ status, error }) => {
      runtime.currentStatus = status;
      broadcast('status_change', { status, error });
    });

    // Never expose server-side credentials to the browser (the original config
    // includes geminiApiKey from process.env). Keep every other field unchanged.
    const clientConfig = { ...bot.config };
    if (clientConfig.geminiApiKey) clientConfig.geminiApiKey = '***';
    res.json({ message: 'Automation starting...', config: clientConfig });

    bot.start().catch((err) => {
      pushLog({ timestamp: new Date().toLocaleTimeString(), message: `Fatal: ${err.message}`, level: 'error' });
      runtime.currentStatus = 'stopped';
      broadcast('status_change', { status: 'stopped', error: err.message });
    });
  });

  app.post('/api/stop', async (req, res) => {
    if (runtime.activeBotInstance && runtime.activeBotInstance.isRunning) {
      await runtime.activeBotInstance.stop();
    }
    if (runtime.activeTrackerInstance && runtime.activeTrackerInstance.isRunning) {
      await runtime.activeTrackerInstance.stop();
    }

    runtime.currentStatus = 'stopped';
    broadcast('status_change', { status: 'stopped' });
    res.json({ message: 'Stop signal sent successfully.' });
  });

  // ─── Persistent multi-stage referral campaign ───────────────
  // One campaign record lives in data/campaigns.json and drives BOTH the
  // LinkedIn Automation card and the Job Tracker banner. Execution runs in the
  // backend engine, so navigation never stops a campaign.

  // ─── Watch Automation: live view of the running browser ───
  // The dashboard mirrors the page the campaign engine is working in, so the run
  // is visible end to end instead of only as log lines. Frames are produced on
  // request only — when nobody is watching, nothing is captured.

  app.get('/api/campaigns/:id/live', async (req, res) => {
    try {
      const campaign = campaignStore.get(req.params.id);
      const owner = linkedInUserId(req, req.query.userId);
      if (campaign && campaignStore.ownerOf(campaign) !== owner) {
        return res.status(404).json({ available: false, reason: 'Campaign not found.' });
      }
      const engine = liveEngineFor(req.params.id);
      // A campaign waiting for attention (or finished) has no live browser. Do
      // not report "starting up or between stages" for it.
      const engineRunning = Boolean(engine && engine.isRunning);
      const snapshot = engineRunning ? await liveView.snapshot(engine) : null;
      if (!engineRunning && campaign?.id) liveView.forget(campaign.id).catch(() => {});
      const step = engine && engine.currentStep ? engine.currentStep : null;
      const caption = readableCaption(step?.message || campaign?.lastActivity || '');
      const status = (campaign && campaign.status) || '';
      res.set('Cache-Control', 'no-store');
      res.json({
        available: Boolean(snapshot && snapshot.available),
        reason: (snapshot && snapshot.reason) || (engineRunning ? '' : liveIdleReason(campaign)),
        url: (snapshot && snapshot.url) || '',
        title: (snapshot && snapshot.title) || '',
        at: (snapshot && snapshot.at) || 0,
        frameId: (snapshot && snapshot.frameId) || 0,
        running: engineRunning,
        syncing: Boolean(snapshot && snapshot.syncing),
        streaming: Boolean(snapshot && snapshot.streaming),
        // What the agent is doing right now, in readable words.
        caption,
        captionLevel: (step && step.level) || 'info',
        captionAt: (step && step.at) || 0,
        status,
      });
    } catch (err) {
      res.status(500).json({ available: false, reason: err.message || 'Live view failed.' });
    }
  });

  app.get('/api/campaigns/:id/live/frame', async (req, res) => {
    try {
      // Loaded as an <img>, so the session token arrives as ?token=.
      const owner = linkedInUserId(req, req.query.userId);
      const frameCampaign = campaignStore.get(req.params.id);
      if (frameCampaign && campaignStore.ownerOf(frameCampaign) !== owner) {
        return res.status(404).json({ available: false, reason: 'Campaign not found.' });
      }
      const engine = liveEngineFor(req.params.id);
      const engineRunning = Boolean(engine && engine.isRunning);
      const snapshot = engineRunning ? await liveView.snapshot(engine) : null;
      // Every frame URL has its own cache-buster (`t=`). Allow the browser to
      // reuse that exact URL for the visible image right after the hidden
      // preloader fetched it, so the swap never waits on a second request.
      res.set('Cache-Control', 'private, max-age=30');
      if (!snapshot || !snapshot.jpeg) {
        res.set('Cache-Control', 'no-store');
        res.status(404).json({ available: false, reason: (snapshot && snapshot.reason) || 'No automation is running for this campaign.' });
        return;
      }
      res.type('image/jpeg').send(snapshot.jpeg);
    } catch (err) {
      res.status(500).json({ available: false, reason: err.message || 'Live frame failed.' });
    }
  });

  app.get('/api/campaigns', (req, res) => {
    // Stopped campaigns keep their saved progress for a later resume, but they are
    // not history the dashboard should keep showing.
    const owner = linkedInUserId(req, req.query.userId);
    const campaigns = campaignStore.list(owner).filter((campaign) => (
      campaign.status !== 'stopped' && !isStaleUnfinishedCampaign(campaign)
    ));
    res.json({ campaigns, active: campaignStore.findActive(owner) });
  });

  app.get('/api/campaigns/active', (req, res) => {
    const owner = linkedInUserId(req, req.query.userId);
    const active = campaignStore.findActive(owner);
    res.json({ active, running: Boolean(runtime.activeCampaignEngine && runtime.activeCampaignEngine.isRunning) });
  });

  app.get('/api/campaigns/:id', (req, res) => {
    const campaign = ownedCampaign(req, res);
    if (!campaign) return res.status(404).json({ error: 'Campaign not found.' });
    res.json({ campaign, running: Boolean(runtime.activeCampaignEngine && runtime.activeCampaignEngine.isRunning && runtime.activeCampaignEngine.campaignId === campaign.id) });
  });

  app.post('/api/campaigns', async (req, res) => {
    try {
      const { userId, company: rawCompany, role: rawRole, roles: rawRoles, perRole, referralTarget, sendInvites, useAINotes, connectionNote, userProfile, watch, jobId, jobRecordId, jobUrl, jobTitle, jobCompany, companyWebsite: bodyCompanyWebsite, companyDomain: bodyCompanyDomain, collegeName: rawCollegeName } = req.body || {};
      const collegeName = cleanCollegeName(rawCollegeName || '');
      // A saved form or job posting can carry a brand tagline ("Deloitte | India
      // Offices of the US") or a requisition code ("USI - EH27 - GTO- ...").
      // Store and search with the real employer and clean role keyword.
      const company = cleanCompanyName(rawCompany);
      const role = cleanRoleTitle(rawRole);
      const roles = Array.isArray(rawRoles)
        ? [...new Set(rawRoles.map(roleFilterKeyword).filter(Boolean))]
        : rawRoles;
      // Watch Automation mirrors the run into the dashboard, so a visible Chrome
      // window is never needed. The browser always runs headless: a second window
      // that fights the dashboard for focus only made the screen glitch.
      const watchLive = watch === true;
      if (!company || !String(company).trim()) {
        return res.status(400).json({ error: 'A target company is required.' });
      }
      if (!role || !String(role).trim()) {
        return res.status(400).json({ error: 'A target job role is required.' });
      }
      if (runtime.activeCampaignEngine && runtime.activeCampaignEngine.isRunning) {
        // Pressing Start again with the same company + role is not a new campaign:
        // hand back the running one so both pages attach to the same record.
        const existing = campaignStore.get(runtime.activeCampaignEngine.campaignId);
        const same = existing
          && sameCampaignTarget(existing.company, company)
          && sameCampaignTarget(existing.role, role);
        if (same) {
          return res.json({
            message: 'This campaign is already running — attached to it.',
            campaign: existing,
            reused: true,
          });
        }
        return res.status(400).json({ error: 'A referral campaign is already running. Pause or stop it first.' });
      }
      if (runtime.activeBotInstance && runtime.activeBotInstance.isRunning) {
        return res.status(400).json({ error: 'The connection-request campaign is running. Stop it before starting a referral campaign.' });
      }

      // LinkedIn referral campaign entitlements: campaign count per month,
      // requests per campaign, and the monthly request budget.
      {
        const { user, access } = accessFromRequest(req);
        if (access.planId !== 'legacy') {
          const roleCount = Array.isArray(roles) && roles.length ? roles.length : 1;
          const perRoleCount = Math.max(0, Number(perRole) || 0);
          const requested = roleCount * perRoleCount;
          const perCampaignCap = access.campaignRequests;

          if (perCampaignCap !== Infinity && requested > perCampaignCap) {
            return res.status(402).json({
              error: `The Free plan allows ${perCampaignCap} referral requests per campaign. Reduce the roles/requests, or upgrade to Pro for up to 100 a week.`,
              code: 'UPGRADE_REQUIRED',
              feature: 'linkedin_request',
              limit: perCampaignCap,
              used: requested,
              plan: access.planId,
            });
          }

          const campaignGuard = consumeFeature(user, FEATURE_KEYS.LINKEDIN_CAMPAIGN, 1, access);
          if (!campaignGuard.ok) {
            return res.status(402).json(upgradePayload(campaignGuard, access));
          }
          const requestGuard = consumeFeature(user, FEATURE_KEYS.LINKEDIN_REQUEST, requested, access);
          if (!requestGuard.ok) {
            return res.status(402).json(upgradePayload(requestGuard, access));
          }
        }
      }

      await releaseLinkedInProfileForCampaign();

      // A paused or recovery-paused campaign for the exact same company + role is
      // the same job: resume it instead of starting a duplicate that would message
      // the same people twice.
      // The employer's own website, read from the posted job. Two companies can
      // share a name, so the campaign only uses a LinkedIn company page that lists
      // this website.
      const savedJobs = readJobs();
      const jobLinkKey = jobUrl ? normalizeJobLinkKey(jobUrl) : '';
      const jobRecord = (jobRecordId ? savedJobs.find((item) => item.id === jobRecordId) : null)
        || (jobLinkKey ? savedJobs.find((item) => normalizeJobLinkKey(item.applyLink) === jobLinkKey || normalizeJobLinkKey(item.sourceUrl) === jobLinkKey) : null)
        || (jobId ? savedJobs.find((item) => item.id === jobId) : null)
        || null;
      // Even when the saved job record is missing (a job applied from a local
      // snapshot), the posting link can still identify the employer's own site
      // (e.g. jobsearch.harman.com). Job-board/ATS hosts are ignored by the helper.
      const companyDomain = companyDomainFromJob(jobRecord)
        || companyDomainFromJob({ applyLink: jobUrl, sourceUrl: jobUrl, companyWebsite: bodyCompanyWebsite, companyDomain: bodyCompanyDomain })
        || registrableDomain(bodyCompanyWebsite)
        || registrableDomain(bodyCompanyDomain);
      const companyWebsite = String(jobRecord?.companyWebsite || bodyCompanyWebsite || (companyDomain ? `https://${companyDomain}` : '')).trim();

      // Job Tracker context: the saved job record id + posting URL/title/company
      // saved on every LinkedIn connection request this campaign sends.
      const trackerJobId = String(jobRecord?.id || jobRecordId || '').trim();
      const trackerJobUrl = String(jobUrl || jobRecord?.applyLink || jobRecord?.url || jobRecord?.sourceUrl || '').trim();
      const trackerJobTitle = String(jobTitle || jobRecord?.title || role || '').trim();
      const trackerJobCompany = cleanCompanyName(jobCompany || jobRecord?.company || company) || company;

      // Best-effort cached discovery of the official LinkedIn company page and
      // redirected canonical website (e.g. ritual.global -> ritual.net) so
      // duplicate-named companies are disambiguated before LinkedIn automation runs.
      let linkedinDiscovery = null;
      let discoveredWebsite = '';
      if ((trackerJobUrl || companyWebsite) && !String(company).includes('linkedin.com/company/')) {
        try {
          const discovered = await discoverOfficialLinkedInCompany({
            jobUrl: trackerJobUrl,
            companyName: trackerJobCompany,
            companyWebsite,
            description: String(jobRecord?.description || '').slice(0, 2000),
            useCache: true,
            timeoutMs: 8000,
          });
          if (discovered?.company_website) {
            discoveredWebsite = discovered.company_website;
          }
          if (discovered?.linkedin_company_url && discovered.verification_status === 'verified') {
            linkedinDiscovery = discovered;
          }
        } catch { /* non-fatal: fall back to live LinkedIn resolution */ }
      }
      const effectiveCompanyDomain = registrableDomain(discoveredWebsite) || companyDomain;
      const effectiveCompanyWebsite = discoveredWebsite
        || companyWebsite
        || (effectiveCompanyDomain ? `https://${effectiveCompanyDomain}` : '');

      const requesterUser = linkedInUserId(req, userId);
      const resumable = campaignStore.list(requesterUser).find((item) => (
        ['paused', 'stopped', 'needs_attention'].includes(item.status)
        && sameCampaignTarget(item.company, company)
        && sameCampaignTarget(item.role, role)
      ));
      if (resumable) {
        // The resumed run must use the signed-in account's own Chrome profile.
        // A campaign saved before per-account sessions had an empty sessionDir
        // and opened an empty profile, which looked like an expired session.
        const resumeAccount = requesterUser ? sessionManager.getAccount(requesterUser) : null;
        if (!resumeAccount?.connected) {
          return res.status(400).json({ error: 'Connect your LinkedIn account first (Connected Accounts → Connect).' });
        }
        sessionManager.setActiveUser(requesterUser);
        setConnectionsOwner(requesterUser);
        const resumeSessionDir = sessionManager.getSessionDir(requesterUser);
        setLiveSearchSessionDir(resumeSessionDir);
        const resumed = campaignStore.update(resumable.id, {
          status: 'queued',
          error: '',
          errorStage: '',
          lastActivity: 'Resuming the existing campaign for this job…',
          config: {
            ...(resumable.config || {}),
            companyDomain: effectiveCompanyDomain || resumable.config?.companyDomain || '',
            companyWebsite: effectiveCompanyWebsite || resumable.config?.companyWebsite || '',
            ...(linkedinDiscovery?.linkedin_company_url ? {
              linkedinCompanyUrl: linkedinDiscovery.linkedin_company_url,
              linkedinVerification: {
                confidence_score: linkedinDiscovery.confidence_score,
                verification_status: linkedinDiscovery.verification_status,
                evidence: linkedinDiscovery.evidence,
                verified_at: linkedinDiscovery.verified_at,
              },
            } : {}),
            collegeName: collegeName || resumable.config?.collegeName || '',
            ...(trackerJobId ? { jobRecordId: trackerJobId } : {}),
            ...(trackerJobUrl ? { jobUrl: trackerJobUrl } : {}),
            ...(trackerJobTitle ? { jobTitle: trackerJobTitle } : {}),
            ...(trackerJobCompany ? { jobCompany: trackerJobCompany } : {}),
            // People already found for this campaign were picked from a company
            // page nobody checked against the employer website. Hold them back so
            // they are not messaged; the confirmed page is re-searched instead.
            companyDomainWasUnconfirmed: Boolean(companyDomain) && !resumable.config?.companyDomain,
            sessionDir: resumeSessionDir,
            headless: true,
            watch: watchLive || resumable.config?.watch === true,
          },
        });
        liveView.forget(resumed.id).catch(() => {});
        if (runtime.activeCampaignEngine && runtime.activeCampaignEngine.campaignId !== resumed.id) {
          liveView.forget(runtime.activeCampaignEngine.campaignId).catch(() => {});
        }
        runtime.activeCampaignEngine = attachCampaignEngine(new ReferralCampaignEngine(resumed));
        broadcastCampaign(resumed);
        runtime.activeCampaignEngine.start().catch((err) => {
          pushLog({ timestamp: new Date().toLocaleTimeString('en-IN', { hour12: true }), message: `Campaign error: ${err.message}`, level: 'error' });
        });
        return res.json({
          message: 'Resumed the existing campaign for this job instead of starting a duplicate.',
          campaign: resumed,
          reused: true,
        });
      }

      // The campaign always runs inside the signed-in account's own profile.
      const ownerUserId = linkedInUserId(req, userId) || null;
      if (!ownerUserId) {
        return res.status(401).json({
          error: 'Sign in to your own account before starting a campaign.',
          code: 'auth_required',
        });
      }

      let sessionDir = '';
      {
        const account = sessionManager.getAccount(ownerUserId);
        if (!account.connected) {
          return res.status(400).json({ error: 'Connect your LinkedIn account first (Connected Accounts → Connect).' });
        }
        if (sessionManager.isLoginPending(ownerUserId)) {
          return res.status(400).json({ error: 'Complete or cancel the pending LinkedIn login window first.' });
        }
        sessionManager.setActiveUser(ownerUserId);
        setConnectionsOwner(ownerUserId);
        sessionDir = sessionManager.getSessionDir(ownerUserId);
        setLiveSearchSessionDir(sessionDir);
      }

      const campaign = campaignStore.create({
        name: `${company} · ${role} referral campaign`,
        company: String(company).trim(),
        role: String(role).trim(),
        userId: ownerUserId,
        config: {
          roles: Array.isArray(roles) ? roles.filter(Boolean) : [],
          // Stage 2 quota: one independent count per job role. 0 disables Stage 2.
          perRole: clampCampaignCount(perRole, 10),
          // Stage 1 quota: one company-wide referral-message count. Kept separate
          // from perRole — neither stage reads or adjusts the other's target.
          // 0 disables Stage 1.
          referralTarget: clampCampaignCount(referralTarget, 5),
          // Employer website from the job posting (canonicalized after redirects);
          // the invite bot uses it to pick the right LinkedIn company page among
          // same-named companies.
          companyDomain: effectiveCompanyDomain,
          companyWebsite: effectiveCompanyWebsite,
          ...(linkedinDiscovery?.linkedin_company_url ? {
            linkedinCompanyUrl: linkedinDiscovery.linkedin_company_url,
            linkedinVerification: {
              confidence_score: linkedinDiscovery.confidence_score,
              verification_status: linkedinDiscovery.verification_status,
              evidence: linkedinDiscovery.evidence,
              verified_at: linkedinDiscovery.verified_at,
            },
          } : {}),
          // Stage 1.5 college filter chosen by this user. Empty means use the
          // college from the user's own Profile education.
          collegeName,
          sendInvites: sendInvites !== false,
          useAINotes: useAINotes !== false,
          connectionNote: connectionNote || '',
          // Job board id shown in the connection note (e.g. "Job ID: 4512").
          jobId: jobId ? String(jobId) : '',
          // Job application context for Job Tracker.
          jobRecordId: trackerJobId,
          jobUrl: trackerJobUrl,
          jobTitle: trackerJobTitle,
          jobCompany: trackerJobCompany,
          userProfile: userProfile || {},
          sessionDir,
          // Always headless: the dashboard mirror is the only view of the run.
          headless: true,
          watch: watchLive,
        },
      });

      liveView.forget(campaign.id).catch(() => {});
      if (runtime.activeCampaignEngine && runtime.activeCampaignEngine.campaignId !== campaign.id) {
        liveView.forget(runtime.activeCampaignEngine.campaignId).catch(() => {});
      }
      runtime.activeCampaignEngine = attachCampaignEngine(new ReferralCampaignEngine(campaign));
      broadcastCampaign(campaign);
      runtime.activeCampaignEngine.start().catch((err) => {
        pushLog({ timestamp: new Date().toLocaleTimeString('en-IN', { hour12: true }), message: `Campaign error: ${err.message}`, level: 'error' });
      });

      res.json({ message: 'Referral campaign started.', campaign });
    } catch (err) {
      res.status(500).json({ error: err.message || 'Could not start the campaign.' });
    }
  });

  app.post('/api/campaigns/:id/pause', async (req, res) => {
    const campaign = ownedCampaign(req, res);
    if (!campaign) return res.status(404).json({ error: 'Campaign not found.' });
    if (runtime.activeCampaignEngine && runtime.activeCampaignEngine.campaignId === campaign.id) {
      await runtime.activeCampaignEngine.pause();
    } else {
      campaignStore.update(campaign.id, { status: 'paused', lastActivity: 'Paused by user.' });
    }
    const updated = campaignStore.get(campaign.id);
    broadcastCampaign(updated);
    res.json({ campaign: updated });
  });

  app.post('/api/campaigns/:id/resume', async (req, res) => {
    const campaign = ownedCampaign(req, res);
    if (!campaign) return res.status(404).json({ error: 'Campaign not found.' });
    if (['completed'].includes(campaign.status)) {
      return res.status(400).json({ error: 'This campaign already completed. Start a new one instead.' });
    }
    // Resuming never opens a visible Chrome window. Watch Automation shows the
    // run inside the dashboard, so the browser stays headless.
    const watchLive = req.body?.watch === true;
    const hasWatch = typeof req.body?.watch === 'boolean';
    if (runtime.activeCampaignEngine && runtime.activeCampaignEngine.isRunning && runtime.activeCampaignEngine.campaignId === campaign.id) {
      if (runtime.activeCampaignEngine.config) {
        runtime.activeCampaignEngine.config.headless = true;
        if (hasWatch) runtime.activeCampaignEngine.config.watch = watchLive;
      }
      await runtime.activeCampaignEngine.resume();
    } else {
      if (runtime.activeBotInstance && runtime.activeBotInstance.isRunning) {
        return res.status(400).json({ error: 'The connection-request campaign is running. Stop it before resuming.' });
      }
      await releaseLinkedInProfileForCampaign();
      // Always run with the account's current profile, not the one saved when the
      // campaign first started (it can be missing on older campaign records).
      const campaignOwner = campaignStore.ownerOf(campaign);
      const ownerAccount = campaignOwner ? sessionManager.getAccount(campaignOwner) : null;
      if (!ownerAccount?.connected) {
        return res.status(400).json({ error: 'Connect your LinkedIn account first (Connected Accounts → Connect).' });
      }
      if (campaignOwner) {
        sessionManager.setActiveUser(campaignOwner);
        setConnectionsOwner(campaignOwner);
        setLiveSearchSessionDir(sessionManager.getSessionDir(campaignOwner));
      }
      const currentSessionDir = campaignOwner ? sessionManager.getSessionDir(campaignOwner) : '';
      // Backfill Job Tracker context for campaigns saved before it was stored.
      const savedConfig = campaign.config || {};
      const savedJobs = readJobs();
      let linkedJob = null;
      if (savedConfig.jobRecordId) {
        linkedJob = savedJobs.find((item) => String(item?.id) === String(savedConfig.jobRecordId)) || null;
      }
      if (!linkedJob && savedConfig.jobUrl) {
        const key = normalizeJobLinkKey(savedConfig.jobUrl);
        linkedJob = savedJobs.find((item) => normalizeJobLinkKey(item?.applyLink) === key || normalizeJobLinkKey(item?.url) === key) || null;
      }
      if (!linkedJob && savedConfig.jobId) {
        linkedJob = savedJobs.find((item) => String(item?.id) === String(savedConfig.jobId)
          || (item?.applyLink && String(item.applyLink).includes(String(savedConfig.jobId)))) || null;
      }
      const resumeJobId = String(savedConfig.jobRecordId || linkedJob?.id || '').trim();
      const resumeJobUrl = String(savedConfig.jobUrl || linkedJob?.applyLink || linkedJob?.url || linkedJob?.sourceUrl || '').trim();
      const resumeJobTitle = String(savedConfig.jobTitle || linkedJob?.title || campaign.role || '').trim();
      const resumeJobCompany = cleanCompanyName(savedConfig.jobCompany || linkedJob?.company || campaign.company) || campaign.company;
      const resumeCompanyDomain = companyDomainFromJob(linkedJob) || savedConfig.companyDomain || '';
      const resumed = campaignStore.update(campaign.id, {
        status: 'queued',
        error: '',
        errorStage: '',
        lastActivity: 'Resuming from saved progress…',
        config: {
          ...savedConfig,
          jobRecordId: resumeJobId,
          jobUrl: resumeJobUrl,
          jobTitle: resumeJobTitle,
          jobCompany: resumeJobCompany,
          ...(resumeCompanyDomain ? { companyDomain: resumeCompanyDomain } : {}),
          ...(currentSessionDir ? { sessionDir: currentSessionDir } : {}),
          headless: true,
          ...(hasWatch ? { watch: watchLive } : {}),
        },
      });
      liveView.forget(resumed.id).catch(() => {});
      if (runtime.activeCampaignEngine && runtime.activeCampaignEngine.campaignId !== resumed.id) {
        liveView.forget(runtime.activeCampaignEngine.campaignId).catch(() => {});
      }
      runtime.activeCampaignEngine = attachCampaignEngine(new ReferralCampaignEngine(resumed));
      broadcastCampaign(resumed);
      runtime.activeCampaignEngine.start().catch((err) => {
        pushLog({ timestamp: new Date().toLocaleTimeString('en-IN', { hour12: true }), message: `Campaign error: ${err.message}`, level: 'error' });
      });
    }
    res.json({ campaign: campaignStore.get(campaign.id) });
  });

  // Skip the person currently being processed; the running automation keeps
  // going with the next candidate (works in Stage 1, alumni step and Stage 2).
  app.post('/api/campaigns/:id/skip-user', async (req, res) => {
    const campaign = ownedCampaign(req, res);
    if (!campaign) return res.status(404).json({ error: 'Campaign not found.' });
    const engine = liveEngineFor(campaign.id);
    if (!engine || !engine.isRunning) {
      return res.status(400).json({ error: 'The campaign is not running, so there is no current user to skip.' });
    }
    const result = await engine.skipCurrentUser();
    if (!result?.ok) {
      return res.status(400).json({ error: result?.error || 'Could not skip the current user.' });
    }
    const updated = campaignStore.get(campaign.id);
    broadcastCampaign(updated);
    res.json({ campaign: updated, message: result.message || 'Skipping the current user.' });
  });

  // Finish the current stage early and continue with the next stage. Stage 2
  // is the final stage and can never be skipped.
  app.post('/api/campaigns/:id/skip-stage', async (req, res) => {
    const campaign = ownedCampaign(req, res);
    if (!campaign) return res.status(404).json({ error: 'Campaign not found.' });
    if (
      campaign.stage === 'stage2_invites'
      || campaign.stage === 'done'
      || campaign.stats?.stage2Complete === true
      || ['completed', 'partially_completed', 'failed'].includes(campaign.status)
    ) {
      return res.status(409).json({ error: 'The final stage cannot be skipped.' });
    }
    const engine = liveEngineFor(campaign.id);
    if (!engine || !engine.isRunning) {
      return res.status(400).json({ error: 'The campaign is not running, so there is no stage to skip.' });
    }
    if (engine.currentStage === 'stage2_invites') {
      return res.status(409).json({ error: 'The final stage cannot be skipped.' });
    }
    const result = await engine.skipCurrentStage();
    if (!result?.ok) {
      const status = /final stage/i.test(result?.error || '') ? 409 : 400;
      return res.status(status).json({ error: result?.error || 'Could not skip the current stage.' });
    }
    const updated = campaignStore.get(campaign.id);
    broadcastCampaign(updated);
    res.json({ campaign: updated, message: result.message || 'Skipping the current stage.' });
  });

  app.post('/api/campaigns/:id/stop', async (req, res) => {
    const campaign = ownedCampaign(req, res);
    if (!campaign) return res.status(404).json({ error: 'Campaign not found.' });
    if (runtime.activeCampaignEngine && runtime.activeCampaignEngine.campaignId === campaign.id) {
      await runtime.activeCampaignEngine.stop();
      runtime.activeCampaignEngine = null;
    } else {
      campaignStore.update(campaign.id, { status: 'stopped', lastActivity: 'Stopped by user.' });
    }
    liveView.forget(campaign.id).catch(() => {});
    const updated = campaignStore.get(campaign.id);
    broadcastCampaign(updated);
    res.json({ campaign: updated });
  });
}
