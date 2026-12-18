import test from 'node:test';
import assert from 'node:assert/strict';
import { isSessionAttentionCampaign } from '../lib/campaign-store.js';

// Reconnecting LinkedIn must clear the "Needs your attention" card that the old
// session error left behind. The same rule decides which parked campaigns are
// safe to clear, so it is tested on its own.

test('a campaign parked on a session error is cleared after reconnect', () => {
  for (const error of [
    'Your LinkedIn session has expired. Reconnect LinkedIn on the LinkedIn page, then resume the campaign.',
    'LinkedIn asked for a verification check. Reconnect LinkedIn from the LinkedIn page, then resume the campaign.',
    'LinkedIn requires sign-in or a security check. Complete it in LinkedIn, then resume the campaign.',
    'LinkedIn asked for a sign-in during the campaign. Reconnect and resume.',
  ]) {
    assert.equal(
      isSessionAttentionCampaign({ status: 'needs_attention', error }),
      true,
      `should clear: ${error}`,
    );
  }
});

test('a campaign parked on a real failure is left alone', () => {
  for (const error of [
    'Could not open LinkedIn to check your session: net::ERR_CONNECTION_RESET',
    'The Chrome profile is locked by another window.',
    'No eligible people found for this company.',
    '',
  ]) {
    assert.equal(
      isSessionAttentionCampaign({ status: 'needs_attention', error }),
      false,
      `should keep: ${error}`,
    );
  }
});

test('only needs_attention campaigns are considered', () => {
  for (const status of ['running', 'paused', 'queued', 'completed', 'failed', 'stopped', 'waiting']) {
    assert.equal(
      isSessionAttentionCampaign({ status, error: 'Your LinkedIn session has expired. Reconnect LinkedIn.' }),
      false,
      `status ${status} must not be touched`,
    );
  }
  assert.equal(isSessionAttentionCampaign(null), false);
});
