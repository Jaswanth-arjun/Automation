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

// Records that describe the person, not the browser tab. Only these are matched
// by the email inside them, so an unrelated key can never be copied by accident.
const PROFILE_BASES = new Set(['wayin_profile', 'wayin_resumes']);

export function readAccountEmail(user) {
  const email = String(user?.email || user?.gmailEmail || '').trim().toLowerCase();
  return email;
}

/**
 * Older builds could store a person's records under an id that no longer
 * matches the signed-in account: a Google sign-in used `google-<email>` until
 * the server's real id arrived, and an expired session could briefly wipe the
 * id to ''. When the id changes, every scoped key looks empty and a returning
 * user is asked to create the profile they already made.
 *
 * Copy those records to the signed-in account when they provably belong to the
 * same person (the old google-<email> id, or the same email inside the record).
 * Nothing already stored for this account is ever overwritten.
 */
export function adoptLegacyAccountData(user) {
  const id = String(user?.id || '').trim();
  // A demo session or a session without an id owns no real records.
  if (!id || id === 'demo-user-1' || id === 'anonymous') return;
  const email = readAccountEmail(user);
  const googleId = email ? `google-${email}` : '';

  let keys = [];
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key && key.startsWith(PREFIX)) keys.push(key);
    }
  } catch {
    return;
  }

  for (const key of keys) {
    const rest = key.slice(PREFIX.length);
    const sep = rest.indexOf(':');
    if (sep <= 0) continue;
    const owner = rest.slice(0, sep);
    const base = rest.slice(sep + 1);
    if (!base || owner === id) continue;

    const currentKey = `${PREFIX}${id}:${base}`;
    try {
      if (localStorage.getItem(currentKey) !== null) continue;
      const value = localStorage.getItem(key);
      if (value === null) continue;

      let mine = Boolean(googleId) && owner === googleId;
      if (!mine && email && PROFILE_BASES.has(base)) {
        // Same email in the stored profile/resumes means the same account.
        mine = value.toLowerCase().includes(email);
      }
      if (!mine && email && base === 'gmail_email') {
        mine = value.trim().toLowerCase() === email;
      }
      if (!mine) continue;

      localStorage.setItem(currentKey, value);
      // The google-<email> id is a legacy alias of this exact account, so the
      // duplicate can go. Other ids may still be in use by another build.
      if (owner === googleId) localStorage.removeItem(key);
    } catch {
      // Storage full or blocked: the record simply is not adopted.
    }
  }
}
