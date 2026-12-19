import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import XLSX from 'xlsx';

/* ------------------------------------------------------------------ */
/* Isolated runtime                                                    */
/* ------------------------------------------------------------------ */

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hamzooh-company-import-'));
const feedDir = path.join(tmpRoot, 'job-feed');

Object.assign(process.env, {
  JOB_FEED_DIR: feedDir,
  JOBS_FILE: path.join(tmpRoot, 'jobs.json'),
  JOB_SOURCES_FILE: path.join(tmpRoot, 'job-sources.json'),
  EMPLOYEES_FILE: path.join(tmpRoot, 'employees.json'),
  ADMIN_API_KEY: 'test-admin-key',
  JOB_HOST_DELAY_MS: '0',
});
delete process.env.ADMIN_DEV_BYPASS;
for (const key of [
  'BRAVE_SEARCH_API_KEY', 'BRAVE_API_KEY', 'SERPAPI_KEY', 'SERPAPI_API_KEY',
  'BING_SEARCH_API_KEY', 'BING_SEARCH_V7_SUBSCRIPTION_KEY', 'BING_API_KEY',
  'TAVILY_API_KEY', 'EXA_API_KEY', 'GOOGLE_CSE_API_KEY', 'GOOGLE_SEARCH_API_KEY',
  'GOOGLE_CSE_CX', 'GOOGLE_SEARCH_CX',
]) delete process.env[key];

const importer = await import('../lib/job-feed/company-import.js');
const registryMod = await import('../lib/job-feed/company-registry.js');
const http = await import('../lib/job-feed/http.js');
const routes = await import('../lib/job-automation-routes.js');

function resetRuntime() {
  fs.rmSync(feedDir, { recursive: true, force: true });
  fs.mkdirSync(feedDir, { recursive: true });
  http.resetHostState();
}

function mockResponse({ status = 200, body = '', url = '', contentType = 'text/csv' } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    url,
    headers: { get: (name) => String(name).toLowerCase() === 'content-type' ? contentType : '' },
    text: async () => body,
    json: async () => JSON.parse(body),
  };
}

function buildWorkbookBuffer(rows) {
  const workbook = XLSX.utils.book_new();
  const sheet = XLSX.utils.aoa_to_sheet(rows);
  XLSX.utils.book_append_sheet(workbook, sheet, 'Companies');
  return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
}

/* ------------------------------------------------------------------ */
/* Google Sheet URL + delimited parsing                                */
/* ------------------------------------------------------------------ */

test('googleSheetExportUrl converts share/edit links and keeps the gid', () => {
  assert.equal(
    importer.googleSheetExportUrl('https://docs.google.com/spreadsheets/d/1AbC_def-123/edit#gid=456'),
    'https://docs.google.com/spreadsheets/d/1AbC_def-123/export?format=csv&gid=456',
  );
  assert.equal(
    importer.googleSheetExportUrl('https://docs.google.com/spreadsheets/d/1AbC_def-123/edit?usp=sharing'),
    'https://docs.google.com/spreadsheets/d/1AbC_def-123/export?format=csv',
  );
  assert.equal(
    importer.googleSheetExportUrl('docs.google.com/spreadsheets/u/0/d/abc123/edit?gid=0#gid=0'),
    'https://docs.google.com/spreadsheets/d/abc123/export?format=csv&gid=0',
  );
  assert.equal(importer.googleSheetExportUrl('https://example.com/sheet'), '');
  assert.equal(importer.googleSheetExportUrl('https://docs.google.com/document/d/abc/edit'), '');
  assert.equal(importer.googleSheetExportUrl(''), '');
});

test('parseDelimited handles quoted fields, escaped quotes, CRLF and TSV', () => {
  const csv = 'Company,Website,Note\r\n"Acme, Inc",https://acme.com,"He said ""hi"""\r\nBeta,,plain\r\n';
  assert.deepEqual(importer.parseDelimited(csv), [
    ['Company', 'Website', 'Note'],
    ['Acme, Inc', 'https://acme.com', 'He said "hi"'],
    ['Beta', '', 'plain'],
  ]);
  const tsv = 'Company\tWebsite\nAcme\thttps://acme.com\n';
  assert.deepEqual(importer.parseDelimited(tsv), [
    ['Company', 'Website'],
    ['Acme', 'https://acme.com'],
  ]);
});

/* ------------------------------------------------------------------ */
/* Row -> candidate extraction                                         */
/* ------------------------------------------------------------------ */

test('candidatesFromRows reads aliased headers, skips junk, merges duplicates and finds URLs', () => {
  const rows = [
    ['S.No', 'Startup Name', 'Official Website', 'Careers URL', 'Location'],
    ['1', 'Acme India', 'https://acme.com', 'https://apply.workable.com/acme/', 'Bengaluru'],
    ['2', 'Beta Labs', 'https://betalabs.io', '', 'Remote'],
    ['3', 'Acme India', '', '', ''],
    ['4', 'Company', '', '', ''],
    ['5', 'N/A', '', '', ''],
    ['6', 'Gamma Tech', '', 'https://gammatech.com/jobs', 'Pune'],
    ['7', 'Delta Corp', 'delta.com/careers', '', ''],
  ];
  const parsed = importer.candidatesFromRows(rows, { sheetName: 'Sheet1' });
  assert.equal(parsed.headerRow, 1);
  assert.equal(parsed.candidates.length, 4);
  assert.equal(parsed.duplicates, 1);
  assert.equal(parsed.skipped.length, 2);

  const acme = parsed.candidates.find((c) => c.companyName === 'Acme India');
  assert.equal(acme.careerPageUrl, 'https://apply.workable.com/acme/');
  assert.equal(acme.officialDomain, 'acme.com');

  const beta = parsed.candidates.find((c) => c.companyName === 'Beta Labs');
  assert.equal(beta.careerPageUrl, '');
  assert.equal(beta.officialDomain, 'betalabs.io');

  const gamma = parsed.candidates.find((c) => c.companyName === 'Gamma Tech');
  assert.equal(gamma.careerPageUrl, 'https://gammatech.com/jobs');
  assert.equal(gamma.officialDomain, 'gammatech.com');

  // A career link pasted into the website column becomes careerPageUrl.
  const delta = parsed.candidates.find((c) => c.companyName === 'Delta Corp');
  assert.match(delta.careerPageUrl, /^https:\/\/delta\.com\/careers\/?$/);
});

test('candidatesFromRows supports headerless name lists and rejects URL-only rows', () => {
  const parsed = importer.candidatesFromRows([
    ['Epsilon Systems', 'https://epsilon.com'],
    ['Zeta Labs'],
    ['https://only-url.com'],
    [''],
  ]);
  assert.equal(parsed.headerRow, 0);
  assert.deepEqual(parsed.candidates.map((c) => c.companyName), ['Epsilon Systems', 'Zeta Labs']);
  assert.equal(parsed.candidates[0].officialWebsite, 'https://epsilon.com/');
  assert.equal(parsed.skipped.length, 1);
  assert.equal(parsed.skipped[0].reason, 'missing-company-name');
});

test('parseWorkbookTables reads every sheet of an xlsx workbook', () => {
  const buffer = buildWorkbookBuffer([
    ['Company', 'Website', 'Career page URL'],
    ['Nova Fintech', 'https://novafintech.com', 'https://apply.workable.com/nova/'],
    ['Orbit AI', 'https://orbitai.io', ''],
  ]);
  const tables = importer.parseWorkbookTables(buffer);
  assert.equal(tables.length, 1);
  assert.equal(tables[0].sheetName, 'Companies');
  assert.equal(tables[0].rows.length, 3);
  const parsed = importer.candidatesFromTables(tables);
  assert.deepEqual(parsed.candidates.map((c) => c.companyName), ['Nova Fintech', 'Orbit AI']);
});

/* ------------------------------------------------------------------ */
/* Verification + registry persistence                                 */
/* ------------------------------------------------------------------ */

test('importCompanyCandidates verifies bounded URLs, never fabricates status and keeps VERIFIED on re-import', async () => {
  resetRuntime();
  const candidates = [
    { companyName: 'Acme India', officialWebsite: 'https://acme.com', officialDomain: 'acme.com', careerPageUrl: 'https://apply.workable.com/acme/', rowNumber: 2 },
    { companyName: 'Beta Labs', officialWebsite: 'https://betalabs.io', officialDomain: 'betalabs.io', careerPageUrl: 'https://betalabs.io/careers', rowNumber: 3 },
    { companyName: 'Gamma Tech', officialWebsite: 'https://gammatech.com', officialDomain: 'gammatech.com', careerPageUrl: '', rowNumber: 4 },
    { companyName: 'Delta Corp', officialWebsite: 'https://delta.com', officialDomain: 'delta.com', careerPageUrl: 'https://delta.com/careers', rowNumber: 5 },
  ];
  const verifyImpl = async (url) => {
    if (url.includes('workable.com')) {
      return { ok: true, finalUrl: url, atsProvider: 'workable', atsIdentifier: 'acme', sourceType: 'ats' };
    }
    if (url.includes('betalabs.io')) return { ok: true, finalUrl: url, atsProvider: '', atsIdentifier: '', sourceType: 'custom' };
    return { ok: false, error: 'page-does-not-look-like-a-career-listing' };
  };

  const first = await importer.importCompanyCandidates(candidates, { verify: true, limit: 10, verifyLimit: 3, verifyImpl });
  assert.equal(first.ok, true);
  assert.equal(first.imported, 4);
  assert.equal(first.updated, 0);
  assert.equal(first.verified, 2);
  assert.equal(first.unverified, 2);
  assert.equal(first.verifyAttempted, 3);

  const saved = registryMod.readRegistry().companies;
  assert.equal(saved.length, 4);
  const acme = saved.find((c) => c.companyName === 'Acme India');
  assert.equal(acme.verificationStatus, 'VERIFIED');
  assert.equal(acme.atsProvider, 'workable');
  assert.equal(acme.atsIdentifier, 'acme');
  assert.equal(acme.sourceType, 'ats');
  const beta = saved.find((c) => c.companyName === 'Beta Labs');
  assert.equal(beta.verificationStatus, 'VERIFIED');
  assert.equal(beta.sourceType, 'custom');
  const gamma = saved.find((c) => c.companyName === 'Gamma Tech');
  assert.equal(gamma.verificationStatus, 'DISCOVERED');
  assert.match(gamma.notes, /No career URL/i);
  const delta = saved.find((c) => c.companyName === 'Delta Corp');
  assert.equal(delta.verificationStatus, 'DISCOVERED');
  assert.match(delta.notes, /Import verify/i);

  // Re-importing without verify must not downgrade already verified portals.
  const second = await importer.importCompanyCandidates(candidates, { verify: false, limit: 10, verifyImpl });
  assert.equal(second.updated, 4);
  assert.equal(second.imported, 0);
  assert.equal(second.verified, 2);
  const after = registryMod.readRegistry().companies;
  assert.equal(after.length, 4);
  assert.equal(after.find((c) => c.companyName === 'Acme India').verificationStatus, 'VERIFIED');
  assert.equal(after.find((c) => c.companyName === 'Beta Labs').verificationStatus, 'VERIFIED');
});

test('importCompanyCandidates honours limit, verifyLimit and dryRun', async () => {
  resetRuntime();
  const candidates = ['One', 'Two', 'Three', 'Four'].map((name, index) => ({
    companyName: `${name} Labs`,
    officialWebsite: `https://${name.toLowerCase()}labs.com`,
    officialDomain: `${name.toLowerCase()}labs.com`,
    careerPageUrl: `https://${name.toLowerCase()}labs.com/careers`,
    rowNumber: index + 2,
  }));
  const verifyImpl = async (url) => ({ ok: true, finalUrl: url, atsProvider: '', atsIdentifier: '' });

  const dry = await importer.importCompanyCandidates(candidates, { verify: true, limit: 2, verifyLimit: 1, verifyImpl, dryRun: true });
  assert.equal(dry.imported, 2);
  assert.equal(dry.processed, 2);
  assert.equal(dry.notProcessed, 2);
  assert.equal(dry.verifyAttempted, 1);
  assert.equal(dry.verifySkipped, 1);
  assert.equal(fs.existsSync(registryMod.companyRegistryPath()), false, 'dry run must not write the registry');
});

/* ------------------------------------------------------------------ */
/* Full source import                                                  */
/* ------------------------------------------------------------------ */

test('importCompaniesFromSource downloads a public Google Sheet as CSV', async () => {
  resetRuntime();
  const seenUrls = [];
  const csv = 'Company,Website,Career page URL\nSheet Co,https://sheetco.com,https://apply.workable.com/sheetco/\n';
  const fetchImpl = async (url) => {
    seenUrls.push(String(url));
    return mockResponse({ body: csv, url: String(url) });
  };
  const result = await importer.importCompaniesFromSource({
    googleSheetUrl: 'https://docs.google.com/spreadsheets/d/SHEET123/edit#gid=0',
    verify: false,
    fetchImpl,
  });
  assert.equal(result.ok, true);
  assert.equal(result.source, 'google-sheet');
  assert.equal(result.imported, 1);
  assert.ok(seenUrls[0].startsWith('https://docs.google.com/spreadsheets/d/SHEET123/export?format=csv&gid=0'));
  const saved = registryMod.readRegistry().companies;
  assert.equal(saved.length, 1);
  assert.equal(saved[0].companyName, 'Sheet Co');
  assert.equal(saved[0].verificationStatus, 'DISCOVERED');
});

test('importCompaniesFromSource explains a private Google Sheet instead of importing it', async () => {
  resetRuntime();
  const fetchImpl = async (url) => mockResponse({
    url: String(url),
    contentType: 'text/html',
    body: '<!DOCTYPE html><html><body>Sign in - Google Accounts</body></html>',
  });
  const result = await importer.importCompaniesFromSource({
    googleSheetUrl: 'https://docs.google.com/spreadsheets/d/PRIVATE123/edit',
    verify: false,
    fetchImpl,
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /not public/i);
  assert.equal(registryMod.readRegistry().companies.length, 0);
});

test('importCompaniesFromSource imports an uploaded Excel workbook and pasted CSV', async () => {
  resetRuntime();
  const buffer = buildWorkbookBuffer([
    ['Company', 'Website', 'Career page URL'],
    ['Workbook Co', 'https://workbookco.com', 'https://apply.workable.com/workbookco/'],
  ]);
  const xlsxResult = await importer.importCompaniesFromSource({ buffer, fileName: 'companies.xlsx', verify: false });
  assert.equal(xlsxResult.ok, true);
  assert.equal(xlsxResult.source, 'workbook');
  assert.equal(xlsxResult.imported, 1);

  const csvResult = await importer.importCompaniesFromSource({
    text: 'Company,Website\nPasted Co,https://pastedco.com\n',
    verify: false,
  });
  assert.equal(csvResult.ok, true);
  assert.equal(csvResult.imported, 1);
  assert.deepEqual(
    registryMod.readRegistry().companies.map((c) => c.companyName).sort(),
    ['Pasted Co', 'Workbook Co'],
  );

  const empty = await importer.importCompaniesFromSource({ text: 'Company,Website\nN/A,\n' });
  assert.equal(empty.ok, false);
  assert.match(empty.error, /No usable company rows/i);
});

/* ------------------------------------------------------------------ */
/* Admin route                                                         */
/* ------------------------------------------------------------------ */

test('admin company import route requires auth and accepts JSON rows and uploaded files', async () => {
  resetRuntime();
  const app = express();
  app.use(express.json({ limit: '15mb' }));
  routes.registerJobAutomationRoutes(app);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const adminHeaders = { 'x-admin-key': 'test-admin-key' };
  try {
    const unauth = await fetch(`${base}/api/admin/job-feed/companies/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Company\nUnauthorized Co\n' }),
    });
    assert.equal(unauth.status, 401);

    const jsonRes = await fetch(`${base}/api/admin/job-feed/companies/import`, {
      method: 'POST',
      headers: { ...adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'Company,Website,Career page URL\nJson Co,https://jsonco.com,https://jsonco.com/careers\n',
        verify: false,
      }),
    });
    assert.equal(jsonRes.status, 200);
    const jsonBody = await jsonRes.json();
    assert.equal(jsonBody.ok, true);
    assert.equal(jsonBody.imported, 1);

    const form = new FormData();
    form.append('file', new Blob(['Company,Website\nUploaded Co,https://uploadedco.com\n'], { type: 'text/csv' }), 'companies.csv');
    form.append('verify', 'false');
    form.append('limit', '50');
    const uploadRes = await fetch(`${base}/api/admin/job-feed/companies/import`, {
      method: 'POST',
      headers: adminHeaders,
      body: form,
    });
    assert.equal(uploadRes.status, 200);
    const uploadBody = await uploadRes.json();
    assert.equal(uploadBody.ok, true);
    assert.equal(uploadBody.source, 'text');
    assert.equal(uploadBody.imported, 1);

    const wrongFile = new FormData();
    wrongFile.append('file', new Blob(['hello'], { type: 'text/plain' }), 'notes.pdf');
    const wrongRes = await fetch(`${base}/api/admin/job-feed/companies/import`, {
      method: 'POST',
      headers: adminHeaders,
      body: wrongFile,
    });
    assert.equal(wrongRes.status, 400);
    const wrongBody = await wrongRes.json();
    assert.equal(wrongBody.ok, false);
    assert.match(wrongBody.error, /Excel|CSV/i);

    const names = registryMod.readRegistry().companies.map((c) => c.companyName).sort();
    assert.deepEqual(names, ['Json Co', 'Uploaded Co']);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
