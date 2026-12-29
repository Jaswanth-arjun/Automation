import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveLiveAutomationState } from './liveAutomationState.js';

test('a parked campaign is never shown as Live and its stale frame is cleared', () => {
  const view = deriveLiveAutomationState({
    available: false,
    running: false,
    status: 'needs_attention',
    reason: 'No automation is running for this campaign.',
  }, { active: false });
  assert.equal(view.label, 'Needs attention');
  assert.equal(view.tone, 'warn');
  assert.equal(view.clearFrame, true);
  assert.match(view.waitMessage, /needs your attention/i);
  assert.doesNotMatch(view.waitMessage, /No automation is running for this campaign/);
});

test('a running stream shows Live and keeps its frame', () => {
  const view = deriveLiveAutomationState({
    available: true,
    running: true,
    status: 'running',
    frameId: '3-123',
    caption: 'Searching 1st-degree connections at Harman',
  }, { active: true });
  assert.equal(view.label, 'Live');
  assert.equal(view.tone, 'live');
  assert.equal(view.clearFrame, false);
  assert.equal(view.doing, 'Searching 1st-degree connections at Harman');
});

test('a paused campaign is labelled Paused, not Not running', () => {
  const view = deriveLiveAutomationState({
    available: true,
    running: true,
    status: 'paused',
    frameId: '4-456',
  }, { active: true });
  assert.equal(view.label, 'Paused');
  assert.equal(view.tone, 'warn');
  assert.equal(view.clearFrame, false);
});

test('an unavailable page while starting shows the backend reason', () => {
  const view = deriveLiveAutomationState({
    available: false,
    running: true,
    status: 'running',
    reason: 'Starting live view…',
  }, { active: true });
  assert.equal(view.label, 'Connecting');
  assert.equal(view.clearFrame, false);
  assert.equal(view.waitMessage, 'Starting live view…');
});
