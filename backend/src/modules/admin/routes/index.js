/**
 * Admin console routes: dashboard shell, account dashboard, candidates list
 * and delete, plus batch broadcast email. Also mounts the admin OTP gate.
 */
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import nodemailer from 'nodemailer';
import { registerAdminAccess } from '../../../shared/services/admin-access.js';
import { resolveUser, accessForUser } from '../../billing/services/entitlements.js';
import { findUserByEmail, listUsers, mutateBilling, readBilling, audit } from '../../billing/services/store.js';
import { readDigestProfiles, deleteUserDigestProfile } from '../../job-digest/services/store.js';
import { isMongoActive, CandidateModel } from '../../../shared/services/mongodb.js';
import { campaignStore } from '../../linkedin-automation/index.js';
import { readGmailTokens, writeGmailTokens, getValidAccessToken, fetchGoogleUserInfo, readGmailStore, writeGmailStore } from '../../mail/index.js';
import {
  readJsonArray,
  writeJsonArray,
  broadcastsFilePath,
  readCandidates,
  writeCandidates,
  cleanString,
  normalizeBatch,
  upsertCandidate,
  summarizeCandidates,
  BROADCAST_FROM_NAME,
  BROADCAST_FROM_EMAIL,
  applyMergeTags,
  buildBroadcastEmailHtml,
  candidateForClient,
} from '../services/candidates.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../../../../..');

export function registerAdminRoutes(app) {
  registerAdminAccess(app);
  // ─── Admin Dashboard Route ───
  app.get('/admin', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'admin.html'));
  });


  app.get('/api/dashboard', async (req, res) => {
    const sessionUser = resolveUser(req);
    // Only this account's own mailbox. Another account's connected Gmail must
    // never show up here as "connected".
    const tokens = readGmailTokens();
    let displayName = sessionUser?.displayName || '';
    let avatarUrl = sessionUser?.avatarUrl || '';
    let email = sessionUser?.email || '';

    if (tokens.connected && (!displayName || !email)) {
      try {
        const token = await getValidAccessToken();
        if (token) {
          const info = await fetchGoogleUserInfo(token);
          if (info.name) displayName = info.name;
          if (info.email) email = info.email;
          if (info.picture) avatarUrl = info.picture;
          tokens.displayName = displayName;
          tokens.picture = avatarUrl;
          tokens.email = email;
          writeGmailTokens(tokens);
        }
      } catch (e) {
        console.warn('Could not auto-fetch Google user info for dashboard:', e.message);
      }
    }

    res.json({
      user: {
        // No signed-in account (and no single-owner install) means no id. A
        // fallback id here would give every visitor one shared profile.
        id: sessionUser?.id || '',
        email: email,
        displayName: displayName || (email ? email.split('@')[0] : 'User'),
        avatarUrl: avatarUrl,
        plan: sessionUser ? accessForUser(sessionUser).planId : 'free',
        isPro: sessionUser ? accessForUser(sessionUser).isPro : false,
        gmailConnection: {
          connected: Boolean(tokens.connected && tokens.email),
          gmailEmail: tokens.email || '',
        }
      }
    });
  });


  // ─── Candidate database (profile sync) ───
  app.post('/api/candidates/sync', (req, res) => {
    const { email, fullName, phone, batch, institution, skills } = req.body || {};
    const result = upsertCandidate({ email, fullName, phone, batch, institution, skills });
    if (result.error) return res.status(400).json({ error: result.error });
    res.json({
      ok: true,
      created: result.created,
      candidate: candidateForClient(result.candidate),
      ...summarizeCandidates(readCandidates()),
    });
  });

  // ─── Candidate list = every signed-in account + every saved profile ───
  // The list is built from three sources so a student who only signed in is
  // still visible: billing users (every sign-in), candidates.json (profile
  // syncs), and the digest profile store (profile syncs from an older version).
  function readDigestProfileIndex() {
    const index = new Map();
    try {
      const store = readDigestProfiles();
      for (const [userId, record] of Object.entries(store.users || {})) {
        const profile = record?.profile || {};
        const email = String(record?.email || profile.email || '').trim().toLowerCase();
        if (!email) continue;
        const education = Array.isArray(profile.education) ? profile.education : [];
        const primary = education.find((item) => item?.institution || item?.graduationYear) || {};
        index.set(email, {
          userId: String(userId),
          fullName: profile.fullName || '',
          phone: profile.phone || '',
          batch: normalizeBatch(profile.batch || primary.graduationYear) || '',
          institution: primary.institution || '',
          skills: Array.isArray(profile.skills) ? profile.skills : [],
          updatedAt: record?.updatedAt || '',
        });
      }
    } catch { /* digest profile store is optional */ }
    return index;
  }

  function allCandidateRows() {
    const rows = new Map();
    const digestIndex = readDigestProfileIndex();
    for (const candidate of readCandidates()) {
      const email = String(candidate.email || '').trim().toLowerCase();
      if (!email) continue;
      rows.set(email, { ...candidateForClient(candidate), signedIn: false, userId: '', lastLoginAt: '' });
    }
    for (const user of listUsers()) {
      const email = String(user?.email || '').trim().toLowerCase();
      if (!email) continue;
      const candidate = rows.get(email) || null;
      const digest = digestIndex.get(email) || null;
      // The digest profile is written on every profile save; when it is newer
      // than the candidate row, its batch and details win.
      const digestFresh = Boolean(
        digest && digest.updatedAt && (!candidate?.lastActiveAt || String(digest.updatedAt) > String(candidate.lastActiveAt)),
      );
      rows.set(email, {
        id: candidate?.id || user.id || '',
        email,
        fullName: (digestFresh ? digest.fullName : '') || candidate?.fullName || user.displayName || digest?.fullName || '',
        phone: (digestFresh ? digest.phone : '') || candidate?.phone || digest?.phone || '',
        batch: (digestFresh ? digest.batch : '') || candidate?.batch || digest?.batch || '',
        institution: (digestFresh ? digest.institution : '') || candidate?.institution || digest?.institution || '',
        skills: (digestFresh && digest.skills?.length ? digest.skills : null) || (candidate?.skills?.length ? candidate.skills : (digest?.skills || [])),
        registeredAt: candidate?.registeredAt || user.createdAt || '',
        lastActiveAt: candidate?.lastActiveAt || user.lastLoginAt || '',
        lastLoginAt: user.lastLoginAt || '',
        userId: candidate?.userId || user.id || '',
        signedIn: true,
      });
      digestIndex.delete(email);
    }
    // A digest profile whose user row is gone still counts as a registered student.
    for (const [email, digest] of digestIndex) {
      if (rows.has(email)) continue;
      rows.set(email, {
        id: digest.userId,
        email,
        fullName: digest.fullName || '',
        phone: digest.phone || '',
        batch: digest.batch || '',
        institution: digest.institution || '',
        skills: digest.skills || [],
        registeredAt: digest.updatedAt || '',
        lastActiveAt: digest.updatedAt || '',
        lastLoginAt: digest.updatedAt || '',
        userId: digest.userId || '',
        signedIn: true,
      });
    }
    return [...rows.values()];
  }

  // Remove one person from the database: billing account, sessions, candidate
  // row, digest profile, campaigns, Gmail token and the local Chrome profile.
  function deleteAccountByEmail(rawEmail) {
    const email = cleanString(rawEmail, 200).toLowerCase();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return { error: 'A valid email address is required.', status: 400 };
    }
    const user = findUserByEmail(email);
    const digestIndex = readDigestProfileIndex();
    const digest = digestIndex.get(email) || null;
    const candidate = readCandidates().find((entry) => String(entry.email || '').trim().toLowerCase() === email) || null;
    if (!user && !candidate && !digest) {
      return { error: 'No user or candidate found with this email.', status: 404 };
    }
    const userId = user?.id || candidate?.userId || digest?.userId || '';
    const removed = { user: false, candidate: false, sessions: 0, subscriptions: 0, grants: 0, campaigns: 0, digestProfile: 0, gmailToken: false, sessionProfile: false };

    if (candidate) {
      writeCandidates(readCandidates().filter((entry) => String(entry.email || '').trim().toLowerCase() !== email));
      removed.candidate = true;
    }
    if (isMongoActive()) {
      CandidateModel.deleteOne({ email }).catch(() => {});
    }

    if (userId) {
      if (user) {
        mutateBilling('users', (users) => users.filter((entry) => entry.id !== userId));
        removed.user = true;
      }
      const sessionsBefore = (readBilling('sessions') || []).length;
      mutateBilling('sessions', (sessions) => sessions.filter((entry) => entry.userId !== userId));
      removed.sessions = Math.max(0, sessionsBefore - (readBilling('sessions') || []).length);
      mutateBilling('subscriptions', (subs) => subs.filter((entry) => entry.userId !== userId));
      mutateBilling('grants', (grants) => grants.filter((entry) => entry.userId !== userId));
      mutateBilling('usage', (usage) => {
        const next = { ...(usage || {}) };
        delete next[userId];
        return next;
      });
      removed.digestProfile = deleteUserDigestProfile(userId) ? 1 : 0;
      try { removed.campaigns = campaignStore.removeByUser(userId); } catch { /* keep going */ }
      try {
        const gmailStore = readGmailStore();
        if (Object.prototype.hasOwnProperty.call(gmailStore.users, userId)) {
          delete gmailStore.users[userId];
          writeGmailStore(gmailStore);
          removed.gmailToken = true;
        }
      } catch { /* keep going */ }
      try {
        const safeId = String(userId).replace(/[^a-zA-Z0-9._-]/g, '');
        const profileDir = safeId ? path.join(ROOT_DIR, 'sessions', safeId) : '';
        if (profileDir && fs.existsSync(profileDir)) {
          fs.rmSync(profileDir, { recursive: true, force: true });
          removed.sessionProfile = true;
        }
      } catch { /* keep going */ }
    }

    try {
      audit({
        action: 'candidate_deleted',
        userId,
        userEmail: email,
        reason: 'Deleted from the admin Candidates list',
        meta: removed,
      });
    } catch { /* audit is best effort */ }
    return { ok: true, email, removed };
  }

  app.get('/api/candidates', (req, res) => {
    const all = allCandidateRows();
    const rawCandidates = all;
    const batch = normalizeBatch(req.query.batch);
    const search = cleanString(req.query.search, 120).toLowerCase();

    let candidates = all;
    if (batch && batch !== 'ALL') {
      candidates = candidates.filter((candidate) => (candidate.batch || 'Unassigned') === batch);
    }
    if (search) {
      candidates = candidates.filter((candidate) =>
        [candidate.fullName, candidate.email, candidate.phone, candidate.institution, ...(candidate.skills || [])]
          .join(' ')
          .toLowerCase()
          .includes(search),
      );
    }
    candidates.sort((a, b) => new Date(b.registeredAt || 0) - new Date(a.registeredAt || 0));

    const summary = summarizeCandidates(rawCandidates);
    res.json({
      candidates,
      ...summary,
      filters: { batch: batch || 'ALL', search },
    });
  });

  app.delete('/api/candidates/:email', (req, res) => {
    try {
      const email = decodeURIComponent(req.params.email || '');
      const result = deleteAccountByEmail(email);
      if (result.error) return res.status(result.status || 400).json({ error: result.error });
      res.json(result);
    } catch (err) {
      console.error('[candidates] delete failed:', err?.message || err);
      res.status(500).json({ error: 'Could not delete this user. Try again.' });
    }
  });


  // ─── Admin: broadcast a batch email (individual sends, never a shared To list) ───
  app.get('/api/admin/sent-broadcasts', (req, res) => {
    res.json(readJsonArray(broadcastsFilePath).slice(0, 50));
  });

  app.post('/api/admin/broadcast-batch-mail', async (req, res) => {
    const { targetBatch, subject, htmlBody, plainText, previewMode } = req.body || {};
    const batch = normalizeBatch(targetBatch) || 'ALL';
    const cleanSubject = cleanString(subject, 200);
    const bodyHtml = typeof htmlBody === 'string' ? htmlBody : '';
    const bodyText = typeof plainText === 'string' ? plainText : '';

    if (!cleanSubject) return res.status(400).json({ error: 'An email subject is required.' });
    if (!bodyHtml.trim() && !bodyText.trim()) return res.status(400).json({ error: 'Write an email body before broadcasting.' });

    const recipients = readCandidates().filter((candidate) => {
      if (batch === 'ALL') return true;
      const value = normalizeBatch(candidate.batch) || 'Unassigned';
      return value === batch;
    });
    if (!recipients.length) {
      return res.status(400).json({ error: batch === 'ALL' ? 'No candidates found.' : `No candidates in the ${batch} batch.` });
    }

    if (previewMode) {
      const sampleCandidate = recipients[0];
      return res.json({
        preview: true,
        targetBatch: batch,
        recipientCount: recipients.length,
        recipients: recipients.slice(0, 50).map((candidate) => ({
          email: candidate.email,
          fullName: candidate.fullName || '',
          batch: normalizeBatch(candidate.batch) || '',
        })),
        sample: {
          to: sampleCandidate.email,
          subject: applyMergeTags(cleanSubject, sampleCandidate),
          html: buildBroadcastEmailHtml({ htmlBody: bodyHtml, plainText: bodyText, candidate: sampleCandidate }),
        },
      });
    }

    if (!process.env.COMPANY_MAIL_PASS) {
      return res.status(503).json({ error: 'Company SMTP is not configured. Add COMPANY_MAIL_PASS to .env to send broadcasts.' });
    }

    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST || 'mailserver.businessidentity.llc',
      port: parseInt(process.env.SMTP_PORT || '465', 10),
      secure: true,
      auth: {
        user: process.env.COMPANY_MAIL_USER || 'job-updates@hamzooh.com',
        pass: process.env.COMPANY_MAIL_PASS,
      },
    });

    try {
      await transporter.verify();
    } catch (error) {
      return res.status(502).json({ error: `Could not reach the company mail server: ${error.message}` });
    }

    const broadcastId = crypto.randomUUID();
    const record = {
      broadcastId,
      targetBatch: batch,
      subject: cleanSubject,
      recipientCount: recipients.length,
      sentCount: 0,
      failedCount: 0,
      status: 'sending',
      timestamp: new Date().toISOString(),
      completedAt: '',
      failures: [],
    };
    const broadcasts = readJsonArray(broadcastsFilePath);
    broadcasts.unshift(record);
    writeJsonArray(broadcastsFilePath, broadcasts);

    // Three small workers keep the SMTP connection healthy without flooding it.
    // Every candidate receives their own message, so no recipient ever sees
    // another candidate's email address.
    const queue = recipients.slice();
    const failures = [];
    let sentCount = 0;
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    const worker = async () => {
      while (queue.length) {
        const candidate = queue.shift();
        if (!candidate) continue;
        try {
          await transporter.sendMail({
            from: `"${BROADCAST_FROM_NAME}" <${BROADCAST_FROM_EMAIL}>`,
            to: candidate.email,
            subject: applyMergeTags(cleanSubject, candidate),
            text: applyMergeTags(bodyText, candidate) || undefined,
            html: buildBroadcastEmailHtml({ htmlBody: bodyHtml, plainText: bodyText, candidate }),
          });
          sentCount += 1;
        } catch (error) {
          failures.push({ email: candidate.email, error: error.message || 'send failed' });
        }
        await sleep(120);
      }
    };

    try {
      await Promise.all([worker(), worker(), worker()]);
    } catch (error) {
      console.warn('Broadcast worker error:', error.message);
    }

    const status = failures.length === 0 ? 'sent' : sentCount > 0 ? 'partial' : 'failed';
    const stored = readJsonArray(broadcastsFilePath);
    const index = stored.findIndex((item) => item.broadcastId === broadcastId);
    if (index >= 0) {
      stored[index] = {
        ...stored[index],
        sentCount,
        failedCount: failures.length,
        status,
        completedAt: new Date().toISOString(),
        failures: failures.slice(0, 50),
      };
      writeJsonArray(broadcastsFilePath, stored);
    }

    res.json({
      ok: sentCount > 0,
      broadcastId,
      targetBatch: batch,
      recipientCount: recipients.length,
      sentCount,
      failedCount: failures.length,
      status,
      failures: failures.slice(0, 10),
    });
  });


}
