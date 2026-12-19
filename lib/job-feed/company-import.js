/**
 * Bulk company import.
 *
 * Admins keep prospect/startup lists in Google Sheets, Excel workbooks or CSV
 * exports. This module turns any of those into registry candidates:
 *
 *   Google Sheet link   -> public CSV export URL -> CSV text
 *   .xlsx / .xls file   -> SheetJS workbook -> rows
 *   .csv / .tsv / paste -> delimiter parser -> rows
 *
 * It never fabricates a company or a career URL: a row without a usable name
 * is skipped and reported, and a company is only marked VERIFIED after its
 * career page was actually fetched and recognised as a listing page.
 */

import XLSX from 'xlsx';
import { fetchText } from './http.js';
import {
  readRegistry,
  writeRegistry,
  upsertCompany,
  findCompany,
  companyIdFor,
  registrableDomain,
  isIgnoredSiteDomain,
} from './company-registry.js';
import { verifyCareerPortalUrl } from './career-portal.js';
import { mapWithConcurrency } from './verifier.js';
import { cleanOneLine } from './normalize.js';

const NAME_HEADERS = [
  'company', 'company name', 'companyname', 'startup', 'startup name', 'organisation',
  'organization', 'org', 'employer', 'firm', 'brand', 'client', 'account', 'name',
  'business', 'business name', 'hiring company',
];
const WEBSITE_HEADERS = [
  'website', 'official website', 'company website', 'web site', 'site', 'homepage',
  'domain', 'official domain', 'web', 'url', 'company url',
];
const CAREER_HEADERS = [
  'career', 'careers', 'career page', 'careers page', 'career url', 'careers url',
  'career link', 'careers link', 'career portal', 'job page', 'jobs page', 'jobs url',
  'job url', 'job link', 'job board', 'ats', 'ats link', 'ats url', 'hiring page',
  'openings', 'openings url', 'job portal', 'job posting url', 'apply link',
];
const LOCATION_HEADERS = ['location', 'city', 'country', 'hq', 'headquarters', 'based in', 'region'];

const JUNK_NAMES = new Set([
  'company', 'company name', 'startup', 'startups', 'name', 'organisation', 'organization',
  'employer', 'firm', 'brand', 'client', 'account', 'n/a', 'n a', 'na', 'none', 'null', 'undefined',
  '-', '--', 'test', 'demo', 'sample', 's no', 'sno', 'sl no', 'serial no', 'sr no', '#',
  'total', 'heading', 'title',
]);

function normalizeKey(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/**
 * Work out what a header cell means. Career/website headers are checked before
 * "name" so "Company website" or "Careers URL" never become the name column.
 */
function headerKind(value) {
  const key = normalizeKey(value);
  if (!key) return '';
  if (CAREER_HEADERS.includes(key)) return 'career';
  if (WEBSITE_HEADERS.includes(key)) return 'website';
  if (LOCATION_HEADERS.includes(key)) return 'location';
  if (NAME_HEADERS.includes(key)) return 'name';
  // Looser fallbacks for wordy headers ("Startup Website Link").
  if (/\b(career|careers|jobs?|ats|openings?|hiring)\b/.test(key) && /\b(url|link|page|portal|board)\b/.test(key)) return 'career';
  if (/\b(website|site|homepage|domain|web)\b/.test(key) || key === 'url' || key === 'link') return 'website';
  if (/\b(company|startup|organization|organisation|employer|firm|brand)\b/.test(key)) return 'name';
  if (key === 'name') return 'name';
  return '';
}

/** Find a header row and map its column indexes. Returns null when none looks like a header. */
function findHeader(rows) {
  const maxScan = Math.min(rows.length, 12);
  for (let index = 0; index < maxScan; index += 1) {
    const cells = Array.isArray(rows[index]) ? rows[index] : [];
    const columns = {};
    cells.forEach((cell, col) => {
      const kind = headerKind(cell);
      if (kind && columns[kind] === undefined) columns[kind] = col;
    });
    if (columns.name !== undefined) {
      const mapped = Object.keys(columns).length;
      if (mapped >= 2) return { index, columns };
      // A lone "Company" header is still a header when its column has values below.
      const hasData = rows.slice(index + 1, index + 4).some((row) => String(row?.[columns.name] ?? '').trim());
      if (hasData) return { index, columns };
    }
  }
  return null;
}

function firstUrl(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  const match = /(https?:\/\/[^\s<>"')]+)/i.exec(text) || /\b((?:[a-z0-9-]+\.)+(?:com|io|co|in|ai|org|net|dev|app|jobs|careers|so|xyz|tech|us|uk|de)(?:\/[^\s<>"')]*)?)/i.exec(text);
  if (!match) return '';
  let candidate = match[1].replace(/[.,;]+$/, '');
  if (!/^https?:\/\//i.test(candidate)) candidate = `https://${candidate}`;
  try {
    const parsed = new URL(candidate);
    if (!/^https?:$/.test(parsed.protocol)) return '';
    return parsed.toString();
  } catch {
    return '';
  }
}

function isJunkName(name) {
  const key = normalizeKey(name);
  if (!key || JUNK_NAMES.has(key)) return true;
  if (/^\d+$/.test(key)) return true;
  if (key.length < 2) return true;
  return false;
}

/**
 * Convert a Google Sheets share link into its public CSV export URL, keeping
 * the tab (`gid`) when the link points at one.
 */
export function googleSheetExportUrl(input) {
  let raw = String(input || '').trim();
  if (!raw) return '';
  if (!/^https?:\/\//i.test(raw)) raw = `https://${raw}`;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return '';
  }
  if (!/(^|\.)docs\.google\.com$/i.test(parsed.hostname)) return '';
  const match = /\/spreadsheets\/(?:u\/\d+\/)?d\/([a-zA-Z0-9_-]+)/.exec(parsed.pathname);
  if (!match) return '';
  const id = match[1];
  const gidQuery = parsed.searchParams.get('gid');
  const gidHash = /(?:^|[#&])gid=(\d+)/.exec(parsed.hash || '');
  const gid = String(gidQuery || (gidHash && gidHash[1]) || '').replace(/\D/g, '');
  const base = `https://docs.google.com/spreadsheets/d/${id}/export?format=csv`;
  return gid ? `${base}&gid=${gid}` : base;
}

/** True when the text looks like an HTML error/login page rather than CSV/TSV. */
function looksLikeHtml(text) {
  return /^\s*(?:<!doctype html|<html[\s>])/i.test(String(text || '').slice(0, 400));
}

function detectDelimiter(text) {
  const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/).filter((line) => line.trim()).slice(0, 5);
  const count = { '\t': 0, ',': 0, ';': 0, '|': 0 };
  for (const line of lines) {
    let inQuotes = false;
    for (const ch of line) {
      if (ch === '"') inQuotes = !inQuotes;
      else if (!inQuotes && count[ch] !== undefined) count[ch] += 1;
    }
  }
  let best = ',';
  let max = 0;
  for (const [delimiter, total] of Object.entries(count)) {
    if (total > max) {
      best = delimiter;
      max = total;
    }
  }
  return best;
}

/** RFC-4180-style CSV/TSV parser (quoted fields, escaped quotes, CRLF). */
export function parseDelimited(text) {
  const clean = String(text || '').replace(/^\uFEFF/, '');
  if (!clean.trim()) return [];
  const delimiter = detectDelimiter(clean);
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      continue;
    }
    if (ch === delimiter) {
      row.push(field);
      field = '';
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && clean[i + 1] === '\n') i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      continue;
    }
    field += ch;
  }
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/** Read every sheet of an Excel workbook into arrays of rows. */
export function parseWorkbookTables(buffer) {
  const workbook = XLSX.read(buffer, { type: 'buffer' });
  const tables = [];
  for (const sheetName of (workbook.SheetNames || []).slice(0, 8)) {
    const sheet = workbook.Sheets[sheetName];
    if (!sheet) continue;
    const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '', raw: false, blankrows: false });
    if (Array.isArray(rows) && rows.length) tables.push({ sheetName, rows });
  }
  return tables;
}

function cellText(row, col) {
  if (!Array.isArray(row) || col === undefined) return '';
  const value = row[col];
  if (value === undefined || value === null) return '';
  return String(value).trim();
}

/**
 * Turn table rows into company candidates. Supports headed sheets (aliases
 * above) and headed-less lists (first column name, any URL columns detected by
 * their content).
 */
export function candidatesFromRows(rows, { sheetName = '' } = {}) {
  const cleanRows = (Array.isArray(rows) ? rows : []).map((row) => (Array.isArray(row) ? row.map((cell) => String(cell ?? '').trim()) : [String(row ?? '').trim()]));
  const header = findHeader(cleanRows);
  const dataStart = header ? header.index + 1 : 0;
  const candidates = [];
  const skipped = [];
  const byKey = new Map();
  let duplicates = 0;

  for (let index = dataStart; index < cleanRows.length; index += 1) {
    const row = cleanRows[index];
    if (!row.some((cell) => cell)) continue;
    const rowNumber = index + 1;
    let name = '';
    let website = '';
    let career = '';
    let location = '';

    if (header) {
      name = cleanOneLine(cellText(row, header.columns.name), 120);
      website = firstUrl(cellText(row, header.columns.website));
      career = firstUrl(cellText(row, header.columns.career));
      location = cleanOneLine(cellText(row, header.columns.location), 80);
      // A career URL in the website column (very common) is moved to career.
      if (website && !career) {
        if (/\/(?:careers?|jobs?|join-us|work-with-us|openings|vacanc)/i.test(website)) {
          career = website;
        }
      }
    } else {
      const nonEmpty = row.map((cell) => cellText([cell], 0)).filter(Boolean);
      name = cleanOneLine(nonEmpty[0] || '', 120);
      for (const cell of nonEmpty.slice(1)) {
        const url = firstUrl(cell);
        if (!url) continue;
        if (!career && /\/(?:careers?|jobs?|apply|openings)/i.test(cell)) career = url;
        else if (!website) website = url;
      }
    }

    if (isJunkName(name)) {
      if (name) skipped.push({ row: rowNumber, sheet: sheetName, value: name.slice(0, 80), reason: 'not-a-company-name' });
      continue;
    }
    if (/^https?:\/\//i.test(name)) {
      // Headerless rows where the first cell is only a URL: use the domain label.
      skipped.push({ row: rowNumber, sheet: sheetName, value: name.slice(0, 80), reason: 'missing-company-name' });
      continue;
    }

    // Website-looking career URLs on known ATS hosts belong in careerPageUrl.
    if (website && !career && /\/(?:careers?|jobs?|apply|openings)/i.test(new URL(website).pathname + '/')) {
      career = website;
    }
    const candidate = {
      companyName: name,
      officialWebsite: website,
      officialDomain: website ? registrableDomain(website) : '',
      careerPageUrl: career,
      location,
      sheetName,
      rowNumber,
    };
    if (candidate.officialDomain && isIgnoredSiteDomain(candidate.officialDomain)) candidate.officialDomain = '';
    if (!candidate.officialDomain && career) {
      const careerDomain = registrableDomain(career);
      if (careerDomain && !isIgnoredSiteDomain(careerDomain)) candidate.officialDomain = careerDomain;
    }

    const key = normalizeKey(name);
    const existing = byKey.get(key);
    if (existing) {
      duplicates += 1;
      if (!existing.careerPageUrl && candidate.careerPageUrl) existing.careerPageUrl = candidate.careerPageUrl;
      if (!existing.officialWebsite && candidate.officialWebsite) existing.officialWebsite = candidate.officialWebsite;
      if (!existing.officialDomain && candidate.officialDomain) existing.officialDomain = candidate.officialDomain;
      continue;
    }
    byKey.set(key, candidate);
    candidates.push(candidate);
  }

  return { candidates, skipped, duplicates, headerRow: header ? header.index + 1 : 0, columns: header ? header.columns : null };
}

export function candidatesFromTables(tables) {
  const candidates = [];
  const skipped = [];
  const byKey = new Map();
  let duplicates = 0;
  let headerRow = 0;
  let columns = null;
  for (const table of tables) {
    const parsed = candidatesFromRows(table.rows, { sheetName: table.sheetName || '' });
    if (!headerRow && parsed.headerRow) {
      headerRow = parsed.headerRow;
      columns = parsed.columns;
    }
    skipped.push(...parsed.skipped);
    duplicates += parsed.duplicates;
    for (const candidate of parsed.candidates) {
      const key = normalizeKey(candidate.companyName);
      const existing = byKey.get(key);
      if (existing) {
        duplicates += 1;
        if (!existing.careerPageUrl && candidate.careerPageUrl) existing.careerPageUrl = candidate.careerPageUrl;
        if (!existing.officialWebsite && candidate.officialWebsite) existing.officialWebsite = candidate.officialWebsite;
        if (!existing.officialDomain && candidate.officialDomain) existing.officialDomain = candidate.officialDomain;
        continue;
      }
      byKey.set(key, candidate);
      candidates.push(candidate);
    }
  }
  return { candidates, skipped, duplicates, headerRow, columns };
}

/**
 * Import candidates into the company registry.
 *
 * `verify: true` fetches each career URL through the shared HTTP layer and
 * only marks it VERIFIED when the page reads like a career listing. Bounded by
 * `verifyLimit` so a large sheet cannot hammer third-party sites.
 */
export async function importCompanyCandidates(candidates, {
  verify = true,
  limit = 200,
  verifyLimit = 60,
  concurrency = 3,
  fetchImpl = fetch,
  verifyImpl = verifyCareerPortalUrl,
  dryRun = false,
  now = new Date(),
} = {}) {
  const list = Array.isArray(candidates) ? candidates : [];
  const maxCandidates = Math.max(1, Math.min(1000, Number(limit) || 200));
  const maxVerify = Math.max(0, Math.min(maxCandidates, Number(verifyLimit) || 60));
  const selected = list.slice(0, maxCandidates);
  const registry = readRegistry();
  const nowIso = new Date(now).toISOString();

  let verifyCounter = 0;
  let updated = 0;
  let imported = 0;
  let verified = 0;
  let unverified = 0;
  let verifyAttempted = 0;
  const errors = [];

  const outcome = await mapWithConcurrency(selected, Math.max(1, Math.min(5, Number(concurrency) || 3)), async (candidate) => {
    try {
      const companyName = cleanOneLine(candidate.companyName || '', 140);
      if (!companyName) return { skipped: 'missing-company-name' };
      let verificationStatus = 'DISCOVERED';
      let careerPageUrl = String(candidate.careerPageUrl || '').trim();
      let atsProvider = '';
      let atsIdentifier = '';
      let notes = candidate.notes || '';
      let lastCheckedAt = '';

      if (verify && careerPageUrl) {
        if (verifyCounter < maxVerify) {
          verifyCounter += 1;
          verifyAttempted += 1;
          const check = await verifyImpl(careerPageUrl, { fetchImpl });
          if (check.ok) {
            verificationStatus = 'VERIFIED';
            careerPageUrl = check.finalUrl || careerPageUrl;
            atsProvider = check.atsProvider || '';
            atsIdentifier = check.atsIdentifier || '';
            lastCheckedAt = nowIso;
          } else {
            notes = `Import verify: ${check.error || 'page did not read like a career listing'}`.slice(0, 400);
          }
        } else {
          notes = 'Import verify skipped: verify limit reached — click Re-verify later.'.slice(0, 400);
        }
      } else if (verify && !careerPageUrl) {
        notes = (notes ? `${notes} ` : '') + 'No career URL in sheet — add one and verify.';
      }

      const domain = candidate.officialDomain || registrableDomain(candidate.officialWebsite || '') || '';
      const companyId = companyIdFor(companyName, domain && !isIgnoredSiteDomain(domain) ? domain : '');
      const existing = findCompany(registry, { companyId, domain: domain && !isIgnoredSiteDomain(domain) ? domain : '', name: companyName });
      if (existing?.verificationStatus === 'VERIFIED' && verificationStatus !== 'VERIFIED') {
        // Importing a sheet without (re-)verification must not downgrade a
        // portal that was already verified — unless the sheet supplied a
        // different career URL that failed.
        const sameOrNoUrl = !careerPageUrl || existing.careerPageUrl === careerPageUrl;
        if (sameOrNoUrl) verificationStatus = 'VERIFIED';
      }

      const record = upsertCompany(registry, {
        companyId: existing?.companyId || companyId,
        companyName,
        officialDomain: candidate.officialDomain || '',
        officialWebsite: candidate.officialWebsite || '',
        careerPageUrl,
        atsProvider,
        atsIdentifier,
        sourceType: atsProvider ? 'ats' : 'custom',
        discoveryMethod: 'sheet-import',
        verificationStatus,
        status: verificationStatus === 'VERIFIED' ? 'active' : 'pending',
        enabled: true,
        lastCheckedAt,
        lastSuccessfulRun: existing?.lastSuccessfulRun || '',
        forceVerificationStatus: true,
        notes: cleanOneLine(notes, 400),
      }, { now });
      if (!record) return { skipped: 'not-saved' };
      return {
        existing: Boolean(existing),
        company: {
          companyId: record.companyId,
          companyName: record.companyName,
          verificationStatus: record.verificationStatus,
          careerPageUrl: record.careerPageUrl,
          atsProvider: record.atsProvider || '',
          atsIdentifier: record.atsIdentifier || '',
          source: candidate.sheetName ? `${candidate.sheetName}!${candidate.rowNumber}` : `row ${candidate.rowNumber || ''}`.trim(),
        },
      };
    } catch (error) {
      return { error: { companyName: String(candidate?.companyName || '').slice(0, 120), row: candidate?.rowNumber || 0, message: String(error?.message || error).slice(0, 200) } };
    }
  });

  const companies = [];
  for (const outcomeItem of outcome || []) {
    if (!outcomeItem) continue;
    if (!outcomeItem.ok) {
      errors.push({ companyName: '', row: 0, message: String(outcomeItem.error || 'import failed').slice(0, 200) });
      continue;
    }
    const item = outcomeItem.value || {};
    if (item.skipped) continue;
    if (item.error) {
      errors.push(item.error);
      continue;
    }
    if (!item.company) continue;
    if (item.existing) updated += 1;
    else imported += 1;
    if (item.company.verificationStatus === 'VERIFIED') verified += 1;
    else unverified += 1;
    companies.push(item.company);
  }

  if (!dryRun) {
    // Registry is read before verification (which awaits network); re-read is
    // unnecessary here because this process holds the in-memory object and
    // writes atomically at the end.
    writeRegistry(registry);
  }

  return {
    ok: true,
    dryRun,
    total: list.length,
    processed: selected.length,
    notProcessed: Math.max(0, list.length - selected.length),
    imported,
    updated,
    verified,
    unverified,
    verifyRequested: Boolean(verify),
    verifyAttempted,
    verifySkipped: verify ? Math.max(0, selected.filter((candidate) => candidate.careerPageUrl).length - verifyAttempted) : 0,
    companies,
    errors,
  };
}

/**
 * Full import entry point from any supported source. Resolves tables first
 * (Google Sheet download, workbook, pasted text or pre-split rows), parses
 * rows into candidates, then imports them.
 */
export async function importCompaniesFromSource({
  googleSheetUrl = '',
  text = '',
  buffer = null,
  rows = null,
  fileName = '',
  verify = true,
  limit = 200,
  verifyLimit = 60,
  concurrency = 3,
  fetchImpl = fetch,
  verifyImpl = verifyCareerPortalUrl,
  dryRun = false,
  now = new Date(),
} = {}) {
  let tables = [];
  let source = 'text';
  let pastedText = String(text || '');

  if (buffer) {
    const raw = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    const isZip = raw[0] === 0x50 && raw[1] === 0x4b; // .xlsx
    const isCfb = raw[0] === 0xd0 && raw[1] === 0xcf && raw[2] === 0x11 && raw[3] === 0xe0; // legacy .xls
    const looksWorkbook = isZip || isCfb || /\.(xlsx|xls)$/i.test(String(fileName || ''));
    if (looksWorkbook) {
      source = 'workbook';
      try {
        tables = parseWorkbookTables(raw);
      } catch (error) {
        return { ok: false, error: `Could not read ${fileName || 'the spreadsheet'}: ${error?.message || error}` };
      }
    } else {
      source = 'text';
      const decoded = raw.toString('utf8').replace(/^\uFEFF/, '');
      if (looksLikeHtml(decoded)) {
        return { ok: false, error: 'The uploaded file looks like a web page, not a CSV/Excel company list.' };
      }
      tables = [{ sheetName: fileName || 'Uploaded file', rows: parseDelimited(decoded) }];
    }
  } else if (Array.isArray(rows) && rows.length) {
    source = 'rows';
    tables = [{ sheetName: fileName || 'rows', rows }];
  } else if (String(googleSheetUrl || '').trim()) {
    source = 'google-sheet';
    const exportUrl = googleSheetExportUrl(googleSheetUrl);
    if (!exportUrl) return { ok: false, error: 'That is not a Google Sheets link. Paste a https://docs.google.com/spreadsheets/d/… link, or upload the sheet as Excel/CSV.' };
    const response = await fetchText(exportUrl, {
      fetchImpl,
      skipRobots: true,
      retries: 0,
      timeoutMs: 25000,
      headers: { accept: 'text/csv,text/plain,*/*' },
    });
    if (!response.ok) {
      return { ok: false, error: `Could not download the Google Sheet (${response.error || `HTTP ${response.status}`}). Make sure sharing is set to “Anyone with the link → Viewer”.` };
    }
    if (looksLikeHtml(response.body)) {
      return { ok: false, error: 'The Google Sheet is not public. In Google Sheets use Share → Anyone with the link → Viewer, or download it as .xlsx/.csv and upload it here.' };
    }
    tables = [{ sheetName: 'Google Sheet', rows: parseDelimited(response.body) }];
  } else if (pastedText.trim()) {
    source = 'text';
    tables = [{ sheetName: fileName || 'Pasted rows', rows: parseDelimited(pastedText) }];
  } else {
    return { ok: false, error: 'Provide a Google Sheet link, upload an Excel/CSV file, or paste rows.' };
  }

  const parsed = candidatesFromTables(tables);
  if (!parsed.candidates.length) {
    return {
      ok: false,
      error: 'No usable company rows found. The first row should be headers like: Company | Website | Career page URL.',
      source,
      skipped: parsed.skipped.slice(0, 25),
    };
  }

  const result = await importCompanyCandidates(parsed.candidates, {
    verify,
    limit,
    verifyLimit,
    concurrency,
    fetchImpl,
    verifyImpl,
    dryRun,
    now,
  });

  return {
    ...result,
    source,
    googleSheetUrl: source === 'google-sheet' ? String(googleSheetUrl).trim() : '',
    fileName: fileName || '',
    headerRow: parsed.headerRow,
    candidatesFound: parsed.candidates.length,
    duplicateRows: parsed.duplicates,
    skippedRows: parsed.skipped.slice(0, 25),
    skippedRowCount: parsed.skipped.length,
  };
}
