/**
 * Async request-scoped context shared across feature modules.
 *
 * The HTTP composition root runs every /api request inside both stores so
 * feature services can read the caller's plan tier and Gmail mailbox without
 * threading extra parameters through every function.
 */
import { AsyncLocalStorage } from 'async_hooks';

export const aiTierStorage = new AsyncLocalStorage();
export const gmailMailboxStorage = new AsyncLocalStorage();
