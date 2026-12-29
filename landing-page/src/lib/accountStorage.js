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
export const SYNC_KEYS = [
  'wayin_profile',
  'wayin_resumes',
  'wayin_saved_jobs',
  'wayin_applications',
  'wayin_apply_progress',
];
const SYNC_KEY_SET = new Set(SYNC_KEYS);

let isApplyingRemote = false;
let syncTimer = null;
let pendingUpdates = {};

function getStoredToken() {
  try {
    return localStorage.getItem('hamzooh_token')
      || localStorage.getItem('hamzo_token')
      || localStorage.getItem('mailmind_token')
      || '';
  } catch {
    return '';
  }
}

function isEmptyJsonValue(value) {
  if (value === null || value === undefined) return true;
  const trimmed = String(value).trim();
  return !trimmed || trimmed === '{}' || trimmed === '[]' || trimmed === 'null';
}

function flushAccountSync() {
  syncTimer = null;
  const updates = pendingUpdates;
  pendingUpdates = {};
  if (!Object.keys(updates).length) return;
  const token = getStoredToken();
  const id = currentAccountId();
  if (!token || !id || token === 'demo_token') return;
  fetch('/api/account/state', {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ updates }),
  }).catch(() => { /* best-effort background sync */ });
}

function queueAccountSync(base, value) {
  if (isApplyingRemote || !SYNC_KEY_SET.has(base)) return;
  const id = currentAccountId();
  const token = getStoredToken();
  if (!id || !token || token === 'demo_token') return;
  pendingUpdates[base] = value === undefined ? null : value;
  if (syncTimer) clearTimeout(syncTimer);
  syncTimer = setTimeout(flushAccountSync, 350);
}

/**
 * Pull account data from the server into localStorage for the signed-in user
 * (so signing in on mobile with the same email shows the exact same profile,
 * resumes, saved jobs, applications, and progress as laptop).
 * Also seeds the server with any local data the server does not have yet.
 */
export async function pullAccountState(jwt, user) {
  const id = String(user?.id || currentAccountId() || '').trim();
  const token = String(jwt || getStoredToken() || '').trim();
  if (!id || id === 'demo-user-1' || id === 'anonymous' || !token || token === 'demo_token') return false;
  try {
    const res = await fetch('/api/account/state', {
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    });
    if (!res.ok) return false;
    const data = await res.json();
    const remoteState = data?.state && typeof data.state === 'object' ? data.state : {};
    const toPush = {};

    isApplyingRemote = true;
    try {
      for (const base of SYNC_KEYS) {
        const key = `${PREFIX}${id}:${base}`;
        const localVal = localStorage.getItem(key);
        const remoteVal = typeof remoteState[base] === 'string' ? remoteState[base] : null;
        if (remoteVal !== null && !isEmptyJsonValue(remoteVal)) {
          if (isEmptyJsonValue(localVal)) {
            localStorage.setItem(key, remoteVal);
          }
        } else if (localVal !== null && !isEmptyJsonValue(localVal)) {
          toPush[base] = localVal;
        }
      }
    } finally {
      isApplyingRemote = false;
    }

    if (Object.keys(toPush).length) {
      fetch('/api/account/state', {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ updates: toPush }),
      }).catch(() => {});
    }
    return true;
  } catch {
    return false;
  }
}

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
    queueAccountSync(base, value);
  } catch {
    // Storage full or blocked: the in-memory state still works.
  }
}

/** Remove a personal value for the current account. */
export function removeScoped(base) {
  try {
    localStorage.removeItem(accountKey(base));
    queueAccountSync(base, null);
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
