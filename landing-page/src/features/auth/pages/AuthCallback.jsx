import React, { useEffect } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useAuth } from '../auth';
import VideoLoader from '../../../shared/components/VideoLoader';
import { adoptLegacyAccountData, readScoped, writeScoped } from '../../../lib/accountStorage';
import { consumePostLoginRedirect } from '../utils/postLoginRedirect';

const USER_KEY = 'wayin_user';

function cachedUser() {
  try {
    const raw = localStorage.getItem(USER_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function savedProfile() {
  const raw = readScoped('wayin_profile');
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Google already knows the person's name, so it can fill the empty name field.
 * It is written inside the signed-in account's own record — never the shared
 * plain key, which the next account on this browser would inherit.
 */
function applyGoogleName(name, email) {
  if (!name) return;
  const profile = savedProfile();
  if (profile.fullName && profile.fullName !== 'Your Name') return;
  writeScoped('wayin_profile', JSON.stringify({
    ...profile,
    fullName: name,
    email: profile.email || email,
  }));
}

export default function AuthCallback() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const { handleCallback } = useAuth();

  useEffect(() => {
    const token = params.get('token');
    const connected = params.get('connected');
    const login = params.get('login');
    const email = params.get('email');
    const name = params.get('name') || '';
    const picture = params.get('picture') || '';

    if (token && login !== 'true') {
      handleCallback(token).then(() => {
        navigate(consumePostLoginRedirect() || '/dashboard', { replace: true });
      });
      return;
    }

    if (login === 'true' && email) {
      const loginToken = token || 'google_oauth_session';
      const person = {
        email,
        displayName: name || email.split('@')[0],
        avatarUrl: picture,
        gmailConnected: false,
        gmailEmail: '',
      };

      // Signing in replaces whoever used this browser before. Clear the cached
      // identity first so a failed profile call can never leave the previous
      // account's id (and therefore the previous account's records) in place.
      localStorage.removeItem(USER_KEY);
      localStorage.setItem('hamzooh_token', loginToken);
      localStorage.setItem('hamzo_token', loginToken);
      localStorage.setItem('mailmind_token', loginToken);
      localStorage.removeItem('hamzooh_gmail_connected');
      localStorage.removeItem('hamzooh_gmail_email');
      localStorage.removeItem('mailmind_gmail_connected');
      localStorage.removeItem('mailmind_gmail_email');

      handleCallback(loginToken).then(() => {
        // The server session decides the account id. Only when it could not be
        // read do we sign in under the legacy google-<email> id; the next good
        // login adopts anything saved under it.
        if (!cachedUser()?.id) {
          localStorage.setItem(USER_KEY, JSON.stringify({ id: `google-${email}`, ...person }));
        }
        const signedIn = cachedUser();
        if (signedIn) adoptLegacyAccountData(signedIn);
        applyGoogleName(name, email);
        navigate(consumePostLoginRedirect() || '/dashboard', { replace: true });
      });
      return;
    }

    if (connected === 'true' && email) {
      // Connecting a mailbox must not touch the session. This branch used to
      // replace the signed-in token with the placeholder `google_oauth_session`,
      // so the server saw a visitor with no account and the Mail page said
      // "Not connected" right after a good connect.
      const sessionToken =
        localStorage.getItem('hamzooh_token') ||
        localStorage.getItem('hamzo_token') ||
        localStorage.getItem('mailmind_token') ||
        '';
      const hasSession = Boolean(sessionToken) && sessionToken !== 'google_oauth_session' && sessionToken !== 'demo_token';

      if (!hasSession) {
        // Nobody was signed in, so this mailbox has no owner. Do not pretend it
        // is connected: send the browser to sign in first.
        navigate('/auth', { replace: true });
        return;
      }

      handleCallback(sessionToken).then(() => {
        // Resolve the account id before touching storage, then attach the
        // mailbox to that account only.
        const existing = cachedUser() || {};
        localStorage.setItem(USER_KEY, JSON.stringify({
          ...existing,
          gmailConnected: true,
          gmailEmail: email,
        }));
        writeScoped('gmail_connected', 'true');
        writeScoped('gmail_email', email);
        applyGoogleName(name, email);
        navigate(`/dashboard/mail?connected=true&email=${encodeURIComponent(email)}`, { replace: true });
      });
      return;
    }

    navigate('/auth', { replace: true });
  }, [params, handleCallback, navigate]);

  return <VideoLoader isLoading={true} />;
}
