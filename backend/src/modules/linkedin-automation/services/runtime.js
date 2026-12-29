/**
 * LinkedIn Automation runtime state and orchestration.
 *
 * Owns the process-level singletons (LinkedIn session manager, campaign
 * store, live view, running engines and log buffer) that used to live inline
 * in server.js. server.js configures the WebSocket server once and then uses
 * the exported helpers for its socket handshake and graceful shutdown.
 */
import { db, setConnectionsOwner, setLegacyConnectionsOwner } from '../../../shared/services/db.js';
import { isBrowserAlive } from '../../../shared/services/chrome-profile.js';
import { configureRealtime, broadcast, broadcastToUser } from '../../../shared/services/realtime.js';
import { LinkedInBotEngine } from './bot-engine.js';
import { LinkedInTrackerEngine, setLiveSearchSessionDir } from './tracker-engine.js';
import { LinkedInSessionManager } from './session-manager.js';
import { ReferralCampaignEngine } from './referral-campaign-engine.js';
import { campaignStore, setLegacyCampaignOwner, isSessionAttentionCampaign } from './campaign-store.js';
import { LiveView } from './live-view.js';

export { broadcast, broadcastToUser };

export function configureLinkedInRuntime({ wss } = {}) {
  configureRealtime({ wss });
}

export const sessionManager = new LinkedInSessionManager();

/** Mutable runtime state shared by the LinkedIn routes. */
export const runtime = {
  activeBotInstance: null,
  activeTrackerInstance: null,
  activeCampaignEngine: null,
  currentStatus: 'idle', // 'idle', 'running', 'syncing', 'requires_login', 'completed', 'stopped'
  logBuffer: [],
  currentProgress: {
    stats: { sent: 0, skipped: 0, failed: 0, totalTarget: 0 },
    currentRole: '',
    currentRoleSent: 0,
    targetPerRole: 10,
    totalRoles: 0,
  },
};

export const liveView = new LiveView();
liveView.watch((info) => {
  if (!info?.campaignId) return;
  const campaign = campaignStore.get(info.campaignId);
  if (!campaign) return;
  broadcastToUser(campaignStore.ownerOf(campaign), 'live_frame', info);
});

// The Chrome profile can only be owned by one process at a time. Every
// automation engine (campaign, status sync, legacy bot) may hold it, so live
// reads and replies must borrow whichever browser is already open instead of
// launching a second Chrome.
export function liveBrowserForReuse() {
  for (const engine of [runtime.activeCampaignEngine, runtime.activeTrackerInstance, runtime.activeBotInstance]) {
    if (engine && engine.isRunning && isBrowserAlive(engine.browser)) {
      return engine.browser;
    }
  }
  return null;
}

export function liveProfileOwner() {
  return [runtime.activeCampaignEngine, runtime.activeTrackerInstance, runtime.activeBotInstance]
    .find((engine) => engine && engine.isRunning) || null;
}

export function activeAutomationBrowser() {
  return (runtime.activeTrackerInstance && runtime.activeTrackerInstance.browser)
    ? runtime.activeTrackerInstance.browser
    : (runtime.activeBotInstance && runtime.activeBotInstance.browser)
      ? runtime.activeBotInstance.browser
      : null;
}

// A running referral campaign is the real source of truth for the dashboard's
// "Current run" card. `currentProgress` is only written by the legacy
// single-stage bot, so the multi-stage campaign engine (activeCampaignEngine)
// would otherwise leave the card stuck on "No campaign in progress". Build an
// equivalent legacy-shaped snapshot from the campaign's own stats.
export function campaignProgressSnapshot() {
  const engine = runtime.activeCampaignEngine;
  if (!engine || !engine.isRunning) return null;
  const campaign = campaignStore.get(engine.campaignId);
  if (!campaign) return null;
  const stats = campaign.stats || {};
  const config = campaign.config || engine.config || {};
  const stage = campaign.stage || engine.currentStage || '';
  const roles = Array.isArray(config.roles) ? config.roles.filter(Boolean) : [];
  return {
    stats: {
      sent: Number(stats.processed) || 0,
      skipped: Number(stats.skipped) || 0,
      failed: Number(stats.failed) || 0,
      totalTarget: Number(stats.totalEligible) || 0,
      messagesSent: Number(stats.messagesSent) || 0,
      invitesSent: Number(stats.invitesSent) || 0,
    },
    currentRole: stage === 'stage2_invites' ? (campaign.role || '') : '',
    currentRoleSent: Number(stats.invitesSent) || 0,
    targetPerRole: Number(config.perRole) || 0,
    totalRoles: roles.length,
    stage,
    company: campaign.company || '',
    roleName: campaign.role || '',
  };
}

export function liveStatusSnapshot() {
  const snapshot = campaignProgressSnapshot();
  if (!snapshot) return { status: runtime.currentStatus, progress: runtime.currentProgress };
  const campaign = campaignStore.get(runtime.activeCampaignEngine.campaignId);
  return { status: campaign?.status || 'running', progress: snapshot };
}

export function broadcastConnections(userId = db.currentOwner()) {
  const owner = userId || '';
  broadcastToUser(owner, 'connections_updated', {
    connections: db.getAllConnections({ userId: owner }),
    analytics: db.getAnalytics('all', owner),
  });
}

export function broadcastCampaign(campaign) {
  if (!campaign) return;
  // Only the account that started the campaign sees it.
  broadcastToUser(campaignStore.ownerOf(campaign), 'campaign_update', campaign);
}

export function pushLog(logObj) {
  runtime.logBuffer.push(logObj);
  if (runtime.logBuffer.length > 500) runtime.logBuffer.shift();
  broadcast('log', logObj);
}

export function healCampaignsAfterReconnect(userId) {
  if (!userId) return;
  for (const campaign of campaignStore.list(userId)) {
    if (!isSessionAttentionCampaign(campaign)) continue;
    const updated = campaignStore.update(campaign.id, {
      status: 'paused',
      error: '',
      errorStage: '',
      lastActivity: 'LinkedIn reconnected. Resume the campaign to continue.',
    });
    if (updated) broadcastCampaign(updated);
  }
}

sessionManager.on('account_change', ({ userId, account }) => {
  broadcast('linkedin_account', { userId, account });
  if (account.connected) {
    pushLog({
      timestamp: new Date().toLocaleTimeString('en-IN', { hour12: true }),
      message: `✅ LinkedIn account connected: ${account.memberName || 'LinkedIn Member'} (${account.method === 'li_at' ? 'li_at cookie sync' : 'login window'})`,
      level: 'success',
    });
    healCampaignsAfterReconnect(userId);
  }
});

export function attachCampaignEngine(engine) {
  // Everything the engine records (connections, messages) belongs to the
  // account that started this campaign.
  setConnectionsOwner(engine.config?.userId || '');
  engine.on('log', (entry) => pushLog(entry));
  engine.on('update', (campaign) => {
    broadcastCampaign(campaign);
    const status = String(campaign?.status || '');
    if (['needs_attention', 'completed', 'partially_completed', 'failed', 'stopped'].includes(status)) {
      // Parked/finished campaigns have no live browser; drop cached frames so
      // they can never be served under a "not running" state.
      liveView.forget(engine.campaignId).catch(() => {});
    }
  });
  // A campaign run that reaches the signed-in LinkedIn feed is a real session
  // verification: refresh the account so the UI does not keep old timestamps.
  engine.on('session_ok', ({ at } = {}) => {
    const id = engine.config?.userId;
    if (!id) return;
    const account = sessionManager.getAccount(id);
    if (!account?.connected) return;
    sessionManager.saveAccount(id, {
      ...account,
      status: 'connected',
      lastVerified: at || new Date().toISOString(),
    });
  });
  // LinkedIn rejected the saved session during a run. Only a *confirmed* logout
  // may disconnect the account: a challenge page means the session is still
  // valid and the user just has to clear a verification step. Treating a
  // challenge as a logout is what made "Reconnect" appear to do nothing —
  // the user signed in again, the stored session was fine all along, and the
  // next run was marked expired again by the same false signal.
  engine.on('session_expired', ({ reason } = {}) => {
    const id = engine.config?.userId;
    if (!id) return;
    const account = sessionManager.getAccount(id);
    if (!account?.connected) return;
    if (reason !== 'logged_out') {
      pushLog({
        timestamp: new Date().toLocaleTimeString('en-IN', { hour12: true }),
        message: '⚠️ LinkedIn asked for a verification check. Your saved session was kept — open LinkedIn, complete the check, then resume.',
        level: 'warning',
      });
      return;
    }
    sessionManager.saveAccount(id, {
      ...account,
      connected: false,
      status: 'expired',
      expiredAt: new Date().toISOString(),
    });
  });
  engine.on('status_change', ({ status, error }) => {
    if (status === 'requires_login' && engine.campaignId) {
      campaignStore.update(engine.campaignId, {
        status: 'needs_attention',
        error: error || 'LinkedIn asked for a sign-in during the campaign. Reconnect and resume.',
      });
    }
  });
  return engine;
}

export async function stopBackgroundTracker() {
  if (!runtime.activeTrackerInstance) return;
  const tracker = runtime.activeTrackerInstance;
  if (tracker.isRunning || tracker.browser) {
    try { await tracker.stop(); } catch { }
  }
  if (runtime.activeTrackerInstance === tracker) runtime.activeTrackerInstance = null;
}

export async function releaseLinkedInProfileForCampaign() {
  const tracker = runtime.activeTrackerInstance;
  if (!tracker || (!tracker.isRunning && !tracker.browser)) return;
  pushLog({
    timestamp: new Date().toLocaleTimeString('en-IN', { hour12: true }),
    message: 'Pausing the background LinkedIn status sync so the referral campaign can use the saved Chrome profile.',
    level: 'info',
  });
  await stopBackgroundTracker();
}

export async function triggerStatusSync(isAuto = false) {
  const { activeTrackerInstance, activeCampaignEngine, activeBotInstance } = runtime;
  if (activeTrackerInstance && activeTrackerInstance.isRunning) {
    if (!isAuto) throw new Error('Background status tracker is already running!');
    return false;
  }

  // The background tracker must not launch or borrow LinkedIn traffic while a
  // referral campaign owns the profile: it was racing the campaign browser and
  // could leave the campaign with a closed tab. A manual sync still may reuse
  // the live campaign browser once it is up.
  if (isAuto && activeCampaignEngine && activeCampaignEngine.isRunning) {
    return false;
  }

  // A live referral campaign owns the Chrome profile. Reusing its browser keeps
  // the profile lock free; launching a second Chrome would fail the launch.
  const campaignBrowser = (activeCampaignEngine && activeCampaignEngine.isRunning && isBrowserAlive(activeCampaignEngine.browser))
    ? activeCampaignEngine.browser
    : null;
  if (activeCampaignEngine && activeCampaignEngine.isRunning && !campaignBrowser) {
    if (isAuto) return false;
    throw new Error('The referral campaign is still starting its browser. Wait a moment and try again.');
  }

  const botBrowser = (activeBotInstance && activeBotInstance.isRunning && isBrowserAlive(activeBotInstance.browser))
    ? activeBotInstance.browser
    : null;
  if (activeBotInstance && activeBotInstance.isRunning && !botBrowser) {
    if (isAuto) return false;
    throw new Error('The connection-request campaign is still starting its browser. Wait a moment and try again.');
  }

  const existingBrowser = campaignBrowser || botBrowser;

  // Resolve the connected account first: without it the tracker would create a
  // fresh legacy profile with no LinkedIn cookies and hit a login wall even
  // though the user's saved session is perfectly valid.
  const activeUserId = sessionManager.resolveActiveUser();
  if (activeUserId) {
    // Connections written by this sync belong to this account only.
    setConnectionsOwner(activeUserId);
    setLiveSearchSessionDir(sessionManager.getSessionDir(activeUserId));
  }
  const activeSessionDir = activeUserId ? sessionManager.getSessionDir(activeUserId) : null;
  const tracker = new LinkedInTrackerEngine({
    headless: true,
    existingBrowser,
    sessionDir: activeSessionDir || undefined,
  });
  runtime.activeTrackerInstance = tracker;

  tracker.on('log', (logObj) => {
    pushLog(logObj);
  });

  // A successful background check is a real verification: keep the
  // "Verified" timestamp honest instead of letting it go stale forever.
  tracker.on('session_ok', ({ at }) => {
    if (!activeUserId) return;
    const account = sessionManager.getAccount(activeUserId);
    if (!account.connected) return;
    // A sync that reached the signed-in feed proves the session works again, so
    // a "needs sign-in" flag left from an earlier check must not stick.
    sessionManager.saveAccount(activeUserId, {
      ...account,
      status: 'connected',
      lastVerified: at || new Date().toISOString(),
    });
  });

  tracker.on('status_change', ({ status, error }) => {
    // A background (automatic) sync must never turn a healthy connected account
    // into "Login required" in the UI. The saved profile is left untouched; the
    // user is only nudged if they run a sync manually or verify the session.
    const accountStillConnected = activeUserId ? sessionManager.getAccount(activeUserId).connected : false;
    if (isAuto && status === 'requires_login' && accountStillConnected) {
      pushLog({
        timestamp: new Date().toLocaleTimeString('en-IN', { hour12: true }),
        message: '⚠️ Background sync paused: LinkedIn asked for a sign-in while checking invites. Your saved session was not changed — use "Verify session" if this repeats.',
        level: 'warning',
      });
      // Never leave the page stuck on "Syncing" after an abandoned auto-sync.
      if (!runtime.activeBotInstance || !runtime.activeBotInstance.isRunning) {
        runtime.currentStatus = 'idle';
        broadcast('status_change', { status: 'idle' });
      }
      broadcastConnections(activeUserId);
      return;
    }

    // Only update main status pill to syncing if campaign is not active
    if (!runtime.activeBotInstance || !runtime.activeBotInstance.isRunning) {
      runtime.currentStatus = status;
      broadcast('status_change', { status, error });
    }
    broadcastConnections(activeUserId);
  });

  pushLog({
    timestamp: new Date().toLocaleTimeString('en-IN', { hour12: true }),
    message: isAuto ? '⏰ Periodic 24/7 Background Status Sync Triggered (2-Hour Interval)...' : '🔍 Background Status Sync Initiated...',
    level: 'info',
  });

  tracker.startSync().catch((err) => {
    pushLog({ timestamp: new Date().toLocaleTimeString('en-IN', { hour12: true }), message: `Tracker Sync Error: ${err.message}`, level: 'error' });
    if (!runtime.activeBotInstance || !runtime.activeBotInstance.isRunning) {
      runtime.currentStatus = 'idle';
      broadcast('status_change', { status: 'idle', error: err.message });
    }
  });

  return true;
}

// Auto 24/7 Background Status Tracker (Runs every 15 Minutes automatically).
// AUTO_SYNC_ENABLED=false keeps automated tests and scripts from starting a
// browser check in the background.
export function startLinkedInAutoSync() {
  const autoSyncEnabled = String(process.env.AUTO_SYNC_ENABLED || 'true').toLowerCase() !== 'false';
  const AUTO_SYNC_INTERVAL_MS = 15 * 60 * 1000;
  if (!autoSyncEnabled) return;
  setInterval(() => {
    console.log('⏰ Triggering 24/7 periodic background status check...');
    triggerStatusSync(true).catch(() => { });
  }, AUTO_SYNC_INTERVAL_MS);
  // Trigger initial background sync 15s after boot
  setTimeout(() => {
    console.log('🚀 Triggering initial startup background status check...');
    triggerStatusSync(true).catch(() => { });
  }, 15000);
}

export function legacyBackfillOwner() {
  // Connections and campaigns were stored install-wide before per-account
  // storage. Those records are handed to the one account that was connected at
  // that time, so its history is kept and every other account starts empty.
  const campaignCounts = new Map();
  for (const campaign of campaignStore.list()) {
    const id = String(campaign.userId || '').trim();
    if (!id || !id.startsWith('usr_')) continue;
    campaignCounts.set(id, (campaignCounts.get(id) || 0) + 1);
  }
  let legacyOwner = [...campaignCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([id]) => id)[0] || '';
  if (!legacyOwner) {
    const connected = sessionManager.listAccounts().filter((account) => account.connected && account.userId);
    connected.sort((a, b) => new Date(b.lastVerified || b.connectedAt || 0) - new Date(a.lastVerified || a.connectedAt || 0));
    legacyOwner = connected[0]?.userId || '';
  }
  return legacyOwner;
}

export { setLegacyConnectionsOwner, setLegacyCampaignOwner, setConnectionsOwner, LinkedInBotEngine, ReferralCampaignEngine };
