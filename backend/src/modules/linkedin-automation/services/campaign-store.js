import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { isMongoActive, CampaignModel } from '../../../shared/services/mongodb.js';

const DATA_DIR = join(process.cwd(), 'data');
const FILE = join(DATA_DIR, 'campaigns.json');

function syncCampaignToMongo(campaign) {
  if (!isMongoActive() || !campaign?.id) return;
  CampaignModel.findOneAndUpdate(
    { id: campaign.id },
    { $set: campaign },
    { upsert: true, returnDocument: 'after' }
  ).catch((err) => console.error('MongoDB sync campaign error:', err.message));
}

export const CAMPAIGN_STATUSES = [
  'queued',
  'running',
  'paused',
  'stopped',
  'waiting',
  'needs_attention',
  'completed',
  'failed',
  'partially_completed',
];

export const STAGE_ORDER = [
  'replied',
  'seen',
  'unseen',
  'never_messaged',
  'pending_invite',
  'not_connected',
];

export const STAGE_LABELS = {
  replied: 'Connected · Replied before',
  seen: 'Connected · Message seen, no reply',
  unseen: 'Connected · Message not seen',
  never_messaged: 'Connected · Never messaged',
  pending_invite: 'Invite pending · skipped',
  not_connected: 'Not connected · send invite',
};

// Campaigns are owned by the account that started them. Records created before
// per-account storage carry a shared placeholder id ("default-user" …); they
// belong to the account that owned the install back then, never to a new user.
const SHARED_OWNER_IDS = new Set([
  '', 'default', 'default-user', 'anonymous', 'demo-user-1', 'google_oauth_session', 'demo_token',
]);

let legacyOwnerId = '';

export function setLegacyCampaignOwner(userId) {
  legacyOwnerId = String(userId || '');
}

function ownerOf(campaign) {
  const raw = String(campaign?.userId || '').trim();
  if (raw && !SHARED_OWNER_IDS.has(raw.toLowerCase())) return raw;
  return legacyOwnerId;
}

function ensureFile() {
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
  if (!existsSync(FILE)) writeFileSync(FILE, JSON.stringify({ campaigns: [] }, null, 2), 'utf8');
}

function read() {
  ensureFile();
  try {
    const parsed = JSON.parse(readFileSync(FILE, 'utf8') || '{}');
    return Array.isArray(parsed.campaigns) ? parsed : { campaigns: [] };
  } catch {
    return { campaigns: [] };
  }
}

function write(db) {
  ensureFile();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      writeFileSync(FILE, JSON.stringify(db, null, 2), 'utf8');
      return;
    } catch {
      const until = Date.now() + 40;
      while (Date.now() < until) { /* wait out a Windows file lock */ }
    }
  }
}

function emptyStats() {
  return {
    totalEligible: 0,
    processed: 0,
    messagesSent: 0,
    invitesSent: 0,
    skipped: 0,
    failed: 0,
    remaining: 0,
  };
}

// An unfinished campaign that never found or contacted a single person cannot
// be resumed meaningfully. Left active it keeps surfacing an old error card on
// every dashboard load, so after this grace period it is archived as stopped.
const STALE_EMPTY_CAMPAIGN_MS = 30 * 60 * 1000;
const STALE_EMPTY_STATUSES = new Set(['queued', 'waiting', 'paused', 'needs_attention', 'failed']);
const ACTIVE_CAMPAIGN_STATUSES = ['running', 'queued', 'waiting', 'paused', 'needs_attention'];

function campaignHasWork(campaign) {
  if (Array.isArray(campaign?.people) && campaign.people.length > 0) return true;
  const stats = campaign?.stats || {};
  return ['totalEligible', 'processed', 'messagesSent', 'invitesSent', 'skipped', 'failed']
    .some((key) => Number(stats[key] || 0) > 0);
}

export function isStaleUnfinishedCampaign(campaign, now = Date.now()) {
  if (!campaign || !STALE_EMPTY_STATUSES.has(String(campaign.status || ''))) return false;
  if (campaignHasWork(campaign)) return false;
  const when = new Date(campaign.updatedAt || campaign.createdAt || 0).getTime();
  if (!Number.isFinite(when) || when <= 0) return true;
  return now - when >= STALE_EMPTY_CAMPAIGN_MS;
}

// A campaign parked because LinkedIn asked for a sign-in. Only these errors are
// cleared automatically once the account reconnects; a real failure (browser
// lock, no eligible people) must stay visible.
const SESSION_ATTENTION_ERROR = /session has expired|session expired|sign.?in|security check|verification check|reconnect linkedin|requires_login/i;

export function isSessionAttentionCampaign(campaign) {
  if (!campaign) return false;
  if (campaign.status !== 'needs_attention') return false;
  return SESSION_ATTENTION_ERROR.test(String(campaign.error || ''));
}

export const campaignStore = {
  list(userId) {
    const campaigns = read().campaigns.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
    if (userId === undefined || userId === null) return campaigns;
    const owner = String(userId);
    return campaigns.filter((campaign) => ownerOf(campaign) === owner);
  },

  ownerOf(campaign) {
    return ownerOf(campaign);
  },

  // Delete only campaigns that explicitly belong to this account. Legacy rows
  // without an owner are never removed through this path.
  removeByUser(userId) {
    const owner = String(userId || '').trim();
    if (!owner) return 0;
    const db = read();
    const kept = db.campaigns.filter((campaign) => String(campaign?.userId || '').trim() !== owner);
    const removed = db.campaigns.length - kept.length;
    if (removed) {
      db.campaigns = kept;
      write(db);
      if (isMongoActive()) {
        CampaignModel.deleteMany({ userId: owner }).catch((err) => console.error('MongoDB delete campaign error:', err.message));
      }
    }
    return removed;
  },

  get(id) {
    if (!id) return null;
    return read().campaigns.find((item) => item.id === id) || null;
  },

  findActive(userId) {
    return this.list(userId).find((item) => (
      ACTIVE_CAMPAIGN_STATUSES.includes(item.status)
      && !isStaleUnfinishedCampaign(item)
    )) || null;
  },

  create({ name, company, role, userId, totalEligible = 0, config = {} }) {
    const db = read();
    const now = new Date().toISOString();
    const campaign = {
      id: `camp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      name: name || `${company} referral campaign`,
      company,
      role: role || '',
      userId: userId || null,
      status: 'queued',
      stage: 'discovery',
      currentPersonId: null,
      createdAt: now,
      updatedAt: now,
      startedAt: null,
      finishedAt: null,
      lastActivity: '',
      error: '',
      errorStage: '',
      stats: { ...emptyStats(), totalEligible },
      config: config || {},
      people: [],
    };
    db.campaigns.push(campaign);
    write(db);
    syncCampaignToMongo(campaign);
    return campaign;
  },

  update(id, patch) {
    const db = read();
    const index = db.campaigns.findIndex((item) => item.id === id);
    if (index < 0) return null;
    const next = {
      ...db.campaigns[index],
      ...patch,
      stats: patch.stats ? { ...db.campaigns[index].stats, ...patch.stats } : db.campaigns[index].stats,
      updatedAt: new Date().toISOString(),
    };
    db.campaigns[index] = next;
    write(db);
    syncCampaignToMongo(next);
    return next;
  },

  savePeople(id, people, statsPatch = {}) {
    return this.update(id, { people, stats: statsPatch });
  },

  updatePerson(id, personId, patch) {
    const db = read();
    const index = db.campaigns.findIndex((item) => item.id === id);
    if (index < 0) return null;
    const campaign = db.campaigns[index];
    const personIndex = campaign.people.findIndex((item) => item.id === personId);
    if (personIndex < 0) return null;
    campaign.people[personIndex] = {
      ...campaign.people[personIndex],
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    campaign.updatedAt = new Date().toISOString();
    db.campaigns[index] = campaign;
    write(db);
    return campaign.people[personIndex];
  },

  remove(id) {
    const db = read();
    db.campaigns = db.campaigns.filter((item) => item.id !== id);
    write(db);
  },

  /** A campaign that was mid-run when the server stopped is not running any more. */
  reconcileAfterRestart() {
    const db = read();
    let changed = false;
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    db.campaigns = db.campaigns.map((campaign) => {
      // Old failed discovery attempts with zero progress are archived first so
      // they never come back as "Needs attention" on the next login.
      if (isStaleUnfinishedCampaign(campaign, now)) {
        changed = true;
        return {
          ...campaign,
          status: 'stopped',
          finishedAt: campaign.finishedAt || null,
          lastActivity: campaign.lastActivity || 'Archived a stale campaign that never made progress. Start the job again to run it fresh.',
          updatedAt: nowIso,
        };
      }
      if (campaign.status !== 'running' && campaign.status !== 'queued') return campaign;
      changed = true;
      return {
        ...campaign,
        status: 'paused',
        lastActivity: campaign.lastActivity || '',
        error: 'The server restarted while this campaign was running. Resume to continue from where it stopped.',
        updatedAt: nowIso,
      };
    });
    if (changed) write(db);
    return db.campaigns;
  },
};
