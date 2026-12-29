/**
 * Sent outreach email persistence shared by outreach sending and sent-mail views.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../../../../..');
const sentEmailsFilePath = path.join(ROOT_DIR, 'data', 'sent_emails.json');
if (!fs.existsSync(path.dirname(sentEmailsFilePath))) fs.mkdirSync(path.dirname(sentEmailsFilePath), { recursive: true });
if (!fs.existsSync(sentEmailsFilePath)) fs.writeFileSync(sentEmailsFilePath, '[]', 'utf8');

function readSentEmails() {
  try { return JSON.parse(fs.readFileSync(sentEmailsFilePath, 'utf8')); } catch { return []; }
}
function writeSentEmails(records) {
  fs.writeFileSync(sentEmailsFilePath, JSON.stringify(records, null, 2), 'utf8');
}
// Outreach is personal: a signed-in account only sees the emails it sent.
function sentEmailsFor(ownerId) {
  const owner = String(ownerId || '');
  return readSentEmails().filter((record) => String(record.ownerUserId || '') === owner);
}
export { sentEmailsFilePath, readSentEmails, writeSentEmails, sentEmailsFor };
