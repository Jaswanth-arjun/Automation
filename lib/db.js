import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { isMongoActive, ConnectionModel } from './mongodb.js';

// Every tracked connection belongs to the account whose LinkedIn session sent
// the invite. Before per-account storage the file was install-wide, so those old
// records are handed to the single account that owned the install at that time
// (legacyOwnerId). A second signed-in account starts with an empty list.
let legacyOwnerId = '';
let activeOwnerId = '';

/** The account a running campaign / tracker is writing for. */
export function setConnectionsOwner(userId) {
  activeOwnerId = String(userId || '');
}

/**
 * The account that owns the records written before per-account storage.
 * With `backfill`, those records are stamped once so later reads need no guess.
 */
export function setLegacyConnectionsOwner(userId, { backfill = true } = {}) {
  legacyOwnerId = String(userId || '');
  if (!legacyOwnerId || !backfill) return;
  const list = db.readFile();
  let changed = false;
  for (const item of list) {
    if (!item.ownerUserId) {
      item.ownerUserId = legacyOwnerId;
      changed = true;
    }
  }
  if (changed) db.saveFile(list);
}

function ownerOf(record) {
  return String(record?.ownerUserId || legacyOwnerId || '');
}

function syncConnectionToMongo(conn) {
  if (!isMongoActive() || !conn?.name) return;
  const filter = conn.profileUrl ? { profileUrl: conn.profileUrl } : { name: conn.name };
  ConnectionModel.findOneAndUpdate(
    filter,
    { $set: conn },
    { upsert: true, returnDocument: 'after' }
  ).catch((err) => console.error('MongoDB sync connection error:', err.message));
}

export function extractCompanyName(str) {
  if (!str) return 'Unknown';
  let s = str.trim();
  if (s.startsWith('http://') || s.startsWith('https://')) {
    const linkedinMatch = s.match(/\/company\/([^/\?]+)/i);
    if (linkedinMatch && linkedinMatch[1]) {
      s = linkedinMatch[1];
    } else {
      try {
        const parsedUrl = new URL(s);
        const pathSegments = parsedUrl.pathname.split('/').filter(Boolean);
        const ignoreWords = new Set(['jobs', 'job', 'careers', 'people', 'about', 'index', 'view', 'apply', 'v']);

        let foundSegment = '';
        for (const seg of pathSegments) {
          if (/^\d+$/.test(seg) || ignoreWords.has(seg.toLowerCase())) continue;
          foundSegment = seg;
          break;
        }

        if (foundSegment) {
          s = foundSegment;
        } else {
          const hostParts = parsedUrl.hostname.replace(/^www\./, '').split('.');
          s = hostParts[0] || s;
        }
      } catch {
        const parts = s.replace(/\/$/, '').split('/');
        s = parts[parts.length - 1] || parts[parts.length - 2] || s;
      }
    }
  }
  return s
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (char) => char.toUpperCase())
    .trim();
}

class ConnectionDatabase {
  constructor() {
    this.dataDir = join(process.cwd(), 'data');
    this.dbFile = join(this.dataDir, 'connections.json');
    this.init();
  }

  init() {
    if (!existsSync(this.dataDir)) {
      mkdirSync(this.dataDir, { recursive: true });
    }
    if (!existsSync(this.dbFile)) {
      this.saveFile([]);
    } else {
      // Auto sanitize existing records in file
      const raw = this.readFile();
      let changed = false;
      const sanitized = raw.map((item) => {
        const cleanComp = extractCompanyName(item.company);
        if (cleanComp !== item.company) {
          changed = true;
          return { ...item, company: cleanComp };
        }
        return item;
      });
      if (changed) {
        this.saveFile(sanitized);
      }
    }
  }

  readFile() {
    try {
      const content = readFileSync(this.dbFile, 'utf-8');
      const list = JSON.parse(content || '[]');
      return list.map((item) => ({
        ...item,
        company: extractCompanyName(item.company),
      }));
    } catch {
      return [];
    }
  }

  saveFile(records) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        writeFileSync(this.dbFile, JSON.stringify(records, null, 2), 'utf-8');
        return;
      } catch (err) {
        if (attempt === 2) {
          console.error('Error saving connections database:', err);
        } else {
          // Micro delay to wait out concurrent file lock on Windows
          const until = Date.now() + 40;
          while (Date.now() < until) {}
        }
      }
    }
  }

  saveConnection(record) {
    const list = this.readFile();
    const urlKey = (record.url || record.profileUrl || '').split('?')[0].replace(/\/$/, '').toLowerCase();
    const existingIndex = list.findIndex((item) => {
      const itemKey = (item.url || item.profileUrl || '').split('?')[0].replace(/\/$/, '').toLowerCase();
      return (urlKey && itemKey === urlKey) || (item.name && item.name.toLowerCase() === (record.name || '').toLowerCase());
    });

    const nowIso = new Date().toISOString();
    const cleanCompany = extractCompanyName(record.company);

    const newRecord = {
      id: urlKey || `conn_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
      name: record.name || 'LinkedIn User',
      company: cleanCompany,
      role: record.role || 'Outreach',
      profileUrl: record.url || record.profileUrl || '',
      headline: record.headline || '',
      note: record.note || '',
      sentDate: record.sentDate || nowIso,
      timestamp: record.timestamp || new Date().toLocaleTimeString('en-IN', { hour12: true }),
      status: record.status || 'pending', // 'pending' | 'accepted' | 'seen' | 'replied' | 'declined'
      lastChecked: nowIso,
      replyText: record.replyText || '',
      // Job application context so Job Tracker attaches the sent request to
      // the right job entry instead of relying on company name alone.
      jobId: String(record.jobRecordId || record.jobId || '').trim(),
      jobRecordId: String(record.jobRecordId || '').trim(),
      jobUrl: record.jobUrl || '',
      jobTitle: record.jobTitle || '',
      jobCompany: record.jobCompany || '',
      campaignId: record.campaignId || '',
      ownerUserId: record.ownerUserId || activeOwnerId || legacyOwnerId || '',
    };

    if (existingIndex >= 0) {
      list[existingIndex] = { ...list[existingIndex], ...newRecord };
    } else {
      list.push(newRecord);
    }

    this.saveFile(list);
    syncConnectionToMongo(newRecord);
    return newRecord;
  }

  updateConnectionStatus(identifier, newStatus, extraData = {}, ownerUserId) {
    const list = this.readFile();
    const cleanId = (identifier || '').split('?')[0].replace(/\/$/, '').toLowerCase();
    const ownerScope = ownerUserId === undefined ? null : String(ownerUserId || '');
    let updated = null;

    const newList = list.map((item) => {
      const itemUrl = (item.profileUrl || item.url || '').split('?')[0].replace(/\/$/, '').toLowerCase();
      if (ownerScope !== null && ownerOf(item) !== ownerScope) return item;
      const match = (cleanId && itemUrl === cleanId) || (item.name && item.name.toLowerCase() === cleanId);

      if (match) {
        updated = {
          ...item,
          company: extractCompanyName(item.company),
          status: newStatus,
          lastChecked: new Date().toISOString(),
          ...extraData,
        };
        return updated;
      }
      return item;
    });

    if (updated) {
      this.saveFile(newList);
      syncConnectionToMongo(updated);
    }
    return updated;
  }

  getAllConnections(filter = {}) {
    let list = this.readFile();

    // Passing a userId scopes the read to that account. Leaving it out keeps the
    // old install-wide behaviour for internal engines.
    if (filter.userId !== undefined && filter.userId !== null) {
      const owner = String(filter.userId);
      list = list.filter((item) => ownerOf(item) === owner);
    }

    if (filter.company && filter.company !== 'all') {
      const targetCompany = filter.company.toLowerCase().trim();
      list = list.filter((item) => (item.company || '').toLowerCase().includes(targetCompany));
    }

    if (filter.status && filter.status !== 'all') {
      list = list.filter((item) => item.status === filter.status);
    }

    if (filter.search) {
      const query = filter.search.toLowerCase().trim();
      list = list.filter((item) =>
        (item.name || '').toLowerCase().includes(query) ||
        (item.headline || '').toLowerCase().includes(query) ||
        (item.role || '').toLowerCase().includes(query)
      );
    }

    // Sort newest sent first
    return list.sort((a, b) => new Date(b.sentDate || 0) - new Date(a.sentDate || 0));
  }

  getAnalytics(companyFilter = 'all', userId) {
    const filter = { company: companyFilter };
    if (userId !== undefined && userId !== null) filter.userId = userId;
    const list = this.getAllConnections(filter);

    let sent = list.length;
    let accepted = 0;
    let seen = 0; // Viewed the note, invite still pending
    let replied = 0; // Replied
    let pending = 0;
    let declined = 0;

    const companiesSet = new Set();
    const companyStatsMap = {};

    list.forEach((item) => {
      const comp = extractCompanyName(item.company) || 'Unknown';
      companiesSet.add(comp);

      if (!companyStatsMap[comp]) {
        companyStatsMap[comp] = { company: comp, sent: 0, accepted: 0, seen: 0, replied: 0, pending: 0, declined: 0 };
      }
      companyStatsMap[comp].sent++;

      if (item.status === 'accepted') {
        accepted++;
        companyStatsMap[comp].accepted++;
      } else if (item.status === 'seen') {
        seen++;
        companyStatsMap[comp].seen++;
      } else if (item.status === 'replied') {
        replied++;
        companyStatsMap[comp].replied++;
      } else if (item.status === 'declined') {
        declined++;
        companyStatsMap[comp].declined++;
      } else {
        pending++;
        companyStatsMap[comp].pending++;
      }
    });

    // Statuses are mutually exclusive buckets. "replied" implies the invite
    // was accepted, so an accepted connection is accepted + replied.
    const engaged = accepted + seen + replied; // any signal after the invite
    const connected = accepted + replied;
    const acceptanceRate = sent > 0 ? Math.round((connected / sent) * 100) : 0;
    const engagementRate = sent > 0 ? Math.round((engaged / sent) * 100) : 0;
    const responseRate = sent > 0 ? Math.round((replied / sent) * 100) : 0;

    return {
      totalSent: sent,
      accepted,
      seen,
      replied,
      pending,
      declined,
      engaged,
      connected,
      acceptanceRate,
      engagementRate,
      responseRate,
      companies: Array.from(companiesSet).sort(),
      byCompany: companyStatsMap,
    };
  }
}

export const db = new ConnectionDatabase();

/** The account whose data is currently being written (campaign, tracker). */
db.currentOwner = () => activeOwnerId || legacyOwnerId || '';
