/**
 * Authentication API routes: email OTP sign-in and Google identity login URL.
 */
import crypto from 'crypto';
import nodemailer from 'nodemailer';
import { upsertUser, createSession } from '../../billing/services/store.js';
import { accessForUser } from '../../billing/services/entitlements.js';
import { buildGoogleAuthUrl, GOOGLE_LOGIN_SCOPES } from '../../mail/index.js';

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


}
