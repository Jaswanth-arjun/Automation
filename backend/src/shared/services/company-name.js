/**
 * Does a LinkedIn company page name belong to the target company?
 *
 * Besides rejecting a different name ("EDMO" vs "Edmo Tech"), a page must not
 * be a product or branch page of the company: a campaign for "Zycus" must use
 * linkedin.com/company/zycus/, not linkedin.com/company/zycus-icontract/
 * (whose name "Zycus-iContract" still contains the word "Zycus").
 */

// Words that never identify a product/branch page on their own: legal forms,
// page labels and common location words.
const GENERIC_NAME_WORDS = new Set([
  'inc', 'incorporated', 'corp', 'corporation', 'company', 'co', 'limited',
  'ltd', 'llc', 'llp', 'plc', 'pvt', 'private', 'the', 'and', 'of', 'for',
  'in', 'at', 'official', 'careers', 'career', 'jobs', 'job', 'hiring',
  'page', 'pages', 'india', 'global', 'international', 'worldwide', 'group',
  'holdings', 'hq', 'usa', 'uk', 'europe', 'asia', 'apac',
]);

function nameTokens(value) {
  return String(value || '').toLowerCase().replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean);
}

function compactTokens(tokens) {
  return tokens.filter((token) => !GENERIC_NAME_WORDS.has(token)).join(' ');
}

/**
 * Check a shown LinkedIn company page name against the target company names.
 * Returns { ok, subBrand, exact, reason }.
 *   - ok false, subBrand true: a product/branch page of the same company
 *     (e.g. "Zycus-iContract" for "Zycus").
 *   - ok false, subBrand false: a different company.
 */
export function companyPageNameCheck(shownName, expectedNames = []) {
  const shown = String(shownName || '').trim();
  const shownTokens = nameTokens(shown);
  if (!shownTokens.length) {
    return { ok: false, subBrand: false, exact: false, reason: 'company name is not readable on the page' };
  }
  const lists = (Array.isArray(expectedNames) ? expectedNames : [expectedNames])
    .map(nameTokens)
    .filter((tokens) => tokens.length);
  if (!lists.length) return { ok: true, subBrand: false, exact: false, reason: '' };

  const lowerShown = shown.toLowerCase();
  const tokenMatch = lists.some((tokens) => tokens.some((token) => (
    token.length >= 2 && (lowerShown.includes(token) || token.includes(lowerShown))
  )));
  if (!tokenMatch) {
    return { ok: false, subBrand: false, exact: false, reason: 'name mismatch' };
  }

  const shownKey = compactTokens(shownTokens);
  const isExact = lists.some((tokens) => compactTokens(tokens) === shownKey);
  if (isExact) return { ok: true, subBrand: false, exact: true, reason: '' };

  // The page name has extra words. Legal/page/location words are fine, and so
  // are the company's initials ("Amazon Web Services" → "(AWS)"). Any other
  // extra word means this is a product or branch page.
  const acronyms = lists.map((tokens) => tokens.map((token) => token[0]).join(''))
    .filter((acronym) => acronym.length >= 2);
  const expectedSignificant = lists.flatMap((tokens) => tokens
    .filter((token) => token.length >= 3 && !GENERIC_NAME_WORDS.has(token)));
  const extra = shownTokens.filter((token) => {
    if (token.length < 3 || GENERIC_NAME_WORDS.has(token)) return false;
    if (acronyms.includes(token)) return false;
    return !expectedSignificant.some((expected) => (
      expected === token || expected.includes(token) || token.includes(expected)
    ));
  });
  if (extra.length) {
    return {
      ok: false,
      subBrand: true,
      exact: false,
      reason: `it looks like a product or branch page (shows "${shown}")`,
    };
  }
  return { ok: true, subBrand: false, exact: false, reason: '' };
}
