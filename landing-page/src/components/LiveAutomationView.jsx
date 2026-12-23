import React, { useEffect, useRef, useState } from 'react';
import { Radio, RefreshCw, X } from 'lucide-react';
import { api } from '../lib/api';
import { deriveLiveAutomationState } from './liveAutomationState';
import './LiveAutomationView.css';

// Frames are served from the backend's cached CDP stream, so polling memory is
// cheap. The frame id only changes when Chrome paints a new frame, so the
// dashboard swaps the image only when there is something new to show.
const FRAME_INTERVAL_MS = 450;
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
  const [error, setError] = useState('');
  const [missingRoute, setMissingRoute] = useState(false);
  const metaRef = useRef(null);
  const shownCampaignRef = useRef('');
  const frameSeqRef = useRef(0);
  const epochRef = useRef(0);
  const shownFrameIdRef = useRef('');
  const pendingFrameIdRef = useRef('');

  useEffect(() => {
    if (!campaignId) return undefined;
    let alive = true;
    let timer = null;
    const read = async () => {
      try {
        const res = await api.getCampaignLive(campaignId);
        if (!alive) return;
        const next = res || null;
        metaRef.current = next;
        setMeta(next);
        setError('');
        setMissingRoute(false);
      } catch (err) {
        if (!alive) return;
        const fatal = err.status === 404;
        if (fatal) {
          metaRef.current = null;
          setMeta(null);
        }
        setMissingRoute(fatal);
        setError(err.message || 'Live view unavailable.');
      }
      timer = setTimeout(read, nextInterval(META_INTERVAL_MS, active, 3));
    };
    read();
    return () => { alive = false; if (timer) clearTimeout(timer); };
  }, [campaignId, active]);

  // Drop stale frames as soon as the backend says nothing is being mirrored
  // (browser closed, campaign parked/finished, or between pages), or when the
  // campaign itself can no longer be loaded. This is what prevents an old
  // screenshot from lingering under a "not running" message.
  useEffect(() => {
    if (meta) {
      const state = deriveLiveAutomationState(meta, { active });
      if (!state.clearFrame) return;
    }
    epochRef.current += 1;
    shownFrameIdRef.current = '';
    pendingFrameIdRef.current = '';
    setFrames((previous) => (previous.length ? [] : previous));
    setLoadedSrc((previous) => (previous ? '' : previous));
  }, [meta, active]);

  useEffect(() => {
    if (!campaignId) return undefined;

    // A different campaign must not show the previous campaign's last frame.
    if (shownCampaignRef.current !== campaignId) {
      shownCampaignRef.current = campaignId;
      epochRef.current += 1;
      frameSeqRef.current = 0;
      metaRef.current = null;
      shownFrameIdRef.current = '';
      pendingFrameIdRef.current = '';
      setFrames([]);
      setLoadedSrc('');
    }
    // Nothing is running: make no failing frame requests in the background.
    if (!active) return undefined;

    let alive = true;
    let timer = null;

    const schedule = () => {
      if (alive) timer = setTimeout(tick, nextInterval(FRAME_INTERVAL_MS, active, 4));
    };

    const tick = () => {
      if (!alive) return;
      const current = metaRef.current;
      const state = deriveLiveAutomationState(current, { active });
      if (!current || !state.available || !state.activeEngine) {
        schedule();
        return;
      }
      const frameId = String(current.frameId || current.at || '');
      if (!frameId) {
        schedule();
        return;
      }
      if (frameId === String(shownFrameIdRef.current || '')
        || frameId === String(pendingFrameIdRef.current || '')) {
        schedule();
        return;
      }

      pendingFrameIdRef.current = frameId;
      const epoch = epochRef.current;
      const url = api.campaignLiveFrameUrl(campaignId, frameId);
      // Decode the next frame off-screen first. Only after that succeeds does
      // it replace the visible frame, so a slow or failed request keeps the
      // previous screen instead of flashing blank.
      const loader = new Image();
      loader.decoding = 'async';
      loader.onload = () => {
        if (!alive || epoch !== epochRef.current) return;
        if (pendingFrameIdRef.current !== frameId) return;
        frameSeqRef.current += 1;
        const id = frameSeqRef.current;
        setFrames((previous) => [...previous.slice(-1), { id, src: url, frameId }]);
        schedule();
      };
      loader.onerror = () => {
        if (pendingFrameIdRef.current === frameId) pendingFrameIdRef.current = '';
        schedule();
      };
      loader.src = url;
    };

    tick();
    return () => { alive = false; if (timer) clearTimeout(timer); };
  }, [campaignId, active]);

  if (!campaignId) return null;

  const view = deriveLiveAutomationState(meta, { active, error, missingRoute });
  const hasPaintedFrame = frames.some((frame) => frame.src === loadedSrc);
  const stateClass = view.tone === 'live' ? 'is-live' : (view.tone === 'warn' ? 'is-warn' : '');

  return (
    <div className="lv">
      <div className="lv-head">
        <span className="lv-title"><Radio size={13} /> Live automation</span>
        <div className="lv-head-actions">
          <span className={`lv-state ${stateClass}`}>
            <i />
            {view.label}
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
                    if (pendingFrameIdRef.current === frame.frameId) pendingFrameIdRef.current = '';
                    shownFrameIdRef.current = frame.frameId;
                    setLoadedSrc(frame.src);
                  }}
                  onError={() => {
                    if (!isTop) return;
                    // A failed refresh must not blank the mirror; keep the last frame.
                    if (pendingFrameIdRef.current === frame.frameId) pendingFrameIdRef.current = '';
                    setFrames((previous) => (previous.length > 1 ? previous.slice(0, -1) : []));
                  }}
                />
              );
            })}
          </div>
          {!hasPaintedFrame && (
            <div className="lv-wait">
              <RefreshCw size={15} className={active && !view.finished && !view.attention ? 'lv-spin' : ''} />
              <span>{view.waitMessage}</span>
            </div>
          )}
        </div>
      </div>

      <div className="lv-foot">
        <div className="lv-doing" role="status" aria-live="polite">
          <span className="lv-doing-label">Agent is doing</span>
          <span className="lv-doing-text">{view.doing}</span>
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
