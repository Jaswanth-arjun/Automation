/**
 * Gmail OAuth/mailbox infrastructure, Gmail REST API operations, deterministic
 * mail signal analysis and draft templates.
 */
import fs from 'fs';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import nodemailer from 'nodemailer';
import { gmailMailboxStorage } from '../../../shared/services/request-context.js';
import { resolveUser } from '../../billing/services/entitlements.js';
import { listUsers } from '../../billing/services/store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../../../../..');



// ─── Google OAuth 2.0 Configuration & Storage ───
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || '';
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || '';
const GOOGLE_REDIRECT_URI = process.env.GOOGLE_REDIRECT_URI || 'http://localhost:3000/api/gmail/callback';
const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:5173';
const GOOGLE_LOGIN_SCOPES = 'openid email profile';
const GOOGLE_GMAIL_SCOPES = 'https://mail.google.com/ https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile';

const gmailTokensFilePath = path.join(ROOT_DIR, 'data', 'gmail_tokens.json');
if (!fs.existsSync(path.dirname(gmailTokensFilePath))) fs.mkdirSync(path.dirname(gmailTokensFilePath), { recursive: true });
if (!fs.existsSync(gmailTokensFilePath)) fs.writeFileSync(gmailTokensFilePath, '{}', 'utf8');

// ─── Per-account Gmail mailbox ───
// Every signed-in account has its own tokens. Sending mail or showing
// "Gmail connected" must never read another account's tokens, which is what a
// single shared file did.
//
// File shape: { users: { "<userId>": <tokens> }, legacy: <tokens> }
// `legacy` holds the mailbox the whole install shared before this change, and
// it stays the mailbox of server-side background jobs (no HTTP request).

function readGmailStore() {
  try {
    const raw = JSON.parse(fs.readFileSync(gmailTokensFilePath, 'utf8')) || {};
    if (raw && typeof raw === 'object' && raw.users && typeof raw.users === 'object') {
      return { users: raw.users, legacy: raw.legacy || {} };
    }
    return { users: {}, legacy: raw && typeof raw === 'object' ? raw : {} };
  } catch {
    return { users: {}, legacy: {} };
  }
}

function writeGmailStore(store) {
  fs.writeFileSync(gmailTokensFilePath, JSON.stringify(store, null, 2), 'utf8');
}

/** The mailbox this call belongs to: explicit id, then the HTTP request, then the install owner. */
function mailboxKey(explicitUserId) {
  if (typeof explicitUserId === 'string') return explicitUserId.trim();
  const ctx = gmailMailboxStorage.getStore();
  if (ctx) return ctx.userId || '';
  return '';
}

function readGmailTokens(explicitUserId) {
  const store = readGmailStore();
  if (typeof explicitUserId === 'undefined') {
    const ctx = gmailMailboxStorage.getStore();
    // A signed-out browser request owns no mailbox; only server-side background
    // jobs (no request context) fall back to the install mailbox.
    if (ctx) return ctx.userId ? (store.users[ctx.userId] || {}) : {};
    return store.legacy || {};
  }
  const key = mailboxKey(explicitUserId);
  return key ? (store.users[key] || {}) : (store.legacy || {});
}

function writeGmailTokens(first, second) {
  const store = readGmailStore();
  if (typeof first === 'string') {
    const key = first.trim();
    const tokens = second || {};
    if (key) store.users[key] = tokens; else store.legacy = tokens;
  } else {
    const ctx = gmailMailboxStorage.getStore();
    if (ctx && ctx.userId) store.users[ctx.userId] = first || {};
    else store.legacy = first || {};
  }
  writeGmailStore(store);
}

// The install-wide mailbox also belongs to the account that owns its address,
// so the current owner keeps the Gmail it already connected.
/** The install-wide mailbox (and its .env app password) belongs only to the
 *  account that owns that address, never to every visitor. */
function mayUseInstallMailbox(req) {
  if (!req) return true; // server-side job, not a request
  const owner = String(readGmailStore().legacy?.email || process.env.GMAIL_USER || '').trim().toLowerCase();
  if (!owner) return false;
  try {
    const user = resolveUser(req);
    return Boolean(user) && String(user.email || '').trim().toLowerCase() === owner;
  } catch {
    return false;
  }
}

// Changing which mailbox the app sends from needs a known owner. On a
// multi-account install a signed-out request must not rewrite the install
// mailbox (that is the owner's), and it must not wipe it on Disconnect.
function mailboxOwnerOrReject(req, res) {
  const user = resolveUser(req);
  if (user?.id) return user.id;
  if (listUsers().length > 1) {
    res.status(401).json({
      error: 'Sign in to your own account to change your mail connection.',
      code: 'auth_required',
    });
    return '';
  }
  return null; // Single-owner install: the install mailbox belongs to the owner.
}

function migrateGmailMailbox() {
  try {
    const store = readGmailStore();
    const email = String(store.legacy?.email || '').trim().toLowerCase();
    if (!email || !store.legacy?.connected) return;
    const id = `usr_${crypto.createHash('sha256').update(email).digest('hex').slice(0, 16)}`;
    if (store.users[id]) return;
    store.users[id] = store.legacy;
    writeGmailStore(store);
  } catch (err) {
    console.warn('[gmail] mailbox migration skipped:', err.message);
  }
}
migrateGmailMailbox();

async function getValidAccessToken() {
  const tokens = readGmailTokens();
  if (!tokens.connected || !tokens.refresh_token) return null;

  if (tokens.access_token && tokens.expiry_date && (tokens.expiry_date - 60000 > Date.now())) {
    return tokens.access_token;
  }

  try {
    const refreshParams = new URLSearchParams({
      client_id: GOOGLE_CLIENT_ID,
      client_secret: GOOGLE_CLIENT_SECRET,
      refresh_token: tokens.refresh_token,
      grant_type: 'refresh_token'
    });

    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: refreshParams.toString()
    });

    const data = await res.json();
    if (data.access_token) {
      tokens.access_token = data.access_token;
      tokens.expiry_date = Date.now() + (data.expires_in * 1000);
      writeGmailTokens(tokens);
      return data.access_token;
    }
  } catch (err) {
    console.error('Error refreshing Google access token:', err);
  }
  return tokens.access_token || null;
}

function buildGoogleAuthUrl(scopes, state, prompt) {
  const redirectUri = encodeURIComponent(GOOGLE_REDIRECT_URI);
  const scope = encodeURIComponent(scopes);
  return `https://accounts.google.com/o/oauth2/v2/auth?response_type=code&client_id=${GOOGLE_CLIENT_ID}&redirect_uri=${redirectUri}&scope=${scope}&access_type=offline&include_granted_scopes=false&prompt=${prompt}&state=${encodeURIComponent(state)}`;
}

async function fetchGoogleUserInfo(accessToken) {
  const userRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
    headers: { Authorization: `Bearer ${accessToken}` }
  });
  return userRes.json();
}

function decodeGmailBody(payload) {
  if (!payload) return '';
  const decode = (data) => Buffer.from(String(data).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
  if (payload.body?.data) {
    const text = decode(payload.body.data);
    return payload.mimeType === 'text/html' ? text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : text;
  }
  for (const part of payload.parts || []) {
    const text = decodeGmailBody(part);
    if (text) return text;
  }
  return '';
}

function gmailHeader(payload, name) {
  return (payload?.headers || []).find((header) => header.name.toLowerCase() === name.toLowerCase())?.value || '';
}

function parseMailboxAddress(raw) {
  const value = String(raw || '').trim();
  const match = value.match(/^(.*)<([^>]+)>\s*$/);
  if (!match) return { name: value || 'Unknown', email: value };
  return { name: match[1].replace(/"/g, '').trim() || match[2].trim(), email: match[2].trim() };
}

const PUBLIC_EMAIL_DOMAINS = new Set([
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com',
  'yahoo.com', 'icloud.com', 'me.com', 'proton.me', 'protonmail.com', 'aol.com',
  'mail.com', 'zoho.com', 'rediffmail.com', 'yandex.com', 'gmx.com', 'fastmail.com',
]);

// Applicant tracking systems send on behalf of many companies, so their domain
// must not be used as the company name.
const ATS_EMAIL_DOMAINS = new Set([
  'greenhouse.io', 'greenhouse-mail.io', 'lever.co', 'workday.com', 'myworkdayjobs.com',
  'smartrecruiters.com', 'icims.com', 'taleo.net', 'successfactors.com', 'ashbyhq.com',
  'hackerrank.com', 'codility.com', 'hirevue.com', 'naukri.com', 'unstop.com',
  'linkedin.com', 'indeed.com', 'glassdoor.com', 'wellfound.com', 'internshala.com',
  'superset.com', 'mynexthire.com', 'jobvite.com', 'bamboohr.com', 'recruitee.com',
  'freshteam.com', 'zohorecruit.com', 'keka.com', 'darwinbox.com', 'rippling.com',
]);

// Consumer/tech platforms that appear in every inbox but are not employers.
const SUPPRESS_COMPANY_DOMAINS = new Set([
  'google.com', 'microsoft.com', 'apple.com', 'github.com', 'openai.com', 'chatgpt.com',
  'anthropic.com', 'notion.so', 'slack.com', 'zoom.us', 'dropbox.com', 'amazon.com',
  'cloudflare.com', 'adobe.com', 'atlassian.com', 'meta.com', 'facebook.com',
  'instagram.com', 'twitter.com', 'x.com', 'youtube.com', 'vercel.com', 'netlify.com',
]);

function domainMatches(domain, domains) {
  if (!domain) return false;
  for (const known of domains) {
    if (domain === known || domain.endsWith(`.${known}`)) return true;
  }
  return false;
}

const SUBJECT_COMPANY_STOPWORDS = new Set([
  'connected', 'account', 'accounts', 'application', 'applications', 'interview',
  'interviews', 'referral', 'referrals', 'your', 'our', 'my', 'the', 'this',
  'that', 'thanks', 'thank', 'you', 'team', 'role', 'position', 'job', 'opportunity',
  'hiring', 'careers', 'career', 'company', 'recruiter', 'senior', 'junior',
  'internship', 'intern', 'remote', 'us', 'me', 'all', 'a', 'an',
]);

const MAIL_SIGNAL_META = {
  OFFER: { label: 'Offer', priority: 100, needsReply: true, job: true },
  INTERVIEW: { label: 'Interview', priority: 92, needsReply: true, job: true },
  ASSESSMENT: { label: 'Assessment', priority: 84, needsReply: true, job: true },
  SHORTLISTED: { label: 'Shortlisted', priority: 74, needsReply: true, job: true },
  RECRUITER: { label: 'Recruiter', priority: 62, needsReply: true, job: true },
  REJECTED: { label: 'Update', priority: 45, needsReply: false, job: true },
  APPLIED: { label: 'Applied', priority: 55, needsReply: false, job: true },
  NEWSLETTER: { label: 'Newsletter', priority: 6, needsReply: false, job: false },
  OTHER: { label: 'General', priority: 20, needsReply: false, job: false },
};

function categorizeMail(subject, snippet) {
  const text = `${subject || ''} ${snippet || ''}`.toLowerCase();
  if (/unsubscribe|newsletter|digest|roundup|weekly update/.test(text)) return 'Newsletters';
  if (/interview|recruiter|hiring|job|application|referral|career|opening|position|role/.test(text)) return 'Job/Recruitment';
  if (/notification|alert|security|no-reply|noreply|verification|receipt|invoice/.test(text)) return 'Notifications';
  if (/meeting|project|update|follow/.test(text)) return 'Work/Professional';
  return 'Uncategorized';
}

// Deterministic, explainable signal. Never calls an LLM, so it runs for every
// message and gives the UI an honest label instead of a black-box guess.
function detectMailSignal(subject, snippet, bodyText = '') {
  const text = `${subject || ''} ${snippet || ''} ${String(bodyText || '').slice(0, 2500)}`.toLowerCase();

  if (/offer letter|offer of employment|pleased to offer|delighted to offer|we are offering you/.test(text)) return 'OFFER';
  if (/\bregret\b|unfortunately|not (?:be )?(?:moving forward|selected|progressing)|unsuccessful|we have decided not|cannot offer|position has been filled/.test(text)) return 'REJECTED';
  if (/interview|technical round|hr round|schedule (?:a|your) call|hiring manager (?:would like|wants) to (?:speak|talk)|panel discussion/.test(text)) return 'INTERVIEW';
  if (/assessment|online test|coding (?:test|challenge|assignment)|hackerrank|codility|take[- ]home|aptitude test|\boa\b/.test(text)) return 'ASSESSMENT';
  if (/shortlist|selected for (?:the )?next|next round|move(?:d)? forward/.test(text)) return 'SHORTLISTED';
  if (/application (?:received|submitted)|thanks? for applying|we received your application|successfully applied/.test(text)) return 'APPLIED';
  if (/recruiter|talent acquisition|hiring manager|referral|opportunit|open role|job opening|position at/.test(text)) return 'RECRUITER';
  return 'OTHER';
}

function extractCompanyFromEmail(fromEmail, subject = '') {
  const email = String(fromEmail || '').trim().toLowerCase();
  const domain = email.includes('@') ? email.split('@').pop() : '';

  if (!domain || domainMatches(domain, PUBLIC_EMAIL_DOMAINS) || domainMatches(domain, SUPPRESS_COMPANY_DOMAINS)) {
    const match = String(subject || '').match(/\b(?:at|with|from|to)\s+([A-Z][A-Za-z0-9&.\-]{2,32})/);
    if (!match) return '';
    const candidate = match[1].replace(/[.,].*$/, '').trim();
    // Filter out common English words that follow "from/at" in ordinary prose
    // ("from Connected Account", "at Your Earliest").
    if (SUBJECT_COMPANY_STOPWORDS.has(candidate.toLowerCase())) return '';
    return candidate;
  }
  if (domainMatches(domain, ATS_EMAIL_DOMAINS)) return '';

  const skip = new Set([
    'mail', 'email', 'careers', 'career', 'jobs', 'job', 'recruiting', 'recruitment',
    'talent', 'hr', 'no-reply', 'noreply', 'notifications', 'notify', 'hello', 'team',
    'info', 'support', 'accounts', 'account', 'security', 'noreply-mail',
  ]);
  const labels = domain.split('.');
  let pick = labels[0];
  if (skip.has(pick) && labels.length > 2) pick = labels[1];
  if (!pick) return '';
  return pick
    .split(/[-_]/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

function analyzeMailSignal({ subject, snippet, bodyText, fromEmail, mailbox = 'INBOX', receivedAt }) {
  const signal = detectMailSignal(subject, snippet, bodyText);
  const meta = MAIL_SIGNAL_META[signal] || MAIL_SIGNAL_META.OTHER;
  const company = extractCompanyFromEmail(fromEmail, subject);
  const ageHours = receivedAt ? Math.max(0, (Date.now() - new Date(receivedAt).getTime()) / 3600000) : 0;
  const recencyBoost = ageHours <= 24 ? 8 : ageHours <= 72 ? 4 : 0;
  const isOutbound = mailbox === 'SENT';

  return {
    signal,
    signalLabel: meta.label,
    company,
    isJobRelated: meta.job || Boolean(company),
    needsReply: !isOutbound && meta.needsReply,
    priority: Math.max(1, Math.min(100, meta.priority + recencyBoost)),
    tags: isOutbound ? ['Sent'] : [meta.label, company].filter(Boolean),
  };
}

function findAttachmentPart(part) {
  if (!part) return false;
  if (part.filename) return true;
  return (part.parts || []).some(findAttachmentPart);
}

async function gmailApi(pathAndQuery, options = {}) {
  const token = await getValidAccessToken();
  if (!token) {
    const error = new Error('Connect Gmail on the Mail page first.');
    error.status = 401;
    throw error;
  }
  const res = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/${pathAndQuery}`, {
    method: options.method || 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await res.json();
  if (!res.ok) {
    const error = new Error(data.error?.message || 'Gmail request failed.');
    error.status = res.status;
    throw error;
  }
  return data;
}

// Dispatches emails over standard HTTPS via the official Gmail REST API
// Avoids fragile SMTP socket connection drops ("Connection closed unexpectedly")
async function sendEmailViaGmailRestApi(accessToken, { from, to, subject, text, html, attachments = [], threadId, inReplyTo, references }) {
  const transport = nodemailer.createTransport({
    streamTransport: true,
    buffer: true,
  });

  const mailOptions = {
    from,
    to,
    subject,
    text,
    html,
    attachments,
  };
  // Keep replies inside the original Gmail thread instead of starting a new one.
  if (inReplyTo) mailOptions.inReplyTo = inReplyTo;
  if (references) mailOptions.references = references;

  const compiled = await transport.sendMail(mailOptions);
  const raw = compiled.message.toString('base64url');

  const res = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ raw, ...(threadId ? { threadId } : {}) }),
  });

  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error?.message || `Gmail API send failed (${res.status})`);
  }
  return data;
}

// Small in-memory cache so a mount + a sync + a retry do not each spend the
// Gmail per-minute quota re-reading the same messages.
const gmailListCache = new Map();
const GMAIL_LIST_TTL_MS = 60 * 1000;

function friendlyGmailError(err) {
  const message = String(err?.message || '');
  if (/quota/i.test(message)) {
    return 'Gmail rate limit reached. Wait a minute, then retry — Hamzooh caches results so the next load is cheap.';
  }
  if (/invalid_grant|invalid credentials/i.test(message)) {
    return 'The Gmail connection expired. Reconnect the account to continue.';
  }
  return message || 'Gmail request failed.';
}

function invalidateMailCache() {
  gmailListCache.clear();
}

// Patch cached rows in place so a star/read does not force a full Gmail refetch,
// while archive/trash can drop the row immediately.
function patchMailCache(id, patch) {
  for (const entry of gmailListCache.values()) {
    entry.emails = entry.emails.map((email) => (email.id === id ? { ...email, ...patch } : email));
  }
}

function dropFromMailCache(id) {
  for (const entry of gmailListCache.values()) {
    entry.emails = entry.emails.filter((email) => email.id !== id);
  }
}

async function listMailbox(mailbox, size = 20, search = '') {
  const wanted = Math.min(Math.max(size, 1), 50);
  const extra = String(search || '').trim();
  const cacheKey = `${mailbox}|${wanted}|${extra}`;
  const cached = gmailListCache.get(cacheKey);
  if (cached && Date.now() - cached.at < GMAIL_LIST_TTL_MS) {
    return cached.emails.map((email) => ({ ...email }));
  }

  const baseQuery = mailbox === 'SENT' ? 'in:sent' : 'in:inbox';
  const query = extra ? `${baseQuery} ${extra}` : baseQuery;
  const list = await gmailApi(`messages?maxResults=${wanted}&q=${encodeURIComponent(query)}`);
  const ids = list.messages || [];

  // Metadata only: the list needs a subject and a sender, not the whole body.
  // Bodies are fetched lazily by GET /api/emails/:id when a message is opened.
  const headers = ['Subject', 'From', 'To', 'Message-ID', 'References']
    .map((name) => `metadataHeaders=${encodeURIComponent(name)}`)
    .join('&');

  const emails = [];
  for (let i = 0; i < ids.length; i += 5) {
    const chunk = ids.slice(i, i + 5);
    const messages = await Promise.all(
      chunk.map((item) => gmailApi(`messages/${item.id}?format=metadata&${headers}`)),
    );
    messages.forEach((message) => {
      const payload = message.payload || {};
      const subject = gmailHeader(payload, 'Subject') || '(No Subject)';
      const from = parseMailboxAddress(gmailHeader(payload, 'From'));
      const to = parseMailboxAddress(gmailHeader(payload, 'To'));
      const person = mailbox === 'SENT' ? to : from;
      const labels = message.labelIds || [];
      const receivedAt = new Date(Number(message.internalDate || Date.now())).toISOString();
      const signalInfo = analyzeMailSignal({
        subject,
        snippet: message.snippet || '',
        bodyText: '',
        fromEmail: from.email,
        mailbox,
        receivedAt,
      });

      emails.push({
        id: message.id,
        threadId: message.threadId,
        subject,
        snippet: message.snippet || '',
        bodyText: '',
        isRead: !labels.includes('UNREAD'),
        isStarred: labels.includes('STARRED'),
        aiCategory: categorizeMail(subject, message.snippet || ''),
        ...signalInfo,
        hasAttachments: findAttachmentPart(payload),
        messageIdHeader: gmailHeader(payload, 'Message-ID'),
        referencesHeader: gmailHeader(payload, 'References'),
        direction: mailbox === 'SENT' ? 'SENT' : 'INBOX',
        receivedAt,
        sentAt: receivedAt,
        senders: [person],
        senderName: person.name,
        senderEmail: person.email,
      });
    });
  }

  gmailListCache.set(cacheKey, { at: Date.now(), emails });
  return emails.map((email) => ({ ...email }));
}

// Full message body, loaded only when the user opens a message.


function validGmailId(raw) {
  const id = String(raw || '');
  if (!/^[A-Za-z0-9_-]{5,}$/.test(id)) {
    const error = new Error('Invalid Gmail message id.');
    error.status = 400;
    throw error;
  }
  return id;
}



// Deterministic drafts. Used when every AI provider is unavailable so the
// composer still opens with something editable instead of a dead end. They
// deliberately make no claims about the email's content.
function firstNameOf(raw, email) {
  const clean = String(raw || '').replace(/<.*?>/g, '').replace(/["']/g, '').trim();
  const companyish = /recruit|career|talent|hiring|team|support|help|admin|info|hello|jobs?|notif|no-?reply|mail|inc\b|labs?\b|technolog|solutions?|systems?|university|college|test|hamzooh|linkedin|indeed|glassdoor/i;
  const words = clean.split(/\s+/).filter(Boolean);

  // Only trust a display name that looks like a person's name.
  if (words.length >= 2 && words.length <= 3 && !companyish.test(clean) && !/[@\d]/.test(clean)) {
    return words[0].replace(/^./, (char) => char.toUpperCase());
  }

  // Otherwise fall back to a person-shaped address like jane.doe@ or jane_doe@.
  const local = String(email || '').split('@')[0] || '';
  const parts = local.split(/[._-]/).filter(Boolean);
  if (parts.length === 2 && /^[a-z]{2,}$/i.test(parts[0]) && /^[a-z]{2,}$/i.test(parts[1])) {
    return parts[0].replace(/^./, (char) => char.toUpperCase());
  }

  return 'there';
}

function templateReply({ subject, from, email }) {
  const topic = String(subject || '').replace(/^re:\s*/i, '').trim();
  return [
    `Hi ${firstNameOf(from, email)},`,
    '',
    topic
      ? `Thanks for your email about "${topic}". I'd like to make sure I have the details right before I respond properly.`
      : `Thanks for your email. I'd like to make sure I have the details right before I respond properly.`,
    '',
    'Could you confirm any next steps or deadlines I should be aware of?',
    '',
    'Best regards,',
  ].join('\n');
}

function templateFollowUp({ subject }) {
  const topic = String(subject || '').replace(/^(re|following up):\s*/i, '').trim();
  return [
    'Hi,',
    '',
    topic
      ? `I wanted to follow up on my earlier email about "${topic}".`
      : 'I wanted to follow up on my earlier email.',
    '',
    "I know you're busy — if it's easier, just let me know the best next step and I'll take it from there.",
    '',
    'Best regards,',
  ].join('\n');
}



export {
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
  GOOGLE_REDIRECT_URI,
  FRONTEND_URL,
  GOOGLE_LOGIN_SCOPES,
  GOOGLE_GMAIL_SCOPES,
  gmailTokensFilePath,
  readGmailStore,
  writeGmailStore,
  mailboxKey,
  readGmailTokens,
  writeGmailTokens,
  mayUseInstallMailbox,
  mailboxOwnerOrReject,
  migrateGmailMailbox,
  getValidAccessToken,
  buildGoogleAuthUrl,
  fetchGoogleUserInfo,
  decodeGmailBody,
  gmailHeader,
  parseMailboxAddress,
  PUBLIC_EMAIL_DOMAINS,
  ATS_EMAIL_DOMAINS,
  SUPPRESS_COMPANY_DOMAINS,
  domainMatches,
  SUBJECT_COMPANY_STOPWORDS,
  MAIL_SIGNAL_META,
  categorizeMail,
  detectMailSignal,
  extractCompanyFromEmail,
  analyzeMailSignal,
  findAttachmentPart,
  gmailApi,
  sendEmailViaGmailRestApi,
  gmailListCache,
  GMAIL_LIST_TTL_MS,
  friendlyGmailError,
  invalidateMailCache,
  patchMailCache,
  dropFromMailCache,
  listMailbox,
  validGmailId,
  firstNameOf,
  templateReply,
  templateFollowUp,
};
