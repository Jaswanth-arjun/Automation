/**
 * Mail and outreach API routes: Gmail OAuth/mailbox, inbox reading and actions,
 * AI mail drafts/conversation replies, sent mail, referral send/rewrite and
 * Gmail connection settings.
 */
import path from 'path';
import fs from 'fs';

import nodemailer from 'nodemailer';
import { fileURLToPath } from 'url';
import { resolveUser, accessForUser, guardFeature } from '../../billing/services/entitlements.js';
import { FEATURE_KEYS } from '../../billing/services/plans.js';
import { createSession, upsertUser } from '../../billing/services/store.js';
import { linkedInUserId } from '../../linkedin-automation/index.js';
import { askModel, refundAiAction } from '../../ai/index.js';
import { referralGreetingName, buildReferralMatchReasons } from '../../../../../landing-page/src/lib/referralEmail.js';
import { hashKey } from '../../../shared/services/job-cache.js';
import { readSentEmails, writeSentEmails, sentEmailsFor } from '../services/sent-emails.js';
import { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI, FRONTEND_URL, GOOGLE_GMAIL_SCOPES, readGmailTokens, writeGmailTokens, mayUseInstallMailbox, mailboxOwnerOrReject, getValidAccessToken, buildGoogleAuthUrl, fetchGoogleUserInfo, gmailApi, sendEmailViaGmailRestApi, invalidateMailCache, patchMailCache, dropFromMailCache, listMailbox, validGmailId, templateReply, templateFollowUp, decodeGmailBody, gmailHeader, parseMailboxAddress, findAttachmentPart, friendlyGmailError } from '../services/gmail.js';
import { gmailMailboxStorage } from '../../../shared/services/request-context.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../../../../..');

export function registerMailRoutes(app) {
  // ─── Gmail Connect (mail scopes — used from Mail page only) ───
  app.get('/api/gmail/auth-url', (req, res) => {
    const userId = resolveUser(req)?.id || '';
    // A mailbox must belong to an account. Without one the connect cannot be
    // attributed, so ask for a sign-in instead of starting OAuth.
    if (!userId) {
      return res.status(401).json({ error: 'Sign in first, then connect Gmail.', code: 'auth_required' });
    }
    const tokens = readGmailTokens(userId);
    const promptParam = tokens.connected && tokens.refresh_token ? 'select_account' : 'consent';
    res.json({
      // The account id travels with the OAuth round trip so the tokens land in
      // the mailbox of the person who clicked Connect.
      authUrl: buildGoogleAuthUrl(GOOGLE_GMAIL_SCOPES, `gmail_connect:${userId}`, promptParam)
    });
  });

  app.get('/api/gmail/callback', async (req, res) => {
    const { code, state } = req.query;
    if (!code) {
      return res.status(400).send('Authorization code missing from Google redirect.');
    }

    const oauthState = String(state || 'gmail_connect');
    const stateParts = oauthState.split(':');
    const oauthKind = stateParts[0] || 'gmail_connect';
    const oauthUserId = (stateParts[1] || '').trim();

    try {
      const tokenParams = new URLSearchParams({
        code: String(code),
        client_id: GOOGLE_CLIENT_ID,
        client_secret: GOOGLE_CLIENT_SECRET,
        redirect_uri: GOOGLE_REDIRECT_URI,
        grant_type: 'authorization_code'
      });

      const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: tokenParams.toString()
      });

      const tokenData = await tokenRes.json();
      if (!tokenRes.ok || tokenData.error) {
        console.error('OAuth Token Exchange Error:', tokenData?.error || tokenData?.error_description || 'unknown error');
        return res.status(400).send(`Google Token Exchange Failed: ${tokenData.error_description || tokenData.error}`);
      }

      let userEmail = '';
      let displayName = '';
      let avatarUrl = '';
      try {
        const userData = await fetchGoogleUserInfo(tokenData.access_token);
        if (userData.email) userEmail = userData.email;
        displayName = userData.name || '';
        avatarUrl = userData.picture || '';
      } catch (e) {
        console.warn('Could not fetch Google user info:', e.message);
      }

      if (oauthKind === 'login') {
        const billingUser = userEmail
          ? upsertUser({ email: userEmail, displayName, avatarUrl, provider: 'google' })
          : null;
        const params = new URLSearchParams({
          login: 'true',
          email: userEmail,
          name: displayName,
          picture: avatarUrl,
          ...(billingUser ? { token: createSession(billingUser.id) } : {}),
        });
        return res.redirect(`${FRONTEND_URL}/auth/callback?${params.toString()}`);
      }

      if (!oauthUserId) {
        // An unknown owner means the connect started without a signed-in account.
        // Writing it as the install mailbox would hand it to every visitor.
        return res.status(400).send('Sign in to Hamzooh, then connect Gmail again.');
      }

      const currentTokens = readGmailTokens(oauthUserId);
      const updatedTokens = {
        ...currentTokens,
        access_token: tokenData.access_token,
        refresh_token: tokenData.refresh_token || currentTokens.refresh_token,
        expiry_date: Date.now() + (tokenData.expires_in * 1000),
        email: userEmail,
        displayName: displayName || currentTokens.displayName || '',
        picture: avatarUrl || currentTokens.picture || '',
        connected: true,
        disconnected: false,
        connectedAt: new Date().toISOString()
      };

      writeGmailTokens(oauthUserId, { ...updatedTokens, appPassword: '' });
      console.log(`[gmail] connected mailbox ${userEmail || '(unknown)'} for ${oauthUserId}.`);

      const connectedParams = new URLSearchParams({
        connected: 'true',
        email: userEmail,
        name: displayName,
        picture: avatarUrl
      });
      const frontendUrl = `${FRONTEND_URL}/auth/callback?${connectedParams.toString()}`;
      res.redirect(frontendUrl);
    } catch (err) {
      console.error('Google Callback Error:', err);
      res.status(500).send(`OAuth Error: ${err.message}`);
    }
  });

  app.post('/api/gmail/disconnect', (req, res) => {
    if (mailboxOwnerOrReject(req, res) === '') return;
    // Wipe the session and remember the intent, so a stale .env app password
    // can never make the account look connected again until the user reconnects.
    const tokens = readGmailTokens();
    writeGmailTokens({
      ...tokens,
      connected: false,
      disconnected: true,
      disconnectedAt: new Date().toISOString(),
      access_token: '',
      refresh_token: '',
      expiry_date: 0
    });
    if (!gmailMailboxStorage.getStore()?.userId) delete process.env.GMAIL_USER;
    res.json({ ok: true, connected: false });
  });


  app.get('/api/emails/:id', async (req, res) => {
    try {
      const id = validGmailId(req.params.id);
      const message = await gmailApi(`messages/${id}?format=full`);
      const payload = message.payload || {};
      res.json({
        id: message.id,
        threadId: message.threadId,
        bodyText: decodeGmailBody(payload).slice(0, 20000),
        hasAttachments: findAttachmentPart(payload),
        messageIdHeader: gmailHeader(payload, 'Message-ID'),
        referencesHeader: gmailHeader(payload, 'References'),
        isRead: !(message.labelIds || []).includes('UNREAD'),
        isStarred: (message.labelIds || []).includes('STARRED'),
      });
    } catch (err) {
      res.status(err.status || 500).json({ error: friendlyGmailError(err) });
    }
  });

  app.get('/api/emails', async (req, res) => {
    try {
      const mailbox = String(req.query.mailbox || 'INBOX').toUpperCase() === 'SENT' ? 'SENT' : 'INBOX';
      const size = parseInt(req.query.size, 10) || 20;
      const category = String(req.query.category || '').trim();
      const search = String(req.query.q || '').trim();
      let emails = await listMailbox(mailbox, size, search);
      if (category && category !== 'All') {
        emails = emails.filter((email) => email.aiCategory === category);
      }
      res.json({ emails, total: emails.length, mailbox });
    } catch (err) {
      res.status(err.status || 500).json({ error: friendlyGmailError(err) });
    }
  });

  // Whole Gmail thread, so the reader can show every message in the exchange
  // instead of only the one the user opened.
  app.get('/api/threads/:threadId', async (req, res) => {
    try {
      const threadId = validGmailId(req.params.threadId);
      const thread = await gmailApi(`threads/${threadId}?format=full`);
      const messages = (thread.messages || []).map((message) => {
        const payload = message.payload || {};
        const from = parseMailboxAddress(gmailHeader(payload, 'From'));
        const to = parseMailboxAddress(gmailHeader(payload, 'To'));
        const labels = message.labelIds || [];
        return {
          id: message.id,
          threadId: message.threadId,
          subject: gmailHeader(payload, 'Subject') || '(No Subject)',
          bodyText: decodeGmailBody(payload).slice(0, 20000),
          snippet: message.snippet || '',
          fromEmail: from.email,
          fromName: from.name,
          toEmail: to.email,
          at: new Date(Number(message.internalDate || Date.now())).toISOString(),
          isRead: !labels.includes('UNREAD'),
          isStarred: labels.includes('STARRED'),
          hasAttachments: findAttachmentPart(payload),
          messageIdHeader: gmailHeader(payload, 'Message-ID'),
          referencesHeader: gmailHeader(payload, 'References'),
        };
      });
      // Gmail already returns oldest-first, but sort defensively so the reader
      // never shows an exchange upside down.
      messages.sort((a, b) => new Date(a.at) - new Date(b.at));
      res.json({
        id: thread.id,
        messages,
        count: messages.length,
        subject: messages[messages.length - 1]?.subject || '',
      });
    } catch (err) {
      res.status(err.status || 500).json({ error: friendlyGmailError(err) });
    }
  });

  // ─── Mail actions (star / read / archive / trash) ───
  // These were previously called by the UI but never implemented, so the page
  // showed a success toast while nothing changed in Gmail.
  app.post('/api/emails/:id/star', async (req, res) => {
    try {
      const id = validGmailId(req.params.id);
      const starred = String(req.query.starred ?? req.body?.starred ?? 'true') === 'true';
      await gmailApi(`messages/${id}/modify`, {
        method: 'POST',
        body: starred ? { addLabelIds: ['STARRED'] } : { removeLabelIds: ['STARRED'] },
      });
      patchMailCache(id, { isStarred: starred });
      res.json({ ok: true, id, starred });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message || 'Could not update the star.' });
    }
  });

  app.post('/api/emails/:id/read', async (req, res) => {
    try {
      const id = validGmailId(req.params.id);
      const read = String(req.query.read ?? req.body?.read ?? 'true') === 'true';
      await gmailApi(`messages/${id}/modify`, {
        method: 'POST',
        body: read ? { removeLabelIds: ['UNREAD'] } : { addLabelIds: ['UNREAD'] },
      });
      patchMailCache(id, { isRead: read });
      res.json({ ok: true, id, read });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message || 'Could not update the read state.' });
    }
  });

  app.post('/api/emails/:id/archive', async (req, res) => {
    try {
      const id = validGmailId(req.params.id);
      await gmailApi(`messages/${id}/modify`, {
        method: 'POST',
        body: { removeLabelIds: ['INBOX'] },
      });
      dropFromMailCache(id);
      res.json({ ok: true, id, archived: true });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message || 'Could not archive the email.' });
    }
  });

  app.post('/api/emails/:id/trash', async (req, res) => {
    try {
      const id = validGmailId(req.params.id);
      await gmailApi(`messages/${id}/trash`, { method: 'POST' });
      dropFromMailCache(id);
      res.json({ ok: true, id, trashed: true });
    } catch (err) {
      res.status(err.status || 500).json({ error: err.message || 'Could not trash the email.' });
    }
  });

  app.post('/api/gmail/sync', async (req, res) => {
    try {
      invalidateMailCache();
      const [inbox, sent] = await Promise.all([listMailbox('INBOX', 20), listMailbox('SENT', 20)]);
      res.json({ ok: true, received: inbox.length, sent: sent.length });
    } catch (err) {
      res.status(err.status || 500).json({ error: friendlyGmailError(err) });
    }
  });

  app.post('/api/ai/mail/summarize', async (req, res) => {
    if (!guardFeature(req, res, FEATURE_KEYS.AI_COMM)) return;
    try {
      const { subject, from, body } = req.body || {};
      const textBody = String(body || '').trim();
      if (!textBody || textBody.length < 100) {
        // No model call was made, so the AI communication credit is not spent.
        refundAiAction(req, FEATURE_KEYS.AI_COMM);
        return res.json({ text: textBody, fallback: true, note: 'This email is short, so the full text is shown.' });
      }
      const text = await askModel(`Summarize this received email in 4 short bullet points. Mention who it is from, what they want, and any deadline or next step.\nFrom: ${from || 'Unknown'}\nSubject: ${subject || ''}\n\n${textBody.slice(0, 6000)}`, {
        role: 'fast',
        maxTokens: 400,
        temperature: 0.2,
        // The same email is summarized again whenever the drawer reopens.
        cacheKey: `mail-summary:${from}:${subject}:${textBody.slice(0, 6000)}`,
        cacheTtlMs: 60 * 60 * 1000,
        userId: resolveUser(req)?.id || '',
      });
      res.json({ text });
    } catch (err) {
      console.warn('[ai/mail/summarize] fallback:', err?.message || err);
      // A template instead of AI output must not burn a Free user's credit.
      refundAiAction(req, FEATURE_KEYS.AI_COMM);
      const textBody = String(req.body?.body || '').trim();
      const fallback = textBody.split(/\r?\n/).filter(Boolean).slice(0, 3).join(' ') || textBody;
      res.json({ text: fallback, fallback: true, note: 'AI is unavailable — showing the email text instead of a summary.' });
    }
  });

  app.post('/api/ai/mail/reply', async (req, res) => {
    if (!guardFeature(req, res, FEATURE_KEYS.AI_COMM)) return;
    const { subject, from, email, body } = req.body || {};
    try {
      const text = await askModel(`Write a polite, concise email reply the user can send. Do not invent facts that are not in the email. Keep it under 140 words.\nFrom: ${from || 'Unknown'}\nSubject: ${subject || ''}\n\n${String(body || '').slice(0, 6000)}`, {
        role: 'primary',
        maxTokens: 500,
        temperature: 0.3,
        cacheKey: `mail-reply:${resolveUser(req)?.id || ''}:${from}:${subject}:${String(body || '').slice(0, 6000)}`,
        cacheTtlMs: 5 * 60 * 1000,
        userId: resolveUser(req)?.id || '',
      });
      res.json({ text });
    } catch (err) {
      refundAiAction(req, FEATURE_KEYS.AI_COMM);
      res.json({ text: templateReply({ subject, from, email }), fallback: true, note: 'AI is unavailable - this is an editable template.' });
    }
  });

  app.post('/api/ai/mail/followup', async (req, res) => {
    if (!guardFeature(req, res, FEATURE_KEYS.AI_COMM)) return;
    const { subject, to, body } = req.body || {};
    const nextSubject = subject?.toLowerCase().startsWith('follow') ? subject : `Following up: ${subject || 'my last email'}`;
    try {
      const text = await askModel(`Write a short, polite follow-up email to someone the user already emailed. Reference the earlier message without repeating it. Keep it under 120 words.\nTo: ${to || 'there'}\nEarlier subject: ${subject || ''}\n\nEarlier message:\n${String(body || '').slice(0, 6000)}`, {
        role: 'primary',
        maxTokens: 450,
        temperature: 0.3,
        cacheKey: `mail-followup:${resolveUser(req)?.id || ''}:${to}:${subject}:${String(body || '').slice(0, 6000)}`,
        cacheTtlMs: 5 * 60 * 1000,
        userId: resolveUser(req)?.id || '',
      });
      res.json({ text, subject: nextSubject });
    } catch (err) {
      refundAiAction(req, FEATURE_KEYS.AI_COMM);
      res.json({ text: templateFollowUp({ subject }), subject: nextSubject, fallback: true, note: 'AI is unavailable - this is an editable template.' });
    }
  });

  app.post('/api/ai/mail/followup/send', async (req, res) => {
    try {
      const { to, subject, body } = req.body || {};
      if (!to || !body) return res.status(400).json({ error: 'A recipient and message are required.' });
      const tokens = readGmailTokens();
      const fromEmail = tokens.email;
      const accessToken = await getValidAccessToken();
      if (!fromEmail || !accessToken) {
        return res.status(401).json({ error: 'Connect Gmail on the Mail page before sending a follow-up.' });
      }
      const sendResult = await sendEmailViaGmailRestApi(accessToken, {
        from: `"${fromEmail.split('@')[0]}" <${fromEmail}>`,
        to,
        subject: subject || 'Following up',
        text: body,
        html: `<div style="font-family: Arial, sans-serif; font-size: 14px; line-height: 1.6; color: #111;">${String(body || '').replace(/\n/g, '<br/>')}</div>`,
      });
      invalidateMailCache();
      res.json({ ok: true, id: sendResult.id });
    } catch (err) {
      res.status(500).json({ error: err.message || 'Could not send the follow-up.' });
    }
  });

  /**
   * Conversation-aware AI reply. The Activity drawer already has the whole
   * thread on screen, so the model is given every earlier message (not just the
   * last one) and answers in that context, in the user's voice.
   */
  app.post('/api/ai/conversation/reply', async (req, res) => {
    if (!guardFeature(req, res, FEATURE_KEYS.AI_COMM)) return;
    const { channel, contactName, role, company, messages = [], instruction = '' } = req.body || {};
    const history = (Array.isArray(messages) ? messages : [])
      .filter((item) => item && String(item.text || '').trim())
      .slice(-14)
      .map((item) => `${item.direction === 'out' ? 'You' : (item.author || contactName || 'Them')}: ${String(item.text).slice(0, 1200)}`)
      .join('\n');

    if (!history) {
      return res.status(400).json({ error: 'There is no conversation to reply to yet.' });
    }

    const isLinkedIn = String(channel || '').toLowerCase() === 'linkedin';
    const prompt = `You write the next message in an ongoing conversation on behalf of the user (the job seeker), replying to ${contactName || 'a recruiter'}${company ? ` at ${company}` : ''}${role ? ` about the ${role} role` : ''}.

  Rules:
  - Match the channel: ${isLinkedIn ? 'this is LinkedIn messaging, so keep it short (40-90 words), friendly and professional, no subject line, no signature block.' : 'this is email, so include a short greeting and a professional sign-off, 80-150 words.'}
  - Read the WHOLE conversation below and answer the latest message directly. Do not repeat what was already said, do not restart the introduction.
  - Only use facts present in the conversation. Never invent deadlines, salaries, links, or promises.
  - If they asked something, answer it. If they offered a next step, accept it clearly.
  - Return only the message body text, no commentary, no markdown.
  ${instruction ? `\nExtra instruction from the user: ${String(instruction).slice(0, 500)}` : ''}

  Conversation so far (oldest first):
  ${history}`;

    try {
      const text = await askModel(prompt, {
        role: 'primary',
        maxTokens: 500,
        temperature: 0.4,
        cacheKey: `conversation:${resolveUser(req)?.id || ''}:${hashKey(history, instruction, isLinkedIn)}`,
        cacheTtlMs: 2 * 60 * 1000,
        userId: resolveUser(req)?.id || '',
      });
      res.json({ text: String(text || '').trim() });
    } catch (err) {
      refundAiAction(req, FEATURE_KEYS.AI_COMM);
      // Deterministic draft so the composer never dead-ends.
      const last = [...(Array.isArray(messages) ? messages : [])].reverse().find((item) => item?.text);
      const fallback = isLinkedIn
        ? `Hi ${String(contactName || '').split(' ')[0] || 'there'}, thanks for getting back to me${role ? ` about the ${role} role` : ''}. ${last ? 'Happy to share whatever you need next.' : ''} Let me know the best next step and I'll take it from there.`
        : `Hi ${String(contactName || '').split(' ')[0] || 'there'},\n\nThanks for your reply${role ? ` about the ${role} role at ${company || 'your company'}` : ''}. I've read your message and I'm happy to move forward — please let me know the next step and I'll take care of it right away.\n\nBest regards,`;
      res.json({ text: fallback, fallback: true, note: 'AI is unavailable — this is an editable draft.' });
    }
  });

  /**
   * Gmail thread for one contact so the drawer can show the whole back-and-forth
   * (every sent follow-up and every reply), not just the first email.
   */
  app.get('/api/contact/thread', async (req, res) => {
    try {
      const email = String(req.query.email || '').trim();
      if (!email) return res.status(400).json({ error: 'An email address is required.' });
      const list = await gmailApi(`messages?maxResults=40&q=${encodeURIComponent(`from:${email} OR to:${email}`)}`);
      const ids = (list.messages || []).slice(0, 25);
      const rows = [];
      for (let i = 0; i < ids.length; i += 5) {
        const chunk = ids.slice(i, i + 5);
        const messages = await Promise.all(
          chunk.map((item) => gmailApi(`messages/${item.id}?format=full`).catch(() => null)),
        );
        messages.forEach((message) => {
          if (!message) return;
          const payload = message.payload || {};
          const from = parseMailboxAddress(gmailHeader(payload, 'From'));
          const to = parseMailboxAddress(gmailHeader(payload, 'To'));
          rows.push({
            id: message.id,
            threadId: message.threadId,
            subject: gmailHeader(payload, 'Subject') || '',
            body: decodeGmailBody(payload).slice(0, 8000),
            fromEmail: from.email,
            fromName: from.name,
            toEmail: to.email,
            at: new Date(Number(message.internalDate || Date.now())).toISOString(),
            direction: from.email.toLowerCase() === email.toLowerCase() ? 'in' : 'out',
            messageIdHeader: gmailHeader(payload, 'Message-ID'),
            referencesHeader: gmailHeader(payload, 'References'),
          });
        });
      }
      rows.sort((a, b) => new Date(a.at) - new Date(b.at));
      res.json({ messages: rows });
    } catch (err) {
      res.status(err.status || 500).json({ error: friendlyGmailError(err) });
    }
  });

  app.post('/api/reply/send', async (req, res) => {
    try {
      const { to, subject, body, threadId, inReplyTo, references } = req.body || {};
      if (!to || !body) return res.status(400).json({ error: 'A recipient and message are required.' });
      const tokens = readGmailTokens();
      const fromEmail = tokens.email;
      const accessToken = await getValidAccessToken();
      if (!fromEmail || !accessToken) {
        return res.status(401).json({ error: 'Connect Gmail on the Mail page before sending a reply.' });
      }
      const safeBody = String(body)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/\n/g, '<br/>');
      const result = await sendEmailViaGmailRestApi(accessToken, {
        from: `"${(tokens.displayName || fromEmail.split('@')[0]).replace(/"/g, '')}" <${fromEmail}>`,
        to,
        subject: subject || 'Re: your message',
        text: body,
        html: `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.6;color:#111;">${safeBody}</div>`,
        threadId,
        inReplyTo,
        references,
      });
      invalidateMailCache();
      res.json({ ok: true, id: result.id, threadId: result.threadId });
    } catch (err) {
      res.status(500).json({ error: err.message || 'Could not send the reply.' });
    }
  });


  app.get('/api/config/gmail', (req, res) => {
    const tokens = readGmailTokens();
    const hasOAuth = Boolean(GOOGLE_CLIENT_ID && tokens.connected && tokens.refresh_token);

    // Priority 1: User's connected Google Account (via OAuth 2.0 in Mail dashboard)
    if (hasOAuth) {
      return res.json({
        configured: true,
        connected: true,
        method: 'oauth',
        email: tokens.email || '',
        displayName: tokens.displayName || '',
        picture: tokens.picture || '',
      });
    }

    // Priority 2: this account's own app password, then the install-wide one for
    // signed-out/server use — never after an explicit disconnect.
    if (!tokens.disconnected && tokens.appPassword && tokens.email) {
      return res.json({
        configured: true,
        connected: true,
        method: 'app_password',
        email: tokens.email,
      });
    }
    if (!tokens.disconnected && process.env.GMAIL_USER && process.env.GMAIL_APP_PASS && mayUseInstallMailbox(req)) {
      return res.json({
        configured: true,
        connected: true,
        method: 'app_password',
        email: process.env.GMAIL_USER,
      });
    }

    res.json({
      configured: false,
      connected: false,
      method: 'none',
      email: '',
    });
  });

  app.post('/api/config/gmail', (req, res) => {
    if (mailboxOwnerOrReject(req, res) === '') return;
    const { email, appPassword } = req.body || {};
    if (!email || !appPassword) {
      return res.status(400).json({ error: 'Email and 16-character App Password are required.' });
    }

    const cleanPass = appPassword.replace(/\s+/g, '');
    const scopedUserId = gmailMailboxStorage.getStore()?.userId || '';
    const existing = readGmailTokens();
    // A signed-in account keeps its app password in its own mailbox; the install
    // mailbox (.env) is only used when no account is signed in.
    writeGmailTokens({ ...existing, email: existing.email || email.trim(), appPassword: cleanPass, disconnected: false });
    if (!scopedUserId) {
      process.env.GMAIL_USER = email.trim();
      process.env.GMAIL_APP_PASS = cleanPass;
    }
    try {
      if (scopedUserId) return res.json({ success: true, message: 'Gmail SMTP configured successfully!', email: email.trim() });
      const envPath = path.join(__dirname, '.env');
      let content = '';
      if (fs.existsSync(envPath)) {
        content = fs.readFileSync(envPath, 'utf8');
        content = content.replace(/^GMAIL_USER=.*$/m, '').replace(/^GMAIL_APP_PASS=.*$/m, '').trim();
      }
      content += `\nGMAIL_USER=${email.trim()}\nGMAIL_APP_PASS=${cleanPass}\n`;
      fs.writeFileSync(envPath, content.trim(), 'utf8');
    } catch (e) {
      console.error('Error writing .env file:', e);
    }

    res.json({ success: true, message: 'Gmail SMTP configured successfully!', email: email.trim() });
  });


  app.get('/api/sent-emails', (req, res) => {
    res.json(sentEmailsFor(linkedInUserId(req, req.query.userId)));
  });


  app.post('/api/send-email', async (req, res) => {
    const { recipients, subject, bodyText, senderEmail, jobTitle, company, appPassword, resumeBase64, resumeFileName } = req.body || {};

    if (appPassword) {
      process.env.GMAIL_APP_PASS = appPassword.replace(/\s+/g, '');
    }

    const tokens = readGmailTokens();
    const hasOAuth = Boolean(GOOGLE_CLIENT_ID && tokens.connected && tokens.refresh_token);
    const gmailPass = tokens.appPassword || (mayUseInstallMailbox(req) ? process.env.GMAIL_APP_PASS : '');
    const gmailUser = String(process.env.GMAIL_USER || senderEmail || '').trim();

    if (!recipients || !Array.isArray(recipients) || recipients.length === 0) {
      return res.status(400).json({ error: 'Recipients array is required.' });
    }

    // Email referral campaign cap: Free can reach 5 contacts per campaign.
    {
      const access = accessForUser(resolveUser(req));
      if (access.planId !== 'legacy' && access.unlockedContacts !== Infinity) {
        const unique = new Set(
          recipients
            .map((r) => String(typeof r === 'string' ? r : r?.email || '').trim().toLowerCase())
            .filter(Boolean),
        );
        if (unique.size > access.unlockedContacts) {
          return res.status(402).json({
            error: `The Free plan can email up to ${access.unlockedContacts} referral contacts per campaign. Upgrade to Pro to reach every discovered contact.`,
            code: 'UPGRADE_REQUIRED',
            feature: 'email_referral_send',
            limit: access.unlockedContacts,
            used: unique.size,
            plan: access.planId,
          });
        }
      }
    }

    try {
      let targetEmail = '';
      let useOAuthRest = false;
      let validAccessToken = null;
      let passTransporter = null;

      // Priority 1: User's connected Google account via OAuth2 (nlr.jaswanth2004@gmail.com)
      // Uses official Google Gmail REST API (over HTTPS port 443) to avoid SMTP socket drops / ISP blocks
      if (hasOAuth) {
        validAccessToken = await getValidAccessToken();
        if (validAccessToken && tokens.email) {
          targetEmail = tokens.email;
          useOAuthRest = true;
          console.log(`[Send Email] Authenticated via User Connected Google Account (Gmail REST API): ${targetEmail}`);
        }
      }

      // Priority 2: Fallback to system App Password if user hasn't connected Google OAuth
      if (!useOAuthRest && gmailPass && gmailUser) {
        targetEmail = gmailUser;
        passTransporter = nodemailer.createTransport({
          host: 'smtp.gmail.com',
          port: 465,
          secure: true,
          auth: {
            user: gmailUser,
            pass: gmailPass,
          },
        });
        try {
          await passTransporter.verify();
        } catch (verifyErr) {
          console.warn('[Send Email] App Password SMTP verification failed:', verifyErr.message);
        }
      }

      if (!useOAuthRest && !passTransporter) {
        return res.status(401).json({
          requireGmailAuth: true,
          error: 'Google Mail Connection required',
          message: 'Please connect your Google account in Mail Automation first.'
        });
      }

      // Prepare attachments (e.g. tailored PDF resume)
      const attachments = [];
      if (resumeBase64) {
        const cleanBase64 = String(resumeBase64).replace(/^data:application\/pdf;base64,/, '');
        attachments.push({
          filename: resumeFileName || `${(targetEmail || 'Candidate').split('@')[0]}_Resume.pdf`,
          content: Buffer.from(cleanBase64, 'base64'),
          contentType: 'application/pdf',
        });
      }
      // Only mention an attachment when one is really attached — the draft no
      // longer promises a resume the candidate has not uploaded.
      const attachmentNote = attachments.length
        ? `<hr style="border: none; border-top: 1px solid #eee; margin: 20px 0;" />
                <p style="font-size: 12px; color: #777;">
                  📎 <em>Attached Resume: ${attachments[0].filename}</em>
                </p>`
        : '';

      const results = [];
      const failures = [];
      const allSent = readSentEmails();
      const outreachOwner = linkedInUserId(req, (req.body || {}).userId);

      for (const recipient of recipients) {
        const recipientName = recipient.name || 'Hiring Manager';
        const recipientEmail = recipient.email;

        // Same resolver the composer preview uses, so the greeting the sender
        // saw is exactly the greeting the recipient receives.
        const firstName = referralGreetingName(recipientName, company);
        const roleLabel = recipient.role || '';
        const fill = (value) => String(value || '')
          .replace(/\{\{outreachEmployeeName\}\}/g, firstName)
          .replace(/\{\{outreachEmployeeRole\}\}/g, roleLabel)
          .replace(/\{\{outreachEmployeeEmail\}\}/g, recipientEmail || '')
          .replace(/\{\{companyName\}\}/g, company || '')
          .replace(/\{\{jobTitle\}\}/g, jobTitle || '');

        const personalizedBody = fill(bodyText);
        const personalizedSubject = fill(subject) || `Application Referral Request for ${jobTitle || 'Role'} at ${company || 'Company'}`;

        let messageId = '';
        try {
          if (useOAuthRest) {
            const sendResult = await sendEmailViaGmailRestApi(validAccessToken, {
              from: `"${targetEmail.split('@')[0]}" <${targetEmail}>`,
              to: recipientEmail,
              subject: personalizedSubject,
              text: personalizedBody,
              html: `<div style="font-family: Arial, sans-serif; font-size: 14px; line-height: 1.6; color: #111;">
                ${personalizedBody.replace(/\n/g, '<br/>')}
                ${attachmentNote}
              </div>`,
              attachments,
            });
            messageId = sendResult.id;
          } else {
            const mailOptions = {
              from: `"${targetEmail.split('@')[0]}" <${targetEmail}>`,
              to: recipientEmail,
              subject: personalizedSubject,
              text: personalizedBody,
              html: `<div style="font-family: Arial, sans-serif; font-size: 14px; line-height: 1.6; color: #111;">
                ${personalizedBody.replace(/\n/g, '<br/>')}
                ${attachmentNote}
              </div>`,
              attachments,
            };
            const info = await passTransporter.sendMail(mailOptions);
            messageId = info.messageId;
          }

          const sentRecord = {
            id: messageId,
            recipient: recipientEmail,
            recipientName,
            sender: targetEmail,
            subject: personalizedSubject,
            bodyText: personalizedBody,
            jobTitle: jobTitle || '',
            company: company || '',
            sentAt: new Date().toISOString(),
            status: 'Sent',
            ownerUserId: outreachOwner,
          };

          results.push(sentRecord);
          allSent.unshift(sentRecord);
        } catch (sendErr) {
          failures.push({ name: recipientName, email: recipientEmail, error: sendErr.message || 'Send failed' });
        }
      }

      writeSentEmails(allSent);

      if (!results.length && failures.length) {
        return res.status(502).json({
          error: `None of the ${failures.length} emails could be sent. ${failures[0].error}`,
          failures,
        });
      }

      res.json({
        success: true,
        message: failures.length
          ? `Sent to ${results.length} of ${recipients.length} employees. ${failures.length} failed.`
          : `Successfully sent real emails to ${recipients.length} company employees!`,
        details: results,
        failures,
        allSent: results.length === recipients.length,
      });
    } catch (err) {
      console.error('Error sending real Gmail email:', err);
      if (err.message && (err.message.includes('Invalid login') || err.message.includes('Username and Password not accepted') || err.code === 'EAUTH')) {
        return res.status(401).json({
          requireGmailAuth: true,
          error: 'Invalid Gmail Credentials',
          message: 'Your Google authentication session expired or password was rejected. Please click Connect to re-authenticate with Google.'
        });
      }
      res.status(500).json({ error: err.message || 'Failed to dispatch referral emails via Gmail.' });
    }
  });


  // AI-powered referral email rewrite grounded in the job description + candidate details
  app.post('/api/referral/rewrite', async (req, res) => {
    try {
      const { profile = {}, job = {}, currentDraft = '', style = 'detailed', hasResume = false, resumeName = '' } = req.body || {};
      const jobTitle = String(job.title || job.role || 'this role').trim();
      const company = String(job.company || 'your company').trim();
      const jdText = String(job.description || job.summary || job.about || '').slice(0, 2500);
      const reqSkills = Array.isArray(job.requiredSkills) ? job.requiredSkills.join(', ') : '';
      const prefSkills = Array.isArray(job.preferredSkills) ? job.preferredSkills.join(', ') : '';
      const candidateName = String(profile.fullName || '').trim() || 'Candidate';
      const candidateSkills = Array.isArray(profile.skills) ? profile.skills.slice(0, 25).join(', ') : '';
      const projects = (Array.isArray(profile.projects) ? profile.projects : [])
        .slice(0, 5)
        .map((p) => `- ${p.title || 'Project'} (${p.technologies || ''}): ${p.description || ''}`)
        .join('\n');
      const experience = (Array.isArray(profile.experience) ? profile.experience : [])
        .slice(0, 4)
        .map((e) => `- ${String(e.title || e.role || '').replace(/\s*[-–—|•]\s*Certificate.*$/i, '').trim()} at ${e.company || ''}: ${e.description || ''}`)
        .join('\n');

      const detailsMatch = String(currentDraft || '').match(/Here are my details for your reference:[\s\S]*$/i);
      const detailsFooter = detailsMatch ? detailsMatch[0].trim() : '';

      // The same evidence-backed reasons the local builder uses, so the model
      // states a real match instead of inventing one.
      const matchReasons = buildReferralMatchReasons(profile, job)
        .map((reason) => `- ${reason.title}: ${reason.detail}`)
        .join('\n');
      const requirementSummary = (Array.isArray(job.requiredSkills) ? job.requiredSkills : [])
        .filter((skill) => String(skill || '').trim().length >= 2)
        .slice(0, 6)
        .join(', ');

      const styleInstruction = style === 'concise'
        ? 'Keep it ultra-concise (3-4 crisp sentences in the body) so an employee can skim it in 10 seconds.'
        : style === 'impact'
          ? 'Lead with problem-solving impact and how the candidate’s strongest matching project/experience directly maps to this team’s goals.'
          : 'Write a warm, natural 2-3 short-paragraph note that connects the candidate’s most relevant project and experience to this specific role.';

      const prompt = `You are helping a candidate write a genuine, human referral request email to an employee at ${company}.

  JOB DETAILS:
  - Title: ${jobTitle}
  - Company: ${company}
  - Required Skills: ${reqSkills || 'See description'}
  - Preferred Skills: ${prefSkills || 'None listed'}
  - Job Description:
  ${jdText || 'Not provided'}

  CANDIDATE DETAILS (ONLY use facts from here; NEVER invent skills, companies, metrics, or projects):
  - Name: ${candidateName}
  - Skills: ${candidateSkills || 'Not listed'}
  - Projects:
  ${projects || 'None listed'}
  - Experience:
  ${experience || 'None listed'}
  - Resume attached: ${hasResume ? `Yes (${resumeName || 'resume.pdf'})` : 'No'}

  CANDIDATE'S REAL MATCH EVIDENCE (verified against the profile; reuse the facts, never add new ones):
  ${matchReasons || '- No verified overlap; keep the note short and do not claim a technical match.'}

  REQUIREMENTS:
  1. Start with exactly: Hi {{outreachEmployeeName}},
  2. ${styleInstruction}
  2a. Write a fresh composition, not a rewrite of the draft: choose your own opening sentence, name the two or three requirements from this posting that the candidate genuinely covers${requirementSummary ? ` (${requirementSummary})` : ''}, and give ONE concrete reason the profile fits THIS job. The draft you are replacing must not be reused sentence-for-sentence.
  3. Make it sound like a real, thoughtful person—warm, respectful, confident, never robotic or template-y. If the job title has requisition noise (like "Job Requisition for Executive Referrals only"), refer to it naturally (e.g. "the open role at ${company}") instead of repeating awkward words.
  4. Strip any "– Certificate" artifact from internship titles and ensure clean grammar.
  5. End with a polite, low-pressure referral ask, followed by the exact details block and sign-off below.
  ${detailsFooter ? `\nEXACT FOOTER TO KEEP AT THE END:\n${detailsFooter}` : `\nSign off as:\nThanks so much for your time!\n\nBest regards,\n${candidateName}`}

  Return ONLY the plain-text email body. No markdown fences, no commentary.`;

      const aiRaw = await askModel(prompt, { role: 'primary', maxTokens: 700, temperature: 0.65 });
      const text = String(aiRaw || '').replace(/^```[\w]*\n?|\n?```$/g, '').trim();
      if (!text || text.length < 60 || !text.includes('{{outreachEmployeeName}}')) {
        return res.json({ success: false, fallback: true });
      }
      return res.json({ success: true, body: text });
    } catch (err) {
      console.warn('Referral rewrite fallback:', err.message);
      return res.json({ success: false, fallback: true });
    }
  });

  // LinkedIn runtime state (engines, logs, broadcasts) is owned by the
  // LinkedIn Automation module; see backend/src/modules/linkedin-automation.


}
