// LinkedIn Automation API client. Endpoint definitions live with the feature;
// the shared api facade spreads this object so existing callers keep working.
import { apiFetch, getToken } from '../../../shared/lib/httpClient.js';

const LINKEDIN_API = '/linkedin-api';

export const linkedInApi = {
  // LinkedIn automation
  getLinkedInStatus: () => apiFetch(LINKEDIN_API, '/api/status'),
  getLinkedInConnections: (filter = {}) => {
    const params = new URLSearchParams(filter);
    return apiFetch(LINKEDIN_API, `/api/connections?${params}`);
  },
  getLinkedInAnalytics: (company = 'all') => {
    const params = new URLSearchParams();
    if (company && company !== 'all') params.set('company', company);
    const query = params.toString();
    return apiFetch(LINKEDIN_API, `/api/analytics${query ? `?${query}` : ''}`);
  },
  getLinkedInLogs: () => apiFetch(LINKEDIN_API, '/api/logs'),
  startLinkedIn: (config) => apiFetch(LINKEDIN_API, '/api/start', { method: 'POST', body: JSON.stringify(config) }),
  stopLinkedIn: () => apiFetch(LINKEDIN_API, '/api/stop', { method: 'POST' }),
  syncLinkedInStatus: (userId) => apiFetch(LINKEDIN_API, '/api/sync-status', { method: 'POST', body: JSON.stringify({ userId }) }),

  // Multi-stage referral campaign (persistent, backend-executed)
  listCampaigns: () => apiFetch(LINKEDIN_API, '/api/campaigns'),
  getActiveCampaign: () => apiFetch(LINKEDIN_API, '/api/campaigns/active'),
  getCampaign: (id) => apiFetch(LINKEDIN_API, `/api/campaigns/${encodeURIComponent(id)}`),
  startCampaign: (payload) => apiFetch(LINKEDIN_API, '/api/campaigns', { method: 'POST', body: JSON.stringify(payload) }),
  pauseCampaign: (id) => apiFetch(LINKEDIN_API, `/api/campaigns/${encodeURIComponent(id)}/pause`, { method: 'POST' }),
  resumeCampaign: (id, payload = {}) => apiFetch(LINKEDIN_API, `/api/campaigns/${encodeURIComponent(id)}/resume`, { method: 'POST', body: JSON.stringify(payload) }),
  stopCampaign: (id) => apiFetch(LINKEDIN_API, `/api/campaigns/${encodeURIComponent(id)}/stop`, { method: 'POST' }),
  skipCampaignUser: (id) => apiFetch(LINKEDIN_API, `/api/campaigns/${encodeURIComponent(id)}/skip-user`, { method: 'POST' }),
  skipCampaignStage: (id) => apiFetch(LINKEDIN_API, `/api/campaigns/${encodeURIComponent(id)}/skip-stage`, { method: 'POST' }),
  // Watch Automation: a mirror of the page the campaign engine is working in.
  getCampaignLive: (id) => apiFetch(LINKEDIN_API, `/api/campaigns/${encodeURIComponent(id)}/live`),
  // Loaded as an <img>, which cannot send an Authorization header. The token
  // and cache-buster must be separate query params (`?token=...&t=...`), or the
  // token becomes `TOKEN?t=...` and the frame request is rejected as another
  // account's campaign.
  campaignLiveFrameUrl: (id, cacheBust = '') => {
    const base = `${LINKEDIN_API}/api/campaigns/${encodeURIComponent(id)}/live/frame?token=${encodeURIComponent(getToken() || '')}`;
    return cacheBust === '' || cacheBust === null || cacheBust === undefined
      ? base
      : `${base}&t=${encodeURIComponent(cacheBust)}`;
  },

  // Per-user LinkedIn account connect
  // No `'default'` fallback: an empty id must ask the server for "nobody", not
  // for a profile that every account would share.
  getLinkedInAccount: (userId) => apiFetch(LINKEDIN_API, `/api/linkedin-account?userId=${encodeURIComponent(userId || '')}`),
  connectLinkedIn: (userId) => apiFetch(LINKEDIN_API, '/api/linkedin/connect', { method: 'POST', body: JSON.stringify({ userId }) }),
  linkedInLoginFrameUrl: (userId) => `${LINKEDIN_API}/api/linkedin/login-frame?userId=${encodeURIComponent(userId)}`,
  sendLinkedInLoginInput: (payload) => apiFetch(LINKEDIN_API, '/api/linkedin/login-input', { method: 'POST', body: JSON.stringify(payload) }),
  connectLinkedInCookie: (userId, liAt, options = {}) => apiFetch(LINKEDIN_API, '/api/linkedin/connect-cookie', {
    method: 'POST',
    body: JSON.stringify({ userId, liAt, freshLogin: options.freshLogin === true }),
  }),
  disconnectLinkedIn: (userId) => apiFetch(LINKEDIN_API, '/api/linkedin/disconnect', { method: 'POST', body: JSON.stringify({ userId }) }),
  verifyLinkedIn: (userId) => apiFetch(LINKEDIN_API, '/api/linkedin/verify', { method: 'POST', body: JSON.stringify({ userId }) }),
  // Live conversation with one contact, from the user's own LinkedIn account
  getLinkedInThread: (payload) => apiFetch(LINKEDIN_API, '/api/linkedin/thread', { method: 'POST', body: JSON.stringify(payload) }),
  sendLinkedInMessage: (payload) => apiFetch(LINKEDIN_API, '/api/linkedin/send-message', { method: 'POST', body: JSON.stringify(payload) }),

};
