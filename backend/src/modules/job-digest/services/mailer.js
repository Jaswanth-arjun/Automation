import nodemailer from 'nodemailer';
import { cleanOneLine } from '../../jobs/services/feed/normalize.js';

/**
 * Digest mail transport. Prefers the existing company SMTP mailbox and falls
 * back to the install Gmail app-password mailbox. Secrets are only read from
 * the environment and never returned by status APIs.
 */

export function resolveSmtpConfig() {
  const fromName = cleanOneLine(process.env.JOB_DIGEST_FROM_NAME || process.env.COMPANY_MAIL_FROM_NAME || 'Hamzooh Careers', 80) || 'Hamzooh Careers';

  const companyPass = String(process.env.COMPANY_MAIL_PASS || '').trim();
  if (companyPass) {
    const port = Number(process.env.SMTP_PORT || 465) || 465;
    const user = String(process.env.COMPANY_MAIL_USER || 'job-updates@hamzooh.com').trim();
    return {
      provider: 'company-smtp',
      host: String(process.env.SMTP_HOST || 'mailserver.businessidentity.llc').trim(),
      port,
      secure: port === 465 ? true : String(process.env.SMTP_SECURE || '').toLowerCase() === 'true',
      auth: { user, pass: companyPass },
      fromEmail: user,
      fromName,
      replyTo: user,
    };
  }

  const gmailUser = String(process.env.GMAIL_USER || '').trim();
  const gmailPass = String(process.env.GMAIL_APP_PASS || '').trim();
  if (gmailUser && gmailPass) {
    return {
      provider: 'gmail-smtp',
      host: String(process.env.JOB_DIGEST_GMAIL_HOST || 'smtp.gmail.com').trim(),
      port: Number(process.env.JOB_DIGEST_GMAIL_PORT || 465) || 465,
      secure: true,
      auth: { user: gmailUser, pass: gmailPass },
      fromEmail: gmailUser,
      fromName,
      replyTo: gmailUser,
    };
  }
  return null;
}

export function smtpConfigured() {
  return Boolean(resolveSmtpConfig());
}

export function publicSmtpStatus() {
  const config = resolveSmtpConfig();
  if (!config) return { configured: false, provider: '', fromEmail: '' };
  return { configured: true, provider: config.provider, fromEmail: config.fromEmail };
}

function formatFrom(name, email) {
  const safeName = String(name || '').replace(/["<>\r\n]/g, '').trim();
  return safeName ? `"${safeName}" <${email}>` : email;
}

export async function sendMail(message, { config = resolveSmtpConfig(), transporter = null } = {}) {
  if (!message?.to || !message?.subject) {
    throw Object.assign(new Error('Digest mail needs a recipient and subject.'), { code: 'MAIL_INVALID' });
  }
  if (!transporter) {
    if (!config) {
      throw Object.assign(
        new Error('Email sending is not configured. Add COMPANY_MAIL_PASS (company SMTP) or GMAIL_USER + GMAIL_APP_PASS to .env.'),
        { code: 'SMTP_NOT_CONFIGURED' },
      );
    }
    transporter = nodemailer.createTransport({
      host: config.host,
      port: config.port,
      secure: config.secure,
      auth: config.auth,
      connectionTimeout: 20000,
      greetingTimeout: 15000,
      socketTimeout: 30000,
    });
  }
  const sender = config || {};
  const from = message.from || formatFrom(sender.fromName, sender.fromEmail);
  if (!from) {
    throw Object.assign(new Error('Digest mail has no sender address.'), { code: 'MAIL_NO_FROM' });
  }
  return transporter.sendMail({
    from,
    to: message.to,
    subject: message.subject,
    text: message.text,
    html: message.html,
    replyTo: message.replyTo || sender.replyTo || sender.fromEmail || undefined,
  });
}
