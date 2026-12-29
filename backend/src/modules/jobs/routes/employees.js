/**
 * Employee directory API routes (list, discovery, verification, manual/bulk
 * add, PDF/Excel upload, delete) plus PDF text/link extraction for resumes.
 */
import multer from 'multer';
import { getDocumentProxy } from 'unpdf';
import { hasAdminSession } from '../../../shared/services/admin-access.js';
import { accessForUser, applyContactAccess, resolveUser } from '../../billing/services/entitlements.js';
import { discoverCompanyEmployees, verifyEmailAddress } from '../../../shared/services/email-discovery.js';
import { employeeMatchesCompany, mergeEmployeeRecords, resolveContactCompany } from '../../../shared/services/employee-directory.js';
import {
  LIST_FILE,
  readEmployees,
  writeEmployees,
  companyNeedsDiscovery,
  discoverAndCacheCompanyContacts,
  parseEmployeesFromText,
  pdfToRows,
  pdfToLinks,
  saveEmployeeRecords,
  parseEmployeesFromWorkbook,
} from '../services/employees.js';

const uploadList = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ok = LIST_FILE.test(file.originalname || '');
    cb(ok ? null : Object.assign(new Error('Upload a PDF or Excel file.'), { status: 400 }), ok);
  },
});

// A verified admin session (emailed one-time code) is not a subscription: the
// admin panel must show the real addresses of the shared directory it manages,
// never the blurred rows a free candidate sees. Everything else stays on its
// plan cap.
function contactAccessFor(req) {
  if (hasAdminSession(req)) return { planId: 'admin', unlockedContacts: Infinity };
  return accessForUser(resolveUser(req));
}


export function registerEmployeeRoutes(app) {
    app.get('/api/employees', async (req, res) => {
    const company = String(req.query.company || '').trim();
    const autoDiscover = String(req.query.autoDiscover || 'true').toLowerCase() !== 'false';
    const forceRefresh = ['1', 'true', 'yes'].includes(String(req.query.refresh || '').toLowerCase());
    const all = readEmployees();
    let list = company ? all.filter((e) => employeeMatchesCompany(e, company)) : all;

    // Shared company directory: whatever is already stored is served first (and
    // for free, since it is our own data). The external sources — Hunter.io while
    // credits last, plus the pattern/MX engine — are asked only once per company:
    // for the first applicant, even when admin/seed rows already exist, so that
    // applicant sees Hunter + our directory merged. Every applicant after that is
    // served from the stored directory and no credit is spent.
    if (company && autoDiscover && companyNeedsDiscovery(company, list, forceRefresh)) {
      try {
        console.log(`[Employee Discovery] Refreshing outreach contacts for "${company}"...`);
        await discoverAndCacheCompanyContacts({
          company,
          jobTitle: String(req.query.jobTitle || '').trim(),
        });
        list = readEmployees().filter((e) => employeeMatchesCompany(e, company));
        console.log(`[Employee Discovery] ${list.length} contacts available for "${company}".`);
      } catch (err) {
        console.warn(`[Employee Discovery] Auto-discovery failed for "${company}":`, err.message);
      }
    }

    // Contacts added by hand, from an uploaded company list, or synced from
    // another environment are real people; auto-discovery rows are best guesses.
    // Show the real ones first, so the small unlocked set of a free plan is
    // always the good set, and a referral mail goes to a person we know exists.
    const SOURCE_PRIORITY = { manual: 0, 'sheet-import': 0, excel: 0, pdf: 0, saved: 0, sync: 0 };
    const sourceRank = (row) => (Object.hasOwn(SOURCE_PRIORITY, String(row?.source || '')) ? SOURCE_PRIORITY[row.source] : 1);
    list = [...list].sort((a, b) => sourceRank(a) - sourceRank(b));

    // Free users unlock the first N contacts for this company; the rest are
    // returned blurred. Pro users get everyone, and a verified admin session
    // sees every address. Locked emails never leave the server, and every user
    // sees the same shared, deduped directory.
    const gated = applyContactAccess(list, contactAccessFor(req));
    res.json(gated.contacts);
  });

  // Local (or any environment) -> this environment, without duplicates. The
  // employee sno is kept when it is free, so the same person never becomes a
  // second row after a sync.
  function employeeSyncAuthorized(req) {
    const expected = String(process.env.EMPLOYEE_SYNC_TOKEN || '').trim();
    if (expected) {
      const given = String(req.get('authorization') || '').replace(/^Bearer\s+/i, '').trim();
      return given === expected;
    }
    const ip = String(req.ip || req.socket?.remoteAddress || '');
    return /^(::1|::ffff:127\.0\.0\.1|127\.0\.0\.1)$/.test(ip);
  }

    app.post('/api/employees/sync', (req, res) => {
    if (!employeeSyncAuthorized(req)) {
      return res.status(401).json({ error: 'Set EMPLOYEE_SYNC_TOKEN and send it as a Bearer token to sync contacts.' });
    }
    const incoming = Array.isArray(req.body?.employees) ? req.body.employees : [];
    if (!incoming.length) return res.status(400).json({ error: 'employees[] is required.' });
    const records = incoming.map((row) => ({
      name: String(row?.name || '').trim(),
      company: String(row?.company || '').trim(),
      role: String(row?.role || '').trim(),
      email: String(row?.email || '').trim().toLowerCase(),
      details: String(row?.details || '').trim(),
      sno: Number(row?.sno) || 0,
    })).filter((row) => row.email.includes('@'));
    const result = mergeEmployeeRecords(readEmployees(), records, 'sync');
    if (result.added || result.merged) writeEmployees(result.list);
    const total = result.list.length;
    res.json({
      received: incoming.length,
      imported: result.added,
      enriched: result.merged,
      skipped: Math.max(0, incoming.length - result.added - result.merged),
      total,
      employees: result.saved,
    });
  });

    app.post('/api/employees/discover', async (req, res) => {
    const { company, jobUrl, jobHtml, jobTitle, refresh } = req.body || {};
    if (!company && !jobUrl) {
      return res.status(400).json({ error: 'Company name or job URL is required for discovery.' });
    }
    try {
      const all = readEmployees();
      const targetCompany = String(company || '').trim();
      const existing = targetCompany ? all.filter((e) => employeeMatchesCompany(e, targetCompany)) : [];
      const forceRefresh = ['1', 'true', 'yes'].includes(String(refresh || '').toLowerCase());
      let result = { company: targetCompany, domain: '', mailServerVerified: true, mailProvider: '', contacts: [] };
      if (!targetCompany) {
        // No company name to cache under: discover from the supplied page only.
        result = await discoverCompanyEmployees({
          company: '',
          jobUrl: String(jobUrl || '').trim(),
          jobHtml: String(jobHtml || '').trim(),
          jobTitle: String(jobTitle || '').trim(),
        });
        if (result?.contacts?.length) {
          saveEmployeeRecords(result.contacts.map((c) => ({
            name: c.name,
            company: resolveContactCompany(c, result.company),
            companyAliases: [c.company].filter(Boolean),
            role: c.role,
            email: c.email,
            details: c.source || 'Auto-Discovered',
          })), 'auto-discovery');
        }
      } else if (companyNeedsDiscovery(targetCompany, existing, forceRefresh)) {
        result = await discoverAndCacheCompanyContacts({
          company: targetCompany,
          jobUrl: String(jobUrl || '').trim(),
          jobHtml: String(jobHtml || '').trim(),
          jobTitle: String(jobTitle || '').trim(),
        }) || result;
      }
      const updated = readEmployees().filter((e) => employeeMatchesCompany(e, company || result.company));
      const gated = applyContactAccess(updated, contactAccessFor(req));
      res.json({
        success: true,
        company: company || result.company,
        domain: result.domain,
        mailServerVerified: result.mailServerVerified,
        mailProvider: result.mailProvider,
        contacts: gated.contacts,
        contactAccess: gated.access,
      });
    } catch (err) {
      console.error('[Employee Discovery] Error:', err);
      res.status(500).json({ error: err.message || 'Discovery failed' });
    }
  });

    app.post('/api/employees/verify-email', async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!email || !email.includes('@')) {
      return res.status(400).json({ error: 'Valid email address is required.' });
    }
    try {
      const verdict = await verifyEmailAddress(email, 5000);
      res.json(verdict);
    } catch (err) {
      res.status(500).json({ error: err.message || 'Email verification failed' });
    }
  });

    app.post('/api/employees/bulk', (req, res) => {
    const incoming = Array.isArray(req.body?.employees) ? req.body.employees : [];
    const records = incoming.map((row) => ({
      name: String(row.name || '').trim(),
      company: String(row.company || '').trim(),
      role: String(row.role || '').trim(),
      email: String(row.email || '').trim().toLowerCase(),
      details: String(row.details || '').trim(),
    })).filter((row) => row.email.includes('@'));
    saveEmployeeRecords(records, 'saved');
    res.json({ employees: readEmployees() });
  });

    app.post('/api/employees', (req, res) => {
    const { name, company, role, email, details } = req.body || {};
    // A company contact list usually has only company, person and email. The
    // role is a bonus for personalising the referral mail, not a requirement.
    if (!name || !company || !email) {
      return res.status(400).json({ error: 'name, company, and email are required.' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email).trim())) {
      return res.status(400).json({ error: 'Enter a valid email address.' });
    }
    const saved = saveEmployeeRecords([{
      name: String(name).trim(),
      company: String(company).trim(),
      role: String(role || '').trim(),
      email: String(email).trim().toLowerCase(),
      details: String(details || '').trim(),
    }], 'manual');
    if (!saved.length) return res.status(409).json({ error: 'This employee email is already saved for that company.' });
    res.json({ employee: saved[0] });
  });

    app.post('/api/resume/extract-text', uploadList.single('file'), async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'Upload a resume PDF.' });
    try {
      if (!/\.pdf$/i.test(req.file.originalname || '')) return res.json({ text: '' });
      const pdf = await getDocumentProxy(new Uint8Array(req.file.buffer));
      const text = await pdfToRows(pdf);
      const linkItems = await pdfToLinks(pdf);
      const links = [...new Set(linkItems.map((item) => item.url))];
      res.json({ text: String(text || '').slice(0, 20000), links, linkItems });
    } catch (err) {
      res.status(500).json({ error: err.message || 'Could not read that resume.' });
    }
  });

    app.post('/api/employees/upload-pdf', uploadList.single('file'), async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'Upload a PDF or Excel employee list.' });
    try {
      const fallbackCompany = String(req.body?.company || '').trim();
      const filename = req.file.originalname || '';
      let extracted = [];
      let source = 'pdf';
      if (/\.(xlsx|xls|csv)$/i.test(filename)) {
        source = 'excel';
        extracted = parseEmployeesFromWorkbook(req.file.buffer, fallbackCompany);
      } else {
        const pdf = await getDocumentProxy(new Uint8Array(req.file.buffer));
        const text = await pdfToRows(pdf);
        extracted = parseEmployeesFromText(text, fallbackCompany);
      }
      if (!extracted.length) {
        return res.status(400).json({ error: 'No employee email addresses were found in that file.' });
      }
      const saved = saveEmployeeRecords(extracted, source);
      res.json({
        extracted: extracted.length,
        saved: saved.length,
        employees: saved,
        skipped: extracted.length - saved.length,
      });
    } catch (err) {
      console.error('Employee list extract failed:', err);
      res.status(500).json({ error: 'Could not read that file. Use a PDF or Excel list with name, role, company, and email columns.' });
    }
  });

    app.delete('/api/employees/:id', (req, res) => {
    const all = readEmployees();
    const next = all.filter(e => e.id !== req.params.id);
    if (next.length === all.length) return res.status(404).json({ error: 'Employee not found.' });
    writeEmployees(next);
    res.json({ ok: true });
  });


}
