import crypto from 'crypto';
import multer from 'multer';
import { hasAdminSession } from '../../../shared/services/admin-access.js';
import { resolveUser } from '../../billing/services/entitlements.js';
import {
  runCollection,
  getFeedStatus,
  listReviewQueue,
  approveReviewItem,
  approveAllReviewItems,
  rejectReviewItem,
  verifyPublishedJobs,
  readReviewQueue,
} from '../services/feed/collector.js';
import { readJobs } from '../services/jobs-store.js';
import {
  readRegistry,
  writeRegistry,
  upsertCompany,
  updateCompany,
  registryStats,
  ATS_PROVIDER_KEYS,
} from '../services/feed/company-registry.js';
import { verifyCareerPortalUrl, probeCareerPortal } from '../services/feed/career-portal.js';
import { importCompaniesFromSource } from '../services/feed/company-import.js';
import { crawlCareerPortal } from '../services/feed/extractor.js';
import {
  runCompanyDiscovery,
  searchCareerPages,
  searchProviderStatus,
} from '../services/feed/discovery.js';
import { runDiscoveryPipeline, readPipelineReport, readPipelineState, isPipelineEnabled } from '../services/feed/pipeline.js';
import {
  startBackgroundJob,
  getBackgroundJob,
  listBackgroundJobs,
} from '../services/feed/background-jobs.js';
import { providerStatus, SUPPORTED_PROVIDERS, UNSUPPORTED_PROVIDERS } from '../services/feed/providers.js';
import {
  getUserDigestProfile,
  saveUserDigestProfile,
  getDigestSendRecord,
} from '../../job-digest/services/store.js';
import {
  runDailyDigests,
  previewDigestForUser,
  getDigestStatus,
} from '../../job-digest/services/service.js';
import {
  resolveDigestTimezone,
  zonedParts,
} from '../../job-digest/services/time.js';
import {
  strongMatchThreshold,
  STRONG_MATCH_THRESHOLD_DEFAULT,
} from '../../job-digest/services/matcher.js';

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
  // Bulk company import: Excel/CSV upload (memory only, 10 MB cap).
  const companyImportUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
      if (/\.(xlsx|xls|csv|tsv|txt)$/i.test(file.originalname || '')) return cb(null, true);
      const error = new Error('Upload an Excel (.xlsx/.xls), CSV or TSV file.');
      error.status = 400;
      return cb(error, false);
    },
  });
  const handleCompanyImportUpload = (req, res, next) => {
    companyImportUpload.single('file')(req, res, (error) => {
      if (!error) return next();
      const message = error.code === 'LIMIT_FILE_SIZE'
        ? 'File is too large (max 10 MB). Split the sheet into smaller files.'
        : (error.message || 'Upload failed.');
      res.status(400).json({ ok: false, error: message });
    });
  };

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

  app.post('/api/admin/job-feed/collect', (req, res) => {
    if (!requireAdmin(req, res)) return;
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const dryRun = parseBool(body.dryRun);
    const options = {
      dryRun,
      sourceFilter: String(body.sourceFilter || '').slice(0, 800),
      providers: String(body.providers || '').slice(0, 200),
      limit: parseLimit(body.limit, 0, 500),
      concurrency: parseLimit(body.concurrency, 4, 10),
    };
    const started = startBackgroundJob('collection', 'Job collection', () => runCollection(options), {
      meta: { dryRun },
    });
    if (!started.ok) return res.status(409).json(started);
    // Collection can run for many minutes (100+ sources). Return at once so a
    // proxy/Cloudflare timeout cannot turn a working run into a 524 error.
    res.status(202).json(started);
  });

  app.get('/api/admin/job-feed/jobs', (req, res) => {
    if (!requireAdmin(req, res)) return;
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, jobs: listBackgroundJobs() });
  });

  app.get('/api/admin/job-feed/jobs/:key', (req, res) => {
    if (!requireAdmin(req, res)) return;
    const job = getBackgroundJob(String(req.params.key || ''));
    if (!job) {
      return res.status(404).json({
        ok: false,
        error: 'No job with that name is recorded. The server may have restarted — check the last run report or start the job again.',
      });
    }
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, job });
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

  /* ---------------- Admin: company registry, discovery, verification ---------------- */

  const companyView = (entry) => ({
    companyId: entry.companyId,
    companyName: entry.companyName,
    officialDomain: entry.officialDomain || '',
    officialWebsite: entry.officialWebsite || '',
    careerPageUrl: entry.careerPageUrl || '',
    atsProvider: entry.atsProvider || '',
    atsIdentifier: entry.atsIdentifier || '',
    sourceType: entry.sourceType || 'custom',
    discoveryMethod: entry.discoveryMethod || '',
    verificationStatus: entry.verificationStatus || 'DISCOVERED',
    status: entry.status || 'pending',
    enabled: entry.enabled !== false,
    failureCount: Number(entry.failureCount) || 0,
    lastCheckedAt: entry.lastCheckedAt || '',
    lastSuccessfulRun: entry.lastSuccessfulRun || '',
    discoveredAt: entry.discoveredAt || '',
    updatedAt: entry.updatedAt || '',
    notes: entry.notes || '',
  });

  app.get('/api/admin/job-feed/discovery', (req, res) => {
    if (!requireAdmin(req, res)) return;
    const registry = readRegistry();
    res.set('Cache-Control', 'no-store');
    res.json({
      ok: true,
      registry: registryStats(),
      pipeline: readPipelineReport(),
      pipelineHistory: (readPipelineState().history || []).slice(-10),
      jobs: listBackgroundJobs(),
      pipelineEnabled: isPipelineEnabled(),
      feed: getFeedStatus(),
      search: searchProviderStatus(),
      providers: {
        supported: SUPPORTED_PROVIDERS.map((provider) => providerStatus(provider)),
        unsupported: Object.entries(UNSUPPORTED_PROVIDERS).map(([provider, reason]) => ({ provider, status: 'unsupported', reason })),
        registryAts: ATS_PROVIDER_KEYS,
      },
      recentCompanies: registry.companies
        .slice()
        .sort((a, b) => new Date(b.updatedAt || b.discoveredAt || 0) - new Date(a.updatedAt || a.discoveredAt || 0))
        .slice(0, 25)
        .map(companyView),
    });
  });

  app.get('/api/admin/job-feed/companies', (req, res) => {
    if (!requireAdmin(req, res)) return;
    const registry = readRegistry();
    const query = String(req.query.q || '').trim().toLowerCase();
    const provider = String(req.query.provider || '').trim().toLowerCase();
    const verification = String(req.query.verificationStatus || '').trim().toUpperCase();
    const enabled = String(req.query.enabled || '').trim().toLowerCase();
    const limit = parseLimit(req.query.limit, 100, 500);
    const offset = Math.max(0, Number(req.query.offset) || 0);
    let list = registry.companies;
    if (query) {
      list = list.filter((entry) => `${entry.companyName} ${entry.officialDomain} ${entry.careerPageUrl} ${entry.atsIdentifier}`.toLowerCase().includes(query));
    }
    if (provider) list = list.filter((entry) => String(entry.atsProvider || 'custom').toLowerCase() === provider);
    if (verification) list = list.filter((entry) => String(entry.verificationStatus || '').toUpperCase() === verification);
    if (enabled === 'true' || enabled === 'false') list = list.filter((entry) => (entry.enabled !== false) === (enabled === 'true'));
    const sorted = list.slice().sort((a, b) => String(a.companyName || '').localeCompare(String(b.companyName || '')));
    res.set('Cache-Control', 'no-store');
    res.json({
      ok: true,
      total: sorted.length,
      offset,
      limit,
      stats: registryStats(),
      companies: sorted.slice(offset, offset + limit).map(companyView),
    });
  });

  app.post('/api/admin/job-feed/companies', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const companyName = String(body.companyName || '').trim();
      if (!companyName) return res.status(400).json({ ok: false, error: 'companyName is required.' });
      const registry = readRegistry();
      let verificationStatus = 'DISCOVERED';
      let notes = String(body.notes || '').slice(0, 400);
      let careerPageUrl = String(body.careerPageUrl || '').trim();
      let atsProvider = String(body.atsProvider || '').trim().toLowerCase();
      let atsIdentifier = String(body.atsIdentifier || '').trim();
      if (parseBool(body.verify) && careerPageUrl) {
        const check = await verifyCareerPortalUrl(careerPageUrl);
        if (check.ok) {
          verificationStatus = 'VERIFIED';
          careerPageUrl = check.finalUrl || careerPageUrl;
          atsProvider = check.atsProvider || atsProvider;
          atsIdentifier = check.atsIdentifier || atsIdentifier;
        } else {
          notes = `Manual verify failed: ${check.error || 'unverified'}`.slice(0, 400);
        }
      }
      const record = upsertCompany(registry, {
        companyName,
        officialDomain: body.officialDomain || body.officialWebsite || '',
        officialWebsite: body.officialWebsite || '',
        careerPageUrl,
        atsProvider,
        atsIdentifier,
        sourceType: atsProvider ? 'ats' : 'custom',
        discoveryMethod: 'manual',
        verificationStatus,
        status: verificationStatus === 'VERIFIED' ? 'active' : 'pending',
        enabled: body.enabled !== undefined ? parseBool(body.enabled) : true,
        lastCheckedAt: verificationStatus === 'VERIFIED' ? new Date().toISOString() : '',
        forceVerificationStatus: true,
        notes,
      });
      writeRegistry(registry);
      res.status(201).json({ ok: true, company: companyView(record) });
    } catch (error) {
      res.status(500).json({ ok: false, error: error?.message || 'Could not save company.' });
    }
  });

  // Bulk import from a Google Sheet link, an uploaded Excel/CSV file, pasted
  // CSV/TSV rows, or pre-split JSON rows. Every company is saved to the
  // registry; `verify` additionally fetches each career URL (bounded).
  app.post('/api/admin/job-feed/companies/import', handleCompanyImportUpload, async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const limit = parseLimit(body.limit, 200, 1000);
      const verify = body.verify === undefined ? true : parseBool(body.verify);
      const verifyLimit = parseLimit(body.verifyLimit, Math.min(limit, 60), 1000);
      const pasted = typeof body.text === 'string' ? body.text : (typeof body.csv === 'string' ? body.csv : '');
      const result = await importCompaniesFromSource({
        googleSheetUrl: String(body.googleSheetUrl || body.sheetUrl || '').slice(0, 1000),
        text: pasted.slice(0, 2_000_000),
        rows: Array.isArray(body.rows) ? body.rows.slice(0, 1000) : null,
        buffer: req.file?.buffer || null,
        fileName: req.file?.originalname || String(body.fileName || '').slice(0, 200),
        verify,
        limit,
        verifyLimit,
        concurrency: Math.max(1, Math.min(4, Number(body.concurrency) || 3)),
        dryRun: parseBool(body.dryRun),
      });
      if (!result.ok) return res.status(400).json(result);
      res.set('Cache-Control', 'no-store');
      res.json(result);
    } catch (error) {
      res.status(500).json({ ok: false, error: error?.message || 'Could not import companies.' });
    }
  });

  app.patch('/api/admin/job-feed/companies/:companyId', (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const companyId = String(req.params.companyId || '');
      const existing = readRegistry().companies.find((entry) => entry.companyId === companyId);
      if (!existing) return res.status(404).json({ ok: false, error: 'Company not found.' });
      const patch = {};
      for (const key of ['companyName', 'officialDomain', 'officialWebsite', 'careerPageUrl', 'atsProvider', 'atsIdentifier', 'notes', 'status']) {
        if (body[key] !== undefined) patch[key] = String(body[key] || '').trim();
      }
      if (patch.atsProvider) patch.atsProvider = patch.atsProvider.toLowerCase();
      if (body.enabled !== undefined) patch.enabled = parseBool(body.enabled);
      if (patch.careerPageUrl && patch.careerPageUrl !== existing.careerPageUrl) {
        // An edited URL is unverified until it is checked again.
        patch.verificationStatus = 'DISCOVERED';
        patch.status = 'pending';
      }
      if (body.verificationStatus !== undefined) {
        const status = String(body.verificationStatus || '').toUpperCase();
        if (['DISCOVERED', 'VERIFIED', 'NEEDS_ATTENTION'].includes(status)) patch.verificationStatus = status;
      }
      const record = updateCompany(companyId, patch);
      res.json({ ok: true, company: companyView(record) });
    } catch (error) {
      res.status(500).json({ ok: false, error: error?.message || 'Could not update company.' });
    }
  });

  app.post('/api/admin/job-feed/companies/:companyId/verify', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const companyId = String(req.params.companyId || '');
      const existing = readRegistry().companies.find((entry) => entry.companyId === companyId);
      if (!existing) return res.status(404).json({ ok: false, error: 'Company not found.' });
      const nowIso = new Date().toISOString();
      if (!existing.careerPageUrl && existing.officialDomain) {
        const probe = await probeCareerPortal({ domain: existing.officialDomain, companyName: existing.companyName });
        if (!probe.ok) {
          const record = updateCompany(companyId, {
            lastCheckedAt: nowIso,
            failureCount: (Number(existing.failureCount) || 0) + 1,
            notes: `Portal probe failed: ${probe.error || 'not found'}`.slice(0, 400),
          });
          return res.status(200).json({ ok: false, error: probe.error || 'career-portal-not-found', company: companyView(record) });
        }
        const record = updateCompany(companyId, {
          careerPageUrl: probe.url,
          atsProvider: probe.atsProvider || '',
          atsIdentifier: probe.atsIdentifier || '',
          sourceType: probe.atsProvider ? 'ats' : 'custom',
          verificationStatus: 'VERIFIED',
          status: 'active',
          lastCheckedAt: nowIso,
          lastSuccessfulRun: nowIso,
          failureCount: 0,
          notes: 'Portal verified by admin action.',
        });
        return res.json({ ok: true, company: companyView(record) });
      }
      if (!existing.careerPageUrl) return res.status(400).json({ ok: false, error: 'No career page URL or official domain to check.' });
      const check = await verifyCareerPortalUrl(existing.careerPageUrl);
      const record = updateCompany(companyId, check.ok
        ? {
            careerPageUrl: check.finalUrl || existing.careerPageUrl,
            atsProvider: check.atsProvider || existing.atsProvider || '',
            atsIdentifier: check.atsIdentifier || existing.atsIdentifier || '',
            verificationStatus: 'VERIFIED',
            status: 'active',
            lastCheckedAt: nowIso,
            lastSuccessfulRun: nowIso,
            failureCount: 0,
            notes: 'Portal verified by admin action.',
          }
        : {
            lastCheckedAt: nowIso,
            failureCount: (Number(existing.failureCount) || 0) + 1,
            verificationStatus: 'NEEDS_ATTENTION',
            notes: `Portal check failed: ${check.error || 'unverified'}`.slice(0, 400),
          });
      res.status(check.ok ? 200 : 200).json({ ok: check.ok, error: check.ok ? '' : (check.error || 'unverified'), company: companyView(record) });
    } catch (error) {
      res.status(500).json({ ok: false, error: error?.message || 'Verification failed.' });
    }
  });

  app.post('/api/admin/job-feed/companies/:companyId/crawl', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const companyId = String(req.params.companyId || '');
      const existing = readRegistry().companies.find((entry) => entry.companyId === companyId);
      if (!existing) return res.status(404).json({ ok: false, error: 'Company not found.' });
      if (!existing.careerPageUrl) return res.status(400).json({ ok: false, error: 'No career page URL to crawl.' });
      const crawl = await crawlCareerPortal({
        careerPageUrl: existing.careerPageUrl,
        companyName: existing.companyName,
        maxJobs: parseLimit(req.body?.maxJobs, 40, 100),
      });
      res.json({
        ok: Boolean(crawl.ok),
        error: crawl.error || '',
        method: crawl.method || '',
        methods: crawl.methods || [],
        pagesFetched: crawl.pagesFetched || 0,
        jobs: (crawl.jobs || []).map((job) => ({
          role: job.role,
          company: job.company,
          location: job.location,
          applyLink: job.applyLink,
          descriptionChars: String(job.description || '').length,
        })),
        errors: crawl.errors || [],
      });
    } catch (error) {
      res.status(500).json({ ok: false, error: error?.message || 'Crawl failed.' });
    }
  });

  app.get('/api/admin/job-feed/verification', (req, res) => {
    if (!requireAdmin(req, res)) return;
    const status = String(req.query.status || 'all').trim().toUpperCase();
    const limit = parseLimit(req.query.limit, 100, 500);
    const jobs = readJobs().filter((job) => job?.source === 'auto');
    const rows = jobs.map((job) => ({
      id: job.id,
      role: job.role,
      company: job.company,
      applyLink: job.applyLink,
      sourceId: job.ingestion?.sourceId || '',
      provider: job.ingestion?.provider || '',
      ingestionStatus: job.ingestion?.status || '',
      itRoleFamily: job.itRole?.family || job.ingestion?.itRoleFamily || '',
      verificationStatus: job.verification?.verificationStatus || 'UNVERIFIED',
      verificationReason: job.verification?.verificationReason || '',
      verifiedAt: job.verification?.verifiedAt || job.ingestion?.verifiedAt || '',
      evidence: job.verification?.evidence || [],
      verification: job.verification || null,
    }));
    const filtered = status && status !== 'ALL' ? rows.filter((row) => row.verificationStatus === status) : rows;
    const queue = readReviewQueue();
    res.set('Cache-Control', 'no-store');
    res.json({
      ok: true,
      total: rows.length,
      counts: rows.reduce((acc, row) => {
        acc[row.verificationStatus] = (acc[row.verificationStatus] || 0) + 1;
        return acc;
      }, {}),
      items: filtered.slice(0, limit),
      rejectedByGate: queue.items
        .filter((item) => item.autoRejected)
        .slice(-50)
        .map((item) => ({
          id: item.id,
          role: item.job?.role || '',
          company: item.job?.company || '',
          applyLink: item.job?.applyLink || '',
          reviewReason: item.reviewReason || '',
          verification: item.job?.verification || null,
          reviewedAt: item.reviewedAt || '',
        })),
    });
  });

  app.post('/api/admin/job-feed/verify', (req, res) => {
    if (!requireAdmin(req, res)) return;
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const ids = Array.isArray(body.ids) && body.ids.length ? new Set(body.ids.map(String)) : null;
    const limit = parseLimit(body.limit, 40, 200);
    const concurrency = parseLimit(body.concurrency, 4, 8);
    const started = startBackgroundJob('verification', 'Re-verify published jobs', async () => {
      const result = await verifyPublishedJobs({ ids, limit, concurrency });
      return { ...result, ok: result?.ok !== false };
    }, { meta: { limit } });
    if (!started.ok) return res.status(409).json(started);
    res.status(202).json(started);
  });

  app.post('/api/admin/job-feed/discovery/search', async (req, res) => {
    if (!requireAdmin(req, res)) return;
    try {
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const query = String(body.query || '').trim().slice(0, 300);
      if (!query) return res.status(400).json({ ok: false, error: 'query is required.' });
      const result = await searchCareerPages(query, { maxResults: parseLimit(body.maxResults, 8, 20) });
      res.json(result);
    } catch (error) {
      res.status(500).json({ ok: false, error: error?.message || 'Search failed.' });
    }
  });

  app.post('/api/admin/job-feed/discovery/run', (req, res) => {
    if (!requireAdmin(req, res)) return;
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const options = {
      limit: parseLimit(body.limit, 10, 100),
      concurrency: parseLimit(body.concurrency, 3, 6),
      skipExisting: body.skipExisting !== false,
    };
    const started = startBackgroundJob('discovery', 'Company discovery', () => runCompanyDiscovery(options), {
      meta: { limit: options.limit },
    });
    if (!started.ok) return res.status(409).json(started);
    res.status(202).json(started);
  });

  app.post('/api/admin/job-feed/pipeline/run', (req, res) => {
    if (!requireAdmin(req, res)) return;
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const budgetMinutes = Math.max(1, Math.min(90, Number(body.budgetMinutes) || 25));
    const options = {
      dryRun: parseBool(body.dryRun),
      budgetMs: budgetMinutes * 60 * 1000,
      discoveryLimit: parseLimit(body.discoveryLimit, 12, 100),
      customLimit: parseLimit(body.customLimit, 20, 100),
      reverifyLimit: parseLimit(body.reverifyLimit, 60, 300),
    };
    const started = startBackgroundJob('pipeline', 'Full discovery pipeline', () => runDiscoveryPipeline(options), {
      meta: { dryRun: options.dryRun, budgetMinutes },
    });
    if (!started.ok) return res.status(409).json(started);
    res.status(202).json(started);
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
