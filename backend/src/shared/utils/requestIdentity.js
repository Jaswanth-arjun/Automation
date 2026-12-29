/**
 * Request identity helpers shared by LinkedIn Automation and Mail features.
 * The identity of a request is the signed-in account, never a value the
 * browser picked. `userId` from the body/query is used only when no session
 * token is present (engine/extension calls), and the shared placeholder ids
 * are always refused.
 */
import { resolveUser } from '../../modules/billing/services/entitlements.js';
import { userForToken } from '../../modules/billing/services/store.js';

const SHARED_LINKEDIN_IDS = new Set([
  '', 'default', 'default-user', 'anonymous', 'demo-user-1', 'google_oauth_session', 'demo_token',
]);

export function linkedInUserId(req, provided) {
  const sessionUser = resolveUser(req)
    // An <img>/frame request cannot send an Authorization header, so the same
    // page passes its token as ?token=.
    || userForToken(String(req?.query?.token || '').trim());
  if (sessionUser?.id) return sessionUser.id;
  const clean = String(provided || '').trim();
  if (SHARED_LINKEDIN_IDS.has(clean.toLowerCase())) return '';
  return clean;
}

// An action that changes whose LinkedIn session is used needs a real owner.
export function linkedInUserIdOrReject(req, provided, res) {
  const userId = linkedInUserId(req, provided);
  if (userId) return userId;
  res.status(401).json({
    error: 'Sign in to your own account to change your LinkedIn connection.',
    code: 'auth_required',
  });
  return '';
}
