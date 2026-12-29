/**
 * Candidate directory persistence, batch normalization/summaries and branded
 * broadcast email template helpers used by the admin console.
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { escapeHtml } from '../../../shared/utils/html.js';
import { isMongoActive, CandidateModel } from '../../../shared/services/mongodb.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../../../../..');

// ─── Candidates + batch broadcast data helpers ───
// Every verified profile becomes a candidate row so the admin panel can filter
// by graduation batch and mail a whole cohort without exposing recipients.
const candidatesFilePath = path.join(ROOT_DIR, 'data', 'candidates.json');
const broadcastsFilePath = path.join(ROOT_DIR, 'data', 'sent_broadcasts.json');

for (const filePath of [candidatesFilePath, broadcastsFilePath]) {
  if (!fs.existsSync(path.dirname(filePath))) fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (!fs.existsSync(filePath)) fs.writeFileSync(filePath, '[]', 'utf8');
}

function readJsonArray(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeJsonArray(filePath, records) {
  fs.writeFileSync(filePath, JSON.stringify(records, null, 2), 'utf8');
}

function readCandidates() {
  return readJsonArray(candidatesFilePath).filter((item) => item && item.email);
}

function writeCandidates(records) {
  writeJsonArray(candidatesFilePath, records);
  if (isMongoActive() && Array.isArray(records)) {
    for (const c of records) {
      if (!c.email) continue;
      CandidateModel.findOneAndUpdate(
        { email: c.email.toLowerCase().trim() },
        { $set: c },
        { upsert: true, returnDocument: 'after' }
      ).catch(() => { });
    }
  }
}

function cleanString(value, max = 160) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

// Batches are stored as a year string ("2026") whenever one is present so the
// same student cannot end up split across "2026 batch" and "2026".
function normalizeBatch(value) {
  const raw = cleanString(value, 40);
  if (!raw) return '';
  const year = raw.match(/20\d{2}/);
  if (year) return year[0];
  if (/^other$/i.test(raw)) return 'Other';
  return raw;
}

function normalizeSkills(value) {
  const list = Array.isArray(value)
    ? value
    : String(value || '').split(',');
  const seen = new Set();
  const skills = [];
  for (const item of list) {
    const skill = cleanString(item, 60);
    if (!skill) continue;
    const key = skill.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    skills.push(skill);
    if (skills.length >= 30) break;
  }
  return skills;
}

function upsertCandidate(payload) {
  const email = cleanString(payload?.email, 200).toLowerCase();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { error: 'A valid email address is required.' };

  const fullName = cleanString(payload?.fullName, 120);
  const phone = cleanString(payload?.phone, 40);
  const batch = normalizeBatch(payload?.batch);
  const institution = cleanString(payload?.institution, 160);
  const skills = normalizeSkills(payload?.skills);
  const now = new Date().toISOString();

  const list = readCandidates();
  const index = list.findIndex((item) => String(item.email).toLowerCase() === email);

  if (index >= 0) {
    const existing = list[index];
    const updated = {
      ...existing,
      email,
      fullName: fullName || existing.fullName || '',
      phone: phone || existing.phone || '',
      batch: batch || existing.batch || '',
      institution: institution || existing.institution || '',
      skills: skills.length ? skills : (Array.isArray(existing.skills) ? existing.skills : []),
      registeredAt: existing.registeredAt || now,
      lastActiveAt: now,
    };
    list[index] = updated;
    writeCandidates(list);
    return { candidate: updated, created: false };
  }

  const candidate = {
    id: crypto.randomUUID(),
    email,
    fullName,
    phone,
    batch,
    institution,
    skills,
    registeredAt: now,
    lastActiveAt: now,
  };
  list.push(candidate);
  writeCandidates(list);
  return { candidate, created: true };
}

function summarizeCandidates(list) {
  const batchCounts = {};
  for (const candidate of list) {
    const batch = normalizeBatch(candidate.batch) || 'Unassigned';
    batchCounts[batch] = (batchCounts[batch] || 0) + 1;
  }
  return { totalCandidates: list.length, batchCounts };
}

// ─── Batch broadcast helpers ───
const BROADCAST_FROM_NAME = process.env.COMPANY_MAIL_FROM_NAME || 'Hamzooh Careers';
const BROADCAST_FROM_EMAIL = process.env.COMPANY_MAIL_USER || 'job-updates@hamzooh.com';


function mergeTagsFor(candidate) {
  return {
    name: candidate.fullName || 'there',
    firstname: (candidate.fullName || 'there').split(/\s+/)[0] || 'there',
    email: candidate.email || '',
    batch: candidate.batch || 'your batch',
    phone: candidate.phone || '',
    institution: candidate.institution || '',
  };
}

// Applies {{name}}, {{firstname}}, {{batch}}, {{phone}}, {{institution}} and
// {{email}} merge tags. Unknown placeholders are left untouched.
function applyMergeTags(template, candidate) {
  const values = mergeTagsFor(candidate);
  return String(template || '').replace(/\{\{\s*(name|firstname|email|batch|phone|institution)\s*\}\}/gi, (match, key) => {
    const value = values[String(key).toLowerCase()];
    return value === undefined || value === null ? match : String(value);
  });
}

function plainTextToHtml(text) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .split(/\n{2,}/)
    .map((block) => `<p style="margin:0 0 14px;">${escapeHtml(block).replace(/\n/g, '<br />')}</p>`)
    .join('');
}

// Branded, email-client-safe wrapper. The admin's message is the inner body so
// preview and delivery always match.
function buildBroadcastEmailHtml({ htmlBody, plainText, candidate }) {
  const inner = htmlBody && String(htmlBody).trim()
    ? applyMergeTags(htmlBody, candidate)
    : plainTextToHtml(applyMergeTags(plainText, candidate));

  return `<!doctype html>
<html lang="en">
  <body style="margin:0;padding:0;background:#f4f5f9;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f5f9;padding:28px 12px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border-radius:16px;overflow:hidden;border:1px solid #e8e8e2;font-family:'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
            <tr>
              <td style="background:#171817;padding:20px 28px;">
                <span style="display:inline-block;background:#445cf5;color:#ffffff;font-size:12px;font-weight:800;letter-spacing:.14em;padding:7px 11px;border-radius:8px;">HAMZOOH</span>
                <span style="color:#a5a8b8;font-size:12px;font-weight:600;margin-left:10px;">Career updates</span>
              </td>
            </tr>
            <tr>
              <td style="padding:30px 28px 8px;color:#1f2937;font-size:15px;line-height:1.65;">
                ${inner}
              </td>
            </tr>
            <tr>
              <td style="padding:10px 28px 30px;">
                <a href="https://hamzooh.com" style="display:inline-block;background:#445cf5;color:#ffffff;text-decoration:none;font-size:13px;font-weight:700;padding:11px 20px;border-radius:10px;">Open HAMZOOH</a>
              </td>
            </tr>
            <tr>
              <td style="border-top:1px solid #ecece6;padding:18px 28px;color:#94a3b8;font-size:11.5px;line-height:1.6;">
                You are receiving this because you registered on HAMZOOH.<br />
                Sent by Hamzooh Careers &lt;${escapeHtml(BROADCAST_FROM_EMAIL)}&gt;
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;
}

function candidateForClient(candidate) {
  return {
    id: candidate.id,
    email: candidate.email,
    fullName: candidate.fullName || '',
    phone: candidate.phone || '',
    batch: normalizeBatch(candidate.batch) || '',
    institution: candidate.institution || '',
    skills: Array.isArray(candidate.skills) ? candidate.skills : [],
    registeredAt: candidate.registeredAt || '',
    lastActiveAt: candidate.lastActiveAt || '',
  };
}



export {
  candidatesFilePath,
  broadcastsFilePath,
  readJsonArray,
  writeJsonArray,
  readCandidates,
  writeCandidates,
  cleanString,
  normalizeBatch,
  normalizeSkills,
  upsertCandidate,
  summarizeCandidates,
  BROADCAST_FROM_NAME,
  BROADCAST_FROM_EMAIL,
  mergeTagsFor,
  applyMergeTags,
  plainTextToHtml,
  buildBroadcastEmailHtml,
  candidateForClient,
};
