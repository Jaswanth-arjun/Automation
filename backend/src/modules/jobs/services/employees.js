/**
 * Company employee directory: JSON persistence, PDF/Excel/sheet parsing and
 * cached Hunter/pattern contact discovery used by jobs and resume outreach.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import XLSX from 'xlsx';
import { discoverCompanyEmployees } from '../../../shared/services/email-discovery.js';
import { assignMissingEmployeeSnos, companiesMatch, companyNeedsDiscovery as companyNeedsDiscoveryRule, employeeMatchesCompany, mergeEmployeeRecords, normalizeCompany, resolveContactCompany } from '../../../shared/services/employee-directory.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../../../../..');

// ─── Company employees (admin form + PDF extract) ───
const employeesFilePath = path.join(ROOT_DIR, 'data', 'employees.json');
if (!fs.existsSync(employeesFilePath)) fs.writeFileSync(employeesFilePath, '[]', 'utf8');

const employeesBackupPath = path.join(ROOT_DIR, 'data', 'employees.backup.json');

function readEmployeeFile(filePath) {
  try {
    const list = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}
function readEmployees() {
  let list = readEmployeeFile(employeesFilePath);
  if (!list.length) {
    const backup = readEmployeeFile(employeesBackupPath);
    if (backup.length) list = backup;
  }
  // One-time backfill: every stored employee gets a permanent serial number.
  if (assignMissingEmployeeSnos(list)) writeEmployees(list);
  else if (!fs.existsSync(employeesFilePath)) writeEmployees(list);
  return list;
}
function writeEmployees(list) {
  const json = JSON.stringify(list, null, 2);
  fs.writeFileSync(employeesFilePath, json, 'utf8');
  fs.writeFileSync(employeesBackupPath, json, 'utf8');
}

// A fresh container — or a host disk mounted over data/ — boots with an empty
// directory. The image keeps a seed copy outside data/ (see Dockerfile), so
// production starts with the shared contacts instead of zero rows.
const employeeSeedPath = process.env.EMPLOYEE_SEED_FILE || path.join(ROOT_DIR, 'seed', 'employees.json');
function seedEmployeeDirectory() {
  try {
    if (readEmployeeFile(employeesFilePath).length) return;
    const seeded = readEmployeeFile(employeeSeedPath);
    if (!seeded.length) return;
    assignMissingEmployeeSnos(seeded);
    writeEmployees(seeded);
    console.log(`[Employees] Seeded ${seeded.length} contacts from ${employeeSeedPath}`);
  } catch (err) {
    console.warn('Employee seed skipped:', err?.message || err);
  }
}
seedEmployeeDirectory();

// Employee serial numbers, dedupe and company matching live in
// lib/employee-directory.js so the same rules run locally and in production.

// Per-company "we already asked the sources" marker, so Hunter credits are
// spent once per company per window instead of on every page view.
const discoveryMetaPath = path.join(ROOT_DIR, 'data', 'employee_discovery.json');

function readDiscoveryMeta() {
  try {
    const parsed = JSON.parse(fs.readFileSync(discoveryMetaPath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function markCompanyDiscovered(company) {
  const key = normalizeCompany(company);
  if (!key) return;
  const meta = readDiscoveryMeta();
  meta[key] = new Date().toISOString();
  try { fs.writeFileSync(discoveryMetaPath, JSON.stringify(meta, null, 2), 'utf8'); } catch {}
}

function companyNeedsDiscovery(company, list, force = false) {
  const key = normalizeCompany(company);
  const lastDiscoveredAt = Date.parse(readDiscoveryMeta()[key] || '') || 0;
  return companyNeedsDiscoveryRule({
    company,
    hasContacts: Array.isArray(list) && list.length > 0,
    lastDiscoveredAt,
    force,
  });
}

// One discovery run per company at a time. Two applicants opening the same
// company simultaneously share the same Hunter call instead of paying twice.
const discoveryInFlight = new Map();

async function discoverAndCacheCompanyContacts({ company, jobUrl = '', jobHtml = '', jobTitle = '' }) {
  const key = normalizeCompany(company) || String(company || '').trim();
  if (!key) return null;
  const pending = discoveryInFlight.get(key);
  if (pending) return pending;

  const run = (async () => {
    const existingEmployees = readEmployees().filter((e) => employeeMatchesCompany(e, company));
    try {
      const result = await discoverCompanyEmployees({
        company,
        jobUrl,
        jobHtml,
        jobTitle,
        existingEmployees,
      });
      if (result?.contacts?.length) {
        saveEmployeeRecords(result.contacts.map((c) => ({
          name: c.name,
          company: resolveContactCompany(c, company),
          companyAliases: [c.company].filter(Boolean),
          role: c.role,
          email: c.email,
          details: c.source || 'Auto-Discovered',
        })), 'auto-discovery');
        console.log(`[Employee Discovery] Cached ${result.contacts.length} contacts for "${company}".`);
      }
      return result;
    } finally {
      // Marked even when the sources fail, so a broken lookup cannot make every
      // page view call Hunter again; the window above controls retries.
      markCompanyDiscovered(company);
    }
  })().finally(() => discoveryInFlight.delete(key));

  discoveryInFlight.set(key, run);
  return run;
}

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
function findEmails(text) {
  return String(text || '').match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) || [];
}
const ROLE_HINT = /\b(recruiter|engineer|manager|lead|intern|director|developer|analyst|designer|founder|head|hr|talent|hiring|sde|software|consultant|architect|officer|executive|specialist)\b/i;

function cleanField(value) {
  return String(value || '').replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '').replace(/[|,;]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function parseEmployeesFromText(text, fallbackCompany = '') {
  const rows = String(text || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const found = [];
  const seen = new Set();
  let block = [];

  const push = (partial) => {
    const email = String(partial.email || '').toLowerCase();
    if (!email || seen.has(email)) return;
    seen.add(email);
    found.push({
      name: partial.name || email.split('@')[0].replace(/[._]/g, ' '),
      role: partial.role || '',
      email,
      company: partial.company || fallbackCompany || '',
      details: partial.details || '',
    });
  };

  const consume = (row, emails) => {
    const cells = row.split(/\s+\|\s+|[|,\t;]+/).map(cleanField).filter(Boolean);
    const candidates = [...block.map(cleanField).filter(Boolean), ...cells];
    emails.forEach((rawEmail) => {
      const email = rawEmail.toLowerCase();
      const own = candidates.filter((c) => !c.toLowerCase().includes(email));
      const role = [...own].reverse().find((c) => ROLE_HINT.test(c)) || '';
      let company = [...own].reverse().find((c) => c !== role && companiesMatch(c, fallbackCompany)) || '';
      if (!company) {
        company = [...own].reverse().find((c) => c !== role && !ROLE_HINT.test(c) && c.split(' ').length <= 4 && /(?:inc|ltd|pvt|llc|technologies|labs)\b/i.test(c)) || fallbackCompany || '';
      }
      const name = [...own].reverse().find((c) => c !== role && !companiesMatch(c, company) && !ROLE_HINT.test(c)) || '';
      push({
        name,
        role,
        email,
        company: company || fallbackCompany,
        details: [...block, row].filter(Boolean).join(' | '),
      });
    });
    block = [];
  };

  rows.forEach((row) => {
    const emails = findEmails(row);
    if (!emails.length) {
      block.push(row);
      if (block.length > 8) block.shift();
      return;
    }
    consume(row, emails);
  });

  return found;
}

async function pdfToRows(pdf) {
  const rows = [];
  for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
    const page = await pdf.getPage(pageNumber);
    const content = await page.getTextContent();
    const grouped = new Map();
    for (const item of content.items) {
      const str = String(item.str || '').trim();
      if (!str) continue;
      const y = Math.round((item.transform?.[5] || 0) / 2) * 2;
      const x = item.transform?.[4] || 0;
      const key = `${pageNumber}:${y}`;
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push({ x, str });
    }
    const keys = [...grouped.keys()].sort((a, b) => {
      const [pageA, yA] = a.split(':').map(Number);
      const [pageB, yB] = b.split(':').map(Number);
      if (pageA !== pageB) return pageA - pageB;
      return yB - yA;
    });
    keys.forEach((key) => {
      const line = grouped.get(key).sort((a, b) => a.x - b.x).map((part) => part.str).join(' | ');
      if (line.trim()) rows.push(line.trim());
    });
  }
  return rows.join('\n');
}

async function pdfToLinks(pdf) {
  // Each annotation rect sits on the visible word it belongs to ("Certificate",
  // "GitHub", the email address), so keep the words on that line with the URL.
  // The tailored resume uses them to put the Drive certificate under the right
  // internship and each repo under its own project.
  const links = [];
  for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
    const page = await pdf.getPage(pageNumber);
    const annotations = await page.getAnnotations();
    if (!annotations.length) continue;
    const content = await page.getTextContent();
    const items = content.items
      .map((item) => ({
        str: String(item.str || '').trim(),
        x: item.transform?.[4] || 0,
        y: item.transform?.[5] || 0,
        width: item.width || 0,
      }))
      .filter((item) => item.str);
    const rows = new Map();
    items.forEach((item) => {
      const key = Math.round(item.y / 4);
      if (!rows.has(key)) rows.set(key, []);
      rows.get(key).push(item);
    });
    rows.forEach((row) => row.sort((a, b) => a.x - b.x));
    for (const annotation of annotations) {
      const url = String(annotation?.url || annotation?.unsafeUrl || '').trim();
      if (!/^https?:\/\//i.test(url)) continue;
      const rect = Array.isArray(annotation.rect) ? annotation.rect : null;
      let context = '';
      let label = '';
      if (rect) {
        const [, bottom, , top] = rect;
        const centerY = (bottom + top) / 2;
        const rowKey = [...rows.keys()].reduce((best, key) => {
          const rowY = key * 4;
          if (!best) return key;
          return Math.abs(rowY - centerY) < Math.abs(best * 4 - centerY) ? key : best;
        }, 0);
        const row = rows.get(rowKey) || [];
        context = row.map((item) => item.str).join(' ').replace(/\s+/g, ' ').trim();
        // The linked word is the one whose glyph box overlaps the annotation.
        label = row
          .filter((item) => item.x + item.width >= rect[0] - 2 && item.x <= rect[2] + 2)
          .map((item) => item.str)
          .join(' ')
          .trim();
      }
      links.push({ url, label, context });
    }
  }
  const seen = new Set();
  return links.filter((link) => {
    if (!link.url || seen.has(link.url)) return false;
    seen.add(link.url);
    return true;
  });
}

function saveEmployeeRecords(records, source) {
  const result = mergeEmployeeRecords(readEmployees(), records, source);
  if (result.added || result.merged) writeEmployees(result.list);
  return result.saved;
}

const LIST_FILE = /\.(pdf|xlsx|xls|csv)$/i;

function columnValue(row, keys) {
  for (const [key, value] of Object.entries(row)) {
    const norm = String(key || '').toLowerCase().replace(/[^a-z]/g, '');
    const text = String(value ?? '').trim();
    if (!text) continue;
    if (keys.some((hint) => norm === hint || norm.includes(hint))) return text;
  }
  return '';
}

// Admin lists often mark a missing value with a dash or "n/a". That is not a
// name, so it is stored as empty and the email local part is used instead.
const EMPTY_CELL = /^(?:-+|n\/?a|na|none|nil|null|unknown)$/i;
function cleanCell(value) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return EMPTY_CELL.test(text) ? '' : text;
}

function parseEmployeesFromSheetRows(rows, fallbackCompany = '') {
  const found = [];
  for (const row of rows) {
    // A copied email sometimes wraps inside the cell: "name@company.co m".
    const email = columnValue(row, ['email', 'emailid', 'mail', 'emailaddress']).replace(/\s+/g, '').toLowerCase();
    if (!email.includes('@')) continue;
    const name = cleanCell(columnValue(row, ['name', 'fullname', 'employeename', 'contact']));
    const role = cleanCell(columnValue(row, ['role', 'title', 'designation', 'position', 'jobtitle']));
    const company = cleanCell(columnValue(row, ['company', 'companyname', 'organization', 'organisation'])) || fallbackCompany;
    const used = new Set(['email', 'emailid', 'mail', 'emailaddress', 'name', 'fullname', 'employeename', 'contact', 'role', 'title', 'designation', 'position', 'jobtitle', 'company', 'companyname', 'organization', 'organisation']);
    const details = Object.entries(row)
      .filter(([key, value]) => {
        const norm = String(key).toLowerCase().replace(/[^a-z]/g, '');
        return value != null && String(value).trim() && ![...used].some((hint) => norm === hint || norm.includes(hint));
      })
      .map(([key, value]) => `${key}: ${String(value).trim()}`)
      .join(' | ');
    found.push({
      name: name || email.split('@')[0].replace(/[._]/g, ' '),
      role,
      email,
      company,
      details,
    });
  }
  return found;
}

function parseEmployeesFromWorkbook(buffer, fallbackCompany) {
  const workbook = XLSX.read(buffer, { type: 'buffer' });
  const found = [];
  for (const sheetName of workbook.SheetNames) {
    const sheet = workbook.Sheets[sheetName];
    const rows = XLSX.utils.sheet_to_json(sheet, { defval: '', raw: false });
    const fromColumns = parseEmployeesFromSheetRows(rows, fallbackCompany);
    if (fromColumns.length) {
      found.push(...fromColumns);
      continue;
    }
    const matrix = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '', raw: false });
    const text = matrix.map((line) => (Array.isArray(line) ? line.join(' | ') : String(line))).join('\n');
    found.push(...parseEmployeesFromText(text, fallbackCompany));
  }
  return found;
}



export {
  employeesFilePath,
  readEmployeeFile,
  readEmployees,
  writeEmployees,
  seedEmployeeDirectory,
  discoveryMetaPath,
  readDiscoveryMeta,
  markCompanyDiscovered,
  companyNeedsDiscovery,
  discoverAndCacheCompanyContacts,
  EMAIL_RE,
  findEmails,
  ROLE_HINT,
  cleanField,
  parseEmployeesFromText,
  pdfToRows,
  pdfToLinks,
  saveEmployeeRecords,
  LIST_FILE,
  columnValue,
  EMPTY_CELL,
  cleanCell,
  parseEmployeesFromSheetRows,
  parseEmployeesFromWorkbook,
};
