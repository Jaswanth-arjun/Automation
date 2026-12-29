/**
 * Preserve the page a signed-out visitor wanted (for example the apply link
 * from a daily digest email) across Google OAuth or email OTP sign-in.
 * Only same-app dashboard paths are stored, so the value can never become an
 * open redirect.
 */

const REDIRECT_KEY = 'hamzooh_post_login_redirect';

export function safePostLoginPath(value) {
  const raw = String(value || '').trim();
  if (!raw || !raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) return '';
  if (!raw.startsWith('/dashboard')) return '';
  if (/[\u0000-\u001f]/.test(raw)) return '';
  return raw.slice(0, 2000);
}

export function rememberPostLoginRedirect(value) {
  const safe = safePostLoginPath(value);
  if (!safe) return '';
  try {
    localStorage.setItem(REDIRECT_KEY, safe);
  } catch {
    /* storage disabled: sign-in still falls back to /dashboard */
  }
  return safe;
}

export function peekPostLoginRedirect() {
  try {
    return safePostLoginPath(localStorage.getItem(REDIRECT_KEY));
  } catch {
    return '';
  }
}

export function consumePostLoginRedirect() {
  const safe = peekPostLoginRedirect();
  try {
    localStorage.removeItem(REDIRECT_KEY);
  } catch {
    /* ignore */
  }
  return safe;
}

export function clearPostLoginRedirect() {
  try {
    localStorage.removeItem(REDIRECT_KEY);
  } catch {
    /* ignore */
  }
}

const CONNECT_GMAIL_KEY = 'hamzooh_connect_gmail_after_login';

/**
 * The server no longer recognises the saved session, so the user must sign in
 * again before Gmail can be connected. Remember where to come back and that
 * the connect should continue on its own.
 */
export function rememberGmailConnectAfterLogin(returnPath = '/dashboard/mail?connect=gmail') {
  rememberPostLoginRedirect(returnPath);
  try {
    localStorage.setItem(CONNECT_GMAIL_KEY, '1');
  } catch {
    /* storage disabled: the user can press Connect Gmail again after sign-in */
  }
}

/** True once, when a sign-in was started only to finish connecting Gmail. */
export function consumeGmailConnectAfterLogin() {
  try {
    const pending = localStorage.getItem(CONNECT_GMAIL_KEY) === '1';
    if (pending) localStorage.removeItem(CONNECT_GMAIL_KEY);
    return pending;
  } catch {
    return false;
  }
}
