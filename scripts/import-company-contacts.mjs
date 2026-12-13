#!/usr/bin/env node
/**
 * Import a company contact list (company, email, person name) into the shared
 * employee directory — the same directory the admin dashboard and the Apply
 * page read.
 *
 *   node scripts/import-company-contacts.mjs
 *   node scripts/import-company-contacts.mjs --file path/to/contacts.csv
 *   node scripts/import-company-contacts.mjs --file contacts.csv --dry-run
 *
 * With no --file it reads the public Hamzooh contact sheet. Nothing is
 * duplicated: an email already in the directory is enriched, never added
 * twice, and every new person keeps a permanent serial number. The cleaned
 * list is also written to data/company-contacts-import.csv, which can be
 * uploaded in the admin dashboard (Employee contacts → Upload list).
 */
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { mergeEmployeeRecords, normalizeCompany } from '../lib/employee-directory.js';

const SHEET_URL = 'https://docs.google.com/spreadsheets/d/1yJ44YQJeqYlfvcx2Ps6fNbvKJsJuV9b9NVu83Ie51mA/export?format=csv';

const argv = process.argv.slice(2);
const argValue = (name) => {
  const index = argv.indexOf(`--${name}`);
  if (index >= 0 && argv[index + 1] && !argv[index + 1].startsWith('--')) return argv[index + 1];
  const inline = argv.find((item) => item.startsWith(`--${name}=`));
  return inline ? inline.slice(name.length + 3) : '';
};

const dryRun = argv.includes('--dry-run');
const source = argValue('file') || process.env.CONTACTS_SOURCE || SHEET_URL;
const dataDir = join(process.cwd(), 'data');
const targetFile = join(dataDir, 'employees.json');
const backupFile = join(dataDir, 'employees.backup.json');
const cleanCsvFile = join(dataDir, 'company-contacts-import.csv');

// An address like a person's own Gmail is not a company referral contact.
const FREE_MAIL = new Set([
  'gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.co.in', 'yahoo.in',
  'hotmail.com', 'outlook.com', 'live.com', 'rediffmail.com', 'aol.com',
  'icloud.com', 'protonmail.com', 'proton.me',
]);

// Sheet rows are grouped by department: "HR Ample Technologies", "Recruitment
// Interra Information Technologies". The department is not part of the company
// name, so it is removed and the job's company still matches the row.
const DEPT_PREFIX = /^(?:and\s+)?(?:corporate\s+|campus\s+|talent\s+)?(?:administration|admin|hr|human\s+resources?|recruitment|recruiting|talent|operations|president|coo|cto|ceo|director|deployment)\b[\s.:-]+/i;
const EMPTY_CELL = /^(?:-+|n\/?a|na|none|nil|null|unknown)$/i;
const DOMAIN_LIKE = /^(?:[a-z0-9-]+\.)+[a-z]{2,}$/i;
const SECOND_LEVEL = new Set(['co', 'com', 'net', 'org', 'ac', 'gov', 'edu', 'or', 'ne']);

// Some rows put the mail domain in the Company column ("in.ibm", "axtria.com").
// The company name is the brand part of the person's own domain, so a job for
// "IBM" still finds these contacts.
function companyFromDomain(email) {
  const labels = String(email || '').split('@')[1]?.split('.').filter(Boolean) || [];
  let brand = labels[labels.length - 2] || '';
  const tld = labels[labels.length - 1] || '';
  if (labels.length >= 3 && SECOND_LEVEL.has(brand) && tld.length === 2) {
    brand = labels[labels.length - 3] || brand;
  }
  if (!brand) return '';
  return brand.length <= 4 ? brand.toUpperCase() : brand.charAt(0).toUpperCase() + brand.slice(1);
}

function cleanCompany(value) {
  let text = String(value ?? '').replace(/\s+/g, ' ').trim();
  for (let i = 0; i < 3; i += 1) {
    const next = text.replace(/^hr\s+for\s+/i, '').replace(DEPT_PREFIX, '');
    if (next === text || next.length < 3) break;
    text = next;
  }
  return text;
}

function cleanName(value) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return EMPTY_CELL.test(text) ? '' : text;
}

function cleanEmail(value) {
  return String(value ?? '').replace(/\s+/g, '').replace(/^mailto:/i, '').toLowerCase();
}

/** RFC 4180 parser: quoted cells may hold commas and line breaks. */
function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  const src = String(text || '').replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') { cell += '"'; i += 1; } else { quoted = false; }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') { quoted = true; continue; }
    if (ch === ',') { row.push(cell); cell = ''; continue; }
    if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; continue; }
    if (ch === '\r') continue;
    cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

function columnIndex(header, hints) {
  return header.findIndex((cell) => {
    const norm = String(cell || '').toLowerCase().replace(/[^a-z]/g, '');
    return hints.some((hint) => norm === hint || norm.includes(hint));
  });
}

async function readSource() {
  if (/^https?:\/\//i.test(source)) {
    const res = await fetch(source);
    if (!res.ok) throw new Error(`Could not download the sheet (HTTP ${res.status}).`);
    return res.text();
  }
  if (!existsSync(source)) throw new Error(`No file at ${source}.`);
  return readFileSync(source, 'utf8');
}

function buildRecords(csvText) {
  const rows = parseCsv(csvText);
  const headerAt = rows.findIndex((row) => row.some((cell) => /email/i.test(String(cell))));
  if (headerAt < 0) throw new Error('The file has no email column.');
  const header = rows[headerAt];
  const emailAt = columnIndex(header, ['email', 'emailid', 'mail', 'emailaddress']);
  const companyAt = columnIndex(header, ['company', 'companyname', 'organization', 'organisation']);
  const nameAt = columnIndex(header, ['personname', 'name', 'fullname', 'employeename', 'contact']);

  const records = [];
  const seen = new Set();
  const skipped = { noEmail: 0, freeMail: 0, duplicate: 0, noCompany: 0 };

  for (const row of rows.slice(headerAt + 1)) {
    const email = cleanEmail(row[emailAt]);
    const at = email.indexOf('@');
    if (at < 1 || !email.slice(at + 1).includes('.')) { skipped.noEmail += 1; continue; }
    const domain = email.slice(at + 1);
    if (FREE_MAIL.has(domain)) { skipped.freeMail += 1; continue; }
    let company = cleanCompany(companyAt >= 0 ? row[companyAt] : '');
    if (DOMAIN_LIKE.test(company)) company = companyFromDomain(email) || company;
    if (!normalizeCompany(company)) { skipped.noCompany += 1; continue; }
    if (seen.has(email)) { skipped.duplicate += 1; continue; }
    seen.add(email);
    records.push({
      name: cleanName(nameAt >= 0 ? row[nameAt] : ''),
      company,
      role: '',
      email,
      details: 'Company contact list',
    });
  }
  return { records, skipped, total: rows.length - headerAt - 1 };
}

const csvText = await readSource();
const { records, skipped, total } = buildRecords(csvText);
if (!records.length) {
  console.error('❌ No usable company contacts were found in that list.');
  process.exit(1);
}

let existing = [];
if (existsSync(targetFile)) {
  try {
    const parsed = JSON.parse(readFileSync(targetFile, 'utf8'));
    existing = Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.error(`❌ Could not read ${targetFile}: ${err.message}`);
    process.exit(1);
  }
}

// Older rows (Excel uploads, earlier syncs) can still hold a mail domain or a
// department prefix as the company. Keep the readable name and remember the
// old value as an alias, so an existing job match never breaks.
const REPAIRABLE = new Set(['sheet-import', 'excel', 'pdf', 'saved', 'manual', 'sync', 'contacts-upload']);
let repaired = 0;
for (const row of existing) {
  if (!REPAIRABLE.has(String(row?.source || ''))) continue;
  const current = String(row.company || '').trim();
  if (!current) continue;
  let next = DOMAIN_LIKE.test(current) ? (companyFromDomain(row.email) || current) : cleanCompany(current);
  if (!next || next === current) continue;
  const aliases = Array.isArray(row.companies) ? row.companies : [];
  if (!aliases.includes(current)) row.companies = [...aliases, current];
  row.company = next;
  repaired += 1;
}

const result = mergeEmployeeRecords(existing, records, 'sheet-import');
const companies = new Set(records.map((row) => normalizeCompany(row.company)));

console.log(`📄 ${total} sheet rows → ${records.length} usable contacts (${companies.size} companies).`);
console.log(`   skipped: ${skipped.duplicate} duplicate email, ${skipped.freeMail} personal mailbox, ${skipped.noEmail} bad email, ${skipped.noCompany} no company.`);

if (dryRun) {
  console.log(`🔎 Dry run: ${result.added} new contacts, ${result.merged} enriched. Nothing was saved.`);
  process.exit(0);
}

const json = JSON.stringify(result.list, null, 2);
writeFileSync(targetFile, json, 'utf8');
writeFileSync(backupFile, json, 'utf8');

const csv = ['Company,Person Name,Email']
  .concat(records.map((row) => [row.company, row.name, row.email]
    .map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(',')))
  .join('\n');
writeFileSync(cleanCsvFile, `${csv}\n`, 'utf8');

const unchanged = Math.max(0, records.length - result.added - result.merged);
console.log(`✅ ${result.added} new contacts added, ${result.merged} enriched, ${unchanged} unchanged, ${repaired} company names repaired.`);
console.log(`   Directory now holds ${result.list.length} contacts in ${targetFile}.`);
console.log(`   Clean upload file: ${cleanCsvFile}`);
