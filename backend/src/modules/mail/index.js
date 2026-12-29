/**
 * Mail module: Gmail OAuth/mailbox integration, inbox reading/actions, AI mail
 * drafts and conversation replies, sent mail and referral outreach sending.
 */
export * from './services/gmail.js';
export * from './services/sent-emails.js';
export { registerMailRoutes } from './routes/index.js';
