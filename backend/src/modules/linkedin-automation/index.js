/**
 * LinkedIn Automation module public interface.
 *
 * Everything LinkedIn-specific (session management, connection-request
 * automation, status sync, live view, multi-stage referral campaigns) is
 * owned by this module. Other parts of the application should import from
 * here instead of reaching into services/routes directly.
 */
export {
  configureLinkedInRuntime,
  sessionManager,
  runtime,
  liveView,
  pushLog,
  broadcast,
  broadcastToUser,
  broadcastConnections,
  broadcastCampaign,
  healCampaignsAfterReconnect,
  liveBrowserForReuse,
  liveProfileOwner,
  activeAutomationBrowser,
  liveStatusSnapshot,
  campaignProgressSnapshot,
  attachCampaignEngine,
  stopBackgroundTracker,
  releaseLinkedInProfileForCampaign,
  triggerStatusSync,
  startLinkedInAutoSync,
  legacyBackfillOwner,
} from './services/runtime.js';

export { registerLinkedInRoutes } from './routes/index.js';
export { linkedInUserId, linkedInUserIdOrReject } from '../../shared/utils/requestIdentity.js';

export { LinkedInSessionManager, buildLiAtCookie } from './services/session-manager.js';
export { LinkedInBotEngine } from './services/bot-engine.js';
export {
  LinkedInTrackerEngine,
  setLiveSearchSessionDir,
  readLinkedInThread,
  sendLinkedInMessage,
  navigateLinkedInPage,
  runLiveSearchInBrowser,
  PEOPLE_SCRAPE_SCRIPT,
  resolveLinkedInCompanyId,
} from './services/tracker-engine.js';
export {
  ReferralCampaignEngine,
} from './services/referral-campaign-engine.js';
export {
  campaignStore,
  setLegacyCampaignOwner,
  isStaleUnfinishedCampaign,
  isSessionAttentionCampaign,
  STAGE_ORDER,
  STAGE_LABELS,
  CAMPAIGN_STATUSES,
} from './services/campaign-store.js';
export { LiveView } from './services/live-view.js';
export {
  LINKEDIN_FEED_URL,
  inspectLinkedInPage,
  isLinkedInBlocked,
  classifyLinkedInPageState,
} from './services/linkedin-session-guard.js';
export {
  readLinkedInCompanyDomains,
} from './services/linkedin-company-domains.js';
export { linkedInLinkProblem, normalizeLinkedInJobUrl } from './services/linkedin-job-link.js';
