/**
 * Modular Puppeteer Automation Engine for LinkedIn Connections
 * Emits real-time log, progress, and status events to the Web Application backend.
 */

import 'dotenv/config';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { askFreeLLM, hasFreeLLMAPI, askRadox, askNara } from '../../ai/services/ai-provider.js';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { EventEmitter } from 'events';
import { db, extractCompanyName } from '../../../shared/services/db.js';
import { launchProfileBrowser, safeGoto, isBrowserAlive, guardPage, isPageStallError, isRecoverablePageError } from '../../../shared/services/chrome-profile.js';
import { getSystemChromePath } from '../../../shared/services/chrome-path.js';
import { LINKEDIN_FEED_URL, inspectLinkedInPage } from './linkedin-session-guard.js';
import { navigateLinkedInPage } from './tracker-engine.js';
import { registrableDomain, sameSiteDomain, siteRootDomain, trustedCompanyDomain } from '../../../shared/services/company-domain.js';
import { readLinkedInCompanyDomains } from './linkedin-company-domains.js';
import { companyPageNameCheck } from '../../../shared/services/company-name.js';
import { cleanCollegeName, MAX_LINKEDIN_NOTE_LENGTH } from '../../../shared/services/alumni.js';

// Page-side DOM helpers shared by the invitation flow. LinkedIn renders the
// profile More menu and the invite dialog through an open shadow DOM
// ("interop") layer and, on some accounts, a native <dialog open> without a
// role. Plain document.querySelector misses those, which made the custom-
// invite fast path and the 3-dots fallback both report "not found".
const INVITE_DOM_HELPERS = String.raw`
function __liVisible(el, minW, minH) {
  if (!el || !el.getClientRects || !el.getClientRects().length) return false;
  try {
    const view = (el.ownerDocument && el.ownerDocument.defaultView) || window;
    const s = view.getComputedStyle(el);
    if (s.visibility === 'hidden' || s.display === 'none' || s.opacity === '0') return false;
    const r = el.getBoundingClientRect();
    return r.width > (minW == null ? 1 : minW) && r.height > (minH == null ? 1 : minH);
  } catch {
    return false;
  }
}
function __liRoots(root) {
  const roots = [];
  const seen = new Set();
  const visit = (r) => {
    if (!r || seen.has(r)) return;
    seen.add(r);
    roots.push(r);
    let nodes = [];
    try { nodes = r.querySelectorAll('*'); } catch { return; }
    for (const el of nodes) {
      if (el.shadowRoot) visit(el.shadowRoot);
      if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
        try { if (el.contentDocument) visit(el.contentDocument); } catch {}
      }
    }
  };
  visit(root || document);
  return roots;
}
function __liQueryAll(selector, root) {
  const out = [];
  for (const r of __liRoots(root || document)) {
    try { out.push(...r.querySelectorAll(selector)); } catch {}
  }
  return out;
}
function __liTopPoint(el) {
  const r = el.getBoundingClientRect();
  let x = r.left + r.width / 2;
  let y = r.top + r.height / 2;
  let doc = el.ownerDocument;
  while (doc && doc.defaultView && doc.defaultView !== window) {
    let frame = null;
    try { frame = doc.defaultView.frameElement; } catch {}
    if (!frame) break;
    const fr = frame.getBoundingClientRect();
    x += fr.left;
    y += fr.top;
    doc = frame.ownerDocument;
  }
  return { x, y };
}
function __liCenter(el) {
  if (!el) return null;
  try { el.scrollIntoView({ behavior: 'instant', block: 'center' }); } catch {}
  return __liTopPoint(el);
}
function __liClassText(el) {
  return String((el && el.getAttribute && el.getAttribute('class')) || '');
}
function __liIsMessaging(el) {
  try {
    // Deliberately avoid broad "message" class/label checks: the invite note
    // field itself can be labelled with "message", and wrongly excluding the
    // invite dialog was one reason the modal was never detected.
    if (/msg-overlay|msg-form|msg-convo|messaging-overlay/i.test(__liClassText(el))) return true;
    if (el.querySelector && el.querySelector('.msg-overlay, .msg-form, .msg-convo-wrapper')) return true;
    if (el.querySelector && el.querySelector('a[href*="/messaging/"]')) return true;
    const composers = el.querySelectorAll ? el.querySelectorAll('div[contenteditable="true"], div[role="textbox"][contenteditable="true"]') : [];
    for (const c of composers) {
      const label = ((c.getAttribute('aria-label') || '') + ' ' + (c.getAttribute('placeholder') || '')).toLowerCase();
      if (/compose|write a message|new message/.test(label)) return true;
    }
  } catch {}
  return false;
}
const __LI_DIALOG_SELECTOR = ['dialog[open]', '.artdeco-modal', '[role="dialog"]', '[role="alertdialog"]', '[aria-modal="true"]', '[data-test-modal]'].join(', ');
const __LI_NOTE_SELECTOR = ['textarea', '#custom-message', '[name="message"]', 'div[contenteditable="true"]', '.send-invite__custom-message'].join(', ');
function __liDialogsRaw() {
  const all = __liQueryAll(__LI_DIALOG_SELECTOR).filter((el) => __liVisible(el, 1, 1) && !__liIsMessaging(el));
  return all.filter((el) => !all.some((outer) => outer !== el && outer.contains(el)));
}
function __liDialogScore(el) {
  let score = 0;
  const buttons = __liQueryAll('button, div[role="button"], a[role="button"], [role="menuitem"]', el).filter((b) => __liVisible(b, 0, 0));
  for (const b of buttons) {
    const text = ((b.textContent || '') + ' ' + ((b.getAttribute && b.getAttribute('aria-label')) || '')).replace(/\s+/g, ' ').trim().toLowerCase();
    if (/send\s+without\s+a\s+note/.test(text)) score += 4;
    if (/add\s+a\s+note/.test(text)) score += 3;
    if (/send\s+(invitation|now|note)/.test(text)) score += 2;
  }
  const raw = ((el.innerText || '') + ' ' + (el.textContent || '')).toLowerCase();
  if (/add\s+a\s+note\s+to\s+your\s+invitation|personalize\s+your\s+invitation|invitation\s+to\s+connect/.test(raw)) score += 3;
  const fields = __liQueryAll(__LI_NOTE_SELECTOR, el);
  if (fields.some((f) => __liVisible(f, 6, 4))) score += 2;
  return score;
}
function __liInviteDialogs() {
  return __liDialogsRaw()
    .map((el) => ({ el, score: __liDialogScore(el) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score);
}
function __liInviteDialog() {
  const scored = __liInviteDialogs();
  if (scored.length) return scored[0].el;
  const visible = __liDialogsRaw();
  return visible.length ? visible[0] : null;
}
function __liNoteField(dialog) {
  if (!dialog) return null;
  const fields = __liQueryAll(__LI_NOTE_SELECTOR, dialog).filter((f) => __liVisible(f, 6, 4));
  if (!fields.length) return null;
  return fields.find((f) => f.tagName === 'TEXTAREA' || f.tagName === 'INPUT' || f.id === 'custom-message' || String(__liClassText(f)).includes('send-invite__custom-message')) || fields[0];
}
function __liFindClickTarget(textMatcher) {
  const dialogs = __liInviteDialogs().map((item) => item.el);
  const scopes = dialogs.length ? dialogs : __liDialogsRaw();
  for (const scope of scopes) {
    const nodes = __liQueryAll('button, div[role="button"], a[role="button"], a, [role="menuitem"], span', scope);
    for (const node of nodes) {
      if (!__liVisible(node, 1, 1)) continue;
      const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
      const label = (node.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
      if (!textMatcher(text, label, node)) continue;
      const target = node.closest ? (node.closest('button, div[role="button"], a[role="button"], a, [role="menuitem"]') || node) : node;
      if (!__liVisible(target, 1, 1)) continue;
      return target;
    }
  }
  return null;
}
`;

function inviteEval(body) {
  // Build a real page function so Puppeteer serializes the shared helpers with
  // every evaluate call; Node-side helper closures are not sent to the page.
  return new Function('arg', `${INVITE_DOM_HELPERS}\n${body}`);
}

// Bound a Promise-returning call without leaving a live timer behind (the
// timer is cleared as soon as the call settles). It is intentionally kept
// ref'd so a process awaiting the deadline cannot exit early.
function withDeadline(taskFactory, timeoutMs, message = 'Operation timed out.') {
  let timer = null;
  let task;
  try {
    task = Promise.resolve(taskFactory());
  } catch (err) {
    return Promise.reject(err);
  }
  return Promise.race([
    task,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

// Default connection-request note. Kept short, concrete and referral-focused:
// it names the exact role and job id, which got replies while generic
// "I'd love to connect" notes did not. Placeholders are filled per invite.
export const DEFAULT_CONNECTION_NOTE = "Hi [Name], I'm interested in the [Job Role] at [Company Name] (Job ID: [Job ID]). I'd love to connect and explore a referral opportunity. If you're comfortable referring me, I can share my resume, GitHub profile, and email ID. Thank you!";

// Old built-in templates. A saved campaign still holding one of these is treated
// as an untouched default and upgraded to DEFAULT_CONNECTION_NOTE, so resuming a
// paused campaign does not keep sending a retired template.
const LEGACY_DEFAULT_CONNECTION_NOTES = [
  "Hi [Name], I came across a [Job Role] opening at [Company Name] (Job ID: [Job ID]) and I'm interested in applying. I'd love to connect and would appreciate your support with a referral if my profile aligns with the role. Thank you!",
  "Hi [Name], I'd love to connect and learn more about opportunities at your company!",
];

const KNOWN_COMPANY_SLUGS = {
  'ai2': 'allen-ai',
  'allen institute for ai': 'allen-ai',
  'allen institute': 'allen-ai',
  'allen-ai': 'allen-ai',
  'angel one': 'angelone',
  'angelone': 'angelone',
  'fb': 'meta',
  'facebook': 'meta',
  'google': 'google',
  'alphabet': 'google',
  'msft': 'microsoft',
  'microsoft': 'microsoft',
  'amzn': 'amazon',
  'amazon': 'amazon',
  'apple': 'apple',
  'netflix': 'netflix',
  'uber': 'uber-com',
  'stripe': 'stripe',
};

// LinkedIn answers an unresolvable company slug by redirecting to
// /company/unavailable/. That page belongs to no employer, so it can never
// stand in for the target company — invites from it go to unrelated people
// (a "Stackular Hyderabad" campaign did exactly that). Placeholder slugs are
// never probed, cached or used.
const PLACEHOLDER_COMPANY_SLUGS = new Set([
  'unavailable', 'unknown', 'notfound', 'not-found', 'notavailable', 'not-available',
  'none', 'null', 'undefined', 'company', 'n-a', 'na', 'deleted', 'removed',
]);

export function isPlaceholderCompanySlug(value) {
  const slug = String(value || '').toLowerCase().trim();
  if (!slug) return true;
  if (PLACEHOLDER_COMPANY_SLUGS.has(slug)) return true;
  return /^(unavailable|unknown|not[-_]?(?:available|found))[-_]?\d*$/.test(slug);
}

function companySlugFromUrl(url) {
  const match = String(url || '').match(/\/company\/([^/?#]+)/i);
  return match && match[1] ? match[1].toLowerCase() : '';
}

function normalizeRoleFilterLabel(value) {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^["'\s]+|["'\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function buildRoleFilterUrl(basePeopleUrl, roleKeyword) {
  const base = String(basePeopleUrl || '').split(/[?#]/)[0].replace(/\/?$/, '/');
  return `${base}?keywords=${encodeURIComponent(String(roleKeyword || '').trim())}`;
}

// The role filter is only really applied when LinkedIn keeps the keyword in
// the URL or shows it as an active filter/input state on the page. Merely
// being on a /people URL is true even after "Clear all" wiped the filter.
function roleFilterUrlMatches(url, roleKeyword) {
  const wanted = normalizeRoleFilterLabel(roleKeyword);
  if (!wanted) return false;
  try {
    const parsed = new URL(String(url || ''));
    for (const key of ['keywords', 'title', 'company', 'schoolFreetext']) {
      const value = normalizeRoleFilterLabel(parsed.searchParams.get(key));
      if (value && value === wanted) return true;
    }
  } catch {}
  return false;
}

function roleFilterStateMatches(state, roleKeyword) {
  const wanted = normalizeRoleFilterLabel(roleKeyword);
  if (!state || !wanted) return false;
  if (state.activePill) return true;
  // A matching, locked input means LinkedIn applied the keyword. An editable
  // input with the same text is only typed text that was never submitted.
  if (state.inputValue === wanted && state.disabled) return true;
  return false;
}

function parseFollowerCount(text) {
  if (!text) return 0;
  const m = String(text).trim().match(/^([\d.,]+)\s*([KMB])?$/i);
  if (!m) return 0;
  const num = parseFloat(m[1].replace(/,/g, '')) || 0;
  const mult = { K: 1e3, M: 1e6, B: 1e9 }[(m[2] || '').toUpperCase()] || 1;
  return Math.round(num * mult);
}

export class LinkedInBotEngine extends EventEmitter {
  constructor(config = {}) {
    super();
    this.config = this.normalizeConfig(config);
    this.isRunning = false;
    this.isPaused = false;
    this.shouldStop = false;
    // Skip User: checked between candidates and before an invite is started.
    this.skipUserRequested = false;
    this.activePerson = null;
    // Human-readable reason for the last failed invite attempt, surfaced in
    // campaign rows instead of a generic "Could not send..." message.
    this.lastInviteError = '';
    this.lastInviteStalled = false;
    this.browser = null;
    this.page = null;
    this.stats = {
      sent: 0,
      skipped: 0,
      failed: 0,
      totalTarget: 0,
    };
    this.sentList = [];

    // 💾 Gemini quota saver: gender inference results disk cache
    // (re-runs / retries lo same person ki malli API call avvadu)
    this.genderCacheFile = join(process.cwd(), 'data', 'gender-cache.json');
    this.genderCache = new Map();
    try {
      if (existsSync(this.genderCacheFile)) {
        const saved = JSON.parse(readFileSync(this.genderCacheFile, 'utf8'));
        for (const [k, v] of Object.entries(saved || {})) this.genderCache.set(k, v);
      }
    } catch {
      /* corrupt cache — fresh start */
    }

    // ⏱️ Gemini rate-limit guard: calls madhya min gap (burst 429s avoid)
    this._lastGeminiCallAt = 0;

    // Ensure Chrome user profile dir (per-user session dir when provided, else legacy shared dir)
    this.chromeDataDir = this.config.sessionDir || join(process.cwd(), '.chrome-data');
    if (!existsSync(this.chromeDataDir)) {
      mkdirSync(this.chromeDataDir, { recursive: true });
    }

    // LinkedIn company-slug cache: "Angel One" -> "angelone" (verified once, reused after).
    // Guessing `angel-one` opens a wrong/dead page with 0 cards, so we resolve + verify.
    this.companySlugCacheFile = join(process.cwd(), 'data', 'linkedin-company-slugs.json');
    this.companySlugCache = {};
    try {
      if (existsSync(this.companySlugCacheFile)) {
        const saved = JSON.parse(readFileSync(this.companySlugCacheFile, 'utf8')) || {};
        // Self-heal a cache poisoned by the /company/unavailable/ redirect.
        this.companySlugCache = Object.fromEntries(
          Object.entries(saved).filter(([, slug]) => !isPlaceholderCompanySlug(slug)),
        );
      }
    } catch {
      this.companySlugCache = {};
    }
  }

  saveCompanySlugCache() {
    try {
      writeFileSync(this.companySlugCacheFile, JSON.stringify(this.companySlugCache, null, 2), 'utf8');
    } catch {}
  }

  async resolveCanonicalCompany(companyName, knownDomain = '') {
    if (!companyName || companyName.length < 2) return null;
    const clean = companyName.trim();
    try {
      const siteHint = knownDomain
        ? `\n5. knownWebsite: This employer's official website is "${knownDomain}" (from the job posting). The page you name MUST list this exact website. Many companies share a name, so never pick a page whose website differs.`
        : '';
      const prompt = `You are a LinkedIn company intelligence system.
Analyze this company name/abbreviation: "${clean}".
Identify:
1. fullName: The full official registered organization name (e.g. for "Ai2" -> "Allen Institute for AI").
2. primarySlug: The EXACT real LinkedIn company page handle/slug used in its URL (e.g. for "Ai2" it is "allen-ai" as in https://www.linkedin.com/company/allen-ai/).
3. alternateSlugs: Array of 4-6 possible LinkedIn handles/abbreviations (e.g. ["allen-ai", "allenai", "ai2", "allen-institute-for-ai", "allen-institute"]).
4. domain: Official website domain (e.g. "allenai.org").${siteHint}

Respond ONLY with valid JSON in this exact structure:
{
  "fullName": "Allen Institute for AI",
  "primarySlug": "allen-ai",
  "alternateSlugs": ["allen-ai", "allenai", "ai2", "allen-institute-for-ai", "allen-institute"],
  "domain": "allenai.org"
}`;
      let raw = '';
      try {
        raw = await askRadox([{ role: 'user', content: prompt }], { maxTokens: 400, temperature: 0.1 });
      } catch {
        try {
          raw = await askNara([{ role: 'user', content: prompt }], { maxTokens: 400, temperature: 0.1 });
        } catch {
          if (hasFreeLLMAPI()) {
            raw = await askFreeLLM([{ role: 'user', content: prompt }], { maxTokens: 400, temperature: 0.1 });
          }
        }
      }
      if (raw) {
        const m = raw.match(/\{[\s\S]*\}/);
        if (m) {
          const parsed = JSON.parse(m[0]);
          return parsed;
        }
      }
    } catch {}
    return null;
  }

  companySlugCandidates(companyName) {
    const base = String(companyName || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
    if (!base) return [];
    const legal = new Set(['incorporated', 'inc', 'corporation', 'corp', 'company', 'co', 'limited', 'ltd', 'llc', 'plc', 'pvt', 'private']);
    const tokens = base.split(' ').filter((token) => token && !legal.has(token));
    if (!tokens.length) return [];
    const hyphen = tokens.join('-');
    const concat = tokens.join('');
    const cands = [hyphen];
    if (concat && concat !== hyphen) cands.push(concat);
    if (tokens.length === 1) {
      const t = tokens[0];
      cands.push(
        `${t}-solutions`,
        `${t}-solutions-pvt-ltd`,
        `${t}-solutions-private-limited`,
        `${t}-technologies`,
        `${t}-software`,
        `${t}-systems`,
      );
    }
    if (tokens.length > 1 && tokens[0].length >= 3) cands.push(tokens[0]);
    if (tokens.length >= 2) {
      cands.push(`${tokens[0]}-${tokens[tokens.length - 1]}`);
      cands.push(`${tokens[0]}${tokens[tokens.length - 1]}`);
      cands.push(`${hyphen}-solutions`, `${hyphen}-pvt-ltd`);
    }
    if (tokens.length >= 1 && tokens[0].length >= 3) {
      // LinkedIn pages often carry a country/global suffix: "Harman" → harman-international.
      cands.push(`${tokens[0]}-international`, `${tokens[0]}-global`, `${tokens[0]}-india`);
    }
    if (tokens.length >= 2) {
      cands.push(`${tokens[0]}-${tokens[tokens.length - 1]}`);
      cands.push(`${tokens[0]}${tokens[tokens.length - 1]}`);
    }
    const contentTokens = tokens.filter((t) => !['the', 'for', 'of', 'and', 'in'].includes(t));
    if (contentTokens.length >= 2) {
      cands.push(contentTokens.join('-'));
      cands.push(contentTokens.join(''));
    }
    return [...new Set(cands)].filter(Boolean);
  }

  /**
   * Domains of the company's own site links shown on the current LinkedIn page.
   * The People and About layouts differ, and LinkedIn prints the site either as
   * a "Visit website" button, as a link whose text is the domain, or as plain
   * text in a details row. All three are read, so a real match is not missed.
   * `all` widens the read to every external link on the page.
   */
  async readPageSiteDomains(page, { all = false } = {}) {
    return readLinkedInCompanyDomains(page, { all });
  }

  /**
   * Does the open LinkedIn company page belong to the website domain found in
   * the job posting? "unknown" means the page shows no website at all, which
   * must not be treated as a match when a domain is known.
   */
  /** Wait for a company page to render its org card / about details, then
   * keep a short human-like minimum dwell instead of a fixed 4.5s sleep. */
  async waitForCompanyPageReady(page, { timeout = 6000, minDwellMs = 1000, startedAt = Date.now() } = {}) {
    await page.waitForFunction(() => Boolean(
      document.querySelector('.org-top-card-summary__title, .org-top-card__title, h1.top-card-layout__title, h1')
      && (document.querySelector('.org-top-card, .org-top-card-summary, [data-test-id="org-top-card"], .org-people-profile-card, a[href*="/in/"], dd, [data-test-id="about-us__website"], .org-page-details__definition-text')
        || /followers|employees|associated members|website/i.test(document.body?.innerText || ''))
    ), { timeout }).catch(() => {});
    const remaining = minDwellMs - (Date.now() - startedAt);
    if (remaining > 0) await this.sleep(remaining);
  }

  async companySiteStatus(page, { deep = false } = {}) {
    const expected = this.config?.companyDomain || '';
    if (!expected) return { status: 'unknown', domains: [], expected };
    let domains = await this.readPageSiteDomains(page);
    if (!domains.length && deep) {
      const slug = (page.url() || '').match(/\/company\/([^/?#]+)/i)?.[1] || '';
      if (slug) {
        try {
          const startedAt = Date.now();
          await page.goto(`https://www.linkedin.com/company/${slug}/about/`, { waitUntil: 'domcontentloaded', timeout: 15000 });
          await this.waitForCompanyPageReady(page, { timeout: 5000, minDwellMs: 800, startedAt });
        } catch {}
        domains = await this.readPageSiteDomains(page);
        // Wider read: on the About page the site can sit in any external link.
        if (!domains.some((domain) => sameSiteDomain(domain, expected))) {
          const wide = await this.readPageSiteDomains(page, { all: true });
          domains = [...new Set([...domains, ...wide])];
        }
      }
    }
    if (!domains.length) return { status: 'unknown', domains, expected };
    const matched = domains.some((domain) => sameSiteDomain(domain, expected));
    if (matched) return { status: 'match', domains, expected };
    const brandLabelOf = (domain) => {
      const root = siteRootDomain(domain);
      const label = root ? root.split('.')[0] : '';
      return label && label.length >= 3 ? label : '';
    };
    const expectedBrand = brandLabelOf(expected);
    if (expectedBrand && domains.some((domain) => brandLabelOf(domain) === expectedBrand)) {
      return { status: 'same_brand', domains, expected };
    }
    return { status: 'mismatch', domains, expected };
  }

  async isValidCompanyPage(page, companyName, { deep = false } = {}) {
    try {
      const info = await page.evaluate(() => {
        const bodyText = document.body ? document.body.innerText.slice(0, 8000) : '';
        const titleText = document.title || '';
        if (/this page doesn.t exist|page not found|couldn.t be found|page (?:is )?unavailable|not available anymore/i.test(bodyText) || /page not found|page unavailable/i.test(titleText)) {
          return { ok: false, reason: '404 text on page' };
        }
        if (!window.location.href.includes('/company/')) {
          return { ok: false, reason: 'redirected away from /company/' };
        }
        const slug = (window.location.href.match(/\/company\/([^/?#]+)/i) || [])[1] || '';
        if (!slug || /^(unavailable|unknown|not[-_]?(?:available|found)|none|null|undefined|company)[-_]?\d*$/i.test(slug)) {
          return { ok: false, reason: `placeholder company page (${slug || 'no slug'})` };
        }
        // Auto-generated / unclaimed pages LOOK valid (name matches!) but have
        // zero members — e.g. /company/angel-one/ vs the real /company/angelone/.
        if (/unclaimed page|automatically created by LinkedIn|0 associated members|no employees found/i.test(bodyText)) {
          return { ok: false, reason: 'unclaimed/auto-generated page (0 members)', unclaimed: true };
        }
        if (/\b0\s+(employees|members|associated members)\b/i.test(bodyText)) {
          return { ok: false, reason: '0 members detected', unclaimed: true };
        }
        const nameEl = document.querySelector(
          '.org-top-card-summary__title, .org-top-card__title, h1.top-card-layout__title, h1'
        );
        let shownName = nameEl ? (nameEl.textContent || '').trim() : '';
        if (!shownName && titleText && !/feed|login|search/i.test(titleText)) {
          shownName = titleText.split(/[:|•·-]/)[0].trim();
        }
        const hasOrg = Boolean(
          document.querySelector('.org-top-card, .org-top-card-summary, [data-test-id="org-top-card"], .org-people-profile-card, a[href*="/in/"]') ||
          /followers|employees|associated members/i.test(bodyText) ||
          window.location.href.includes('/company/')
        );
        const folMatch = bodyText.match(/([\d.,]+[KMB]?)\s*followers/i);
        const empMatch = bodyText.match(/([\d.,]+[KMB]?)\s*employees/i);
        return {
          ok: hasOrg,
          shownName,
          followersText: folMatch ? folMatch[1] : (empMatch ? empMatch[1] : ''),
          reason: hasOrg ? '' : 'no org card markers'
        };
      });
      if (!info || !info.ok) {
        return { ok: false, reason: info?.reason || 'unknown', unclaimed: Boolean(info?.unclaimed) };
      }
      // Name sanity check: the page must show the target company itself, not
      // a product or branch page (a "Zycus" campaign must not use
      // "Zycus-iContract").
      const shown = String(info.shownName || '').toLowerCase();
      const rawComp = String(this.config?.companyName || '').toLowerCase();
      const aliasMatch = (rawComp === 'ai2' || rawComp.includes('allen')) && (shown.includes('allen') || shown.includes('ai') || shown.includes('ai2'));
      if (!aliasMatch) {
        const nameCheck = companyPageNameCheck(info.shownName, [
          companyName,
          this.config?.companyName,
          this.config?.canonicalCompanyName,
        ].filter(Boolean));
        if (!nameCheck.ok) {
          if (nameCheck.subBrand) {
            return {
              ok: false,
              subBrand: true,
              shownName: info.shownName,
              followers: parseFollowerCount(info.followersText),
              reason: `${nameCheck.reason} — not the main company page`,
            };
          }
          return { ok: false, reason: nameCheck.reason === 'name mismatch' ? `name mismatch (page shows "${info.shownName}")` : nameCheck.reason };
        }
      }
      // Same name is not enough: the page must also claim the job's website.
      // "EDMO" (goedmo.com) and several unrelated "EDMO" pages all pass the
      // name check, and only the website tells them apart.
      const site = await this.companySiteStatus(page, { deep });
      if (site.expected && site.status === 'mismatch') {
        return { ok: false, reason: `website mismatch (page shows ${site.domains[0]}, job posting is ${site.expected})`, site };
      }
      if (site.expected && site.status === 'same_brand') {
        return {
          ok: false,
          sameBrand: true,
          shownName: info.shownName,
          followers: parseFollowerCount(info.followersText),
          reason: `alternate domain (page shows ${site.domains[0]}, job posting is ${site.expected})`,
          site,
        };
      }
      if (site.expected && site.status === 'unknown') {
        return {
          ok: false,
          nameOnly: true,
          shownName: info.shownName,
          followers: parseFollowerCount(info.followersText),
          reason: `page shows no website to confirm ${site.expected}`,
          site,
        };
      }
      return { ok: true, shownName: info.shownName, followers: parseFollowerCount(info.followersText), site };
    } catch (err) {
      return { ok: false, reason: err.message };
    }
  }

  // Resolve the REAL linkedin.com/company/<slug> for a display name like "Ai2" or "Angel One"
  // Probes candidates with AI canonical cross-check, validates live on /people/,
  // and falls back gracefully to Universal People Search if no dedicated page exists.
  async resolveCompanyPeopleUrl(page) {
    if (this.config.companyUrlProvided) {
      const providedSlug = companySlugFromUrl(this.config.basePeopleUrl);
      if (isPlaceholderCompanySlug(providedSlug)) {
        // A job/scraped link can carry /company/unavailable/ — that page is not
        // the employer, so resolve the real company from its name instead.
        this.log(`⚠️ The LinkedIn company link points to /company/${providedSlug || 'unknown'}/, which is not a real company page. Resolving "${this.config.companyName}" properly instead.`, 'warning');
        this.config.companyUrlProvided = false;
      } else {
        this.log(`🔗 Using provided LinkedIn company URL: ${this.config.basePeopleUrl}`, 'info');
        return true;
      }
    }
    const name = this.config.companyName;
    // The website domain is part of the cache key: learning the page for
    // "Edmo" without it cached an unrelated "EDMO" page before.
    const cacheKey = `${String(name || '').toLowerCase().trim()}|${this.config.companyDomain || ''}`;
    if (this.config.companyDomain) {
      this.log(`🏷️ Employer website from the job posting: ${this.config.companyDomain} — only a LinkedIn page that lists this website will be used.`, 'info');
    }

    const useSlug = (slug, how, { usePageUrl = true } = {}) => {
      const urlMatch = usePageUrl ? (page.url() || '').match(/\/company\/([^\/?#]+)/i) : null;
      const actualSlug = urlMatch && urlMatch[1] ? urlMatch[1].toLowerCase() : String(slug || '').toLowerCase();
      if (isPlaceholderCompanySlug(actualSlug)) {
        this.log(`⚠️ LinkedIn redirected to /company/${actualSlug}/ instead of a real company page — it is ignored, never used for invites.`, 'warning');
        return false;
      }
      this.config.companySlug = actualSlug;
      this.config.companyProfileUrl = `https://www.linkedin.com/company/${actualSlug}/`;
      this.config.basePeopleUrl = `https://www.linkedin.com/company/${actualSlug}/people/`;
      this.companySlugCache[cacheKey] = actualSlug;
      this.saveCompanySlugCache();
      this.log(`🔗 Resolved LinkedIn company "${name}" → linkedin.com/company/${actualSlug}/ (${how})`, 'success');
      return true;
    };

    // Cached slug is re-validated against /people/
    const cached = this.companySlugCache[cacheKey];
    if (cached && isPlaceholderCompanySlug(cached)) {
      delete this.companySlugCache[cacheKey];
      this.saveCompanySlugCache();
      this.log(`🧹 Dropped the cached placeholder company page "${cached}" for "${name}" — resolving it again.`, 'warning');
    }
    if (cached && !isPlaceholderCompanySlug(cached)) {
      try {
        const startedAt = Date.now();
        await page.goto(`https://www.linkedin.com/company/${cached}/people/`, { waitUntil: 'domcontentloaded', timeout: 20000 });
        if (isPlaceholderCompanySlug(companySlugFromUrl(page.url()))) {
          throw new Error('placeholder company page');
        }
        await this.waitForCompanyPageReady(page, { startedAt });
        const check = await this.isValidCompanyPage(page, name, { deep: true });
        if (check.ok) {
          if (useSlug(cached, `cached, ${(check.followers || 0).toLocaleString('en-IN')} followers/members`)) return true;
        } else {
          this.log(`⚠️ Cached slug "${cached}" no longer valid (${check.reason}) — re-resolving...`, 'warning');
          delete this.companySlugCache[cacheKey];
          this.saveCompanySlugCache();
        }
      } catch (err) {
        this.log(`⚠️ Cached slug check failed: ${err.message} — re-resolving...`, 'warning');
      }
    }

    // Step 1: AI Canonical Cross-Check
    let aiInfo = null;
    try {
      this.log(`🧠 AI Cross-Check: Resolving canonical identity for "${name}"...`, 'info');
      aiInfo = await Promise.race([
        this.resolveCanonicalCompany(name, this.config.companyDomain),
        new Promise((resolve) => setTimeout(() => resolve(null), 6000)),
      ]).catch(() => null);
      if (aiInfo?.fullName) {
        this.config.canonicalCompanyName = aiInfo.fullName;
        this.log(`✅ Canonical Company: "${aiInfo.fullName}" (Slug hint: ${aiInfo.primarySlug || 'n/a'})`, 'info');
      }
    } catch (err) {
      this.log(`⚠️ AI resolution note: ${err.message}`, 'warning');
    }

    // Candidates: Predefined known slug + AI primary + AI alternates + AI full name candidates + raw input candidates
    const rawCandidates = [];
    const cleanKey = cacheKey.replace(/[^a-z0-9]+/g, '');
    const knownPredefinedSlug = KNOWN_COMPANY_SLUGS[cacheKey] || KNOWN_COMPANY_SLUGS[cleanKey];
    const nameSlugs = this.companySlugCandidates(name);
    if (knownPredefinedSlug) rawCandidates.push(knownPredefinedSlug);
    // The company's own name slug ("zycus") is probed before AI guesses: an AI
    // or directory guess can land on a product page ("zycus-icontract").
    rawCandidates.push(...nameSlugs.slice(0, 1));
    if (aiInfo?.primarySlug) rawCandidates.push(aiInfo.primarySlug);
    if (Array.isArray(aiInfo?.alternateSlugs)) rawCandidates.push(...aiInfo.alternateSlugs);
    if (aiInfo?.fullName) rawCandidates.push(...this.companySlugCandidates(aiInfo.fullName));
    rawCandidates.push(...nameSlugs.slice(1));
    // The website's brand root often is the slug (jobsearch.harman.com → harman,
    // goedmo.com → goedmo). Never use a careers subdomain label like "jobsearch".
    if (this.config.companyDomain) {
      const root = siteRootDomain(this.config.companyDomain);
      const label = root.split('.')[0];
      if (label && label.length >= 3) {
        rawCandidates.push(label, `${label}-international`, root.replace(/\./g, '-'));
      }
    }
    // Keep direct slug probes fast (top 3 high-signal candidates) so LinkedIn
    // company directory search runs quickly instead of spending minutes on
    // speculative suffixes like "-solutions-private-limited".
    const candidates = [...new Set(rawCandidates.map(s => String(s || '').toLowerCase().replace(/[^a-z0-9-]+/g, '').replace(/^-+|-+$/g, '')).filter(Boolean))]
      .filter((slug) => !isPlaceholderCompanySlug(slug))
      .slice(0, 3);

    this.log(`🔗 Probing candidate company pages for "${name}" — trying: ${candidates.join(', ')} ...`, 'info');
    let best = null; // { slug, followers, shownName }
    let sameBrandBest = null; // { slug, followers, shownName, domain }
    let nameOnlyBest = null; // { slug, followers, shownName }
    let subBrandBest = null; // { slug, followers, shownName } — last resort only
    const recordFallback = (candSlug, check) => {
      const followers = check.followers || 0;
      if (check.sameBrand) {
        if (!sameBrandBest || followers > sameBrandBest.followers) {
          sameBrandBest = { slug: candSlug, followers, shownName: check.shownName, domain: check.site?.domains?.[0] || '' };
        }
      } else if (check.nameOnly) {
        if (!nameOnlyBest || followers > nameOnlyBest.followers) {
          nameOnlyBest = { slug: candSlug, followers, shownName: check.shownName };
        }
      } else if (check.subBrand) {
        if (!subBrandBest || followers > subBrandBest.followers) {
          subBrandBest = { slug: candSlug, followers, shownName: check.shownName };
        }
      }
    };
    for (const cand of candidates) {
      if (this.shouldStop) return false;
      try {
        const startedAt = Date.now();
        await page.goto(`https://www.linkedin.com/company/${cand}/people/`, { waitUntil: 'domcontentloaded', timeout: 20000 });
        // LinkedIn redirects an unknown slug to /company/unavailable/. Stop on
        // that placeholder immediately instead of waiting for the org card.
        const actualSlug = companySlugFromUrl(page.url());
        if (isPlaceholderCompanySlug(actualSlug)) {
          this.log(`   ⚠️ linkedin.com/company/${cand}/people/ → placeholder (${actualSlug || 'no slug'}), skipped`, 'info');
          continue;
        }
        await this.waitForCompanyPageReady(page, { minDwellMs: 1000, startedAt });
        const check = await this.isValidCompanyPage(page, aiInfo?.fullName || name, { deep: true });
        if (check.ok) {
          const followers = check.followers || 0;
          const siteConfirmed = check.site?.status === 'match';
          this.log(`   • linkedin.com/company/${cand}/people/ → "${check.shownName || cand}" (${followers.toLocaleString('en-IN')} followers/members)${siteConfirmed ? ` — website ${check.site.expected} confirmed` : ''}`, 'info');
          if (siteConfirmed) {
            // The job posting's website is unique for this employer, so the
            // first confirmed page is the right one. Stop scanning other
            // same-named companies and work with this page.
            this.log(`✅ Website ${check.site.expected} matches linkedin.com/company/${cand}/ — stopping the company scan here.`, 'success');
            if (!this.shouldStop && useSlug(cand, `website ${check.site.expected} confirmed`)) return true;
          }
          if (!best || followers > best.followers) {
            best = { slug: cand, followers, shownName: check.shownName };
          }
        } else {
          recordFallback(cand, check);
          this.log(`   • linkedin.com/company/${cand}/ rejected (${check.reason})`, 'info');
        }
      } catch (err) {
        this.log(`   • probe failed for "${cand}": ${err.message}`, 'warning');
      }
    }
    if (best && !this.shouldStop && useSlug(best.slug, `"${best.shownName || name}", ${best.followers.toLocaleString('en-IN')} followers/members`, { usePageUrl: false })) {
      return true;
    }

    // Step 2: Fallback to LinkedIn company directory search
    try {
      if (!this.shouldStop) {
        const query = aiInfo?.fullName || name;
        this.log(`🔎 Direct slug probes inconclusive — searching LinkedIn company directory for "${query}"...`, 'info');
        const searchStartedAt = Date.now();
        await page.goto(
          `https://www.linkedin.com/search/results/companies/?keywords=${encodeURIComponent(query)}`,
          { waitUntil: 'domcontentloaded', timeout: 45000 }
        );
        await page
          .waitForFunction(
            () => document.querySelector("li.reusable-search__result-container, .search-results-container, a[href*='/company/']"),
            { timeout: 12000 }
          )
          .catch(() => {});
        const searchDwell = 1200 - (Date.now() - searchStartedAt);
        if (searchDwell > 0) await this.sleep(searchDwell);
        const searchSlugs = await page.evaluate(() => {
          const resultSlugs = [];
          const resultCards = document.querySelectorAll(
            "li.reusable-search__result-container, [data-view-name*='search-entity-result'], .search-results-container li"
          );
          for (const card of resultCards) {
            const link = card.querySelector("a[href*='/company/']");
            if (link) {
              const href = link.getAttribute('href') || link.href || '';
              const m = href.match(/\/company\/([^\/?#]+)/);
              if (m && m[1] && !['feed', 'jobs', 'people', 'about', 'posts', 'setup'].includes(m[1].toLowerCase())) {
                resultSlugs.push(m[1].toLowerCase());
              }
            }
          }
          if (resultSlugs.length === 0) {
            const links = [...document.querySelectorAll("a[href*='/company/']")];
            for (const a of links) {
              const href = a.getAttribute('href') || a.href || '';
              const m = href.match(/\/company\/([^\/?#]+)/);
              if (m && m[1] && !['feed', 'jobs', 'people', 'about', 'posts', 'setup'].includes(m[1].toLowerCase())) {
                resultSlugs.push(m[1].toLowerCase());
              }
            }
          }
          return [...new Set(resultSlugs)];
        });

        // Check more results when a domain must be matched: the right page can
        // sit below same-named companies in the directory order.
        const searchLimit = this.config.companyDomain ? 10 : 3;
        for (const foundSlug of searchSlugs.slice(0, searchLimit)) {
          if (isPlaceholderCompanySlug(foundSlug)) continue;
          this.log(`   • Testing search result slug: linkedin.com/company/${foundSlug}/people/ ...`, 'info');
          const startedAt = Date.now();
          await page.goto(`https://www.linkedin.com/company/${foundSlug}/people/`, { waitUntil: 'domcontentloaded', timeout: 20000 });
          if (isPlaceholderCompanySlug(companySlugFromUrl(page.url()))) continue;
          await this.waitForCompanyPageReady(page, { minDwellMs: 1000, startedAt });
          const check = await this.isValidCompanyPage(page, aiInfo?.fullName || name, { deep: true });
          if (check.ok) {
            const siteConfirmed = check.site?.status === 'match';
            this.log(`   • linkedin.com/company/${foundSlug}/people/ → "${check.shownName || foundSlug}"${siteConfirmed ? ` — website ${check.site.expected} confirmed` : ''}`, 'info');
            // First page whose website matches the job posting wins, and the
            // remaining same-named companies are not scanned at all.
            if (useSlug(foundSlug, siteConfirmed ? `via company search, website ${check.site.expected} confirmed` : `via company search: "${check.shownName || foundSlug}"`)) return true;
          } else {
            recordFallback(foundSlug, check);
            this.log(`   • linkedin.com/company/${foundSlug}/ skipped (${check.reason})`, 'info');
          }
        }
      }
    } catch (err) {
      this.log(`⚠️ Company search fallback note: ${err.message}`, 'warning');
    }

    // Fallback priority when no exact website match was found:
    // 1. Same-brand page on another TLD (e.g. ritual.net for ritual.global).
    // 2. Name-matched active page whose website LinkedIn did not expose.
    if (sameBrandBest && !this.shouldStop) {
      const label = `same-brand alternate domain ${sameBrandBest.domain || 'matched'} for ${this.config.companyDomain}`;
      this.log(`✅ Using linkedin.com/company/${sameBrandBest.slug}/ (${label}).`, 'info');
      if (useSlug(sameBrandBest.slug, label, { usePageUrl: false })) return true;
    }
    if (nameOnlyBest && !this.shouldStop) {
      const label = `name-matched "${nameOnlyBest.shownName || name}" (website not readable on page)`;
      this.log(`⚠️ Using linkedin.com/company/${nameOnlyBest.slug}/ (${label}).`, 'warning');
      if (useSlug(nameOnlyBest.slug, label, { usePageUrl: false })) return true;
    }
    if (subBrandBest && !this.shouldStop) {
      const label = `product/branch page "${subBrandBest.shownName || name}" — no main company page found`;
      this.log(`⚠️ Using linkedin.com/company/${subBrandBest.slug}/ (${label}).`, 'warning');
      if (useSlug(subBrandBest.slug, label, { usePageUrl: false })) return true;
    }

    // Step 3: Bulletproof Universal Recruiter Search Fallback
    const searchTarget = aiInfo?.fullName || name;
    if (this.config.companyDomain && !this.shouldStop) {
      // Universal search verifies only the employer NAME, so another company
      // with the same name would still pass. Never send from an unconfirmed
      // page when the job posting names the employer's own website.
      this.config.resolutionError = `No LinkedIn company page for "${name}" lists the job posting's website ${this.config.companyDomain}. Check the company website or add the LinkedIn company link, then start again. No messages were sent.`;
      this.log(`⛔ ${this.config.resolutionError}`, 'error');
      return false;
    }
    this.config.useGlobalSearch = true;
    this.config.searchTargetCompany = searchTarget;
    // Global search results are NOT employees of the target company, so every
    // invitee from here must have their current employer verified first.
    this.config.verifyEmployment = true;
    this.log(
      `🌐 Dedicated company page not found or unclaimed. Activating LinkedIn Universal Recruiter Search for "${searchTarget}" (each profile is verified for current employment before an invite is sent).`,
      'info'
    );
    return true;
  }

  normalizeConfig(rawConfig) {
    const defaultRoles = ['Recruiter', 'Talent Acquisition', 'HR', 'Hiring Manager', 'Engineering Manager'];
    const roles = Array.isArray(rawConfig.roles) && rawConfig.roles.length > 0
      ? rawConfig.roles.map(r => r.trim()).filter(Boolean)
      : defaultRoles;

    const compInput = (rawConfig.company || '').trim();
    if (!compInput) {
      throw new Error('Target Company is required. Please specify a target company name or LinkedIn URL.');
    }
    const cleanCompany = extractCompanyName(compInput);
    let basePeopleUrl = '';
    let companyUrlProvided = false;

    const explicitLinkedInUrl = String(rawConfig.linkedinCompanyUrl || '').trim();
    if (explicitLinkedInUrl.includes('linkedin.com/company/')) {
      companyUrlProvided = true;
      const match = explicitLinkedInUrl.match(/https?:\/\/(?:www\.)?linkedin\.com\/company\/([^/\?]+)/i);
      if (match && match[1]) {
        basePeopleUrl = `https://www.linkedin.com/company/${match[1]}/people/`;
      } else {
        basePeopleUrl = explicitLinkedInUrl.endsWith('/') ? explicitLinkedInUrl : `${explicitLinkedInUrl}/`;
        if (!basePeopleUrl.includes('/people/')) {
          basePeopleUrl = `${basePeopleUrl.replace(/\/$/, '')}/people/`;
        }
      }
    } else if (compInput.includes('linkedin.com/company/')) {
      companyUrlProvided = true;
      const match = compInput.match(/https?:\/\/(www\.)?linkedin\.com\/company\/([^/\?]+)/i);
      if (match && match[2]) {
        basePeopleUrl = `https://www.linkedin.com/company/${match[2]}/people/`;
      } else {
        basePeopleUrl = compInput.endsWith('/') ? compInput : compInput + '/';
        if (!basePeopleUrl.includes('/people/')) {
          basePeopleUrl = basePeopleUrl.replace(/\/$/, '') + '/people/';
        }
      }
    } else if (String(rawConfig.companyId || '').trim()) {
      // The tracker already confirmed this numeric company id in Stage 1.
      // LinkedIn company URLs accept the numeric id, so Stage 2 can open the
      // people page directly instead of probing/searching for the company again.
      companyUrlProvided = true;
      basePeopleUrl = `https://www.linkedin.com/company/${encodeURIComponent(String(rawConfig.companyId).trim())}/people/`;
    } else {
      const slug = cleanCompany.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      const companySlug = slug || 'company';
      basePeopleUrl = `https://www.linkedin.com/company/${companySlug}/people/`;
    }

    const connPerFilter = parseInt(rawConfig.connectionsPerFilter, 10) || 10;

    return {
      companyName: cleanCompany,
      // The employer's own website from the job posting, used to reject
      // same-named but unrelated LinkedIn company pages.
      // A domain that does not look like this company (e.g. a job board that
      // carried the posting) is ignored instead of blocking the right page.
      companyDomain: trustedCompanyDomain(rawConfig.companyDomain || '', cleanCompany),
      basePeopleUrl,
      companyUrlProvided,
      roles,
      roleTargets: rawConfig.roleTargets && typeof rawConfig.roleTargets === 'object' ? rawConfig.roleTargets : null,
      totalTarget: typeof rawConfig.totalTarget === 'number' ? rawConfig.totalTarget : null,
      connectionsPerFilter: connPerFilter,
      delayBetweenConnections: rawConfig.delayBetweenConnections || { min: 9000, max: 16000 },
      delayBetweenRoles: rawConfig.delayBetweenRoles || { min: 4000, max: 7000 },
      typingDelay: 10,
      connectionNote: rawConfig.connectionNote || '',
      // What the note is about: the role being applied for and the job board id.
      jobRole: rawConfig.jobRole || rawConfig.roleTitle || (roles[0] || ''),
      jobId: rawConfig.jobId || rawConfig.jobReference || '',
      // Job application context persisted on sent connection records so Job
      // Tracker shows the LinkedIn outreach for the right application.
      jobRecordId: rawConfig.jobRecordId || '',
      jobUrl: rawConfig.jobUrl || '',
      jobTitle: rawConfig.jobTitle || '',
      jobCompany: rawConfig.jobCompany || '',
      campaignId: rawConfig.campaignId || '',
      useAINotes: rawConfig.useAINotes !== false,
      excludeProfiles: Array.isArray(rawConfig.excludeProfiles) ? rawConfig.excludeProfiles : [],
      // Card-level employment checks are off by default: the person came from the
      // company's own People page after the role filter was applied.
      verifyEmployment: rawConfig.verifyEmployment === true,
      geminiApiKey: rawConfig.geminiApiKey || process.env.GEMINI_API_KEY || '',
      geminiModel: rawConfig.geminiModel || 'gemini-3.6-flash',
      chromePath: rawConfig.chromePath || 'D:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
      headless: rawConfig.headless === true,
      sessionDir: rawConfig.sessionDir || '',
      senderName: (rawConfig.userProfile && rawConfig.userProfile.fullName) || rawConfig.senderName || 'Student',
      senderCollege: cleanCollegeName((rawConfig.userProfile && (rawConfig.userProfile.college || rawConfig.userProfile.university)) || rawConfig.senderCollege || 'B.Tech CSE') || 'B.Tech CSE',
      senderYear: (rawConfig.userProfile && rawConfig.userProfile.year) || rawConfig.senderYear || '2027',
      senderField: (rawConfig.userProfile && (rawConfig.userProfile.field || rawConfig.userProfile.department)) || rawConfig.senderField || 'Computer Science',
      senderDomain: (rawConfig.userProfile && (rawConfig.userProfile.targetRole || rawConfig.userProfile.domain)) || rawConfig.senderDomain || 'Software Engineering',
    };
  }

  async verifyTargetEmployment(profileUrl) {
    if (!profileUrl) return { verified: false, employer: '', evidence: 'Profile URL missing' };
    const absolute = profileUrl.startsWith('http') ? profileUrl : `https://www.linkedin.com${profileUrl}`;
    const checkPage = guardPage(
      await withDeadline(() => this.browser.newPage(), 15000, 'Opening an employment check tab timed out.'),
      { label: 'Employment check page' },
    );
    try {
      await checkPage.goto(absolute, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await this.sleep(2500);
      const check = await checkPage.evaluate(() => {
        const section = Array.from(document.querySelectorAll('section')).find((node) => {
          const title = (node.querySelector('h2')?.innerText || node.querySelector('h3')?.innerText || '').trim();
          return /^(experience|work experience)$/i.test(title);
        });
        if (!section) return { employer: '', evidence: 'No readable Experience section on LinkedIn profile' };
        for (const item of Array.from(section.querySelectorAll('li, [data-view-name]'))) {
          const text = (item.innerText || '').replace(/\s+/g, ' ').trim();
          if (!/\b(present|current)\b/i.test(text)) continue;
          const link = item.querySelector('a[href*="/company/"]');
          const employer = (link?.innerText || '').replace(/\s+/g, ' ').trim();
          if (employer) return { employer, evidence: text.slice(0, 240) };
        }
        return { employer: '', evidence: 'No current Experience entry found on LinkedIn profile' };
      });
      const normalize = (value) => String(value || '').toLowerCase().replace(/&/g, ' and ')
        .replace(/\b(incorporated|inc|corporation|corp|company|co|limited|ltd|llc|plc|pvt|private|technologies|technology)\b/g, ' ')
        .replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
      const employerKey = normalize(check.employer);
      const targetKey = normalize(this.config.canonicalCompanyName || this.config.companyName);
      const verified = Boolean(employerKey && targetKey && (employerKey === targetKey
        || (employerKey.length >= 4 && targetKey.length >= 4 && (employerKey.includes(targetKey) || targetKey.includes(employerKey)))));
      return { verified, employer: check.employer || '', evidence: check.evidence || '' };
    } finally {
      await withDeadline(() => checkPage.close(), 4000).catch(() => {});
    }
  }

  log(message, level = 'info') {
    const timestamp = new Date().toLocaleTimeString('en-IN', { hour12: true });
    const payload = { timestamp, message, level };
    this.emit('log', payload);
  }

  async hasSecurityChallenge(page) {
    const check = await inspectLinkedInPage(page);
    return check.state === 'challenge';
  }

  updateProgress(currentRole, currentRoleSent = 0) {
    const totalRoles = this.config.roles.length;
    const totalTarget = totalRoles * this.config.connectionsPerFilter;
    this.stats.totalTarget = totalTarget;
    this.emit('progress', {
      stats: this.stats,
      currentRole,
      currentRoleSent,
      targetPerRole: this.config.connectionsPerFilter,
      totalRoles,
    });
  }

  sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  randomDelay(min, max) {
    return Math.floor(Math.random() * (max - min + 1)) + min;
  }

  async waitRandom(min, max, label = '') {
    const ms = this.randomDelay(min, max);
    if (label) {
      this.log(`⏳ ${label} — ${(ms / 1000).toFixed(0)}s wait...`, 'wait');
    }
    const until = Date.now() + ms;
    while (Date.now() < until) {
      if (this.shouldStop || this.skipUserRequested) return;
      await this.sleep(Math.min(1000, Math.max(0, until - Date.now())));
    }
  }

  /** Record a candidate skipped because the user pressed Skip User. */
  skipCandidateByUser({ name, url, headline, roleKeyword, failedProfiles, filterSentCount = 0 }) {
    this.stats.skipped++;
    this.emit('skipped', {
      name,
      url,
      headline,
      company: this.config.companyName,
      role: roleKeyword,
      error: 'Skipped by user.',
      at: new Date().toISOString(),
    });
    this.log(`⏭️ ${name} skipped by user.`, 'skip');
    const targetUrl = (url || '').toLowerCase();
    if (failedProfiles) {
      if (name) failedProfiles.add(name);
      if (targetUrl) failedProfiles.add(targetUrl);
    }
    this.updateProgress(roleKeyword, filterSentCount);
  }

  getRecipientCategory(role = '', headline = '') {
    const text = `${role} ${headline}`.toLowerCase();
    if (/\b(recruiter|talent acquisition|hr|human resources|hiring manager|sourcing|talent partner|staffing)\b/i.test(text)) {
      return 'recruiter';
    }
    if (/\b(intern|graduate|jr|junior|associate|trainee|fresher|campus|student)\b/i.test(text)) {
      return 'recentGrad';
    }
    return 'professional';
  }

  async generateAINote(personName, headline = '', role = '', genderHint = '') {
    if (!this.config.useAINotes || (!this.config.geminiApiKey && !hasFreeLLMAPI())) return null;

    const category = this.getRecipientCategory(role, headline);
    const firstName = this.getFirstName(personName);
    const company = this.config.companyName;

    const senderName = this.config.senderName;
    const senderYear = this.config.senderYear;
    const senderField = this.config.senderField;
    const senderCollege = this.config.senderCollege;
    const senderDomain = this.config.senderDomain;

    let categoryPrompt = '';
    if (category === 'recruiter') {
      categoryPrompt = `
RECIPIENT CATEGORY: Recruiter at Target Company
GUIDE TEMPLATE STRUCTURE TO FOLLOW:
"Hi [Name], I'm exploring internship opportunities at [Company] in [domain]. As someone who recruits for this space, your perspective would be invaluable. Happy to connect!"

REQUIREMENTS FOR THIS RECRUITER NOTE:
- Address recipient: "${firstName}" (or honorific if specified)
- Fill [Company]: "${company}"
- Fill [domain]: "${senderDomain}"
- Keep it under 200 characters. Explain why reaching out specifically to THEM (as someone who recruits for this space).`;
    } else if (category === 'recentGrad') {
      const currentRole = headline ? headline.split('|')[0].split('-')[0].trim() : role || 'Team Member';
      categoryPrompt = `
RECIPIENT CATEGORY: Senior Student / Recent Grad
GUIDE TEMPLATE STRUCTURE TO FOLLOW:
"Hi [Name], I came across your profile while researching [Company]. Your transition to [Company] as [Role] is exactly the kind of journey I'm working toward. Would love to connect and hear your story when you have a moment!"

REQUIREMENTS FOR THIS RECENT GRAD NOTE:
- Address recipient: "${firstName}" (or honorific if specified)
- Fill [Company]: "${company}"
- Fill [Role]: "${currentRole}"
- Keep it under 250 characters. Admire their transition from student to ${company}.`;
    } else {
      const workDetail = headline ? headline.split('|')[0].split('-')[0].trim() : 'engineering work';
      categoryPrompt = `
RECIPIENT CATEGORY: Student to Industry Professional
GUIDE TEMPLATE STRUCTURE TO FOLLOW:
"Hi [Name], I'm [Your Name], a [Year] [Field] student at [College]. I admire your work at [Company] — especially [specific project/role detail]. Would love to connect and learn from your journey!"

REQUIREMENTS FOR THIS PROFESSIONAL NOTE:
- Address recipient: "${firstName}" (or honorific if specified)
- Fill [Your Name]: "${senderName}"
- Fill [Year]: "${senderYear}"
- Fill [Field]: "${senderField}"
- Fill [College]: "${senderCollege}"
- Fill [Company]: "${company}"
- Fill [specific project/role detail]: "${workDetail}"
- Maximum 2 short sentences, under 300 characters. DO NOT lead with "I need help finding a job".`;
    }

    const modelsToTry = [
      this.config.geminiModel,
      'gemini-3.6-flash',
      'gemini-3.6-pro',
      'gemini-2.5-flash',
      'gemini-2.5-pro',
      'gemini-2.0-flash',
      'gemini-1.5-flash-latest',
    ].filter((m, i, self) => m && self.indexOf(m) === i);

    for (const modelName of modelsToTry) {
      try {
        let honorificRule;
        if (genderHint === 'female') {
          honorificRule = `- Respectfully address the recipient as "Hi ${firstName} mam". You MUST use "mam" — NEVER "sir" or "madam".`;
        } else if (genderHint === 'male') {
          honorificRule = `- Respectfully address the recipient as "Hi ${firstName} sir". You MUST use "sir" — NEVER "mam", "madam" or "ma'am".`;
        } else {
          honorificRule = `- Address the recipient by FIRST NAME ONLY (e.g., "Hi ${firstName}"). STRICTLY FORBIDDEN: "sir", "madam", "mam", "ma'am" — no gendered honorifics (gender unknown).`;
        }

        const prompt = `Write a personalized LinkedIn connection request note based on the guide below.

Recipient: ${personName} (${headline || role})
Company: ${company}

${categoryPrompt}

General Rules:
${honorificRule}
- CRITICAL: REPLACE ALL BRACKETS [ ] WITH ACTUAL DYNAMIC VALUES. DO NOT OUTPUT ANY BRACKETS OR PLACEHOLDERS LIKE [Name], [Company], OR [Your Name].
- Keep tone natural, polite, respectful, and genuine.
- NO emojis, NO hashtags, NO subject lines, NO raw quotes.

        Return ONLY the completed note text, nothing else.`;

        await this.geminiThrottle();
        let text = '';
        try {
          text = await askFreeLLM([{ role: 'user', content: prompt }], { maxTokens: 220 });
        } catch (freeError) {
          if (!this.config.geminiApiKey) throw freeError;
          const genAI = new GoogleGenerativeAI(this.config.geminiApiKey);
          const model = genAI.getGenerativeModel({ model: modelName });
          const result = await model.generateContent(prompt);
          text = result?.response?.text?.().trim() || '';
        }
        if (text) {
          const note = this.stripGenderedHonorifics(
            text
              .replace(/^["'`\s]+|["'`\s]+$/g, '')
              .split('\n')
              .join(' ')
              .substring(0, 290)
          );
          return note;
        }
      } catch (err) {
        if (err.message.includes('Quota exceeded') || err.message.includes('429')) {
          this.log(`ℹ️ Gemini API Limit hit. Using guide template for ${personName}...`, 'info');
          return null;
        }
      }
    }

    return null;
  }

  getFirstName(personName) {
    const cleaned = (personName || '')
      .replace(/^(Dr\.|Mr\.|Ms\.|Mrs\.|Prof\.)\s+/i, '')
      .replace(/\(.*?\)/g, '')
      .trim();
    const raw = cleaned.split(/\s+/)[0] || 'there';
    return raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase();
  }

  // Safety net: AI note lo gendered honorifics ekada padite remove chey
  // ("Sanghamitra sir" → "Sanghamitra", "Hi sir/madam" → "Hi")
  stripGenderedHonorifics(note) {
    return (note || '')
      // "Name sir," → "Name,"  /  "Name madam." → "Name."
      .replace(/\s+\b(sir|madam|mam|ma'?am)\b\s*([,!.])/gi, '$2')
      // "Name sir" (note end, punctuation ledu) → "Name"
      .replace(/\s+\b(sir|madam|mam|ma'?am)\b(?=\s*$)/gi, '')
      // "Hi sir" / "Dear madam" → "Hi" / "Dear"
      .replace(
        /\b(hi|hello|dear|hey|greetings|respected)\s+\b(sir|madam|mam|ma'?am)\b\s*([,!.])?/gi,
        '$1$3'
      )
      // "Sir," / "Madam." (note start) → remove
      .replace(/^\s*(sir|madam|mam|ma'?am)\b\s*([,!.])?\s*/i, '')
      // "Mr./Ms. Name" → "Name"
      .replace(/\b(mr|ms|mrs|dr|prof)\.?\s+/gi, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
  }

  detectHonorific(name, headline = '') {
    if (!name) return '';
    const cleaned = name.replace(/^(Dr\.|Mr\.|Ms\.|Mrs\.|Prof\.)\s+/i, '').trim();
    const firstName = cleaned.split(' ')[0].toLowerCase();
    const fullText = (cleaned + ' ' + headline).toLowerCase();

    // 1. Explicit title / pronoun check
    if (/\b(ms|mrs|miss|lady|she|her|female|woman)\b/i.test(fullText)) return 'mam';
    if (/\b(mr|sir|he|his|male|man)\b/i.test(fullText)) return 'sir';

    // 2. Comprehensive Female Names database (Indian & Western)
    const femaleNames = new Set([
      'priya', 'pooja', 'sneha', 'anitha', 'anita', 'sunita', 'sangeetha', 'swathi', 'swati', 'divya', 
      'kavya', 'bhavana', 'deepika', 'harini', 'haritha', 'ramya', 'soumya', 'sowmya', 'shruthi', 'shruti', 
      'reshma', 'aishwarya', 'lakshmi', 'radha', 'sravani', 'madhavi', 'padma', 'anusha', 'supriya', 'meena', 
      'neha', 'shilpa', 'vandana', 'geeta', 'geetha', 'monica', 'monika', 'rekha', 'sarita', 'savitha', 
      'archana', 'lavanya', 'bhavani', 'mounika', 'sravanthi', 'tejaswi', 'siri', 'sirisha', 'keerthi', 
      'keerthana', 'sruthi', 'pavani', 'pavitra', 'pavithra', 'amrutha', 'spandana', 'charitha', 'nandini', 
      'sailaja', 'rohini', 'yamini', 'usha', 'uma', 'laxmi', 'durga', 'parvathi', 'saraswathi', 'gowri', 
      'sandhya', 'revathi', 'roopa', 'rupa', 'vasudha', 'anupama', 'kusuma', 'shobha', 'hema', 'lata', 
      'veena', 'meenakshi', 'gayatri', 'preeti', 'jyoti', 'jyothi', 'nirmala', 'sujatha', 'vijaya', 'pushpa', 
      'bindu', 'chitra', 'madhuri', 'kalyani', 'soundarya', 'sushma', 'neelima', 'manjula', 'renuka', 
      'kamala', 'sarada', 'sharmila', 'sonia', 'tanya', 'riya', 'tanvi', 'iswarya', 'trisha', 'ananya', 
      'akshaya', 'shreya', 'shreeya', 'namrata', 'kriti', 'krithi', 'simran', 'poornima', 'pratyusha',
      'sushmitha', 'sushmita', 'poorvi', 'mahitha', 'nazia', 'suchitha', 'nikitha', 'nikita', 'preethi',
      'pranathi', 'deepthi', 'keerti', 'harika', 'alekhya', 'amulya', 'shravya', 'pranita', 'praneetha',
      'namratha', 'snehal', 'snigdha', 'varsha', 'diksha', 'deeksha', 'swetha', 'shwetha', 'meghana',
      'rachel', 'emily', 'jessica', 'hannah', 'laura', 'amanda', 'jennifer', 'ashley', 'stephanie',
      'nicole', 'elizabeth', 'megan', 'samantha', 'katherine', 'victoria', 'christina', 'michelle', 'lauren',
      'karen', 'susan', 'sarah', 'lisa', 'sandra', 'kimberly', 'donna', 'carol', 'ruth', 'sharon', 'deborah',
      'grace', 'alice', 'helen', 'janet', 'catherine', 'ann', 'anna', 'anne', 'maria', 'mary', 'patricia',
      'linda', 'barbara', 'margaret', 'dorothy', 'nancy', 'betty', 'shirley', 'cynthia', 'angela', 'melissa',
      'brenda', 'amy', 'rebecca', 'virginia', 'kathleen', 'pamela', 'martha', 'debra', 'carolyn', 'christine',
      'marie', 'frances', 'joyce', 'diane', 'julie', 'heather', 'teresa', 'doris', 'gloria', 'evelyn', 'jean',
      'cheryl', 'mildred', 'joan', 'judith', 'rose', 'janice', 'kelly', 'judy', 'kathy', 'theresa', 'beverly',
      'denise', 'tammy', 'irene', 'jane', 'lori', 'marry', 'karla', 'florence', 'julia'
    ]);

    if (femaleNames.has(firstName)) return 'mam';

    // 3. Comprehensive Male Names database (Indian & Western)
    const maleNames = new Set([
      'ravi', 'hari', 'giri', 'vamsi', 'sai', 'mani', 'gopi', 'aditya', 'surya', 'teja', 'satya', 'chandra',
      'krishna', 'rama', 'shiva', 'kiran', 'naveen', 'pavan', 'karthik', 'pradeep', 'sandeep', 'deepak',
      'anand', 'arun', 'varun', 'tarun', 'rahul', 'rohit', 'mohit', 'amit', 'sumit', 'vijay', 'ajay',
      'sanjay', 'rajesh', 'suresh', 'ramesh', 'mahesh', 'naresh', 'dinesh', 'lokesh', 'nilesh', 'hitesh',
      'jignesh', 'bhavesh', 'yash', 'harsh', 'dev', 'gautam', 'subba', 'venkat', 'balaji', 'naga',
      'prashant', 'srikant', 'pravin', 'nitin', 'pankaj', 'manish', 'ashok', 'alok', 'sunil', 'anil',
      'tushar', 'umesh', 'vikram', 'jitendra', 'dharma', 'rudra', 'koushik', 'saikiran', 'saiteja', 'raghu',
      'vasu', 'srinivas', 'srinivasa', 'venkatesh', 'satyanarayana', 'murali', 'prasad', 'baskar', 'bhaskar',
      'sekhar', 'shekhar', 'chaitanya', 'gowtham', 'gautham', 'akash', 'aakash', 'abhishek', 'adithya',
      'akhil', 'aman', 'ankit', 'anurag', 'aravind', 'arjun', 'aryan', 'ashwin', 'avinash', 'bharath',
      'dhanush', 'divyesh', 'ganesh', 'girish', 'harish', 'harsha', 'hemant', 'ishan', 'jaidev', 'jay',
      'karan', 'kaushik', 'kushal', 'madhav', 'manoj', 'mayank', 'mohan', 'mukesh', 'nagesh', 'narendra',
      'nikhil', 'nishant', 'omkar', 'parth', 'pranav', 'prateek', 'pratik', 'praveen', 'prem', 'raghav',
      'rajat', 'rajiv', 'rakesh', 'ranjeet', 'rishabh', 'rohan', 'sachin', 'sahil', 'samir', 'sameer',
      'sampath', 'sanath', 'shashank', 'shirish', 'shivaraj', 'shravan', 'shreyas', 'shyam', 'siddharth',
      'sidharth', 'somesh', 'sohan', 'subhash', 'sudarshan', 'sudhir', 'suhas', 'sujan', 'sumanth',
      'sundar', 'suraj', 'swapnil', 'swaroop', 'tanmay', 'tejas', 'uday', 'vaibhav', 'vedant', 'vignesh',
      'vikas', 'vimal', 'vinay', 'vineet', 'vinit', 'vinod', 'vipul', 'vishal', 'vishnu', 'vishwas',
      'vivek', 'yashwanth', 'yashwant', 'yatin', 'yogesh', 'james', 'john', 'robert', 'michael', 'william',
      'david', 'richard', 'joseph', 'thomas', 'charles', 'christopher', 'daniel', 'matthew', 'anthony',
      'donald', 'mark', 'paul', 'steven', 'andrew', 'kenneth', 'joshua', 'george', 'kevin', 'brian',
      'edward', 'ronald', 'timothy', 'jason', 'jeffrey', 'ryan', 'jacob', 'gary', 'nicholas', 'eric',
      'stephen', 'jonathan', 'larray', 'justin', 'scott', 'brandon', 'benjamin', 'samuel', 'gregory',
      'alexander', 'patrick', 'frank', 'raymond', 'jack', 'dennis', 'jerry', 'tyler', 'aaron', 'jose'
    ]);

    if (maleNames.has(firstName)) return 'sir';

    // 4. Specific female suffix check
    if (
      firstName.endsWith('shree') || firstName.endsWith('vathi') || firstName.endsWith('kumari') ||
      firstName.endsWith('devi') || firstName.endsWith('itha') || firstName.endsWith('itha') ||
      firstName.endsWith('anthi') || firstName.endsWith('aswi')
    ) {
      return 'mam';
    }

    return '';
  }

  /** Local name-database gender hint. Returns '' on unknown names (never guesses). */
  localGenderFromName(personName) {
    const honorific = this.detectHonorific(personName || '');
    return honorific === 'mam' ? 'female' : honorific === 'sir' ? 'male' : '';
  }

  // Honorific sanitizer — mistake-proof:
  // - genderHint 'female' → wrong "sir/madam" ni "mam" ki auto-correct
  // - genderHint 'male' → wrong "madam/mam" ni "sir" ki auto-correct
  // - hint lekunte → honorifics strip (safe fallback — gender guess cheyakudadu)
  // 🩹 Placeholder fix: AI/template lo "[Name]"/"{name}"/"<First Name>"/"[honorific]"
  // lanti placeholders literal ga poyakunda actual first name / honorific tho replace.
  fixNotePlaceholders(note, personName, genderHint = '') {
    const firstName = this.getFirstName(personName);
    const honorific = genderHint === 'female' ? 'mam' : genderHint === 'male' ? 'sir' : '';
    return (note || '')
      .replace(/\[\s*(first\s*name|firstname|name)\s*\]/gi, firstName)
      .replace(/\{\s*(first\s*name|firstname|name)\s*\}/gi, firstName)
      .replace(/<\s*(first\s*name|firstname|name)\s*>/gi, firstName)
      .replace(/[\[\{<]\s*(honorific|sir\s*\/\s*madam|sir\s+or\s+madam)\s*[\]\}>]/gi, honorific)
      .replace(/\s{2,}/g, ' ')
      .trim();
  }

  sanitizeHonorific(note, genderHint = '') {
    let n = note || '';
    if (genderHint === 'female') {
      n = n.replace(/\b(sir|madam|ma'?am)\b/gi, 'mam');
    } else if (genderHint === 'male') {
      n = n.replace(/\b(madam|mam|ma'?am)\b/gi, 'sir');
    } else {
      n = this.stripGenderedHonorifics(n);
    }
    return n.replace(/\s{2,}/g, ' ').replace(/\s+([,!.])/g, '$1').trim();
  }

  personalizeNote(name, headline = '', role = '', genderHint = '') {
    const firstName = this.getFirstName(name);
    const honorific = genderHint === 'female' ? 'mam' : genderHint === 'male' ? 'sir' : '';
    const nameWithHonorific = honorific ? `${firstName} ${honorific}` : firstName;
    const company = this.config.companyName || '';
    const jobRole = this.config.jobRole || role || '';
    const rawJobId = String(this.config.jobId || '').trim();
    const urlForId = String(this.config.jobUrl || '').trim();
    const jobId = (rawJobId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawJobId) ? rawJobId : '')
      || urlForId.match(/linkedin\.com\/jobs\/(?:view|collections|job-posting)\/(?:[^/?#]*-)?(\d{6,})(?:[/?#]|$)/i)?.[1]
      || urlForId.match(/[?&](?:gh_jid|jobid|job_id|reqid|requisitionid|postingid)=([A-Za-z0-9_-]{4,24})/i)?.[1]
      || urlForId.match(/_(REQ\d{3,}|JR\d{3,}|R-?\d{3,}|\d{5,})(?:[/?#]|$)/i)?.[1]
      || urlForId.match(/\/jobs?\/(\d{4,15})(?:[/?#]|$)/i)?.[1]
      || '';

    // A note written in the dashboard always wins over AI text and the default
    // template. When empty (or an old built-in default), the current default is used.
    const customNote = (this.config.connectionNote || '').trim();
    let note = customNote && !LEGACY_DEFAULT_CONNECTION_NOTES.includes(customNote)
      ? this.config.connectionNote
      : DEFAULT_CONNECTION_NOTE;

    const fill = (text, keys, value) => keys.reduce(
      (out, key) => out
        .replace(new RegExp(`\\[\\s*${key}\\s*\\]`, 'gi'), value)
        .replace(new RegExp(`\\{\\s*${key}\\s*\\}`, 'gi'), value)
        .replace(new RegExp(`<\\s*${key}\\s*>`, 'gi'), value),
      text,
    );

    note = fill(note, ['first\\s*name', 'firstname', 'name'], nameWithHonorific);
    note = fill(note, ['job\\s*role', 'job\\s*title', 'position', 'role'], jobRole);
    note = fill(note, ['company\\s*name', 'company'], company);
    note = fill(note, ['job\\s*id', 'jobid', 'job\\s*reference'], jobId);
    note = note.replace(/[{\[]\s*honorific\s*[}\]]/gi, honorific);

    // No job id on this job (or it was unknown) — drop the empty "(Job ID: )".
    note = note
      .replace(/\(\s*job\s*id\s*:?\s*\)/gi, '')
      .replace(/\s{2,}/g, ' ')
      .replace(/\s+([,!.])/g, '$1')
      .trim();

    if (!honorific) {
      note = this.stripGenderedHonorifics(note);
    }
    return note;
  }

  personalizeGuideNote(personName, headline = '', role = '', genderHint = '') {
    const firstName = this.getFirstName(personName);
    const honorific = genderHint === 'female' ? 'mam' : genderHint === 'male' ? 'sir' : '';
    const nameWithHonorific = honorific ? `${firstName} ${honorific}` : firstName;
    const company = this.config.companyName || 'the company';

    const senderName = this.config.senderName || 'Student';
    const senderYear = this.config.senderYear || '2027';
    const senderField = this.config.senderField || 'CSE';
    const senderCollege = this.config.senderCollege || 'college';
    const senderDomain = this.config.senderDomain || 'Software Engineering';

    const category = this.getRecipientCategory(role, headline);

    let note = '';
    if (category === 'recruiter') {
      note = `Hi ${nameWithHonorific}, I'm exploring internship opportunities at ${company} in ${senderDomain}. As someone who recruits for this space, your perspective would be invaluable. Happy to connect!`;
    } else if (category === 'recentGrad') {
      const recipientRoleStr = headline ? headline.split('|')[0].split('-')[0].trim() : role || 'Team Member';
      note = `Hi ${nameWithHonorific}, I came across your profile while researching ${company}. Your transition to ${company} as ${recipientRoleStr} is exactly the kind of journey I'm working toward. Would love to connect and hear your story when you have a moment!`;
    } else {
      const detailStr = headline ? `your ${headline.split('|')[0].split('-')[0].trim()}` : `your work at ${company}`;
      note = `Hi ${nameWithHonorific}, I'm ${senderName}, a ${senderYear} ${senderField} student at ${senderCollege}. I admire your work at ${company} — especially ${detailStr}. Would love to connect and learn from your journey!`;
    }

    if (!honorific) {
      note = this.stripGenderedHonorifics(note);
    }
    return note;
  }

  // --- Gender inference: pronouns → name (Gemini) → photo (Gemini vision, fallback) ---

  // Gemini calls madhya min gap — free tier RPM (~10/min) lopala untatam kosam
  async geminiThrottle() {
    const MIN_GAP = 6500; // ms — ~9 calls/min
    const now = Date.now();
    const wait = this._lastGeminiCallAt + MIN_GAP - now;
    if (wait > 0) await this.sleep(wait);
    this._lastGeminiCallAt = Date.now();
  }

  saveGenderCache() {
    try {
      const dir = join(process.cwd(), 'data');
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      const obj = {};
      for (const [k, v] of this.genderCache.entries()) obj[k] = v;
      writeFileSync(this.genderCacheFile, JSON.stringify(obj, null, 2));
    } catch {
      /* best-effort */
    }
  }

  async inferGenderFromName(personName) {
    if (!personName) return '';
    const cacheKey = `name:${String(personName).toLowerCase().trim()}`;
    if (this.genderCache.has(cacheKey)) return this.genderCache.get(cacheKey) || '';
    const local = this.localGenderFromName(personName);
    if (local) {
      this.genderCache.set(cacheKey, local);
      this.saveGenderCache();
      return local;
    }
    // Remote name-gender guesses cost ~14s per candidate on free-tier latency
    // and added nothing when the local database/pronouns already answer. Keep
    // the provider path opt-in so normal campaigns stay fast.
    if (this.config.remoteGenderInference !== true) return '';
    if (!this.config.geminiApiKey && !hasFreeLLMAPI()) return '';
    const models = ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-1.5-flash-latest'];
    for (const modelName of models) {
      try {
        await this.geminiThrottle();
        const prompt = `Given this full name of a LinkedIn professional (likely Indian or Western), what is the most likely gender? Most first names have a commonly associated gender — answer "male" or "female" with your best judgment. Use "unknown" ONLY if the name is truly unisex or you have no idea. Answer with exactly ONE word, do not explain. Name: "${personName}"`;
        let text = '';
        try {
          text = (await askFreeLLM([{ role: 'user', content: prompt }], { maxTokens: 10 })).toLowerCase();
        } catch (freeError) {
          if (!this.config.geminiApiKey) throw freeError;
          const genAI = new GoogleGenerativeAI(this.config.geminiApiKey);
          const model = genAI.getGenerativeModel({ model: modelName });
          const result = await model.generateContent(prompt);
          text = (result?.response?.text?.().trim().toLowerCase() || '');
        }
        // NOTE: 'female' lo 'male' undi — female ni mundu check chey!
        let g = '';
        if (text.includes('female')) g = 'female';
        else if (/\bmale\b/.test(text)) g = 'male';
        this.genderCache.set(cacheKey, g);
        this.saveGenderCache();
        return g;
      } catch (err) {
        if (err.message.includes('429') || err.message.toLowerCase().includes('quota')) {
          this.log('ℹ️ Gemini rate limit — gender inference skip chesi next step ki veltunna...', 'info');
          return '';
        }
        /* next model try */
      }
    }
    return '';
  }

  async inferGenderFromImage(imageUrl) {
    if (!imageUrl) return '';
    const cacheKey = `img:${imageUrl.split('?')[0]}`;
    if (this.genderCache.has(cacheKey)) return this.genderCache.get(cacheKey) || '';
    if (this.config.remoteGenderInference !== true) return '';
    if (!this.config.geminiApiKey && !hasFreeLLMAPI()) return '';
    try {
      // LinkedIn CDN image ni bigger variant ki marchi fetch chey
      const bigUrl = imageUrl.replace(/shrink_\d+_\d+/, 'shrink_400_400');
      const res = await fetch(bigUrl, { headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' } });
      if (!res.ok) return '';
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length < 1000) return ''; // placeholder / blocked
      const base64 = buf.toString('base64');

      const visionPrompt = 'This is a LinkedIn profile photo. What is the apparent gender of the person? Answer with exactly ONE word: "male", "female", or "unknown". If the image is a generic silhouette, logo, blank avatar, or unclear, answer "unknown". Do not explain.';
      let text = '';
      try {
        text = (await askFreeLLM([{
          role: 'user',
          content: [
            { type: 'text', text: visionPrompt },
            { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${base64}` } },
          ],
        }], { maxTokens: 10 })).toLowerCase();
      } catch (freeError) {
        if (!this.config.geminiApiKey) throw freeError;
        await this.geminiThrottle();
        const genAI = new GoogleGenerativeAI(this.config.geminiApiKey);
        const model = genAI.getGenerativeModel({ model: this.config.geminiModel || 'gemini-2.5-flash' });
        const result = await model.generateContent({
          contents: [{ role: 'user', parts: [
            { inlineData: { mimeType: 'image/jpeg', data: base64 } },
            { text: visionPrompt },
          ] }],
        });
        text = (result?.response?.text?.().trim().toLowerCase() || '');
      }
      let g = '';
      if (text.includes('female')) g = 'female';
      else if (/\bmale\b/.test(text)) g = 'male';
      this.genderCache.set(cacheKey, g);
      this.saveGenderCache();
      return g;
    } catch (err) {
      if (err.message.includes('429') || err.message.toLowerCase().includes('quota')) {
        this.log('ℹ️ Gemini rate limit — photo gender check skip chesanu...', 'info');
      }
      return '';
    }
  }

  // Photo + name rendu agree aithe matrame confident; disagree aite unknown (mistake-proof)
  combineGender(photoGender, nameGender) {
    if (photoGender && nameGender) return photoGender === nameGender ? photoGender : '';
    return photoGender || nameGender || '';
  }

  /** Compare the note field's actual contents with the note we intended. */
  connectionNoteMatches(actual, expected) {
    if (typeof actual !== 'string') return false;
    const clean = (value) => String(value || '').replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').trim();
    const expectedClean = clean(expected);
    return Boolean(expectedClean) && clean(actual) === expectedClean;
  }

  /** Read the visible invite modal's note field value (null when unavailable). */
  async readConnectionNoteValue(page) {
    try {
      return await page.evaluate(inviteEval(`
        const modal = __liInviteDialog();
        const ta = __liNoteField(modal);
        if (!ta) return null;
        if (ta.tagName === 'TEXTAREA' || ta.tagName === 'INPUT') return String(ta.value || '');
        return String(ta.innerText || ta.textContent || '');
      `));
    } catch {
      return null;
    }
  }

  /** Read the invite note field's character limit (LinkedIn: 200 free / 300 Premium). */
  async readConnectionNoteLimit(page) {
    try {
      const raw = await page.evaluate(inviteEval(`
        const modal = __liInviteDialog();
        const ta = __liNoteField(modal);
        if (!ta) return 0;
        const limit = Number(ta.getAttribute('maxlength') || ta.maxLength || 0);
        return Number.isFinite(limit) && limit > 0 ? limit : 0;
      `));
      const limit = Number(raw);
      if (Number.isFinite(limit) && limit > 0) {
        return Math.min(limit, 300);
      }
    } catch { /* fall through to the free-account cap */ }
    return MAX_LINKEDIN_NOTE_LENGTH;
  }

  /** Keep a note inside LinkedIn's field limit without cutting mid-word. */
  fitConnectionNote(note, limit = MAX_LINKEDIN_NOTE_LENGTH) {
    const cap = Math.max(1, Math.min(300, Number(limit) || MAX_LINKEDIN_NOTE_LENGTH));
    const value = String(note || '').replace(/\s+/g, ' ').trim();
    if (value.length <= cap) return value;
    const cut = value.slice(0, cap - 1);
    const stop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '), cut.lastIndexOf(', '), cut.lastIndexOf(' '));
    const trimmed = (stop > Math.min(80, cap / 2) ? cut.slice(0, stop) : cut).replace(/[\s,;:!.-]+$/, '');
    return `${trimmed}.`.slice(0, cap);
  }

  /** Click/focus the visible modal note field. */
  async focusConnectionNoteField(page) {
    const rect = await page.evaluate(inviteEval(`
      const modal = __liInviteDialog();
      const ta = __liNoteField(modal);
      if (!ta) return null;
      ta.getBoundingClientRect();
      return __liCenter(ta);
    `)).catch(() => null);
    if (!rect) return false;
    await page.mouse.click(rect.x, rect.y);
    return true;
  }

  /**
   * Robustly set the note field through React's native value setter and fire
   * the input/change events controlled textareas listen for.
   */
  async forceConnectionNoteValue(page, noteText) {
    try {
      return await page.evaluate(inviteEval(`
        const value = arg;
        const modal = __liInviteDialog();
        const ta = __liNoteField(modal);
        if (!ta) return false;
        if (ta.tagName === 'TEXTAREA' || ta.tagName === 'INPUT') {
          const proto = ta.tagName === 'TEXTAREA'
            ? window.HTMLTextAreaElement.prototype
            : window.HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
          if (setter) setter.call(ta, value);
          else ta.value = value;
        } else {
          ta.textContent = value;
        }
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        ta.dispatchEvent(new Event('change', { bubbles: true }));
        ta.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }));
        return true;
      `), noteText);
    } catch {
      return false;
    }
  }

  async handleConnectionModal(page, personName, headline = '', role = '', genderHint = '', options = {}) {
    // NOTE: Modal-scoped & visibility-checked searches matrame vadali.
    // Whole-document searches hidden duplicates ni pattukunnayi — messaging popup 'textarea',
    // hidden 'Add a note' markup — valla clicks/typing wrong place ki poyayi!

    this.lastInviteError = '';
    this.log(`⏳ Waiting for connection modal to appear...`, 'info');

    // REAL visible invite modal detection — short bounded poll (no fixed 1.5s pre-sleep):
    // modal lo "Add a note" / "Send without a note" buttons kanipinchali.
    const realModalOpen = async () =>
      await page
        .evaluate(inviteEval(`
          const dialogs = __liInviteDialogs();
          for (const item of dialogs) {
            const dialog = item.el;
            const btns = __liQueryAll('button, div[role="button"], a[role="button"], a', dialog).filter((b) => __liVisible(b, 0, 0));
            const hasSendWithout = btns.some((b) => /send\\s+without\\s+a\\s+note/i.test(((b.textContent || '') + ' ' + (b.getAttribute('aria-label') || ''))));
            const hasAddNote = btns.some((b) => {
              const t = (b.textContent || '').trim();
              const label = (b.getAttribute('aria-label') || '').trim();
              return /^(\\+\\s*)?add\\s+a\\s+note$/i.test(t) || /^(\\+\\s*)?add\\s+a\\s+note$/i.test(label);
            });
            const hasSend = btns.some((b) => {
              const t = (b.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase();
              const label = (b.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim().toLowerCase();
              if ((t + ' ' + label).includes('without a note')) return false;
              return (
                t === 'send' ||
                t === 'send invitation' ||
                t === 'send now' ||
                t === 'send note' ||
                label.includes('send invitation') ||
                label.includes('send now') ||
                label.includes('send note')
              );
            });
            const modalText = dialog.innerText || dialog.textContent || '';
            const inviteText = /add\\s+a\\s+note\\s+to\\s+your\\s+invitation|personalize\\s+your\\s+invitation|invitation\\s+to\\s+connect|invite\\s+.{0,80}\\s+to\\s+connect/i.test(modalText);
            const hasNoteField = !!__liNoteField(dialog);
            if (
              hasSendWithout ||
              (hasAddNote && (inviteText || hasSend)) ||
              (hasNoteField && hasSend) ||
              (inviteText && (hasSend || hasNoteField))
            ) {
              return true;
            }
          }
          return false;
        `))
        .catch(() => false);

    const modalWaitMs = Math.max(1000, Number(options?.modalWaitMs) || 12000);
    const modalWaitStarted = Date.now();
    let modalFound = false;
    while (Date.now() - modalWaitStarted < modalWaitMs) {
      modalFound = await realModalOpen();
      if (modalFound) break;
      await this.sleep(250);
    }

    if (!modalFound) {
      this.lastInviteError = 'The LinkedIn invite dialog did not open.';
      this.log(`⚠️ Connection modal did not open for ${personName}`, 'warning');
      return false;
    }

    this.log(`✨ Connection modal detected for ${personName}! Processing note...`, 'info');
    await this.sleep(300);

    // Verify correct person in the VISIBLE invite modal only (soft check)
    const nameMatch = await page
      .evaluate(inviteEval(`
        const modal = __liInviteDialog();
        if (!modal) return { modalText: '' };
        return { modalText: (modal.innerText || modal.textContent || '').toLowerCase() };
      `))
      .catch(() => null);

    const expectedClean = (personName || '')
      .replace(/^(Dr\.|Mr\.|Ms\.|Mrs\.|Prof\.)\s+/i, '')
      .replace(/\(.*?\)/g, '')
      .trim()
      .toLowerCase();
    const nameWords = expectedClean.split(/\s+/).filter((w) => w.length > 2);
    const nameOk =
      !nameMatch || !nameMatch.modalText
        ? true
        : nameWords.length === 0 || nameWords.some((w) => nameMatch.modalText.includes(w));

    if (!nameOk) {
      this.lastInviteError = `The invite dialog opened for a different profile than ${personName}.`;
      this.log(
        `🚫 Modal opened wrong person! Expected "${personName}" — dismissing invite modal...`,
        'warning'
      );
      // Close ONLY the invite modal (click its Dismiss button), never blanket Escape presses
      await page.evaluate(inviteEval(`
        const modal = __liInviteDialog();
        if (!modal) return false;
        const dismiss = __liQueryAll('button[aria-label="Dismiss"], button[data-test-modal-close-btn], .artdeco-modal__dismiss, button[aria-label="Close"]', modal)[0];
        if (dismiss) dismiss.click();
        return true;
      `)).catch(() => {});
      await this.sleep(800);
      await page.keyboard.press('Escape');
      await this.sleep(500);
      return false;
    }

    // Click "Add a note" button — MODAL-scoped, visibility-checked, real mouse click.
    // Click chesaka textarea appeared-a ani verify; lekapothey malli click (up to 8 attempts).
    const clickAddNote = async () => {
      const rect = await page.evaluate(inviteEval(`
        const textMatch = (text, label) => {
          const t = text.toLowerCase();
          return text === 'add a note' || t === '+ add a note' || t.includes('add a note') || /^(\\+\\s*)?add\\s+a\\s+note$/i.test(label);
        };
        const target = __liFindClickTarget(textMatch);
        if (!target) return null;
        return __liCenter(target);
      `)).catch(() => null);

      if (!rect) return false;
      await page.mouse.move(rect.x, rect.y);
      await page.mouse.click(rect.x, rect.y);
      return true;
    };

    const noteTextareaVisible = async () =>
      await page.evaluate(inviteEval(`
        const modal = __liInviteDialog();
        const ta = __liNoteField(modal);
        return !!ta;
      `)).catch(() => false);

    let addNoteClicked = false;
    // Some invite dialogs open straight into the note textarea with a Send
    // button and no "Add a note" step. Don't waste retries looking for a button
    // that does not exist when the field is already visible.
    const noteInitiallyVisible = await noteTextareaVisible();
    if (!noteInitiallyVisible) {
      for (let clickAttempt = 1; clickAttempt <= 8; clickAttempt++) {
        const clicked = await clickAddNote();
        if (!clicked) {
          this.log(`⚠️ "Add a note" button not found in modal (attempt ${clickAttempt})`, 'warning');
          if (await noteTextareaVisible()) break;
          await this.sleep(200);
          continue;
        }
        addNoteClicked = true;
        this.log(`🖱️ Real-mouse click on "Add a note" — attempt ${clickAttempt}`, 'info');
        const noteOpenStarted = Date.now();
        while (Date.now() - noteOpenStarted < 1500) {
          if (await noteTextareaVisible()) break;
          await this.sleep(150);
        }
        // Click success aithe textarea open avutundi — verify chesi break
        if (await noteTextareaVisible()) break;
      }
    }

    if (addNoteClicked) {
      this.log(`📝 "Add a note" clicked for ${personName}`, 'info');
    }

    // Poll up to 16 seconds for the note textarea INSIDE the modal.
    // Modal lo lekapothey "Add a note" ni malli real-mouse re-click.
    let noteAreaFound = false;
    for (let attempt = 0; attempt < 16; attempt++) {
      noteAreaFound = await noteTextareaVisible();
      if (noteAreaFound) break;

      const retryClicked = await clickAddNote();
      if (retryClicked) {
        this.log(`🖱️ Re-click on "Add a note" (textarea inka raledu) — attempt ${attempt + 1}`, 'info');
      }
      await this.sleep(800);
    }

    if (!noteAreaFound) {
      this.log(`⚠️ Note textarea modal lo kanapinchaledu for ${personName}`, 'warning');
    }

    if (noteAreaFound) {
      await this.sleep(200);

      // A note written in the dashboard is used verbatim for every invite. Only
      // when it is empty do we ask the AI, and finally fall back to the default
      // referral template.
      const customNote = String(this.config.connectionNote || '').trim();
      const noteOverride = String(options?.noteOverride || '').trim();
      let noteText = '';
      if (noteOverride) {
        noteText = noteOverride;
        this.log(`📝 Using the personalised same-college note for ${personName}`, 'info');
      } else if (customNote) {
        noteText = this.personalizeNote(personName, headline, role, genderHint);
        this.log(`📝 Using the campaign note template for ${personName}`, 'info');
      } else {
        noteText = await this.generateAINote(personName, headline, role, genderHint);
        if (noteText) {
          this.log(`🤖 AI generated note for ${personName}: "${noteText.substring(0, 50)}..."`, 'info');
        } else {
          noteText = this.personalizeNote(personName, headline, role, genderHint);
        }
      }

      // 🔒 HONORIFIC SANITIZER (mistake-proof):
      // - genderHint known → tappa honorific ni correct daniki auto-correct ("sir"→"mam")
      // - genderHint unknown → honorifics strip (wrong gender calling risk tattukundi)
      noteText = this.sanitizeHonorific(noteText, genderHint);

      // 🩹 PLACEHOLDER FIX: AI "[Name]"/"{name}" literal ga poyakunda first name tho replace
      noteText = this.fixNotePlaceholders(noteText, personName, genderHint);
      // Keep the note inside the invite field's actual character limit
      // (LinkedIn free accounts: 200 chars; Premium: 300). A longer note gets
      // silently truncated by the field, which then fails read-back
      // verification and blocks the invite.
      const noteLimit = await this.readConnectionNoteLimit(page);
      noteText = this.fitConnectionNote(noteText, noteLimit);
      if (/\[\s*name\s*\]|\{\s*name\s*\}/i.test(noteText)) {
        this.log(`⚠️ Note lo inka placeholder migilindi: "${noteText.substring(0, 60)}"`, 'warning');
      }

      // Focus and click the MODAL's visible textarea with real mouse click
      const textareaRect = await page.evaluate(inviteEval(`
        const modal = __liInviteDialog();
        const ta = __liNoteField(modal);
        if (!ta) return null;
        ta.getBoundingClientRect();
        return __liCenter(ta);
      `)).catch(() => null);

      if (textareaRect) {
        await page.mouse.click(textareaRect.x, textareaRect.y);
      } else {
        this.log(`⚠️ Modal textarea click skip — not found, typing to focused element`, 'warning');
      }

      await page.keyboard.type(noteText, { delay: this.config.typingDelay || 10 });
      await this.sleep(300);

      // Dispatch reactivity events on the MODAL's textarea
      await page.evaluate(inviteEval(`
        const modal = __liInviteDialog();
        const ta = __liNoteField(modal);
        if (ta) {
          ta.dispatchEvent(new Event('input', { bubbles: true }));
          ta.dispatchEvent(new Event('change', { bubbles: true }));
          ta.dispatchEvent(new Event('keyup', { bubbles: true }));
        }
      `)).catch(() => {});

      await this.sleep(350);

      // Never click Send on trust: read the note field back and make sure it
      // actually contains the personalised note. A React-controlled field can
      // swallow typed text; sending then would either send an empty note or a
      // plain connection request without the college message.
      let noteConfirmed = false;
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        const actual = await this.readConnectionNoteValue(page);
        if (this.connectionNoteMatches(actual, noteText)) {
          noteConfirmed = true;
          break;
        }
        if (attempt === 1) {
          // Retry by clearing the field and retyping with real keyboard events.
          await this.focusConnectionNoteField(page);
          try {
            await page.keyboard.down('Control');
            await page.keyboard.press('A');
            await page.keyboard.up('Control');
            await page.keyboard.press('Backspace');
          } catch { /* fall through to typing below */ }
          await page.keyboard.type(noteText, { delay: this.config.typingDelay || 10 });
          await this.sleep(250);
          await page.evaluate(inviteEval(`
            const modal = __liInviteDialog();
            const ta = __liNoteField(modal);
            if (!ta) return;
            ta.dispatchEvent(new Event('input', { bubbles: true }));
            ta.dispatchEvent(new Event('change', { bubbles: true }));
            ta.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }));
          `)).catch(() => {});
        } else {
          // Final repair: set the value natively so controlled inputs update.
          await this.forceConnectionNoteValue(page, noteText);
        }
        await this.sleep(300);
      }
      if (!noteConfirmed) {
        this.lastInviteError = 'The connection note could not be verified in the invite box (LinkedIn may have truncated it or not accepted the typed text).';
        this.log(
          `Connection note could not be verified in the modal for ${personName}. Refusing to send without the intended note.`,
          'warning'
        );
        return false;
      }

      // Click Send button — MODAL-scoped, real mouse click (up to 8 attempts)
      let sendClicked = false;
      for (let sendAttempt = 0; sendAttempt < 8; sendAttempt++) {
        const sendRect = await page.evaluate(inviteEval(`
          const modal = __liInviteDialog();
          if (!modal) return null;
          const buttons = __liQueryAll('button, div[role="button"], a[role="button"], a', modal).filter((b) => __liVisible(b, 1, 1));

          let targetBtn = null;
          for (const btn of buttons) {
            const text = (btn.textContent || '').trim().toLowerCase();
            const aria = (btn.getAttribute('aria-label') || '').toLowerCase();

            // CRITICAL: Skip any button that contains "without a note"
            if (text.includes('without a note') || aria.includes('without a note')) continue;

            if (
              text === 'send' ||
              text === 'send invitation' ||
              text === 'send now' ||
              text === 'send note' ||
              aria.includes('send invitation') ||
              aria.includes('send now') ||
              aria.includes('send note')
            ) {
              if (!btn.disabled && btn.getAttribute('aria-disabled') !== 'true') {
                targetBtn = btn;
                break;
              }
            }
          }

          if (!targetBtn) {
            targetBtn = buttons.find(
              (b) =>
                b.classList.contains('artdeco-button--primary') &&
                !b.disabled &&
                b.getAttribute('aria-disabled') !== 'true' &&
                !(b.textContent || '').toLowerCase().includes('without a note') &&
                !(b.getAttribute('aria-label') || '').toLowerCase().includes('without a note')
            );
          }

          if (targetBtn) return __liCenter(targetBtn);
          return null;
        `)).catch(() => null);

        if (sendRect) {
          await page.mouse.move(sendRect.x, sendRect.y);
          await page.mouse.click(sendRect.x, sendRect.y);
          sendClicked = true;

          // Success verify: modal closes as soon as LinkedIn accepts the note.
          let modalGone = false;
          const modalGoneStarted = Date.now();
          while (Date.now() - modalGoneStarted < 2000) {
            await this.sleep(150);
            modalGone = await page
              .evaluate(inviteEval(`
                const vis = (el) => __liVisible(el, 0, 0);
                return !Array.from(__liDialogsRaw()).find(vis);
              `))
              .catch(() => false);
            if (modalGone) break;
          }
          if (modalGone) break;
          sendClicked = false;
        }

        // Awaken form state if send button is temporarily disabled
        await page.keyboard.press('Space');
        await page.keyboard.press('Backspace');
        await this.sleep(400);
      }

      if (sendClicked) {
        this.lastInviteError = '';
        await this.sleep(1000);
        return { success: true, note: noteText };
      } else {
        this.lastInviteError = 'The Send button on the invite dialog could not be clicked.';
        this.log(`⚠️ Note typed for ${personName} but Send button could not be clicked`, 'error');
        return false;
      }
    } else {
      // Never fall back to "Send without a note" when a personalized/alumni note
      // is expected — sending a blank invite violates campaign intent.
      const requireNote = Boolean(options.requireNote || options.noteOverride);
      if (!addNoteClicked && !requireNote) {
        const directSendRect = await page.evaluate(inviteEval(`
          const modal = __liInviteDialog();
          if (!modal) return null;
          const buttons = __liQueryAll('button, div[role="button"], a[role="button"], a', modal).filter((b) => __liVisible(b, 1, 1));
          const btn = buttons.find((b) => {
            const text = (b.textContent || '').trim().toLowerCase();
            const aria = (b.getAttribute('aria-label') || '').trim().toLowerCase();
            return (
              (text === 'send without a note' || text === 'send now' || aria === 'send without a note') &&
              !b.disabled &&
              b.getAttribute('aria-disabled') !== 'true'
            );
          });
          if (!btn) return null;
          return __liCenter(btn);
        `)).catch(() => null);

        if (directSendRect) {
          this.lastInviteError = '';
          await page.mouse.click(directSendRect.x, directSendRect.y);
          await this.sleep(2000);
          return { success: true, note: '(Sent without note)' };
        }
      }
      if (requireNote) {
        this.lastInviteError = 'The invite dialog\'s note box did not open, so the request was not sent without the required note.';
      }
    }

    if (!this.lastInviteError) {
      this.lastInviteError = 'The connection request could not be sent from the invite dialog.';
    }
    this.log(`❌ Connection modal action failed for ${personName}`, 'error');
    return false;
  }

  async connectViaProfilePage(browser, profileUrl, personName, headline = '', role = '', options = {}) {
    // Clear any previous candidate's failure reason so a generic fallback is
    // never shown when this attempt fails before reaching the invite dialog.
    this.lastInviteError = '';
    this.lastInviteStalled = false;
    let rawProfilePage;
    try {
      rawProfilePage = await withDeadline(
        () => browser.newPage(),
        15000,
        'Opening a profile tab timed out.',
      );
    } catch (err) {
      this.lastInviteStalled = true;
      this.lastInviteError = `Opening a profile tab for ${personName} timed out. LinkedIn may be busy; retry this person.`;
      this.log(`⚠️ ${this.lastInviteError}`, 'warning');
      return false;
    }
    const profilePage = guardPage(rawProfilePage, { label: `Profile page for ${personName}` });
    // Bounded tab close: LinkedIn can leave pending CDP/network requests that
    // stall Puppeteer's page.close() for ~180s on skipped Pending profiles, and
    // orphaned loading tabs starve later profile navigations. Abort the load
    // first, then close within a hard bound.
    const closeTab = async (tab) => {
      if (!tab) return;
      try {
        if (typeof tab.isClosed === 'function' && tab.isClosed()) return;
      } catch { /* ignore */ }
      await withDeadline(
        () => tab.evaluate(() => { try { window.stop(); } catch { /* ignore */ } }),
        1500,
      ).catch(() => {});
      await withDeadline(() => tab.close(), 3000).catch(() => {});
    };
    // Profile and custom-invite loads occasionally hit Puppeteer's raw
    // 60s navigation timeout (slow LinkedIn response after several invites,
    // or a previous tab still draining). Retry transient failures, keep the
    // page when its document already loaded, and report a clear reason
    // instead of failing the invite with "Navigation timeout ...".
    const openPage = (page, url, label, timeoutMs = 30000, attempts = 2) => navigateLinkedInPage(page, url, {
      label: `${label} for ${personName}`,
      timeoutMs,
      attempts,
      retryDelayMs: 1500,
      report: (message) => this.log(`⚠️ ${message}`, 'warning'),
    });
    // Card DOM links can be relative ("/in/vanity") — normalize BEFORE goto (relative URLs
    // silently landed on chrome-error pages, killing the profile-page fallback flow)
    const fullProfileUrl = (profileUrl || "").startsWith("http")
      ? profileUrl
      : `https://www.linkedin.com${profileUrl}`;
    try {
      this.log(`🔀 Navigating directly to profile page: ${personName}`, 'info');
      await openPage(profilePage, fullProfileUrl, 'Profile page');
      await this.sleep(4000);

      if (profilePage.url().includes('/login') || profilePage.url().includes('/authwall')) {
        this.lastInviteError = 'LinkedIn redirected the profile page to login. Reconnect LinkedIn and resume the campaign.';
        this.log(`⚠️ Profile page redirected to login for ${personName}`, 'warning');
        await closeTab(profilePage);
        return false;
      }

      // Check if already Pending on Profile Page (including shadow-DOM action bar)
      const isPending = await profilePage.evaluate(inviteEval(`
        const mainSection =
          document.querySelector('main section, .scaffold-layout__main section, .pv-top-card') ||
          document.querySelector('main');
        if (!mainSection) return false;

        const buttons = __liQueryAll('button, div[role="button"], span, a', mainSection)
          .filter((btn) => __liVisible(btn, 0, 0));
        for (const btn of buttons) {
          const text = (btn.textContent || '').trim().toLowerCase();
          const aria = (btn.getAttribute('aria-label') || '').toLowerCase();
          if (text === 'pending' || text === 'invitation sent' || aria.includes('pending') || aria.includes('withdraw')) {
            return true;
          }
        }
        return false;
      `));

      if (isPending) {
        this.log(`⏸️ ${personName} profile button is "Pending" (already requested). Skipping!`, 'skip');
        await closeTab(profilePage);
        return { pending: true };
      }

      // Already connected: the profile shows a "1st" degree badge / Message
      // action instead of Connect. Sending a connection request is impossible
      // and treating it as a failure hid real invite problems behind a
      // generic error. Skip with a clear reason.
      const isConnected = await profilePage.evaluate(inviteEval(`
        const mainSection =
          document.querySelector('main section, .scaffold-layout__main section, .pv-top-card') ||
          document.querySelector('main') ||
          document.body;
        if (!mainSection) return false;
        const badges = __liQueryAll('.dist-value, [class*="dist-value"], [aria-label*="degree connection" i]', mainSection)
          .filter((el) => __liVisible(el, 0, 0));
        for (const el of badges) {
          const label = ((el.textContent || '') + ' ' + (el.getAttribute('aria-label') || ''))
            .replace(/\\s+/g, ' ')
            .trim()
            .toLowerCase();
          if (/\\b1st\\b/.test(label) || /\\b1st\\s+degree\\b/.test(label)) return true;
        }
        return false;
      `)).catch(() => false);

      if (isConnected) {
        this.log(`🤝 ${personName} is already a 1st-degree connection — skipping invite.`, 'skip');
        await closeTab(profilePage);
        return { alreadyConnected: true };
      }

      // Alumni gate: the same-college claim is only made after the profile's
      // own Education (and current employer when needed) is verified.
      if (typeof options.verifyProfile === 'function') {
        let verdict;
        try {
          verdict = await options.verifyProfile(profilePage);
        } catch (err) {
          verdict = { ok: false, reason: err?.message || 'Profile verification failed.' };
        }
        if (!verdict?.ok) {
          this.log(`⏭️ ${personName} skipped — ${verdict?.reason || 'profile did not confirm the same college.'}`, 'warning');
          await closeTab(profilePage);
          return { rejected: true, error: verdict?.reason || 'Profile did not confirm the same college.' };
        }
      }

      // 👤 Gender hint: pronouns ("She/Her"/"He/Him") → photo (vision) → name (Gemini)
      let genderHint = '';
      if (!options.skipGenderInference) {
        genderHint = await profilePage
          .evaluate(() => {
            const scope = document.querySelector('.pv-top-card, main') || document.body;
            const t = scope.innerText || '';
            if (/\bshe\s*\/\s*her\b/i.test(t)) return 'female';
            if (/\bhe\s*\/\s*him\b/i.test(t)) return 'male';
            return '';
          })
          .catch(() => '');

        if (!genderHint) {
          const imgUrl = await profilePage
            .evaluate(() => {
              const img =
                document.querySelector('.pv-top-card img') ||
                document.querySelector('main img[alt*="profile" i]') ||
                document.querySelector('main img');
              return img ? img.getAttribute('src') || img.getAttribute('data-delayed-url') || '' : '';
            })
            .catch(() => '');

          const nameGender = await this.inferGenderFromName(personName);
          // Quota saver: name nunchi gender dorikite photo check skip (photo = fallback matrame)
          const photoGender = nameGender ? '' : await this.inferGenderFromImage(imgUrl);
          genderHint = this.combineGender(photoGender, nameGender);
          this.log(
            `👤 Gender inference for ${personName}: photo=${photoGender || '?'}, name=${nameGender || '?'} → ${genderHint || 'unknown (first-name only)'}`,
            'info'
          );
        } else {
          this.log(`👤 Pronouns detected on profile: ${genderHint === 'female' ? 'She/Her' : 'He/Him'}`, 'info');
        }
      }

      // ⚡ FAST PATH: Direct custom-invite URL — invitation modal deterministic ga open avutundi.
      // (3-dots dropdown dance unreliable: modal slow ga load avutundi, "More" re-clicks overlay
      //  meeda padipoyi modal ni dismiss chestunnayi.)
      const vanityMatch = fullProfileUrl.match(/\/in\/([^\/?#]+)/);
      if (vanityMatch) {
        const inviteUrl = `https://www.linkedin.com/preload/custom-invite/?vanityName=${vanityMatch[1]}`;
        this.log(`⚡ Opening custom-invite URL directly for ${personName}...`, 'info');
        let inviteLoaded = false;
        try {
          await openPage(profilePage, inviteUrl, 'Custom-invite page', 15000, 1);
          inviteLoaded = true;
        } catch (inviteErr) {
          this.log(`⚠️ Custom-invite page did not load for ${personName} (${inviteErr.message}) — falling back to the profile 3-dots flow...`, 'warning');
        }

        if (inviteLoaded) {
          await this.sleep(1500);
          if (profilePage.url().includes('/login') || profilePage.url().includes('/authwall')) {
            this.lastInviteError = 'LinkedIn redirected the profile page to login. Reconnect LinkedIn and resume the campaign.';
            this.log(`⚠️ Profile page redirected to login for ${personName}`, 'warning');
            await closeTab(profilePage);
            return false;
          }
          const fastResult = await this.handleConnectionModal(profilePage, personName, headline, role, genderHint, { ...options });
          if (fastResult) {
            await this.sleep(400);
            await closeTab(profilePage);
            return fastResult;
          }
          this.log(`⚠️ Custom-invite path failed for ${personName} — falling back to 3-dots dropdown flow...`, 'warning');
        }

        // Return to the profile for the 3-dots flow (also when the custom-invite
        // navigation itself timed out).
        await openPage(profilePage, fullProfileUrl, 'Profile page');
        await this.sleep(4000);
      }

      // Locate Connect / 3-dots button (real mouse click happens in Node via CDP).
      // Searches open shadow roots too: LinkedIn now renders the profile action
      // bar through its "interop" shadow DOM layer, and direct Connect is often
      // an <a href="/preload/custom-invite/..."> rather than a <button>.
      const actionResult = await profilePage.evaluate(inviteEval(`
        const mainSection =
          document.querySelector('main section, .scaffold-layout__main section, .pv-top-card') ||
          document.querySelector('main');
        if (!mainSection) return { status: 'not_found' };

        const buttons = __liQueryAll('button, div[role="button"], a[role="button"], a, [role="menuitem"]', mainSection)
          .filter((el) => __liVisible(el, 0, 0));

        // 1. Direct Connect button/link on profile top card
        const directConnect = buttons.find((b) => {
          const text = (b.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase();
          const aria = (b.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim().toLowerCase();
          const href = b.getAttribute('href') || '';
          if (/disconnect|pending|withdraw|message|remove connection/.test(text + ' ' + aria)) return false;
          if (/\\/preload\\/custom-invite\\//.test(href)) return true;
          if (text === 'connect' || text === '+ connect' || text === 'invite') return true;
          return (aria.includes('connect') || aria.startsWith('invite ')) && !aria.includes('more');
        });

        // 2. Find 3-dots / "More" button on profile card
        let dotsBtn = buttons.find((b) => {
          const aria = (b.getAttribute('aria-label') || '').toLowerCase();
          const text = (b.textContent || '').trim().toLowerCase();
          if (aria.includes('messaging')) return false;
          return (
            aria.includes('more actions') ||
            aria.includes('more options') ||
            aria === 'more' ||
            text === 'more' ||
            text === '...' ||
            text === '\\u2026'
          );
        });

        if (!dotsBtn) {
          const actionBtn = buttons.find((b) => {
            const t = (b.textContent || '').trim().toLowerCase();
            return t === 'message' || t.includes('follow');
          });

          if (actionBtn) {
            let container = actionBtn.parentElement;
            while (container && container !== mainSection) {
              const btns = __liQueryAll('button, div[role="button"], a', container).filter((el) => __liVisible(el, 0, 0));
              if (btns.length >= 2) break;
              container = container.parentElement;
            }
            if (container) {
              const containerButtons = __liQueryAll('button, div[role="button"], a', container).filter((el) => __liVisible(el, 0, 0));
              dotsBtn = containerButtons.find((b) => {
                const txt = (b.textContent || '').trim().toLowerCase();
                const aria = (b.getAttribute('aria-label') || '').toLowerCase();
                return (
                  (txt !== 'message' && !txt.includes('follow') && txt !== 'connect') ||
                  aria.includes('more')
                );
              });
            }
          }
        }

        if (directConnect) {
          return { status: 'clicked_direct', rect: __liCenter(directConnect) };
        }
        if (dotsBtn) {
          return { status: 'clicked_more', rect: __liCenter(dotsBtn) };
        }
        return { status: 'not_found' };
      `));

      if (actionResult.status === 'not_found') {
        this.lastInviteError = 'No Connect button or 3-dots menu was found on the profile (the profile may be private or already connected).';
        this.log(`⚠️ Connect / 3-dots button not found on ${personName}'s profile`, 'warning');
        await closeTab(profilePage);
        return false;
      }

      // Real mouse click on Connect / 3-dots button
      if (actionResult.rect) {
        await profilePage.mouse.move(actionResult.rect.x, actionResult.rect.y);
        await profilePage.mouse.click(actionResult.rect.x, actionResult.rect.y);
      }
      this.log(`⚡ Clicked ${actionResult.status === 'clicked_direct' ? 'Connect button' : '3-dots (More)'} on ${personName}'s profile`, 'info');

      if (actionResult.status === 'clicked_more') {
        // LinkedIn often ignores synthetic JS clicks — use REAL mouse clicks (CDP input) with retries
        let dropdownClicked = false;
        for (let attempt = 1; attempt <= 3; attempt++) {
          // 1. Look for a visible "Connect" item inside an OPEN dropdown/menu.
          // The menu, its items and the Connect anchor can all live in an open
          // shadow root, and "Connect" may be an <a href="/preload/custom-invite/...">.
          const connectRect = await profilePage.evaluate(inviteEval(`
            const isVisible = (el) => __liVisible(el, 0, 0);
            const scopes = __liQueryAll('.artdeco-dropdown__content--is-open, .artdeco-dropdown__content, [role="menu"], [role="listbox"]', document)
              .filter((el) => isVisible(el) && !__liIsMessaging(el));
            let sawRemoveConnection = false;
            for (const scope of scopes) {
              const items = __liQueryAll('div[role="button"], button, li, a, [role="menuitem"], .artdeco-dropdown__item, span', scope)
                .filter(isVisible);
              for (const item of items) {
                const rawText = (item.textContent || '').replace(/\\s+/g, ' ').trim();
                const text = rawText.toLowerCase();
                const aria = (item.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim().toLowerCase();
                const href = item.getAttribute('href') || '';
                if (/remove\\s+(your\\s+)?connection|remove\\s+connection|disconnect/i.test(text + ' ' + aria)) {
                  sawRemoveConnection = true;
                  continue;
                }
                const connectItem =
                  text === 'connect' ||
                  text === '+ connect' ||
                  aria === 'connect' ||
                  /^invite\\b.*\\bto connect\\b/i.test(aria) ||
                  /\\/preload\\/custom-invite\\//.test(href);
                if (!connectItem) continue;
                if (/disconnect|remove connection|pending|withdraw/.test(text + ' ' + aria)) continue;
                const target =
                  (item.closest && item.closest('div[role="button"], button, li, a, [role="menuitem"], .artdeco-dropdown__item')) || item;
                if (!isVisible(target)) continue;
                const point = __liCenter(target);
                if (point) return { x: point.x, y: point.y, text: rawText || aria || 'Connect' };
              }
            }
            return sawRemoveConnection ? { disconnected: true } : null;
          `)).catch(() => null);

          if (connectRect && connectRect.disconnected) {
            this.log(`🤝 ${personName} is already connected (the More menu offers "Remove connection", not Connect) — skipping invite.`, 'skip');
            await closeTab(profilePage);
            return { alreadyConnected: true };
          }

          if (connectRect) {
            this.log(`🖱️ Real-mouse click on dropdown "Connect" (${connectRect.text}) — attempt ${attempt}`, 'info');
            await profilePage.mouse.move(connectRect.x, connectRect.y);
            await profilePage.mouse.click(connectRect.x, connectRect.y);
            dropdownClicked = true;

            // Modal open avvadaniki up to 12s wait (LinkedIn modal ni slow ga load chestundi —
            // early ga "More" click cheyadam modal ni dismiss cheseyachu!)
            let opened = false;
            for (let w = 0; w < 12; w++) {
              await this.sleep(1000);
              opened = await profilePage.evaluate(inviteEval(`
                const looksLikeInvite = (dialog) => {
                  const text = (dialog.innerText || '') + ' ' + (dialog.textContent || '');
                  const btns = __liQueryAll('button, div[role="button"], a[role="button"], a', dialog)
                    .filter((b) => __liVisible(b, 0, 0));
                  const label = (b) => ((b.textContent || '') + ' ' + (b.getAttribute('aria-label') || '')).toLowerCase();
                  const hasWithout = btns.some((b) => /send\\s+without\\s+a\\s+note/i.test(label(b)));
                  const hasAdd = btns.some((b) => /^(\\+\\s*)?add\\s+a\\s+note$/i.test((b.textContent || '').trim()) || /^(\\+\\s*)?add\\s+a\\s+note$/i.test((b.getAttribute('aria-label') || '').trim()));
                  const hasSend = btns.some((b) => {
                    const t = (b.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase();
                    const aria = (b.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim().toLowerCase();
                    if ((t + ' ' + aria).includes('without a note')) return false;
                    return t === 'send' || t === 'send invitation' || t === 'send now' || t === 'send note' || aria.includes('send invitation') || aria.includes('send now') || aria.includes('send note');
                  });
                  const inviteText = /add\\s+a\\s+note\\s+to\\s+your\\s+invitation|personalize\\s+your\\s+invitation|invitation\\s+to\\s+connect|invite\\s+.{0,80}\\s+to\\s+connect/i.test(text);
                  const hasNoteField = !!__liNoteField(dialog);
                  return hasWithout || (hasAdd && (inviteText || hasSend)) || (hasNoteField && hasSend) || (inviteText && (hasSend || hasNoteField));
                };
                return __liInviteDialogs().some((item) => looksLikeInvite(item.el)) || __liDialogsRaw().some(looksLikeInvite);
              `)).catch(() => false);
              if (opened) break;
            }

            if (opened) break;

            // Modal didn't open — dropdown may have closed; retry by re-opening the menu
            this.log(`⚠️ Modal did not open after dropdown click (attempt ${attempt}) — retrying...`, 'warning');
          }

          // 2. Menu not open (or retry) — click the "More" (3-dots) button with a REAL mouse click
          // ⚠️ Modal already open ayyinda? Aithe More click cheyaku — click overlay meeda padipoyi
          // modal ni dismiss chesestundi!
          const modalAlreadyOpen = await profilePage.evaluate(inviteEval(`
            for (const m of __liDialogsRaw()) {
              const text = (m.innerText || '') + ' ' + (m.textContent || '');
              const btns = __liQueryAll('button, div[role="button"], a[role="button"], a', m)
                .filter((b) => __liVisible(b, 0, 0));
              const label = (b) => ((b.textContent || '') + ' ' + (b.getAttribute('aria-label') || '')).toLowerCase();
              const hasWithout = btns.some((b) => /send\\s+without\\s+a\\s+note/i.test(label(b)));
              const hasAdd = btns.some((b) => /^(\\+\\s*)?add\\s+a\\s+note$/i.test((b.textContent || '').trim()) || /^(\\+\\s*)?add\\s+a\\s+note$/i.test((b.getAttribute('aria-label') || '').trim()));
              const hasSend = btns.some((b) => {
                const t = (b.textContent || '').replace(/\\s+/g, ' ').trim().toLowerCase();
                const aria = (b.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim().toLowerCase();
                if ((t + ' ' + aria).includes('without a note')) return false;
                return t === 'send' || t === 'send invitation' || t === 'send now' || t === 'send note' || aria.includes('send invitation') || aria.includes('send now') || aria.includes('send note');
              });
              const inviteText = /add\\s+a\\s+note\\s+to\\s+your\\s+invitation|personalize\\s+your\\s+invitation|invitation\\s+to\\s+connect|invite\\s+.{0,80}\\s+to\\s+connect/i.test(text);
              const hasNoteField = !!__liNoteField(m);
              if (hasWithout || (hasAdd && (inviteText || hasSend)) || (hasNoteField && hasSend) || (inviteText && (hasSend || hasNoteField))) return true;
            }
            return false;
          `)).catch(() => false);
          if (modalAlreadyOpen) {
            this.log(`✨ Invitation modal already open — proceeding to note...`, 'info');
            break;
          }

          const dotsRect = await profilePage.evaluate(inviteEval(`
            const root = document.querySelector('main') || document.body;
            const buttons = __liQueryAll('button, div[role="button"], a', root).filter((el) => __liVisible(el, 0, 0));
            const dots = buttons.find((b) => {
              const aria = (b.getAttribute('aria-label') || '').toLowerCase();
              const t = (b.textContent || '').trim().toLowerCase();
              return (
                (aria.includes('more actions') || aria.includes('more options') || aria === 'more' ||
                  t === 'more' || t === '...' || t === '\\u2026') &&
                !aria.includes('messaging')
              );
            });
            if (!dots) return null;
            return __liCenter(dots);
          `)).catch(() => null);

          if (dotsRect) {
            this.log(`🖱️ Real-mouse click on "More" (3-dots) button — attempt ${attempt}`, 'info');
            await profilePage.mouse.move(dotsRect.x, dotsRect.y);
            await profilePage.mouse.click(dotsRect.x, dotsRect.y);
          } else {
            this.log(`⚠️ "More" (3-dots) button not found (attempt ${attempt})`, 'warning');
          }
          await this.sleep(1800);
        }

        if (!dropdownClicked) {
          this.lastInviteError = 'Connect was not available in the profile\'s More menu (the profile may be already connected or not accepting requests).';
          this.log(`⚠️ "Connect" option not found / clickable in 3-dots dropdown for ${personName}`, 'warning');
          await closeTab(profilePage);
          return false;
        }

        await this.sleep(1500);
      }

      const modalResult = await this.handleConnectionModal(profilePage, personName, headline, role, genderHint, options);
      if (!modalResult && profilePage.__pageStalled) {
        this.lastInviteStalled = true;
        this.lastInviteError = `LinkedIn stopped responding for ${personName}. The stuck tab was closed; retry this person.`;
        this.log(`⚠️ Profile page stopped responding for ${personName} — closing the stuck tab.`, 'warning');
        await closeTab(profilePage);
        return false;
      }
      await this.sleep(1000);
      await closeTab(profilePage);
      return modalResult;
    } catch (err) {
      const stalled = Boolean(profilePage.__pageStalled) || isPageStallError(err);
      if (stalled) {
        this.lastInviteStalled = true;
        this.lastInviteError = `LinkedIn stopped responding for ${personName}. The stuck tab was closed; retry this person.`;
        this.log(`⚠️ Profile page stopped responding for ${personName} — closing the stuck tab.`, 'warning');
      } else {
        this.lastInviteError = err?.code === 'LINKEDIN_NAVIGATION_FAILED'
          ? err.message
          : `The profile automation failed: ${err.message || 'unknown error'}.`;
        this.log(`⚠️ Profile flow failed for ${personName}: ${err.message}`, 'warning');
      }
      try {
        await closeTab(profilePage);
      } catch {}
      return false;
    }
  }

  /**
   * A single stalled profile tab is usually transient — the tab is gone and
   * the browser is healthy. Retry that candidate once in a fresh tab before
   * recording a failed connection request.
   */
  async connectViaProfilePageWithRetry(browser, profileUrl, personName, headline = '', role = '', options = {}) {
    const firstResult = await this.connectViaProfilePage(browser, profileUrl, personName, headline, role, options);
    if (firstResult || !this.lastInviteStalled || this.shouldStop) return firstResult;
    this.log(`↻ ${personName}: LinkedIn stopped responding — retrying once in a fresh tab...`, 'warning');
    return this.connectViaProfilePage(browser, profileUrl, personName, headline, role, options);
  }

  async readRoleFilterState(page, roleKeyword) {
    try {
      return await page.evaluate((keyword) => {
        const norm = (value) => String(value || '')
          .replace(/\s+/g, ' ')
          .trim()
          .replace(/^["'\s]+|["'\s]+$/g, '')
          .trim()
          .toLowerCase();
        const wanted = norm(keyword);
        const main = document.querySelector('main') || document.body;
        if (!main) return { inputValue: '', hasInput: false, disabled: false, clearAll: false, activePill: false };
        const input = main.querySelector(
          'input#people-search-keywords, .org-people__search-input input, input[placeholder*="Search employees" i], input[placeholder*="title, keyword" i], input[aria-label*="Search employees" i]'
        );
        const inputValue = input ? norm(input.value) : '';
        const disabled = input ? Boolean(input.disabled || input.getAttribute('aria-disabled') === 'true') : false;
        const controls = [...main.querySelectorAll('button, a, [role="button"]')];
        const clearAll = controls.some((el) => /^\s*clear\s+all\s*$/i.test((el.textContent || '').trim()));
        const escaped = wanted.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const wantedRe = wanted ? new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, 'i') : null;
        const hasWanted = (value) => Boolean(wantedRe) && (value === wanted || wantedRe.test(value));
        const activePill = [...main.querySelectorAll('button, [role="button"], [aria-label]')].some((el) => {
          const text = norm(el.textContent);
          const label = norm(el.getAttribute && el.getAttribute('aria-label'));
          if (!hasWanted(text) && !hasWanted(label)) return false;
          if (/(remove|clear|delete|dismiss)/i.test(label)) return true;
          return Boolean(el.closest && el.closest('[class*="filter" i], [class*="pill" i], [class*="token" i], [class*="chip" i]'));
        });
        return { inputValue, hasInput: Boolean(input), disabled, clearAll, activePill };
      }, roleKeyword);
    } catch (err) {
      if (isPageStallError(err)) throw err;
      return null;
    }
  }

  async verifyRoleFilterApplied(page, roleKeyword) {
    if (roleFilterUrlMatches(page.url(), roleKeyword)) return true;
    const state = await this.readRoleFilterState(page, roleKeyword);
    return roleFilterStateMatches(state, roleKeyword);
  }

  async applyRoleFilterViaSearchBox(page, roleKeyword) {
    const keyword = String(roleKeyword || '').trim();
    if (!keyword) return false;
    const inputSelector = 'main input#people-search-keywords, main .org-people__search-input input, main input[placeholder*="Search employees" i], main input[placeholder*="title, keyword" i], main input[aria-label*="Search employees" i]';
    const isInputDisabled = (handle) => page.evaluate(
      (el) => Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true'),
      handle,
    ).catch(() => true);

    let inputHandle = await page.$(inputSelector);
    if (!inputHandle) return false;
    if (await isInputDisabled(inputHandle)) {
      // Only clear when a previous keyword/filter locked the search box.
      const cleared = await page.evaluate(() => {
        const main = document.querySelector('main') || document.body;
        const clearBtn = [...main.querySelectorAll('button, a')].find((el) => /^\s*clear\s+all\s*$/i.test((el.textContent || '').trim()));
        if (clearBtn) {
          clearBtn.click();
          return true;
        }
        return false;
      }).catch((err) => {
        if (isPageStallError(err)) throw err;
        return false;
      });
      if (!cleared) return false;
      await this.sleep(2500);
      inputHandle = await page.$(inputSelector);
      if (!inputHandle || await isInputDisabled(inputHandle)) return false;
    }

    await inputHandle.click({ clickCount: 3 });
    await page.keyboard.press('Backspace');
    await inputHandle.type(keyword, { delay: 40 });
    await page.keyboard.press('Enter');
    await this.sleep(4000);
    return this.verifyRoleFilterApplied(page, keyword);
  }

  async navigateToRoleFilterPage(page, roleKeyword) {
    const keyword = String(roleKeyword || '').trim();
    if (!keyword) return false;
    if (!this.config.headless) {
      await page.bringToFront().catch(() => {});
    }
    if (this.config.useGlobalSearch) {
      const searchTarget = this.config.searchTargetCompany || this.config.canonicalCompanyName || this.config.companyName;
      const filterUrl = `https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent(keyword + ' ' + searchTarget)}&origin=FACETED_SEARCH`;
      this.log(`🔎 Navigating to Universal Recruiter Search: ${filterUrl}`, 'info');

      await page.goto(filterUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await this.sleep(4000);

      if (await this.hasSecurityChallenge(page)) {
        this.log('LinkedIn is showing a security challenge. The campaign is pausing for you to resolve it.', 'warning');
        this.emit('status_change', { status: 'requires_login', error: 'LinkedIn asked for a verification check. Reconnect LinkedIn from the LinkedIn page, then resume the campaign.' });
        this.shouldStop = true;
        return false;
      }

      const gate = await inspectLinkedInPage(page);
      if (gate.state === 'logged_out' || gate.state === 'challenge') {
        this.emit('status_change', {
          status: 'requires_login',
          error: gate.state === 'logged_out'
            ? 'Your LinkedIn session has expired. Reconnect LinkedIn on the LinkedIn page, then resume the campaign.'
            : 'LinkedIn asked for a verification check. Reconnect LinkedIn from the LinkedIn page, then resume the campaign.',
        });
        this.shouldStop = true;
        return false;
      }

      this.log('📜 Waiting for member search results to render...', 'info');
      await page
        .waitForFunction(() => document.querySelector("a[href*='/in/'], .reusable-search__result-container"), { timeout: 20000 })
        .catch(() => {});

      this.log('📜 Scrolling down to display search results...', 'info');
      await page.evaluate(async () => {
        for (let i = 0; i < 4; i++) {
          window.scrollBy(0, 800);
          await new Promise((r) => setTimeout(r, 800));
        }
      });
      await this.sleep(3000);
      return true;
    }

    const filterUrl = buildRoleFilterUrl(this.config.basePeopleUrl, keyword);

    // 1. Ensure we are on the company's valid profile -> People section first
    const currentUrl = page.url() || '';
    const onBasePeople = currentUrl.includes('/company/') && currentUrl.includes('/people');
    if (!onBasePeople) {
      const profileUrl = this.config.companyProfileUrl || this.config.basePeopleUrl.replace(/\/people\/?$/, '/');
      this.log(`🏢 Opening company profile: ${profileUrl}`, 'info');
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        try {
          await page.goto(profileUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
          break;
        } catch (navErr) {
          if (attempt >= 2 || !/timeout/i.test(String(navErr?.message || ''))) throw navErr;
          this.log(`↻ Company profile took too long to load — retrying once...`, 'warning');
          await this.sleep(2000);
        }
      }
      await this.sleep(3000);

      const clickedPeople = await page.evaluate(() => {
        const tab = document.querySelector('a[href*="/people/"], nav a[href*="/people"]');
        if (tab) {
          tab.click();
          return true;
        }
        return false;
      }).catch(() => false);

      if (clickedPeople) {
        this.log(`👥 Opened company People section`, 'info');
        await this.sleep(3500);
      } else {
        this.log(`👥 Navigating to company People section: ${this.config.basePeopleUrl}`, 'info');
        await page.goto(this.config.basePeopleUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
        await this.sleep(3500);
      }
    }

    // 2. Navigate straight to the filtered company People URL. This replaces
    // any previous role keyword in place; never click "Clear all" first, or a
    // failed re-apply leaves the page unfiltered and invites unrelated people.
    this.log(`🔎 Applying "${keyword}" filter inside company People section...`, 'info');
    let filterVerified = false;
    let directNavError = null;
    try {
      await page.goto(filterUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await this.sleep(4000);
      filterVerified = await this.verifyRoleFilterApplied(page, keyword);
    } catch (err) {
      if (isPageStallError(err) || this.page?.__pageStalled) throw err;
      directNavError = err;
    }

    // 3. Fallback to the People search box only when the direct URL did not
    // keep the keyword. That path is verified too, so an unfiltered page can
    // never be mistaken for a filtered role.
    if (!filterVerified) {
      if (directNavError) {
        this.log(`Could not open "${keyword}" filter URL (${directNavError.message}) — trying the People search box...`, 'warning');
      }
      try {
        filterVerified = await this.applyRoleFilterViaSearchBox(page, keyword);
      } catch (err) {
        if (isPageStallError(err) || this.page?.__pageStalled) throw err;
        this.log(`Applying "${keyword}" from the search box failed: ${err.message}`, 'warning');
      }
    }

    // 4. If the search box cleared the page but could not apply the keyword,
    // retry the filtered URL once so the role keyword is restored.
    if (!filterVerified) {
      try {
        await page.goto(filterUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
        await this.sleep(4000);
        filterVerified = await this.verifyRoleFilterApplied(page, keyword);
      } catch (err) {
        if (isPageStallError(err) || this.page?.__pageStalled) throw err;
        this.log(`Retrying "${keyword}" filter URL failed: ${err.message}`, 'warning');
      }
    }

    if (await this.hasSecurityChallenge(page)) {
      this.log('LinkedIn is showing a security challenge. The campaign is pausing for you to resolve it.', 'warning');
      this.emit('status_change', { status: 'requires_login', error: 'LinkedIn requires a security check. Resolve it in LinkedIn, then resume the campaign.' });
      this.shouldStop = true;
      return false;
    }

    const gateAfterFilter = await inspectLinkedInPage(page);
    if (gateAfterFilter.state === 'logged_out' || gateAfterFilter.state === 'challenge') {
      this.emit('status_change', {
        status: 'requires_login',
        error: gateAfterFilter.state === 'logged_out'
          ? 'Your LinkedIn session has expired. Reconnect LinkedIn on the LinkedIn page, then resume the campaign.'
          : 'LinkedIn requires a security check. Complete it in LinkedIn, then resume the campaign.',
      });
      this.shouldStop = true;
      return false;
    }

    // Never fall back to Universal Global Search just because a specific role
    // keyword returned 0 employees on the company's People page — that would
    // match unrelated companies with similar name prefixes.
    if (!page.url().includes('/company/')) {
      this.log(`⚠️ Redirected away from company People page (${page.url()}) — skipping "${roleKeyword}".`, 'warning');
      return false;
    }

    // The People page must belong to the target company. A placeholder page
    // (LinkedIn's /company/unavailable/) or a redirect to a different company
    // lists unrelated people — inviting them is the wrong-target bug.
    const landedSlug = companySlugFromUrl(page.url());
    if (isPlaceholderCompanySlug(landedSlug)) {
      this.log(`⚠️ LinkedIn landed on /company/${landedSlug}/ instead of ${this.config.companyName} — no invites sent for "${roleKeyword}".`, 'warning');
      return false;
    }
    if (this.config.companySlug && landedSlug && landedSlug !== String(this.config.companySlug).toLowerCase()) {
      this.log(`⚠️ Company page redirected to a different company (${landedSlug} ≠ ${this.config.companySlug}) — no invites sent for "${keyword}".`, 'warning');
      return false;
    }

    if (!filterVerified) {
      this.log(`⚠️ Could not confirm the "${keyword}" filter stayed applied on the company People page — skipping this role so unfiltered people are not contacted.`, 'warning');
      return false;
    }

    // Wait for member cards to actually render before scrolling (page markup can lag DOM-ready by seconds)
    this.log('📜 Waiting for member cards to render...', 'info');
    await page
      .waitForFunction(() => document.querySelector("a[href*='/in/']"), { timeout: 20000 })
      .catch(() => {});

    this.log('📜 Scrolling down to display member cards...', 'info');
    await page.evaluate(async () => {
      for (let i = 0; i < 4; i++) {
        window.scrollBy(0, 800);
        await new Promise((r) => setTimeout(r, 800));
      }
    });
    await this.sleep(3000);
    return true;
  }

  async process10ConnectionsForFilter(page, roleKeyword, sentProfiles, failedProfiles, maxToSend = null) {
    let filterSentCount = 0;
    const roleQuota = this.config.roleTargets && typeof this.config.roleTargets[roleKeyword] === 'number'
      ? this.config.roleTargets[roleKeyword]
      : this.config.connectionsPerFilter;
    const targetForThisFilter = typeof maxToSend === 'number' ? maxToSend : roleQuota;
    if (targetForThisFilter <= 0) return 0;

    // DOM helper injected into the page for card extraction.
    // NOTE: LinkedIn's org people cards are rendered under /company/*/people/ with HYBRID
    // selectors (class names change often), so we match by structure instead.
    // Strict person check: URL must be a pure /in/<vanity> profile AND the name must
    // look like a human name. This rejects junk like "IBM Developer (IT Services...)"
    // (a role/company label misread as a person) which previously burned a full
    // profile-visit + 3-dots cycle and ended the filter at 0/10.
    const extractEmployeesFn = () => {
      const VANITY_RE = /linkedin\.com\/in\/([a-z0-9-]{3,100})\/?(?:[?#]|$)/i;
      const JUNK_NAME_RE = /\b(developer|engineer|engineering|recruiter|recruiting|recruitment|manager|management|consultant|consulting|services|solutions|technology|technologies|enterprise|enterprises|hiring|talent|human resources|analyst|designer|specialist|executive|director|lead|intern|founder|partner|associate|private limited|pvt|ltd|inc|llc|llp|corp|company|careers|staffing)\b/i;
      const canonUrl = (rawHref) => {
        if (!rawHref) return '';
        const abs = rawHref.startsWith('http') ? rawHref : `https://www.linkedin.com${rawHref}`;
        const m = abs.match(VANITY_RE);
        if (!m || /^ACoAA/i.test(m[1])) return '';
        return `https://www.linkedin.com/in/${m[1]}`.toLowerCase();
      };
      const cleanName = (card, link) => {
        const nameEl =
          card.querySelector(".entity-result__title-text a, .org-people-profile-card__profile-title, .artdeco-entity-lockup__title a, .artdeco-entity-lockup__title, .t-16.t-black.t-bold") ||
          link;
        let raw = nameEl ? (nameEl.textContent || "").trim() : "";
        // Remove visually hidden helper text (e.g. "View Sarah's profile")
        const hiddenEl = nameEl?.querySelector?.(".visually-hidden");
        if (hiddenEl && hiddenEl.textContent) {
          raw = raw.replace(hiddenEl.textContent, '').trim();
        }
        // Remove connection degree suffixes: "· 2nd", "• 3rd+", "1st degree connection"
        raw = raw.replace(/[·•|].*$/, '').replace(/\b(?:1st|2nd|3rd\+?)(?:\s+degree)?\b/gi, '').trim();
        // Remove parenthesized text e.g. "(She/Her)", "(He/Him)", "(They/Them)"
        raw = raw.replace(/\([^)]*\)/g, '').trim();
        // Clean leading/trailing quotes, bullets, numbers, badges
        raw = raw.split("\n")[0].trim().replace(/^[^a-zA-Z]+|[^a-zA-Z.]+$/g, '').trim();
        if (!raw || raw.length < 2 || raw.length > 50) return '';
        if (/^linkedin member/i.test(raw)) return '';
        if (JUNK_NAME_RE.test(raw)) return '';
        return raw;
      };
      const extractFromCard = (card) => {
        const link = card.querySelector("a[href*='/in/']");
        if (!link) return null;
        const url = canonUrl(link.getAttribute("href"));
        if (!url) return null;
        const rawName = cleanName(card, link);
        if (!rawName) return null;

        const subEl =
          card.querySelector(".entity-result__primary-subtitle") ||
          card.querySelector(".org-people-profile-card__profile-description") ||
          card.querySelector(".artdeco-entity-lockup__subtitle") ||
          card.querySelector(".org-people-profile-card__profile-role");
        const headline = subEl ? (subEl.textContent || "").trim().split("\n")[0].trim().substring(0, 120) : "";

        // Pronouns from card ("She/Her", "He/Him") — gender hint kosam
        const cardText = card.textContent || "";
        let pronouns = "";
        if (/\bshe\s*\/\s*her\b/i.test(cardText)) pronouns = "female";
        else if (/\bhe\s*\/\s*him\b/i.test(cardText)) pronouns = "male";

        // Profile photo URL — Gemini vision gender inference kosam
        const imgEl = card.querySelector("img");
        const imgUrl = imgEl ? imgEl.getAttribute("src") || imgEl.getAttribute("data-delayed-url") || "" : "";

        return { name: rawName, url, headline, pronouns, imgUrl };
      };

      const list = [];
      const seen = new Set();
      const root = document.querySelector("main") || document.body;
      const inAside = (el) => Boolean(el && el.closest && el.closest("aside, .scaffold-layout__aside"));
      const pushUnique = (emp) => {
        if (emp && emp.url && emp.name && !seen.has(emp.url)) {
          seen.add(emp.url);
          list.push(emp);
        }
      };

      // Strategy 0 (always): every strict /in/ anchor inside main → climb to its card container.
      // Catches current + future LinkedIn markup; dedupe + validation keep it clean.
      root.querySelectorAll("a[href*='/in/']").forEach((link) => {
        if (inAside(link)) return;
        const url = canonUrl(link.getAttribute("href"));
        if (!url || seen.has(url)) return;
        const card = link.closest("li, div[role='listitem'], .org-people-profile-card, .reusable-search__result-container, div.scaffold-finite-scroll__content > div");
        if (card && !inAside(card)) pushUnique(extractFromCard(card));
      });

      // Strategy 1: modern entity-lockup list items (current LinkedIn markup)
      root
        .querySelectorAll("li.artdeco-list__item, li.reusable-search__result-container, li.org-people-profiles-module__profile-item")
        .forEach((li) => { if (!inAside(li)) pushUnique(extractFromCard(li)); });

      // Strategy 2: legacy org-people cards
      root.querySelectorAll(".org-people-profile-card").forEach((el) => { if (!inAside(el)) pushUnique(extractFromCard(el)); });

      // Strategy 3: generic structural fallback — innermost nodes holding a profile link
      // + an action button. Catches ANY card layout (even future redesigns).
      if (list.length === 0) {
        root.querySelectorAll("a[href*='/in/']").forEach((link) => {
          if (inAside(link)) return;
          let parent = link.parentElement;
          let card = null;
          while (parent && parent !== root && parent !== document.body) {
            if (parent.querySelector("button, div[role='button']")) {
              card = parent;
            } else {
              break;
            }
            parent = parent.parentElement;
          }
          if (card && !inAside(card)) pushUnique(extractFromCard(card));
        });
      }

      return list;
    };

    this.log(`📋 Role Filter: "${roleKeyword}" — Goal: ${targetForThisFilter} Connection Requests`, "info");
    this.updateProgress(roleKeyword, filterSentCount);

    const getEmployeesFromDOM = () => page.evaluate(extractEmployeesFn);

    let processedInThisFilter = new Set();
    let hasMoreCards = true;
    let scrollPosition = 0;

    while (filterSentCount < targetForThisFilter && hasMoreCards && !this.shouldStop) {
      // Pause is honoured between people, never mid-invite.
      while (this.isPaused && !this.shouldStop) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      if (this.shouldStop) break;

      let employees = await getEmployeesFromDOM();

      // Safe-log a extraction count when zero (previously silently ended with 0/10)
      if (employees.length === 0) {
        this.log(
          `🔍 Found 0 member cards in DOM so far for "${roleKeyword}" — scrolling to load more...`,
          "info"
        );
      }

      let unvisited = employees.filter(
        (emp) =>
          !sentProfiles.has(emp.name) &&
          !failedProfiles.has(emp.name) &&
          !sentProfiles.has(emp.url) &&
          !failedProfiles.has(emp.url) &&
          !processedInThisFilter.has(emp.url)
      );

      // Pagination check: progressive scrolling & "Show more results" button
      if (unvisited.length === 0) {
        this.log(`👇 Goal not reached yet (${filterSentCount}/${targetForThisFilter}). Checking for more member cards...`, "info");

        let loadedNewCards = false;
        let prevHeight = await page.evaluate(() => document.body.scrollHeight).catch(() => 0);

        for (let attempt = 1; attempt <= 4; attempt++) {
          if (this.shouldStop) break;

          const scrollResult = await page.evaluate(async (currentPos) => {
            const nextPos = currentPos + 1200;
            window.scrollTo(0, nextPos);
            await new Promise((r) => setTimeout(r, 800));
            window.scrollBy(0, 1200);
            await new Promise((r) => setTimeout(r, 800));

            const main = document.querySelector("main") || document.body;
            const buttons = Array.from(main.querySelectorAll("button, div[role='button'], a[role='button']"));
            for (const btn of buttons) {
              if (btn.disabled || btn.getAttribute("aria-disabled") === "true") continue;
              const text = (btn.textContent || "").trim().toLowerCase();
              if (text.includes("show more results") || text === "show more") {
                btn.scrollIntoView({ behavior: "smooth", block: "center" });
                btn.click();
                return { clicked: true, pos: nextPos + 1200, newHeight: document.body.scrollHeight };
              }
            }
            return {
              clicked: false,
              pos: nextPos + 1200,
              newHeight: document.body.scrollHeight,
              atBottom: window.innerHeight + window.scrollY >= document.body.scrollHeight - 40,
            };
          }, scrollPosition);

          scrollPosition = scrollResult.pos;
          if (scrollResult.clicked) {
            this.log(`🔄 Clicked "Show more results" button! (Attempt ${attempt})`, "info");
            await this.sleep(2800);
          } else {
            await this.sleep(1800);
          }

          let freshEmployees = await getEmployeesFromDOM();
          let freshUnvisited = freshEmployees.filter(
            (emp) =>
              !sentProfiles.has(emp.name) &&
              !failedProfiles.has(emp.name) &&
              !sentProfiles.has(emp.url) &&
              !failedProfiles.has(emp.url) &&
              !processedInThisFilter.has(emp.url)
          );

          if (freshUnvisited.length > 0) {
            this.log(`👥 Loaded ${freshUnvisited.length} new member cards! Resuming connection requests...`, "info");
            unvisited = freshUnvisited;
            loadedNewCards = true;
            break;
          }

          // If we already reached the bottom, no "Show more" button exists, and
          // scrollHeight didn't grow, there are no more profiles for this filter.
          if (!scrollResult.clicked && scrollResult.atBottom && scrollResult.newHeight <= prevHeight && attempt >= 2) {
            break;
          }
          prevHeight = scrollResult.newHeight;
        }

        if (!loadedNewCards) {
          this.log(`ℹ️ End of available profiles for filter "${roleKeyword}" (${filterSentCount}/${targetForThisFilter} sent) — moving to next filter.`, "warning");
          hasMoreCards = false;
          break;
        }
      }

      for (const emp of unvisited) {
        if (filterSentCount >= targetForThisFilter || this.shouldStop) break;

        processedInThisFilter.add(emp.url);
        processedInThisFilter.add(emp.name);

        const name = emp.name;
        const targetUrl = (emp.url || "").toLowerCase();
        if (!targetUrl) continue;

        // Guard: only real person profiles go through invite flows. Junk that
        // slipped past extraction is dropped here in ~1s (no profile visit,
        // no 3-dots attempts, no 26s delay).
        if (!/^https:\/\/www\.linkedin\.com\/in\/[a-z0-9-]{3,100}\/?$/.test(targetUrl)) {
          this.log(`⏭️ Skipped "${name || 'unknown card'}" (not a person profile link)`, 'warning');
          if (name) failedProfiles.add(name);
          if (targetUrl) failedProfiles.add(targetUrl);
          continue;
        }

        // Skip User clicked between candidates (or while waiting): skip this
        // candidate and move straight to the next one.
        if (this.skipUserRequested) {
          this.skipUserRequested = false;
          this.activePerson = null;
          this.skipCandidateByUser({ name, url: emp.url, headline: emp.headline, roleKeyword, failedProfiles, filterSentCount });
          continue;
        }

        // Dedup check AFTER skip-sets to give accurate logging
        if (sentProfiles.has(name) || failedProfiles.has(name) || sentProfiles.has(targetUrl) || failedProfiles.has(targetUrl)) {
          continue;
        }

        // The card was rendered by the company's own People page after this role
        // filter was applied, so the person is already listed as working there.
        // Verifying each profile opened a second tab per person and read its
        // Experience section, which skipped nearly everyone (lazy-loaded sections,
        // auth-walls, "Target closed"). Sending the invite is what this stage is
        // for, so the check is opt-in only.
        if (this.config.verifyEmployment === true) {
          let employment;
          try {
            employment = await this.verifyTargetEmployment(emp.url);
          } catch (error) {
            employment = { verified: false, evidence: `Profile verification failed: ${error.message}` };
          }
          if (!employment.verified) {
            this.stats.skipped++;
            this.emit('skipped', {
              name,
              url: emp.url,
              headline: emp.headline,
              company: this.config.companyName,
              role: roleKeyword,
              error: `Not an active employee - Skipped. ${employment.evidence || 'Current employer not verified; held for manual review.'}`,
              at: new Date().toISOString(),
            });
            this.log(`⏭️ ${name} skipped — current employment at ${this.config.companyName} was not verified.`, 'warning');
            failedProfiles.add(name);
            failedProfiles.add(targetUrl);
            this.updateProgress(roleKeyword, filterSentCount);
            continue;
          }
        }

        this.activePerson = { name, url: emp.url };
        this.log(`👤 Target (${filterSentCount + 1}/${targetForThisFilter}): ${name} (${emp.headline || "Member"})`, "info");

        // 👤 Gender hint: card pronouns levante photo (vision) + name (Gemini) inference
        let cardGenderHint = emp.pronouns || "";
        if (!cardGenderHint) {
          const nameGender = await this.inferGenderFromName(name);
          // Quota saver: name nunchi gender dorikite photo check skip (photo = fallback matrame)
          const photoGender = nameGender ? "" : await this.inferGenderFromImage(emp.imgUrl);
          cardGenderHint = this.combineGender(photoGender, nameGender);
          this.log(
            `👤 Gender inference for ${name}: photo=${photoGender || "?"}, name=${nameGender || "?"} → ${cardGenderHint || "unknown (first-name only)"}`,
            "info"
          );
        }

        // Skip User clicked while this profile was being prepared, before the
        // connection request is sent. Skip this person and continue with next.
        if (this.skipUserRequested) {
          this.skipUserRequested = false;
          this.activePerson = null;
          this.skipCandidateByUser({ name, url: emp.url, headline: emp.headline, roleKeyword, failedProfiles, filterSentCount });
          await this.sleep(300);
          continue;
        }

        let connectedResult = false;
        let clickResult = { status: "no_card" };

        // If a personalized/AI note is expected, never click Connect directly on
        // the company /people/ card: LinkedIn's card button can fire an instant
        // invite with NO note modal, leaving a blank invite and "Pending" when
        // the profile page fallback runs next.
        const requireStage2Note = Boolean(this.config.useAINotes || this.config.connectionNote);
        if (requireStage2Note) {
          this.log(`🔀 Opening profile page for ${name} to send connection request with a personalized note`, "info");
          connectedResult = await this.connectViaProfilePageWithRetry(
            page.browser(),
            emp.url,
            name,
            emp.headline,
            roleKeyword,
            { requireNote: true },
          );
        } else {
        try {
          clickResult = await page.evaluate((targetUrlArg) => {
            const vis = (el) => {
              if (!el || !el.getClientRects || !el.getClientRects().length) return false;
              const s = getComputedStyle(el);
              return s.visibility !== "hidden" && s.display !== "none";
            };
            const targetNorm = targetUrlArg.toLowerCase();
            // Match on BOTH absolute and relative hrefs (previously relative links never matched)
            const links = Array.from(document.querySelectorAll("a[href*='/in/']")).filter((l) => {
              const h = (l.getAttribute("href") || "").toLowerCase();
              return h.includes(targetNorm) || l.href.toLowerCase().includes(targetNorm);
            });
            let targetCard = null;

            for (const l of links) {
              let parent = l.parentElement;
              while (parent && parent !== document.body) {
                if (parent.querySelector("button, div[role='button']")) {
                  targetCard = parent;
                  break;
                }
                parent = parent.parentElement;
              }
              if (targetCard) break;
            }

            if (!targetCard) return { status: "no_card" };

            targetCard.scrollIntoView({ behavior: "instant", block: "center" });
            const buttons = Array.from(targetCard.querySelectorAll("button, div[role='button']")).filter(vis);

            for (const btn of buttons) {
              const text = (btn.textContent || "").trim().toLowerCase();
              const aria = (btn.getAttribute("aria-label") || "").toLowerCase();
              if (text === "pending" || text === "invitation sent" || aria.includes("pending") || aria.includes("withdraw")) {
                return { status: "pending" };
              }
            }

            for (const btn of buttons) {
              const text = (btn.textContent || "").trim();
              const aria = (btn.getAttribute("aria-label") || "").toLowerCase();
              if (text === "Connect" || (aria.includes("invite") && aria.includes("connect"))) {
                btn.scrollIntoView({ behavior: "instant", block: "center" });
                const r = btn.getBoundingClientRect();
                // LinkedIn ignores untrusted JS clicks here; the caller performs a
                // real mouse click at these viewport coordinates.
                return { status: "clicked_connect", x: r.left + r.width / 2, y: r.top + r.height / 2 };
              }
            }

            for (const btn of buttons) {
              const text = (btn.textContent || "").trim().toLowerCase();
              const aria = (btn.getAttribute("aria-label") || "").toLowerCase();
              if (text === "more" || aria.includes("more actions") || aria.includes("overflow")) {
                btn.click();
                return { status: "clicked_more" };
              }
            }

            return { status: "no_button" };
          }, targetUrl);

          if (clickResult.status === "clicked_connect") {
            this.log(`⚡ Clicked Connect directly on card for ${name}`, "info");
            if (Number.isFinite(clickResult.x) && Number.isFinite(clickResult.y)) {
              await page.mouse.move(clickResult.x, clickResult.y);
              await page.mouse.click(clickResult.x, clickResult.y);
            }
            connectedResult = await this.handleConnectionModal(page, name, emp.headline, roleKeyword, cardGenderHint, { modalWaitMs: 10000, requireNote: requireStage2Note });
          } else if (clickResult.status === "clicked_more") {
            await this.sleep(1800);
            // Open dropdown → find VISIBLE Connect item → REAL mouse click (JS clicks on the
            // dropdown item are ignored by LinkedIn's overlay handler)
            const dropdownRect = await page.evaluate(() => {
              const vis = (el) => {
                if (!el || !el.getClientRects || !el.getClientRects().length) return false;
                const s = getComputedStyle(el);
                return s.visibility !== "hidden" && s.display !== "none";
              };
              const scopes = Array.from(
                document.querySelectorAll(".artdeco-dropdown__content--is-open, [role='menu']")
              ).filter(vis);
              for (const scope of scopes) {
                const items = Array.from(scope.querySelectorAll("div[role='button'], button, li, a, span"));
                for (const item of items) {
                  const text = (item.textContent || "").trim().toLowerCase();
                  if ((text === "connect" || text === "+ connect") && !text.includes("disconnect") && vis(item)) {
                    const target = item.closest("div[role='button'], button, li, a, .artdeco-dropdown__item") || item;
                    target.scrollIntoView({ behavior: "instant", block: "center" });
                    const r = target.getBoundingClientRect();
                    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
                  }
                }
              }
              return null;
            }).catch(() => null);

            if (dropdownRect) {
              await page.mouse.move(dropdownRect.x, dropdownRect.y);
              await page.mouse.click(dropdownRect.x, dropdownRect.y);
              connectedResult = await this.handleConnectionModal(page, name, emp.headline, roleKeyword, cardGenderHint, { modalWaitMs: 10000, requireNote: requireStage2Note });
            } else {
              await page.keyboard.press("Escape");
            }
          }
        } catch (err) {
          // A frozen main tab is not a card-level miss: surface it so the role
          // loop can replace the tab and retry instead of pretending the card
          // simply had no Connect button.
          if (isPageStallError(err)) throw err;
          connectedResult = false;
        }
        }

        if (!requireStage2Note && !connectedResult && clickResult.status !== "pending") {
          connectedResult = await this.connectViaProfilePageWithRetry(page.browser(), emp.url, name, emp.headline, roleKeyword, { requireNote: requireStage2Note });
        }

        // If the modal step failed because the main tab froze (helpers there
        // swallow evaluate errors), abort the attempt so the role loop can
        // recover and retry this candidate on a fresh tab instead of marking
        // an innocent person as failed.
        if (!connectedResult && page.__pageStalled) throw page.__pageStalled;

        let inviteSentThisTarget = false;
        if (connectedResult && connectedResult.success) {
          filterSentCount++;
          inviteSentThisTarget = true;
          this.stats.sent++;
          sentProfiles.add(name);
          sentProfiles.add(targetUrl);
          const sentRecord = {
            name,
            company: this.config.companyName,
            url: emp.url,
            headline: emp.headline,
            role: roleKeyword,
            note: connectedResult.note || "",
            status: "pending",
            timestamp: new Date().toLocaleTimeString("en-IN", { hour12: true }),
            sentDate: new Date().toISOString(),
            jobId: this.config.jobRecordId || "",
            jobRecordId: this.config.jobRecordId || "",
            jobUrl: this.config.jobUrl || "",
            jobTitle: this.config.jobTitle || this.config.jobRole || "",
            jobCompany: this.config.jobCompany || this.config.companyName || "",
            campaignId: this.config.campaignId || "",
          };

          db.saveConnection(sentRecord);
          this.sentList.push(sentRecord);
          this.emit("sent", sentRecord);
          this.log(`✅ [${roleKeyword}] (${filterSentCount}/${targetForThisFilter}) Note sent to ${name}!`, "success");
          this.updateProgress(roleKeyword, filterSentCount);
        } else if (clickResult.status === "pending" || (connectedResult && connectedResult.pending)) {
          this.stats.skipped++;
          this.emit("skipped", {
            name,
            url: emp.url,
            headline: emp.headline,
            company: this.config.companyName,
            role: roleKeyword,
            error: "A connection request is already pending.",
            at: new Date().toISOString(),
          });
          this.log(`⏸️ ${name} — "Pending" invitation already active. Skipped.`, "skip");
          failedProfiles.add(name);
          failedProfiles.add(targetUrl);
          this.activePerson = null;
          this.updateProgress(roleKeyword, filterSentCount);
          continue;
        } else if (connectedResult && connectedResult.alreadyConnected) {
          this.stats.skipped++;
          this.emit("skipped", {
            name,
            url: emp.url,
            headline: emp.headline,
            company: this.config.companyName,
            role: roleKeyword,
            error: "Already connected — no connection request needed.",
            at: new Date().toISOString(),
          });
          this.log(`🤝 ${name} — already connected. Skipped.`, "skip");
          failedProfiles.add(name);
          failedProfiles.add(targetUrl);
          this.activePerson = null;
          this.updateProgress(roleKeyword, filterSentCount);
          continue;
        } else {
          this.stats.failed++;
          // Accurate reason in the log (was a misleading "already connected" message)
          const profileError = String(this.lastInviteError || '').trim();
          const reason =
            clickResult.status === "no_card"
              ? (profileError || "card not found in DOM")
              : clickResult.status === "no_button"
                ? (profileError || "no Connect/More button on card")
                : (profileError || "no button found on card or profile page");
          this.emit("failed", {
            name,
            url: emp.url,
            headline: emp.headline,
            company: this.config.companyName,
            role: roleKeyword,
            error: reason,
            at: new Date().toISOString(),
          });
          this.log(`⏭️ Skipped ${name} (${reason})`, "warning");
          failedProfiles.add(name);
          failedProfiles.add(targetUrl);
          this.updateProgress(roleKeyword, filterSentCount);
          inviteSentThisTarget = false;
        }

        // This person's outcome is recorded now. A Skip User click that arrived
        // while the invite was being sent was about this person, so clear it
        // instead of carrying it to the next candidate. Clicks that land during
        // the delay below stay pending and skip the next candidate.
        this.activePerson = null;
        if (this.skipUserRequested) this.skipUserRequested = false;

        if (filterSentCount < targetForThisFilter && !this.shouldStop) {
          if (inviteSentThisTarget) {
            await this.waitRandom(
              this.config.delayBetweenConnections.min,
              this.config.delayBetweenConnections.max,
              `Next connection delay for ${roleKeyword}`
            );
          } else {
            // Skip/fail path: short breather only — the 20-35s gap is for real sends.
            await this.sleep(3000);
          }
        }
      }
    }

    this.log(`🎉 Filter "${roleKeyword}" finished: ${filterSentCount}/${targetForThisFilter} connection notes sent!`, "success");
    return filterSentCount;
  }

  /**
   * Navigate to a role filter and process its candidates. A frozen tab /
   * protocol timeout is recovered by closing the stuck tab, opening a fresh
   * one and retrying the role with only the remaining quota, so one bad page
   * can never abort the whole connection-request stage.
   */
  async processRoleFilterWithRecovery(role, pass, filterQuota, sentProfiles, failedProfiles) {
    const maxAttempts = 3;
    let sentThisFilter = 0;
    let sentForRoleInThisPass = 0;
    const sentCount = () => (Array.isArray(this.sentList) ? this.sentList.length : 0);

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const sentBeforeAttempt = sentCount();
      try {
        const pageOk = await this.navigateToRoleFilterPage(this.page, role);
        // Some helper reads inside navigation swallow errors; if the watchdog
        // tripped anywhere during it, recover instead of treating the role as
        // an invalid company page.
        if (this.page?.__pageStalled) throw this.page.__pageStalled;
        if (this.shouldStop) return { stopped: true, pageInvalid: false, sentThisFilter };
        if (!pageOk) return { stopped: false, pageInvalid: true, sentThisFilter };

        const remainingQuota = Math.max(0, filterQuota - sentForRoleInThisPass);
        if (remainingQuota > 0) {
          const attemptSent = await this.process10ConnectionsForFilter(
            this.page,
            role,
            sentProfiles,
            failedProfiles,
            remainingQuota,
          );
          sentThisFilter += attemptSent;
          sentForRoleInThisPass += attemptSent;
        }
        return { stopped: false, pageInvalid: false, sentThisFilter };
      } catch (err) {
        const sentBeforeThrow = Math.max(0, sentCount() - sentBeforeAttempt);
        sentThisFilter += sentBeforeThrow;
        sentForRoleInThisPass += sentBeforeThrow;
        if (this.shouldStop) return { stopped: true, pageInvalid: false, sentThisFilter };
        if (attempt >= maxAttempts || !isRecoverablePageError(err)) throw err;
        this.log(
          `⚠️ LinkedIn page stopped responding during "${role}" (${err.message}). Opening a fresh tab and retrying (${attempt + 1}/${maxAttempts})...`,
          'warning',
        );
        await this.recoverPageFromStall();
      }
    }
    return { stopped: false, pageInvalid: false, sentThisFilter };
  }

  async launchAutomationBrowser() {
    const targetChromePath = existsSync(this.config.chromePath) ? this.config.chromePath : getSystemChromePath();
    return launchProfileBrowser({
      chromePath: targetChromePath,
      userDataDir: this.chromeDataDir,
      headless: this.config.headless === true,
      // A fixed viewport keeps the mirrored frame a full desktop browser, not
      // the narrow slice a DPI-scaled or headless window would give.
      defaultViewport: { width: 1365, height: 900 },
      args: ['--start-maximized'],
    });
  }

  /**
   * Close the wedged tab and open a clean one (relaunching Chrome only when
   * the browser connection itself is gone or cannot create a page).
   */
  async recoverPageFromStall({ closeTimeoutMs = 4000, newPageTimeoutMs = 15000 } = {}) {
    const stalledPage = this.page;
    this.page = null;
    if (stalledPage) {
      await withDeadline(() => stalledPage.close(), closeTimeoutMs).catch(() => {});
    }

    let browser = this.browser;
    if (!isBrowserAlive(browser)) {
      if (browser) await withDeadline(() => browser.close(), closeTimeoutMs).catch(() => {});
      browser = await this.launchAutomationBrowser();
      this.browser = browser;
    }

    let freshPage;
    try {
      freshPage = await withDeadline(() => browser.newPage(), newPageTimeoutMs, 'Opening a fresh LinkedIn tab timed out.');
    } catch (err) {
      if (browser) await withDeadline(() => browser.close(), closeTimeoutMs).catch(() => {});
      browser = await this.launchAutomationBrowser();
      this.browser = browser;
      freshPage = await withDeadline(() => browser.newPage(), newPageTimeoutMs, 'Opening a fresh LinkedIn tab timed out.');
    }
    this.page = guardPage(freshPage, { label: 'LinkedIn page' });
    return this.page;
  }

  /**
   * Retry a page-bound task once the tab/browser has been reset after a stall.
   * Non-recoverable errors (wrong page, missing company, etc.) pass straight
   * through so normal failure handling keeps working unchanged.
   */
  async runWithPageRecovery(taskFactory, { label = 'LinkedIn page', attempts = 2 } = {}) {
    let lastErr = null;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        return await taskFactory();
      } catch (err) {
        lastErr = err;
        if (this.shouldStop || attempt >= attempts || !isRecoverablePageError(err)) throw err;
        this.log(
          `⚠️ ${label} stopped responding (${err.message}). Opening a fresh LinkedIn tab and retrying (${attempt + 1}/${attempts})...`,
          'warning',
        );
        await this.recoverPageFromStall();
      }
    }
    throw lastErr;
  }

  /** User-facing error text for a failed/stalled page, never raw CDP noise. */
  friendlyPageError(err) {
    if (isPageStallError(err)) {
      return 'LinkedIn stopped responding repeatedly (the browser page stalled). A fresh tab was opened — resume the campaign to continue.';
    }
    if (isRecoverablePageError(err)) {
      return `LinkedIn page could not be recovered after retrying: ${err.message}`;
    }
    return err?.message || 'Unknown automation error';
  }

  async start() {
    if (this.isRunning) return;
    this.isRunning = true;
    this.shouldStop = false;
    this.emit('status_change', { status: 'running' });
    this.log(`🚀 Launching Chrome Browser for ${this.config.companyName}...`, 'info');

    try {
      this.browser = await this.launchAutomationBrowser();
    } catch (err) {
      this.log(`❌ Chrome launch failed: ${err.message}`, 'error');
      this.isRunning = false;
      this.emit('status_change', { status: 'stopped', error: err.message });
      return;
    }

    let initialPage;
    try {
      const pages = await withDeadline(
        () => this.browser.pages(),
        15000,
        'Listing browser tabs timed out.',
      ).catch(() => []);
      initialPage = pages[0] || await withDeadline(
        () => this.browser.newPage(),
        15000,
        'Opening a LinkedIn tab timed out.',
      );
    } catch (err) {
      this.log(`❌ Could not open a LinkedIn tab: ${err.message}`, 'error');
      this.isRunning = false;
      this.emit('status_change', {
        status: 'stopped',
        error: 'Could not open a LinkedIn tab in Chrome. Close any stuck Chrome window and resume the campaign.',
      });
      try { await this.browser?.close(); } catch {}
      this.browser = null;
      return;
    }
    this.page = guardPage(initialPage, { label: 'LinkedIn page' });
    if (!this.config.headless) {
      await this.page.bringToFront().catch(() => {});
    }

    this.log('🔐 Checking LinkedIn login status...', 'info');
    // Probe an authenticated page — LinkedIn keeps serving /login even for a
    // valid saved session, which made every campaign ask for a fresh sign-in.
    try {
      await this.runWithPageRecovery(
        () => safeGoto(this.page, LINKEDIN_FEED_URL, { waitUntil: 'domcontentloaded', timeout: 60000 }),
        { label: 'Opening the LinkedIn feed' },
      );
    } catch (err) {
      const message = this.friendlyPageError(err);
      this.log(`❌ LinkedIn feed could not be opened: ${message}`, 'error');
      this.isRunning = false;
      this.emit('status_change', { status: 'stopped', error: message });
      try { await this.browser?.close(); } catch {}
      this.browser = null;
      return;
    }
    await this.sleep(3000);

    // Wait for the signed-in page to settle before judging the session.
    let sessionState = 'unknown';
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const check = await inspectLinkedInPage(this.page);
      sessionState = check.state;
      if (sessionState === 'ok') break;
      await this.sleep(1500);
    }
    if (sessionState === 'logged_out' || sessionState === 'challenge') {
      if (this.config.headless) {
        this.emit('status_change', {
          status: 'requires_login',
          error: sessionState === 'logged_out'
            ? 'Your LinkedIn session has expired. Reconnect LinkedIn on the LinkedIn page, then resume the campaign.'
            : 'LinkedIn needs you to sign in or complete a security check. Reconnect the account, then resume the campaign.',
        });
        this.isRunning = false;
        try { await this.browser?.close(); } catch {}
        this.browser = null;
        return;
      }
      this.log('👆 Please log in to LinkedIn in the browser window! Automation will automatically resume once logged in.', 'warning');
      this.emit('status_change', { status: 'requires_login' });

      await this.page.waitForFunction(
        () =>
          !window.location.href.includes('/login') &&
          !window.location.href.includes('/authwall') &&
          !window.location.href.includes('/checkpoint'),
        { timeout: 300000 }
      );
      this.emit('status_change', { status: 'running' });
    }

    this.log('✅ LinkedIn Login verified!', 'success');
    await this.waitRandom(3000, 5000, 'Feed settle');

    // Resolve the REAL company page first (e.g. "Angel One" -> /company/angelone/,
    // not the guessed /company/angel-one/ which renders 0 cards).
    let resolved = false;
    try {
      resolved = await this.runWithPageRecovery(
        async () => {
          const ok = await this.resolveCompanyPeopleUrl(this.page);
          // Resolution has per-candidate try/catch blocks that would otherwise
          // swallow a stalled page and report "company not found".
          if (this.page?.__pageStalled) throw this.page.__pageStalled;
          return ok;
        },
        { label: 'Resolving the company page' },
      );
    } catch (err) {
      const message = this.friendlyPageError(err);
      this.log(`❌ Company page resolution failed: ${message}`, 'error');
      this.isRunning = false;
      this.emit('status_change', { status: 'stopped', error: message });
      try { await this.browser?.close(); } catch {}
      this.browser = null;
      return;
    }
    if (!resolved || this.shouldStop) {
      if (!this.shouldStop) {
                  this.emit('status_change', { status: 'stopped', error: this.config.resolutionError || 'LinkedIn company page not found' });
      }
      this.isRunning = false;
      try { await this.browser?.close(); } catch {}
      return;
    }

    const sentProfiles = new Set();
    const failedProfiles = new Set();

    // Pre-populate sentProfiles from database to prevent duplicate connection requests.
    // Normalize BOTH full URLs and vanity slugs so card links (sometimes relative,
    // sometimes absolute) can never leak past the dedupe check.
    const pastRecords = db.getAllConnections({ userId: db.currentOwner() });
    pastRecords.forEach((r) => {
      if (r.name) sentProfiles.add(r.name.trim());
      const rawUrl = r.profileUrl || r.url || '';
      if (rawUrl) {
        const fullUrl = rawUrl.startsWith('http') ? rawUrl : `https://www.linkedin.com${rawUrl}`;
        const cleanUrl = fullUrl.split('?')[0].replace(/\/$/, '').toLowerCase();
        sentProfiles.add(cleanUrl);
        const vanityMatch = fullUrl.match(/\/in\/([^\/?#]+)/);
        if (vanityMatch && vanityMatch[1]) {
          sentProfiles.add(`https://www.linkedin.com/in/${vanityMatch[1].toLowerCase()}`);
        }
      }
    });

    if (pastRecords.length > 0) {
      this.log(`📚 Pre-loaded ${pastRecords.length} past connection records from database. Already messaged profiles will be automatically skipped!`, 'info');
    }

    // People this caller already handled (e.g. a referral campaign that has
    // messaged them) must never receive a second touch.
    for (const value of this.config.excludeProfiles) {
      sentProfiles.add(String(value).trim());
      const rawUrl = String(value).startsWith('http') ? String(value) : '';
      if (rawUrl) {
        const cleanUrl = rawUrl.split('?')[0].replace(/\/$/, '').toLowerCase();
        sentProfiles.add(cleanUrl);
        const vanity = rawUrl.match(/\/in\/([^\/?#]+)/);
        if (vanity && vanity[1]) sentProfiles.add(`https://www.linkedin.com/in/${vanity[1].toLowerCase()}`);
      }
    }
    if (this.config.excludeProfiles.length) {
      this.log(`🛡️ ${this.config.excludeProfiles.length} people excluded from this invite run (already contacted).`, 'info');
    }

    try {
      const totalGoal = typeof this.config.totalTarget === 'number'
        ? this.config.totalTarget
        : (this.config.roles.length * this.config.connectionsPerFilter);

      let pass = 1;
      while (!this.shouldStop && this.stats.sent < totalGoal) {
        let sentInThisPass = 0;
        if (pass > 1) {
          this.log(`\n🔁 Pass ${pass}: ${totalGoal - this.stats.sent} connection requests remaining (${this.stats.sent}/${totalGoal}) — cycling back from 1st filter (${this.config.connectionsPerFilter} per filter)...`, 'info');
        }

        for (let roleIndex = 0; roleIndex < this.config.roles.length; roleIndex++) {
          if (this.shouldStop || this.stats.sent >= totalGoal) break;

          const role = this.config.roles[roleIndex];
          const remainingTotal = totalGoal - this.stats.sent;
          const pass1Quota = this.config.roleTargets && typeof this.config.roleTargets[role] === 'number'
            ? this.config.roleTargets[role]
            : this.config.connectionsPerFilter;
          const filterQuota = pass === 1
            ? Math.min(pass1Quota, remainingTotal)
            : Math.min(this.config.connectionsPerFilter, remainingTotal);

          if (filterQuota <= 0) {
            this.emit('filter_complete', { role, sentThisFilter: 0, pass });
            continue;
          }

          this.log(`\n📌 FILTER [Pass ${pass} · ${roleIndex + 1}/${this.config.roles.length}]: "${role}" (target ${filterQuota}, total ${this.stats.sent}/${totalGoal})`, 'info');

          const filterResult = await this.processRoleFilterWithRecovery(
            role,
            pass,
            filterQuota,
            sentProfiles,
            failedProfiles,
          );
          sentInThisPass += filterResult.sentThisFilter;
          if (filterResult.stopped || this.shouldStop) break;
          if (filterResult.pageInvalid) {
            this.log(`⏭️ Skipping filter "${role}" — company page invalid, ${filterResult.sentThisFilter} invites sent.`, 'warning');
            this.emit('filter_complete', { role, sentThisFilter: filterResult.sentThisFilter, pass });
            continue;
          }
          this.emit('filter_complete', { role, sentThisFilter: filterResult.sentThisFilter, pass });

          if (!this.shouldStop && this.stats.sent < totalGoal) {
            await this.waitRandom(
              this.config.delayBetweenRoles.min,
              this.config.delayBetweenRoles.max,
              `Moving to next filter role`
            );
          }
        }

        if (sentInThisPass === 0) {
          this.log(`ℹ️ No more uncontacted profiles found across any filter (${this.stats.sent}/${totalGoal} sent).`, 'info');
          break;
        }
        pass++;
      }

      if (this.shouldStop) {
        this.log('🛑 Automation stopped by user.', 'warning');
        this.emit('status_change', { status: 'stopped' });
      } else {
        this.log(`🎉 AUTOMATION COMPLETED! Total Connection Notes Sent: ${this.stats.sent}`, 'success');
        this.emit('status_change', { status: 'completed' });
      }
    } catch (err) {
      // A user-initiated stop closes the browser mid-operation, which surfaces as a scary
      // puppeteer "Protocol error ... Target closed". Report a clean stop instead.
      if (this.shouldStop) {
        this.log('🛑 Automation stopped by user.', 'warning');
        this.emit('status_change', { status: 'stopped' });
      } else {
        const recoverable = isPageStallError(err) || isRecoverablePageError(err);
        const message = this.friendlyPageError(err);
        if (recoverable) {
          try {
            this.log(`⚠️ LinkedIn page stayed unresponsive after retries (${err.message}). Resetting the browser tab...`, 'warning');
            await this.recoverPageFromStall();
          } catch (recoveryErr) {
            this.log(`⚠️ Could not reset the browser tab: ${recoveryErr.message}`, 'warning');
          }
        }
        this.log(`❌ Automation error: ${message}`, 'error');
        this.emit('status_change', { status: 'stopped', error: message });
      }
    } finally {
      this.isRunning = false;
    }
  }

  async stop() {
    this.log('🛑 Stop command received. Closing automation browser...', 'warning');
    this.shouldStop = true;
    this.isRunning = false;
    if (this.browser) {
      try {
        await this.browser.close();
      } catch {}
      this.browser = null;
    }
    this.emit('status_change', { status: 'stopped' });
  }
}
