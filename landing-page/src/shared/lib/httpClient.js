// Shared HTTP client used by the shared API facade and feature API services.
// Extracted from lib/api.js so features can own their endpoint definitions
// without creating a circular dependency with the shared api facade.

export function getToken() {
  return localStorage.getItem('hamzooh_token') || localStorage.getItem('hamzo_token') || localStorage.getItem('mailmind_token');
}

/** Auth headers for the few plain `fetch` calls (the saved-answers vault). */
export function authHeaders() {
  const token = getToken();
  return token && token !== 'demo_token' ? { Authorization: `Bearer ${token}` } : {};
}

/**
 * Cloudflare/proxy error pages are HTML, not JSON. Showing the raw page in the
 * dashboard looked like a crash ("<!DOCTYPE html>..."), so turn HTML bodies
 * into a short human message instead.
 */
function htmlErrorMessage(text) {
  const raw = String(text || '');
  if (!/<(?:!doctype|html|head|body|title|div|h1)\b/i.test(raw)) return '';
  const title = (raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const heading = (raw.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1] || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const label = `${title} ${heading}`;
  if (/524|timeout|timed out/i.test(label) || /524:\s*A timeout occurred/i.test(raw)) {
    return 'The server took too long to respond. Please try again in a moment.';
  }
  if (/access denied|attention required|just a moment|cloudflare/i.test(label)) {
    return 'The request was blocked by the server proxy. Refresh the page and try again.';
  }
  if (title) return title.slice(0, 180);
  if (heading) return heading.slice(0, 180);
  return 'The server returned an HTML error page instead of a JSON response. Please try again.';
}

export async function apiFetch(baseUrl, path, options = {}) {
  const token = getToken();
  const headers = {
    'Content-Type': 'application/json',
    ...(token && token !== 'demo_token' ? { Authorization: `Bearer ${token}` } : {}),
    ...(options.headers || {}),
  };
  const res = await fetch(`${baseUrl}${path}`, { ...options, headers });
  if (!res.ok) {
    const text = await res.text();
    let message = `Request failed (${res.status})`;
    let payload = null;
    try {
      payload = JSON.parse(text);
      message = payload.error || payload.message || message;
    } catch {
      const htmlMessage = htmlErrorMessage(text);
      if (htmlMessage) message = htmlMessage;
      else if (text) message = text.slice(0, 300);
    }
    const error = new Error(message);
    error.status = res.status;
    if (payload) {
      error.code = payload.code || '';
      error.uncertain = Boolean(payload.uncertain);
      error.payload = payload;
      error.missing = payload.missing || undefined;
    }
    throw error;
  }
  const text = await res.text();
  if (text && /^\s*</.test(text)) {
    throw new Error(htmlErrorMessage(text) || 'The server returned an HTML page instead of JSON. Please try again.');
  }
  return text ? JSON.parse(text) : {};
}
