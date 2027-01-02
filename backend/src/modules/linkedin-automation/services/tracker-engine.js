import { existsSync, mkdirSync } from 'fs';
import { join } from 'path';
import { EventEmitter } from 'events';
import { launchProfileBrowser, isBrowserAlive } from '../../../shared/services/chrome-profile.js';
import { getSystemChromePath } from '../../../shared/services/chrome-path.js';
import { isLinkedInBlocked, inspectLinkedInPage } from './linkedin-session-guard.js';
import { db } from '../../../shared/services/db.js';
import { sameSiteDomain, siteRootDomain, trustedCompanyDomain } from '../../../shared/services/company-domain.js';
import { readLinkedInCompanyDomains } from './linkedin-company-domains.js';
import { companyPageNameCheck } from '../../../shared/services/company-name.js';
import {
  schoolSlugCandidates,
  parseSchoolIdFromHtml,
  buildAlumniSearchUrls,
  collegeSearchTerms,
  matchesCollege,
  cleanCollegeName,
} from '../../../shared/services/alumni.js';

export class LinkedInTrackerEngine extends EventEmitter {
  constructor(options = {}) {
    super();
    this.options = options;
    this.isRunning = false;
    this.browser = options.existingBrowser || null;
    this.isReusedBrowser = Boolean(options.existingBrowser);
    this.page = null;

    // Per-user LinkedIn session dir when provided, else legacy shared .chrome-data
    this.chromeDataDir = options.sessionDir || join(process.cwd(), '.chrome-data');
    if (!existsSync(this.chromeDataDir)) {
      mkdirSync(this.chromeDataDir, { recursive: true });
    }
  }

  log(message, level = 'info') {
    const timestamp = new Date().toLocaleTimeString('en-IN', { hour12: true });
    this.emit('log', { timestamp, message, level });
  }

  sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async startSync() {
    if (this.isRunning) {
      this.log('⚠️ Status sync is already running in background!', 'warning');
      return;
    }

    this.isRunning = true;
    this.emit('status_change', { status: 'syncing' });
    this.log('🔍 Starting Connection Status Tracker...', 'info');

    // If no existing browser passed, launch a background Chrome instance with main session dir
    if (!this.browser) {
      const chromePath = this.options.chromePath || getSystemChromePath();

      if (!chromePath || !existsSync(chromePath)) {
        this.log(`❌ Could not locate Chrome browser at path: ${chromePath || 'Not found'}`, 'error');
        this.isRunning = false;
        this.emit('status_change', { status: 'idle', error: 'Chrome browser binary not found' });
        return;
      }

      try {
        this.browser = await launchProfileBrowser({
          chromePath,
          userDataDir: this.chromeDataDir,
          headless: true,
          defaultViewport: { width: 1280, height: 800 },
        });
        // The sync may have been stopped while Chrome was starting; never
        // leave an abandoned browser holding the profile lock.
        if (!this.isRunning) {
          try { await this.browser.close(); } catch { }
          this.browser = null;
          return;
        }
      } catch (err) {
        this.log(`❌ Tracker Browser Launch Failed: ${err.message}`, 'error');
        this.isRunning = false;
        this.emit('status_change', { status: 'idle', error: err.message });
        return;
      }
    }

    try {
      // A borrowed campaign browser already has the campaign's own tab. Open a
      // separate tab for tracking instead of hijacking and later closing the
      // campaign's working page.
      const pages = await this.browser.pages();
      this.page = this.isReusedBrowser
        ? await this.browser.newPage()
        : (pages[0] || (await this.browser.newPage()));

      // Verify Login Session. Always probe an authenticated page: LinkedIn
      // serves /login even when the saved session is perfectly valid, so
      // checking that URL logged people out every single sync.
      this.log('🔐 Checking active LinkedIn login session for tracking...', 'info');
      await this.page.goto('https://www.linkedin.com/feed/', { waitUntil: 'domcontentloaded', timeout: 60000 });
      await this.sleep(3000);

      const sessionState = await inspectLinkedInPage(this.page);
      if (sessionState.state === 'logged_out' || sessionState.state === 'challenge') {
        this.log('⚠️ LinkedIn session needs a sign-in. Reconnect LinkedIn on the LinkedIn page, then run the sync again.', 'warning');
        this.emit('status_change', { status: 'requires_login' });
        if (this.page) {
          try { await this.page.close(); } catch { }
        }
        if (!this.isReusedBrowser && this.browser) {
          try { await this.browser.close(); } catch { }
        }
        this.browser = null;
        this.isRunning = false;
        return;
      }

      this.log('✅ Session active! Syncing connection statuses in background...', 'success');
      this.emit('session_ok', { at: new Date().toISOString() });

      const allRecords = db.getAllConnections({ userId: db.currentOwner() });
      if (allRecords.length === 0) {
        this.log('ℹ️ No tracked connections in database yet.', 'info');
        if (this.page) {
          try { await this.page.close(); } catch { }
        }
        if (!this.isReusedBrowser && this.browser) {
          try { await this.browser.close(); } catch { }
        }
        this.browser = null;
        this.isRunning = false;
        this.emit('status_change', { status: 'idle' });
        return;
      }

      // Step 1: Check Sent Invitations Page (Pending list)
      this.log('📥 Step 1/3: Checking Pending Invitations list...', 'info');
      await this.page.goto('https://www.linkedin.com/mynetwork/invites-sent/', { waitUntil: 'domcontentloaded', timeout: 60000 });
      await this.sleep(4000);

      // Deep-scroll to load ALL sent invitation cards (lazy-loaded list)
      const pendingCards = await this.page.evaluate(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const seen = new Map();
        const grab = () => {
          const cards = Array.from(document.querySelectorAll(
            '.invitation-card, .mn-invitation-card, li.invitation-card, div.artdeco-card'
          ));
          cards.forEach((card) => {
            const link = card.querySelector('a[href*="/in/"]');
            const nameEl = card.querySelector('.invitation-card__title, .artdeco-entity-lockup__title, .mn-invitation-card__title');
            if (!link && !nameEl) return;
            const name = nameEl ? nameEl.textContent.trim().toLowerCase() : '';
            const url = link ? link.href.split('?')[0].replace(/\/$/, '').toLowerCase() : '';
            const key = url || name;
            if (!key || seen.has(key)) return;
            seen.set(key, { url, name });
          });
          // Fallback: classname-agnostic walk over /in/ anchors
          if (seen.size === 0) {
            document.querySelectorAll('main a[href*="/in/"], a[href*="/in/"]').forEach((a) => {
              const href = a.href ? a.href.split('?')[0].replace(/\/$/, '').toLowerCase() : '';
              if (!href || seen.has(href)) return;
              const card = a.closest('li') || a.closest('div.invitation-card') || a.closest('div[data-view-name]') || (a.parentElement && a.parentElement.parentElement);
              if (!card) return;
              const titleEl = card.querySelector('.artdeco-entity-lockup__title, [class*="lockup__title"]');
              const img = card.querySelector('img[alt]');
              let name = titleEl ? titleEl.textContent.trim().toLowerCase() : (img ? img.alt.trim().toLowerCase() : '');
              if (!name) name = (card.innerText || '').split('\n')[0].trim().toLowerCase();
              if (!name || name.length > 80) return;
              seen.set(href, { url: href, name });
            });
          }
        };
        grab();
        let stagnant = 0;
        let rounds = 0;
        while (stagnant < 4 && rounds < 40) {
          window.scrollBy(0, 1200);
          await sleep(800);
          rounds++;
          const before = seen.size;
          grab();
          if (seen.size === before) stagnant++;
          else stagnant = 0;
        }
        return Array.from(seen.values());
      });

      this.log(`📋 Found ${pendingCards.length} active pending invitation cards on LinkedIn.`, 'info');

      // Step 2: Check Connections Page (Accepted 1st-degree list)
      this.log('🤝 Step 2/3: Checking 1st-Degree Accepted Connections list...', 'info');
      await this.page.goto('https://www.linkedin.com/mynetwork/invite-connect/connections/', { waitUntil: 'domcontentloaded', timeout: 60000 });
      await this.sleep(4000);

      // Deep-scroll to load ALL 1st-degree connections (the list lazy-loads —
      // without this only the first ~10 are visible and matching fails)
      const acceptedList = await this.page.evaluate(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const seen = new Map();
        const grab = () => {
          // Classic selectors first
          const items = Array.from(document.querySelectorAll('.mn-connection-card, li.mn-connection-card, a.mn-connection-card__link'));
          items.forEach((item) => {
            const link = item.querySelector('a[href*="/in/"]') || (item.tagName === 'A' ? item : null);
            const nameEl = item.querySelector('.mn-connection-card__name, .mn-connection-card__details span');
            if (!link && !nameEl) return;
            const url = link ? link.href.split('?')[0].replace(/\/$/, '').toLowerCase() : '';
            const name = nameEl ? nameEl.textContent.trim().toLowerCase() : '';
            const key = url || name;
            if (!key || seen.has(key)) return;
            seen.set(key, { url, name });
          });
          // Fallback: classname-agnostic walk (avatar alt text carries the name)
          if (seen.size === 0) {
            document.querySelectorAll('main a[href*="/in/"], a[href*="/in/"]').forEach((a) => {
              const href = a.href ? a.href.split('?')[0].replace(/\/$/, '').toLowerCase() : '';
              if (!href || seen.has(href)) return;
              const card = a.closest('li') || a.closest('[class*="connection-card"]') || (a.parentElement && a.parentElement.parentElement);
              if (!card) return;
              const nameEl = card.querySelector('.mn-connection-card__name, [class*="connection-card__name"], [class*="lockup__title"]');
              const img = card.querySelector('img[alt]');
              let name = nameEl ? nameEl.textContent.trim().toLowerCase() : (img ? img.alt.trim().toLowerCase() : '');
              if (!name) name = (a.getAttribute('aria-label') || '').trim().toLowerCase();
              if (!name) name = (card.innerText || '').split('\n')[0].trim().toLowerCase();
              if (!name || name.length > 80) return;
              seen.set(href, { url: href, name });
            });
          }
        };
        grab();
        let stagnant = 0;
        let rounds = 0;
        while (stagnant < 5 && rounds < 80) {
          window.scrollBy(0, 1200);
          await sleep(800);
          rounds++;
          const before = seen.size;
          grab();
          if (seen.size === before) stagnant++;
          else stagnant = 0;
        }
        return Array.from(seen.values());
      });

      this.log(`✅ Loaded ${acceptedList.length} 1st-degree connections from LinkedIn.`, 'info');

      // Step 3: Check LinkedIn Messaging for Read Receipts (Seen) and Replies
      this.log('💬 Step 3/3: Checking LinkedIn Inbox for Read Receipts (Seen) & Replies...', 'info');
      await this.page.goto('https://www.linkedin.com/messaging/', { waitUntil: 'domcontentloaded', timeout: 60000 });
      await this.sleep(4000);

      // Deep-scroll the messaging thread list (its own scroll container —
      // window scrolling doesn't reach older threads)
      const chatThreads = await this.page.evaluate(async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const seen = new Map();

        let scrollEl = null;
        let node = document.querySelector('[class*="conversations-list"]');
        while (node) {
          const st = getComputedStyle(node);
          if ((st.overflowY === 'auto' || st.overflowY === 'scroll') && node.scrollHeight > node.clientHeight + 50) {
            scrollEl = node;
            break;
          }
          node = node.parentElement;
        }

        const grab = () => {
          document.querySelectorAll(
            'li.msg-conversation-listitem, .msg-conversation-card, [class*="msg-conversations-container__convo-item"]'
          ).forEach((item, index) => {
            const nameEl = item.querySelector('[class*="participant-names"], [class*="participant"]');
            if (!nameEl) return;
            let name = nameEl.textContent.replace(/\s+/g, ' ').trim();
            name = name.replace(/\s+and\s+you.*$/i, '').trim().toLowerCase();
            if (!name || name.length > 100 || seen.has(name)) return;
            const snippetEl = item.querySelector('[class*="snippet"]');
            const snippet = snippetEl ? snippetEl.textContent.replace(/\s+/g, ' ').trim() : '';
            seen.set(name, {
              index,
              name,
              snippet,
              isUnread: /unread/i.test(item.className || ''),
            });
          });
          // Fallback: walk thread links (older layouts)
          if (seen.size === 0) {
            document.querySelectorAll('a[href*="/messaging/thread/"]').forEach((a, index) => {
              const li = a.closest('li') || a.closest('[class*="msg-conversation"]') || a;
              const text = (li.innerText || '').replace(/\s+/g, ' ').trim();
              const nameEl = li.querySelector('[class*="participant"]');
              const img = li.querySelector('img[alt]');
              let name = '';
              if (nameEl && nameEl.textContent.trim()) {
                name = nameEl.textContent.replace(/\s+/g, ' ').trim();
              } else if (img && img.alt && img.alt.trim()) {
                name = img.alt.replace(/\s+/g, ' ').trim();
              } else {
                name = text.split(' · ')[0].split('  ')[0].trim();
              }
              name = name.replace(/\s+and\s+you.*$/i, '').trim().toLowerCase();
              if (!name || name.length > 100 || seen.has(name)) return;
              const snippetEl = li.querySelector('[class*="snippet"]');
              const snippet = snippetEl ? snippetEl.textContent.replace(/\s+/g, ' ').trim() : text.slice(0, 200);
              seen.set(name, {
                index,
                name,
                snippet,
                isUnread: /\bunread\b/i.test(li.className || ''),
              });
            });
          }
        };

        grab();
        let stagnant = 0;
        let rounds = 0;
        while (stagnant < 5 && rounds < 60) {
          if (scrollEl) scrollEl.scrollTop += scrollEl.clientHeight * 0.9;
          else window.scrollBy(0, 800);
          await sleep(700);
          rounds++;
          const before = seen.size;
          grab();
          if (seen.size === before) stagnant++;
          else stagnant = 0;
        }
        return Array.from(seen.values());
      });

      this.log(`💬 Loaded ${chatThreads.length} message threads from inbox.`, 'info');

      // Strict & Accurate Status Evaluation per Database Record
      let updatedCount = 0;
      let threadOpens = 0;
      for (const record of allRecords) {
        const recordUrl = (record.profileUrl || record.url || '').split('?')[0].replace(/\/$/, '').toLowerCase();
        const recordName = (record.name || '').toLowerCase().trim();

        const isAccepted = acceptedList.some((a) => {
          if (recordUrl && a.url && a.url.includes(recordUrl)) return true;
          if (recordName && a.name && (a.name.includes(recordName) || recordName.includes(a.name))) return true;
          return false;
        });

        const isPending = pendingCards.some((p) => {
          if (recordUrl && p.url && p.url.includes(recordUrl)) return true;
          if (recordName && p.name && (p.name.includes(recordName) || recordName.includes(p.name))) return true;
          return false;
        });

        const chatThread = chatThreads.find((t) => {
          if (!recordName || !t.name) return false;
          return t.name.includes(recordName) || recordName.includes(t.name);
        });

        let newStatus = 'pending';
        let replySnippet = record.replyText || '';

        if (chatThread) {
          // Deep thread inspection: open the thread with a REAL mouse click
          // (synthetic .click() does not navigate the SPA) and scan the
          // message history for messages authored by the contact
          let threadReply = null;
          if (threadOpens < 12) {
            try {
              threadOpens++;
              const marked = await this.page.evaluate(async (threadName) => {
                const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
                const norm = (s) => (s || '').toLowerCase().replace(/\s+/g, ' ').trim();
                const cn = norm(threadName);
                document.querySelectorAll('[data-tracker-target]').forEach((el) => el.removeAttribute('data-tracker-target'));

                let scrollEl = null;
                let node = document.querySelector('[class*="conversations-list"]');
                while (node) {
                  const st = getComputedStyle(node);
                  if ((st.overflowY === 'auto' || st.overflowY === 'scroll') && node.scrollHeight > node.clientHeight + 50) {
                    scrollEl = node;
                    break;
                  }
                  node = node.parentElement;
                }

                const findEl = () => {
                  const items = Array.from(document.querySelectorAll('[class*="participant-names"]'));
                  return items.find((n) => {
                    const t = norm(n.textContent);
                    return t && (t.includes(cn) || cn.includes(t));
                  });
                };

                let el = findEl();
                if (!el && scrollEl) {
                  let stagnant = 0;
                  let rounds = 0;
                  while (!el && stagnant < 3 && rounds < 40) {
                    scrollEl.scrollTop += scrollEl.clientHeight * 0.9;
                    await sleep(600);
                    rounds++;
                    const before = document.querySelectorAll('[class*="participant-names"]').length;
                    el = findEl();
                    if (!el && document.querySelectorAll('[class*="participant-names"]').length === before) stagnant++;
                    else if (!el) stagnant = 0;
                  }
                }
                if (!el) return false;
                el.setAttribute('data-tracker-target', '1');
                return true;
              }, record.name);

              if (marked) {
                const beforeSig = await this.page.evaluate(() => {
                  const bodies = document.querySelectorAll('[class*="event-listitem__body"]');
                  return bodies.length + ':' + (bodies.length ? bodies[bodies.length - 1].textContent.trim().slice(0, 50) : '');
                });
                const handle = await this.page.$('[data-tracker-target="1"]');
                if (handle) {
                  await handle.click();
                  for (let i = 0; i < 6; i++) {
                    await this.sleep(1000);
                    const sig = await this.page.evaluate(() => {
                      const bodies = document.querySelectorAll('[class*="event-listitem__body"]');
                      return bodies.length + ':' + (bodies.length ? bodies[bodies.length - 1].textContent.trim().slice(0, 50) : '');
                    }).catch(() => 'err');
                    if (sig !== beforeSig) break;
                  }
                  await this.sleep(1000);

                  threadReply = await this.page.evaluate((contactName) => {
                    const norm = (s) => (s || '').toLowerCase().replace(/\s+/g, ' ').trim();
                    const cn = norm(contactName);
                    const cnTokens = cn.split(' ').filter((w) => w.length > 1);
                    const lastToken = cnTokens[cnTokens.length - 1];
                    let theirLast = null;
                    let lastAuthor = '';
                    document.querySelectorAll('[class*="event-listitem__body"]').forEach((b) => {
                      const eventLi = b.closest('li[class*="message-list__event"]') || b.closest('li') || b.parentElement;
                      const liText = norm(eventLi ? eventLi.innerText : '');
                      if (liText.includes('sent the following messages')) {
                        const markerName = liText.split('sent the following')[0].trim();
                        if (markerName && markerName.length > 2 && markerName.length < 60) lastAuthor = markerName;
                      }
                      const nameEl = eventLi ? eventLi.querySelector('[class*="group__name"]') : null;
                      if (nameEl && nameEl.textContent.trim()) lastAuthor = norm(nameEl.textContent);
                      const authorIsContact = lastAuthor && (
                        lastAuthor === cn || lastAuthor.includes(cn) || cn.includes(lastAuthor) ||
                        (cnTokens.length >= 2 && lastAuthor.split(' ').filter((w) => w.length > 1).length >= 2 &&
                          lastAuthor.split(' ')[0] === cnTokens[0] && lastAuthor.split(' ').slice(-1)[0] === lastToken)
                      );
                      if (authorIsContact) {
                        const txt = b.textContent.trim();
                        if (txt && txt.length > 1 && !/^you\b/i.test(norm(txt))) theirLast = txt.slice(0, 300);
                      }
                    });
                    return theirLast;
                  }, record.name);
                }
              }
            } catch (e) {
              // Ignore scan errors — snippet-based status still applies
            }
          }

          const hadValidReply = record.status === 'replied'
            && Boolean(String(record.replyText || '').trim())
            && !/^you(?:\s*:|\s+sent\b|\s+reacted\b)/i.test(String(record.replyText || '').trim());

          if (threadReply && !/^you(?:\s*:|\s+sent\b|\s+reacted\b)/i.test(String(threadReply).trim())) {
            newStatus = 'replied';
            replySnippet = threadReply;
          } else {
            const snippetLower = (chatThread.snippet || '').trim().toLowerCase();
            const isFromYou = /^you(?:\s*:|\s+sent\b|\s+reacted\b)/i.test(snippetLower);
            const isSentNoteSnippet = snippetLower.includes("i'm a 2027") || snippetLower.includes('love to connect')
              || (record.note && snippetLower && record.note.toLowerCase().includes(snippetLower.slice(0, 40)));
            if (chatThread.snippet && !isSentNoteSnippet && !isFromYou) {
              newStatus = 'replied';
              replySnippet = chatThread.snippet;
            } else {
              // If already marked replied with a real reply, keep replied status;
              // otherwise fix any false positive (like "You sent 2 attachments") to seen.
              newStatus = hadValidReply ? 'replied' : 'seen';
              if (!hadValidReply && record.status === 'replied') {
                replySnippet = '';
              }
            }
          }
        } else if (isAccepted) {
          const hadValidReply = record.status === 'replied'
            && !/^you(?:\s*:|\s+sent\b|\s+reacted\b)/i.test(String(record.replyText || '').trim());
          newStatus = hadValidReply ? 'replied' : 'accepted';
        } else if (isPending) {
          const hadValidReply = record.status === 'replied'
            && !/^you(?:\s*:|\s+sent\b|\s+reacted\b)/i.test(String(record.replyText || '').trim());
          newStatus = hadValidReply ? 'replied' : 'pending';
        } else {
          const hadValidReply = record.status === 'replied'
            && !/^you(?:\s*:|\s+sent\b|\s+reacted\b)/i.test(String(record.replyText || '').trim());
          newStatus = hadValidReply ? 'replied' : 'pending';
        }

        const clearingFalseReply = record.status === 'replied' && newStatus !== 'replied';
        if (record.status !== newStatus || clearingFalseReply || (replySnippet && record.replyText !== replySnippet)) {
          db.updateConnectionStatus(
            record.id,
            newStatus,
            clearingFalseReply ? { replyText: '' } : (replySnippet ? { replyText: replySnippet } : {}),
            // Only this account's own record is changed.
            db.currentOwner(),
          );
          if (newStatus === 'accepted') {
            this.log(`🎉 Confirmed Accepted Connection: ${record.name} (${record.company})`, 'success');
          } else if (newStatus === 'seen') {
            this.log(`👁️ Read Receipt (Seen): ${record.name} opened message thread`, 'info');
          } else if (newStatus === 'replied') {
            this.log(`💬 Reply Received from ${record.name}: "${replySnippet.substring(0, 45)}..."`, 'success');
          } else {
            this.log(`⏳ Invitation Status: ${record.name} is Pending`, 'info');
          }
          updatedCount++;
        }
      }

      this.log(`🎉 Background Sync Completed! Updated ${updatedCount} records based on actual LinkedIn data.`, 'success');

      // Signal completion before any browser cleanup: a slow or stuck close must
      // never leave the dashboard showing "Syncing" forever.
      this.isRunning = false;
      this.emit('status_change', { status: this.isReusedBrowser ? 'running' : 'completed_sync' });

      // Clean up tracking page
      if (this.page) {
        try { await this.page.close(); } catch { }
        this.page = null;
      }

      // Close browser ONLY if it was created by tracker (not reused from active campaign)
      if (!this.isReusedBrowser && this.browser) {
        try { await this.browser.close(); } catch { }
        this.browser = null;
      }
    } catch (err) {
      this.log(`⚠️ Status Sync Error: ${err.message}`, 'warning');
      this.isRunning = false;
      this.emit('status_change', { status: this.isReusedBrowser ? 'running' : 'idle', error: err.message });
      if (this.page) {
        try { await this.page.close(); } catch { }
        this.page = null;
      }
      if (!this.isReusedBrowser && this.browser) {
        try { await this.browser.close(); } catch { }
        this.browser = null;
      }
    }
  }

  async stop() {
    this.isRunning = false;
    if (this.page) {
      try { await this.page.close(); } catch { }
      this.page = null;
    }
    if (!this.isReusedBrowser && this.browser) {
      try { await this.browser.close(); } catch { }
      this.browser = null;
    }
    this.emit('status_change', { status: 'idle' });
  }
}

// â”€â”€â”€ Shared page-side scraping script (robust across LinkedIn redesigns) â”€â”€â”€
// Strategy 1: JSON-LD embedded by LinkedIn search pages (stable structure).
// Strategy 2: classname-agnostic DOM walk over /in/ profile anchors.
export const PEOPLE_SCRAPE_SCRIPT = `(() => {
  const out = new Map();
  // If LinkedIn explicitly reports zero results, return [] immediately so we
  // never scrape sidebar widgets, messaging overlays, or unrelated profiles.
  const mainText = (document.querySelector('main')?.innerText || document.body?.innerText || '').toLowerCase();
  if (mainText.includes('no results found') || document.querySelector('.search-reusable-search-no-results, .artdeco-empty-state')) {
    return [];
  }
  // Canonical public profile URL (query + trailing slash stripped).
  // NOTE: do NOT strip the numeric-ID suffix (e.g. devam-ghose-952482131 ->
  // devam-ghose): LinkedIn does NOT redirect every base slug; unowned short
  // slugs 404. The UI hides the URL anyway (name is the link text).
  const shortUrl = (u) => String(u || '').split('?')[0].replace(/\\/$/, '');

  const normalizeName = (value) => {
    let name = String(value || '')
      .replace(/[\\u2018\\u2019\\u02bc]/g, "'")
      .replace(/\\s+/g, ' ')
      .trim();
    name = name
      .replace(/\\s*[\\u2022\\u00b7|].*$/, '')
      .replace(/^view\\s+/i, '')
      .replace(/'s\\s+profile\\s*$/i, '')
      .replace(/\\s+profile\\s*$/i, '')
      .replace(/\\s+is open to work\\s*$/i, '')
      .trim();
    return name;
  };
  const acceptableName = (name) => Boolean(
    name
    && name.length <= 80
    && !/linkedin member/i.test(name)
    && !/mutual connections?\\b|are mutual/i.test(name)
  );
  const merge = (url, patch) => {
    const key = shortUrl(url);
    if (!key || !key.includes('/in/')) return;
    const prev = out.get(key) || {
      name: '',
      url: key,
      headline: '',
      currentEmployer: '',
      employeeEvidence: '',
      location: '',
    };
    const next = { ...prev };
    const name = normalizeName(patch.name);
    if (acceptableName(name)) next.name = name;
    if (patch.headline && !next.headline) next.headline = String(patch.headline).replace(/\\s+/g, ' ').trim();
    if (patch.currentEmployer && !next.currentEmployer) next.currentEmployer = String(patch.currentEmployer).replace(/\\s+/g, ' ').trim();
    if (patch.employeeEvidence && !next.employeeEvidence) next.employeeEvidence = String(patch.employeeEvidence).replace(/\\s+/g, ' ').trim();
    if (patch.location && !next.location) next.location = String(patch.location).replace(/\\s+/g, ' ').trim();
    if (acceptableName(next.name)) out.set(key, next);
  };

  // Strategy 1: JSON-LD embedded by LinkedIn search pages.
  document.querySelectorAll('script[type="application/ld+json"]').forEach((s) => {
    let ld;
    try { ld = JSON.parse(s.textContent); } catch { return; }
    const roots = [ld, ...((ld && ld['@graph']) || [])];
    for (const g of roots) {
      if (!g) continue;
      const raw = g.itemListElement !== undefined ? g.itemListElement : (g.item ? [g] : []);
      const arr = Array.isArray(raw) ? raw : [raw];
      for (const it of arr) {
        const p = (it && it.item) || it;
        if (!p || !p.url) continue;
        const types = Array.isArray(p['@type']) ? p['@type'] : [p['@type']];
        if (p['@type'] && !types.includes('Person')) continue;
        const url = shortUrl(p.url);
        if (!url.includes('/in/')) continue;
        merge(url, {
          name: p.name || '',
          headline: p.jobTitle || '',
          currentEmployer: '',
          employeeEvidence: '',
          location: p.address ? (p.address.addressLocality || p.address.addressRegion || '') : '',
        });
      }
    }
  });

  // Strategy 2: classname-agnostic DOM walk over /in/ profile anchors. Always
  // merge these too: search pages can include JSON-LD for only some cards (or
  // omit headline/current employer), and older pages have no JSON-LD at all.
  const anchors = document.querySelectorAll('main ul li a[href*="/in/"], main [data-view-name="search-entity-result-universal-template"] a[href*="/in/"], main .entity-result a[href*="/in/"], main [role="listitem"] a[href*="/in/"]');
  anchors.forEach((a) => {
    const href = shortUrl(a.href || a.getAttribute('href') || '');
    if (!href || !href.includes('/in/')) return;
    const card = a.closest('li') || a.closest('div.entity-result') || a.closest('div[data-view-name]') || (a.parentElement && a.parentElement.parentElement);
    if (!card) return;
    let name = normalizeName(a.getAttribute('aria-label') || '');
    if (!acceptableName(name)) {
      const span = a.querySelector('span[aria-hidden="true"]');
      name = normalizeName(span ? span.textContent : '');
    }
    if (!acceptableName(name)) {
      const img = card.querySelector('img[alt]');
      name = normalizeName(img ? img.alt : '');
    }
    if (!acceptableName(name)) {
      name = normalizeName((card.innerText || '').split('\\n')[0]);
    }
    if (!acceptableName(name)) return;

    const lines = (card.innerText || '').split('\\n').map((l) => l.replace(/\\s+/g, ' ').trim()).filter(Boolean);
    let headline = '';
    let currentEmployer = '';
    let employeeEvidence = '';
    let location = '';
    for (const l of lines) {
      const currentMatch = l.match(/^current:\\s*(.+)$/i);
      if (currentMatch) {
        currentEmployer = currentMatch[1].trim();
        employeeEvidence = l;
        continue;
      }
      if (l === name || l.length <= 3 || l.length >= 160) continue;
      if (/^(message|view|connect|follow|past:|education)/i.test(l) || /mutual connection/i.test(l)) continue;
      if (!headline && (l.includes(' at ') || l.includes('|') || /engineer|manager|developer|designer|analyst|scientist|consultant|intern|associate|director|lead|recruiter|architect|founder|specialist|administrator|executive/i.test(l))) {
        headline = l;
        if (/\\b(?:at|@)\\s+|\\bcurrent\\s*:/i.test(l)) employeeEvidence = l;
        continue;
      }
      if (headline && !location && /,|india|bengaluru|hyderabad|mumbai|delhi|pune|chennai/i.test(l) && !/ at /.test(l)) {
        location = l;
        break;
      }
    }
    merge(href, { name, headline, currentEmployer, employeeEvidence, location });
  });

  return Array.from(out.values()).filter((item) => acceptableName(item.name));
})()`;

const KNOWN_COMPANY_IDS = {
  'google': '1441',
  'alphabet': '1441',
  'microsoft': '1035',
  'msft': '1035',
  'amazon': '1586',
  'aws': '1586',
  'apple': '16247',
  'meta': '10667',
  'facebook': '10667',
  'netflix': '165158',
  'uber': '1815218',
  'stripe': '2097782',
  'linkedin': '1337',
  'salesforce': '3185',
  'adobe': '1480',
  'oracle': '1028',
  'ibm': '1009',
  'intel': '1053',
  'cisco': '1063',
  'nvidia': '3608',
  'goldman sachs': '1382',
  'jpmorgan': '1068',
  'jpmorgan chase': '1068',
};

const COMPANY_ALIASES = {
  'google': ['google', 'alphabet', 'google llc', 'google india', 'google inc', 'google cloud', 'youtube'],
  'alphabet': ['google', 'alphabet', 'google llc', 'google india', 'google inc'],
  'meta': ['meta', 'facebook', 'instagram', 'whatsapp'],
  'facebook': ['meta', 'facebook', 'instagram', 'whatsapp'],
  'microsoft': ['microsoft', 'msft', 'microsoft corporation', 'microsoft india'],
  'msft': ['microsoft', 'msft', 'microsoft corporation', 'microsoft india'],
  'amazon': ['amazon', 'aws', 'amazon web services', 'amazon development center'],
  'aws': ['amazon', 'aws', 'amazon web services'],
  'apple': ['apple', 'apple inc'],
};

function normalizeCompanyName(value) {
  return String(value || '').toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/\b(incorporated|inc|corporation|corp|company|co|limited|ltd|llc|plc|pvt|private|technologies|technology|india|global|services|solutions)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function companyNameMatches(candidate, target) {
  const left = normalizeCompanyName(candidate);
  const right = normalizeCompanyName(target);
  if (!left || !right) return false;
  if (left === right) return true;
  if (COMPANY_ALIASES[right]?.some((a) => normalizeCompanyName(a) === left)) return true;
  if (COMPANY_ALIASES[left]?.some((a) => normalizeCompanyName(a) === right)) return true;
  return (left.length >= 4 && right.length >= 4 && (left.includes(right) || right.includes(left)));
}

// Website domains listed on a LinkedIn company /about/ page. The site can be a
// "Visit website" button, a link whose text is the domain, plain text in a
// details row, a LinkedIn redirect link, or a URL in the page's embedded JSON.
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function companyPageWebsiteDomains(page, { all = false } = {}) {
  return readLinkedInCompanyDomains(page, { all });
}

/** Resolve a page read within `ms`; a frozen LinkedIn tab must never hang a campaign. */
async function settleWithin(promise, ms, fallback = null) {
  let timer = null;
  try {
    return await Promise.race([
      Promise.resolve(promise).catch(() => fallback),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(fallback), Math.max(1, Number(ms) || 1));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const TRANSIENT_NAVIGATION_ERROR = /Navigation timeout|TimeoutError|ERR_TIMED_OUT|ERR_CONNECTION_(?:RESET|ABORTED|CLOSED|REFUSED)|ERR_NETWORK_CHANGED|ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|ERR_EMPTY_RESPONSE|detached frame|execution context was destroyed|target closed|page has been closed|session closed|connection closed|protocol error/i;

const DEFAULT_NAVIGATION_TIMEOUT_MS = 20000;

export function isTransientNavigationError(error) {
  return error?.transient === true
    || TRANSIENT_NAVIGATION_ERROR.test(String(error?.message || error || ''));
}

function stoppedNavigationError() {
  const error = new Error('Stopped by user.');
  error.stopped = true;
  return error;
}

/**
 * Navigate a LinkedIn tab with a bounded timeout and a retry for transient
 * network/navigation stalls. A single `page.goto` timeout used to escape the
 * search as "Navigation timeout of 35000 ms exceeded" and park the campaign.
 * When the document reached the requested URL but a tracker kept loading, stop
 * that pending load and continue instead of failing the whole run.
 */
export async function navigateLinkedInPage(page, url, {
  shouldStop = null,
  report = null,
  label = 'LinkedIn page',
  timeoutMs = DEFAULT_NAVIGATION_TIMEOUT_MS,
  attempts = 2,
  retryDelayMs = 1000,
} = {}) {
  if (!page || typeof page.goto !== 'function') {
    throw new Error('No browser tab is available for navigation.');
  }
  const stopped = () => {
    try { return typeof shouldStop === 'function' && Boolean(shouldStop()); } catch { return false; }
  };
  const progress = (message) => {
    if (typeof report !== 'function' || !message) return;
    try { report(message); } catch { /* progress is best-effort */ }
  };
  const maxAttempts = Math.max(1, Number(attempts) || 1);
  const navTimeout = Math.max(1000, Number(timeoutMs) || DEFAULT_NAVIGATION_TIMEOUT_MS);
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (stopped()) throw stoppedNavigationError();
    try {
      return await page.goto(url, { waitUntil: 'domcontentloaded', timeout: navTimeout });
    } catch (err) {
      lastError = err;
      if (stopped()) throw stoppedNavigationError();
      const detail = String(err?.message || err || '');
      if (!isTransientNavigationError(err) || attempt >= maxAttempts) break;
      if (/timeout|timed out/i.test(detail)) {
        await settleWithin(
          page.evaluate(() => { try { window.stop(); } catch { /* ignore */ } }),
          1500,
          null,
        );
        const state = await settleWithin(
          page.evaluate(() => ({
            href: String(location.href || ''),
            ready: String(document.readyState || ''),
            hasMain: Boolean(document.querySelector('main, [role="dialog"]')),
          })).catch(() => null),
          2000,
          null,
        );
        try {
          const wanted = new URL(url);
          const current = new URL(String(state?.href || ''));
          // A sign-in wall is a valid final destination: stop waiting for it
          // and let the caller report the expired LinkedIn session.
          if (/\/login|\/authwall|\/signin|\/checkpoint|\/challenge|\/uas\/login/i.test(current.pathname)) {
            progress(`${label} opened the LinkedIn sign-in page.`);
            return null;
          }
          const wantedPage = wanted.searchParams.get('page') || '1';
          const currentPage = current.searchParams.get('page') || '1';
          const cleanPath = (value) => String(value || '').replace(/\/+$/, '') || '/';
          if (
            current.hostname === wanted.hostname
            && cleanPath(current.pathname) === cleanPath(wanted.pathname)
            && wantedPage === currentPage
            && state?.ready !== 'loading'
            && state?.hasMain
          ) {
            progress(`${label} loaded slowly; continuing with the visible page.`);
            return null;
          }
        } catch { /* not a usable target page; retry below */ }
      }
      progress(`${label} is slow to load; retrying (${attempt + 1}/${maxAttempts})…`);
      await sleep(retryDelayMs * attempt);
    }
  }
  const rawDetail = String(lastError?.message || lastError || '');
  const timedOut = /timeout|timed out/i.test(rawDetail);
  const message = timedOut
    ? `${label} took too long to load after ${maxAttempts} attempts. Check the internet connection, then resume the campaign.`
    : `${label} could not be opened after ${maxAttempts} attempts. Check the internet connection, then resume the campaign.`;
  const wrapped = new Error(message);
  wrapped.cause = lastError;
  wrapped.transient = isTransientNavigationError(lastError);
  wrapped.code = 'LINKEDIN_NAVIGATION_FAILED';
  throw wrapped;
}

/**
 * Likely LinkedIn company slugs for a name/website, tried before directory
 * search. The website's brand root (jobsearch.harman.com → harman) is used,
 * never the careers subdomain label. Common suffixes such as "-international"
 * cover pages like linkedin.com/company/harman-international.
 */
export function companySlugCandidates(companyName, companyDomain) {
  const out = [];
  const push = (value) => {
    const slug = String(value || '').toLowerCase().trim()
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').replace(/-{2,}/g, '-');
    if (slug && slug.length >= 2 && !out.includes(slug)) out.push(slug);
  };
  const rawWords = String(companyName || '').toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  const legal = new Set(['incorporated', 'inc', 'corporation', 'corp', 'company', 'co', 'limited', 'ltd', 'llc', 'plc', 'pvt', 'private']);
  const cleanWords = rawWords.filter((word) => !legal.has(word));
  const brand = siteRootDomain(companyDomain).split('.')[0] || '';
  // Put the employer's website brand slug FIRST (e.g. jll.com -> "jll",
  // jobsearch.harman.com -> "harman", micron.com -> "micron") so long legal
  // entity names like "Jones Lang LaSalle Property Consultants (India) Pvt Ltd"
  // never push the real slug past the top-3 fast probe cap.
  if (brand) push(brand);
  push(cleanWords.join('-'));
  push(normalizeCompanyName(companyName));
  if (cleanWords.length > 3) push(cleanWords.slice(0, 3).join('-'));
  // A one-word tenant ("Inheritx") often uses a descriptive LinkedIn slug.
  if (cleanWords.length === 1) {
    const t = cleanWords[0];
    push(`${t}-solutions`);
    push(`${t}-solutions-pvt-ltd`);
    push(`${t}-solutions-private-limited`);
    push(`${t}-technologies`);
    push(`${t}-software`);
  } else if (cleanWords.length >= 2) {
    push(`${cleanWords.join('-')}-solutions`);
    push(`${cleanWords.join('-')}-pvt-ltd`);
  }
  if (brand && brand !== cleanWords.join('-')) {
    push(`${brand}-solutions`);
    push(`${brand}-solutions-pvt-ltd`);
  }
  const first = cleanWords[0] && cleanWords[0].length >= 2 ? cleanWords[0] : brand;
  if (first) {
    push(`${first}-international`);
    push(`${first}-global`);
    push(`${first}-group`);
    push(`${first}-india`);
  }
  return out.slice(0, 10);
}

export async function resolveLinkedInCompanyId(page, companyName, {
  companyDomain = '',
  onProgress = null,
  onOutcome = null,
  shouldStop = null,
  timeoutMs = 60000,
} = {}) {
  const rawWantedDomain = String(companyDomain || '').trim().toLowerCase();
  // Only a domain that looks like the employer's own site may reject a
  // name-matched page. An outside job-board host must not block the company.
  const wantedDomain = trustedCompanyDomain(rawWantedDomain, companyName);
  if (rawWantedDomain && !wantedDomain) {
    console.warn(`[RAG Live Search] Ignoring website "${rawWantedDomain}" for "${companyName}" — it does not look like the company's own domain.`);
  }
  const companyPageSlugFromUrl = (value) => {
    const match = String(value || '').match(/\/company\/([^/?#]+)/i);
    if (!match) return '';
    let slug = match[1];
    try { slug = decodeURIComponent(slug); } catch { /* keep raw */ }
    slug = slug.toLowerCase().trim();
    return /^[a-z0-9][a-z0-9-]*$/.test(slug) ? slug : '';
  };
  const finish = (id, extra = {}) => {
    const slug = String(extra.slug || '').trim().toLowerCase();
    const outcome = {
      id: String(id || ''),
      slug,
      linkedinCompanyUrl: slug ? `https://www.linkedin.com/company/${slug}/` : '',
      websiteConfirmed: Boolean(extra.websiteConfirmed),
      mismatch: Boolean(extra.mismatch),
    };
    try {
      if (typeof onOutcome === 'function') onOutcome(outcome);
    } catch { /* outcome reporting is best-effort */ }
    return outcome.id;
  };
  const report = (message) => {
    if (typeof onProgress !== 'function' || !message) return;
    try { onProgress(message); } catch { /* progress is best-effort */ }
  };
  const stopped = () => {
    try { return typeof shouldStop === 'function' && Boolean(shouldStop()); } catch { return false; }
  };
  const budget = Math.max(1000, Number(timeoutMs) || 60000);
  const deadline = Date.now() + budget;
  const remaining = (cap = 30000) => Math.max(250, Math.min(cap, deadline - Date.now()));
  const expired = () => Date.now() >= deadline;
  const normKey = normalizeCompanyName(companyName);
  if (KNOWN_COMPANY_IDS[normKey]) return finish(KNOWN_COMPANY_IDS[normKey], { websiteConfirmed: true });
  for (const [key, id] of Object.entries(KNOWN_COMPANY_IDS)) {
    if (companyNameMatches(normKey, key)) return finish(id, { websiteConfirmed: true });
  }
  const direct = String(companyName || '').match(/linkedin\.com\/company\/(\d+)(?:[/?#]|$)/i);
  if (direct) return finish(direct[1], { websiteConfirmed: true });
  const slug = String(companyName || '').match(/linkedin\.com\/company\/([a-z0-9-]+)(?:[/?#]|$)/i);

  // Read the numeric company id from whatever company page is currently open.
  const readIdRaw = async () => page.evaluate((expectedName) => {
    const norm = (value) => String(value || '').toLowerCase().replace(/&/g, ' and ')
      .replace(/\b(incorporated|inc|corporation|corp|company|co|limited|ltd|llc|plc|pvt|private|technologies|technology)\b/g, ' ')
      .replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
    const expected = norm(expectedName);
    // "Stackular Hyderabad" must match a company card that shows just
    // "Stackular" — requiring the whole phrase never matched, which left the
    // Current-company facet unapplied and Stage 1 unable to check the company.
    const expectedBrand = expected.split(' ').filter((word) => word.length >= 3)[0] || expected;
    const mentionsCompany = (text) => Boolean(text && expected
      && (text.includes(expected) || (expectedBrand && text.includes(expectedBrand))));
    const idFrom = (value) => String(value || '').match(/(?:fsd_company|company|companyId)[/:=\s"]*(\d{2,})/i)?.[1] || '';
    const nodes = Array.from(document.querySelectorAll('[data-entity-urn], [data-chameleon-result-urn], [data-company-id], a[href*="/company/"]'));
    for (const node of nodes) {
      const href = node.getAttribute('href') || '';
      const urn = [node.getAttribute('data-entity-urn'), node.getAttribute('data-chameleon-result-urn'), node.getAttribute('data-company-id'), href].filter(Boolean).join(' ');
      const id = idFrom(urn);
      if (!id) continue;
      const scope = node.closest('li, [data-view-name], .reusable-search__result-container') || node;
      const shown = norm(scope.innerText || node.innerText || node.getAttribute('aria-label'));
      if (mentionsCompany(shown)) return id;
    }
    let id = '';
    const meta = Array.from(document.querySelectorAll('[data-entity-urn], [data-company-id]'))
      .map((node) => [node.getAttribute('data-entity-urn'), node.getAttribute('data-company-id')].join(' '))
      .join(' ');
    id = idFrom(meta);
    if (!id) {
      // "See all employees" / "Jobs" links often carry the numeric company ID directly.
      const linkList = Array.from(document.querySelectorAll('a[href*="currentCompany"], a[href*="f_C="]'));
      for (const link of linkList) {
        let href = String(link.getAttribute('href') || '');
        try { href = decodeURIComponent(href); } catch { /* already decoded */ }
        const found = href.match(/currentCompany=\[\s*"?(\d{2,})"?/i)?.[1]
          || href.match(/[?&]f_C=(\d{2,})/i)?.[1]
          || '';
        if (found) { id = found; break; }
      }
    }
    if (!id) {
      // Modern LinkedIn /company/<slug>/about/ pages embed the numeric company
      // ID in the server-rendered <code> JSON payloads, <head> scripts or the
      // raw HTML. The old body-only read missed IDs that only exist in <head>.
      const codeText = Array.from(document.querySelectorAll('code, script')).map((c) => c.textContent || '').join(' ');
      const html = document.documentElement?.innerHTML || document.body?.innerHTML || '';
      const urnPattern = /urn:li:(?:fsd_company|fs_normalized_company|company|organization):(\d{3,})/i;
      id = codeText.match(urnPattern)?.[1]
        || html.match(urnPattern)?.[1]
        || codeText.match(/"(?:companyId|organizationId)"\s*:\s*"?(\d{3,})/i)?.[1]
        || html.match(/"(?:companyId|organizationId)"\s*:\s*"?(\d{3,})/i)?.[1]
        || codeText.match(/companyUrn[^\d]{0,20}(\d{3,})/i)?.[1]
        || html.match(/companyUrn[^\d]{0,20}(\d{3,})/i)?.[1]
        || '';
    }
    if (!id) return '';
    const heading = norm(document.querySelector('h1')?.innerText || '');
    const title = norm(document.title || '');
    const og = norm(document.querySelector('meta[property="og:title"]')?.getAttribute('content') || '');
    const text = `${heading} ${title} ${og}`;
    const nameMatches = Boolean(expected && text
      && (text.includes(expected) || (expectedBrand && text.includes(expectedBrand))));
    return nameMatches ? id : '';
  }, companyName).catch(() => '');

  const readId = async () => {
    const value = await settleWithin(readIdRaw(), 3500, '');
    return typeof value === 'string' ? value : '';
  };

  let pageUrl = '';
  const gotoCompanyAbout = async (identifier, maxNavMs = 25000) => {
    if (expired()) throw new Error('LinkedIn company check ran out of time.');
    pageUrl = `https://www.linkedin.com/company/${encodeURIComponent(identifier)}/about/`;
    const navTimeout = remaining(maxNavMs);
    const navResult = await settleWithin(
      page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: navTimeout }),
      navTimeout + 500,
      null,
    );
    if (navResult === null) throw new Error('LinkedIn company page did not load in time.');
    // An unknown slug redirects to /company/unavailable/ (or /404). Do not
    // spend the ready-page retry loop on that placeholder.
    let finalPath = '';
    try { finalPath = new URL(page.url()).pathname; } catch { finalPath = ''; }
    if (/^\/company\/(?:unavailable|unknown|not[-_]?found|none|null|undefined|company)(?:[-_]\d+)?(?:\/|$)/i.test(finalPath)
      || /^\/404(?:\/|$)/i.test(finalPath)
      || /\/company\/unavailable\b/i.test(pageUrl)) {
      throw new Error('LinkedIn company page not found.');
    }
    // The about page is a client-rendered SPA. Read it as soon as the heading
    // exists instead of sleeping a fixed 2.5s before every check.
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (stopped()) return;
      if (attempt > 0) await sleep(attempt === 1 ? 900 : 600);
      const state = await settleWithin(page.evaluate(() => {
        const text = String(document.body?.innerText || '').toLowerCase();
        if (/\/404(?:\/|$|\?)/i.test(location.pathname)
          || text.includes("this linkedin page isn't available")
          || text.includes('page not found')) {
          return 'missing';
        }
        return Boolean(
          document.querySelector('h1')
          || document.querySelector('dd, [data-test-id="about-us__website"], .org-page-details__definition-text'),
        ) ? 'ready' : '';
      }).catch(() => ''), 2500, '');
      if (state === 'missing') throw new Error('LinkedIn company page not found.');
      if (state === 'ready') return;
    }
  };

  const brandLabelOf = (domain) => {
    const root = siteRootDomain(domain);
    const label = root ? root.split('.')[0] : '';
    return label && label.length >= 3 ? label : '';
  };
  const wantedBrandLabel = brandLabelOf(wantedDomain);

  // A product/branch page ("Zycus-iContract") carries the company word too, so
  // the page heading is checked against the target company name.
  const readShownCompanyName = async () => {
    const value = await settleWithin(page.evaluate(() => {
      const el = document.querySelector('.org-top-card-summary__title, .org-top-card__title, h1.top-card-layout__title, h1');
      return el ? String(el.textContent || '').trim() : '';
    }).catch(() => ''), 2000, '');
    return typeof value === 'string' ? value : '';
  };

  // Same-name companies exist (several "EDMO" pages), so a resolved company id
  // is only used immediately when its page lists the exact website from the job posting.
  const inspectOpenCompanyPage = async ({ candidateId = '' } = {}) => {
    let result = { id: '', siteMatched: false, sameBrand: false, subBrand: false, domains: [] };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (attempt > 0) await sleep(700);
      if (stopped() || expired()) return result;
      const id = await readId();
      const shownName = await readShownCompanyName();
      if (shownName) {
        const nameCheck = companyPageNameCheck(shownName, [companyName]);
        if (!nameCheck.ok) {
          if (nameCheck.subBrand) {
            return { id: id || candidateId, siteMatched: false, sameBrand: false, subBrand: true, domains: [], shownName };
          }
          return { id: '', siteMatched: false, sameBrand: false, subBrand: false, nameMismatch: true, domains: [], shownName };
        }
      }
      let domains = await settleWithin(companyPageWebsiteDomains(page), 4000, []);
      if (!Array.isArray(domains)) domains = [];
      if (wantedDomain && !domains.some((domain) => sameSiteDomain(domain, wantedDomain))) {
        // Wider read before a page is rejected: the site may sit in any link,
        // a LinkedIn redirect wrapper, or the embedded JSON payload.
        const wide = await settleWithin(companyPageWebsiteDomains(page, { all: true }), 4000, []);
        domains = [...new Set([...domains, ...(Array.isArray(wide) ? wide : [])])];
      }
      const siteMatched = wantedDomain
        ? domains.some((domain) => sameSiteDomain(domain, wantedDomain))
        : true;
      const sameBrand = Boolean(
        wantedDomain
        && !siteMatched
        && wantedBrandLabel
        && domains.some((domain) => brandLabelOf(domain) === wantedBrandLabel),
      );
      result = { id: id || candidateId, siteMatched, sameBrand, domains };
      if (siteMatched && result.id) return result;
      // A rendered page that clearly lists another website is a real mismatch;
      // do not spend more reads on it. When no website has rendered yet, the SPA
      // may still be loading, so retry once or twice.
      if (wantedDomain && domains.length > 0) break;
      if (!wantedDomain && result.id) return result;
    }
    if (wantedDomain && !result.siteMatched && !result.sameBrand && result.domains.length > 0) {
      const skipped = `Skipped company page ${pageUrl || ''}: page website ${result.domains[0]} does not match ${wantedDomain}`;
      console.log(`[RAG Live Search] ${skipped}`);
      report(skipped);
    }
    return result;
  };

  const tryCompanySlug = async (identifier, label, maxNavMs = 25000, trustedSlug = false) => {
    if (!identifier || stopped() || expired()) return null;
    try {
      report(`Checking the likely LinkedIn page ${label}…`);
      await gotoCompanyAbout(identifier, maxNavMs);
      const landedSlug = companyPageSlugFromUrl(page.url()) || String(identifier || '').toLowerCase();
      const check = await inspectOpenCompanyPage();
      if (!check.id) return null;
      // A product/branch page is never the main company page; keep it only as
      // a last-resort fallback while the real page is looked up.
      if (check.subBrand && !trustedSlug) return { id: check.id, slug: landedSlug, subBrand: true };
      if (wantedDomain && !check.siteMatched) {
        if (check.sameBrand) {
          // Same brand label on another TLD (e.g. ritual.net vs ritual.global):
          // keep as fallback while still preferring an exact domain match.
          return { id: check.id, slug: landedSlug, websiteConfirmed: false, sameBrand: true };
        }
        // A page that clearly lists a different website is another company.
        if (check.domains.length > 0) return { mismatch: true };
        // The page name matched, but LinkedIn did not show a website to
        // confirm it. Keep it as a fallback while other pages are checked.
        return { id: check.id, slug: landedSlug, websiteConfirmed: false, nameOnly: true };
      }
      report(`Confirmed the LinkedIn company page for ${companyName}.`);
      return { id: check.id, slug: landedSlug, websiteConfirmed: true };
    } catch (err) {
      console.warn(`[RAG Live Search] Could not inspect company page /company/${identifier}/: ${err?.message || err}`);
      return null;
    }
  };

  let sameBrandId = '';
  let sameBrandSlug = '';
  let nameOnlyId = '';
  let nameOnlySlug = '';
  let subBrandId = '';
  let subBrandSlug = '';
  let sawMismatch = false;
  const handleCandidate = (result) => {
    if (!result) return '';
    if (result.id && result.subBrand) {
      if (!subBrandId) {
        subBrandId = result.id;
        subBrandSlug = result.slug || '';
      }
      return '';
    }
    if (result.id && !result.nameOnly && !result.sameBrand) {
      return finish(result.id, { websiteConfirmed: result.websiteConfirmed, slug: result.slug || '' });
    }
    if (result.id && result.sameBrand && !sameBrandId) {
      sameBrandId = result.id;
      sameBrandSlug = result.slug || '';
    }
    if (result.id && result.nameOnly && !nameOnlyId) {
      nameOnlyId = result.id;
      nameOnlySlug = result.slug || '';
    }
    if (result.mismatch) sawMismatch = true;
    return '';
  };

  try {
    if (slug) {
      // An explicit LinkedIn link from the user is trusted as given.
      const direct = await tryCompanySlug(slug[1], `linkedin.com/company/${slug[1]}`, 25000, true);
      const directSlug = direct?.slug || String(slug[1] || '').toLowerCase();
      if (direct?.id && !direct.nameOnly && !direct.sameBrand) return finish(direct.id, { websiteConfirmed: direct.websiteConfirmed, slug: directSlug });
      if (direct?.id && direct.sameBrand) return finish(direct.id, { websiteConfirmed: false, slug: directSlug });
      if (direct?.id) {
        nameOnlyId = direct.id;
        nameOnlySlug = directSlug;
      }
      return finish('', { mismatch: direct?.mismatch === true });
    }

    // A company with a clean name (Nudge, Drivetrain, …) almost always has the
    // matching slug. Trying the top slugs first turns a slow directory crawl
    // into one page load, while capping the slug phase so directory search is
    // always reached even when guessed slugs miss (e.g. "Greendzine Technologies Pvt Ltd").
    const slugDeadline = Date.now() + Math.floor(budget * 0.4);
    for (const candidateSlug of companySlugCandidates(companyName, wantedDomain).slice(0, 3)) {
      if (stopped() || expired() || Date.now() >= slugDeadline) break;
      const slugBudget = Math.max(3000, Math.min(12000, slugDeadline - Date.now()));
      const confirmedId = handleCandidate(
        await tryCompanySlug(candidateSlug, `linkedin.com/company/${candidateSlug}`, slugBudget),
      );
      if (confirmedId) return confirmedId;
    }

    if (stopped() || expired()) {
      if (sameBrandId) {
        report(`Using the matching-brand LinkedIn company page for "${companyName}" (alternate domain for ${wantedDomain}).`);
        return finish(sameBrandId, { websiteConfirmed: false, slug: sameBrandSlug });
      }
      if (nameOnlyId) {
        report(`Using the name-matched LinkedIn company page for "${companyName}" — its website could not be read to confirm ${wantedDomain}.`);
        return finish(nameOnlyId, { websiteConfirmed: false, slug: nameOnlySlug });
      }
      return finish('', { mismatch: sawMismatch });
    }

    // 1. LinkedIn company directory search. The website lives on the company's
    // own /about/ page, never on the search result card, so each candidate card
    // is opened and checked there instead of being rejected on the search page.
    // Search without legal suffixes ("Pvt Ltd", "Inc", etc.) first so LinkedIn's
    // directory returns the actual company page.
    const directoryQueries = [];
    const strippedQuery = String(companyName || '')
      .replace(/^\d{2,}[A-Za-z]{0,2}\s+(?=[A-Za-z])/, '')
      .replace(/^[A-Z]{2,5}-(?=[A-Z][a-z])/, '')
      .replace(/\([^)]*\)/g, ' ')
      .replace(/\b(incorporated|inc\.?|corporation|corp\.?|company|co\.?|limited|ltd\.?|llc|llp|plc|pvt\.?|private|property|consultants?|consulting)\b/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (strippedQuery) directoryQueries.push(strippedQuery);
    const shortWords = strippedQuery.split(/\s+/).filter(Boolean);
    if (shortWords.length > 3) {
      const compactQuery = shortWords.slice(0, 3).join(' ');
      if (!directoryQueries.some((q) => q.toLowerCase() === compactQuery.toLowerCase())) {
        directoryQueries.push(compactQuery);
      }
    }
    const brandQuery = siteRootDomain(wantedDomain).split('.')[0] || '';
    if (brandQuery && brandQuery.length >= 3 && !directoryQueries.some((q) => q.toLowerCase() === brandQuery.toLowerCase())) {
      directoryQueries.push(brandQuery);
    }
    if (!directoryQueries.length && companyName) directoryQueries.push(String(companyName));

    let candidates = [];
    for (const query of directoryQueries) {
      if (stopped() || expired()) break;
      report(`Searching LinkedIn's company directory for "${query}"…`);
      const directoryUrl = `https://www.linkedin.com/search/results/companies/?keywords=${encodeURIComponent(query)}`;
      const directoryTimeout = remaining(20000);
      const directoryNav = await settleWithin(
        page.goto(directoryUrl, { waitUntil: 'domcontentloaded', timeout: directoryTimeout }),
        directoryTimeout + 500,
        null,
      );
      if (directoryNav === null) continue;
      await settleWithin(page.waitForFunction(
        () => Boolean(document.querySelector("a[href*='/company/']")),
        { timeout: 8000 },
      ).catch(() => {}), 8500, null);
      await sleep(250);

      const found = await settleWithin(page.evaluate((expectedName) => {
      const norm = (value) => String(value || '').toLowerCase().replace(/&/g, ' and ')
        .replace(/\b(incorporated|inc|corporation|corp|company|co|limited|ltd|llc|plc|pvt|private|technologies|technology)\b/g, ' ')
        .replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
      const expected = norm(expectedName);
      const expectedBrand = expected.split(' ').filter((word) => word.length >= 3)[0] || expected;
      const mentionsCompany = (text) => Boolean(text && expected
        && (text.includes(expected) || (expectedBrand && text.includes(expectedBrand))));
      const skipSlugs = new Set(['feed', 'jobs', 'people', 'about', 'posts', 'setup', 'company']);
      const seen = new Set();
      const out = [];
      for (const link of document.querySelectorAll("a[href*='/company/']")) {
        const href = link.getAttribute('href') || '';
        const match = href.match(/\/company\/([^/?#]+)/i);
        if (!match) continue;
        const candidateSlug = decodeURIComponent(match[1]).toLowerCase();
        if (!candidateSlug || skipSlugs.has(candidateSlug) || seen.has(candidateSlug)) continue;
        seen.add(candidateSlug);
        const card = link.closest('li, [data-view-name], .reusable-search__result-container') || link;
        const scopeText = norm([
          card.innerText || '',
          link.innerText || '',
          link.getAttribute('aria-label') || '',
        ].filter(Boolean).join(' '));
        let candidateId = '';
        const idNodes = [card, ...Array.from(card.querySelectorAll('[data-entity-urn], [data-company-id], [data-chameleon-result-urn]'))];
        for (const node of idNodes) {
          const urn = [
            node.getAttribute?.('data-entity-urn'),
            node.getAttribute?.('data-company-id'),
            node.getAttribute?.('data-chameleon-result-urn'),
          ].filter(Boolean).join(' ');
          candidateId = urn.match(/(?:fsd_company|company|companyId)[/:=\s"]*(\d{2,})/i)?.[1] || '';
          if (candidateId) break;
        }
        out.push({ slug: candidateSlug, id: candidateId, matches: mentionsCompany(scopeText) });
      }
      out.sort((left, right) => Number(right.matches) - Number(left.matches));
      return out.slice(0, 12);
    }, companyName).catch(() => []), 5000, []);
      if (Array.isArray(found) && found.length) {
        const seenSlug = new Set(candidates.map((c) => c.slug));
        for (const item of found) {
          if (item?.slug && !seenSlug.has(item.slug)) {
            seenSlug.add(item.slug);
            candidates.push(item);
          }
        }
        if (candidates.some((c) => c.matches)) break;
      }
    }

    const list = Array.isArray(candidates) ? candidates : [];
    const matching = list.filter((candidate) => candidate.matches);
    const loose = list.filter((candidate) => !candidate.matches);
    // Six pages is enough to disambiguate a same-named company; the old eight
    // could spend several minutes loading pages that were never going to match.
    const queue = (wantedDomain ? [...matching, ...loose] : matching).slice(0, wantedDomain ? 6 : 3);
    for (let index = 0; index < queue.length; index += 1) {
      const candidate = queue[index];
      if (!candidate?.slug) continue;
      if (stopped() || expired()) break;
      try {
        report(`Checking LinkedIn company page ${index + 1}/${queue.length}: ${candidate.slug}…`);
        await gotoCompanyAbout(candidate.slug);
        const check = await inspectOpenCompanyPage({ candidateId: candidate.id || '' });
        if (!check.id) continue;
        if (check.subBrand) {
          if (!subBrandId) {
            subBrandId = check.id;
            subBrandSlug = candidate.slug;
          }
          const skipped = `Skipped company page /company/${candidate.slug}/: it is a product or branch page (shows "${check.shownName || candidate.slug}"), not ${companyName}`;
          console.log(`[RAG Live Search] ${skipped}`);
          report(skipped);
          continue;
        }
        if (wantedDomain && !check.siteMatched) {
          if (check.sameBrand) {
            if (!sameBrandId) {
              sameBrandId = check.id;
              sameBrandSlug = candidate.slug;
            }
            continue;
          }
          if (check.domains.length > 0) {
            sawMismatch = true;
            continue;
          }
          // Name matched, website not shown: keep as fallback and keep looking
          // for a page that lists the job posting's website.
          if (!nameOnlyId) {
            nameOnlyId = check.id;
            nameOnlySlug = candidate.slug;
          }
          continue;
        }
        const confirmedSlug = companyPageSlugFromUrl(page.url()) || candidate.slug;
        report(`Confirmed the LinkedIn company page for ${companyName}.`);
        return finish(check.id, { websiteConfirmed: true, slug: confirmedSlug });
      } catch (err) {
        console.warn(`[RAG Live Search] Could not inspect company page /company/${candidate.slug}/: ${err?.message || err}`);
      }
    }
  } catch (err) {
    // LinkedIn may hide company identifiers on this account/session. Caller
    // stops safely instead of guessing a same-named company page.
    console.warn(`[RAG Live Search] Company page resolution failed for "${companyName}": ${err?.message || err}`);
  }
  if (sameBrandId) {
    report(`Using the matching-brand LinkedIn company page for "${companyName}" (alternate domain for ${wantedDomain}).`);
    console.warn(`[RAG Live Search] Exact domain ${wantedDomain} was not found, using same-brand page id ${sameBrandId} as fallback.`);
    return finish(sameBrandId, { websiteConfirmed: false, slug: sameBrandSlug });
  }
  if (nameOnlyId) {
    // A name-matched LinkedIn page is still usable when its website field is
    // missing or unreadable. Blocking the campaign here used to leave users
    // stuck on an error that repeating did not fix.
    report(`Using the name-matched LinkedIn company page for "${companyName}" — its website could not be read to confirm ${wantedDomain}.`);
    console.warn(`[RAG Live Search] Company page name matched "${companyName}", but no website was readable; using id ${nameOnlyId} as fallback.`);
    return finish(nameOnlyId, { websiteConfirmed: false, slug: nameOnlySlug });
  }
  if (subBrandId) {
    // Last resort: only product/branch pages were found. They still belong to
    // the same company, so they are better than failing the campaign.
    report(`Using the LinkedIn page for "${companyName}" that was found — it is a product or branch page of the company.`);
    console.warn(`[RAG Live Search] Only a product/branch page of "${companyName}" was found; using id ${subBrandId} as fallback.`);
    return finish(subBrandId, { websiteConfirmed: false, slug: subBrandSlug });
  }
  if (expired()) {
    report(`LinkedIn company check timed out after ${Math.round(budget / 1000)}s; no page was confirmed.`);
    return finish('', { mismatch: false });
  }
  return finish('', { mismatch: sawMismatch });
}

// Wait until search/connection results actually render (anchors or JSON-LD),
// or until LinkedIn clearly shows an empty state / sign-in wall. Stopping on
// those pages avoids the old 12s wait on a company that simply has no
// first-degree connections, while real result pages still get time to load.
async function waitForResults(page, minAnchors = 2, timeoutMs = 12000) {
  return page.evaluate(async (min, timeout) => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const start = Date.now();
    while (Date.now() - start < timeout) {
      const mainText = (document.querySelector('main')?.innerText || document.body?.innerText || '').toLowerCase();
      const noResults = mainText.includes('no results found')
        || Boolean(document.querySelector('.search-reusable-search-no-results, .artdeco-empty-state'));
      const authwall = Boolean(document.querySelector('input[type="password"], form.login__form, .sign-in-form, iframe[src*="captcha"], iframe[src*="challenge"]'));
      const mainRoot = document.querySelector('main, [role="main"]');
      const mainAnchors = mainRoot ? mainRoot.querySelectorAll('a[href*="/in/"]').length : 0;
      const anchors = mainAnchors || document.querySelectorAll('a[href*="/in/"]').length;
      // Only count JSON-LD that actually describes people/profile results;
      // unrelated JSON-LD on the page must not make an empty page look ready.
      const ldReady = Array.from(document.querySelectorAll('script[type="application/ld+json"]')).some((script) => {
        const text = script.textContent || '';
        return /"@type"\s*:\s*"Person"|\/in\//i.test(text);
      });
      if (anchors >= min || ldReady || noResults || authwall) return true;
      await sleep(250);
    }
    return false;
  }, minAnchors, timeoutMs);
}

async function isAuthwallPage(page) {
  // Shared check: signed-in pages show the global navigation bar, so normal
  // feed text such as "security check" never looks like a login wall.
  return isLinkedInBlocked(page);
}

// Persistent dedicated browser for live RAG searches (launched per query,
// closed right after — see the try/finally in each public function)
let liveSearchBrowser = null;

// Per-user session dir override (set by server.js when a user's campaign is active)
let liveSearchSessionDir = null;

export function setLiveSearchSessionDir(dir) {
  liveSearchSessionDir = dir || null;
}

// Safety net: if the node process exits mid-query, kill the headless Chrome
// child so it never orphans and keeps the .chrome-data profile locked
process.on('exit', () => {
  try {
    const p = liveSearchBrowser && liveSearchBrowser.process && liveSearchBrowser.process();
    if (p && typeof p.kill === 'function') p.kill();
  } catch { }
});

async function launchLiveSearchBrowser(chromeDataDir, chromePath) {
  return launchProfileBrowser({
    chromePath,
    userDataDir: chromeDataDir,
    headless: true,
    defaultViewport: { width: 1280, height: 800 },
  });
}

function isProfileLockError(err) {
  return /user data directory is already in use|Failed to launch|browser process/i.test(err.message || '');
}

// Puppeteer surfaces transport failures ("Protocol error: Connection closed")
// whenever the shared campaign browser closes a tab underneath us. Those are
// retryable, never something to show a user verbatim.
function isTransportError(err) {
  // "Attempted to use detached Frame" is what Puppeteer throws when LinkedIn's
  // SPA re-renders underneath a long read. It is the same class of failure as
  // a closed tab: transient and retryable, never something to show the user.
  return /protocol error|connection closed|page has been closed|target closed|session closed|browser has disconnected|detached from target|detached frame|frame was detached|execution context was destroyed|cannot find context with specified id|node is detached|socket hang up|ECONNRESET|ECONNREFUSED|Navigation failed because browser/i
    .test(String(err && err.message ? err.message : err || ''));
}

function friendlyLiveError(err) {
  const raw = String(err && err.message ? err.message : err || '').trim();
  if (isTransportError(err)) {
    return 'LinkedIn closed the browser tab before this finished. Nothing was lost — tap Refresh to try again.';
  }
  if (isProfileLockError(err)) {
    return 'The LinkedIn Chrome profile is locked by another running automation. Stop the active campaign and try again.';
  }
  if (/timeout|timed out/i.test(raw)) {
    return 'LinkedIn took too long to respond. Tap Refresh to try again.';
  }
  if (/net::ERR_/i.test(raw)) {
    return 'Could not reach LinkedIn from this machine. Check the connection and tap Refresh.';
  }
  return raw || 'LinkedIn page failed.';
}

const delayMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * LinkedIn swaps frames while its SPA loads a thread, and Puppeteer then throws
 * "Attempted to use detached Frame …" for an evaluate running on the old frame.
 * The tab itself is fine, so wait for the new frame and run the same read again.
 * Without this one detach throws away the conversation that was just opened.
 */
async function evaluateWithRetry(page, fn, arg, { attempts = 4, delay = 700 } = {}) {
  let lastError = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await page.evaluate(fn, arg);
    } catch (err) {
      lastError = err;
      if (!isTransportError(err)) throw err;
      if (page.isClosed && page.isClosed()) break;
      await delayMs(delay * (attempt + 1));
    }
  }
  throw lastError;
}

export async function searchLiveConnections(keyword, existingBrowser = null, options = {}) {
  const chromePath = getSystemChromePath();
  const chromeDataDir = liveSearchSessionDir || join(process.cwd(), '.chrome-data');
  if (!chromePath || !existsSync(chromePath)) {
    return { results: [], error: 'Chrome browser not found on this machine.' };
  }
  
  // Validate input
  if (!keyword || typeof keyword !== 'string' || keyword.trim().length === 0) {
    return { results: [], error: 'Invalid or empty company name provided.' };
  }

  const stopped = () => {
    try { return typeof options.shouldStop === 'function' && Boolean(options.shouldStop()); } catch { return false; }
  };
  if (stopped()) return { results: [], stopped: true };

  const attempts = [];
  let transientAttempt = false;

  // Attempt 1: reuse the running campaign/tracker browser (avoids profile lock)
  if (isBrowserAlive(existingBrowser)) {
    try {
      const results = await runLiveSearchInBrowser(existingBrowser, keyword, options);
      // A navigation timeout has already been retried inside the search; the
      // campaign engine owns the outer retry budget. Only a dead browser is
      // replaced here, because launching a second Chrome on the same profile
      // would kill the campaign's browser.
      if (results?.stopped || !results?.error || !/closed|disconnected/i.test(results.error) || isBrowserAlive(existingBrowser)) {
        return results;
      }
      transientAttempt = transientAttempt || results.transient === true
        || isTransientNavigationError(results.error)
        || /closed|disconnected|timed out/i.test(results.error);
      attempts.push(`Reused campaign browser failed: ${results.error}`);
    } catch (e) {
      transientAttempt = transientAttempt || isTransientNavigationError(e);
      attempts.push(`Reused campaign browser failed: ${e.message}`);
    }
  }

  // Attempt 2: dedicated live-search browser
  // IMPORTANT: close it after the query — keeping it open would lock the
  // .chrome-data profile and break campaign/tracker launches
  if (stopped()) return { results: [], stopped: true };
  try {
    if (!isBrowserAlive(liveSearchBrowser)) {
      liveSearchBrowser = await launchLiveSearchBrowser(chromeDataDir, chromePath);
    }
    try {
      const results = await runLiveSearchInBrowser(liveSearchBrowser, keyword, options);
      if (results.error && /closed|disconnected|in use/i.test(results.error)) {
        transientAttempt = transientAttempt || results.transient === true
          || isTransientNavigationError(results.error);
        attempts.push(`Dedicated browser failed: ${results.error}`);
      } else {
        return results;
      }
    } finally {
      try { await liveSearchBrowser.close(); } catch { }
      liveSearchBrowser = null;
    }
  } catch (e) {
    attempts.push(`Dedicated browser launch failed: ${e.message}`);
    liveSearchBrowser = null;
    if (isProfileLockError(e)) {
      attempts.push('The LinkedIn Chrome profile (.chrome-data) is locked by another running automation. Stop the active campaign/tracker and try again.');
    }
  }

  return {
    results: [],
    error: attempts.join(' | ') || 'Unknown live search failure',
    transient: transientAttempt || isTransientNavigationError(attempts.join(' | ')),
  };
}

export async function runLiveSearchInBrowser(browser, keyword, options = {}) {
  let page = null;
  const stopped = () => {
    try { return typeof options.shouldStop === 'function' && Boolean(options.shouldStop()); } catch { return false; }
  };
  try {
    page = await browser.newPage();

    const report = (message) => {
      if (typeof options.onProgress !== 'function' || !message) return;
      try { options.onProgress(message); } catch { /* progress is best-effort */ }
    };
    if (stopped()) return { results: [], stopped: true };

    // Validate keyword
    if (!keyword || typeof keyword !== 'string') {
      return { results: [], error: 'Invalid company name provided for search' };
    }

    let companyId = String(options.companyId || '').trim();
    let companyResolution = null;
    if (companyId) {
      report(`Using the confirmed LinkedIn company page for "${keyword}".`);
    } else {
      report(`Looking up the LinkedIn company page for "${keyword}"${options.companyDomain ? ` (website ${siteRootDomain(options.companyDomain) || options.companyDomain})` : ''}…`);
      companyId = await resolveLinkedInCompanyId(page, keyword, {
        companyDomain: options.companyDomain || '',
        onProgress: (message) => report(message),
        onOutcome: (outcome) => { companyResolution = outcome; },
        shouldStop: options.shouldStop,
        timeoutMs: options.companyResolveTimeoutMs || 75000,
      });
    }
    if (stopped()) return { results: [], stopped: true };

    // A session that fell back to LinkedIn's login/authwall must say so, not
    // look like an unconfirmed company page.
    if (await isAuthwallPage(page).catch(() => false)) {
      return { results: [], error: 'LinkedIn session needs a sign-in. Reconnect LinkedIn on the LinkedIn page, then try again.' };
    }

    let currentCompanyFacet = companyId ? `&currentCompany=${encodeURIComponent(JSON.stringify([companyId]))}` : '';
    if (companyId) {
      report(`Using the confirmed LinkedIn company page for "${keyword}".`);
      console.log(`[RAG Live Search] Resolved currentCompany facet ID ${companyId} for "${keyword}"`);
    } else {
      console.warn(`[RAG Live Search] Could not pre-resolve company ID for "${keyword}"; will try applying Current company filter directly on LinkedIn search.`);
    }
    let searchUrl = `https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent(keyword)}&origin=FACETED_SEARCH&network=%5B%22F%22%5D${currentCompanyFacet}`;
    console.log(`[RAG Live Search] Navigating to: ${searchUrl}`);

    // Only a LinkedIn page that clearly lists a different website blocks the
    // run (several "EDMO" pages exist, and the wrong one must not be used). A
    // missing/unreadable website is handled by the name-matched fallback above;
    // if nothing resolved at all, the keyword search with the interactive
    // Current-company filter below still runs instead of ending in a dead end.
    if (!companyId && options.companyDomain && companyResolution?.mismatch) {
      const displayDomain = siteRootDomain(options.companyDomain) || options.companyDomain;
      const message = `LinkedIn shows a different company website for "${keyword}" than ${displayDomain} from the job posting. Check the company website saved on the job, then start the campaign again. No messages were sent.`;
      console.warn(`[RAG Live Search] ${message}`);
      return { results: [], companyFacetApplied: false, error: message };
    }
    report(`Searching 1st-degree connections at "${keyword}"…`);

    // If companyId wasn't resolved yet, apply LinkedIn's "Current company" filter pill interactively.
    let facetAppliedByUi = false;
    if (!companyId) {
      try {
        await navigateLinkedInPage(page, searchUrl, {
          shouldStop: options.shouldStop,
          report,
          label: 'LinkedIn search page',
          timeoutMs: options.navigationTimeoutMs || DEFAULT_NAVIGATION_TIMEOUT_MS,
        });
        await new Promise((r) => setTimeout(r, 2000));
        if (!(await isAuthwallPage(page))) {
          const clickedPill = await page.evaluate(() => {
            const btns = Array.from(document.querySelectorAll('button, [role="button"]'));
            const pill = btns.find((b) => /current compan(?:y|ies)/i.test(b.innerText || b.getAttribute('aria-label') || ''));
            if (pill) { pill.click(); return true; }
            return false;
          });
          if (clickedPill) {
            await new Promise((r) => setTimeout(r, 900));
            const inputSel = 'input[placeholder*="Add a company" i], input[aria-label*="Add a company" i], input[placeholder*="company" i], input[aria-label*="company" i]';
            const inputEl = await page.$(inputSel);
            if (inputEl) {
              await inputEl.click({ clickCount: 3 });
              await inputEl.type(keyword, { delay: 40 });
              await new Promise((r) => setTimeout(r, 1500));
              const picked = await page.evaluate((targetName) => {
                const norm = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
                const target = norm(targetName);
                const opts = Array.from(document.querySelectorAll('[role="listbox"] [role="option"], .basic-typeahead__selectable, .search-reusable-search__filter-list label, .artdeco-typeahead__result'));
                if (!opts.length) return false;
                const exact = opts.find((opt) => norm(opt.innerText || opt.textContent) === target);
                const partial = target ? opts.find((opt) => norm(opt.innerText || opt.textContent).includes(target)) : null;
                (exact || partial || opts[0]).click();
                return true;
              }, keyword);
              if (picked) {
                await new Promise((r) => setTimeout(r, 600));
                await page.evaluate(() => {
                  const btns = Array.from(document.querySelectorAll('button, [role="button"]'));
                  const show = btns.find((b) => /show results|apply/i.test(b.innerText || b.getAttribute('aria-label') || ''));
                  if (show) show.click();
                });
                await new Promise((r) => setTimeout(r, 2500));
                const newUrl = page.url();
                if (/currentCompany=/i.test(newUrl)) {
                  searchUrl = newUrl;
                  facetAppliedByUi = true;
                  const matchId = decodeURIComponent(newUrl).match(/currentCompany=\["?(\d+)/i)?.[1];
                  if (matchId) companyId = matchId;
                  console.log(`[RAG Live Search] Applied Current company UI filter -> ${searchUrl}`);
                }
              }
            }
          }
        }
      } catch (uiFilterErr) {
        console.warn(`[RAG Live Search] Current company UI filter attempt skipped: ${uiFilterErr.message}`);
      }
    }

    // Page through first-degree search results (up to 10 pages when the
    // Current companies filter is actually applied; otherwise cap at 1 page
    // so unfiltered connections are never paged through blindly).
    const maxPages = (companyId || facetAppliedByUi) ? 10 : 1;
    let allResults = [];
    let reachedEnd = false;
    for (let pageNo = 1; pageNo <= maxPages; pageNo += 1) {
      if (stopped()) return { results: [], stopped: true };
      const pageUrl = pageNo === 1 ? searchUrl : `${searchUrl}&page=${pageNo}`;
      report(`Reading 1st-degree connections at "${keyword}" (page ${pageNo})…`);
      console.log(`[RAG Live Search] Scraping page ${pageNo}...`);
      await navigateLinkedInPage(page, pageUrl, {
        shouldStop: options.shouldStop,
        report,
        label: `LinkedIn search results page ${pageNo}`,
        timeoutMs: options.navigationTimeoutMs || DEFAULT_NAVIGATION_TIMEOUT_MS,
      });
      if (stopped()) return { results: [], stopped: true };

      if (await isAuthwallPage(page)) {
        console.warn('[RAG Live Search] LinkedIn session not active (authwall/login page)');
        return { results: [], error: 'LinkedIn session needs a sign-in. Reconnect LinkedIn on the LinkedIn page, then try again.' };
      }

      // Wait for real cards (or an empty state / sign-in marker) instead of a
      // fixed 2.5s sleep plus a full 12s wait on every zero-result page.
      await settleWithin(waitForResults(page), 14000, false);
      if (await isAuthwallPage(page)) {
        console.warn('[RAG Live Search] LinkedIn session not active (authwall/login page)');
        return { results: [], error: 'LinkedIn session needs a sign-in. Reconnect LinkedIn on the LinkedIn page, then try again.' };
      }
      const pageState = await settleWithin(page.evaluate(() => {
        const mainText = (document.querySelector('main')?.innerText || document.body?.innerText || '').toLowerCase();
        return {
          noResults: mainText.includes('no results found') || Boolean(document.querySelector('.search-reusable-search-no-results, .artdeco-empty-state')),
          anchors: document.querySelectorAll('main a[href*="/in/"], a[href*="/in/"]').length,
        };
      }).catch(() => null), 2500, null);
      // Scrolling is only useful when cards actually exist; it is preserved
      // with the same human-like pauses on real result pages.
      if (pageState && !pageState.noResults && pageState.anchors > 0) {
        await settleWithin(page.evaluate(async () => {
          for (let i = 0; i < 6; i++) {
            window.scrollBy(0, 800);
            await new Promise((r) => setTimeout(r, 400));
          }
        }), 6000, null);
        await new Promise((r) => setTimeout(r, 300));
      }

      let pageResults;
      try {
        pageResults = await settleWithin(page.evaluate(PEOPLE_SCRAPE_SCRIPT), 15000, []);
        if (!Array.isArray(pageResults)) {
          console.warn(`[RAG Live Search] Page ${pageNo}: Invalid results format, skipping`);
          pageResults = [];
        }
      } catch (evalError) {
        console.error(`[RAG Live Search] Page ${pageNo}: Scraping failed - ${evalError.message}`);
        // If evaluation fails, try to continue with next page
        pageResults = [];
      }
      const known = new Set(allResults.map((r) => r.url));
      const fresh = pageResults.filter((r) => !known.has(r.url));
      console.log(`[RAG Live Search] Page ${pageNo}: ${pageResults.length} cards, ${fresh.length} new`);
      allResults = allResults.concat(fresh);
      if (fresh.length === 0) {
        reachedEnd = true;
        break;
      }
    }

    const results = allResults;
    const NON_EMPLOYEE_REGEX = /\b(former|ex[- ]|previously|past|student|gdsc|google developer student|campus ambassador|ambassador|learner|aspirant|looking for opportunities|seeking opportunities|seeking|enthusiast|volunteer|fellow|follower|alumnus|alumni)\b/i;

    for (const person of results) {
      const explicitCurrent = person.currentEmployer && companyNameMatches(person.currentEmployer, keyword);
      const headline = String(person.headline || '');

      let headlineEmployer = '';
      const atMatch = /(?:^|[|·,;•\n\(\)])\s*[^|·,;•\n\(\)]{2,80}?\s+(?:at|@)\s+([^|·,;•\n\(\)]{2,80})(?:$|[|·,;•\n\(\)])/i.exec(headline);
      if (atMatch) {
        headlineEmployer = atMatch[1].trim();
      } else {
        const pipeMatch = /(?:\||-|•|–|—)\s*([^|·,;•\n\(\)]{2,80})(?:$|[|·,;•\n\(\)])/i.exec(headline);
        if (pipeMatch) headlineEmployer = pipeMatch[1].trim();
      }

      const headlineMatches = Boolean(headlineEmployer && companyNameMatches(headlineEmployer, keyword));
      person.employerVerified = Boolean(explicitCurrent || headlineMatches);
      person.employerEvidence = explicitCurrent
        ? `Current employer: ${person.currentEmployer}`
        : (headlineMatches ? `Headline matches target company: ${headline}` : 'Current employer not verified from LinkedIn search result');
      person.currentEmployer = explicitCurrent ? person.currentEmployer : (headlineMatches ? headlineEmployer : '');

      // Reject non-employees, students, GDSC, former employees, or job seekers
      if (NON_EMPLOYEE_REGEX.test(headline)) {
        person.employerVerified = false;
        person.employerRejected = true;
        person.currentEmployer = '';
        person.employerEvidence = 'Headline indicates former employment, student status, GDSC, or job seeker';
      }
    }

    const facetApplied = Boolean(companyId || facetAppliedByUi);
    const filteredResults = facetApplied
      ? results
      : results.filter((person) => person.employerVerified === true && !person.employerRejected);

    console.log(`[RAG Live Search] Found ${filteredResults.length} live 1st-degree connections for "${keyword}" (raw: ${results.length}, facetApplied: ${facetApplied})`);
    const noResultsOnPage = await settleWithin(page.evaluate(() => {
      const t = (document.querySelector('main')?.innerText || document.body?.innerText || '').toLowerCase();
      return t.includes('no results found') || Boolean(document.querySelector('.search-reusable-search-no-results, .artdeco-empty-state'));
    }).catch(() => false), 2500, false);
    report(`Found ${filteredResults.length} first-degree ${filteredResults.length === 1 ? 'connection' : 'connections'} at "${keyword}".`);
    return {
      results: filteredResults,
      complete: true,
      // True when LinkedIn resolved the "Current company" facet, i.e. the search
      // itself already proves every card currently works at the target company.
      companyFacetApplied: facetApplied,
      companyId: companyId || '',
      companySlug: companyResolution?.slug || String(options.companySlug || '').trim().toLowerCase(),
      linkedinCompanyUrl: companyResolution?.linkedinCompanyUrl
        || String(options.linkedinCompanyUrl || '').trim(),
      error: (filteredResults.length === 0 && !noResultsOnPage && facetApplied)
        ? 'Search page loaded but no readable result cards found (LinkedIn may be rate-limiting concurrent automation).'
        : null,
    };
  } catch (err) {
    if (stopped() || err?.stopped) return { results: [], stopped: true };
    console.error(`[RAG Live Search] Error during live search: ${err.stack || err.message}`);
    return {
      results: [],
      error: err.message,
      transient: err?.transient === true || isTransientNavigationError(err),
    };
  } finally {
    if (page) {
      try { await page.close(); } catch { }
    }
  }
}

/**
 * Resolve the numeric LinkedIn school id for the candidate's college. The
 * school page is checked against the college name; a wrong/guessed page is
 * rejected. Returns '' when no school page can be confirmed (caller falls back
 * to company-facet + college keyword search and verifies each profile).
 */
export async function resolveLinkedInSchoolId(page, collegeName, { onProgress = null, shouldStop = null } = {}) {
  const stopped = () => {
    try { return typeof shouldStop === 'function' && Boolean(shouldStop()); } catch { return false; }
  };
  const report = (message) => {
    if (typeof onProgress !== 'function' || !message) return;
    try { onProgress(message); } catch { /* best-effort progress */ }
  };
  const readSchoolPage = async (url) => {
    await navigateLinkedInPage(page, url, {
      shouldStop,
      report,
      label: 'LinkedIn school page',
      timeoutMs: 40000,
    });
    if (await isAuthwallPage(page).catch(() => false)) return { authwall: true };
    await settleWithin(page.waitForFunction(
      () => Boolean(document.querySelector('h1') || document.title),
      { timeout: 7000 },
    ).catch(() => {}), 7500, null);
    const info = await settleWithin(page.evaluate(() => ({
      name: (document.querySelector('h1')?.innerText || document.title || '').replace(/\s+/g, ' ').trim(),
      href: location.href,
    })).catch(() => ({})), 3000, {});
    let html = '';
    try { html = await settleWithin(page.content(), 5000, ''); } catch { html = ''; }
    return {
      id: parseSchoolIdFromHtml(html),
      name: info?.name || '',
      href: info?.href || '',
    };
  };

  // Only the two most likely slugs are tried directly; the school search below
  // finds the page faster than walking every guessed slug.
  const directSlugs = schoolSlugCandidates(collegeName).slice(0, 2);
  for (const slug of directSlugs) {
    if (stopped()) return '';
    report(`Looking up the LinkedIn school page for "${collegeName}"...`);
    try {
      const info = await readSchoolPage(`https://www.linkedin.com/school/${slug}/`);
      if (info.authwall) return '';
      if (!info.id) continue;
      const href = String(info.href || '');
      if (!/\/school\//i.test(href) || /unavailable/i.test(href)) continue;
      if (!matchesCollege(info.name, collegeName)) continue;
      report(`Matched the LinkedIn school page for "${collegeName}".`);
      return info.id;
    } catch (err) {
      console.warn(`[RAG Alumni Search] School page lookup failed for ${slug}: ${err?.message || err}`);
    }
  }

  // Fallback: LinkedIn school search results, then open the best matching page.
  if (stopped()) return '';
  try {
    report(`Searching LinkedIn schools for "${collegeName}"...`);
    await navigateLinkedInPage(
      page,
      `https://www.linkedin.com/search/results/schools/?keywords=${encodeURIComponent(collegeName)}&origin=FACETED_SEARCH`,
      {
        shouldStop,
        report,
        label: 'LinkedIn school search',
        timeoutMs: 40000,
      },
    );
    if (await isAuthwallPage(page).catch(() => false)) return '';
    await settleWithin(page.waitForFunction(
      () => Boolean(document.querySelector("a[href*='/school/']")) || /no results found/i.test(document.body?.innerText || ''),
      { timeout: 8000 },
    ).catch(() => {}), 8500, null);
    const candidates = await settleWithin(page.evaluate((payload) => {
      const norm = (value) => String(value || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
      const terms = (Array.isArray(payload?.terms) ? payload.terms : [])
        .map((term) => norm(term).replace(/ /g, ''))
        .filter(Boolean);
      const seen = new Set();
      const out = [];
      for (const link of document.querySelectorAll("a[href*='/school/']")) {
        const href = link.getAttribute('href') || '';
        const match = href.match(/\/school\/([^/?#]+)/i);
        if (!match || !match[1]) continue;
        const slug = decodeURIComponent(match[1]).toLowerCase();
        if (seen.has(slug) || ['unavailable', 'unknown'].includes(slug)) continue;
        seen.add(slug);
        const card = link.closest('li, [data-view-name], .reusable-search__result-container') || link;
        const text = [card.innerText || '', link.innerText || '', link.getAttribute('aria-label') || '']
          .join(' ')
          .replace(/\s+/g, ' ')
          .trim();
        const compact = norm(text).replace(/ /g, '');
        const slugCompact = slug.replace(/[^a-z0-9]/g, '');
        let hits = 0;
        for (const term of terms) {
          if (compact.includes(term) || slugCompact.includes(term)) hits += 1;
        }
        out.push({ slug, text, hits });
      }
      out.sort((a, b) => b.hits - a.hits);
      return out.slice(0, 12);
    }, { name: collegeName, terms: collegeSearchTerms(collegeName) }).catch(() => []), 5000, []);
    // A result whose card text already passes the strict college matcher is
    // always tried first; token hits only order the rest. The opened school
    // page is still verified by name before accepting its id.
    const rankedCandidates = (Array.isArray(candidates) ? candidates : [])
      .map((candidate) => ({
        ...candidate,
        collegeMatch: Boolean(
          candidate?.text
          && (matchesCollege(candidate.text, collegeName)
            || matchesCollege(String(candidate.slug || '').replace(/[-_]+/g, ' '), collegeName)),
        ),
      }))
      .sort((a, b) => (Number(b.collegeMatch) - Number(a.collegeMatch))
        || ((Number(b.hits) || 0) - (Number(a.hits) || 0)))
      .slice(0, 3);
    for (const candidate of rankedCandidates) {
      if (stopped()) return '';
      if (!candidate?.slug) continue;
      if (!matchesCollege(candidate.text, collegeName)
        && !matchesCollege(String(candidate.slug || '').replace(/[-_]+/g, ' '), collegeName)) continue;
      try {
        const info = await readSchoolPage(`https://www.linkedin.com/school/${candidate.slug}/`);
        if (info.authwall) return '';
        if (!info.id) continue;
        const href = String(info.href || '');
        if (!/\/school\//i.test(href) || /unavailable/i.test(href)) continue;
        if (!matchesCollege(info.name, collegeName)) continue;
        report(`Matched the LinkedIn school page for "${collegeName}".`);
        return info.id;
      } catch (err) {
        console.warn(`[RAG Alumni Search] School candidate failed for ${candidate.slug}: ${err?.message || err}`);
      }
    }
  } catch (err) {
    console.warn(`[RAG Alumni Search] School search failed: ${err?.message || err}`);
  }
  return '';
}

async function scrapeAlumniAttempt(page, attempt, { maxPages = 2, maxCandidates = 15, shouldStop = null, report = null } = {}) {
  const stopped = () => {
    try { return typeof shouldStop === 'function' && Boolean(shouldStop()); } catch { return false; }
  };
  const results = [];
  const seen = new Set();
  let noResults = false;
  for (let pageNo = 1; pageNo <= maxPages; pageNo += 1) {
    if (stopped()) break;
    const pageUrl = pageNo === 1 ? attempt.url : `${attempt.url}&page=${pageNo}`;
    if (typeof report === 'function') report(`Checking same-college alumni at the company (page ${pageNo})...`);
    await navigateLinkedInPage(page, pageUrl, {
      shouldStop,
      report,
      label: `LinkedIn alumni search page ${pageNo}`,
      timeoutMs: 45000,
    });
    if (await isAuthwallPage(page)) {
      throw Object.assign(new Error('LinkedIn session needs a sign-in. Reconnect LinkedIn on the LinkedIn page, then try again.'), { authwall: true });
    }
    // One result card is enough: stop waiting right away instead of sitting on
    // the timeout when the page shows a single alumnus.
    await settleWithin(waitForResults(page, 1, 11000), 11500, false);
    if (await isAuthwallPage(page)) {
      throw Object.assign(new Error('LinkedIn session needs a sign-in. Reconnect LinkedIn on the LinkedIn page, then try again.'), { authwall: true });
    }
    const pageState = await settleWithin(page.evaluate(() => {
      const mainText = (document.querySelector('main')?.innerText || document.body?.innerText || '').toLowerCase();
      return {
        noResults: mainText.includes('no results found') || Boolean(document.querySelector('.search-reusable-search-no-results, .artdeco-empty-state')),
        anchors: document.querySelectorAll('main a[href*="/in/"], a[href*="/in/"]').length,
      };
    }).catch(() => null), 2500, null);
    if (pageState?.noResults) { noResults = true; break; }
    // Same human-like scroll pauses as normal people search; only when cards
    // exist, so an empty alumni page stays fast.
    if (pageState && pageState.anchors > 0) {
      await settleWithin(page.evaluate(async () => {
        for (let i = 0; i < 2; i += 1) {
          window.scrollBy(0, 800);
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
      }), 4000, null);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    let cards = [];
    try {
      cards = await settleWithin(page.evaluate(PEOPLE_SCRAPE_SCRIPT), 15000, []);
    } catch {
      cards = [];
    }
    const fresh = (Array.isArray(cards) ? cards : []).filter((card) => {
      const url = String(card?.url || '');
      if (!url || !url.includes('/in/') || seen.has(url)) return false;
      seen.add(url);
      return true;
    });
    for (const card of fresh) {
      results.push({
        ...card,
        profileUrl: card.url,
        alumniSource: attempt.source || '',
        companyFacetApplied: Boolean(attempt.companyFacetApplied),
        pastCompanyFacetApplied: Boolean(attempt.pastCompanyFacetApplied),
        schoolFacetApplied: Boolean(attempt.schoolFacetApplied),
      });
    }
    if (!fresh.length || results.length >= maxCandidates) break;
  }
  return { results: results.slice(0, maxCandidates), noResults };
}

async function runLiveAlumniSearchInBrowser(browser, companyName, collegeName, options = {}) {
  // Never search with a saved address or CGPA inside the college name.
  collegeName = cleanCollegeName(collegeName) || String(collegeName || '').trim();
  let page = null;
  const stopped = () => {
    try { return typeof options.shouldStop === 'function' && Boolean(options.shouldStop()); } catch { return false; }
  };
  try {
    page = await browser.newPage();
    const report = (message) => {
      if (typeof options.onProgress !== 'function' || !message) return;
      try { options.onProgress(message); } catch { /* best-effort progress */ }
    };
    if (stopped()) return { results: [], stopped: true };

    let companyId = String(options.companyId || '').trim();
    let companyResolution = null;
    if (!companyId) {
      report(`Confirming the LinkedIn company page for "${companyName}"...`);
      companyId = await resolveLinkedInCompanyId(page, companyName, {
        companyDomain: options.companyDomain || '',
        onProgress: (message) => report(message),
        onOutcome: (outcome) => { companyResolution = outcome; },
        shouldStop: options.shouldStop,
        timeoutMs: options.companyResolveTimeoutMs || 75000,
      });
      if (stopped()) return { results: [], stopped: true };
      if (await isAuthwallPage(page).catch(() => false)) {
        throw Object.assign(new Error('LinkedIn session needs a sign-in. Reconnect LinkedIn on the LinkedIn page, then try again.'), { authwall: true });
      }
      if (!companyId && options.companyDomain && companyResolution?.mismatch) {
        const displayDomain = siteRootDomain(options.companyDomain) || options.companyDomain;
        return {
          results: [],
          companyFacetApplied: false,
          error: `LinkedIn shows a different company website for "${companyName}" than ${displayDomain}.`,
        };
      }
    }

    let schoolId = '';
    try {
      schoolId = await resolveLinkedInSchoolId(page, collegeName, {
        onProgress: (message) => report(message),
        shouldStop: options.shouldStop,
      });
    } catch (err) {
      console.warn(`[RAG Alumni Search] School resolve skipped: ${err?.message || err}`);
    }
    if (stopped()) return { results: [], stopped: true };
    if (await isAuthwallPage(page).catch(() => false)) {
      throw Object.assign(new Error('LinkedIn session needs a sign-in. Reconnect LinkedIn on the LinkedIn page, then try again.'), { authwall: true });
    }

    // Default to Current company + School only so former employees who now
    // work at unrelated companies (e.g. Solera, Persistent, Deloitte) are not
    // pulled in as "alumni at <company>".
    const attempts = buildAlumniSearchUrls({
      companyName,
      collegeName,
      companyId,
      schoolId,
      includePastCompany: Boolean(options.includePastCompany),
    });
    report(`Searching for ${collegeName} alumni who work at "${companyName}"...`);
    const results = [];
    const seen = new Set();
    let companyFacetApplied = Boolean(companyId);
    let pastCompanyFacetApplied = false;
    let schoolFacetApplied = false;
    // Try every search variant: one faceted query can show "No results"
    // while another equivalent query renders alumni, and the company+college
    // keyword fallback catches alumni whose education entry is not linked to
    // the LinkedIn school page. Every candidate is verified on its profile
    // before any invite is sent.
    for (const attempt of attempts) {
      if (stopped()) return { results: [], stopped: true };
      if (results.length) break;
      const isFacetedPair = Boolean(attempt.companyFacetApplied && attempt.schoolFacetApplied);
      try {
        const attemptResult = await scrapeAlumniAttempt(page, attempt, {
          maxCandidates: options.maxCandidates || 15,
          maxPages: 1,
          shouldStop: options.shouldStop,
          report,
        });
        for (const candidate of attemptResult.results) {
          const key = String(candidate.url || '').split('?')[0].replace(/\/$/, '').toLowerCase();
          if (!key || seen.has(key)) continue;
          seen.add(key);
          results.push(candidate);
        }
        if (attemptResult.results.length) {
          companyFacetApplied = Boolean(attempt.companyFacetApplied) && companyFacetApplied;
          if (attempt.pastCompanyFacetApplied) pastCompanyFacetApplied = true;
          schoolFacetApplied = Boolean(attempt.schoolFacetApplied);
        } else if (attemptResult.noResults && isFacetedPair) {
          companyFacetApplied = true;
          schoolFacetApplied = true;
        }
      } catch (err) {
        if (err?.authwall) {
          if (page) { try { await page.close(); } catch { } }
          return { results: [], error: err.message };
        }
        console.warn(`[RAG Alumni Search] Search attempt failed (${attempt.source}): ${err?.message || err}`);
      }
    }
    const noResults = results.length === 0;
    report(noResults
      ? `No ${collegeName} alumni were found at "${companyName}".`
      : `Found ${results.length} potential same-college ${results.length === 1 ? 'alumnus' : 'alumni'} at "${companyName}".`);
    return {
      results,
      companyId: companyId || '',
      companySlug: companyResolution?.slug || String(options.companySlug || '').trim().toLowerCase(),
      linkedinCompanyUrl: companyResolution?.linkedinCompanyUrl
        || String(options.linkedinCompanyUrl || '').trim(),
      schoolId: schoolId || '',
      companyFacetApplied,
      pastCompanyFacetApplied,
      schoolFacetApplied,
      noResults,
      error: null,
    };
  } catch (err) {
    if (stopped() || err?.stopped) return { results: [], stopped: true };
    console.error(`[RAG Alumni Search] Error during live search: ${err.stack || err.message}`);
    return {
      results: [],
      error: err.message,
      transient: err?.transient === true || isTransientNavigationError(err),
    };
  } finally {
    if (page) {
      try { await page.close(); } catch { }
    }
  }
}

/**
 * Search people who work at the target company and match the candidate's
 * college. Reuses the campaign browser when alive; otherwise launches its
 * own headless browser and closes it after the search.
 */
export async function searchLiveAlumni(companyName, collegeName, existingBrowser = null, options = {}) {
  const chromePath = getSystemChromePath();
  const chromeDataDir = liveSearchSessionDir || join(process.cwd(), '.chrome-data');
  if (!chromePath || !existsSync(chromePath)) {
    return { results: [], error: 'Chrome browser not found on this machine.' };
  }
  if (!companyName || !String(companyName).trim() || !collegeName || !String(collegeName).trim()) {
    return { results: [], error: 'Company name and college name are required for alumni search.' };
  }
  const stopped = () => {
    try { return typeof options.shouldStop === 'function' && Boolean(options.shouldStop()); } catch { return false; }
  };
  if (stopped()) return { results: [], stopped: true };
  const attempts = [];

  if (isBrowserAlive(existingBrowser)) {
    try {
      const results = await runLiveAlumniSearchInBrowser(existingBrowser, companyName, collegeName, options);
      if (!results.error || !/closed|disconnected/i.test(results.error) || isBrowserAlive(existingBrowser)) {
        return results;
      }
      attempts.push(`Reused campaign browser failed: ${results.error}`);
    } catch (err) {
      attempts.push(`Reused campaign browser failed: ${err.message}`);
    }
  }

  if (stopped()) return { results: [], stopped: true };
  try {
    if (!isBrowserAlive(liveSearchBrowser)) {
      liveSearchBrowser = await launchLiveSearchBrowser(chromeDataDir, chromePath);
    }
    try {
      const results = await runLiveAlumniSearchInBrowser(liveSearchBrowser, companyName, collegeName, options);
      if (results.error && /closed|disconnected|in use/i.test(results.error)) {
        attempts.push(`Dedicated browser failed: ${results.error}`);
      } else {
        return results;
      }
    } finally {
      try { await liveSearchBrowser.close(); } catch { }
      liveSearchBrowser = null;
    }
  } catch (err) {
    attempts.push(`Dedicated browser launch failed: ${err.message}`);
    liveSearchBrowser = null;
    if (isProfileLockError(err)) {
      attempts.push('The LinkedIn Chrome profile (.chrome-data) is locked by another running automation. Stop the active campaign/tracker and try again.');
    }
  }
  return { results: [], error: attempts.join(' | ') || 'Unknown live alumni search failure' };
}

/**
 * Scrape the user's LinkedIn messaging thread list (live).
 * Returns { threads: [{ participants, lastMessageSnippet, lastMessageFromMe, threadUrl }], error }
 * lastMessageFromMe === false means the OTHER person sent the last message → they replied.
 */
export async function getLiveMessageThreads(existingBrowser = null) {
  const chromePath = getSystemChromePath();
  const chromeDataDir = liveSearchSessionDir || join(process.cwd(), '.chrome-data');
  if (!chromePath || !existsSync(chromePath)) {
    return { threads: [], error: 'Chrome browser not found on this machine.' };
  }

  const attempts = [];

  if (isBrowserAlive(existingBrowser)) {
    try {
      const res = await scrapeMessageThreadsInBrowser(existingBrowser);
      if (!res.error || !/closed|disconnected/i.test(res.error) || isBrowserAlive(existingBrowser)) {
        return res;
      }
      attempts.push(`Reused campaign browser failed: ${res.error}`);
    } catch (e) {
      attempts.push(`Reused campaign browser failed: ${e.message}`);
    }
  }

  try {
    if (!isBrowserAlive(liveSearchBrowser)) {
      liveSearchBrowser = await launchLiveSearchBrowser(chromeDataDir, chromePath);
    }
    try {
      const res = await scrapeMessageThreadsInBrowser(liveSearchBrowser);
      if (res.error && /closed|disconnected|in use/i.test(res.error)) {
        attempts.push(`Dedicated browser failed: ${res.error}`);
      } else {
        return res;
      }
    } finally {
      try { await liveSearchBrowser.close(); } catch { }
      liveSearchBrowser = null;
    }
  } catch (e) {
    attempts.push(`Dedicated browser launch failed: ${e.message}`);
    liveSearchBrowser = null;
    if (isProfileLockError(e)) {
      attempts.push('The LinkedIn Chrome profile (.chrome-data) is locked by another running automation. Stop the active campaign/tracker and try again.');
    }
  }

  return { threads: [], error: attempts.join(' | ') || 'Unknown messaging scrape failure' };
}

async function scrapeMessageThreadsInBrowser(browser) {
  let page = null;
  try {
    page = await browser.newPage();

    console.log('[RAG Live Threads] Navigating to LinkedIn messaging...');
    await page.goto('https://www.linkedin.com/messaging/', { waitUntil: 'domcontentloaded', timeout: 35000 });
    await new Promise((r) => setTimeout(r, 3000));

    if (await isAuthwallPage(page)) {
      console.warn('[RAG Live Threads] ⚠️ LinkedIn session not active (authwall/login page)');
      return { threads: [], error: 'LinkedIn session needs a sign-in. Reconnect LinkedIn on the LinkedIn page, then try again.' };
    }

    const threadScan = await page.evaluate(async () => {
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const readyAt = Date.now();
      while (Date.now() - readyAt < 10000) {
        if (document.querySelectorAll('[class*="msg-conversation"]').length > 0 ||
          document.querySelectorAll('a[href*="/messaging/thread/"]').length > 0) break;
        await sleep(500);
      }
      const seen = new Map();
      const grab = (li, viaLink) => {
        const text = (li.innerText || '').replace(/\\s+/g, ' ').trim();
        const nameEl = li.querySelector('[class*="participant-names"], [class*="participant"]');
        const img = li.querySelector('img[alt]');
        let names = '';
        if (nameEl && nameEl.textContent.trim()) {
          names = nameEl.textContent.replace(/\\s+/g, ' ').trim();
        } else if (img && img.alt && img.alt.trim()) {
          names = img.alt.replace(/\\s+/g, ' ').trim();
        } else {
          names = text.split(' Â· ')[0].split('  ')[0].trim();
        }
        names = names.replace(/\\s+and\\s+you.*$/i, '').trim();
        if (!names || names.length > 100) return;
        const key = names.toLowerCase();
        if (seen.has(key)) return;
        const snippetEl = li.querySelector('[class*="snippet"]');
        const snippet = snippetEl ? snippetEl.textContent.replace(/\\s+/g, ' ').trim() : text.slice(0, 250);
        const fromMe = /^you(?:\s*:|\s+sent\b|\s+reacted\b)/i.test(snippet);
        const link = viaLink || li.querySelector('a[href*="/messaging/thread/"]');
        const threadUrl = link && link.href ? link.href.split('?')[0] : '';
        seen.set(key, {
          participants: names,
          lastMessageSnippet: snippet,
          lastMessageFromMe: fromMe,
          isUnread: /\\bunread\\b/i.test(li.className || ''),
          threadUrl,
        });
      };

      const grabVisible = () => {
        document.querySelectorAll(
          'li.msg-conversation-listitem, .msg-conversation-card, [class*="msg-conversations-container__convo-item"]'
        ).forEach((li) => grab(li, null));
        if (seen.size === 0) {
          document.querySelectorAll('a[href*="/messaging/thread/"]').forEach((a) => {
            const li = a.closest('li') || a.closest('[class*="msg-conversation"]') || a;
            grab(li, a);
          });
        }
      };

      let scrollEl = null;
      let node = document.querySelector('[class*="conversations-list"]');
      while (node) {
        const style = getComputedStyle(node);
        if ((style.overflowY === 'auto' || style.overflowY === 'scroll') && node.scrollHeight > node.clientHeight + 50) {
          scrollEl = node;
          break;
        }
        node = node.parentElement;
      }

      grabVisible();
      let stagnant = 0;
      for (let round = 0; round < 60 && stagnant < 5; round += 1) {
        if (scrollEl) scrollEl.scrollTop += Math.max(500, scrollEl.clientHeight * 0.9);
        else window.scrollBy(0, 900);
        await sleep(700);
        const before = seen.size;
        grabVisible();
        stagnant = seen.size === before ? stagnant + 1 : 0;
      }

      const hasExplicitEmptyState = /no messages yet|no conversations|you don't have any messages|start a conversation/i.test(
        String(document.body?.innerText || ''),
      );
      return { threads: Array.from(seen.values()), hasExplicitEmptyState };
    }).catch((error) => ({ threads: [], hasExplicitEmptyState: false, scanError: error.message }));

    const threads = threadScan.threads;
    const hasExplicitEmptyState = threadScan.hasExplicitEmptyState;
    if (threadScan.scanError) throw new Error(threadScan.scanError);

    console.log(`[RAG Live Threads] Found ${threads.length} message threads`);
    return {
      threads,
      empty: threads.length === 0 && hasExplicitEmptyState,
      error: threads.length === 0 && !hasExplicitEmptyState
        ? 'LinkedIn did not show any readable message threads or a confirmed empty inbox. The conversation list may not have loaded.'
        : null,
    };
  } catch (err) {
    console.error(`[RAG Live Threads] Error: ${err.stack || err.message}`);
    return { threads: [], error: err.message };
  } finally {
    if (page) {
      try { await page.close(); } catch { }
    }
  }
}

/**
 * Find which of the given connections have replied in LinkedIn messaging.
 * 1. Deep-scroll the messaging thread list to load history
 * 2. Match thread participants against the connection names
 * 3. Open each matched thread and scan the message history:
 *    - message groups authored by the contact, OR
 *    - collapsed history markers ("<Contact> sent the following messages")
 * Returns { replies: [{ connectionName, threadName, lastMessageFromMe, snippet, replied, theirMessage }], threadsTotal, error }
 */
export async function findCompanyMessageReplies(connectionNames, existingBrowser = null) {
  const chromePath = getSystemChromePath();
  const chromeDataDir = liveSearchSessionDir || join(process.cwd(), '.chrome-data');
  if (!chromePath || !existsSync(chromePath)) {
    return { replies: [], threadsTotal: 0, error: 'Chrome browser not found on this machine.' };
  }
  if (!Array.isArray(connectionNames) || connectionNames.length === 0) {
    return { replies: [], threadsTotal: 0, error: null };
  }

  const attempts = [];

  if (isBrowserAlive(existingBrowser)) {
    try {
      const res = await runReplyScanInBrowser(existingBrowser, connectionNames);
      if (!res.error || !/closed|disconnected/i.test(res.error) || isBrowserAlive(existingBrowser)) {
        return res;
      }
      attempts.push(`Reused campaign browser failed: ${res.error}`);
    } catch (e) {
      attempts.push(`Reused campaign browser failed: ${e.message}`);
    }
  }

  try {
    if (!isBrowserAlive(liveSearchBrowser)) {
      liveSearchBrowser = await launchLiveSearchBrowser(chromeDataDir, chromePath);
    }
    try {
      let res = await runReplyScanInBrowser(liveSearchBrowser, connectionNames);
      // Long scans can lose their execution context (SPA navigation mid-scan,
      // tab crash) — retry once with a fresh page before giving up
      if (res.error && /detached|closed|destroyed|crash/i.test(res.error)) {
        console.warn('[RAG Reply Scan] Execution context lost — retrying once...');
        res = await runReplyScanInBrowser(liveSearchBrowser, connectionNames);
      }
      if (res.error && /closed|disconnected|in use/i.test(res.error)) {
        attempts.push(`Dedicated browser failed: ${res.error}`);
      } else {
        return res;
      }
    } finally {
      // Always release the profile lock — otherwise campaign/tracker
      // Chrome launches fail with "Failed to launch the browser process"
      try { await liveSearchBrowser.close(); } catch { }
      liveSearchBrowser = null;
    }
  } catch (e) {
    attempts.push(`Dedicated browser launch failed: ${e.message}`);
    liveSearchBrowser = null;
    if (isProfileLockError(e)) {
      attempts.push('The LinkedIn Chrome profile (.chrome-data) is locked by another running automation. Stop the active campaign/tracker and try again.');
    }
  }

  return { replies: [], threadsTotal: 0, error: attempts.join(' | ') || 'Unknown messaging scan failure' };
}

async function runReplyScanInBrowser(browser, connectionNames) {
  let page = null;
  try {
    page = await browser.newPage();

    console.log('[RAG Reply Scan] Navigating to LinkedIn messaging...');
    await page.goto('https://www.linkedin.com/messaging/', { waitUntil: 'domcontentloaded', timeout: 45000 });
    await new Promise((r) => setTimeout(r, 4000));

    if (await isAuthwallPage(page)) {
      return { replies: [], threadsTotal: 0, error: 'LinkedIn session needs a sign-in. Reconnect LinkedIn on the LinkedIn page, then try again.' };
    }

    // Step 1: click the "Connections" filter chip (threads with connections

    // Step 1a: click the "Connections" filter chip (threads with connections
    // only — much smaller list)
    await page.evaluate(() => {
      const chips = Array.from(document.querySelectorAll('button, [role="button"], li'));
      const chip = chips.find((el) => el.textContent.trim().toLowerCase() === 'connections');
      if (chip) chip.click();
    }).catch(() => { });
    await new Promise((r) => setTimeout(r, 3500));

    // Step 1b: deep-scroll in CHUNKS — if the execution context is lost
    // mid-scan (SPA navigation/tab crash), we keep whatever was collected
    const threadMap = new Map();
    const maxRounds = 60;
    let stagnant = 0;
    for (let chunk = 0; chunk < maxRounds && stagnant < 5; chunk += 10) {
      let chunkThreads = [];
      try {
        chunkThreads = await page.evaluate(async () => {
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

          let scrollEl = null;
          let node = document.querySelector('[class*="conversations-list"]');
          while (node) {
            const st = getComputedStyle(node);
            if ((st.overflowY === 'auto' || st.overflowY === 'scroll') && node.scrollHeight > node.clientHeight + 50) {
              scrollEl = node;
              break;
            }
            node = node.parentElement;
          }

          const seen = new Map();
          const grab = () => {
            document.querySelectorAll(
              'li.msg-conversation-listitem, .msg-conversation-card, [class*="msg-conversations-container__convo-item"]'
            ).forEach((li) => {
              const nameEl = li.querySelector('[class*="participant-names"], [class*="participant"]');
              if (!nameEl) return;
              let names = nameEl.textContent.replace(/\s+/g, ' ').trim();
              names = names.replace(/\s+and\s+you.*$/i, '').trim();
              if (!names || names.length > 100) return;
              const key = names.toLowerCase();
              if (seen.has(key)) return;
              const snippetEl = li.querySelector('[class*="snippet"]');
              const snippet = snippetEl ? snippetEl.textContent.replace(/\s+/g, ' ').trim() : '';
              seen.set(key, {
                participants: names,
                lastMessageSnippet: snippet,
                lastMessageFromMe: /^you(?:\s*:|\s+sent\b|\s+reacted\b)/i.test(snippet),
                isUnread: /\bunread\b/i.test(li.className || ''),
              });
            });
          };

          grab();
          for (let i = 0; i < 10; i++) {
            if (scrollEl) scrollEl.scrollTop += scrollEl.clientHeight * 0.9;
            else window.scrollBy(0, 800);
            await sleep(800);
            grab();
          }
          return Array.from(seen.values());
        });
      } catch (e) {
        console.warn(`[RAG Reply Scan] Chunk ${chunk} failed (${e.message}) — continuing with collected threads`);
        break;
      }
      const before = threadMap.size;
      for (const t of chunkThreads) {
        if (!threadMap.has(t.participants.toLowerCase())) threadMap.set(t.participants.toLowerCase(), t);
      }
      stagnant = threadMap.size === before ? stagnant + 1 : 0;
    }
    const threads = Array.from(threadMap.values());

    console.log(`[RAG Reply Scan] Loaded ${threads.length} message threads from history`);

    // Step 2: match thread participants against the connection names
    // (strict: full-name containment, or first AND last token both equal —
    // first-name-only matching causes false positives like Mohit Kishore <-> Mohit Paddhariya)
    const norm = (s) => (s || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const tokens = (s) => norm(s).split(' ').filter((w) => w.length > 1);
    const matches = [];
    for (const cname of connectionNames.slice(0, 20)) {
      const cn = norm(cname);
      if (!cn) continue;
      const th = threads.find((t) => {
        const tn = norm(t.participants);
        if (tn === cn) return true;
        if (tn.includes(cn) || cn.includes(tn)) return true;
        const ct = tokens(cname);
        const tt = tokens(t.participants);
        if (ct.length >= 2 && tt.length >= 2) {
          return ct[0] === tt[0] && ct[ct.length - 1] === tt[tt.length - 1];
        }
        return false;
      });
      if (th) matches.push({ connection: cname, thread: th });
    }
    console.log(`[RAG Reply Scan] ${matches.length} of the given connections have message threads`);

    // Helper: locate a participant element in the sidebar (scrolling if needed)
    // and mark it so Node can perform a REAL mouse click on it.
    // Synthetic el.click() does NOT navigate LinkedIn's SPA.
    const locateAndMark = async (contactName) => {
      const found = await page.evaluate(async (name) => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const norm = (s) => (s || '').toLowerCase().replace(/\s+/g, ' ').trim();
        const cn = norm(name);
        const cnTokens = cn.split(' ').filter((w) => w.length > 1);

        document.querySelectorAll('[data-rag-target]').forEach((el) => el.removeAttribute('data-rag-target'));

        const isTarget = (t) => {
          if (!t) return false;
          if (t.includes(cn) || cn.includes(t)) return true;
          const tt = t.split(' ').filter((w) => w.length > 1);
          return cnTokens.length >= 2 && tt.length >= 2 && cnTokens[0] === tt[0] && cnTokens[cnTokens.length - 1] === tt[tt.length - 1];
        };

        let scrollEl = null;
        let node = document.querySelector('[class*="conversations-list"]');
        while (node) {
          const st = getComputedStyle(node);
          if ((st.overflowY === 'auto' || st.overflowY === 'scroll') && node.scrollHeight > node.clientHeight + 50) {
            scrollEl = node;
            break;
          }
          node = node.parentElement;
        }

        const findEl = () => {
          const items = Array.from(document.querySelectorAll('[class*="participant-names"]'));
          return items.find((n) => isTarget(norm(n.textContent)));
        };

        let el = findEl();
        if (!el && scrollEl) {
          let stagnant = 0;
          let rounds = 0;
          while (!el && stagnant < 4 && rounds < 55) {
            scrollEl.scrollTop += scrollEl.clientHeight * 0.9;
            await sleep(600);
            rounds++;
            const before = document.querySelectorAll('[class*="participant-names"]').length;
            el = findEl();
            if (!el && document.querySelectorAll('[class*="participant-names"]').length === before) stagnant++;
            else if (!el) stagnant = 0;
          }
        }
        if (!el) return false;
        el.setAttribute('data-rag-target', '1');
        return true;
      }, contactName);

      if (!found) return null;
      return page.$('[data-rag-target="1"]');
    };

    // Helper: capture the message-pane signature (detects when the pane
    // actually switches to the clicked thread — avoids stale reads)
    const paneSignature = async () => page.evaluate(() => {
      const bodies = document.querySelectorAll('[class*="event-listitem__body"]');
      return bodies.length + ':' + (bodies.length ? bodies[bodies.length - 1].textContent.trim().slice(0, 60) : '');
    }).catch(() => 'err');

    // Step 3: open each matched thread (REAL mouse click) and scan history
    // for messages authored by the contact
    const replies = [];
    for (const m of matches.slice(0, 6)) {
      const beforeSig = await paneSignature();
      const handle = await locateAndMark(m.thread.participants);
      if (!handle) {
        replies.push({
          connectionName: m.connection,
          threadName: m.thread.participants,
          lastMessageFromMe: m.thread.lastMessageFromMe,
          snippet: m.thread.lastMessageSnippet,
          replied: !m.thread.lastMessageFromMe,
          theirMessage: m.thread.lastMessageFromMe ? null : m.thread.lastMessageSnippet.replace(/^[^:]{0,60}:\s*/, ''),
        });
        continue;
      }

      await handle.click(); // real mouse click (mousedown/mouseup/click)
      // wait until the pane content actually changes (or ~10s)
      for (let i = 0; i < 10; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        const sig = await paneSignature();
        if (sig !== beforeSig) break;
      }
      await new Promise((r) => setTimeout(r, 1500));

      const scan = await page.evaluate(async (contactName) => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const norm = (s) => (s || '').toLowerCase().replace(/\s+/g, ' ').trim();
        const cn = norm(contactName);
        const cnTokens = cn.split(' ').filter((w) => w.length > 1);
        const lastToken = cnTokens[cnTokens.length - 1];

        const findTheirMessage = () => {
          let theirLast = null;
          let lastAuthor = '';
          // Iterate message bodies; the author name lives on the enclosing
          // event <li> (group header). Continuation messages inherit the
          // previous author. Collapsed history markers say
          // "<Name> sent the following messages at ..."
          const bodies = document.querySelectorAll('[class*="event-listitem__body"]');
          bodies.forEach((b) => {
            const eventLi = b.closest('li[class*="message-list__event"]') || b.closest('li') || b.parentElement;
            const liText = norm(eventLi ? eventLi.innerText : '');
            if (liText.includes('sent the following messages')) {
              const markerName = liText.split('sent the following')[0].trim();
              if (markerName && markerName.length > 2 && markerName.length < 60) lastAuthor = markerName;
            }
            const nameEl = eventLi ? eventLi.querySelector('[class*="group__name"]') : null;
            if (nameEl && nameEl.textContent.trim()) lastAuthor = norm(nameEl.textContent);

            const authorIsContact = lastAuthor && (
              lastAuthor === cn || lastAuthor.includes(cn) || cn.includes(lastAuthor) ||
              (cnTokens.length >= 2 && lastAuthor.split(' ').filter((w) => w.length > 1).length >= 2 &&
                lastAuthor.split(' ')[0] === cnTokens[0] && lastAuthor.split(' ').slice(-1)[0] === lastToken)
            );
            if (authorIsContact) {
              const txt = b.textContent.trim();
              // Ignore our own outgoing messages ("You: ...")
              if (txt && txt.length > 1 && !/^you\b/i.test(norm(txt))) theirLast = txt.slice(0, 400);
            }
          });
          return theirLast;
        };

        let theirMsg = findTheirMessage();

        // Scroll the message list up to lazy-load older history
        if (!theirMsg) {
          const listEl = document.querySelector('ul[class*="message-list"]') || document.querySelector('[class*="message-list-content"]');
          for (let i = 0; i < 6 && !theirMsg; i++) {
            if (listEl) listEl.scrollTop = 0;
            else window.scrollBy(0, -900);
            await sleep(1300);
            theirMsg = findTheirMessage();
          }
        }

        return { theirMessage: theirMsg };
      }, m.thread.participants);

      const theirLastFromSnippet = m.thread.lastMessageFromMe
        ? null
        : m.thread.lastMessageSnippet.replace(/^[^:]{0,60}:\s*/, '');

      replies.push({
        connectionName: m.connection,
        threadName: m.thread.participants,
        lastMessageFromMe: m.thread.lastMessageFromMe,
        snippet: m.thread.lastMessageSnippet,
        replied: !m.thread.lastMessageFromMe || !!scan.theirMessage,
        theirMessage: scan.theirMessage || theirLastFromSnippet,
      });
    }

    console.log(`[RAG Reply Scan] ${replies.filter((r) => r.replied).length} replied of ${replies.length} matched threads`);
    return { replies, threadsTotal: threads.length, error: null };
  } catch (err) {
    console.error(`[RAG Reply Scan] Error: ${err.stack || err.message}`);
    return { replies: [], threadsTotal: 0, error: err.message };
  } finally {
    if (page) {
      try { await page.close(); } catch { }
    }
  }
}

/* ── Live conversation: read a thread and send a reply ──────────────
 * Both helpers open the user's saved LinkedIn session, find the thread for
 * one person, and work on the real messaging page. Reading returns the full
 * conversation so the UI can show it and the AI can reply in context.
 */

async function withLivePage(existingBrowser, task, { retry = 0 } = {}) {
  const chromePath = getSystemChromePath();
  const chromeDataDir = liveSearchSessionDir || join(process.cwd(), '.chrome-data');
  if (!chromePath || !existsSync(chromePath)) {
    return { error: 'Chrome browser not found on this machine.' };
  }

  let lastError = null;

  // A campaign tab can close mid-read (protocol error), so a read gets one
  // extra pass. Sends never retry: a message may already have gone out.
  for (let attempt = 0; attempt <= retry; attempt += 1) {
    if (isBrowserAlive(existingBrowser)) {
      try {
        return await task(existingBrowser, true);
      } catch (err) {
        lastError = err;
        // Anything that is not a dead-tab/transport failure is a real answer
        // (auth wall, thread not found) — do not retry it.
        if (!isTransportError(err) && !/closed|disconnected/i.test(err.message || '')) {
          return { error: friendlyLiveError(err) };
        }
        // The profile is still owned by the campaign, so launching a second
        // Chrome would only fail the lock. Retry with a fresh tab instead.
        if (attempt < retry) continue;
        break;
      }
    }

    let launchedHere = false;
    let browser = null;
    try {
      const cached = isBrowserAlive(liveSearchBrowser) ? liveSearchBrowser : null;
      if (cached) {
        browser = cached;
      } else {
        browser = await launchLiveSearchBrowser(chromeDataDir, chromePath);
        liveSearchBrowser = browser;
        launchedHere = true;
      }
      return await task(browser, true);
    } catch (err) {
      lastError = err;
      if (isProfileLockError(err)) break;
      if (!isTransportError(err)) return { error: friendlyLiveError(err) };
      // A dead cached browser would fail the same way again — drop it.
      if (!launchedHere) {
        try { await browser.close(); } catch { }
        if (liveSearchBrowser === browser) liveSearchBrowser = null;
      }
    } finally {
      if (launchedHere) {
        try { await browser.close(); } catch { }
        if (liveSearchBrowser === browser) liveSearchBrowser = null;
      }
    }
  }

  return { error: friendlyLiveError(lastError) };
}

/** Fallback: open a person's profile and press its Message button. */
async function openThreadViaProfile(page, personName, profileUrl) {
  const url = String(profileUrl || '').trim();
  if (!url || !/linkedin\.com\/in\//.test(url)) {
    return {
      code: 'no_thread',
      error: `No LinkedIn message thread with ${personName} yet — the conversation opens once they accept the connection request.`,
    };
  }

  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => { });
  await new Promise((r) => setTimeout(r, 3500));

  if (await isAuthwallPage(page)) {
    return { error: 'LinkedIn session not active — reconnect your LinkedIn account and try again.' };
  }

  const clicked = await evaluateWithRetry(page, () => {
    const buttons = Array.from(document.querySelectorAll('button, a'));
    const button = buttons.find((el) => {
      const text = String(el.innerText || '').replace(/\s+/g, ' ').trim();
      if (!/^message$/i.test(text)) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 5 && rect.height > 5;
    });
    if (!button) return false;
    button.click();
    return true;
  });

  if (!clicked) {
    // Messaging is only available with a 1st-degree connection. Pending or
    // withdrawn invitations have no thread, which is a normal state.
    return {
      code: 'no_thread',
      error: `No LinkedIn message thread with ${personName} yet — messaging opens after they accept your invitation.`,
    };
  }

  const navigated = await page.waitForFunction(
    () => /\/messaging\/thread\//.test(location.href),
    { timeout: 15000 },
  ).then(() => true).catch(() => false);

  if (!navigated) {
    return {
      code: 'no_thread',
      error: `LinkedIn did not open a conversation with ${personName}. Open it on LinkedIn to check, then tap Refresh.`,
    };
  }

  // "/messaging/thread/new/" means LinkedIn found no history with this person —
  // the saved profile link is stale or the thread lives under another account.
  if (/\/messaging\/thread\/new\//.test(page.url())) {
    return {
      code: 'no_thread',
      error: `LinkedIn has no message history with ${personName} on this account. If the conversation exists, open it on LinkedIn first, then tap Refresh.`,
    };
  }

  for (let i = 0; i < 12; i += 1) {
    const ready = await evaluateWithRetry(page, () => Boolean(
      document.querySelector('[class*="message-list"]') ||
      document.querySelector('.msg-form__contenteditable') ||
      document.querySelector('div[contenteditable="true"][role="textbox"]')
    )).catch(() => false);
    if (ready) break;
    await new Promise((r) => setTimeout(r, 800));
  }
  await new Promise((r) => setTimeout(r, 1200));
  return { ok: true };
}

/** Open the messaging page and click the thread whose participants match. */
async function openMessagingThread(browser, personName, profileUrl = '') {
  const page = await browser.newPage();
  await page.goto('https://www.linkedin.com/messaging/', { waitUntil: 'domcontentloaded', timeout: 45000 });
  await new Promise((r) => setTimeout(r, 3500));

  if (await isAuthwallPage(page)) {
    await page.close();
    return { error: 'LinkedIn session not active — reconnect your LinkedIn account and try again.' };
  }

  const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const tokens = (s) => norm(s).split(' ').filter((w) => w.length > 1);
  const target = norm(personName);
  const targetTokens = tokens(personName);

  const findAndMark = () => evaluateWithRetry(page, ({ target, targetTokens }) => {
    const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
    document.querySelectorAll('[data-hamzooh-thread]').forEach((el) => el.removeAttribute('data-hamzooh-thread'));
    const isTarget = (text) => {
      const value = norm(text);
      if (!value) return false;
      if (value === target || value.includes(target) || target.includes(value)) return true;
      const parts = value.split(' ').filter((w) => w.length > 1);
      return targetTokens.length >= 2 && parts.length >= 2 &&
        parts[0] === targetTokens[0] && parts[parts.length - 1] === targetTokens[targetTokens.length - 1];
    };
    const items = Array.from(document.querySelectorAll('[class*="participant-names"], li.msg-conversation-listitem'));
    const hit = items.find((el) => isTarget(el.textContent));
    if (!hit) return false;
    const row = hit.closest('li') || hit;
    row.setAttribute('data-hamzooh-thread', '1');
    return true;
  }, { target, targetTokens }, { attempts: 2, delay: 400 });

  let found = await findAndMark().catch(() => false);
  if (!found) {
    // Scroll the conversation list until the person shows up. The inbox is
    // long (a few hundred threads) and loads in pages, so keep going while the
    // list actually moves instead of stopping at an arbitrary pass count.
    let stalled = 0;
    for (let i = 0; i < 40 && !found && stalled < 3; i += 1) {
      const moved = await evaluateWithRetry(page, () => {
        let node = document.querySelector('[class*="conversations-list"]');
        while (node) {
          const st = getComputedStyle(node);
          if ((st.overflowY === 'auto' || st.overflowY === 'scroll') && node.scrollHeight > node.clientHeight + 50) {
            const before = node.scrollTop;
            node.scrollTop += node.clientHeight * 0.9;
            return node.scrollTop > before;
          }
          node = node.parentElement;
        }
        const before = window.scrollY;
        window.scrollBy(0, 1200);
        return window.scrollY > before;
      }, undefined, { attempts: 2, delay: 400 }).catch(() => false);
      await new Promise((r) => setTimeout(r, 850));
      found = await findAndMark().catch(() => false);
      stalled = moved || found ? 0 : stalled + 1;
    }
  }

  if (!found) {
    // The inbox only lists recent threads, and the list is virtualised. Use
    // LinkedIn's own message search before giving up: without it a thread that
    // exists but sits far down the inbox came back as "did not open a
    // conversation" and the panel showed the saved copy only.
    const searchMarked = await evaluateWithRetry(page, () => {
      document.querySelectorAll('[data-hamzooh-search]').forEach((el) => el.removeAttribute('data-hamzooh-search'));
      const input = Array.from(document.querySelectorAll('input')).find((el) => {
        if (el.type && !/^(search|text)$/i.test(el.type)) return false;
        const hint = `${el.getAttribute('placeholder') || ''} ${el.getAttribute('aria-label') || ''} ${el.id || ''}`;
        if (!/search/i.test(hint) || /job|people|post/i.test(hint)) return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 10 && rect.height > 5;
      });
      if (!input) return false;
      input.setAttribute('data-hamzooh-search', '1');
      return true;
    }, undefined, { attempts: 2, delay: 400 }).catch(() => false);

    if (searchMarked) {
      try {
        await page.click('[data-hamzooh-search]');
        await new Promise((r) => setTimeout(r, 300));
        await page.keyboard.type(personName.slice(0, 40), { delay: 25 });
        await new Promise((r) => setTimeout(r, 1800));
        found = await findAndMark().catch(() => false);
        if (!found) {
          await page.keyboard.press('Enter').catch(() => { });
          await new Promise((r) => setTimeout(r, 2200));
          found = await findAndMark().catch(() => false);
        }
        await evaluateWithRetry(page, () => {
          document.querySelectorAll('[data-hamzooh-search]').forEach((el) => el.removeAttribute('data-hamzooh-search'));
        }).catch(() => false);
      } catch { }
    }
  }

  if (!found) {
    // Last resort: open the profile and use its Message button. This works for
    // threads the inbox list never renders (very old, archived or unread-muted).
    const opened = await openThreadViaProfile(page, personName, profileUrl);
    if (opened.error) {
      await page.close().catch(() => { });
      return { code: opened.code || '', error: opened.error };
    }
    return { page };
  }

  const handle = await page.$('[data-hamzooh-thread="1"]');
  if (!handle) {
    await page.close();
    return { error: `Could not open the conversation with ${personName}.` };
  }

  await handle.click();
  // Wait for the message pane to render (composer or message list).
  let paneReady = false;
  for (let i = 0; i < 12; i += 1) {
    paneReady = await evaluateWithRetry(page, () => Boolean(
      document.querySelector('[class*="message-list"]') ||
      document.querySelector('.msg-form__contenteditable') ||
      document.querySelector('div[contenteditable="true"][role="textbox"]')
    )).catch(() => false);
    if (paneReady) break;
    await new Promise((r) => setTimeout(r, 800));
  }
  if (!paneReady) {
    // The click registered but no conversation appeared: open it through the
    // profile's Message button instead of handing back an empty pane (that used
    // to end as "LinkedIn did not open a conversation").
    const opened = await openThreadViaProfile(page, personName, profileUrl);
    if (opened.error) return { code: opened.code || '', error: opened.error };
    return { page };
  }
  await new Promise((r) => setTimeout(r, 1200));
  return { page };
}

/**
 * Read the whole conversation with one person.
 * Returns { messages: [{ direction: 'in'|'out', author, text, at }], error }
 */export async function readLinkedInThread(personName, existingBrowser = null, profileUrl = '') {
  if (!String(personName || '').trim()) return { messages: [], error: 'A contact name is required.' };

  const result = await withLivePage(existingBrowser, async (browser) => {
    const opened = await openMessagingThread(browser, personName, profileUrl);
    if (opened.error) return { messages: [], error: opened.error, code: opened.code || '' };
    const { page } = opened;
    try {
      // Scrape in short passes instead of one long evaluate. LinkedIn's SPA
      // re-renders the list while older history loads, and a single detached
      // frame used to throw away every message already read. One pass per
      // call means a detach costs at most the current scroll step.
      // LinkedIn repeats the sender inside its own node ("Rahul Kapase Rahul
      // Kapase"), which then showed the name twice in the bubble header.
      const GRAB = () => {
        const tidyAuthorName = (raw) => {
          const value = String(raw || '').replace(/\s+/g, ' ').trim();
          if (!value) return '';
          const words = value.split(' ');
          if (words.length % 2 === 0) {
            const half = words.length / 2;
            if (words.slice(0, half).join(' ') === words.slice(half).join(' ')) return words.slice(0, half).join(' ');
          }
          return value;
        };
        const ROW = 'li[class*="message-list__event"], li.msg-s-message-list__event, [class*="msg-s-event-listitem"]';
        // The body lives inside the row as `msg-s-event-listitem__body`, and
        // `[class*=…]` matches that child too. Collecting both rendered every
        // message twice: the child has no timestamp, so it slipped past the
        // de-dupe below. Keep only the outermost row of each message.
        const nodes = Array.from(document.querySelectorAll(ROW))
          .filter((node) => !node.parentElement?.closest(ROW));
        return nodes.map((node) => {
          const bodyEl = node.querySelector('[class*="event-listitem__body"], [class*="msg-s-event-listitem__body"]');
          const nameEl = node.querySelector('[class*="group__name"], [class*="msg-s-message-group__name"]');
          const headerEl = node.querySelector('[class*="event-listitem__header"], time');
          return {
            text: bodyEl ? String(bodyEl.textContent || '').replace(/\s+/g, ' ').trim() : '',
            author: nameEl ? tidyAuthorName(nameEl.textContent) : '',
            header: headerEl ? String(headerEl.textContent || headerEl.getAttribute('datetime') || '').replace(/\s+/g, ' ').trim() : '',
            liText: String(node.innerText || '').replace(/\s+/g, ' ').trim(),
          };
        }).filter((item) => item.text);
      };

      // Order matters: the pane renders oldest → newest, and each scroll pass
      // brings in a *newer-less* block. Insert every fresh message at the spot
      // where it sits relative to messages already collected, so the thread
      // reads top-to-bottom no matter how many passes it took to load.
      const collected = [];
      const keyOf = (item) => `${item.text.slice(0, 120)}|${item.author}|${item.header || ''}`;
      const merge = (batch) => {
        let added = 0;
        let cursor = -1;
        for (const item of batch) {
          const key = keyOf(item);
          const existing = collected.findIndex((entry) => keyOf(entry) === key);
          if (existing !== -1) {
            cursor = existing;
            continue;
          }
          const at = cursor + 1;
          collected.splice(at, 0, item);
          cursor = at;
          added += 1;
        }
        return added;
      };

      // Keep scrolling to the top while LinkedIn keeps handing back older
      // messages. A thread must never stop at the messages of the first screen.
      let idlePasses = 0;
      try {
        merge(await evaluateWithRetry(page, GRAB));
        for (let i = 0; i < 60 && idlePasses < 2; i += 1) {
          const moved = await evaluateWithRetry(page, () => {
            // Find the element that really scrolls the messages: walk up from a
            // message node, because the scroll container changes between
            // LinkedIn builds and is not always the <ul>.
            const node = document.querySelector('li[class*="message-list__event"], [class*="msg-s-event-listitem"]');
            let scroller = node ? node.parentElement : null;
            while (scroller && scroller !== document.body) {
              const style = getComputedStyle(scroller);
              if ((style.overflowY === 'auto' || style.overflowY === 'scroll') &&
                scroller.scrollHeight > scroller.clientHeight + 20) {
                const before = scroller.scrollTop;
                scroller.scrollTop = Math.max(0, before - Math.max(200, scroller.clientHeight * 0.9));
                scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
                return scroller.scrollTop < before;
              }
              scroller = scroller.parentElement;
            }
            const list = document.querySelector('ul[class*="message-list"], [class*="message-list-content"]');
            if (list) {
              const before = list.scrollTop;
              list.scrollTop = Math.max(0, before - Math.max(200, list.clientHeight * 0.9));
              return list.scrollTop < before;
            }
            const before = window.scrollY;
            window.scrollBy(0, -900);
            return window.scrollY < before;
          }).catch(() => false);

          // Older messages arrive after the scroll, not with it.
          await delayMs(1100);

          let added = 0;
          try {
            added = merge(await evaluateWithRetry(page, GRAB));
          } catch (err) {
            // A detach during an older-history pass must not discard the thread.
            if (!isTransportError(err)) throw err;
            added = 0;
          }

          if (added > 0 || moved) idlePasses = 0;
          else idlePasses += 1;
        }
      } catch (err) {
        if (!isTransportError(err) || !collected.length) throw err;
        // Keep what was read: a long conversation missing its last screen is
        // still the conversation. The next refresh starts from the saved copy.
      }
      const messages = collected;

      // Read receipts: LinkedIn renders "Seen"/"Delivered" only under the last
      // outgoing message group, and only inside the message list container.
      const receipt = await evaluateWithRetry(page, () => {
        const list = document.querySelector('ul[class*="message-list"], [class*="message-list-content"]') || document.body;
        const texts = Array.from(list.querySelectorAll('[class*="status"], [class*="timestamp"], [class*="receipt"], [class*="caption"]'))
          .map((el) => String(el.textContent || '').replace(/\s+/g, ' ').trim())
          .filter((text) => text && text.length < 30);
        return {
          seen: texts.some((text) => /\bseen\b/i.test(text)),
          delivered: texts.some((text) => /\bdelivered\b/i.test(text)),
        };
      }).catch(() => ({ seen: false, delivered: false }));

      // Decide direction. LinkedIn prints the sender's real name, so "You" is
      // not reliable — anything not naming the contact came from the signed-in
      // user. Group headers are skipped on continuation messages, so inherit
      // the previous author when a body has none.
      const normName = (s) => String(s || '').toLowerCase().replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim();
      const targetName = normName(personName);
      const targetTokens = targetName.split(' ').filter((w) => w.length > 1);
      const isContact = (author) => {
        const value = normName(author);
        if (!value) return false;
        if (value === targetName || value.includes(targetName) || targetName.includes(value)) return true;
        const parts = value.split(' ').filter((w) => w.length > 1);
        return targetTokens.length >= 2 && parts.length >= 2 &&
          parts[0] === targetTokens[0] && parts[parts.length - 1] === targetTokens[targetTokens.length - 1];
      };

      let lastOutgoing = null;
      const cleaned = messages.map((item) => {
        const author = String(item.author || '').replace(/\s+/g, ' ').trim();
        const li = String(item.liText || '');
        let outgoing;
        if (author) {
          outgoing = !isContact(author) && !/\b(?:sent the following messages|said)\b/i.test(author);
          lastOutgoing = outgoing;
        } else if (/^you\b/i.test(li)) {
          outgoing = true;
          lastOutgoing = true;
        } else if (lastOutgoing !== null) {
          outgoing = lastOutgoing;
        } else {
          outgoing = false;
        }
        return {
          direction: outgoing ? 'out' : 'in',
          author: outgoing ? 'You' : (isContact(author) ? personName : (author || personName)),
          text: item.text,
          at: item.header || '',
        };
      });
      // LinkedIn renders newest at the bottom. De-dupe every scroll pass — and
      // any row that came back without a timestamp, which is how a duplicated
      // node used to survive as a second copy of the same line.
      // LinkedIn prints "Sep 16, 8:15 PM" on one pass and "8:15 PM" on the
      // next, so equal clock times count as the same message too.
      const clockOf = (value) => {
        const match = String(value || '').match(/(\d{1,2}):(\d{2})\s*([ap]m)?/i);
        return match ? `${match[1]}:${match[2]}${match[3] ? match[3].toLowerCase() : ''}` : '';
      };
      const sameMessage = (a, b) => a.text === b.text && a.direction === b.direction
        && (a.at === b.at || !a.at || !b.at || clockOf(a.at) === clockOf(b.at));
      const unique = [];
      cleaned.forEach((message) => {
        if (unique.some((entry) => sameMessage(entry, message))) return;
        unique.push(message);
      });
      return { messages: unique, seenByThem: Boolean(receipt.seen), delivered: Boolean(receipt.delivered), error: null };
    } finally {
      try { await page.close(); } catch { }
    }
  }, { retry: 1 });

  if (result?.error) return { messages: [], error: result.error, code: result.code || '' };
  return {
    messages: result?.messages || [],
    seenByThem: Boolean(result?.seenByThem),
    delivered: Boolean(result?.delivered),
    code: '',
    error: null,
  };
}

/**
 * Send a message in the existing conversation with one person.
 * Returns { ok, sent, error }
 */
export async function sendLinkedInMessage(personName, text, existingBrowser = null, profileUrl = '') {
  const body = String(text || '').trim();
  if (!body) return { ok: false, error: 'Write a message before sending.' };

  const result = await withLivePage(existingBrowser, async (browser) => {
    const opened = await openMessagingThread(browser, personName, profileUrl);
    if (opened.error) return { ok: false, code: opened.code || '', error: opened.error };
    const { page } = opened;
    try {
      const box = await page.evaluate(() => {
        const candidates = Array.from(document.querySelectorAll(
          'div[contenteditable="true"][role="textbox"], .msg-form__contenteditable, [contenteditable="true"]'
        )).filter((el) => {
          const st = getComputedStyle(el);
          if (st.display === 'none' || st.visibility === 'hidden') return false;
          const rect = el.getBoundingClientRect();
          return rect.width > 20 && rect.height > 10;
        });
        const target = candidates[candidates.length - 1];
        if (!target) return null;
        target.scrollIntoView({ block: 'center' });
        const rect = target.getBoundingClientRect();
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      });

      if (!box) return { ok: false, error: 'LinkedIn message box not found in this conversation.' };

      await page.mouse.click(box.x, box.y);
      await new Promise((r) => setTimeout(r, 600));
      // typing line by line keeps LinkedIn's editor from merging lines
      for (const [index, line] of body.split('\n').entries()) {
        if (index > 0) await page.keyboard.down('Shift'), await page.keyboard.press('Enter'), await page.keyboard.up('Shift');
        await page.keyboard.type(line, { delay: 12 });
      }
      await new Promise((r) => setTimeout(r, 800));

      const clicked = await page.evaluate(() => {
        const buttons = Array.from(document.querySelectorAll(
          'button.msg-form__send-button, button[type="submit"], .msg-form__send-btn'
        ));
        const button = buttons.find((el) => {
          const st = getComputedStyle(el);
          if (st.display === 'none' || st.visibility === 'hidden') return false;
          return el.getBoundingClientRect().width > 5 && !el.disabled;
        });
        if (!button) return false;
        button.click();
        return true;
      });

      if (!clicked) {
        await page.keyboard.press('Enter');
      }
      await new Promise((r) => setTimeout(r, 2500));

      const appeared = await page.evaluate((needle) => {
        const texts = Array.from(document.querySelectorAll('[class*="event-listitem__body"], [class*="msg-s-event-listitem__body"]'))
          .map((el) => String(el.textContent || '').replace(/\s+/g, ' ').trim());
        const probe = needle.replace(/\s+/g, ' ').trim().slice(0, 60);
        return texts.some((text) => text.includes(probe));
      }, body).catch(() => false);

      return appeared
        ? { ok: true, sent: body }
        : {
          ok: false,
          uncertain: true,
          error: 'LinkedIn did not confirm the message in the conversation. Check the thread before trying again.',
        };
    } finally {
      try { await page.close(); } catch { }
    }
  }, { retry: 0 });

  if (result?.error && result.code !== 'no_thread' && /closed the browser tab/i.test(result.error)) {
    return {
      ok: false,
      uncertain: true,
      error: 'LinkedIn closed the tab while sending. The message may or may not have gone out — open the thread on LinkedIn and check before sending again.',
    };
  }
  return result || { ok: false, error: 'LinkedIn messaging failed.' };
}
