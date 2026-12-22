/**
 * Live view for "Watch Automation".
 *
 * Mirrors the page the campaign engine is working in into the dashboard, so a
 * run is visible end to end even when the automation Chrome is headless, sits
 * behind another window, or is on a different virtual desktop.
 *
 * Frames come from the engine's own page (see ReferralCampaignEngine.livePage),
 * so there is never a second browser, a second sign-in, or a second session.
 * Nothing is captured unless a dashboard actually asks for a frame.
 */

const FRAME_TTL_MS = 450;
const FRAME_QUALITY = 62;
const META_TIMEOUT_MS = 1800;
const CAPTURE_TIMEOUT_MS = 3500;

/**
 * Resolve a browser call within `ms`. A page that is mid-navigation (or a
 * Chrome tab that stopped painting) can leave `page.title()` / `screenshot()`
 * pending for Puppeteer's full protocol timeout. The dashboard must answer
 * every poll quickly, so a slow capture falls back to the previous frame.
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

export class LiveView {
  constructor({
    ttl = FRAME_TTL_MS,
    quality = FRAME_QUALITY,
    metaTimeoutMs = META_TIMEOUT_MS,
    captureTimeoutMs = CAPTURE_TIMEOUT_MS,
  } = {}) {
    this.ttl = ttl;
    this.quality = quality;
    this.metaTimeoutMs = metaTimeoutMs;
    this.captureTimeoutMs = captureTimeoutMs;
    this.entries = new Map();
  }

  /**
   * Latest frame for one engine. Cached for `ttl` so several dashboard tabs
   * cannot make the automation page stutter, and concurrent requests share one
   * capture instead of racing each other.
   */
  async snapshot(engine) {
    if (!engine || typeof engine.livePage !== 'function') {
      return {
        available: false,
        reason: 'No automation is running for this campaign.',
        url: '',
        title: '',
        at: 0,
        jpeg: null,
      };
    }

    const key = engine.campaignId || 'active';
    const cached = this.entries.get(key);
    if (cached) {
      // The capture itself is bounded by the timeouts above, so waiting on a
      // pending one is safe and prevents stacked screenshots on a busy page.
      if (cached.inflight) return cached.inflight;
      if (cached.at && Date.now() - cached.at < this.ttl) return cached;
    }

    const previousJpeg = cached && cached.jpeg ? cached.jpeg : null;
    const previousUrl = (cached && cached.url) || '';
    const previousTitle = (cached && cached.title) || '';
    const previousAt = (cached && cached.at) || 0;

    const inflight = (async () => {
      let page = null;
      try { page = await settleWithin(engine.livePage(), this.metaTimeoutMs); } catch { page = null; }

      if (!usablePage(page)) {
        const result = {
          available: false,
          reason: 'The automation browser is starting up or between stages.',
          url: previousUrl,
          title: previousTitle,
          at: previousAt,
          jpeg: previousJpeg,
        };
        this.entries.set(key, result);
        return result;
      }

      let url = '';
      let title = '';
      try { url = String(page.url() || ''); } catch { url = ''; }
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

      const result = jpeg
        ? { available: true, reason: '', url, title, at: Date.now(), jpeg }
        : {
          available: false,
          reason: 'Waiting for the page to finish loading…',
          url: url || previousUrl,
          title: title || previousTitle,
          at: previousAt,
          jpeg: previousJpeg,
        };
      this.entries.set(key, result);
      return result;
    })();

    this.entries.set(key, { ...(cached || {}), inflight, startedAt: Date.now() });
    return inflight;
  }

  /** Drop a campaign's frames so a fresh run never shows a stale screenshot. */
  forget(campaignId) {
    if (campaignId) this.entries.delete(campaignId);
    else this.entries.clear();
  }
}
