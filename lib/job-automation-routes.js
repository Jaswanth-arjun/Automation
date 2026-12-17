import crypto from 'crypto';
import { hasAdminSession } from './admin-access.js';
import { resolveUser } from './billing/entitlements.js';
import {
  runCollection,
  getFeedStatus,
  listReviewQueue,
  approveReviewItem,
  approveAllReviewItems,
  rejectReviewItem,
} from './job-feed/collector.js';
import {
  getUserDigestProfile,
  saveUserDigestProfile,
  getDigestSendRecord,
} from './job-digest/store.js';
import {
  runDailyDigests,
  previewDigestForUser,
  getDigestStatus,
} from './job-digest/service.js';
import {
  resolveDigestTimezone,
  zonedParts,
} from './job-digest/time.js';
import {
  strongMatchThreshold,
  STRONG_MATCH_THRESHOLD_DEFAULT,
} from './job-digest/matcher.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  if (!left.length || left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function isAdminRequest(req) {
  try {
    if (hasAdminSession(req)) return true;
  } catch { /* ignore */ }
  const expected = String(process.env.ADMIN_API_KEY || '').trim();
  const provided = String(req.headers['x-admin-key'] || '').trim();
  if (expected && provided && safeEqual(expected, provided)) return true;
  // Opt-in local convenience for development only; never on in production.
  if (String(process.env.ADMIN_DEV_BYPASS || '').toLowerCase() === 'true') {
    const ip = String(req.ip || req.socket?.remoteAddress || '');
    if (ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1') return true;
  }
  return false;
}

function requireAdmin(req, res) {
  if (isAdminRequest(req)) return true;
  res.status(401).json({ error: 'Admin verification is required.', code: 'ADMIN_REQUIRED' });
  return false;
}

function requireUser(req, res) {
  const user = resolveUser(req);
  if (!user?.id || !EMAIL_RE.test(String(user.email || '').trim())) {
    res.status(401).json({ error: 'Sign in to manage your daily job digest.', code: 'SIGN_IN_REQUIRED' });
    return null;
  }
  return user;
}

function parseBool(value) {
  if (value === true || value === 1) return true;
  return ['true', '1', 'yes', 'on'].includes(String(value ?? '').trim().toLowerCase());
}

function parseLimit(value, fallback = 0, max = 500) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.min(max, Math.floor(num));
}

function parseThreshold(value, fallback = undefined) {
  if (value === undefined || value === null || value === '') return fallback;
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(1, Math.min(100, Math.round(num)));
}

function safeLastSend(userId) {
  try {
    const tz = resolveDigestTimezone();
    const dayKey = zonedParts(new Date(), tz).dayKey;
    const record = getDigestSendRecord(userId, dayKey);
    if (!record) return null;
    return {
      dateKey: record.dateKey,
      status: record.status,
      sentAt: record.sentAt || '',
      lastAttemptAt: record.lastAttemptAt || '',
      subject: record.subject || '',
      postedTodayCount: Number(record.postedTodayCount) || 0,
      strongMatchCount: Number(record.strongMatchCount) || 0,
    };
  } catch {
    return null;
  }
}

export function registerJobAutomationRoutes(app, options = {}) {
  /* ---------------- Signed-in user digest profile sync ---------------- */

  app.get('/api/me/digest', (req, res) => {
    const user = requireUser(req, res);
    if (!user) return;
    const record = getUserDigestProfile(user.id);
    const tz = resolveDigestTimezone();
    const threshold = strongMatchThreshold();
    res.set('Cache-Control', 'no-store');
    res.json({
      ok: true,
      digest: {
        enabled: String(process.env.JOB_DIGEST_ENABLED ?? 'true').toLowerCase() !== 'false',
        timezone: tz,
        hour: Number(process.env.JOB_DIGEST_HOUR ?? 8),
        strongMatchThreshold: threshold,
        strongMatchThresholdDefault: STRONG_MATCH_THRESHOLD_DEFAULT,
      },
      profile: record
        ? {
            saved: true,
            updatedAt: record.updatedAt || '',
            email: record.email || user.email,
            profile: record.profile,
            resume: record.resume
              ? {
                  name: record.resume.name || 'Resume',
                  uploadedAt: record.resume.uploadedAt || '',
                  chars: String(record.resume.text || '').length,
                }
              : null,
          }
        : {
            saved: false,
            updatedAt: '',
            email: user.email,
            profile: null,
            resume: null,
          },
      lastSendToday: safeLastSend(user.id),
    });
  });

  app.put('/api/me/digest', (req, res) => {
    const user = requireUser(req, res);
    if (!user) return;
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const profile = body.profile;
      if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
        return res.status(400).json({ error: 'A profile object is required.' });
      }
      if (body.resume !== undefined && body.resume !== null && (typeof body.resume !== 'object' || Array.isArray(body.resume))) {
        return res.status(400).json({ error: 'Resume must be an object or null.' });
      }
      const record = saveUserDigestProfile(user.id, {
        email: user.email,
        profile,
        resume: body.resume || null,
      });
      // Keep the admin candidate row in step with the profile the user just
      // saved, so a batch change shows up in the candidates list at once.
      try {
        options.onDigestProfileSaved?.(user, profile);
      } catch { /* candidate row sync is best-effort */ }
      res.set('Cache-Control', 'no-store');
      res.json({
        ok: true,
        saved: true,
        updatedAt: record.updatedAt,
        profileSynced: true,
        resumeSynced: Boolean(record.resume),
        resume: record.resume
          ? { name: record.resume.name, uploadedAt: record.resume.uploadedAt, chars: record.resume.text.length }
          : null,
      });
    } catch (error) {
      res.status(500).json({ error: error?.message || 'Could not save digest profile.' });
    }
  });

  /* ---------------- Admin: automatic job feed ---------------- */

  app.get('/api/admin/job-feed/status', (req, res) => {
    if (!requireAdmin(req, res)) return;
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, ...getFeedStatus() });
  });

  app.post('/api/admin/job-feed/collect', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const dryRun = parseBool(body.dryRun);
      const summary = await runCollection({
        dryRun,
        sourceFilter: String(body.sourceFilter || '').slice(0, 800),
        providers: String(body.providers || '').slice(0, 200),
        limit: parseLimit(body.limit, 0, 500),
        concurrency: parseLimit(body.concurrency, 4, 10),
      });
      if (summary.skipped) {
        return res.status(409).json(summary);
      }
      res.json(summary);
    } catch (error) {
      res.status(500).json({ ok: false, error: error?.message || 'Job collection failed.' });
    }
  });

  app.get('/api/admin/job-feed/review', (req, res) => {
    if (!requireAdmin(req, res)) return;
    const status = String(req.query.status || 'pending').toLowerCase();
    const allowed = new Set(['pending', 'approved', 'rejected', 'all']);
    res.set('Cache-Control', 'no-store');
    res.json({
      ok: true,
      ...listReviewQueue({
        status: allowed.has(status) ? status : 'pending',
        limit: parseLimit(req.query.limit, 100, 500),
      }),
    });
  });

  app.post('/api/admin/job-feed/review/approve-all', (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const result = approveAllReviewItems({ reviewer: 'admin' });
      res.json(result);
    } catch (error) {
      res.status(500).json({ ok: false, error: error?.message || 'Could not approve review queue.' });
    }
  });

  app.post('/api/admin/job-feed/review/:id/approve', (req, res) => {
    if (!requireAdmin(req, res)) return;
    const result = approveReviewItem(String(req.params.id || ''), { reviewer: 'admin' });
    if (!result.ok) return res.status(result.status || 400).json(result);
    res.json(result);
  });

  app.post('/api/admin/job-feed/review/:id/reject', (req, res) => {
    if (!requireAdmin(req, res)) return;
    const result = rejectReviewItem(String(req.params.id || ''), {
      reviewer: 'admin',
      reason: String(req.body?.reason || '').slice(0, 300),
    });
    if (!result.ok) return res.status(result.status || 400).json(result);
    res.json(result);
  });

  /* ---------------- Admin: daily digest ---------------- */

  app.get('/api/admin/job-digest/status', (req, res) => {
    if (!requireAdmin(req, res)) return;
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, ...getDigestStatus() });
  });

  app.post('/api/admin/job-digest/preview', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const threshold = parseThreshold(body.threshold);
      const topN = parseLimit(body.topN, 5, 10);
      const includeHtml = parseBool(body.includeHtml);
      const userId = String(body.userId || '').trim();
      if (userId) {
        const result = await previewDigestForUser(userId, { threshold, topN, includeHtml });
        return res.status(result.ok ? 200 : 404).json({ ok: result.ok, ...result });
      }
      const summary = await runDailyDigests({
        dryRun: true,
        send: false,
        force: true,
        threshold,
        topN,
        includeHtml,
      });
      res.json(summary);
    } catch (error) {
      res.status(500).json({ ok: false, error: error?.message || 'Digest preview failed.' });
    }
  });

  app.post('/api/admin/job-digest/send', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const dryRun = parseBool(body.dryRun);
      const force = parseBool(body.force);
      const userId = String(body.userId || '').trim();
      const threshold = parseThreshold(body.threshold);
      const topN = parseLimit(body.topN, 5, 10);
      const summary = await runDailyDigests({
        dryRun,
        send: !dryRun,
        force,
        respectHour: false,
        userIds: userId ? [userId] : null,
        threshold,
        topN,
      });
      if (!summary.ok && summary.code === 'SMTP_NOT_CONFIGURED') {
        return res.status(503).json(summary);
      }
      res.status(summary.ok ? 200 : 207).json(summary);
    } catch (error) {
      res.status(500).json({ ok: false, error: error?.message || 'Digest send failed.' });
    }
  });
}
