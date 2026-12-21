/**
 * Multi-Tenant LinkedIn Session Manager
 *
 * Prathi app user ki oka isolated Chrome profile directory:
 *   sessions/<userId>/.chrome-data  (LinkedIn cookies incl. li_at live here)
 *   sessions/<userId>/account.json  (LinkedIn identity metadata)
 *
 * Connect methods:
 *   1. Login Window  - "Connect" button nokite headful Chrome window vastundi,
 *                      user tana LinkedIn account tho login avvachu (2FA ok).
 *   2. li_at Cookie  - User tana li_at session cookie paste chesthe headless ga verify chesi connect.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, readdirSync } from 'fs';
import { join } from 'path';
import { EventEmitter } from 'events';
import { createHash } from 'crypto';
import { launchProfileBrowser, isBrowserAlive } from './chrome-profile.js';
import { LINKEDIN_FEED_URL, inspectLinkedInPage } from './linkedin-session-guard.js';

const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
const POLL_INTERVAL_MS = 2500;

function getSystemChromePath() {
  const possiblePaths = [
    process.env.CHROME_PATH || '',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    'D:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'D:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Google\\Chrome\\Application\\chrome.exe') : '',
    process.env.PROGRAMFILES ? join(process.env.PROGRAMFILES, 'Google\\Chrome\\Application\\chrome.exe') : '',
    process.env['PROGRAMFILES(X86)'] ? join(process.env['PROGRAMFILES(X86)'], 'Google\\Chrome\\Application\\chrome.exe') : '',
  ];
  for (const p of possiblePaths) {
    if (p && existsSync(p)) return p;
  }
  return undefined;
}

function sanitizeUserId(userId) {
  const s = String(userId || 'anonymous').trim().toLowerCase();
  const safe = s.replace(/[^a-z0-9._@-]+/g, '-').replace(/^-+|-+$/g, '');
  return safe || 'anonymous';
}

/**
 * Chrome drops a cookie that has no expiry when the browser closes. The li_at
 * cookie is synced in a short-lived verification browser, so it must be written
 * as a persistent cookie for the campaign browser that opens later.
 */
export function buildLiAtCookie(liAt, { now = Date.now(), ttlDays = 30 } = {}) {
  return {
    name: 'li_at',
    value: String(liAt || '').trim(),
    domain: '.linkedin.com',
    path: '/',
    httpOnly: true,
    secure: true,
    expires: Math.floor(now / 1000) + Math.max(1, ttlDays) * 24 * 60 * 60,
  };
}

export class LinkedInSessionManager extends EventEmitter {
  constructor() {
    super();
    this.sessionsRoot = join(process.cwd(), 'sessions');
    if (!existsSync(this.sessionsRoot)) {
      mkdirSync(this.sessionsRoot, { recursive: true });
    }
    // userId -> { browser, status, startedAt }
    this.loginFlows = new Map();
    // Currently active account used by bot/tracker engines. The pointer is
    // persisted so a server restart keeps using the same Chrome profile (and
    // therefore the same LinkedIn cookies) instead of an empty legacy profile.
    this.activePointerFile = join(this.sessionsRoot, '.active-user');
    this.activeUserId = this._readActivePointer();
  }

  // ─── LinkedIn identity ownership ─────────────────────────
  // One LinkedIn account belongs to one Hamzooh account. Two Hamzooh accounts
  // signing in from the same desktop browser share one LinkedIn session, so
  // without this record the second account connected (and then read) the
  // LinkedIn account the first one already used.

  getIdentityOwnerFile() {
    return join(this.sessionsRoot, '.identity-owners.json');
  }

  _readIdentityOwners() {
    try {
      const raw = readFileSync(this.getIdentityOwnerFile(), 'utf-8');
      const parsed = JSON.parse(raw || '{}');
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  _writeIdentityOwners(owners) {
    try {
      writeFileSync(this.getIdentityOwnerFile(), JSON.stringify(owners, null, 2), 'utf-8');
    } catch {
      // The check still runs against the account files if this write fails.
    }
  }

  _releaseIdentityOwners(userId) {
    const owner = String(userId || '');
    if (!owner) return;
    const owners = this._readIdentityOwners();
    let changed = false;
    for (const [key, entry] of Object.entries(owners)) {
      if (entry?.userId === owner) {
        delete owners[key];
        changed = true;
      }
    }
    if (changed) this._writeIdentityOwners(owners);
  }

  identityReuseError() {
    return 'This LinkedIn account is already connected to another Hamzooh account. Sign out of LinkedIn in this browser (linkedin.com/logout), sign in with your other LinkedIn account, then click Connect LinkedIn again.';
  }

  // Refuse the same LinkedIn session for a second Hamzooh account. Checked by
  // public profile id and by the li_at value itself, so a copy of the same
  // session is caught even when only one of the two identifiers is available.
  assertIdentityNotReused(userId, identity = {}) {
    const profileSlug = String(identity.profileUrl || identity.memberId || '')
      .match(/\/in\/([^/?#]+)/i)?.[1] || String(identity.memberId || '');
    const memberId = String(profileSlug || '').trim().toLowerCase();
    const cookieHash = String(identity.cookieHash || '').trim();
    const accounts = this.listAccounts();
    const connected = accounts.filter((a) => a?.userId && a.connected);
    const connectedUserIds = new Set(connected.map((a) => a.userId));

    // Drop claims that no longer belong to a connected account (disconnected,
    // deleted or stale legacy records) and the requesting account's own old
    // claim, so disconnecting really frees that LinkedIn for another account.
    const stored = this._readIdentityOwners();
    const owners = {};
    let pruned = false;
    for (const [key, entry] of Object.entries(stored)) {
      const ownerId = entry?.userId;
      if (!ownerId || ownerId === userId || !connectedUserIds.has(ownerId)) {
        pruned = true;
        continue;
      }
      owners[key] = entry;
    }
    if (pruned) this._writeIdentityOwners(owners);

    if (memberId && owners[memberId]?.userId && owners[memberId].userId !== userId) {
      throw new Error(this.identityReuseError());
    }
    if (cookieHash) {
      const taken = Object.values(owners).find((entry) => entry?.cookieHash === cookieHash && entry?.userId && entry.userId !== userId);
      if (taken) throw new Error(this.identityReuseError());
    }

    for (const account of connected) {
      if (!account?.userId || account.userId === userId) continue;
      const savedSlug = String(account.memberId || account.profileUrl || '')
        .match(/\/in\/([^/?#]+)/i)?.[1] || String(account.memberId || '');
      if (memberId && String(savedSlug || '').trim().toLowerCase() === memberId) {
        throw new Error(this.identityReuseError());
      }
      if (cookieHash && account.cookieHash === cookieHash) {
        throw new Error(this.identityReuseError());
      }
    }

    if (memberId || cookieHash) {
      const key = memberId || `cookie:${cookieHash}`;
      owners[key] = {
        userId,
        memberName: identity.memberName || owners[key]?.memberName || '',
        cookieHash: cookieHash || owners[key]?.cookieHash || '',
        claimedAt: owners[key]?.claimedAt || new Date().toISOString(),
      };
      this._writeIdentityOwners(owners);
    }
  }

  _readActivePointer() {
    try {
      const id = readFileSync(this.activePointerFile, 'utf-8').trim();
      if (!id) return null;
      return this.getAccount(id).connected ? id : null;
    } catch {
      return null;
    }
  }

  // Returns the user whose saved profile should be used, healing a missing or
  // stale pointer by picking the most recently verified connected account.
  resolveActiveUser() {
    if (this.activeUserId && this.getAccount(this.activeUserId).connected) {
      return this.activeUserId;
    }
    this.activeUserId = null;
    const connected = this.listAccounts().filter((a) => a.connected && a.userId);
    if (!connected.length) return null;
    connected.sort(
      (a, b) => new Date(b.lastVerified || b.connectedAt || 0) - new Date(a.lastVerified || a.connectedAt || 0),
    );
    this.setActiveUser(connected[0].userId);
    return this.activeUserId;
  }

  // ─── Paths ────────────────────────────────────────────────

  getSessionDir(userId) {
    const dir = join(this.sessionsRoot, sanitizeUserId(userId), '.chrome-data');
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    return dir;
  }

  getAccountFile(userId) {
    return join(this.sessionsRoot, sanitizeUserId(userId), 'account.json');
  }

  // ─── Account persistence ──────────────────────────────────

  getAccount(userId) {
    try {
      const raw = readFileSync(this.getAccountFile(userId), 'utf-8');
      const account = JSON.parse(raw || '{}');
      const result = { userId, connected: false, ...account };
      // A pending_login saved on disk cannot survive a server restart; clear it
      // when no live loginFlow exists in memory so the UI doesn't get stuck.
      if (result.status === 'pending_login' && !this.loginFlows.has(sanitizeUserId(userId))) {
        result.status = 'idle';
      }
      return result;
    } catch {
      return { userId, connected: false };
    }
  }

  saveAccount(userId, account) {
    const file = this.getAccountFile(userId);
    mkdirSync(join(this.sessionsRoot, sanitizeUserId(userId)), { recursive: true });
    writeFileSync(file, JSON.stringify({ userId, ...account }, null, 2), 'utf-8');
    this.emit('account_change', { userId, account: this.getAccount(userId) });
  }

  listAccounts() {
    try {
      return readdirSync(this.sessionsRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => this.getAccount(d.name));
    } catch {
      return [];
    }
  }

  // ─── Active account (used by bot / tracker engines) ───────

  setActiveUser(userId) {
    this.activeUserId = userId || null;
    try {
      if (userId) writeFileSync(this.activePointerFile, String(userId), 'utf-8');
      else if (existsSync(this.activePointerFile)) rmSync(this.activePointerFile, { force: true });
    } catch {
      // The pointer is an optimisation; a write failure must not break auth.
    }
  }

  getActiveSessionDir() {
    const userId = this.resolveActiveUser();
    if (!userId) return null;
    if (!this.getAccount(userId).connected) return null;
    return this.getSessionDir(userId);
  }

  // ─── Method 1: Login Window flow ──────────────────────────

  isLoginPending(userId) {
    const flow = this.loginFlows.get(String(userId));
    return Boolean(flow && flow.status === 'pending');
  }

  async startLoginFlow(userId, { headless = false } = {}) {
    const key = String(userId);
    const existing = this.loginFlows.get(key);

    if (existing && existing.status === 'pending') {
      return { status: 'pending', message: 'LinkedIn login window is already open. Please complete the login.' };
    }
    if (existing && existing.browser) {
      try { await existing.browser.close(); } catch {}
      this.loginFlows.delete(key);
    }

    const account = this.getAccount(userId);
    if (account.connected) {
      return { status: 'connected', account, message: `Already connected as ${account.memberName}` };
    }

    const chromePath = getSystemChromePath();
    if (!chromePath || !existsSync(chromePath)) {
      throw new Error('Chrome browser not found on this machine.');
    }

    const sessionDir = this.getSessionDir(userId);
    const flow = { browser: null, status: 'pending', startedAt: Date.now() };
    this.loginFlows.set(key, flow);
    this.saveAccount(userId, { connected: false, status: 'pending_login', method: 'login_window' });

    const finish = async (status, extra = {}) => {
      flow.status = status;
      if (flow.browser) {
        try { await flow.browser.close(); } catch {}
        flow.browser = null;
      }
      this.loginFlows.delete(key);
      if (status !== 'connected') {
        this.saveAccount(userId, { connected: false, status, ...extra });
      }
    };

    try {
      flow.browser = await launchProfileBrowser({
        headless,
        chromePath,
        userDataDir: sessionDir,
        defaultViewport: { width: 1200, height: 760 },
        args: ['--window-size=1200,760'],
      });
    } catch (err) {
      if (!headless && /Missing X server|DISPLAY/i.test(String(err?.message || ''))) {
        try {
          flow.browser = await launchProfileBrowser({
            headless: 'new',
            chromePath,
            userDataDir: sessionDir,
            defaultViewport: { width: 1200, height: 760 },
            args: ['--window-size=1200,760'],
          });
        } catch (fallbackErr) {
          await finish('failed', { error: fallbackErr.message });
          throw new Error(`Could not open LinkedIn login window: ${fallbackErr.message}`);
        }
      } else {
        await finish('failed', { error: err.message });
        throw new Error(`Could not open LinkedIn login window: ${err.message}`);
      }
    }

    // If the user closes the login window manually → cancelled
    flow.browser.on('disconnected', () => {
      if (flow.status === 'pending') {
        finish('cancelled');
      }
    });

    // Run the login watcher in the background — API responds immediately
    this._watchLogin(userId, flow, finish).catch(() => {});

    return { status: 'pending', message: 'LinkedIn login window opened. Log in with your LinkedIn account.' };
  }

  async getLoginFrame(userId) {
    const key = sanitizeUserId(userId);
    const flow = this.loginFlows.get(key);
    if (!flow || flow.status !== 'pending' || !flow.page || flow.page.isClosed()) {
      return { ok: false, status: flow?.status || 'idle' };
    }
    try {
      const buffer = await flow.page.screenshot({ type: 'jpeg', quality: 75 });
      return { ok: true, buffer, url: flow.page.url(), status: flow.status };
    } catch {
      return { ok: false, status: flow.status };
    }
  }

  async sendLoginInput(userId, { kind, x, y, text, key: keyName } = {}) {
    const flow = this.loginFlows.get(sanitizeUserId(userId));
    if (!flow || flow.status !== 'pending' || !flow.page || flow.page.isClosed()) {
      throw new Error('No active LinkedIn login window.');
    }
    const page = flow.page;
    const vp = page.viewport() || { width: 1200, height: 760 };
    if (kind === 'click') {
      const nx = Math.max(0, Math.min(1, Number(x) || 0));
      const ny = Math.max(0, Math.min(1, Number(y) || 0));
      await page.mouse.click(Math.round(nx * vp.width), Math.round(ny * vp.height));
      return { ok: true };
    }
    if (kind === 'type' && typeof text === 'string' && text.length > 0) {
      await page.keyboard.type(text, { delay: 12 });
      return { ok: true };
    }
    if (kind === 'key') {
      const allowed = new Set(['Enter', 'Backspace', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space']);
      if (allowed.has(keyName)) {
        await page.keyboard.press(keyName === 'Space' ? ' ' : keyName);
      }
      return { ok: true };
    }
    return { ok: false };
  }

  async _watchLogin(userId, flow, finish) {
    try {
      const pages = await flow.browser.pages();
      const page = pages[0] || (await flow.browser.newPage());
      flow.page = page;
      await page.setViewport({ width: 1200, height: 760 }).catch(() => {});
      // This flow only starts when the account is not connected. A profile
      // folder can still hold LinkedIn cookies from an earlier sign-in (for
      // example a shared or re-used profile), and those cookies would connect
      // the window to the wrong person without ever asking for a login.
      try {
        const stale = await page.cookies('https://www.linkedin.com');
        if (stale.length) await page.deleteCookie(...stale);
      } catch {}
      await page.goto('https://www.linkedin.com/login', { waitUntil: 'domcontentloaded', timeout: 60000 });

      // Poll until the user completes login (incl. 2FA / checkpoint) or timeout
      const deadline = Date.now() + LOGIN_TIMEOUT_MS;
      let loggedIn = false;
      while (Date.now() < deadline && flow.status === 'pending') {
        await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
        if (!isBrowserAlive(flow.browser)) return;

        const url = page.url();
        const pastLogin = !url.includes('/login') && !url.includes('/authwall') && !url.includes('/checkpoint');
        let hasLiAt = false;
        if (pastLogin) {
          try {
            const cookies = await page.cookies('https://www.linkedin.com');
            hasLiAt = cookies.some((c) => c.name === 'li_at');
          } catch {}
        }
        if (pastLogin && hasLiAt) { loggedIn = true; break; }
      }

      if (!loggedIn) {
        if (flow.status === 'pending') {
          const gone = !isBrowserAlive(flow.browser);
          await finish(gone ? 'cancelled' : 'timeout', {
            error: gone ? undefined : 'Login window timed out (5 minutes). Try again.',
          });
        }
        return;
      }

      // Logged in — capture the LinkedIn identity. Record the session cookie
      // fingerprint too, so a later account trying to reuse this same LinkedIn
      // login (even without a readable profile id) is refused.
      let loginCookie = '';
      try {
        const cookies = await page.cookies('https://www.linkedin.com');
        loginCookie = cookies.find((c) => c.name === 'li_at')?.value || '';
      } catch {}
      const cookieHash = loginCookie
        ? createHash('sha256').update(loginCookie).digest('hex').slice(0, 16)
        : '';
      const identity = await this._extractIdentity(page);
      // An unidentifiable session must not be connected: it could be any
      // account, and the "one LinkedIn account per Hamzooh account" rule could
      // not be enforced for it.
      if (!identity.memberId) {
        await finish('failed', {
          error: 'Could not verify which LinkedIn account is signed in. Finish the LinkedIn sign-in (including any 2FA/checkpoint), then click Connect LinkedIn again.',
        });
        return;
      }
      // A LinkedIn account used by another Hamzooh account must not be reused.
      this.assertIdentityNotReused(userId, { ...identity, cookieHash });
      await finish('connected');
      this.saveAccount(userId, {
        connected: true,
        status: 'connected',
        memberName: identity.memberName,
        headline: identity.headline,
        profileUrl: identity.profileUrl,
        memberId: identity.memberId || '',
        cookieHash,
        method: 'login_window',
        connectedAt: new Date().toISOString(),
        lastVerified: new Date().toISOString(),
      });
    } catch (err) {
      if (flow.status === 'pending') {
        await finish('failed', { error: err.message });
      }
    }
  }

  // Reads who this Chrome profile is signed in as. `/in/me/` redirects to the
  // member's public profile, so the profile id (the stable part) comes from the
  // final URL; the name comes from the page heading or the document title.
  // A DOM fallback (canonical link) and the Voyager `/me` endpoint catch the
  // layouts where `/in/me/` does not redirect — a session we cannot identify
  // must never be treated as a valid connect.
  async _extractIdentity(page) {
    const fallback = { memberName: 'LinkedIn Member', headline: '', profileUrl: '', memberId: '' };

    const readPage = async () => page.evaluate(() => ({
      title: document.title || '',
      h1: document.querySelector('main h1, h1')?.textContent?.trim() || '',
      headline: document.querySelector('.text-body-medium.break-words')?.textContent?.trim() || '',
      canonical: document.querySelector('link[rel="canonical"]')?.getAttribute('href') || '',
      navPhotoAlt: document.querySelector('img.global-nav__me-photo')?.getAttribute('alt') || '',
    }));

    const slugFrom = (...values) => {
      for (const value of values) {
        const slug = String(value || '').match(/\/in\/([^/?#]+)/i)?.[1] || '';
        if (slug && !/^(me|edit|overlay|in)$/i.test(slug)) return slug;
      }
      return '';
    };

    // Titles such as "Feed | LinkedIn" or "LinkedIn Login, Sign in" are page
    // chrome, not a person's name.
    const cleanName = (value) => {
      const name = String(value || '').trim();
      if (!name) return '';
      if (/^(feed|linkedin|sign in|log in|join linkedin)\b/i.test(name)) return '';
      if (/linkedin\s*(login|sign in)|sign in\b.*linkedin/i.test(name)) return '';
      return name;
    };

    try {
      await page.goto('https://www.linkedin.com/in/me/', { waitUntil: 'domcontentloaded', timeout: 45000 });
      await new Promise((r) => setTimeout(r, 3000));

      const info = await readPage();
      let memberId = slugFrom(page.url(), info.canonical);
      let name = cleanName(info.h1) || cleanName(String(info.title).split('|')[0]) || cleanName(info.navPhotoAlt);
      let headline = info.headline;

      if (!memberId) {
        // `/in/me/` did not redirect on this layout. `voyager/api/me` answers
        // with the signed-in mini profile and is the most reliable fallback.
        const me = await page.evaluate(async () => {
          try {
            const res = await fetch('https://www.linkedin.com/voyager/api/me', {
              credentials: 'include',
              headers: { accept: 'application/json' },
            });
            if (!res.ok) return null;
            const data = await res.json();
            const mini = data?.miniProfile || data?.data?.miniProfile || {};
            return {
              slug: mini.publicIdentifier || '',
              name: [mini.firstName, mini.lastName].filter(Boolean).join(' '),
            };
          } catch {
            return null;
          }
        }).catch(() => null);
        if (me) {
          memberId = slugFrom(me.slug ? `/in/${me.slug}/` : '') || memberId;
          name = name || me.name || '';
        }
      }

      if (!memberId) {
        // Last resort: the feed's profile links. Only accept a `/in/` link found
        // inside the global nav, never a feed author's link.
        await page.goto('https://www.linkedin.com/feed/', { waitUntil: 'domcontentloaded', timeout: 45000 });
        await new Promise((r) => setTimeout(r, 2000));
        const navSlug = await page.evaluate(() => {
          const scope = document.querySelector('.global-nav, header, #global-nav');
          const link = scope?.querySelector('a[href*="/in/"]');
          return link?.getAttribute('href') || '';
        }).catch(() => '');
        memberId = slugFrom(navSlug);
      }

      if (!memberId && !name) return fallback;
      return {
        memberName: name || 'LinkedIn Member',
        headline: headline || '',
        profileUrl: memberId ? `https://www.linkedin.com/in/${memberId}/` : '',
        memberId: String(memberId || '').toLowerCase(),
      };
    } catch {
      return fallback;
    }
  }

  // ─── Method 2: li_at cookie connect (industry standard) ───

  async connectWithCookie(userId, liAt, { freshLogin = false } = {}) {
    const cookie = String(liAt || '').trim();
    if (!cookie || cookie.length < 40) {
      throw new Error('Invalid li_at cookie. Copy the full li_at value from LinkedIn cookies.');
    }

    const chromePath = getSystemChromePath();
    if (!chromePath || !existsSync(chromePath)) {
      throw new Error('Chrome browser not found on this machine.');
    }

    const sessionDir = this.getSessionDir(userId);
    let browser = null;
    try {
      browser = await launchProfileBrowser({
        headless: true,
        chromePath,
        userDataDir: sessionDir,
        defaultViewport: { width: 1280, height: 800 },
      });

      const page = await browser.newPage();
      await page.setCookie(buildLiAtCookie(cookie));

      await page.goto(LINKEDIN_FEED_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await new Promise((r) => setTimeout(r, 4000));

      let check = await inspectLinkedInPage(page);
      if (check.state === 'unknown') {
        await new Promise((r) => setTimeout(r, 3000));
        check = await inspectLinkedInPage(page);
      }
      if (check.state === 'logged_out' || check.state === 'challenge') {
        throw new Error('li_at cookie rejected by LinkedIn (expired or invalid). Get a fresh cookie and try again.');
      }

      const identity = await this._extractIdentity(page);
      // A session we cannot identify is never stored: it could belong to any
      // LinkedIn account, so the reuse guard could not protect other accounts.
      if (!identity.memberId) {
        throw new Error('Could not verify which LinkedIn account this li_at belongs to. Open linkedin.com, confirm you are signed in to the account you want to connect, then try again.');
      }
      // Same LinkedIn session must not serve a second Hamzooh account. The
      // cookie hash also catches a copied li_at on layouts where the profile id
      // is hard to read.
      const cookieHash = createHash('sha256').update(cookie).digest('hex').slice(0, 16);
      this.assertIdentityNotReused(userId, { ...identity, cookieHash });
      this.saveAccount(userId, {
        connected: true,
        status: 'connected',
        memberName: identity.memberName,
        headline: identity.headline,
        profileUrl: identity.profileUrl,
        memberId: identity.memberId || '',
        cookieHash,
        method: 'li_at',
        connectSource: freshLogin ? 'fresh_login' : 'manual',
        connectedAt: new Date().toISOString(),
        lastVerified: new Date().toISOString(),
      });
      return { status: 'connected', account: this.getAccount(userId) };
    } finally {
      if (browser) {
        try { await browser.close(); } catch {}
      }
    }
  }

  // ─── Verify / Disconnect ──────────────────────────────────

  async verifySession(userId) {
    const account = this.getAccount(userId);
    if (!account.connected) return { connected: false };

    const chromePath = getSystemChromePath();
    if (!chromePath) return { connected: account.connected, verified: false };

    let browser = null;
    try {
      browser = await launchProfileBrowser({
        headless: true,
        chromePath,
        userDataDir: this.getSessionDir(userId),
        defaultViewport: { width: 1280, height: 800 },
      });
      const page = await browser.newPage();
      await page.goto(LINKEDIN_FEED_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await new Promise((r) => setTimeout(r, 3000));
      let check = await inspectLinkedInPage(page);
      if (check.state === 'unknown') {
        await new Promise((r) => setTimeout(r, 2500));
        check = await inspectLinkedInPage(page);
      }
      const stillValid = check.state !== 'logged_out' && check.state !== 'challenge';
      // A challenge is not a logout. LinkedIn keeps the session valid and only
      // asks the person to clear a verification step, so dropping the account to
      // "disconnected" forced a full reconnect that changed nothing. Keep the
      // session and flag it instead.
      const needsChallenge = check.state === 'challenge';
      this.saveAccount(userId, {
        ...account,
        connected: stillValid,
        status: stillValid ? (needsChallenge ? 'requires_login' : 'connected') : 'expired',
        lastVerified: new Date().toISOString(),
      });
      if (!stillValid) this._releaseIdentityOwners(userId);
      return { connected: stillValid, verified: true, state: check.state };
    } catch {
      return { connected: account.connected, verified: false };
    } finally {
      if (browser) {
        try { await browser.close(); } catch {}
      }
    }
  }

  async disconnect(userId) {
    const key = String(userId);
    const flow = this.loginFlows.get(key);
    if (flow && flow.browser) {
      flow.status = 'cancelled';
      try { await flow.browser.close(); } catch {}
      this.loginFlows.delete(key);
    }

    const dir = join(this.sessionsRoot, sanitizeUserId(userId));
    if (existsSync(dir)) {
      try { rmSync(dir, { recursive: true, force: true }); } catch {}
    }

    this._releaseIdentityOwners(userId);
    if (this.activeUserId === userId) {
      this.setActiveUser(null);
    }
    this.saveAccount(userId, { connected: false, status: 'disconnected', disconnectedAt: new Date().toISOString() });
    return { status: 'disconnected' };
  }

  async shutdown() {
    for (const [, flow] of this.loginFlows) {
      if (flow.browser) {
        try { await flow.browser.close(); } catch {}
      }
    }
    this.loginFlows.clear();
  }
}
