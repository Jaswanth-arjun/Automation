/**
 * LinkedIn Automation frontend feature module.
 *
 * Owns the LinkedIn dashboard page, campaign/live-view components, feature
 * utilities and the LinkedIn Automation API service.
 */
export { default as LinkedInAutomation } from './pages/LinkedInAutomation.jsx';
export { default as CampaignStatus } from './components/CampaignStatus.jsx';
export { default as LiveAutomationView } from './components/LiveAutomationView.jsx';
export { deriveLiveAutomationState } from './utils/liveAutomationState.js';
export { DEFAULT_CONNECTION_NOTE, resolveConnectionNote } from './utils/connectionNote.js';
export { linkedInApi } from './services/linkedinApi.js';
