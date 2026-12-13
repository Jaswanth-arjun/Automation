import crypto from 'crypto';

/**
 * Shared employee directory rules.
 *
 * One row per human email address. The serial number (sno) is assigned once,
 * never renumbered and never reused, so "how many employees" is exactly the
 * number of distinct email ids — locally, in production, and for every user.
 * Keeping this pure makes the dedupe rules verifiable without starting the
 * server.
 */

export function normalizeCompany(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

// Words that say nothing about which company this is. A stored row whose
// company is only "Company" or "India" must never match every job that happens
// to contain that word, or a referral mail reaches the wrong people.
const GENERIC_COMPANY = new Set([
  'company', 'india', 'gmail', 'yahoo', 'hotmail', 'outlook', 'rediffmail',
  'inc', 'llc', 'ltd', 'limited', 'pvt', 'private', 'corp', 'corporation',
  'solutions', 'services', 'technologies', 'technology', 'software', 'systems',
  'group', 'admin', 'careers', 'jobs', 'hr', 'the', 'it',
]);

export function companiesMatch(a, b) {
  const x = normalizeCompany(a);
  const y = normalizeCompany(b);
  if (!x || !y) return false;
  if (x === y) return true;
  // "IBM" still matches "IBM India"; the shorter name carries the identity.
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  if (short.length < 3) return false;
  if (GENERIC_COMPANY.has(short)) return false;
  // A company name normally leads the longer one ("Deloitte Gurugram"). A
  // three-letter name like "zte" must not be found inside an unrelated word.
  if (long.startsWith(short)) return true;
  return short.length >= 4 && long.includes(short);
}

export function normalizeEmployeeEmail(value) {
  return String(value || '').trim().toLowerCase();
}

export function nextEmployeeSno(list) {
  return (Array.isArray(list) ? list : [])
    .reduce((max, row) => Math.max(max, Number(row?.sno) || 0), 0) + 1;
}

export function assignMissingEmployeeSnos(list) {
  const rows = Array.isArray(list) ? list : [];
  const missing = rows.filter((row) => !(Number(row?.sno) > 0));
  if (!missing.length) return false;
  let next = nextEmployeeSno(rows);
  // Oldest contacts keep the lowest numbers, so the order stays stable.
  missing
    .map((row) => ({ row, at: Date.parse(row?.createdAt || '') || 0 }))
    .sort((a, b) => a.at - b.at)
    .forEach(({ row }) => { row.sno = next; next += 1; });
  return true;
}

// The company an outreach contact belongs to. Discovery is run for one company,
// so a contact's own name/domain must never replace it: an email that arrives
// without a company (or with only "agoda.com") is stored under the company the
// user actually applied to, which is how it is found again later.
export function resolveContactCompany(contact, fallback = '') {
  const requested = String(fallback || '').trim();
  if (requested) return requested;
  const fromContact = String(contact?.company || '').trim();
  const isDomain = (value) => /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(value);
  if (fromContact && !isDomain(fromContact)) return fromContact;
  const domain = String(contact?.email || '').split('@')[1] || fromContact;
  const label = domain.split('.').slice(-2, -1)[0] || '';
  return label ? label.charAt(0).toUpperCase() + label.slice(1) : '';
}

export const CONTACT_REFRESH_MS = 24 * 60 * 60 * 1000;

/**
 * Whether the external sources (Hunter.io etc.) should be asked for a company.
 *
 * The directory is shared across every applicant, so this rule is the credit
 * guard: once the sources have been queried for a company and we have rows to
 * show, nobody triggers another paid lookup. A company that only has admin /
 * seeded rows but was never looked up still gets its one-time merge on the
 * first application.
 */
export function companyNeedsDiscovery({
  company,
  hasContacts = false,
  lastDiscoveredAt = 0,
  force = false,
  now = Date.now(),
  refreshMs = CONTACT_REFRESH_MS,
} = {}) {
  if (!normalizeCompany(company)) return false;
  if (force) return true;
  const last = Number(lastDiscoveredAt) || 0;
  // Sources already asked for this company and the directory has rows: serve
  // the cache, never spend another credit.
  if (last && hasContacts) return false;
  // Nothing stored yet: retry the sources after the refresh window, since the
  // previous run may have failed or run out of credits.
  if (!hasContacts) return !last || (now - last) > refreshMs;
  // Contacts exist from the admin/seed directory but the external sources were
  // never asked for this company: the first applicant triggers the merge.
  return true;
}

export function employeeMatchesCompany(row, company) {
  if (!row || !company) return false;
  if (companiesMatch(row.company, company)) return true;
  return Array.isArray(row.companies) && row.companies.some((alias) => companiesMatch(alias, company));
}

/**
 * Merge contacts into the shared directory without ever storing an email twice.
 * A contact already present is enriched (name/role/company/details, extra
 * company aliases) instead of duplicated.
 */
export function mergeEmployeeRecords(existing, incoming, source) {
  const list = Array.isArray(existing) ? existing : [];
  const byEmail = new Map();
  for (const row of list) {
    const key = normalizeEmployeeEmail(row?.email);
    if (key && !byEmail.has(key)) byEmail.set(key, row);
  }
  let next = nextEmployeeSno(list);
  const usedSnos = new Set(list.map((row) => Number(row?.sno)).filter((n) => n > 0));
  const saved = [];
  let merged = 0;
  for (const rec of (Array.isArray(incoming) ? incoming : [])) {
    const email = normalizeEmployeeEmail(rec?.email);
    if (!email || !email.includes('@')) continue;
    const company = String(rec.company || '').trim();
    const extraCompanies = (Array.isArray(rec.companyAliases) ? rec.companyAliases : [])
      .map((value) => String(value || '').trim())
      .filter((value) => value && !companiesMatch(value, company));
    const current = byEmail.get(email);
    if (current) {
      let touched = false;
      if (!current.name && rec.name) { current.name = String(rec.name).trim(); touched = true; }
      if (!current.role && rec.role) { current.role = String(rec.role).trim(); touched = true; }
      if (!current.company && company) { current.company = company; touched = true; }
      if (!current.details && rec.details) { current.details = String(rec.details).trim(); touched = true; }
      for (const name of [company, ...extraCompanies].filter(Boolean)) {
        const aliases = Array.isArray(current.companies) ? current.companies : [];
        if (!aliases.some((alias) => companiesMatch(alias, name))) {
          current.companies = [...aliases, name];
          touched = true;
        }
      }
      if (touched) merged += 1;
      continue;
    }
    // A sno carried over from another environment is kept when it is still
    // free, so the same employee keeps the same number locally and in
    // production; otherwise the next unused number is assigned.
    const wanted = Number(rec.sno) || 0;
    const sno = wanted > 0 && !usedSnos.has(wanted) ? wanted : next;
    if (sno >= next) next = sno + 1;
    usedSnos.add(sno);
    const row = {
      id: crypto.randomUUID(),
      sno,
      name: String(rec.name || email.split('@')[0].replace(/[._]/g, ' ')).trim(),
      company,
      role: String(rec.role || '').trim(),
      email,
      details: String(rec.details || '').trim(),
      source,
      companies: [company, ...extraCompanies].filter(Boolean),
      createdAt: new Date().toISOString(),
    };
    list.unshift(row);
    byEmail.set(email, row);
    saved.push(row);
  }
  return { list, saved, added: saved.length, merged };
}
