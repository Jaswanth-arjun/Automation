/**
 * Shared LinkedIn session state check.
 *
 * The hard part is telling three different things apart:
 *
 *   1. a valid signed-in session,
 *   2. a real login wall,
 *   3. a page that merely *mentions* words like "security check".
 *
 * The previous version scanned `document.body.innerText` for challenge words.
 * Those words appear in ordinary LinkedIn UI (help links, feed posts, security
 * banners), so a perfectly healthy session was reported as a challenge, the
 * campaign parked on "Needs attention", and the account was marked expired.
 * Reconnecting then changed nothing because the session was never broken.
 *
 * A challenge is now only reported from positive evidence: a checkpoint URL, a
 * captcha element, or a challenge form. Wording alone is never enough.
 *
 * A signed-in page always shows the global navigation bar or the app shell.
 * Those are checked first, so normal page text can never read as a logout.
 */

export const LINKEDIN_FEED_URL = 'https://www.linkedin.com/feed/';

const CHALLENGE_URL = /\/checkpoint|\/challenge|\/captcha|\/uas\/[^/]*challenge/i;
const LOGGED_OUT_URL = /\/login|\/authwall|\/signin|\/uas\/login/i;

// LinkedIn ships new navigation markup regularly. Any one of these means the
// page was rendered inside a signed-in session.
const NAV_SELECTOR = [
  '#global-nav',
  '.global-nav',
  'header.global-nav',
  '.global-nav__me',
  'img.global-nav__me-photo',
  '.global-nav__primary-items',
  '.global-nav__content',
  'nav[aria-label="Primary Navigation"]',
  '[data-test-global-nav]',
  'header[data-test-id="global-nav"]',
].join(', ');

// Layout-independent signed-in containers. A missing nav selector must never
// read as "logged out" when the page is clearly the signed-in app.
const APP_SHELL_SELECTOR = [
  '.authentication-outlet',
  '#workspace',
  '.scaffold-layout',
  'main.scaffold-layout__main',
].join(', ');

const CHALLENGE_ELEMENT_SELECTOR = [
  'iframe[src*="captcha"]',
  'iframe[title*="challenge" i]',
  '#captcha-internal',
  'input[name*="captcha"]',
  '[data-test-id*="captcha"]',
  'form[action*="checkpoint"]',
].join(', ');

const SIGNIN_TEXT = /sign in to continue|session has expired|log in to continue|join linkedin to see|email or phone\s*password/i;

// Kept only to explain *why* a page stayed "unknown". This wording is a hint,
// never proof: the same phrases appear in normal LinkedIn content.
const CHALLENGE_HINT_TEXT = /captcha|security check|verify your identity|unusual activity|verify it.?s you|quick security check/i;

/**
 * Pure classifier. `facts` is what the page evaluation collected, so this can
 * be unit tested without a browser.
 *
 * Returns { state, evidence } where state is one of
 * 'ok' | 'logged_out' | 'challenge' | 'unknown'.
 */
export function classifyLinkedInPageState({
  url = '',
  hasNav = false,
  hasAppShell = false,
  hasChallengeElement = false,
  hasPasswordField = false,
  bodyText = '',
} = {}) {
  if (CHALLENGE_URL.test(url)) return { state: 'challenge', evidence: 'challenge-url' };
  if (LOGGED_OUT_URL.test(url)) return { state: 'logged_out', evidence: 'login-url' };

  // Signed-in chrome wins: a captcha banner can appear on top of the app while
  // the user is still signed in, so it must not be reported as a logout.
  if (hasNav) return { state: 'ok', evidence: 'nav' };
  if (hasAppShell) return { state: 'ok', evidence: 'app-shell' };

  // Only a real challenge widget counts. Wording in page text never does.
  if (hasChallengeElement) return { state: 'challenge', evidence: 'challenge-element' };
  if (hasPasswordField) return { state: 'logged_out', evidence: 'password-field' };
  if (SIGNIN_TEXT.test(bodyText)) return { state: 'logged_out', evidence: 'signin-text' };
  if (CHALLENGE_HINT_TEXT.test(bodyText)) return { state: 'unknown', evidence: 'challenge-wording-only' };
  return { state: 'unknown', evidence: 'no-marker' };
}

const SELECTORS = {
  nav: NAV_SELECTOR,
  appShell: APP_SHELL_SELECTOR,
  challenge: CHALLENGE_ELEMENT_SELECTOR,
};

/**
 * Returns { state, url, evidence }.
 * 'unknown' means the page showed no signed-in chrome, but also no login or
 * challenge marker (for example still loading). It is never treated as blocked.
 */
export async function inspectLinkedInPage(page) {
  let url = '';
  try {
    url = String(page.url() || '');
  } catch {
    return { state: 'unknown', url: '', evidence: 'no-url' };
  }

  let facts = null;
  try {
    facts = await page.evaluate((selectors) => {
      const visible = (el) => {
        if (!el) return false;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return false;
        const style = getComputedStyle(el);
        return style.visibility !== 'hidden' && style.display !== 'none';
      };
      return {
        hasNav: visible(document.querySelector(selectors.nav)),
        hasAppShell: visible(document.querySelector(selectors.appShell)),
        hasChallengeElement: Boolean(document.querySelector(selectors.challenge)),
        hasPasswordField: Boolean(document.querySelector('input[type="password"], form.login__form, .sign-in-form')),
        bodyText: String(document.body?.innerText || '').slice(0, 4000),
      };
    }, SELECTORS);
  } catch {
    facts = null;
  }

  // A failed read says nothing about the session. The URL is still authoritative.
  if (!facts || typeof facts !== 'object') {
    return { ...classifyLinkedInPageState({ url }), url };
  }

  return { ...classifyLinkedInPageState({ url, ...facts }), url };
}

/** True only when LinkedIn clearly shows a login wall or a security challenge. */
export async function isLinkedInBlocked(page) {
  const check = await inspectLinkedInPage(page);
  return check.state === 'logged_out' || check.state === 'challenge';
}
