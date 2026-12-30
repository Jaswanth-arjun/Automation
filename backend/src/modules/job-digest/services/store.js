import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { graduationYearFrom, resolveGraduationBatch } from '../../../../../landing-page/src/lib/educationYears.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');

export function digestDir() {
  return process.env.JOB_DIGEST_DIR
    ? path.resolve(process.env.JOB_DIGEST_DIR)
    : path.join(ROOT_DIR, 'data', 'digests');
}

const profilesPath = () => path.join(digestDir(), 'profiles.json');
const sendsPath = () => path.join(digestDir(), 'sends.json');
const postedSendsPath = () => path.join(digestDir(), 'posted-sends.json');

function readJson(file, fallback) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const payload = JSON.stringify(value, null, 2);
  const temp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, payload, 'utf8');
    fs.renameSync(temp, file);
  } catch {
    try { fs.unlinkSync(temp); } catch { /* ignore */ }
    fs.writeFileSync(file, payload, 'utf8');
  }
}

/* ------------------------------------------------------------------ */
/* Sanitising                                                          */
/* ------------------------------------------------------------------ */

const DATA_URL_RE = /data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,[a-z0-9+/=]+/gi;

function cleanText(value, max = 500) {
  return String(value ?? '')
    .replace(DATA_URL_RE, ' ')
    .replace(/\u0000/g, '')
    .replace(/[ \t]+/g, ' ')
    .trim()
    .slice(0, max);
}

function cleanUrl(value) {
  const raw = cleanText(value, 500);
  if (!raw) return '';
  try {
    const url = new URL(raw);
    if (!/^https?:$/i.test(url.protocol)) return '';
    return url.toString().slice(0, 500);
  } catch {
    return '';
  }
}

function cleanStringList(value, { max = 80, itemMax = 80 } = {}) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const item of value) {
    const text = cleanText(typeof item === 'string' ? item : item?.name, itemMax);
    const key = text.toLowerCase();
    if (!text || seen.has(key)) continue;
    seen.add(key);
    out.push(text);
    if (out.length >= max) break;
  }
  return out;
}

export function sanitizeResume(resume) {
  if (!resume || typeof resume !== 'object') return null;
  const text = cleanText(resume.text, 80000);
  if (!text) return null;
  return {
    name: cleanText(resume.name || resume.fileName, 160),
    uploadedAt: cleanText(resume.uploadedAt, 60),
    text,
  };
}

/**
 * Keep only the fields the match engine uses. Base64 PDFs, preview data URLs
 * and arbitrary client payloads are dropped before anything is persisted.
 */
export function sanitizeProfile(input) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const links = source.links && typeof source.links === 'object' ? source.links : {};
  const prefs = source.preferences && typeof source.preferences === 'object' ? source.preferences : {};
  const education = Array.isArray(source.education)
    ? source.education.slice(0, 12).map((item) => ({
        institution: cleanText(item?.institution, 160),
        degree: cleanText(item?.degree, 120),
        branch: cleanText(item?.branch || item?.field || item?.specialization, 120),
        graduationYear: cleanText(graduationYearFrom(item?.graduationYear || item?.endYear || item?.year || item?.dates), 20),
        cgpa: cleanText(item?.cgpa || item?.grade || item?.percentage, 30),
      })).filter((item) => item.institution || item.degree || item.branch || item.graduationYear)
    : [];
  const experience = Array.isArray(source.experience)
    ? source.experience.slice(0, 20).map((item) => ({
        title: cleanText(item?.title || item?.role, 140),
        company: cleanText(item?.company, 140),
        duration: cleanText(item?.duration || item?.period, 80),
        description: cleanText(item?.description, 2500),
      })).filter((item) => item.title || item.company || item.description)
    : [];
  const projects = Array.isArray(source.projects)
    ? source.projects.slice(0, 20).map((item) => ({
        title: cleanText(item?.title || item?.name, 140),
        technologies: cleanText(item?.technologies || item?.techStack || item?.tech, 240),
        description: cleanText(item?.description, 2500),
        link: cleanUrl(item?.link || item?.url),
      })).filter((item) => item.title || item.description || item.technologies)
    : [];
  const years = Number(source.yearsOfExperience);
  return {
    fullName: cleanText(source.fullName, 120),
    email: cleanText(source.email, 160).toLowerCase(),
    phone: cleanText(source.phone, 40),
    location: cleanText(source.location, 120),
    batch: resolveGraduationBatch({ batch: source.batch, education }) || cleanText(source.batch, 20),
    summary: cleanText(source.summary || source.bio || source.about, 2500),
    yearsOfExperience: Number.isFinite(years) && years >= 0 && years <= 60 ? years : 0,
    skills: cleanStringList(source.skills, { max: 100, itemMax: 60 }),
    education,
    experience,
    projects,
    links: {
      github: cleanUrl(links.github),
      linkedin: cleanUrl(links.linkedin),
      portfolio: cleanUrl(links.portfolio),
      other: cleanUrl(links.other),
    },
    preferences: {
      roles: cleanStringList(prefs.roles, { max: 20 }),
      locations: cleanStringList(prefs.locations, { max: 20 }),
      jobTypes: cleanStringList(prefs.jobTypes, { max: 10 }),
      minExperience: Number.isFinite(Number(prefs.minExperience)) ? Number(prefs.minExperience) : 0,
    },
  };
}

/* ------------------------------------------------------------------ */
/* Profile store                                                       */
/* ------------------------------------------------------------------ */

export function readDigestProfiles() {
  const raw = readJson(profilesPath(), { version: 1, users: {} });
  return {
    version: 1,
    updatedAt: raw.updatedAt || '',
    users: raw.users && typeof raw.users === 'object' ? raw.users : {},
  };
}

export function getUserDigestProfile(userId) {
  if (!userId) return null;
  const store = readDigestProfiles();
  return store.users[String(userId)] || null;
}

export function saveUserDigestProfile(userId, { email = '', profile = {}, resume = null } = {}) {
  if (!userId) throw new Error('A signed-in user is required.');
  const store = readDigestProfiles();
  const now = new Date().toISOString();
  const cleanResume = sanitizeResume(resume);
  const record = {
    userId: String(userId),
    email: cleanText(email, 160).toLowerCase(),
    profile: sanitizeProfile(profile),
    resume: cleanResume,
    updatedAt: now,
  };
  store.users[String(userId)] = record;
  store.updatedAt = now;
  writeJsonAtomic(profilesPath(), store);
  return record;
}

export function deleteUserDigestProfile(userId) {
  if (!userId) return false;
  const key = String(userId);
  const store = readDigestProfiles();
  let removed = false;
  if (Object.prototype.hasOwnProperty.call(store.users, key)) {
    delete store.users[key];
    store.updatedAt = new Date().toISOString();
    writeJsonAtomic(profilesPath(), store);
    removed = true;
  }
  // Also drop this account's digest send ledger rows.
  try {
    const sends = readDigestSends();
    const next = {};
    for (const [recordKey, record] of Object.entries(sends.records || {})) {
      if (recordKey.startsWith(`${key}|`) || String(record?.userId || '') === key) continue;
      next[recordKey] = record;
    }
    if (Object.keys(next).length !== Object.keys(sends.records || {}).length) {
      writeJsonAtomic(sendsPath(), { ...sends, records: next, updatedAt: new Date().toISOString() });
      removed = true;
    }
  } catch { /* ledger cleanup is best effort */ }
  try {
    const posted = readPostedSends();
    if (Object.prototype.hasOwnProperty.call(posted.records, key)) {
      delete posted.records[key];
      writeJsonAtomic(postedSendsPath(), { ...posted, records: posted.records, updatedAt: new Date().toISOString() });
      removed = true;
    }
  } catch { /* ledger cleanup is best effort */ }
  return removed;
}

/* ------------------------------------------------------------------ */
/* Send ledger (idempotent per user per local day)                     */
/* ------------------------------------------------------------------ */

export function readDigestSends() {
  const raw = readJson(sendsPath(), { version: 1, records: {}, meta: {} });
  return {
    version: 1,
    updatedAt: raw.updatedAt || '',
    records: raw.records && typeof raw.records === 'object' ? raw.records : {},
    meta: raw.meta && typeof raw.meta === 'object' ? raw.meta : {},
  };
}

export function sendRecordKey(userId, dateKey) {
  return `${userId}|${dateKey}`;
}

export function getDigestSendRecord(userId, dateKey) {
  const sends = readDigestSends();
  return sends.records[sendRecordKey(userId, dateKey)] || null;
}

export function markDigestSent(userId, dateKey, details = {}) {
  const sends = readDigestSends();
  const key = sendRecordKey(userId, dateKey);
  const previous = sends.records[key] || {};
  const now = new Date().toISOString();
  const at = details.sentAt || now;
  const record = {
    ...previous,
    userId: String(userId),
    dateKey: String(dateKey),
    email: cleanText(details.email, 160).toLowerCase(),
    timezone: details.timezone || '',
    status: 'sent',
    subject: cleanText(details.subject, 240),
    messageId: cleanText(details.messageId, 240),
    postedTodayCount: Number(details.postedTodayCount) || 0,
    matchedCount: Number(details.matchedCount) || 0,
    batchMatchCount: Number(details.batchMatchCount) || 0,
    strongMatchCount: Number(details.strongMatchCount) || 0,
    topMatches: Array.isArray(details.topMatches) ? details.topMatches.slice(0, 10) : [],
    remainingMatches: Array.isArray(details.remainingMatches) ? details.remainingMatches.slice(0, 30) : [],
    deliveredJobIds: Array.isArray(details.deliveredJobIds)
      ? [...new Set(details.deliveredJobIds.map((id) => String(id)).filter(Boolean))].slice(0, 2000)
      : Array.isArray(previous.deliveredJobIds)
        ? previous.deliveredJobIds
        : [],
    update: Boolean(details.update),
    attempts: (Number(previous.attempts) || 0) + 1,
    sentAt: at,
    lastAttemptAt: at,
    lastError: '',
  };
  sends.records[key] = record;
  sends.updatedAt = now;
  writeJsonAtomic(sendsPath(), sends);
  return record;
}

export function markDigestFailed(userId, dateKey, details = {}) {
  const sends = readDigestSends();
  const key = sendRecordKey(userId, dateKey);
  const previous = sends.records[key] || {};
  const now = new Date().toISOString();
  const at = details.failedAt || now;
  const record = {
    ...previous,
    userId: String(userId),
    dateKey: String(dateKey),
    email: cleanText(details.email, 160).toLowerCase(),
    timezone: details.timezone || '',
    status: 'failed',
    attempts: (Number(previous.attempts) || 0) + 1,
    lastAttemptAt: at,
    lastError: cleanText(details.error, 400),
  };
  sends.records[key] = record;
  sends.updatedAt = now;
  writeJsonAtomic(sendsPath(), sends);
  return record;
}

export function recordDigestRun(summary) {
  const sends = readDigestSends();
  const now = new Date().toISOString();
  sends.meta = {
    ...sends.meta,
    lastRun: {
      at: now,
      dryRun: Boolean(summary.dryRun),
      sent: Number(summary.sent) || 0,
      skipped: Number(summary.skipped) || 0,
      failed: Number(summary.failed) || 0,
      processed: Number(summary.processed) || 0,
      dateKey: summary.dateKey || '',
    },
  };
  sends.updatedAt = now;
  writeJsonAtomic(sendsPath(), sends);
}

/* ------------------------------------------------------------------ */
/* Newly-posted-jobs ledger (3-hourly user-added job links)            */
/* ------------------------------------------------------------------ */

export function readPostedSends() {
  const raw = readJson(postedSendsPath(), { version: 1, records: {}, meta: {} });
  return {
    version: 1,
    updatedAt: raw.updatedAt || '',
    records: raw.records && typeof raw.records === 'object' ? raw.records : {},
    meta: raw.meta && typeof raw.meta === 'object' ? raw.meta : {},
  };
}

export function getPostedSendRecord(userId) {
  if (!userId) return null;
  const sends = readPostedSends();
  return sends.records[String(userId)] || null;
}

export function markPostedSent(userId, details = {}) {
  const sends = readPostedSends();
  const key = String(userId);
  const previous = sends.records[key] || {};
  const now = new Date().toISOString();
  const at = details.sentAt || now;
  const previousDelivered = Array.isArray(previous.deliveredJobIds)
    ? previous.deliveredJobIds.map((id) => String(id))
    : [];
  const newDelivered = Array.isArray(details.deliveredJobIds)
    ? details.deliveredJobIds.map((id) => String(id)).filter(Boolean)
    : [];
  const record = {
    ...previous,
    userId: key,
    email: cleanText(details.email, 160).toLowerCase(),
    timezone: details.timezone || '',
    status: 'sent',
    subject: cleanText(details.subject, 240),
    messageId: cleanText(details.messageId, 240),
    postedCount: Number(details.postedCount) || 0,
    matchedCount: Number(details.matchedCount) || 0,
    batchMatchCount: Number(details.batchMatchCount) || 0,
    strongMatchCount: Number(details.strongMatchCount) || 0,
    topMatchedCount: Number(details.topMatchedCount) || 0,
    topMatches: Array.isArray(details.topMatches) ? details.topMatches.slice(0, 10) : [],
    remainingMatches: Array.isArray(details.remainingMatches) ? details.remainingMatches.slice(0, 30) : [],
    deliveredJobIds: [...new Set([...previousDelivered, ...newDelivered])].slice(-5000),
    windowStart: cleanText(details.windowStart, 40),
    windowEnd: cleanText(details.windowEnd, 40),
    attempts: (Number(previous.attempts) || 0) + 1,
    sentAt: at,
    lastAttemptAt: at,
    lastError: '',
  };
  sends.records[key] = record;
  sends.updatedAt = now;
  writeJsonAtomic(postedSendsPath(), sends);
  return record;
}

export function markPostedFailed(userId, details = {}) {
  const sends = readPostedSends();
  const key = String(userId);
  const previous = sends.records[key] || {};
  const now = new Date().toISOString();
  const at = details.failedAt || now;
  const record = {
    ...previous,
    userId: key,
    email: cleanText(details.email, 160).toLowerCase(),
    timezone: details.timezone || '',
    status: 'failed',
    attempts: (Number(previous.attempts) || 0) + 1,
    lastAttemptAt: at,
    lastError: cleanText(details.error, 400),
  };
  sends.records[key] = record;
  sends.updatedAt = now;
  writeJsonAtomic(postedSendsPath(), sends);
  return record;
}

export function recordPostedDigestRun(summary) {
  const sends = readPostedSends();
  const now = new Date().toISOString();
  sends.meta = {
    ...sends.meta,
    lastRun: {
      at: now,
      dryRun: Boolean(summary.dryRun),
      sent: Number(summary.sent) || 0,
      skipped: Number(summary.skipped) || 0,
      failed: Number(summary.failed) || 0,
      processed: Number(summary.processed) || 0,
      posted: Number(summary.posted) || 0,
      windowStart: summary.windowStart || '',
      windowEnd: summary.windowEnd || '',
      windowHours: Number(summary.windowHours) || 0,
    },
  };
  sends.updatedAt = now;
  writeJsonAtomic(postedSendsPath(), sends);
}

export function prunePostedSends({ now = new Date(), days = 45 } = {}) {
  const sends = readPostedSends();
  const cutoff = new Date(now).getTime() - Math.max(7, Number(days) || 45) * 86400000;
  let changed = false;
  for (const [key, record] of Object.entries(sends.records)) {
    const at = new Date(record.sentAt || record.lastAttemptAt || 0).getTime();
    if (Number.isFinite(at) && at < cutoff) {
      delete sends.records[key];
      changed = true;
    }
  }
  if (changed) {
    sends.updatedAt = new Date(now).toISOString();
    writeJsonAtomic(postedSendsPath(), sends);
  }
  return changed;
}

export function pruneDigestSends({ now = new Date(), days = 45 } = {}) {
  const sends = readDigestSends();
  const cutoff = new Date(now).getTime() - Math.max(7, Number(days) || 45) * 86400000;
  let changed = false;
  for (const [key, record] of Object.entries(sends.records)) {
    const at = new Date(record.sentAt || record.lastAttemptAt || 0).getTime();
    if (Number.isFinite(at) && at < cutoff) {
      delete sends.records[key];
      changed = true;
    }
  }
  if (changed) {
    sends.updatedAt = new Date(now).toISOString();
    writeJsonAtomic(sendsPath(), sends);
  }
  return changed;
}
