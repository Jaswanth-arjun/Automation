#!/usr/bin/env node
/**
 * Import the HR & Recruiter Emails PDF into the shared employee directory.
 *
 *   node scripts/import-hr-emails-pdf.mjs --file path/to/hr-emails.pdf
 *   node scripts/import-hr-emails-pdf.mjs --file path/to/hr-emails.pdf --dry-run
 *
 * The PDF is read by column position (Email / Role / Location / Posted by), so
 * wrapped email addresses are joined back together and the page header is not
 * mistaken for an address. Every email goes through mergeEmployeeRecords(),
 * the same dedupe + permanent serial-number rules the admin dashboard and
 * production sync use. Existing contacts are never duplicated or renumbered.
 */
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { getDocumentProxy } from 'unpdf';
import { mergeEmployeeRecords, normalizeEmployeeEmail } from '../lib/employee-directory.js';

const argv = process.argv.slice(2);
const argValue = (name) => {
  const index = argv.indexOf(`--${name}`);
  if (index >= 0 && argv[index + 1] && !argv[index + 1].startsWith('--')) return argv[index + 1];
  const inline = argv.find((item) => item.startsWith(`--${name}=`));
  return inline ? inline.slice(name.length + 3) : '';
};

const dryRun = argv.includes('--dry-run');
const sourceFile = argValue('file');
const dataDir = join(process.cwd(), 'data');
const targetFile = join(dataDir, 'employees.json');
const backupFile = join(dataDir, 'employees.backup.json');

if (!sourceFile) {
  console.error('Pass the PDF to import: --file path/to/hr-emails.pdf (or an https URL).');
  process.exit(1);
}

async function readPdfBuffer(source) {
  if (/^https?:\/\//i.test(source)) {
    const res = await fetch(source);
    if (!res.ok) throw new Error(`Could not download PDF (HTTP ${res.status}).`);
    return Buffer.from(await res.arrayBuffer());
  }
  if (!existsSync(source)) throw new Error(`No PDF file at ${source}.`);
  return readFileSync(source);
}

const TABLE_HEADERS = new Set(['Email', 'Role (as posted)', 'Location', 'Posted by', 'Post / JD']);
const SECOND_LEVEL = new Set(['co', 'com', 'net', 'org', 'ac', 'gov', 'edu', 'or', 'ne']);
const BRAND_NAMES = {
  juspay: 'Juspay',
  razorpay: 'Razorpay',
  mudrex: 'Mudrex',
  sarvam: 'Sarvam',
  wadhwaniai: 'Wadhwaniai',
  deshaw: 'D. E. Shaw',
  dmss: 'DMSS',
  aspiresys: 'Aspire Systems',
  emindtechnologies: 'eMind Technologies',
  infobase: 'Infobase',
  ltm: 'LTIMindtree',
  ril: 'Reliance Industries',
  ey: 'EY',
  hcltech: 'HCLTech',
  techmahindra: 'Tech Mahindra',
  valuelabs: 'ValueLabs',
  capgemini: 'Capgemini',
  wissen: 'Wissen',
  peopleprime: 'People Prime',
  dprsolutionsinc: 'DPR Solutions',
};

function companyFromDomain(email) {
  const labels = String(email || '').split('@')[1]?.split('.').filter(Boolean) || [];
  let brand = labels[labels.length - 2] || '';
  const tld = labels[labels.length - 1] || '';
  if (labels.length >= 3 && SECOND_LEVEL.has(brand) && tld.length === 2) {
    brand = labels[labels.length - 3] || brand;
  }
  if (!brand) return '';
  const key = brand.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (BRAND_NAMES[key]) return BRAND_NAMES[key];
  const display = brand.replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (display.length <= 4) return display.toUpperCase();
  return display.replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
}

function localPartName(email) {
  const local = String(email || '').split('@')[0] || '';
  const cleaned = local.replace(/[._-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return 'HR Contact';
  if (/^(hr|jobs|careers|contact|help|info|admin|recruit|recruiter|recruitment|hiring|talent)$/i.test(cleaned)) {
    return cleaned.toUpperCase() === 'HR' ? 'HR' : cleaned.charAt(0).toUpperCase() + cleaned.slice(1).toLowerCase();
  }
  return cleaned.replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
}

async function parseHrEmailPdf(pdf) {
  const rows = [];
  let currentSection = '';
  let currentCategory = '';

  for (let pageNo = 1; pageNo <= pdf.numPages; pageNo += 1) {
    const page = await pdf.getPage(pageNo);
    const content = await page.getTextContent();
    const items = content.items
      .filter((it) => String(it.str || '').trim())
      .map((it) => ({
        str: String(it.str).trim(),
        x: Math.round(it.transform[4]),
        y: Math.round(it.transform[5]),
        width: Math.round(it.width || 0),
      }));

    const rowStarts = items
      .filter((it) => it.x < 70 && /^\d+$/.test(it.str))
      .map((it) => ({ no: Number(it.str), y: it.y }))
      .sort((a, b) => b.y - a.y);

    const pageHeadings = items
      .filter((it) => it.x <= 50 && it.str.length > 3 && !/^#$/.test(it.str))
      .sort((a, b) => b.y - a.y);

    const pageRows = rowStarts.map((rs) => ({
      page: pageNo,
      rowNo: rs.no,
      y: rs.y,
      email: [],
      role: [],
      location: [],
      postedBy: [],
      post: [],
      star: false,
    }));

    for (const it of items) {
      if (it.x < 70 && /^\d+$/.test(it.str)) continue;
      if (TABLE_HEADERS.has(it.str)) continue;
      if (it.str === 'Mr.Kollapuri' || /^Page \d+$/.test(it.str)) continue;
      if (!pageRows.length) continue;

      let best = null;
      let bestDist = Infinity;
      for (const row of pageRows) {
        const dist = Math.abs(row.y - it.y);
        if (dist < bestDist) {
          bestDist = dist;
          best = row;
        }
      }
      if (!best || bestDist > 40) continue;

      if (it.x >= 60 && it.x < 225) {
        if (it.str === '*') best.star = true;
        else best.email.push({ str: it.str, y: it.y });
      } else if (it.x >= 225 && it.x < 360) {
        best.role.push({ str: it.str, y: it.y });
      } else if (it.x >= 360 && it.x < 440) {
        best.location.push({ str: it.str, y: it.y });
      } else if (it.x >= 440 && it.x < 510) {
        best.postedBy.push({ str: it.str, y: it.y });
      } else if (it.x >= 510) {
        best.post.push({ str: it.str, y: it.y });
      }
    }

    const timeline = [
      ...pageHeadings.map((h) => ({ y: h.y, kind: 'heading', text: h.str })),
      ...pageRows.map((r) => ({ y: r.y, kind: 'row', row: r })),
    ].sort((a, b) => b.y - a.y);

    for (const entry of timeline) {
      if (entry.kind === 'heading') {
        const text = entry.text;
        if (/^\d+\.\s+/.test(text)) {
          currentSection = text.replace(/\s*\(\d+\)\s*$/, '').replace(/^\d+\.\s+/, '').trim();
          currentCategory = '';
        } else if (/\(\d+\)\s*$/.test(text)) {
          currentCategory = text.replace(/\s*\(\d+\)\s*$/, '').trim();
        }
        continue;
      }

      const r = entry.row;
      const join = (parts) => parts.sort((a, b) => b.y - a.y)
        .map((p) => p.str)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      const email = normalizeEmployeeEmail(r.email
        .sort((a, b) => b.y - a.y)
        .map((p) => p.str)
        .join('')
        .replace(/\s+/g, ''));
      rows.push({
        page: r.page,
        rowNo: r.rowNo,
        section: currentSection,
        category: currentCategory,
        email,
        role: join(r.role),
        location: join(r.location),
        postedBy: join(r.postedBy),
        post: join(r.post),
        star: r.star,
      });
    }
  }
  return rows;
}

const pdfBuffer = await readPdfBuffer(sourceFile);
const pdf = await getDocumentProxy(new Uint8Array(pdfBuffer));
const parsed = await parseHrEmailPdf(pdf);

const validEmail = /^[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;
const usable = parsed.filter((row) => validEmail.test(row.email));
const invalid = parsed.length - usable.length;
const seen = new Set();
const records = [];
let duplicatesInPdf = 0;

for (const row of usable) {
  if (seen.has(row.email)) {
    duplicatesInPdf += 1;
    continue;
  }
  seen.add(row.email);
  const company = companyFromDomain(row.email);
  const isBigTech = row.section === 'Big Tech hiring';
  const name = (!isBigTech ? row.postedBy : '') || localPartName(row.email);
  const role = row.role || row.category || (isBigTech ? 'Big Tech hiring' : row.section);
  const details = [
    'HR & Recruiter Emails PDF (checked 15 Dec 2026)',
    row.section,
    row.category,
    row.location && row.location !== '—' ? `Location: ${row.location}` : '',
    row.postedBy ? `Posted by: ${row.postedBy}` : '',
    row.star ? 'Mailbox unverified (*)' : '',
  ].filter(Boolean).join(' · ');

  records.push({
    name,
    company,
    role,
    email: row.email,
    details,
  });
}

if (!records.length) {
  console.error('No email addresses were found in that PDF.');
  process.exit(1);
}

let existing = [];
if (existsSync(targetFile)) {
  try {
    const parsedFile = JSON.parse(readFileSync(targetFile, 'utf8'));
    existing = Array.isArray(parsedFile) ? parsedFile : [];
  } catch (err) {
    console.error(`Could not read ${targetFile}: ${err.message}`);
    process.exit(1);
  }
}

const beforeCount = existing.length;
const uniqueBefore = new Set(existing.map((row) => normalizeEmployeeEmail(row.email)).filter(Boolean)).size;
const result = mergeEmployeeRecords(existing, records, 'pdf');
console.log(`Parsed ${parsed.length} PDF rows -> ${records.length} usable unique emails (${invalid} invalid, ${duplicatesInPdf} duplicate in PDF).`);
console.log(`Directory before: ${beforeCount} rows (${uniqueBefore} unique emails).`);
console.log(`Import result: ${result.added} new contacts, ${result.merged} enriched, ${result.list.length - result.added - result.merged} unchanged.`);
if (result.saved.length) {
  const snos = result.saved.map((row) => Number(row.sno) || 0);
  console.log(`New serial numbers: #${Math.min(...snos)}–#${Math.max(...snos)}.`);
}

if (dryRun) {
  console.log('Dry run: nothing was saved.');
  process.exit(0);
}

const json = JSON.stringify(result.list, null, 2);
writeFileSync(targetFile, json, 'utf8');
writeFileSync(backupFile, json, 'utf8');

const uniqueAfter = new Set(result.list.map((row) => normalizeEmployeeEmail(row.email)).filter(Boolean)).size;
console.log(`Saved ${result.list.length} contacts (${uniqueAfter} unique emails) to ${targetFile}.`);
