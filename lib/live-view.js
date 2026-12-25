/**
 * Live view for "Watch Automation".
 *
 * Mirrors the page the campaign engine is working in into the dashboard, so a
 * run is visible end to end even when the automation Chrome is headless, sits
 * behind another window, or is on a different virtual desktop.
 *
 * Frames come from the engine's own page (see ReferralCampaignEngine.livePage),
 * so there is never a second browser, a second sign-in, or a second session.
 *
 * Performance: the old implementation called `page.screenshot()` for every
 * dashboard poll. On a busy LinkedIn page that competes with the automation's
 * own CDP calls and can leave timed-out screenshot requests queued, which made
 * both the mirror and the campaign sluggish. Instead we start a browser-native
 * CDP screencast: Chrome pushes JPEG frames only when the page paints and we
 * keep the latest one in memory. Dashboard polls then read memory, not the
 * page. A single bounded seed capture is used when a static page emits no
 * frame yet. Pages without CDP session support (unit tests, unusual embeds)
 * keep the old screenshot fallback.
 */

const FRAME_TTL_MS = 450;
const FRAME_QUALITY = 62;
const META_TIMEOUT_MS = 1800;
const CAPTURE_TIMEOUT_MS = 3500;

const SCREENCAST_QUALITY = 55;
// Emit every painted frame (no skipped frames): the mirror should feel live
// while the agent clicks and types, not update every third paint.
const SCREENCAST_EVERY_NTH_FRAME = 1;
const SCREENCAST_MAX_WIDTH = 1365;
const SCREENCAST_MAX_HEIGHT = 900;
const STREAM_IDLE_MS = 30000;
// Short-lived tabs (profile checks, alumni search) open and close all the time.
// Keeping the last painted frame for this long during a tab switch stops the
// dashboard mirror from blinking off and on between pages.
const LAST_FRAME_GRACE_MS = 25000;
const SEED_DELAY_MS = 180;
const SEED_TIMEOUT_MS = 2000;
const TITLE_REFRESH_MS = 4000;
const TIMED_OUT = Symbol('timed-out');
const PAGE_LOOKUP_TIMED_OUT = Symbol('page-lookup-timed-out');

function frameIdOf(frame) {
  if (!frame) return 0;
  if (frame.seq && frame.at) return `${frame.seq}-${frame.at}`;
  return frame.seq || frame.at || 0;
}

function frameFromEntry(entry) {
  if (!entry) return null;
  if (entry.kind === 'stream') return entry.frame || null;
  if (entry.jpeg) {
    return {
      jpeg: entry.jpeg,
      at: entry.at || 0,
      url: entry.url || '',
      seq: entry.seq || entry.frameId || 0,
    };
  }
  return null;
}

/**
 * Resolve a browser call within `ms`. A page that is mid-navigation (or a
 * Chrome tab that stopped painting) can leave a CDP call pending. The
 * dashboard must answer every poll quickly, so a slow call falls back.
 */
function settleWithin(promise, ms, fallback = null) {
  let timer = null;
  try {
    return Promise.race([
      Promise.resolve(promise).catch(() => fallback),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(fallback), Math.max(1, Number(ms) || 1));
      }),
    ]).finally(() => clearTimeout(timer));
  } catch {
    clearTimeout(timer);
    return Promise.resolve(fallback);
  }
}

function usablePage(page) {
  if (!page || typeof page.url !== 'function') return false;
  try {
    if (typeof page.isClosed === 'function' && page.isClosed()) return false;
    const url = String(page.url() || '');
    // A blank or devtools tab is not automation worth mirroring.
    if (!url || url === 'about:blank' || url.startsWith('devtools://')) return false;
  } catch {
    return false;
  }
  return true;
}

function safeUrl(page) {
  try {
    return String(page.url() || '');
  } catch {
    return '';
  }
}

function unavailable(reason, extra = {}) {
  return {
    available: false,
    reason,
    url: '',
    title: '',
    at: 0,
    jpeg: null,
    ...extra,
  };
}

export class LiveView {
  constructor({
    ttl = FRAME_TTL_MS,
    quality = FRAME_QUALITY,
    metaTimeoutMs = META_TIMEOUT_MS,
    captureTimeoutMs = CAPTURE_TIMEOUT_MS,
    idleMs = STREAM_IDLE_MS,
    screencastQuality = SCREENCAST_QUALITY,
    screencastEveryNthFrame = SCREENCAST_EVERY_NTH_FRAME,
    seedDelayMs = SEED_DELAY_MS,
    frameGraceMs = LAST_FRAME_GRACE_MS,
  } = {}) {
    this.ttl = ttl;
    this.quality = quality;
    this.metaTimeoutMs = metaTimeoutMs;
    this.captureTimeoutMs = captureTimeoutMs;
    this.idleMs = idleMs;
    this.screencastQuality = screencastQuality;
    this.screencastEveryNthFrame = screencastEveryNthFrame;
    this.seedDelayMs = seedDelayMs;
    this.frameGraceMs = frameGraceMs;
    this.entries = new Map();
    this.lastFrames = new Map();
    this.unsupportedPages = new WeakSet();
    this.listeners = new Set();
  }

  /** Subscribe to newly painted frames (used to push live mirror updates). */
  watch(listener) {
    if (typeof listener !== 'function') return () => {};
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  notifyFrame(key, frame) {
    if (!frame || !frame.jpeg || !this.listeners.size) return;
    const info = {
      campaignId: key,
      frameId: frameIdOf(frame),
      url: frame.url || '',
      at: frame.at || 0,
      seq: frame.seq || 0,
    };
    for (const listener of this.listeners) {
      try { listener(info); } catch { /* a listener must not break streaming */ }
    }
  }

  /** Remember the latest frame so a tab switch can keep it on screen. */
  rememberFrame(key, frame) {
    if (!key || !frame || !frame.jpeg) return false;
    const previous = this.lastFrames.get(key);
    // snapshot() repeats the same frame on every dashboard poll; only a newly
    // painted frame should refresh the grace window or notify viewers.
    if (previous && previous.jpeg && (
      (Number(previous.seq) === Number(frame.seq || 0)
        && previous.at === (frame.at || 0)
        && previous.url === (frame.url || ''))
      || (previous.jpeg === frame.jpeg && previous.at === (frame.at || 0))
    )) return false;
    const record = {
      jpeg: frame.jpeg,
      at: frame.at || Date.now(),
      url: frame.url || '',
      seq: frame.seq || 0,
      seenAt: Date.now(),
    };
    this.lastFrames.set(key, record);
    this.notifyFrame(key, previous ? { ...record, seq: record.seq } : record);
    return true;
  }

  /** Start the short grace window when the live tab goes away. */
  startFrameGrace(key) {
    const frame = this.lastFrames.get(key);
    if (frame) frame.seenAt = Date.now();
  }

  /** The last frame we can still show while the next tab starts streaming. */
  cachedSnapshot(key, { title = '', reason = 'Loading the new page…' } = {}) {
    const frame = this.lastFrames.get(key);
    if (!frame || !frame.jpeg) return null;
    const grace = Math.max(1, Number(this.frameGraceMs) || LAST_FRAME_GRACE_MS);
    // Never extend seenAt here: a closed tab must expire after frameGraceMs
    // even while the dashboard keeps polling for frames.
    if (Date.now() - frame.seenAt > grace) return null;
    return {
      available: true,
      reason,
      syncing: true,
      stale: true,
      streaming: true,
      url: frame.url || '',
      title,
      at: frame.at || 0,
      frameId: frameIdOf(frame),
      jpeg: frame.jpeg,
    };
  }

  /**
   * Latest frame for one engine. With a CDP stream this reads memory and never
   * touches the automation page. Without one it falls back to one cached,
   * time-bounded screenshot per `ttl`.
   */
  async snapshot(engine) {
    if (!engine || typeof engine.livePage !== 'function') {
      return unavailable('No automation is running for this campaign.');
    }

    const key = engine.campaignId || 'active';
    const lookedUpPage = await settleWithin(engine.livePage(), this.metaTimeoutMs, PAGE_LOOKUP_TIMED_OUT);
    if (lookedUpPage === PAGE_LOOKUP_TIMED_OUT) {
      // A brief engine lookup stall must not tear down a working stream: that
      // made the dashboard mirror blink and restart from scratch. Keep serving
      // the last painted frame when one exists.
      const previous = this.entries.get(key);
      const previousFrame = frameFromEntry(previous);
      if (previous && previousFrame) {
        previous.lastRequestAt = Date.now();
        this.touchIdle(key, previous);
        return {
          available: true,
          reason: '',
          syncing: false,
          streaming: previous.kind === 'stream',
          stalled: true,
          url: previousFrame.url || previous.url || '',
          title: previous.title || '',
          at: previousFrame.at || 0,
          frameId: frameIdOf(previousFrame),
          jpeg: previousFrame.jpeg,
        };
      }
      return unavailable('The automation browser is starting up or between stages.');
    }
    const page = lookedUpPage;
    if (!usablePage(page)) {
      const previous = this.entries.get(key);
      const cached = this.cachedSnapshot(key, { title: previous?.title || '', reason: 'Updating live view…' });
      if (previous) {
        // Begin the grace window when the stream is torn down (once), not on
        // every failed poll.
        this.startFrameGrace(key);
        this.entries.delete(key);
        this.stopEntry(previous);
      }
      return cached || unavailable('The automation browser is starting up or between stages.');
    }

    let entry = this.entries.get(key);
    if (entry && entry.page !== page) {
      this.startFrameGrace(key);
      this.entries.delete(key);
      this.stopEntry(entry);
      entry = null;
    }

    const canStream = typeof page.createCDPSession === 'function' && !this.unsupportedPages.has(page);
    if (!entry) {
      if (!canStream) return this.legacySnapshot(key, page, null);
      entry = {
        kind: 'stream',
        page,
        cdp: null,
        onFrame: null,
        frame: null,
        seq: 0,
        url: safeUrl(page),
        title: '',
        titleAt: 0,
        titleBusy: false,
        starting: true,
        stopped: false,
        seedTimer: null,
        idleTimer: null,
        seedAttempt: new Set(),
        seedInFlight: false,
        offPageClose: null,
      };
      this.entries.set(key, entry);
      this.attachPageClose(key, entry);
      this.touchIdle(key, entry);
      this.startStream(key, page, entry);
      // Show the last painted frame while this new stream starts, whether the
      // previous tab closed first (profile checks) or was replaced directly.
      const cached = this.cachedSnapshot(key, { reason: 'Loading the new page…' });
      if (cached) return cached;
      return unavailable('Starting live view…', { url: entry.url });
    }

    if (entry.kind === 'fallback') return this.legacySnapshot(key, page, entry);

    entry.lastRequestAt = Date.now();
    this.touchIdle(key, entry);
    const currentUrl = safeUrl(page);
    const frame = entry.frame;
    if (!frame) {
      if (!entry.starting && currentUrl) this.maybeSeedFrame(key, page, entry, currentUrl);
      const cached = this.cachedSnapshot(key, { title: entry.title, reason: 'Loading the new page…' });
      if (cached) return cached;
      return unavailable(
        entry.starting ? 'Starting live view…' : 'Waiting for the page to finish loading…',
        { url: currentUrl || entry.url, title: entry.title },
      );
    }
    this.rememberFrame(key, frame);

    // The page has navigated but the next painted frame has not arrived yet.
    // Keep showing the frame together with the URL it belongs to (never mix a
    // new URL with the old screen) and force one seed capture if it takes long.
    const syncing = Boolean(currentUrl && frame.url && currentUrl !== frame.url);
    if (syncing && Date.now() - frame.at > 600) this.maybeSeedFrame(key, page, entry, currentUrl);
    this.refreshTitle(key, entry);
    const shownUrl = frame.url || currentUrl;
    return {
      available: true,
      reason: syncing ? 'Loading the new page…' : '',
      syncing,
      streaming: true,
      url: shownUrl,
      title: entry.title,
      at: frame.at,
      frameId: frameIdOf(frame),
      jpeg: frame.jpeg,
    };
  }

  /** Drop a campaign's stream so a fresh run never shows a stale screenshot. */
  async forget(campaignId) {
    const keys = campaignId ? [campaignId] : [...this.entries.keys()];
    for (const key of keys) {
      const entry = this.entries.get(key);
      this.entries.delete(key);
      this.lastFrames.delete(key);
      if (entry) await this.stopEntry(entry);
    }
    if (!campaignId) this.lastFrames.clear();
  }

  attachPageClose(key, entry) {
    if (typeof entry.page.on !== 'function') return;
    entry.offPageClose = () => {
      if (this.entries.get(key) === entry) this.entries.delete(key);
      this.stopEntry(entry);
    };
    try { entry.page.on('close', entry.offPageClose); } catch { entry.offPageClose = null; }
  }

  async stopEntry(entry) {
    if (!entry || entry.stopped) return;
    entry.stopped = true;
    if (entry.seedTimer) clearTimeout(entry.seedTimer);
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.seedTimer = null;
    entry.idleTimer = null;
    if (entry.offPageClose && entry.page && typeof entry.page.off === 'function') {
      try { entry.page.off('close', entry.offPageClose); } catch { /* ignore */ }
    }
    entry.offPageClose = null;
    const client = entry.cdp;
    entry.cdp = null;
    if (!client) return;
    if (entry.onFrame && typeof client.off === 'function') {
      try { client.off('Page.screencastFrame', entry.onFrame); } catch { /* ignore */ }
    }
    entry.onFrame = null;
    try { await settleWithin(client.send('Page.stopScreencast'), 300, null); } catch { /* ignore */ }
    try { await settleWithin(client.detach?.(), 300, null); } catch { /* ignore */ }
  }

  touchIdle(key, entry) {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      if (this.entries.get(key) !== entry) return;
      this.entries.delete(key);
      this.stopEntry(entry);
    }, Math.max(1000, Number(this.idleMs) || STREAM_IDLE_MS));
    entry.idleTimer.unref?.();
  }

  async startStream(key, page, entry) {
    let client = null;
    try {
      client = await settleWithin(page.createCDPSession(), this.metaTimeoutMs, null);
      if (!client) throw new Error('CDP session unavailable');
      if (entry.stopped || this.entries.get(key) !== entry) {
        try { await client.detach?.(); } catch { /* ignore */ }
        return;
      }
      entry.cdp = client;
      entry.onFrame = (event) => {
        if (entry.stopped || this.entries.get(key) !== entry) return;
        if (event && event.sessionId !== undefined) {
          try {
            const ack = client.send('Page.screencastFrameAck', { sessionId: event.sessionId });
            if (ack && typeof ack.catch === 'function') ack.catch(() => {});
          } catch { /* session closed */ }
        }
        if (!event?.data) return;
        try {
          const jpeg = Buffer.from(String(event.data), 'base64');
          if (!jpeg.length) return;
          const url = safeUrl(page) || entry.url;
          entry.seq = (Number(entry.seq) || 0) + 1;
          entry.frame = { jpeg, at: Date.now(), url, seq: entry.seq };
          entry.url = url;
          this.rememberFrame(key, entry.frame);
        } catch { /* ignore a malformed frame */ }
      };
      client.on('Page.screencastFrame', entry.onFrame);
      // Page events (including screencast frames) need the domain enabled
      // before the stream starts; without this Chrome can stay silent on a
      // freshly attached CDP session until something else requests it.
      const enabled = await settleWithin(
        client.send('Page.enable'),
        this.metaTimeoutMs,
        TIMED_OUT,
      );
      if (enabled === TIMED_OUT) throw new Error('Page.enable timed out');
      const started = await settleWithin(
        client.send('Page.startScreencast', {
          format: 'jpeg',
          quality: this.screencastQuality,
          maxWidth: SCREENCAST_MAX_WIDTH,
          maxHeight: SCREENCAST_MAX_HEIGHT,
          everyNthFrame: this.screencastEveryNthFrame,
        }),
        this.metaTimeoutMs,
        TIMED_OUT,
      );
      if (started === TIMED_OUT) throw new Error('Screencast start timed out');
      entry.starting = false;
      // A static page may not paint after the stream starts. Take one bounded
      // seed frame only when no screencast frame arrives promptly.
      entry.seedTimer = setTimeout(() => this.maybeSeedFrame(key, page, entry, safeUrl(page)), this.seedDelayMs);
      entry.seedTimer.unref?.();
    } catch {
      if (entry.onFrame && client && typeof client.off === 'function') {
        try { client.off('Page.screencastFrame', entry.onFrame); } catch { /* ignore */ }
      }
      if (client) {
        try { await settleWithin(client.detach?.(), 300, null); } catch { /* ignore */ }
      }
      entry.onFrame = null;
      entry.cdp = null;
      entry.starting = false;
      if (page && typeof page === 'object') this.unsupportedPages.add(page);
      if (this.entries.get(key) === entry && !entry.stopped) {
        // Fall back to the old bounded screenshot path on the next poll.
        const fallback = {
          kind: 'fallback',
          page,
          url: safeUrl(page),
          title: '',
          at: 0,
          jpeg: null,
          reason: '',
        };
        this.entries.set(key, fallback);
      }
    }
  }

  maybeSeedFrame(key, page, entry, targetUrl) {
    if (!entry.cdp || entry.seedInFlight || entry.stopped) return;
    if (this.entries.get(key) !== entry) return;
    const url = targetUrl || safeUrl(page);
    if (!url || entry.seedAttempt.has(url)) return;
    if (entry.frame && entry.frame.url === url) return;
    entry.seedAttempt.add(url);
    entry.seedInFlight = true;
    (async () => {
      try {
        const result = await settleWithin(
          entry.cdp.send('Page.captureScreenshot', {
            format: 'jpeg',
            quality: this.screencastQuality,
            fromSurface: true,
            captureBeyondViewport: false,
            optimizeForSpeed: true,
          }),
          Math.min(SEED_TIMEOUT_MS, Math.max(500, Number(this.captureTimeoutMs) || SEED_TIMEOUT_MS)),
          null,
        );
        if (!result?.data || entry.stopped || this.entries.get(key) !== entry) return;
        const frameUrl = safeUrl(page) || url;
        if (entry.frame && entry.frame.url === frameUrl) return;
        const jpeg = Buffer.from(String(result.data), 'base64');
        if (!jpeg.length) return;
        entry.seq = (Number(entry.seq) || 0) + 1;
        entry.frame = { jpeg, at: Date.now(), url: frameUrl, seq: entry.seq };
        entry.url = frameUrl;
        this.rememberFrame(key, entry.frame);
      } catch { /* the next paint will provide a screencast frame */ } finally {
        entry.seedInFlight = false;
      }
    })();
  }

  refreshTitle(key, entry) {
    if (entry.titleBusy || this.entries.get(key) !== entry) return;
    const now = Date.now();
    if (entry.title && now - entry.titleAt < TITLE_REFRESH_MS) return;
    entry.titleBusy = true;
    const pageUrl = entry.frame?.url || entry.url || '';
    if (entry.titleUrl !== pageUrl) {
      entry.title = '';
      entry.titleAt = 0;
      entry.titleUrl = pageUrl;
    }
    settleWithin(
      typeof entry.page.title === 'function' ? entry.page.title() : '',
      this.metaTimeoutMs,
      '',
    ).then((title) => {
      entry.titleBusy = false;
      if (entry.stopped) return;
      if (typeof title === 'string' && title) entry.title = title;
      entry.titleAt = Date.now();
    });
  }

  /**
   * Legacy path for pages without a controllable CDP session. Same bounded
   * screenshot behaviour as before; cached for `ttl`.
   */
  async legacySnapshot(key, page, cached) {
    if (cached && cached.inflight) return cached.inflight;
    if (cached && cached.at && Date.now() - cached.at < this.ttl) return cached;

    const previousJpeg = (cached && cached.jpeg) || null;
    const previousUrl = (cached && cached.url) || '';
    const previousTitle = (cached && cached.title) || '';
    const previousAt = (cached && cached.at) || 0;
    const previousSeq = Number(
      cached && (cached.seq || String(cached.frameId || '').split('-')[0]),
    ) || 0;

    const inflight = (async () => {
      const url = safeUrl(page);
      let title = '';
      const titleValue = await settleWithin(
        typeof page.title === 'function' ? page.title() : '',
        this.metaTimeoutMs,
        '',
      );
      title = typeof titleValue === 'string' ? titleValue : '';

      let jpeg = null;
      try {
        jpeg = await settleWithin(
          page.screenshot({
            type: 'jpeg',
            quality: this.quality,
            captureBeyondViewport: false,
            timeout: this.captureTimeoutMs,
          }),
          this.captureTimeoutMs,
          null,
        );
      } catch {
        jpeg = null;
      }
      if (jpeg && !(jpeg instanceof Uint8Array)) jpeg = null;

      const seq = jpeg ? previousSeq + 1 : previousSeq;
      const at = jpeg ? Date.now() : previousAt;
      const frameId = jpeg ? frameIdOf({ seq, at }) : (previousSeq ? frameIdOf({ seq: previousSeq, at: previousAt }) : 0);
      const result = jpeg
        ? { kind: 'fallback', page, available: true, reason: '', url, title, at, seq, frameId, jpeg }
        : {
          kind: 'fallback',
          page,
          available: false,
          reason: 'Waiting for the page to finish loading…',
          url: url || previousUrl,
          title: title || previousTitle,
          at: previousAt,
          seq,
          frameId,
          jpeg: previousJpeg,
        };
      this.entries.set(key, result);
      if (jpeg) this.rememberFrame(key, { jpeg, at, url, seq });
      return result;
    })();

    this.entries.set(key, {
      kind: 'fallback',
      inflight,
      startedAt: Date.now(),
      ...(cached || {}),
      page,
    });
    return inflight;
  }
}

