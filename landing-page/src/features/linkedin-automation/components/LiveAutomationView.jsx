import React, { useEffect, useRef, useState } from 'react';
import { Radio, RefreshCw, X } from 'lucide-react';
import { api } from '../../../lib/api';
import { deriveLiveAutomationState } from '../utils/liveAutomationState';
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
  const pendingSinceRef = useRef(0);
  // The frame loop registers a wake-up here so a WebSocket `live_frame` push
  // can fetch a freshly painted frame immediately instead of waiting for the
  // next poll tick.
  const wakeFrameRef = useRef(null);

  useEffect(() => {
    if (!campaignId) return undefined;
    let alive = true;
    let timer = null;
    const read = async () => {
      try {
        const res = await api.getCampaignLive(campaignId);
        if (!alive) return;
        let next = res || null;
        // A screencast push can arrive while an older meta request is in
        // flight. Never let that delayed response roll the frame id back.
        const previousMeta = metaRef.current;
        if (previousMeta && next && previousMeta.frameId && next.frameId
          && String(previousMeta.frameId) !== String(next.frameId)
          && next.available && next.running
          && Number(previousMeta.at || 0) > Number(next.at || 0)) {
          next = {
            ...next,
            frameId: previousMeta.frameId,
            at: previousMeta.at,
            url: previousMeta.url || next.url,
          };
        }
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
    pendingSinceRef.current = 0;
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

    const schedule = (delay) => {
      if (!alive) return;
      if (timer) clearTimeout(timer);
      const wait = delay === undefined
        ? nextInterval(FRAME_INTERVAL_MS, active, 4)
        : delay;
      timer = setTimeout(tick, wait);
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
      // One frame request at a time; coalesce rapid paints to the latest.
      // Guard against a stalled image request leaving the mirror stuck forever.
      if (pendingFrameIdRef.current) {
        if (Date.now() - pendingSinceRef.current < 6000) {
          schedule(30);
          return;
        }
        pendingFrameIdRef.current = '';
        pendingSinceRef.current = 0;
      }

      pendingFrameIdRef.current = frameId;
      pendingSinceRef.current = Date.now();
      const epoch = epochRef.current;
      const url = api.campaignLiveFrameUrl(campaignId, frameId);
      // Decode the next frame off-screen first. Only after that succeeds does
      // it replace the visible frame, so a slow or failed request keeps the
      // previous screen instead of flashing blank.
      const loader = new Image();
      loader.decoding = 'async';
      loader.onload = () => {
        if (pendingFrameIdRef.current === frameId) {
          pendingFrameIdRef.current = '';
          pendingSinceRef.current = 0;
        }
        if (!alive || epoch !== epochRef.current) {
          schedule();
          return;
        }
        shownFrameIdRef.current = frameId;
        frameSeqRef.current += 1;
        const id = frameSeqRef.current;
        setFrames((previous) => [...previous.slice(-1), { id, src: url, frameId }]);
        setLoadedSrc(url);
        schedule();
      };
      loader.onerror = () => {
        if (pendingFrameIdRef.current === frameId) {
          pendingFrameIdRef.current = '';
          pendingSinceRef.current = 0;
        }
        schedule();
      };
      loader.src = url;
    };

    wakeFrameRef.current = () => {
      if (!alive) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(tick, 12);
    };

    tick();
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
      if (wakeFrameRef.current) wakeFrameRef.current = null;
    };
  }, [campaignId, active]);

  // Low-latency mirror updates: the backend pushes `live_frame` notifications
  // from the CDP screencast so each newly painted frame is fetched immediately.
  // Polling above remains the fallback if the socket is unavailable.
  useEffect(() => {
    if (!campaignId || !active) return undefined;
    let closed = false;
    let retry = null;
    let socket = null;

    const connect = () => {
      if (closed) return;
      try {
        const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
        const token = localStorage.getItem('hamzooh_token')
          || localStorage.getItem('hamzo_token')
          || localStorage.getItem('mailmind_token')
          || '';
        socket = new WebSocket(`${protocol}://${window.location.host}/linkedin-api${token ? `?token=${encodeURIComponent(token)}` : ''}`);
      } catch {
        return;
      }
      socket.onmessage = (event) => {
        let message;
        try { message = JSON.parse(event.data); } catch { return; }
        if (message?.type !== 'live_frame') return;
        const info = message.data || {};
        if (String(info.campaignId || '') !== String(campaignId)) return;
        if (!info.frameId) return;
        const currentMeta = metaRef.current;
        if (currentMeta) {
          const state = deriveLiveAutomationState(currentMeta, { active });
          if (!state.activeEngine) return;
        }
        // Remember the pushed frame immediately so the frame loop does not
        // wait for the next /live metadata poll to notice it.
        const nextMeta = {
          ...(currentMeta || {}),
          available: true,
          running: true,
          syncing: false,
          reason: '',
          url: info.url || currentMeta?.url || '',
          at: info.at || currentMeta?.at || 0,
          frameId: info.frameId,
        };
        metaRef.current = nextMeta;
        setMeta(nextMeta);
        setError('');
        wakeFrameRef.current?.();
      };
      socket.onclose = () => {
        if (!closed) retry = setTimeout(connect, 4000);
      };
      socket.onerror = () => {};
    };

    connect();
    return () => {
      closed = true;
      if (retry) clearTimeout(retry);
      if (socket) {
        socket.onclose = null;
        socket.close();
      }
    };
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
                    if (pendingFrameIdRef.current === frame.frameId) {
                      pendingFrameIdRef.current = '';
                      pendingSinceRef.current = 0;
                    }
                    shownFrameIdRef.current = frame.frameId;
                    setLoadedSrc(frame.src);
                  }}
                  onError={() => {
                    if (!isTop) return;
                    // A failed refresh must not blank the mirror; keep the last frame.
                    if (pendingFrameIdRef.current === frame.frameId) {
                      pendingFrameIdRef.current = '';
                      pendingSinceRef.current = 0;
                    }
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
