/**
 * Authentication API routes: email OTP sign-in and Google identity login URL.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import nodemailer from 'nodemailer';
import { upsertUser, createSession } from '../../billing/services/store.js';
import { accessForUser, resolveUser } from '../../billing/services/entitlements.js';
import { readDigestProfiles } from '../../job-digest/services/store.js';
import { buildGoogleAuthUrl, GOOGLE_LOGIN_SCOPES } from '../../mail/index.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');
const ACCOUNT_STATE_FILE = path.join(ROOT_DIR, 'data', 'account-state.json');
const ALLOWED_STATE_KEYS = new Set([
  'wayin_profile',
  'wayin_resumes',
  'wayin_saved_jobs',
  'wayin_applications',
  'wayin_apply_progress',
]);
const MAX_KEY_BYTES = 2 * 1024 * 1024;

function readAccountStateStore() {
  try {
    const parsed = JSON.parse(fs.readFileSync(ACCOUNT_STATE_FILE, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeAccountStateStore(store) {
  try {
    fs.mkdirSync(path.dirname(ACCOUNT_STATE_FILE), { recursive: true });
    const temp = `${ACCOUNT_STATE_FILE}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(store, null, 2), 'utf8');
    fs.renameSync(temp, ACCOUNT_STATE_FILE);
  } catch (err) {
    console.warn('Could not persist account-state.json:', err?.message || err);
  }
}

function findLegacyDigestProfile(userId, email) {
  try {
    const store = readDigestProfiles();
    const users = store?.users && typeof store.users === 'object' ? store.users : {};
    const direct = userId && users[userId]?.profile ? users[userId].profile : null;
    if (direct && typeof direct === 'object') return direct;
    const targetEmail = normalizeAuthEmail(email);
    if (!targetEmail) return null;
    for (const record of Object.values(users)) {
      const recEmail = normalizeAuthEmail(record?.email || record?.profile?.email);
      if (recEmail === targetEmail && record?.profile && typeof record.profile === 'object') {
        return record.profile;
      }
    }
  } catch { /* digest store optional */ }
  return null;
}

const otpStore = new Map();
const OTP_TTL_MS = 10 * 60 * 1000;
const AUTH_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isLoopbackRequest(req) {
  const address = String(req?.socket?.remoteAddress || req?.ip || '');
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function normalizeAuthEmail(value) {
  return String(value || '').trim().toLowerCase();
}

function createOtpUser(email) {
  let handle = email.split('@')[0].replace(/\d+$/g, '').trim();
  let displayName = handle.replace(/[._-]+/g, ' ').replace(/\b\w/g, (char) => char.toUpperCase());
  const lower = displayName.toLowerCase();
  if (lower.startsWith('nlr ') || lower === 'nlr') {
    displayName = 'Nelluru' + (displayName.length > 3 ? displayName.slice(3) : ' Jaswanth');
  } else if (lower.startsWith('nlrjaswanth')) {
    displayName = 'Nelluru Jaswanth';
  }
  return {
    id: `user-${crypto.createHash('sha256').update(email).digest('hex').slice(0, 16)}`,
    email,
    displayName,
    avatarUrl: '',
    gmailConnected: false,
    gmailEmail: '',
  };
}


export function registerAuthRoutes(app) {
  app.post('/api/auth/request-otp', async (req, res) => {
    const email = normalizeAuthEmail(req.body?.email);
    if (!AUTH_EMAIL_RE.test(email)) {
      return res.status(400).json({ error: 'A valid email address is required.' });
    }

    const issuedAt = Date.now();
    for (const [pendingEmail, pending] of otpStore) {
      if (!pending || pending.expiresAt <= issuedAt) otpStore.delete(pendingEmail);
    }
    const otp = String(crypto.randomInt(100000, 1000000));
    otpStore.set(email, { otp, expiresAt: issuedAt + OTP_TTL_MS, attempts: 0 });

    const gmailUser = String(process.env.GMAIL_USER || '').trim();
    const gmailAppPass = String(process.env.GMAIL_APP_PASS || '').trim();
    if (gmailUser && gmailAppPass) {
      try {
        const transporter = nodemailer.createTransport({
          host: 'smtp.gmail.com',
          port: 465,
          secure: true,
          auth: { user: gmailUser, pass: gmailAppPass },
        });
        await transporter.sendMail({
          from: `"Hamzooh" <${gmailUser}>`,
          to: email,
          subject: 'Your Hamzooh login code',
          text: `Your Hamzooh login code is ${otp}. It expires in 10 minutes.`,
          html: `
            <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 480px; margin: 0 auto; padding: 32px 24px; background: #ffffff; border-radius: 12px; border: 1px solid #e2e8f0;">
              <h2 style="margin: 0 0 16px; color: #0f172a; font-size: 22px; font-weight: 700;">Welcome to Hamzooh</h2>
              <p style="margin: 0 0 24px; color: #475569; font-size: 15px; line-height: 1.5;">Here is your secure one-time verification code to sign in to Hamzooh:</p>
              <div style="background: #f1f5f9; padding: 18px 24px; border-radius: 8px; text-align: center; margin-bottom: 24px;">
                <span style="font-size: 32px; font-weight: 800; letter-spacing: 6px; color: #0f172a; font-family: monospace;">${otp}</span>
              </div>
              <p style="margin: 0; color: #94a3b8; font-size: 13px;">This code expires in 10 minutes. If you did not request this, you can safely ignore this email.</p>
            </div>
          `,
        });
        return res.json({ success: true, message: 'OTP sent to your email.' });
      } catch (err) {
        otpStore.delete(email);
        console.error('Error sending login OTP:', err);
        return res.status(500).json({ error: 'Could not send the login code.' });
      }
    }

    // The development shortcut only hands the code back to the machine that asked
    // for it; a remote caller still needs working mail delivery.
    if (process.env.NODE_ENV !== 'production' && isLoopbackRequest(req)) {
      return res.json({ success: true, message: 'OTP generated for development.', devOtp: otp });
    }

    otpStore.delete(email);
    return res.status(503).json({ error: 'Email delivery is not configured.' });
  });

  app.post('/api/auth/verify-otp', (req, res) => {
    const email = normalizeAuthEmail(req.body?.email);
    const otp = String(req.body?.otp || '').trim();
    if (!AUTH_EMAIL_RE.test(email)) {
      return res.status(400).json({ error: 'A valid email address is required.' });
    }
    if (!/^\d{6}$/.test(otp)) {
      return res.status(400).json({ error: 'OTP must be a 6-digit code.' });
    }

    const stored = otpStore.get(email);
    if (!stored || stored.expiresAt <= Date.now()) {
      otpStore.delete(email);
      return res.status(400).json({ error: 'OTP is invalid or has expired.' });
    }
    if (stored.otp !== otp) {
      // Five wrong guesses retire the code, so the 6-digit space cannot be swept.
      const attempts = Number(stored.attempts || 0) + 1;
      if (attempts >= 5) otpStore.delete(email);
      else stored.attempts = attempts;
      return res.status(400).json({ error: 'OTP is invalid or has expired.' });
    }

    otpStore.delete(email);
    const user = createOtpUser(email);
    const billingUser = upsertUser({
      email,
      displayName: user.displayName,
      avatarUrl: user.avatarUrl,
      provider: 'email',
    });
    const access = billingUser ? accessForUser(billingUser) : null;
    res.json({
      token: billingUser ? createSession(billingUser.id) : crypto.randomBytes(32).toString('hex'),
      user: {
        ...user,
        // The account id must be the one the session was made for. A second,
        // OTP-only id made the browser ask for LinkedIn under a profile that no
        // campaign uses, so a new user's connect never reached their account.
        id: billingUser?.id || user.id,
        plan: access?.planId || 'free',
        isPro: Boolean(access?.isPro),
      },
    });
  });

  app.get('/api/auth/google-url', (req, res) => {
    res.json({
      authUrl: buildGoogleAuthUrl(GOOGLE_LOGIN_SCOPES, 'login', 'select_account')
    });
  });

  // Cross-device account state sync (profile, resumes, saved jobs, applications,
  // apply progress). Keyed strictly by the authenticated user's id so laptop
  // and mobile sessions signed in with the same email always share one account.
  app.get('/api/account/state', (req, res) => {
    const sessionUser = resolveUser(req);
    if (!sessionUser?.id) {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    const store = readAccountStateStore();
    const email = normalizeAuthEmail(sessionUser.email);
    let record = store[sessionUser.id] || null;
    // Also check by email in case an older session used another id alias.
    if (!record && email) {
      for (const entry of Object.values(store)) {
        if (normalizeAuthEmail(entry?.email) === email && entry?.state) {
          record = entry;
          break;
        }
      }
    }
    const state = record?.state && typeof record.state === 'object' ? { ...record.state } : {};
    if (!state.wayin_profile) {
      const legacyProfile = findLegacyDigestProfile(sessionUser.id, email);
      if (legacyProfile) {
        state.wayin_profile = JSON.stringify(legacyProfile);
      }
    }
    res.set('Cache-Control', 'no-store');
    return res.json({
      ok: true,
      userId: sessionUser.id,
      email,
      state,
      updatedAt: record?.updatedAt || '',
    });
  });

  app.put('/api/account/state', (req, res) => {
    const sessionUser = resolveUser(req);
    if (!sessionUser?.id) {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    const body = req.body || {};
    const incoming = body.updates && typeof body.updates === 'object'
      ? body.updates
      : (body.key ? { [body.key]: body.value } : null);
    if (!incoming) {
      return res.status(400).json({ error: 'Missing updates payload.' });
    }

    const store = readAccountStateStore();
    const existing = store[sessionUser.id] || {
      email: normalizeAuthEmail(sessionUser.email),
      state: {},
      updatedAt: '',
    };
    const nextState = existing.state && typeof existing.state === 'object' ? { ...existing.state } : {};
    let changed = false;

    for (const [key, value] of Object.entries(incoming)) {
      if (!ALLOWED_STATE_KEYS.has(key)) continue;
      if (value === null || value === undefined) {
        delete nextState[key];
        changed = true;
        continue;
      }
      const serialized = typeof value === 'string' ? value : JSON.stringify(value);
      if (serialized.length > MAX_KEY_BYTES) continue;
      if (nextState[key] !== serialized) {
        nextState[key] = serialized;
        changed = true;
      }
    }

    const updatedAt = new Date().toISOString();
    if (changed || !existing.updatedAt) {
      store[sessionUser.id] = {
        email: normalizeAuthEmail(sessionUser.email) || existing.email || '',
        state: nextState,
        updatedAt,
      };
      writeAccountStateStore(store);
    }
    return res.json({ ok: true, userId: sessionUser.id, updatedAt: store[sessionUser.id]?.updatedAt || updatedAt });
  });
}
