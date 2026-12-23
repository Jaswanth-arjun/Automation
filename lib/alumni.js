/**
 * Same-college alumni step helpers.
 *
 * Stage 1.5 runs only when Stage 1 found no first-degree connections at the
 * target company. It looks for people who currently work at the company and
 * studied at the same college as the candidate, then sends a personalised
 * connection-request note that mentions the shared college.
 *
 * Everything here is pure so the matching/search URL/note rules are easy to
 * test without a LinkedIn session.
 */

const GENERIC_COLLEGE_WORDS = new Set([
  'college', 'university', 'institute', 'institution', 'school', 'academy',
  'campus', 'deemed', 'private', 'autonomous', 'affiliated', 'higher',
  'learning', 'education', 'studies', 'study', 'research', 'technology',
  'technologies', 'technical', 'engineering', 'sciences', 'science', 'arts',
  'commerce', 'management', 'polytechnic', 'of', 'the', 'and', 'for', 'in',
  'at', 'to', 'a', 'an',
]);

const GENERIC_COMPANY_WORDS = new Set([
  'inc', 'incorporated', 'corp', 'corporation', 'company', 'co', 'limited',
  'ltd', 'llc', 'llp', 'plc', 'pvt', 'private', 'group', 'holdings',
  'technologies', 'technology', 'solutions', 'services', 'systems', 'global',
  'international', 'india', 'americas', 'the', 'and', 'of', 'for', 'in',
]);

const GENERIC_NOTE_WORDS = new Set([
  'college', 'university', 'institute', 'institution', 'school', 'academy',
  'campus', 'deemed', 'private', 'autonomous', 'affiliated', 'higher',
  'learning', 'education', 'studies', 'study', 'research', 'of', 'the',
  'and', 'for', 'in', 'at', 'to', 'a', 'an',
]);

function cleanText(value) {
  if (value && typeof value === 'object') {
    return cleanText(value.name || value.institution || value.school || value.title || value.value || '');
  }
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
}

export function normalizeWords(value) {
  return String(value || '').toLowerCase().replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegex(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasWord(haystack, word) {
  if (!haystack || !word) return false;
  return new RegExp(`(^|[^a-z0-9])${escapeRegex(word)}([^a-z0-9]|$)`).test(haystack);
}

/** The candidate's primary college from profile.education or legacy fields. */
export function primaryCollege(profile = {}) {
  const education = Array.isArray(profile?.education) ? profile.education : [];
  for (const item of education) {
    if (!item || typeof item !== 'object') continue;
    const name = cleanText(
      item.institution || item.school || item.college || item.university || item.name,
    );
    if (!name) continue;
    return {
      name,
      degree: cleanText(item.degree || item.degreeRaw || ''),
      branch: cleanText(item.branch || item.field || item.specialization || item.department || ''),
      year: cleanText(item.graduationYear || item.endYear || item.year || item.dates || '')
        || cleanText(profile?.batch || profile?.year || ''),
    };
  }
  for (const key of ['college', 'university', 'school', 'institution']) {
    const name = cleanText(profile?.[key]);
    if (name) {
      return {
        name,
        degree: cleanText(profile?.degree || ''),
        branch: cleanText(profile?.field || profile?.department || profile?.branch || ''),
        year: cleanText(profile?.batch || profile?.year || profile?.graduationYear || ''),
      };
    }
  }
  return {
    name: '',
    degree: cleanText(profile?.degree || ''),
    branch: cleanText(profile?.field || profile?.department || profile?.branch || ''),
    year: cleanText(profile?.batch || profile?.year || profile?.graduationYear || ''),
  };
}

export function normalizeCollegeName(value) {
  return normalizeWords(value);
}

export function collegeTokens(value) {
  const words = normalizeCollegeName(value).split(' ').filter(Boolean);
  // Distinctive words identify the college; generic words ("college",
  // "university", "engineering") alone must never match another institution.
  const distinct = words.filter((word) => word.length >= 3 && !GENERIC_COLLEGE_WORDS.has(word));
  return [...new Set(distinct)];
}

export function collegeAcronym(value) {
  const words = normalizeCollegeName(value).split(' ')
    .filter((word) => word.length >= 2 && !['of', 'the', 'and', 'for', 'in', 'at', 'to', 'a', 'an'].includes(word));
  if (words.length < 2) return '';
  return words.map((word) => word[0]).join('');
}

/** True when a profile's Education text names the candidate's college. */
export function matchesCollege(text, collegeName) {
  const haystack = normalizeCollegeName(text);
  const target = normalizeCollegeName(collegeName);
  if (!haystack || !target) return false;
  if (haystack.includes(target)) return true;

  const acronym = collegeAcronym(collegeName);
  if (acronym.length >= 3 && hasWord(haystack, acronym)) return true;

  const distinctive = collegeTokens(collegeName);
  if (!distinctive.length) {
    return target.split(' ').filter((word) => word.length >= 3).some((word) => hasWord(haystack, word));
  }
  const hits = distinctive.filter((word) => hasWord(haystack, word));
  return hits.length >= Math.min(2, distinctive.length);
}

/** True when a profile's Experience text names the target company. */
export function matchesCompany(text, companyName) {
  const haystack = normalizeWords(text).replace(/\b(incorporated|inc|corporation|corp|company|co|limited|ltd|llc|llp|plc|pvt|private)\b/g, ' ')
    .replace(/\s+/g, ' ').trim();
  const target = normalizeWords(companyName).replace(/\b(incorporated|inc|corporation|corp|company|co|limited|ltd|llc|llp|plc|pvt|private)\b/g, ' ')
    .replace(/\s+/g, ' ').trim();
  if (!haystack || !target) return false;
  if (haystack.includes(target)) return true;
  const words = target.split(' ').filter((word) => word.length >= 3 && !GENERIC_COMPANY_WORDS.has(word));
  const distinct = words.length ? words : target.split(' ').filter((word) => word.length >= 3);
  return distinct.some((word) => hasWord(haystack, word));
}

/** LinkedIn school page slug candidates, best first (no guessed numeric id). */
export function schoolSlugCandidates(collegeName) {
  const words = normalizeWords(collegeName).split(' ').filter(Boolean);
  if (!words.length) return [];
  const out = [];
  const push = (slug) => {
    const value = String(slug || '').replace(/^-+|-+$/g, '').replace(/-{2,}/g, '-');
    if (value.length >= 3 && !out.includes(value)) out.push(value);
  };
  const withoutLeadingThe = words[0] === 'the' ? words.slice(1) : words;
  push(withoutLeadingThe.join('-'));
  if (withoutLeadingThe.length > 1) {
    const acronym = withoutLeadingThe
      .filter((word) => !['of', 'the', 'and', 'for', 'in', 'at', 'to'].includes(word))
      .map((word) => word[0]).join('');
    if (acronym.length >= 3 && acronym.length <= 6) push(acronym);
  }
  // Some college pages omit the word "college" (e.g. "svce" vs "svce-college").
  const withoutCollegeWord = withoutLeadingThe.filter((word) => word !== 'college');
  if (withoutCollegeWord.length && withoutCollegeWord.length !== withoutLeadingThe.length) {
    push(withoutCollegeWord.join('-'));
  }
  return out.slice(0, 3);
}

/** Read a LinkedIn school/organization numeric id from school-page HTML. */
export function parseSchoolIdFromHtml(html) {
  const text = String(html || '');
  if (!text) return '';
  const patterns = [
    /urn:li:fsd_school:(\d{3,})/i,
    /"schoolId"\s*:\s*"?(\d{3,})/i,
    /"entityUrn"\s*:\s*"urn:li:(?:fsd_company|organization):(\d{3,})"/i,
    /urn:li:(?:fsd_company|organization):(\d{3,})/i,
    /"trackingUrn"\s*:\s*"urn:li:organization:(\d{3,})"/i,
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (match && match[1]) return match[1];
  }
  return '';
}

/**
 * People-search URLs for alumni discovery. Strategy 1 uses both confirmed
 * facets (current company + school id). Strategy 2 keeps the company facet and
 * searches the college name as keywords, so a missing/wrong school slug does
 * not stop the alumni step; candidates are still verified on their profile.
 */
export function buildAlumniSearchUrls({ companyName = '', collegeName = '', companyId = '', schoolId = '' } = {}) {
  const list = [];
  const seen = new Set();
  const add = (keywords, { companyFacet = false, schoolFacet = false, source = '' } = {}) => {
    const params = new URLSearchParams();
    params.set('keywords', String(keywords || '').trim());
    params.set('origin', 'FACETED_SEARCH');
    if (companyFacet && companyId) params.set('currentCompany', JSON.stringify([String(companyId)]));
    if (schoolFacet && schoolId) params.set('schoolFilter', JSON.stringify([String(schoolId)]));
    const url = `https://www.linkedin.com/search/results/people/?${params.toString()}`;
    if (seen.has(url)) return;
    seen.add(url);
    list.push({ url, source, companyFacetApplied: Boolean(companyFacet && companyId), schoolFacetApplied: Boolean(schoolFacet && schoolId) });
  };

  if (companyId && schoolId) {
    add(companyName, { companyFacet: true, schoolFacet: true, source: 'company+school' });
    add(collegeName, { companyFacet: true, schoolFacet: true, source: 'company+school-keyword' });
  }
  if (companyId) {
    add(collegeName, { companyFacet: true, source: 'company+college-keyword' });
  }
  add(`${companyName} ${collegeName}`, { source: 'keyword' });
  return list;
}

function firstNameOf(name) {
  return String(name || '').replace(/[,(].*$/, '').trim().split(/\s+/)[0] || 'there';
}

function shortenNote(text, max = 300) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  if (value.length <= max) return value;
  const cut = value.slice(0, max - 1);
  const stop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '), cut.lastIndexOf(', '), cut.lastIndexOf(' '));
  const trimmed = (stop > 80 ? cut.slice(0, stop) : cut).replace(/[\s,;:-]+$/, '');
  return `${trimmed}.`;
}

/**
 * Personalised same-college connection-request note (LinkedIn max 300 chars).
 * Uses the recipient's first name, the candidate's real college/branch/year,
 * the role and the company; never invents details.
 */
export function buildAlumniNote({
  name = '',
  collegeName = '',
  senderName = '',
  senderField = '',
  senderYear = '',
  role = '',
  company = '',
} = {}) {
  const first = firstNameOf(name);
  const sender = cleanText(senderName) && cleanText(senderName).toLowerCase() !== 'student'
    ? cleanText(senderName)
    : 'a student';
  const study = [cleanText(senderYear), cleanText(senderField)].filter(Boolean).join(' ');
  const college = cleanText(collegeName);
  const roleText = cleanText(role) || 'open role';
  const companyText = cleanText(company) || 'your company';

  if (college) {
    const variants = [
      `Hi ${first}, I'm ${sender}${study ? ` (${study})` : ''}, also from ${college}. I'm applying for the ${roleText} role at ${companyText} and would love to connect with a fellow alumnus. Would you be open to sharing a referral or quick advice? Thank you!`,
      `Hi ${first}, I'm ${sender}, also from ${college}. I'd love to connect with a fellow alumnus — I'm applying for the ${roleText} role at ${companyText} and would appreciate your referral or advice. Thank you!`,
      `Hi ${first}, I'm ${sender}, also from ${college}. I'm applying for the ${roleText} role at ${companyText} and would love to connect with a fellow alumnus. Thank you!`,
    ];
    for (const variant of variants) {
      if (variant.length <= 300) return variant;
    }
    return shortenNote(variants[variants.length - 1]);
  }
  return shortenNote(`Hi ${first}, I'm ${sender}. I'm applying for the ${roleText} role at ${companyText} and would love to connect. Thank you!`);
}

/** True when an alumni note visibly names the shared college. */
export function alumniNoteMentionsCollege(note, collegeName) {
  const text = normalizeWords(note);
  if (!text) return false;
  return matchesCollege(note, collegeName)
    || /\b(fellow alumnus|alumni|same college|alma mater)\b/i.test(text) && Boolean(normalizeWords(collegeName));
}

export { GENERIC_NOTE_WORDS };
