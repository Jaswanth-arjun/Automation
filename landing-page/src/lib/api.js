import { readScoped, writeScoped, currentAccountId } from './accountStorage.js';
import { DEFAULT_PROFILE } from './mockData.js';
import { graduationYearFrom, resolveGraduationBatch } from './educationYears.js';
import {
  EXPIRED_APPLICATIONS_KEY,
  buildJobSnapshot,
  extractDeadlineAt,
  reconcileApplications,
  applicationToJob,
  isAppliedApplication,
  tombstoneMatches,
} from './applicationLifecycle.js';

const HAMZOOH_API = '';
const LINKEDIN_API = '/linkedin-api';

function getToken() {
  return localStorage.getItem('hamzooh_token') || localStorage.getItem('hamzo_token') || localStorage.getItem('mailmind_token');
}

/** Auth headers for the few plain `fetch` calls (the saved-answers vault). */
export function authHeaders() {
  const token = getToken();
  return token && token !== 'demo_token' ? { Authorization: `Bearer ${token}` } : {};
}

/**
 * Cloudflare/proxy error pages are HTML, not JSON. Showing the raw page in the
 * dashboard looked like a crash ("<!DOCTYPE html>..."), so turn HTML bodies
 * into a short human message instead.
 */
function htmlErrorMessage(text) {
  const raw = String(text || '');
  if (!/<(?:!doctype|html|head|body|title|div|h1)\b/i.test(raw)) return '';
  const title = (raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const heading = (raw.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1] || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const label = `${title} ${heading}`;
  if (/524|timeout|timed out/i.test(label) || /524:\s*A timeout occurred/i.test(raw)) {
    return 'The server took too long to respond. Please try again in a moment.';
  }
  if (/access denied|attention required|just a moment|cloudflare/i.test(label)) {
    return 'The request was blocked by the server proxy. Refresh the page and try again.';
  }
  if (title) return title.slice(0, 180);
  if (heading) return heading.slice(0, 180);
  return 'The server returned an HTML error page instead of a JSON response. Please try again.';
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Resume tailoring now runs as a background job (long runs exceed Cloudflare's
 * request timeout). Poll until it finishes and return the same payload the old
 * synchronous endpoint returned.
 */
async function waitForTailorJob(key, { onProgress } = {}) {
  const deadline = Date.now() + 15 * 60 * 1000;
  let transientFailures = 0;
  while (Date.now() < deadline) {
    try {
      const data = await apiFetch('', `/api/external-job/tailor/jobs/${encodeURIComponent(key)}`, { cache: 'no-store' });
      transientFailures = 0;
      if (data?.running) {
        if (typeof onProgress === 'function' && data?.job?.progress) {
          try { onProgress(data.job.progress); } catch { /* UI progress is best-effort */ }
        }
      } else {
        if (data?.result) return data.result;
        throw new Error('The tailoring job finished without a result. Please try again.');
      }
    } catch (err) {
      const status = Number(err?.status) || 0;
      const gatewayError = !status || status === 502 || status === 504 || status === 524;
      if (gatewayError && transientFailures < 5) {
        transientFailures += 1;
        await sleep(Math.min(8000, 1500 * transientFailures));
        continue;
      }
      throw err;
    }
    await sleep(1500);
  }
  throw new Error('Resume tailoring is taking too long. Please try again in a moment.');
}

export async function apiFetch(baseUrl, path, options = {}) {
  const token = getToken();
  const headers = {
    'Content-Type': 'application/json',
    ...(token && token !== 'demo_token' ? { Authorization: `Bearer ${token}` } : {}),
    ...(options.headers || {}),
  };
  const res = await fetch(`${baseUrl}${path}`, { ...options, headers });
  if (!res.ok) {
    const text = await res.text();
    let message = `Request failed (${res.status})`;
    let payload = null;
    try {
      payload = JSON.parse(text);
      message = payload.error || payload.message || message;
    } catch {
      const htmlMessage = htmlErrorMessage(text);
      if (htmlMessage) message = htmlMessage;
      else if (text) message = text.slice(0, 300);
    }
    const error = new Error(message);
    error.status = res.status;
    if (payload) {
      error.code = payload.code || '';
      error.uncertain = Boolean(payload.uncertain);
      error.payload = payload;
      error.missing = payload.missing || undefined;
    }
    throw error;
  }
  const text = await res.text();
  if (text && /^\s*</.test(text)) {
    throw new Error(htmlErrorMessage(text) || 'The server returned an HTML page instead of JSON. Please try again.');
  }
  return text ? JSON.parse(text) : {};
}

export const api = {
  // Auth
  getAuthUrl: () => apiFetch(HAMZOOH_API, '/api/gmail/auth-url'),

  // Saved tailoring report (carries the source resume text for the keyword audit)
  getTailorReport: (jobId) => apiFetch(HAMZOOH_API, `/api/tailor-reports/${encodeURIComponent(jobId)}`),

  // Dashboard / User
  getDashboard: () => apiFetch(HAMZOOH_API, '/api/dashboard'),

  // Gmail & Hamzooh AI
  triggerSync: () => apiFetch(HAMZOOH_API, '/api/gmail/sync', { method: 'POST' }),
  getSyncStatus: () => apiFetch(HAMZOOH_API, '/api/gmail/sync-status'),
  summarizeMail: (mail) => apiFetch(HAMZOOH_API, '/api/ai/mail/summarize', { method: 'POST', body: JSON.stringify(mail) }),
  generateMailReply: (mail) => apiFetch(HAMZOOH_API, '/api/ai/mail/reply', { method: 'POST', body: JSON.stringify(mail) }),
  generateFollowUp: (mail) => apiFetch(HAMZOOH_API, '/api/ai/mail/followup', { method: 'POST', body: JSON.stringify(mail) }),
  sendFollowUp: (payload) => apiFetch(HAMZOOH_API, '/api/ai/mail/followup/send', { method: 'POST', body: JSON.stringify(payload) }),
  generateConversationReply: (payload) => apiFetch(HAMZOOH_API, '/api/ai/conversation/reply', { method: 'POST', body: JSON.stringify(payload) }),
  getContactThread: (email) => apiFetch(HAMZOOH_API, `/api/contact/thread?email=${encodeURIComponent(email)}`),
  sendReply: (payload) => apiFetch(HAMZOOH_API, '/api/reply/send', { method: 'POST', body: JSON.stringify(payload) }),
  getEmails: (page = 0, size = 20, category = '', mailbox = '', label = '', q = '') => {
    const params = new URLSearchParams({ page: String(page), size: String(size) });
    if (category) params.set('category', category);
    if (mailbox) params.set('mailbox', mailbox);
    if (label) params.set('label', label);
    if (q) params.set('q', q);
    return apiFetch(HAMZOOH_API, `/api/emails?${params}`);
  },
  getEmail: (id) => apiFetch(HAMZOOH_API, `/api/emails/${id}`),
  getThread: (threadId) => apiFetch(HAMZOOH_API, `/api/threads/${threadId}`),
  toggleStar: (id, starred) => apiFetch(HAMZOOH_API, `/api/emails/${id}/star?starred=${starred}`, { method: 'POST' }),
  markRead: (id, read = true) => apiFetch(HAMZOOH_API, `/api/emails/${id}/read?read=${read}`, { method: 'POST' }),
  trashEmail: (id) => apiFetch(HAMZOOH_API, `/api/emails/${id}/trash`, { method: 'POST' }),
  snoozeEmail: (id) => apiFetch(HAMZOOH_API, `/api/emails/${id}/snooze`, { method: 'POST' }),
  archiveEmail: (id) => apiFetch(HAMZOOH_API, `/api/emails/${id}/archive`, { method: 'POST' }),
  disconnectGmail: () => apiFetch(HAMZOOH_API, '/api/gmail/disconnect', { method: 'POST' }),
  summarizeEmail: (emailId) => apiFetch(HAMZOOH_API, `/api/ai/summarize/email/${emailId}`, { method: 'POST' }),
  summarizeThread: (threadId) => apiFetch(HAMZOOH_API, `/api/ai/summarize/thread/${threadId}`, { method: 'POST' }),
  generateDraft: (prompt, recipientEmails = [], subject = '') =>
    apiFetch(HAMZOOH_API, '/api/drafts/generate', { method: 'POST', body: JSON.stringify({ prompt, recipientEmails, subject }) }),
  sendDraft: (draftId, subject, bodyText, recipientEmails) =>
    apiFetch(HAMZOOH_API, '/api/drafts/send', { method: 'POST', body: JSON.stringify({ draftId, subject, bodyText, recipientEmails }) }),
  generateReply: (emailId, threadId, instruction) =>
    apiFetch(HAMZOOH_API, '/api/reply/generate', { method: 'POST', body: JSON.stringify({ emailId, threadId, instruction }) }),
  replySend: (payload) => apiFetch(HAMZOOH_API, '/api/reply/send', { method: 'POST', body: JSON.stringify(payload) }),
  chatMail: (question, sessionId = '', threadId = '') =>
    apiFetch(HAMZOOH_API, '/api/chat/query', { method: 'POST', body: JSON.stringify({ question, sessionId, threadId }) }),

  // LinkedIn automation
  getLinkedInStatus: () => apiFetch(LINKEDIN_API, '/api/status'),
  getLinkedInConnections: (filter = {}) => {
    const params = new URLSearchParams(filter);
    return apiFetch(LINKEDIN_API, `/api/connections?${params}`);
  },
  getLinkedInAnalytics: (company = 'all') => {
    const params = new URLSearchParams();
    if (company && company !== 'all') params.set('company', company);
    const query = params.toString();
    return apiFetch(LINKEDIN_API, `/api/analytics${query ? `?${query}` : ''}`);
  },
  getLinkedInLogs: () => apiFetch(LINKEDIN_API, '/api/logs'),
  startLinkedIn: (config) => apiFetch(LINKEDIN_API, '/api/start', { method: 'POST', body: JSON.stringify(config) }),
  stopLinkedIn: () => apiFetch(LINKEDIN_API, '/api/stop', { method: 'POST' }),
  syncLinkedInStatus: (userId) => apiFetch(LINKEDIN_API, '/api/sync-status', { method: 'POST', body: JSON.stringify({ userId }) }),

  // Multi-stage referral campaign (persistent, backend-executed)
  listCampaigns: () => apiFetch(LINKEDIN_API, '/api/campaigns'),
  getActiveCampaign: () => apiFetch(LINKEDIN_API, '/api/campaigns/active'),
  getCampaign: (id) => apiFetch(LINKEDIN_API, `/api/campaigns/${encodeURIComponent(id)}`),
  startCampaign: (payload) => apiFetch(LINKEDIN_API, '/api/campaigns', { method: 'POST', body: JSON.stringify(payload) }),
  pauseCampaign: (id) => apiFetch(LINKEDIN_API, `/api/campaigns/${encodeURIComponent(id)}/pause`, { method: 'POST' }),
  resumeCampaign: (id, payload = {}) => apiFetch(LINKEDIN_API, `/api/campaigns/${encodeURIComponent(id)}/resume`, { method: 'POST', body: JSON.stringify(payload) }),
  stopCampaign: (id) => apiFetch(LINKEDIN_API, `/api/campaigns/${encodeURIComponent(id)}/stop`, { method: 'POST' }),
  // Watch Automation: a mirror of the page the campaign engine is working in.
  getCampaignLive: (id) => apiFetch(LINKEDIN_API, `/api/campaigns/${encodeURIComponent(id)}/live`),
  // Loaded as an <img>, which cannot send an Authorization header. The token
  // and cache-buster must be separate query params (`?token=...&t=...`), or the
  // token becomes `TOKEN?t=...` and the frame request is rejected as another
  // account's campaign.
  campaignLiveFrameUrl: (id, cacheBust = '') => {
    const base = `${LINKEDIN_API}/api/campaigns/${encodeURIComponent(id)}/live/frame?token=${encodeURIComponent(getToken() || '')}`;
    return cacheBust === '' || cacheBust === null || cacheBust === undefined
      ? base
      : `${base}&t=${encodeURIComponent(cacheBust)}`;
  },

  // Per-user LinkedIn account connect
  // No `'default'` fallback: an empty id must ask the server for "nobody", not
  // for a profile that every account would share.
  getLinkedInAccount: (userId) => apiFetch(LINKEDIN_API, `/api/linkedin-account?userId=${encodeURIComponent(userId || '')}`),
  connectLinkedIn: (userId) => apiFetch(LINKEDIN_API, '/api/linkedin/connect', { method: 'POST', body: JSON.stringify({ userId }) }),
  linkedInLoginFrameUrl: (userId) => `${LINKEDIN_API}/api/linkedin/login-frame?userId=${encodeURIComponent(userId)}`,
  sendLinkedInLoginInput: (payload) => apiFetch(LINKEDIN_API, '/api/linkedin/login-input', { method: 'POST', body: JSON.stringify(payload) }),
  connectLinkedInCookie: (userId, liAt, options = {}) => apiFetch(LINKEDIN_API, '/api/linkedin/connect-cookie', {
    method: 'POST',
    body: JSON.stringify({ userId, liAt, freshLogin: options.freshLogin === true }),
  }),
  disconnectLinkedIn: (userId) => apiFetch(LINKEDIN_API, '/api/linkedin/disconnect', { method: 'POST', body: JSON.stringify({ userId }) }),
  verifyLinkedIn: (userId) => apiFetch(LINKEDIN_API, '/api/linkedin/verify', { method: 'POST', body: JSON.stringify({ userId }) }),
  // Live conversation with one contact, from the user's own LinkedIn account
  getLinkedInThread: (payload) => apiFetch(LINKEDIN_API, '/api/linkedin/thread', { method: 'POST', body: JSON.stringify(payload) }),
  sendLinkedInMessage: (payload) => apiFetch(LINKEDIN_API, '/api/linkedin/send-message', { method: 'POST', body: JSON.stringify(payload) }),

  // Real Email Outreach API
  getGmailConfig: () => apiFetch('', '/api/config/gmail'),
  saveGmailConfig: (payload) => apiFetch('', '/api/config/gmail', { method: 'POST', body: JSON.stringify(payload) }),
  sendReferralEmail: (payload) => apiFetch('', '/api/send-email', { method: 'POST', body: JSON.stringify(payload) }),
  rewriteReferralEmail: (payload) => apiFetch('', '/api/referral/rewrite', { method: 'POST', body: JSON.stringify(payload) }),
  getEmployees: (company = '') => apiFetch('', `/api/employees${company ? `?company=${encodeURIComponent(company)}` : ''}`),
  discoverEmployees: (payload) => apiFetch('', '/api/employees/discover', { method: 'POST', body: JSON.stringify(payload) }),
  addEmployee: (payload) => apiFetch('', '/api/employees', { method: 'POST', body: JSON.stringify(payload) }),
  restoreEmployees: (employees) => apiFetch('', '/api/employees/bulk', { method: 'POST', body: JSON.stringify({ employees }) }),
  deleteEmployee: (id) => apiFetch('', `/api/employees/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  getSentEmails: () => apiFetch('', '/api/sent-emails'),
  tailorExternalJob: async (payload, options = {}) => {
    const started = await apiFetch('', '/api/external-job/tailor', { method: 'POST', body: JSON.stringify(payload) });
    if (started?.started && started?.job?.key) return waitForTailorJob(started.job.key, options);
    return started;
  },
  generateCoverLetter: (payload) => apiFetch('', '/api/cover-letter/generate', { method: 'POST', body: JSON.stringify(payload) }),
  renderCoverLetterPdf: (payload) => apiFetch('', '/api/cover-letter/render-pdf', { method: 'POST', body: JSON.stringify(payload) }),
  renderEditedResumePdf: (html) => apiFetch('', '/api/resume/render-edited-pdf', { method: 'POST', body: JSON.stringify({ html }) }),

  // Auto-Apply (Puppeteer engine)
  autoApply: (payload) => apiFetch('', '/api/auto-apply', { method: 'POST', body: JSON.stringify(payload) }),
  autoApplyClose: () => apiFetch('', '/api/auto-apply/close', { method: 'POST' }),
  provideAutoApplyInput: (payload) => apiFetch('', '/api/auto-apply/provide-input', { method: 'POST', body: JSON.stringify(payload) }),

  // Autonomous Auto Apply with AI (Chrome extension executes, backend owns task state)
  startAutoApply: (payload) => apiFetch('', '/api/applications/auto-apply/start', { method: 'POST', body: JSON.stringify(payload) }),
  extensionHeartbeat: (taskId, token, payload = {}) => apiFetch('', '/api/applications/extension/heartbeat', {
    method: 'POST',
    body: JSON.stringify({ taskId, token, ...payload }),
  }),
  getApplicationTask: (taskId) => apiFetch('', `/api/applications/tasks/${encodeURIComponent(taskId)}`),
  getActiveApplicationTask: () => apiFetch('', '/api/applications/tasks/active'),
  listApplicationTasks: (limit = 50) => apiFetch('', `/api/applications/tasks?limit=${encodeURIComponent(limit)}`),
  getApplicationReview: (taskId) => apiFetch('', `/api/applications/tasks/${encodeURIComponent(taskId)}/review`),
  pauseApplicationTask: (taskId) => apiFetch('', `/api/applications/tasks/${encodeURIComponent(taskId)}/pause`, { method: 'POST' }),
  resumeApplicationTask: (taskId) => apiFetch('', `/api/applications/tasks/${encodeURIComponent(taskId)}/resume`, { method: 'POST' }),
  cancelApplicationTask: (taskId, reason = '') => apiFetch('', `/api/applications/tasks/${encodeURIComponent(taskId)}/cancel`, { method: 'POST', body: JSON.stringify({ reason }) }),
  approveApplicationTask: (taskId) => apiFetch('', `/api/applications/tasks/${encodeURIComponent(taskId)}/approve`, { method: 'POST' }),
  markApplicationTaskSubmitted: (taskId, details = {}) => apiFetch('', `/api/applications/tasks/${encodeURIComponent(taskId)}/mark-submitted`, { method: 'POST', body: JSON.stringify(details) }),
  answerApplicationQuestion: (taskId, questionId, payload) => apiFetch(
    '',
    `/api/applications/tasks/${encodeURIComponent(taskId)}/questions/${encodeURIComponent(questionId)}/answer`,
    { method: 'POST', body: JSON.stringify(payload) },
  ),

  // Saved answer memory
  listAnswerMemory: () => apiFetch('', '/api/answer-memory'),
  saveAnswerMemory: (payload) => apiFetch('', '/api/answer-memory', { method: 'POST', body: JSON.stringify(payload) }),
  updateAnswerMemory: (id, payload) => apiFetch('', `/api/answer-memory/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(payload) }),
  deleteAnswerMemory: (id) => apiFetch('', `/api/answer-memory/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  lookupAnswerMemory: (question, options = []) => apiFetch('', '/api/answer-memory/lookup', { method: 'POST', body: JSON.stringify({ question, options }) }),
  getAiUsage: (taskId = '') => apiFetch('', `/api/ai/usage${taskId ? `?taskId=${encodeURIComponent(taskId)}` : ''}`),
  getAiModels: () => apiFetch('', '/api/ai/models'),
};

const EMPLOYEE_CACHE_KEY = 'hamzooh_employees';

export const employeeStore = {
  getAll() {
    try {
      const raw = localStorage.getItem(EMPLOYEE_CACHE_KEY);
      const list = raw ? JSON.parse(raw) : [];
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  },
  saveAll(list) {
    localStorage.setItem(EMPLOYEE_CACHE_KEY, JSON.stringify(list));
    return list;
  },
};

// Profile (localStorage)
export const profileStore = {
  get() {
    const raw = readScoped('wayin_profile');
    if (!raw) return null;
    let saved = null;
    try {
      saved = JSON.parse(raw);
    } catch {
      return null;
    }
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return null;
    // A saved profile can be partial (written before a field existed, or by an
    // import). Fill every list and object field, so `.map()` on the page never
    // hits undefined and the page cannot go blank.
    return {
      ...DEFAULT_PROFILE,
      ...saved,
      links: { ...DEFAULT_PROFILE.links, ...(saved.links || {}) },
      preferences: { ...DEFAULT_PROFILE.preferences, ...(saved.preferences || {}) },
      skills: Array.isArray(saved.skills) ? saved.skills : [],
      education: Array.isArray(saved.education) ? saved.education : [],
      experience: Array.isArray(saved.experience) ? saved.experience : [],
      projects: Array.isArray(saved.projects) ? saved.projects : [],
    };
  },
  save(profile) {
    writeScoped('wayin_profile', JSON.stringify({ ...profile, updatedAt: new Date().toISOString() }));
    window.dispatchEvent(new Event('profile_updated'));
    return profile;
  },
};

// Candidate database — every profile save refreshes the admin's batch-wise list.
export const candidateStore = {
  syncProfile(profile = {}) {
    const education = Array.isArray(profile.education) ? profile.education : [];
    const primaryEducation = education.find((item) => item?.institution || item?.graduationYear) || {};
    const batch = explicitBatchYear(profile) || resolveGraduationBatch(profile) || String(profile.batch || primaryEducation.graduationYear || '').trim();
    const payload = {
      email: String(profile.email || '').trim(),
      fullName: String(profile.fullName || '').trim(),
      phone: String(profile.phone || '').trim(),
      batch,
      institution: String(primaryEducation.institution || profile.institution || '').trim(),
      skills: Array.isArray(profile.skills) ? profile.skills : [],
    };
    if (!payload.email) return Promise.resolve({ ok: false, skipped: true });
    return apiFetch(HAMZOOH_API, '/api/candidates/sync', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  list({ batch = '', search = '' } = {}) {
    const params = new URLSearchParams();
    if (batch && batch !== 'ALL') params.set('batch', batch);
    if (search) params.set('search', search);
    const query = params.toString();
    return apiFetch(HAMZOOH_API, `/api/candidates${query ? `?${query}` : ''}`);
  },
  broadcast(payload) {
    return apiFetch(HAMZOOH_API, '/api/admin/broadcast-batch-mail', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  sentBroadcasts() {
    return apiFetch(HAMZOOH_API, '/api/admin/sent-broadcasts');
  },
};

/* ------------------------------------------------------------------ */
/* Daily job digest sync                                               */
/* ------------------------------------------------------------------ */

const DIGEST_DATA_URL_RE = /data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,[a-z0-9+/=]+/gi;

function digestText(value, max = 500) {
  return String(value ?? '').replace(DIGEST_DATA_URL_RE, ' ').trim().slice(0, max);
}

function digestUrl(value) {
  const raw = digestText(value, 500);
  if (!raw) return '';
  try {
    const url = new URL(raw);
    return /^https?:$/i.test(url.protocol) ? url.toString() : '';
  } catch {
    return '';
  }
}

function digestStringList(value, max = 80) {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, max)
    .map((item) => digestText(typeof item === 'string' ? item : item?.name, 80))
    .filter(Boolean);
}

/** Build a compact digest payload without PDF/base64 blobs. */
// The batch the user picked in Profile wins over the education year, so a
// manual batch change reaches the digest and the admin candidates list.
function explicitBatchYear(profile = {}) {
  const match = String(profile?.batch || '').match(/\b(?:19|20)\d{2}\b/);
  return match ? match[0] : '';
}

export function buildDigestPayload(profile, resume) {
  const src = profile && typeof profile === 'object' ? profile : {};
  const links = src.links && typeof src.links === 'object' ? src.links : {};
  const prefs = src.preferences && typeof src.preferences === 'object' ? src.preferences : {};
  const cleanProfile = {
    fullName: digestText(src.fullName, 120),
    email: digestText(src.email, 160).toLowerCase(),
    phone: digestText(src.phone, 40),
    location: digestText(src.location, 120),
    batch: explicitBatchYear(src) || resolveGraduationBatch(src) || digestText(src.batch, 20),
    yearsOfExperience: Number.isFinite(Number(src.yearsOfExperience)) ? Number(src.yearsOfExperience) : 0,
    skills: digestStringList(src.skills, 100),
    education: Array.isArray(src.education)
      ? src.education.slice(0, 12).map((item) => ({
          institution: digestText(item?.institution, 160),
          degree: digestText(item?.degree, 120),
          branch: digestText(item?.branch || item?.field || item?.specialization, 120),
          graduationYear: digestText(graduationYearFrom(item?.graduationYear || item?.endYear || item?.year || item?.dates), 20),
          cgpa: digestText(item?.cgpa || item?.grade || item?.percentage, 30),
        })).filter((item) => item.institution || item.degree || item.branch || item.graduationYear)
      : [],
    experience: Array.isArray(src.experience)
      ? src.experience.slice(0, 20).map((item) => ({
          title: digestText(item?.title || item?.role, 140),
          company: digestText(item?.company, 140),
          duration: digestText(item?.duration || item?.period, 80),
          description: digestText(item?.description, 2500),
        })).filter((item) => item.title || item.company || item.description)
      : [],
    projects: Array.isArray(src.projects)
      ? src.projects.slice(0, 20).map((item) => ({
          title: digestText(item?.title || item?.name, 140),
          technologies: digestText(item?.technologies || item?.techStack || item?.tech, 240),
          description: digestText(item?.description, 2500),
          link: digestUrl(item?.link || item?.url),
        })).filter((item) => item.title || item.description || item.technologies)
      : [],
    links: {
      github: digestUrl(links.github),
      linkedin: digestUrl(links.linkedin),
      portfolio: digestUrl(links.portfolio),
      other: digestUrl(links.other),
    },
    preferences: {
      roles: digestStringList(prefs.roles, 20),
      locations: digestStringList(prefs.locations, 20),
      jobTypes: digestStringList(prefs.jobTypes, 10),
      minExperience: Number.isFinite(Number(prefs.minExperience)) ? Number(prefs.minExperience) : 0,
    },
  };

  let cleanResume = null;
  const resumeText = digestText(resume?.text, 80000);
  if (resumeText) {
    cleanResume = {
      name: digestText(resume?.name || resume?.fileName, 160),
      uploadedAt: digestText(resume?.uploadedAt, 60),
      text: resumeText,
    };
  } else {
    const profileResumeText = digestText(src.resume?.text, 80000);
    if (profileResumeText) {
      cleanResume = {
        name: digestText(src.resume?.fileName || src.resume?.name, 160),
        uploadedAt: digestText(src.resume?.uploadedAt, 60),
        text: profileResumeText,
      };
    }
  }
  return { profile: cleanProfile, resume: cleanResume };
}

let lastDigestSyncSignature = '';
let digestSyncInFlight = null;

export const digestStore = {
  /** Push the signed-in user's profile + active resume for daily matching. */
  sync() {
    const token = getToken();
    if (!token || token === 'demo_token') return Promise.resolve({ ok: false, skipped: true, reason: 'not-signed-in' });
    const profile = profileStore.get() || {};
    const resumes = resumeStore.getAll();
    const active = resumes.find((item) => item.isActive) || resumes[0] || null;
    const payload = buildDigestPayload(profile, active);
    const signature = `${currentAccountId()}|${JSON.stringify(payload)}`;
    if (signature === lastDigestSyncSignature) return Promise.resolve({ ok: true, skipped: true, reason: 'unchanged' });
    if (digestSyncInFlight && digestSyncInFlight.signature === signature) return digestSyncInFlight.promise;
    const promise = apiFetch(HAMZOOH_API, '/api/me/digest', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }).then((result) => {
      if (result?.ok) lastDigestSyncSignature = signature;
      return result;
    }).finally(() => {
      if (digestSyncInFlight && digestSyncInFlight.signature === signature) digestSyncInFlight = null;
    });
    digestSyncInFlight = { signature, promise };
    return promise;
  },
  resetForTests() {
    lastDigestSyncSignature = '';
    digestSyncInFlight = null;
  },
};

// LinkedIn campaign form values, shared so the Apply tab and the LinkedIn
// Automation page always launch with the same company / role / filters.
const CAMPAIGN_PREFS_KEY = 'wayin_linkedin_campaign_prefs';
export const campaignPrefsStore = {
  get() {
    try {
      const raw = readScoped(CAMPAIGN_PREFS_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  },
  save(prefs) {
    const next = { ...(this.get() || {}), ...prefs, updatedAt: new Date().toISOString() };
    writeScoped(CAMPAIGN_PREFS_KEY, JSON.stringify(next));
    window.dispatchEvent(new Event('campaign_prefs_updated'));
    return next;
  },
};

export function formatAccountName(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let str = raw.trim();
  if (str.includes('@')) {
    str = str.split('@')[0];
  }

  // If already a clean spaced name without numbers (e.g. "Nelluru Jaswanth"), return capitalized words
  if (!/\d/.test(str) && str.includes(' ')) {
    return str
      .split(/\s+/)
      .map((w) => (w.toLowerCase() === 'nlr' ? 'Nelluru' : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()))
      .join(' ');
  }

  // Remove trailing years/digits (e.g. 2004, 123, 20)
  str = str.replace(/\d+$/g, '').replace(/^[._-]+|[._-]+$/g, '');

  // If there are separators (. - _)
  if (/[._-]/.test(str)) {
    const parts = str.split(/[._-]+/).filter(Boolean);
    return parts
      .map((part) => {
        const lower = part.toLowerCase();
        if (lower === 'nlr') return 'Nelluru';
        return lower.charAt(0).toUpperCase() + lower.slice(1);
      })
      .join(' ');
  }

  // If no separators, detect common name roots:
  const lower = str.toLowerCase();
  if (lower.startsWith('nlr') && lower.length > 3) {
    const rest = lower.slice(3);
    return 'Nelluru ' + rest.charAt(0).toUpperCase() + rest.slice(1);
  }
  if (lower.startsWith('nelluru') && lower.length > 7) {
    const rest = lower.slice(7);
    return 'Nelluru ' + rest.charAt(0).toUpperCase() + rest.slice(1);
  }
  if (lower.startsWith('jaswanth') && lower.length > 8) {
    const rest = lower.slice(8);
    return 'Jaswanth ' + rest.charAt(0).toUpperCase() + rest.slice(1);
  }
  if (lower.startsWith('jaswant') && lower.length > 7) {
    const rest = lower.slice(7);
    return 'Jaswanth ' + rest.charAt(0).toUpperCase() + rest.slice(1);
  }
  if (lower.startsWith('puchakayala') && lower.length > 11) {
    const rest = lower.slice(11);
    return 'Puchakayala ' + rest.charAt(0).toUpperCase() + rest.slice(1);
  }

  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

export function getUserName(user, profile) {
  const savedProfile = profile !== undefined ? profile : profileStore.get();
  if (savedProfile?.fullName && savedProfile.fullName.trim() && savedProfile.fullName.trim() !== 'Your Name') {
    return savedProfile.fullName.trim();
  }

  if (user?.displayName && user.displayName.trim() && !user.displayName.includes('@')) {
    return formatAccountName(user.displayName);
  }

  const email = user?.email || user?.gmailEmail || savedProfile?.email || '';
  if (email) {
    return formatAccountName(email);
  }

  return 'User';
}

export function getEmailUsername(user, profile) {
  return getUserName(user, profile);
}


// Resume (localStorage)
export const resumeStore = {
  getAll() {
    const raw = readScoped('wayin_resumes');
    const all = raw ? JSON.parse(raw) : [];
    // An uploaded resume stays the active one until the user picks another,
    // so never leave the list without an active entry.
    if (all.length && !all.some((r) => r.isActive)) {
      all[0] = { ...all[0], isActive: true };
      writeScoped('wayin_resumes', JSON.stringify(all));
    }
    return all;
  },
  add(resume) {
    const all = this.getAll();
    const makeActive = Boolean(resume.isActive || resume.makeActive) || all.length === 0;
    const next = makeActive ? all.map((r) => ({ ...r, isActive: false })) : all;
    next.push({ ...resume, id: Date.now().toString(), uploadedAt: new Date().toISOString(), isActive: makeActive });
    writeScoped('wayin_resumes', JSON.stringify(next));
    window.dispatchEvent(new Event('resumes_updated'));
    return next;
  },
  setActive(id) {
    const all = this.getAll().map(r => ({ ...r, isActive: r.id === id }));
    writeScoped('wayin_resumes', JSON.stringify(all));
    window.dispatchEvent(new Event('resumes_updated'));
    return all;
  },
  remove(id) {
    let all = this.getAll().filter(r => r.id !== id);
    if (all.length && !all.some(r => r.isActive)) all = all.map((r, i) => ({ ...r, isActive: i === 0 }));
    writeScoped('wayin_resumes', JSON.stringify(all));
    window.dispatchEvent(new Event('resumes_updated'));
    return all;
  },
};

// Applications (localStorage)
function saveApplications(all) {
  writeScoped('wayin_applications', JSON.stringify(all));
  window.dispatchEvent(new Event('applications_updated'));
  return all;
}

function readApplicationTombstones() {
  try {
    const raw = readScoped(EXPIRED_APPLICATIONS_KEY);
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list.filter((item) => item && typeof item === 'object') : [];
  } catch {
    return [];
  }
}

function writeApplicationTombstones(list) {
  try {
    writeScoped(EXPIRED_APPLICATIONS_KEY, JSON.stringify((Array.isArray(list) ? list : []).slice(-200)));
  } catch { /* storage blocked/full: expiry still hides the removed application */ }
}

function mergeApplicationTombstones(existing, added) {
  const next = [...(Array.isArray(existing) ? existing : [])];
  for (const item of Array.isArray(added) ? added : []) {
    if (!item) continue;
    const index = next.findIndex((current) => tombstoneMatches(current, item) || tombstoneMatches(item, current));
    if (index >= 0) next[index] = { ...next[index], ...item };
    else next.push(item);
  }
  return next.slice(-200);
}

function clearMatchingApplicationTombstones(candidate) {
  const current = readApplicationTombstones();
  const next = current.filter((item) => !tombstoneMatches(item, candidate));
  if (next.length !== current.length) writeApplicationTombstones(next);
}

function applicationTombstoneCandidate(application, snapshot) {
  return {
    jobId: application?.jobId || snapshot?.id || '',
    jobUrl: application?.jobUrl || snapshot?.applyLink || snapshot?.sourceUrl || '',
    company: application?.company || snapshot?.company || '',
    title: application?.title || snapshot?.title || '',
    jobSnapshot: snapshot || application?.jobSnapshot,
  };
}

export const applicationStore = {
  getAll() {
    const raw = readScoped('wayin_applications');
    return raw ? JSON.parse(raw) : [];
  },

  /** Applied records only (referral/outreach-only records are not applications). */
  getApplied() {
    return this.getAll().filter(isAppliedApplication);
  },

  /** Applied roles shaped as job cards, including postings closed server-side. */
  getAppliedJobs(now = new Date()) {
    return this.getApplied()
      .map((app) => applicationToJob(app, now))
      .filter(Boolean)
      .sort((a, b) => new Date(b.appliedAt || 0).getTime() - new Date(a.appliedAt || 0).getTime());
  },

  /** Applied snapshot for one job (used when the live posting was removed). */
  getAppliedJob(jobId) {
    if (jobId == null || jobId === '') return null;
    const target = String(jobId);
    const app = this.getApplied().find((record) => String(record.jobId || record.jobSnapshot?.id || '') === target);
    return app ? applicationToJob(app) : null;
  },

  getTombstones() {
    return readApplicationTombstones();
  },

  isTombstoned(candidate) {
    if (!candidate) return false;
    return readApplicationTombstones().some((tombstone) => tombstoneMatches(tombstone, candidate));
  },

  add(application, options = {}) {
    const raw = application && typeof application === 'object' ? application : {};
    const sourceJob = options?.job || raw.job || null;
    const { job: _omitJob, ...fields } = raw;
    const snapshot = fields.jobSnapshot || (sourceJob ? buildJobSnapshot(sourceJob) : null);
    const candidate = applicationTombstoneCandidate(fields, snapshot);

    // Stale email/task/detection reconciliation must never recreate a role
    // whose application already expired for this user. Explicit apply actions
    // (normal add) are allowed and clear the old tombstone instead.
    if (options?.reconcile && this.isTombstoned(candidate)) {
      return this.getAll();
    }
    if (!options?.reconcile) clearMatchingApplicationTombstones(candidate);

    const deadlineAt = fields.deadlineAt || snapshot?.deadlineAt || extractDeadlineAt(snapshot) || null;
    const all = this.getAll();
    all.unshift({
      ...fields,
      ...(snapshot ? { jobSnapshot: snapshot } : {}),
      ...(deadlineAt ? { deadlineAt } : {}),
      // Unique even when several records are created in the same millisecond
      // (e.g. a batch of application-status emails).
      id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
      jobId: fields.jobId || snapshot?.id || undefined,
      appliedAt: fields.appliedAt || new Date().toISOString(),
      status: fields.status || 'Applied',
    });
    return saveApplications(all);
  },

  updateStatus(id, status) {
    const all = this.getAll().map(a => a.id === id ? { ...a, status, lastActivity: new Date().toISOString() } : a);
    return saveApplications(all);
  },

  update(id, patch) {
    const all = this.getAll().map((a) => {
      if (a.id !== id) return a;
      const sourceJob = patch?.job || null;
      const { job: _omitJob, ...rest } = patch || {};
      const jobSnapshot = rest.jobSnapshot || (sourceJob ? buildJobSnapshot(sourceJob) : a.jobSnapshot);
      const merged = {
        ...a,
        ...rest,
        ...(jobSnapshot ? { jobSnapshot } : {}),
        lastActivity: new Date().toISOString(),
      };
      const deadlineAt = rest.deadlineAt || jobSnapshot?.deadlineAt || extractDeadlineAt(jobSnapshot) || merged.deadlineAt || '';
      if (deadlineAt) merged.deadlineAt = deadlineAt;
      return merged;
    });
    return saveApplications(all);
  },

  remove(id) {
    const all = this.getAll().filter(a => a.id !== id);
    return saveApplications(all);
  },

  /**
   * Per-account reconciliation:
   *   - enrich snapshots from live jobs,
   *   - mark missing postings closed only when `authoritative` (server sync),
   *   - delete expired applications and remember per-user tombstones,
   *   - clear only the expired apply stage (tailored resumes stay intact).
   */
  reconcile({ activeJobs = [], authoritative = false, closedJobIds = [], now = new Date() } = {}) {
    const apps = this.getAll();
    if (!apps.length) return { removed: [], changed: false, remaining: apps };
    const result = reconcileApplications(apps, {
      activeJobs,
      authoritative,
      closedJobIds,
      now,
    });
    if (!result.changed && !result.removed.length) {
      return { removed: [], changed: false, remaining: apps };
    }
    if (result.tombstones.length) {
      writeApplicationTombstones(mergeApplicationTombstones(readApplicationTombstones(), result.tombstones));
    }
    for (const item of result.removed) {
      const jobId = String(item?.app?.jobId || item?.app?.jobSnapshot?.id || item?.tombstone?.jobId || '').trim();
      if (!jobId) continue;
      try {
        if (applyProgressStore.get(jobId)?.apply) applyProgressStore.unmark(jobId, 'apply');
      } catch { /* progress store is optional */ }
    }
    if (result.changed) saveApplications(result.apps);
    return { removed: result.removed, changed: result.changed, remaining: result.apps };
  },
};

// Per-job progress through the 4-stage apply flow (tailor → referral → LinkedIn
// → direct apply). This is what the Job Tracker uses to resume where the user
// paused. Kept separate from applications because outreach is not an application.
const APPLY_PROGRESS_KEY = 'wayin_apply_progress';

function readApplyProgress() {
  try {
    const raw = readScoped(APPLY_PROGRESS_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

export const applyProgressStore = {
  getAll() {
    const value = readApplyProgress();
    return value && typeof value === 'object' ? value : {};
  },
  get(jobId) {
    if (!jobId) return {};
    return this.getAll()[String(jobId)] || {};
  },
  mark(jobId, stage, meta = {}) {
    if (!jobId || !stage) return {};
    const all = this.getAll();
    const key = String(jobId);
    const current = all[key] || {};
    all[key] = {
      ...current,
      ...(meta || {}),
      [stage]: new Date().toISOString(),
    };
    writeScoped(APPLY_PROGRESS_KEY, JSON.stringify(all));
    window.dispatchEvent(new Event('apply_progress_updated'));
    return all[key];
  },
  unmark(jobId, stage) {
    if (!jobId || !stage) return {};
    const all = this.getAll();
    const key = String(jobId);
    const current = all[key];
    if (!current) return {};
    const next = { ...current };
    delete next[stage];
    if (Object.keys(next).length) {
      all[key] = next;
    } else {
      delete all[key];
    }
    writeScoped(APPLY_PROGRESS_KEY, JSON.stringify(all));
    window.dispatchEvent(new Event('apply_progress_updated'));
    return next;
  },
  clear(jobId) {
    if (!jobId) return;
    const all = this.getAll();
    delete all[String(jobId)];
    writeScoped(APPLY_PROGRESS_KEY, JSON.stringify(all));
    window.dispatchEvent(new Event('apply_progress_updated'));
  },
};

// Tailoring report per job (ATS scores, keyword audit, tailored sections). Saved
// so the report and the tailored resume survive a refresh, a stage change or
// reopening the application from Job Tracker. The PDF itself is not copied
// here — the resume store already keeps it for the job.
const TAILOR_REPORT_KEY = 'wayin_tailor_reports';

function readTailorReports() {
  try {
    const raw = localStorage.getItem(TAILOR_REPORT_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

export const tailorReportStore = {
  getAll() {
    const value = readTailorReports();
    return value && typeof value === 'object' ? value : {};
  },
  get(jobId) {
    if (!jobId) return null;
    return this.getAll()[String(jobId)] || null;
  },
  save(jobId, report, meta = {}) {
    if (!jobId || !report) return null;
    const all = this.getAll();
    const entry = {
      savedAt: new Date().toISOString(),
      ...meta,
      report: {
        ...report,
        formats: (report.formats || []).map(({ pdfBase64, ...rest }) => rest),
      },
    };
    all[String(jobId)] = entry;
    try {
      localStorage.setItem(TAILOR_REPORT_KEY, JSON.stringify(all));
    } catch {
      // Storage full: keep the newest report by dropping the oldest entries.
      const keys = Object.keys(all);
      if (keys.length > 1) {
        delete all[keys.find((key) => key !== String(jobId))];
        try { localStorage.setItem(TAILOR_REPORT_KEY, JSON.stringify(all)); } catch { /* give up quietly */ }
      }
    }
    window.dispatchEvent(new Event('tailor_report_updated'));
    return entry;
  },
  clear(jobId) {
    if (!jobId) return;
    const all = this.getAll();
    delete all[String(jobId)];
    localStorage.setItem(TAILOR_REPORT_KEY, JSON.stringify(all));
    window.dispatchEvent(new Event('tailor_report_updated'));
  },
};

/**
 * Record applications the backend verified as submitted — including a manual
 * submit in the job tab — so the Job Tracker and the role page show "Applied"
 * even when the dashboard was closed while the submission happened.
 */
const APPLIED_APPLICATION_STATUSES = new Set(['Applied', 'Shortlisted', 'Assessment', 'Interview', 'Offer', 'Rejected']);

const normalized = (value) => String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');

function urlFingerprint(value) {
  try {
    const url = new URL(String(value || '').trim());
    if (!/^https?:$/.test(url.protocol)) return null;
    const host = url.hostname.replace(/^www\./i, '').toLowerCase();
    const path = decodeURIComponent(url.pathname).replace(/\/+$/, '').toLowerCase();
    const ids = (path.match(/[a-z]{0,4}\d{5,}[a-z0-9]*/g) || []).filter((token) => token.length >= 6);
    return { host, path, ids };
  } catch {
    return null;
  }
}

/** Same page, a confirmation sub-page of it, or the same job posting id. */
function detectionMatchesJob(detectionUrl, jobUrl) {
  const a = urlFingerprint(detectionUrl);
  const b = urlFingerprint(jobUrl);
  if (!a || !b || a.host !== b.host) return false;
  if (a.path === b.path) return true;
  if (a.path && b.path && (a.path.startsWith(`${b.path}/`) || b.path.startsWith(`${a.path}/`))) return true;
  return a.ids.some((id) => b.ids.includes(id));
}

/**
 * When the confirmation page lives on a different host, fall back to the role
 * title plus company appearing on the detected page. Both must match, so a
 * generic "thanks for applying" page can never mark an unrelated job.
 */
function detectionMatchesRole(detection, candidate) {
  const title = normalized(candidate.title);
  if (!title || title.length < 6) return false;
  const haystack = normalized(`${detection.title || ''} ${detection.url || ''}`);
  if (!haystack) return false;
  const company = normalized(candidate.company);
  if (company && !haystack.includes(company) && !normalized(detection.company || '').includes(company)) return false;
  if (haystack.includes(title)) return true;
  // ATS titles carry location/seniority suffixes, so require most meaningful
  // words of the tracked role to appear on the confirmation page.
  const words = title.split(/[^a-z0-9+#.]+/).filter((word) => word.length >= 3);
  if (words.length < 2) return false;
  const hits = words.filter((word) => haystack.includes(word)).length;
  return hits / words.length >= 0.6;
}

function requestExtensionDetections({ scan = false, timeoutMs = 2000 } = {}) {
  return new Promise((resolve) => {
    if (typeof window === 'undefined') { resolve([]); return; }
    // No bridge on this page (extension missing or stale): do not make the
    // tracker wait for a reply that can never come.
    if (typeof document === 'undefined' || document.documentElement?.dataset?.hamzoohExtension !== '1') {
      resolve([]);
      return;
    }
    const requestId = `detsub_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    let settled = false;
    const finish = (items) => {
      if (settled) return;
      settled = true;
      window.removeEventListener('message', onMessage);
      resolve(Array.isArray(items) ? items : []);
    };
    function onMessage(event) {
      if (event.source !== window || event.data?.source !== 'hamzooh-extension') return;
      if (event.data.type !== 'HAMZOOH_DETECTED_SUBMISSIONS' || event.data.requestId !== requestId) return;
      finish(event.data.items);
    }
    window.addEventListener('message', onMessage);
    window.postMessage({
      source: 'hamzooh-app',
      type: scan ? 'HAMZOOH_SCAN_SUBMISSIONS' : 'HAMZOOH_LIST_DETECTED_SUBMISSIONS',
      requestId,
    }, '*');
    setTimeout(() => finish([]), timeoutMs);
  });
}

function clearExtensionDetection(id) {
  if (!id || typeof window === 'undefined') return;
  window.postMessage({ source: 'hamzooh-app', type: 'HAMZOOH_CLEAR_DETECTED_SUBMISSION', id }, '*');
}

/**
 * Consume confirmation pages the extension noticed in the browser — including
 * manual applies from a job page with no auto-apply task — and mark the
 * matching tracked role as Applied.
 */
export async function reconcileDetectedSubmissions({
  jobId = '', jobUrl = '', jobTitle = '', jobCompany = '', onlyCurrentJob = false, scan = false,
} = {}) {
  try {
    const detections = await requestExtensionDetections({ scan });
    if (!detections.length) return false;

    const candidates = [];
    const addCandidate = (seed = {}) => {
      const id = seed.jobId ? String(seed.jobId) : '';
      const url = String(seed.jobUrl || '').trim();
      if (!id && !url) return;
      if (candidates.some((item) => (id && item.jobId === id) || (url && item.jobUrl === url))) return;
      candidates.push({
        jobId: id,
        jobUrl: url,
        title: String(seed.title || '').trim(),
        company: String(seed.company || '').trim(),
      });
    };
    resumeStore.getAll().forEach(addCandidate);
    applicationStore.getAll().forEach(addCandidate);
    if (jobId || jobUrl || jobTitle) addCandidate({ jobId, jobUrl, title: jobTitle, company: jobCompany });

    const scoped = onlyCurrentJob
      ? candidates.filter((candidate) => (
        (jobId && candidate.jobId === String(jobId))
        || (jobUrl && candidate.jobUrl === String(jobUrl))
        || (jobTitle && normalized(candidate.title) === normalized(jobTitle)
          && (!jobCompany || normalized(candidate.company) === normalized(jobCompany)))
      ))
      : candidates;
    if (!scoped.length) return false;

    let changed = false;
    for (const detection of detections.slice(0, 20)) {
      if (!detection?.url) continue;
      let match = scoped.find((candidate) => candidate.jobUrl && detectionMatchesJob(detection.url, candidate.jobUrl));
      if (!match) match = scoped.find((candidate) => detectionMatchesRole(detection, candidate));
      if (!match) continue;

      const tombstoneCandidate = {
        jobId: match.jobId || '',
        jobUrl: match.jobUrl || detection.url || '',
        company: match.company || detection.company || '',
        title: match.title || detection.title || '',
      };
      if (applicationStore.isTombstoned(tombstoneCandidate)) {
        clearExtensionDetection(detection.id);
        continue;
      }

      const appliedAt = detection.at || new Date().toISOString();
      const existing = applicationStore.getAll().find((app) => (
        (match.jobId && String(app.jobId || '') === match.jobId)
        || (match.jobUrl && normalized(app.jobUrl) === normalized(match.jobUrl))
        || (app.appliedViaDetectedPage && normalized(app.company) === normalized(match.company)
          && normalized(app.title) === normalized(match.title))
      ));

      if (existing) {
        if (!APPLIED_APPLICATION_STATUSES.has(existing.status || 'Applied')) {
          applicationStore.update(existing.id, {
            status: 'Applied',
            stage: existing.stage || 'apply',
            appliedViaDetectedPage: true,
            detectedUrl: detection.url,
            detectedAt: appliedAt,
            appliedAt: existing.appliedAt || appliedAt,
            statusSource: existing.statusSource || 'extension-detection',
            jobId: existing.jobId || match.jobId || undefined,
            jobUrl: existing.jobUrl || match.jobUrl || detection.url,
          });
          changed = true;
        } else if (!existing.detectedUrl) {
          applicationStore.update(existing.id, {
            appliedViaDetectedPage: true,
            detectedUrl: detection.url,
            detectedAt: appliedAt,
          });
        }
      } else {
        applicationStore.add({
          title: match.title || detection.title || '',
          company: match.company || detection.company || '',
          jobId: match.jobId || undefined,
          jobUrl: match.jobUrl || detection.url,
          status: 'Applied',
          stage: 'apply',
          appliedViaDetectedPage: true,
          detectedUrl: detection.url,
          detectedAt: appliedAt,
          appliedAt,
          statusSource: 'extension-detection',
        }, { reconcile: true });
        changed = true;
      }

      if (match.jobId && !applyProgressStore.get(match.jobId)?.apply) {
        applyProgressStore.mark(match.jobId, 'apply', { company: match.company, title: match.title });
        changed = true;
      }
      clearExtensionDetection(detection.id);
    }
    return changed;
  } catch {
    return false;
  }
}

export async function reconcileSubmittedApplications({ limit = 25, jobId = '', jobUrl = '', jobTitle = '', jobCompany = '' } = {}) {
  try {
    const res = await api.listApplicationTasks(limit);
    const tasks = Array.isArray(res?.tasks) ? res.tasks : [];
    const submitted = tasks.filter((task) => task?.status === 'submitted');
    if (!submitted.length) return false;
    const norm = (value) => String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');
    const sameJobPage = (left, right) => {
      try {
        const a = new URL(left);
        const b = new URL(right);
        return a.hostname === b.hostname && a.pathname.replace(/\/+$/, '') === b.pathname.replace(/\/+$/, '');
      } catch { return false; }
    };
    const existing = applicationStore.getAll();
    let changed = false;
    for (const task of submitted) {
      const title = task.job?.title || task.title || '';
      const company = task.job?.company || task.company || '';
      // Older tasks predate `job.id`, so match this role by page URL or by
      // company + title before falling back to the task's own job id.
      const sameRole = Boolean(jobTitle && jobCompany)
        && norm(jobTitle) === norm(title)
        && norm(jobCompany) === norm(company);
      const matchesCurrentJob = Boolean(jobId) && ((jobUrl && sameJobPage(jobUrl, task.url)) || sameRole);
      const resolvedJobId = matchesCurrentJob ? String(jobId) : (task.job?.id ? String(task.job.id) : '');
      const taskJob = task.job && typeof task.job === 'object'
        ? { ...task.job, id: resolvedJobId || task.job.id, title: task.job.title || title, company: task.job.company || company }
        : (resolvedJobId || title || company ? { id: resolvedJobId, title, company, applyLink: task.url || '' } : null);
      const tombstoneCandidate = {
        jobId: resolvedJobId,
        jobUrl: task.url || taskJob?.applyLink || '',
        company,
        title,
      };
      if (applicationStore.isTombstoned(tombstoneCandidate)) continue;
      const match = existing.find((app) => (
        (task.id && String(app.taskId || '') === String(task.id))
        || (resolvedJobId && String(app.jobId || '') === resolvedJobId)
        || (norm(app.company) === norm(company) && norm(app.title) === norm(title))
      ));
      if (!match && (title || company)) {
        applicationStore.add({
          title,
          company,
          jobId: resolvedJobId || undefined,
          jobUrl: task.url || '',
          status: 'Applied',
          stage: 'apply',
          appliedViaExtension: true,
          appliedViaManualSubmission: task.result?.reasonCode === 'MANUAL_SUBMISSION',
          taskId: task.id,
          resumeUsed: task.resumeName || task.selectedResume?.name || 'Tailored Resume (AI agent)',
        }, { reconcile: true, job: taskJob });
        existing.push({ taskId: task.id, jobId: resolvedJobId, company, title, appliedViaExtension: true, status: 'Applied' });
        changed = true;
      } else if (match && !APPLIED_APPLICATION_STATUSES.has(match.status || 'Applied')) {
        // A referral/outreach record for the same role must not hide a real
        // submission. Upgrade it instead of adding a duplicate.
        applicationStore.update(match.id, {
          status: 'Applied',
          stage: match.stage || 'apply',
          appliedViaExtension: true,
          appliedViaManualSubmission: task.result?.reasonCode === 'MANUAL_SUBMISSION',
          taskId: match.taskId || task.id,
          jobId: match.jobId || resolvedJobId || undefined,
          jobUrl: match.jobUrl || task.url || '',
          appliedAt: match.appliedAt || task.result?.at || task.updatedAt || new Date().toISOString(),
          ...(taskJob ? { job: taskJob } : {}),
        });
        Object.assign(match, {
          status: 'Applied',
          taskId: match.taskId || task.id,
          jobId: match.jobId || resolvedJobId,
          appliedViaExtension: true,
        });
        changed = true;
      } else if (match && taskJob && !match.jobSnapshot) {
        applicationStore.update(match.id, { job: taskJob });
        Object.assign(match, { jobSnapshot: buildJobSnapshot(taskJob) });
      }
      if (resolvedJobId && !applyProgressStore.get(resolvedJobId)?.apply) {
        applyProgressStore.mark(resolvedJobId, 'apply', { company, title });
      }
    }
    return changed;
  } catch {
    return false;
  }
}

export const coverLetterStore = {
  get(jobId) {
    if (!jobId) return null;
    try {
      const data = localStorage.getItem(`hamzooh_cover_letter_${jobId}`);
      return data ? JSON.parse(data) : null;
    } catch {
      return null;
    }
  },
  getAll() {
    const prefix = 'hamzooh_cover_letter_';
    const list = [];
    try {
      for (let i = 0; i < localStorage.length; i += 1) {
        const key = localStorage.key(i);
        if (!key || !key.startsWith(prefix)) continue;
        const raw = localStorage.getItem(key);
        if (!raw) continue;
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          list.push({
            jobId: key.slice(prefix.length),
            ...parsed,
          });
        }
      }
      list.sort((a, b) => Date.parse(b.updatedAt || b.savedAt || 0) - Date.parse(a.updatedAt || a.savedAt || 0));
    } catch {}
    return list;
  },
  save(jobId, coverLetter) {
    if (!jobId || !coverLetter) return;
    try {
      const now = new Date().toISOString();
      const payload = {
        ...coverLetter,
        jobId,
        savedAt: coverLetter.savedAt || now,
        updatedAt: now,
      };
      localStorage.setItem(`hamzooh_cover_letter_${jobId}`, JSON.stringify(payload));
      window.dispatchEvent(new Event('cover_letter_updated'));
    } catch {}
  },
  clear(jobId) {
    if (!jobId) return;
    try {
      localStorage.removeItem(`hamzooh_cover_letter_${jobId}`);
      window.dispatchEvent(new Event('cover_letter_updated'));
    } catch {}
  },
};

