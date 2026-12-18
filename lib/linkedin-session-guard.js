/**
 * Shared LinkedIn session state check.
 *
 * Earlier code searched the whole page text for words like "security check"
 * or "verify your identity". Those words also appear in normal feed posts, so
 * a perfectly valid session could be reported as a challenge and every campaign
 * stopped at "Needs attention".
 *
 * A signed-in LinkedIn page always shows the global navigation bar. Challenge
 * and login pages never do. This helper checks the URL first, then the signed-in
 * navigation, and only then looks for challenge / login markers.
 */

export const LINKEDIN_FEED_URL = 'https://www.linkedin.com/feed/';

const CHALLENGE_URL = /\/checkpoint|\/challenge|\/captcha|\/uas\/[^/]*challenge/i;
const LOGGED_OUT_URL = /\/login|\/authwall|\/signin|\/uas\/login/i;

const NAV_SELECTOR = [
  '#global-nav',
  '.global-nav',
  'header.global-nav',
  '.global-nav__me',
  'img.global-nav__me-photo',
  'nav[aria-label="Primary Navigation"]',
].join(', ');

const CHALLENGE_TEXT = /captcha|security check|verify your identity|unusual activity|verify it.?s you|quick security check/i;
const SIGNIN_TEXT = /sign in to continue|session has expired|log in to continue|join linkedin to see|email or phone\s*password/i;

/**
 * Returns { state: 'ok' | 'logged_out' | 'challenge' | 'unknown', url }.
 * 'unknown' means the page did not show a signed-in navigation bar, but it
 * also showed no login or challenge marker (for example still loading).
 */
export async function inspectLinkedInPage(page) {
  let url = '';
  try {
    url = String(page.url() || '');
  } catch {
    return { state: 'unknown', url: '' };
  }
  if (CHALLENGE_URL.test(url)) return { state: 'challenge', url };
  if (LOGGED_OUT_URL.test(url)) return { state: 'logged_out', url };

  const dom = await page.evaluate((navSelector) => {
    const nav = document.querySelector(navSelector);
    if (nav) {
      const rect = nav.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) return { state: 'ok' };
    }

    const captcha = document.querySelector(
      'iframe[src*="captcha"], iframe[title*="challenge" i], #captcha-internal, [class*="captcha"], input[name*="captcha"]',
    );
    if (captcha) return { state: 'challenge' };

    const bodyText = String(document.body?.innerText || '').slice(0, 4000);
    if (/captcha|security check|verify your identity|unusual activity|verify it.?s you|quick security check/i.test(bodyText)) {
      return { state: 'challenge' };
    }

    const passwordField = document.querySelector('input[type="password"], #username, form.login__form, .sign-in-form');
    if (passwordField) return { state: 'logged_out' };
    if (/sign in to continue|session has expired|log in to continue|join linkedin to see/i.test(bodyText)) {
      return { state: 'logged_out' };
    }
    return { state: 'unknown' };
  }, NAV_SELECTOR).catch(() => ({ state: 'unknown' }));

  return { state: dom.state, url };
}

/** True only when LinkedIn clearly shows a login wall or a security challenge. */
export async function isLinkedInBlocked(page) {
  const check = await inspectLinkedInPage(page);
  return check.state === 'logged_out' || check.state === 'challenge';
}
