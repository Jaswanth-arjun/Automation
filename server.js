import './backend/src/shared/services/env.js';

import express from 'express';
import http from 'http';

import { WebSocketServer, WebSocket } from 'ws';
import path from 'path';
import fs from 'fs';

import { fileURLToPath } from 'url';

import { db, setConnectionsOwner, setLegacyConnectionsOwner } from './backend/src/shared/services/db.js';

import { sweepSilentTasks } from './backend/src/modules/applications/services/application-tasks.js';

import { aiMaintenanceMiddleware } from './backend/src/modules/ai/services/ai-failure.js';

import { aiTierStorage, gmailMailboxStorage } from './backend/src/shared/services/request-context.js';
import { registerBillingRoutes } from './backend/src/modules/billing/routes/index.js';
import { accessForUser, resolveUser } from './backend/src/modules/billing/services/entitlements.js';

import { listUsers } from './backend/src/modules/billing/services/store.js';

import { configureLinkedInRuntime, sessionManager, campaignStore, setLegacyCampaignOwner, registerLinkedInRoutes, liveStatusSnapshot, runtime, startLinkedInAutoSync } from './backend/src/modules/linkedin-automation/index.js';
import { registerApplicationRoutes } from './backend/src/modules/applications/index.js';
import { registerJobsRoutes, registerEmployeeRoutes } from './backend/src/modules/jobs/index.js';
import { registerResumeRoutes } from './backend/src/modules/resume/index.js';
import { registerMailRoutes } from './backend/src/modules/mail/index.js';
import { registerAuthRoutes } from './backend/src/modules/auth/index.js';
import { registerAdminRoutes } from './backend/src/modules/admin/index.js';
import { registerAiRoutes } from './backend/src/modules/ai/index.js';
import { cleanString, upsertCandidate } from './backend/src/modules/admin/index.js';
import { readSentEmails, writeSentEmails } from './backend/src/modules/mail/index.js';
import { connectMongo } from './backend/src/shared/services/mongodb.js';

import { registerJobAutomationRoutes } from './backend/src/modules/jobs/routes/index.js';

import { startJobScheduler } from './backend/src/modules/jobs/services/job-scheduler.js';

connectMongo().catch((err) => console.error('MongoDB startup error:', err.message));

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Mirror the console to a file so the operator can watch what the automation is
// doing without keeping a terminal attached to the process:
//   PowerShell:  Get-Content D:\Automation\logs\backend.log -Wait -Tail 50
const LOG_DIR = path.join(__dirname, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'backend.log');
try {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 8 * 1024 * 1024) fs.writeFileSync(LOG_FILE, '');
} catch { /* logging must never crash the server */ }
const __console = { log: console.log, warn: console.warn, error: console.error };
for (const level of ['log', 'warn', 'error']) {
  console[level] = (...args) => {
    __console[level](...args);
    try {
      const text = args.map((value) => {
        if (typeof value === 'string') return value;
        try { return JSON.stringify(value); } catch { return String(value); }
      }).join(' ');
      fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${level.toUpperCase()} ${text}\n`);
    } catch { /* ignore */ }
  };
}

const app = express();
app.disable('x-powered-by');

// Live trail for the autonomous apply pipeline so the operator can see every
// browser <-> backend step in logs/backend.log.
app.use((req, res, next) => {
  if (!/^\/api\/(applications\/(auto-apply|extension)|agent)/.test(req.path)) return next();
  const startedAt = Date.now();
  res.on('finish', () => {
    console.log(`[auto] ${req.method} ${req.path} -> ${res.statusCode} (${Date.now() - startedAt}ms)`);
  });
  next();
});
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

// Multi-tenant LinkedIn session manager (per-user isolated Chrome profiles)

wss.on('error', () => {
  // Handle WS server error silently during port retry
});

const PORT = process.env.PORT || 3000;

app.disable('x-powered-by');

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    res.setHeader('Access-Control-Expose-Headers', 'X-Hamzooh-Maintenance');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
// Keep the raw body so Razorpay webhooks can be signature-verified byte-for-byte.
app.use(express.json({
  limit: '15mb',
  verify: (req, res, buf) => { req.rawBody = buf; },
}));

// ─── AI provider failures belong to the operator, not the user ───
// When the configured AI API key is rate-limited, out of quota, revoked or the
// provider is unreachable, the raw provider message must never reach a user.
// Every API error that describes a key/provider failure is replaced with the
// maintenance notice, and the dashboard shows one popup for it.
app.use(aiMaintenanceMiddleware());
// Baseline hardening: never sniff content types, never leak the app URL to
// third parties, and never let another origin frame the dashboard.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  next();
});
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

/**
 * The plan a request runs under, available to the AI engine without threading
 * a parameter through every call site. Free → gemini-2.5-flash, Pro → 2.5-pro.
 */

app.use((req, res, next) => {
  if (!req.path.startsWith('/api')) return next();
  let tier = 'legacy';
  let userId = '';
  try {
    const user = resolveUser(req);
    if (user) {
      tier = accessForUser(user).planId;
      userId = user.id;
    }
  } catch (err) {
    console.warn('[billing] plan resolution failed:', err.message);
  }
  // The Gmail mailbox follows the signed-in account of this request. A
  // request without a recognised account owns no mailbox at all.
  return gmailMailboxStorage.run({ userId }, () => aiTierStorage.run(tier, next));
});

// Subscriptions, Razorpay checkout/webhooks and the admin billing console.
registerBillingRoutes(app);

// Auth and admin routes are owned by their feature modules.
registerAuthRoutes(app);
registerAdminRoutes(app);

registerJobAutomationRoutes(app, {
  onDigestProfileSaved: (user, profile) => {
    const email = cleanString(profile?.email || user?.email, 200).toLowerCase();
    if (!email) return;
    const education = Array.isArray(profile?.education) ? profile.education : [];
    const primary = education.find((item) => item?.institution || item?.graduationYear) || {};
    upsertCandidate({
      email,
      fullName: profile?.fullName || user?.displayName || '',
      phone: profile?.phone || '',
      batch: profile?.batch || primary.graduationYear || '',
      institution: primary.institution || '',
      skills: profile?.skills || [],
    });
  },
});

// Jobs routes (posting CRUD, link import, company logo + LinkedIn discovery lookup)
// are owned by the Jobs module.
registerJobsRoutes(app);

// Employee directory routes are owned by the Jobs module.
registerEmployeeRoutes(app);

// Mail and outreach routes are owned by the Mail module.
registerMailRoutes(app);

// Resume, cover-letter, tailoring and ATS routes are owned by the Resume module.
registerResumeRoutes(app);

// WebSocket Connection handler
wss.on('connection', (ws, req) => {
  const live = liveStatusSnapshot();

  // The socket carries the page's session token, so a dashboard never receives
  // another account's LinkedIn identity in its first message.
  let socketUser = null;
  try {
    const url = new URL(req?.url || '/', 'http://localhost');
    const token = String(url.searchParams.get('token') || '').trim();
    if (token) socketUser = resolveUser({ headers: { authorization: `Bearer ${token}` } });
  } catch {
    socketUser = null;
  }

  // Remembered so per-account updates never reach another account's page.
  ws.hamzoohUserId = socketUser?.id || '';
  const ownerId = ws.hamzoohUserId;

  ws.send(
    JSON.stringify({
      type: 'init',
      data: {
        status: live.status,
        progress: live.progress,
        logs: runtime.logBuffer.slice(-100),
        connections: ownerId ? db.getAllConnections({ userId: ownerId }) : [],
        analytics: ownerId ? db.getAnalytics('all', ownerId) : db.getAnalytics('all', ''),
        accounts: socketUser ? [sessionManager.getAccount(socketUser.id)] : [],
        campaign: campaignStore.findActive(ownerId),
      },
    })
  );
});

// LinkedIn Automation routes, runtime wiring and background status sync are
// registered by the LinkedIn Automation module.
startLinkedInAutoSync();
configureLinkedInRuntime({ wss });
registerLinkedInRoutes(app);

// Surface silent browser tabs: a run whose extension stopped heartbeating is
// moved to "waiting for user" instead of looking frozen on "filling".
setInterval(() => {
  sweepSilentTasks().then((count) => {
    if (count > 0) console.log(`⏱️  Marked ${count} silent application task(s) as needs-attention.`);
  }).catch(() => { });
}, 30 * 1000);

// LinkedIn logs, start/stop, live view and campaign routes are registered by
// registerLinkedInRoutes(app) above.

// ─── Legacy owner backfill ─────────────────────────────────
// Connections and campaigns were stored install-wide before per-account
// storage. Those records are handed to the one account that was connected at
// that time, so its history is kept and every other account starts empty.
// HAMZOOH_TEST_MODE=true skips all startup writes so automated tests never
// modify real project data.
if (String(process.env.HAMZOOH_TEST_MODE || '').toLowerCase() !== 'true') {
  // The account that ran the old campaigns is the one whose history this is.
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
  if (!legacyOwner) {
    const users = listUsers();
    if (users.length === 1) legacyOwner = users[0].id || '';
  }
  if (legacyOwner) {
    setLegacyConnectionsOwner(legacyOwner);
    setLegacyCampaignOwner(legacyOwner);
    setConnectionsOwner(legacyOwner);
    // Old outreach records belong to the same account.
    const allSent = readSentEmails();
    let sentChanged = false;
    for (const record of allSent) {
      if (!record.ownerUserId) {
        record.ownerUserId = legacyOwner;
        sentChanged = true;
      }
    }
    if (sentChanged) writeSentEmails(allSent);
    console.log(`[isolation] Legacy LinkedIn and outreach data assigned to ${legacyOwner}.`);
  }
}

// A server restart kills any in-flight campaign; mark it paused so the UI can
// offer an honest "resume from saved progress" instead of showing "Running".
if (String(process.env.HAMZOOH_TEST_MODE || '').toLowerCase() !== 'true') {
  campaignStore.reconcileAfterRestart();
}

// Application tasks, vault, answer memory and auto-apply routes are registered
// by the Applications module (backend/src/modules/applications).
registerApplicationRoutes(app);

// AI chat, Copilot and model health routes are owned by the AI module.
registerAiRoutes(app);

// API 404 Fallback - Always Return JSON

app.use('/api', (req, res) => {
  res.status(404).json({ error: `API endpoint ${req.originalUrl} not found` });
});

// Global Error Handler Middleware - Always Return JSON
app.use((err, req, res, next) => {
  const status = Number(err?.status || err?.statusCode) || 500;
  if (status >= 500) console.error('Unhandled API Error:', err);
  else console.warn('Request rejected:', err?.message || err);
  res.status(status).json({ error: err?.message || 'Internal Server Error' });
});

let currentPort = Number(PORT);

// Close any open LinkedIn login windows when the server shuts down
process.on('SIGINT', async () => {
  await sessionManager.shutdown();
  process.exit(0);
});
process.on('SIGTERM', async () => {
  await sessionManager.shutdown();
  process.exit(0);
});

function startServer(portToListen) {
  server.listen(portToListen);
}

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.log(`⚠️  Port ${currentPort} is already in use. Retrying on port ${currentPort + 1}...`);
    currentPort++;
    setTimeout(() => {
      startServer(currentPort);
    }, 500);
  } else {
    console.error('❌ Server Listen Error:', err.message);
  }
});

server.on('listening', () => {
  startJobScheduler();
  console.log('');
  console.log('╔═══════════════════════════════════════════════════════════════╗');
  console.log(`║  🌐 LinkedIn Cloud Automation Web Dashboard Server Running!   ║`);
  console.log(`║  URL: http://localhost:${currentPort}                                 ║`);
  console.log('╚═══════════════════════════════════════════════════════════════╝');
  console.log('');
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('⚠️ [Process] Unhandled Promise Rejection at:', promise, 'reason:', reason);
});
process.on('uncaughtException', (err) => {
  console.error('❌ [Process] Uncaught Exception:', err);
});

startServer(currentPort);
