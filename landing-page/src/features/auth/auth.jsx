import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { adoptLegacyAccountData, pullAccountState } from '../../lib/accountStorage';
import { clearPostLoginRedirect } from './utils/postLoginRedirect';

const AuthContext = createContext(null);

const TOKEN_KEY = 'hamzooh_token';
const LEGACY_TOKEN_KEY = 'mailmind_token';
const USER_KEY = 'wayin_user';
const API_URL = '';

function readCachedUser() {
  try {
    const raw = localStorage.getItem(USER_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);
  const [token, setTokenState] = useState(null);

  const setToken = useCallback((t) => {
    if (t) {
      localStorage.setItem(TOKEN_KEY, t);
      localStorage.setItem(LEGACY_TOKEN_KEY, t);
    } else {
      localStorage.removeItem(TOKEN_KEY);
      localStorage.removeItem(LEGACY_TOKEN_KEY);
    }
    setTokenState(t);
  }, []);

  const fetchUser = useCallback(async (jwt) => {
    try {
      const res = await fetch(`/api/dashboard`, {
        headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
      });
      if (!res.ok) throw new Error('Failed to fetch user');
      const data = await res.json();
      const cached = readCachedUser();
      // The account id is the key every personal record is scoped to. An expired
      // session answers with an empty id, and writing that would point every
      // store at the signed-out keys — a returning user would look brand new
      // and be asked to create the profile they already have.
      const id = String(data.user?.id || cached?.id || '').trim();
      const u = {
        id,
        email: data.user?.email || data.user?.gmailConnection?.gmailEmail || cached?.email || '',
        displayName: data.user?.displayName || cached?.displayName || '',
        avatarUrl: data.user?.avatarUrl || cached?.avatarUrl || '',
        gmailConnected: Boolean(data.user?.gmailConnection?.connected ?? cached?.gmailConnected),
        gmailEmail: data.user?.gmailConnection?.gmailEmail || cached?.gmailEmail || '',
      };
      setUser(u);
      if (id) {
        localStorage.setItem(USER_KEY, JSON.stringify(u));
        // Records saved under an older id for this same person (google-<email>,
        // or a profile carrying their email) move to the real account.
        adoptLegacyAccountData(u);
        await pullAccountState(jwt, u);
      }
      return u;
    } catch {
      // Try cached user
      const cached = readCachedUser();
      if (cached) {
        setUser(cached);
        adoptLegacyAccountData(cached);
        return cached;
      }
      return null;
    }
  }, []);

  useEffect(() => {
    const stored = localStorage.getItem(TOKEN_KEY) || localStorage.getItem('hamzo_token') || localStorage.getItem(LEGACY_TOKEN_KEY);
    if (stored) {
      setTokenState(stored);
      fetchUser(stored).finally(() => setLoading(false));
    } else {
      // Demo fallback — allow exploring without backend
      const cached = localStorage.getItem(USER_KEY);
      if (cached) {
        setUser(JSON.parse(cached));
      }
      setLoading(false);
    }
  }, [fetchUser]);

  const loginGoogle = useCallback(async () => {
    const res = await fetch(`/api/auth/google-url`);
    if (!res.ok) {
      throw new Error(`Backend error (${res.status}): Failed to retrieve Google Auth URL. Please ensure the backend server is running on port 3000.`);
    }
    const data = await res.json();
    if (data.authUrl) {
      window.location.href = data.authUrl;
    } else {
      throw new Error('No authorization URL returned by the backend.');
    }
  }, []);

  const loginDemo = useCallback(() => {
    const demoUser = {
      id: 'demo-user-1',
      email: 'user@example.com',
      displayName: 'Demo User',
      avatarUrl: '',
      gmailConnected: false,
      gmailEmail: '',
    };
    setUser(demoUser);
    localStorage.setItem(USER_KEY, JSON.stringify(demoUser));
    setToken('demo_token');
  }, [setToken]);

  const requestOtp = useCallback(async (email) => {
    const res = await fetch('/api/auth/request-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not send the login code.');
    return data;
  }, []);

  const verifyOtp = useCallback(async (email, otp) => {
    const res = await fetch('/api/auth/verify-otp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, otp }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'The code is invalid or expired.');
    setUser(data.user);
    localStorage.setItem(USER_KEY, JSON.stringify(data.user));
    adoptLegacyAccountData(data.user);
    setToken(data.token);
    await pullAccountState(data.token, data.user);
    return data.user;
  }, [setToken]);

  const handleCallback = useCallback(async (jwt) => {
    setToken(jwt);
    await fetchUser(jwt);
  }, [setToken, fetchUser]);

  const logout = useCallback(() => {
    setToken(null);
    setUser(null);
    localStorage.removeItem(USER_KEY);
    localStorage.removeItem('wayin_profile');
    localStorage.removeItem('wayin_resumes');
    localStorage.removeItem('wayin_applications');
    localStorage.removeItem('wayin_apply_progress');
    clearPostLoginRedirect();
  }, [setToken]);

  const isAuthenticated = Boolean(token || user);

  return (
    <AuthContext.Provider value={{ user, token, loading, isAuthenticated, login: loginGoogle, loginGoogle, loginDemo, requestOtp, verifyOtp, logout, handleCallback, fetchUser }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
