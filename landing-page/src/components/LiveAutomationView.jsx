import React, { useEffect, useRef, useState } from 'react';
import { Radio, RefreshCw, X } from 'lucide-react';
import { api } from '../lib/api';
import './LiveAutomationView.css';

// Frames are served from the backend's cached CDP stream, so polling memory is
// cheap. Faster polls make the mirror feel live without screenshotting the
// automation page on every request.
const FRAME_INTERVAL_MS = 500;
const META_INTERVAL_MS = 900;

function nextInterval(baseMs, active, hiddenMultiplier = 4) {
  const hidden = typeof document !== 'undefined' && document.hidden;
  if (!active) return baseMs * hiddenMultiplier;
  return hidden ? baseMs * hiddenMultiplier : baseMs;
}

function shortUrl(url) {
  const clean = String(url || '')
    .replace(/^https?:\/\/(www\.)?/i, '')
    .replace(/[?#].*$/, '');
  return clean.length > 72 ? `${clean.slice(0, 71)}…` : clean;
}

/**
 * Watch Automation: a live mirror of the page the campaign engine is driving.
 * Frames are only requested while this component is mounted, which is why the
 * dashboard shows nothing at all while watch mode is off.
 */
export default function LiveAutomationView({ campaignId = '', active = false, company = '', onDisable = null }) {
  const [meta, setMeta] = useState(null);
  // Up to two stacked frames: the last painted frame stays underneath while
  // the next one loads, so the screen never goes blank between refreshes.
  const [frames, setFrames] = useState([]);
  const [loadedSrc, setLoadedSrc] = useState('');
  const [seenFrame, setSeenFrame] = useState(false);
  const [error, setError] = useState('');
  const [missingRoute, setMissingRoute] = useState(false);
  const shownCampaignRef = useRef('');
  const frameSeqRef = useRef(0);

  useEffect(() => {
    if (!campaignId) return undefined;
    let alive = true;
    let timer = null;
    const read = async () => {
      try {
        const res = await api.getCampaignLive(campaignId);
        if (!alive) return;
        setMeta(res || null);
        setError('');
        setMissingRoute(false);
      } catch (err) {
        if (!alive) return;
        setMeta(null);
        setMissingRoute(err.status === 404);
        setError(err.message || 'Live view unavailable.');
      }
      timer = setTimeout(read, nextInterval(META_INTERVAL_MS, active, 3));
    };
    read();
    return () => { alive = false; if (timer) clearTimeout(timer); };
  }, [campaignId, active]);

  useEffect(() => {
    if (!campaignId) return undefined;

    // A different campaign must not show the previous campaign's last frame.
    if (shownCampaignRef.current !== campaignId) {
      shownCampaignRef.current = campaignId;
      frameSeqRef.current = 0;
      setFrames([]);
      setLoadedSrc('');
      setSeenFrame(false);
    }
    // Nothing is running: keep the last frame if we already had one, and make
    // no failing frame requests in the background.
    if (!active) return undefined;

    let alive = true;
    let timer = null;

    const schedule = () => {
      if (alive) timer = setTimeout(tick, nextInterval(FRAME_INTERVAL_MS, active, 4));
    };

    const tick = () => {
      if (!alive) return;
      const url = api.campaignLiveFrameUrl(campaignId, Date.now());
      // Decode the next frame off-screen first. Only after that succeeds does
      // it replace the visible frame, so a slow or failed request keeps the
      // previous screen instead of flashing blank.
      const loader = new Image();
      loader.decoding = 'async';
      loader.onload = () => {
        if (!alive) return;
        frameSeqRef.current += 1;
        const id = frameSeqRef.current;
        setFrames((previous) => {
          const top = previous[previous.length - 1];
          if (top && top.src === url) return previous;
          // Keep only the last painted frame as the underlay.
          return [...previous.slice(-1), { id, src: url }];
        });
        schedule();
      };
      loader.onerror = () => {
        // Keep the current frame on screen and try again next tick.
        schedule();
      };
      loader.src = url;
    };

    tick();
    return () => { alive = false; if (timer) clearTimeout(timer); };
  }, [campaignId, active]);

  if (!campaignId) return null;

  const live = Boolean(meta && meta.available);
  const syncing = Boolean(meta && meta.syncing);
  const stateLabel = active ? (live ? (syncing ? 'Updating' : 'Live') : 'Connecting') : 'Not running';
  const waitingText = !active
    ? 'No automation is running right now.'
    : missingRoute
      ? 'Live view needs the backend restarted before it can stream.'
      : (meta && meta.reason) || error || 'Waiting for the automation browser…';
  // Plain sentence for the footer: the step the engine reports, or a fallback.
  const caption = String((meta && meta.caption) || '').trim();
  const doingText = caption
    || (active ? 'Starting the browser and signing in to LinkedIn…' : 'No automation is running right now.');

  return (
    <div className="lv">
      <div className="lv-head">
        <span className="lv-title"><Radio size={13} /> Live automation</span>
        <div className="lv-head-actions">
          <span className={`lv-state ${active && live ? 'is-live' : ''}`}>
            <i />
            {stateLabel}
          </span>
          {onDisable ? (
            <button
              type="button"
              className="lv-disable"
              onClick={onDisable}
              aria-label="Disable browser mirroring"
              title="Disable browser mirroring (the campaign keeps running in the background)"
            >
              <X size={12} /> Disable mirror
            </button>
          ) : null}
        </div>
      </div>

      <div className="lv-window">
        <div className="lv-bar">
          <span className="lv-dots"><b /><b /><b /></span>
          <span className="lv-url" title={meta?.url || ''}>
            {meta?.url ? shortUrl(meta.url) : 'Automation browser'}
          </span>
          {meta?.title ? <span className="lv-page" title={meta.title}>{meta.title}</span> : null}
        </div>
        <div className="lv-screen">
          <div className="lv-frames">
            {frames.map((frame, index) => {
              const isTop = index === frames.length - 1;
              return (
                <img
                  key={frame.id}
                  className={`lv-frame ${isTop ? 'is-top' : 'is-under'}`}
                  src={frame.src}
                  alt={isTop ? 'Live view of the automation browser' : ''}
                  aria-hidden={isTop ? undefined : 'true'}
                  decoding="async"
                  draggable={false}
                  style={isTop ? { opacity: loadedSrc === frame.src ? 1 : 0 } : undefined}
                  onLoad={() => {
                    if (!isTop) return;
                    setLoadedSrc(frame.src);
                    setSeenFrame(true);
                    // The new frame is painted on top; drop the old underlay.
                    setFrames((previous) => (previous.length > 1 ? [previous[previous.length - 1]] : previous));
                  }}
                  onError={() => {
                    if (!isTop) return;
                    // A failed refresh must not blank the mirror; keep the last frame.
                    setFrames((previous) => (previous.length > 1 ? previous.slice(0, -1) : []));
                  }}
                />
              );
            })}
          </div>
          {!seenFrame && (
            <div className="lv-wait">
              <RefreshCw size={15} className={active ? 'lv-spin' : ''} />
              <span>{waitingText}</span>
            </div>
          )}
        </div>
      </div>

      <div className="lv-foot">
        <div className="lv-doing" role="status" aria-live="polite">
          <span className="lv-doing-label">Agent is doing</span>
          <span className="lv-doing-text">{doingText}</span>
        </div>
        <div className="lv-meta">
          <span>{company ? `${company} · live mirror` : 'Live mirror'}</span>
          {meta?.at ? (
            <em>{new Date(meta.at).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</em>
          ) : null}
        </div>
      </div>
    </div>
  );
}
