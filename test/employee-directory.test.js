import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CONTACT_REFRESH_MS,
  companiesMatch,
  companyNeedsDiscovery,
  mergeEmployeeRecords,
} from '../lib/employee-directory.js';
import {
  companyNeedsDiscovery as companyNeedsDiscoveryForStoredContacts,
  parseEmployeesFromText,
} from '../backend/src/modules/jobs/services/employees.js';

const NOW = Date.parse('2026-11-26T12:00:00.000Z');

test('a company with only seeded rows is discovered once for the first applicant', () => {
  assert.equal(companyNeedsDiscovery({
    company: 'Certa',
    hasContacts: true,
    lastDiscoveredAt: 0,
    now: NOW,
  }), true);
});

test('once the sources were asked for a company, stored rows are served for free', () => {
  assert.equal(companyNeedsDiscovery({
    company: 'Certa',
    hasContacts: true,
    lastDiscoveredAt: NOW - 1000,
    now: NOW,
  }), false);

  // Even an old marker must not make us pay Hunter again while rows exist.
  assert.equal(companyNeedsDiscovery({
    company: 'Certa',
    hasContacts: true,
    lastDiscoveredAt: NOW - CONTACT_REFRESH_MS * 10,
    now: NOW,
  }), false);
});

test('a company with no rows retries after the refresh window only', () => {
  assert.equal(companyNeedsDiscovery({
    company: 'NewCo',
    hasContacts: false,
    lastDiscoveredAt: 0,
    now: NOW,
  }), true);

  assert.equal(companyNeedsDiscovery({
    company: 'NewCo',
    hasContacts: false,
    lastDiscoveredAt: NOW - 1000,
    now: NOW,
  }), false);

  assert.equal(companyNeedsDiscovery({
    company: 'NewCo',
    hasContacts: false,
    lastDiscoveredAt: NOW - CONTACT_REFRESH_MS - 1,
    now: NOW,
  }), true);
});

test('an explicit refresh and an empty company name are handled', () => {
  assert.equal(companyNeedsDiscovery({
    company: 'Certa',
    hasContacts: true,
    lastDiscoveredAt: NOW - 1000,
    force: true,
    now: NOW,
  }), true);

  assert.equal(companyNeedsDiscovery({ company: '', hasContacts: true, now: NOW }), false);
});

test('a generic company word never matches a real company', () => {
  // Rows discovered without a company name are stored as "Company"; they must
  // not appear under every job, or the referral mail goes to the wrong people.
  assert.equal(companiesMatch('Company', 'Zetwerk Company'), false);
  assert.equal(companiesMatch('India', 'Infosys India'), false);
  assert.equal(companiesMatch('gmail', 'Zetwerk'), false);

  // A real name still matches its longer form and its exact writing.
  assert.equal(companiesMatch('IBM', 'IBM India'), true);
  assert.equal(companiesMatch('Stackular Hyderabad', 'Stackular'), true);
  assert.equal(companiesMatch('G10X', '_G10X'), true);

  // A short name must not be found inside an unrelated word.
  assert.equal(companiesMatch('zte', 'Zzz Test Company'), false);
  assert.equal(companiesMatch('Getcerta', 'Certa'), true);
});

test('jobs employee service keeps discovery and company matching wired', () => {
  // The service wraps the shared discovery rule under an alias and uses the
  // shared matcher while parsing pasted contact text. Both imports regressed
  // during the jobs modularization, so exercise them through this entry point.
  const unseen = `Unseen Test Company ${Date.now()}`;
  assert.equal(companyNeedsDiscoveryForStoredContacts(unseen, []), true);
  assert.equal(companyNeedsDiscoveryForStoredContacts('', []), false);

  const rows = parseEmployeesFromText('Jane Doe\nRecruiter | Acme Labs | jane@acmelabs.com', 'Acme Labs');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].email, 'jane@acmelabs.com');
  assert.equal(rows[0].company, 'Acme Labs');
  assert.equal(rows[0].name, 'Jane Doe');
  assert.match(rows[0].role, /Recruiter/i);
});

test('merging Hunter results never stores the same email twice', () => {
  const existing = [{
    id: 'seed-1',
    sno: 605,
    name: 'Leena Arora',
    company: 'Certa',
    role: 'Head Of Human Resources',
    email: 'leena@getcerta.com',
    details: 'excel',
    source: 'excel',
    companies: ['Certa'],
  }];

  const hunterRows = [
    { name: 'Leena Arora', company: 'Certa', role: 'HR Head', email: 'LEENA@getcerta.com', details: 'Hunter.io API (Verified)' },
    { name: 'Sam Rao', company: 'Certa', role: 'Recruiter', email: 'sam@getcerta.com', details: 'Hunter.io API (Verified)' },
    { name: 'Sam Duplicate', company: 'Certa', role: 'Recruiter', email: ' sam@getcerta.com ', details: 'Hunter.io API (Verified)' },
  ];

  const result = mergeEmployeeRecords(existing, hunterRows, 'auto-discovery');
  const emails = result.list.map((row) => row.email);

  assert.equal(result.added, 1, 'only the new person is inserted');
  assert.equal(emails.filter((email) => email === 'sam@getcerta.com').length, 1);
  assert.equal(emails.filter((email) => email === 'leena@getcerta.com').length, 1);
  assert.equal(result.list.find((row) => row.email === 'leena@getcerta.com').sno, 605,
    'an existing contact keeps its permanent serial number');
});
