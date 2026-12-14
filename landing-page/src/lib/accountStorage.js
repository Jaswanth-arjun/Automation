/**
 * Browser storage belongs to the browser, not to the account that signed in.
 * Personal records (applications, saved jobs, profile, resumes) were stored
 * under fixed keys, so a second account on the same browser saw the first
 * account's data.
 *
 * Every personal key is now stored per account: `hamzooh_acct:<userId>:<key>`.
 * Data written before this change is moved to the first account that opens the
 * dashboard on that browser, because it was that browser's own data.
 */

const PREFIX = 'hamzooh_acct:';

/** The signed-in account id, or '' when nobody is signed in. */
export function currentAccountId() {
  try {
    const raw = localStorage.getItem('wayin_user');
    if (!raw) return '';
    const user = JSON.parse(raw);
    const id = String(user?.id || '').trim();
    // A demo session has no account and must not own real records.
    if (!id || id === 'demo-user-1' || id === 'anonymous') return '';
    return id;
  } catch {
    return '';
  }
}

/** The storage key for this account (the plain key when signed out). */
export function accountKey(base) {
  const id = currentAccountId();
  return id ? `${PREFIX}${id}:${base}` : base;
}

/** Read a personal value for the current account. */
export function readScoped(base) {
  const key = accountKey(base);
  try {
    const own = localStorage.getItem(key);
    if (own !== null) return own;
    if (key === base) return null;
    // Older data has no account: give it to this account, then consume it so
    // the next account on this browser starts clean.
    const legacy = localStorage.getItem(base);
    if (legacy === null) return null;
    localStorage.setItem(key, legacy);
    localStorage.removeItem(base);
    return legacy;
  } catch {
    return null;
  }
}

/** Write a personal value for the current account. */
export function writeScoped(base, value) {
  try {
    localStorage.setItem(accountKey(base), value);
    // Nothing is left behind for the next account to inherit.
    if (accountKey(base) !== base) localStorage.removeItem(base);
  } catch {
    // Storage full or blocked: the in-memory state still works.
  }
}

/** Remove a personal value for the current account. */
export function removeScoped(base) {
  try {
    localStorage.removeItem(accountKey(base));
  } catch {
    // ignore
  }
}
