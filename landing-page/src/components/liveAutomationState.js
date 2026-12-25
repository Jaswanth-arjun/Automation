// Pure state mapping for the Live Automation mirror. Keeping this outside the
// React component lets tests verify that a parked/finished campaign never looks
// "Live" and never keeps a stale frame on screen.

const FINISHED_STATUSES = new Set(['completed', 'partially_completed', 'failed', 'stopped']);

function genericIdleReason(message) {
  return !message || /no automation is running|starting up|between stages/i.test(message);
}

export function deriveLiveAutomationState(meta, { active = false, error = '', missingRoute = false } = {}) {
  const status = String(meta?.status || '');
  const running = typeof meta?.running === 'boolean' ? meta.running : Boolean(active);
  const available = Boolean(meta?.available);
  const syncing = Boolean(meta?.syncing);
  const paused = status === 'paused';
  const attention = status === 'needs_attention';
  const finished = FINISHED_STATUSES.has(status);
  const activeEngine = running && !attention && !finished;

  let label = 'Not running';
  if (attention) label = 'Needs attention';
  else if (finished) label = 'Finished';
  else if (paused) label = 'Paused';
  else if (activeEngine || active) label = available ? (syncing ? 'Updating' : 'Live') : 'Connecting';

  const tone = available && activeEngine
    ? (paused ? 'warn' : 'live')
    : (attention || paused ? 'warn' : 'idle');

  let waitMessage = String(meta?.reason || '').trim();
  if (missingRoute) {
    waitMessage = 'Live view needs the backend restarted before it can stream.';
  } else if (attention && genericIdleReason(waitMessage)) {
    waitMessage = 'Automation needs your attention. Resume or start the campaign again to continue watching the browser.';
  } else if (paused && genericIdleReason(waitMessage)) {
    waitMessage = 'Campaign is paused. Resume it to keep watching the automation browser.';
  } else if (!waitMessage && error) {
    waitMessage = error;
  } else if (!waitMessage && !activeEngine && !active) {
    waitMessage = 'No automation is running right now.';
  } else if (!waitMessage) {
    waitMessage = 'Waiting for the automation browser…';
  }

  const caption = String(meta?.caption || '').trim();
  const doing = caption
    || (attention
      ? 'Automation needs your attention before it can continue.'
      : finished
        ? 'Campaign finished. No browser is running.'
        : paused
          ? 'Campaign is paused.'
          : (activeEngine || active)
            ? 'Starting the browser and signing in to LinkedIn…'
            : 'No automation is running right now.');

  // A parked/finished campaign has closed its browser. Drop every old frame so
  // the mirror cannot show a stale screen under a "not running" message.
  // While the engine is actively running, keep the last painted frame during
  // brief tab switches / profile loads instead of flashing white.
  const clearFrame = Boolean(meta) && (
    !active
    || running === false
    || attention
    || finished
    || status === 'stopped'
  );

  return {
    status,
    running,
    available,
    syncing,
    paused,
    attention,
    finished,
    activeEngine,
    label,
    tone,
    waitMessage,
    doing,
    clearFrame,
  };
}
