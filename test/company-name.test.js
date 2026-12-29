import test from 'node:test';
import assert from 'node:assert/strict';
import { companyPageNameCheck } from '../lib/company-name.js';

test('a product page of the same company is not taken for the main company page', () => {
  const check = companyPageNameCheck('Zycus-iContract', ['Zycus']);
  assert.equal(check.ok, false);
  assert.equal(check.subBrand, true);
});

test('the main company page name matches exactly', () => {
  const check = companyPageNameCheck('Zycus', ['Zycus']);
  assert.equal(check.ok, true);
  assert.equal(check.exact, true);
  assert.equal(check.subBrand, false);
});

test('legal suffixes, page labels and locations are not branch pages', () => {
  assert.equal(companyPageNameCheck('Harman International', ['Harman']).exact, true);
  assert.equal(companyPageNameCheck('Zycus Careers', ['Zycus']).ok, true);
  assert.equal(companyPageNameCheck('L&T Technology Services Limited', ['L&T Technology Services']).exact, true);
  assert.equal(companyPageNameCheck('Stackular', ['Stackular Hyderabad']).ok, true);
});

test('the company initials in brackets are allowed', () => {
  const check = companyPageNameCheck('Amazon Web Services (AWS)', ['Amazon Web Services']);
  assert.equal(check.ok, true);
  assert.equal(check.subBrand, false);
});

test('a branch page is flagged but a parent page is accepted', () => {
  assert.equal(companyPageNameCheck('Google DeepMind', ['Google']).subBrand, true);
  assert.equal(companyPageNameCheck('Google', ['Google DeepMind']).ok, true);
});

test('a different company is a plain name mismatch', () => {
  const check = companyPageNameCheck('Infosys', ['Zycus']);
  assert.equal(check.ok, false);
  assert.equal(check.subBrand, false);
  assert.equal(check.reason, 'name mismatch');
});
