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

const COLLEGE_CONNECTORS = new Set(['of', 'the', 'and', 'for', 'in', 'at', 'to', 'a', 'an']);
const COLLEGE_HONORIFICS = new Set(['sri', 'shri', 'sree', 'saint', 'st', 'smt']);
const COLLEGE_TITLE_PREFIXES = new Set(['dr', 'prof', 'mr', 'mrs', 'ms']);
// Type/field words describe what kind of institution it is. They help reject
// different institutions that merely share a place name (e.g. a university and
// an engineering college), so a university name can never match a college that
// only shares its town/person prefix.
const COLLEGE_TYPE_WORDS = new Map([
  ['college', 'college'], ['colleges', 'college'],
  ['university', 'university'], ['universities', 'university'],
  ['institute', 'institute'], ['institutes', 'institute'],
  ['institution', 'institute'], ['institutions', 'institute'],
  ['school', 'school'], ['schools', 'school'],
  ['academy', 'academy'], ['academies', 'academy'],
  ['polytechnic', 'polytechnic'], ['polytechnics', 'polytechnic'],
]);
// Words that never identify a college on their own.
const COLLEGE_NOISE_WORDS = new Set([
  'autonomous', 'affiliated', 'affiliation', 'approved', 'recognized',
  'recognised', 'accredited', 'deemed', 'private', 'campus', 'aided',
  'unaided', 'estd', 'established', 'formerly', 'now', 'known',
]);
const GENERIC_COLLEGE_WORDS = new Set([
  'college', 'university', 'institute', 'institution', 'school', 'academy',
  'campus', 'deemed', 'private', 'autonomous', 'affiliated', 'higher',
  'learning', 'education', 'studies', 'study', 'research', 'technology',
  'technologies', 'technical', 'engineering', 'sciences', 'science', 'arts',
  'commerce', 'management', 'polytechnic',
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
    const cleaned = cleanCollegeName(name);
    if (!cleaned) continue;
    return {
      name: cleaned,
      degree: cleanText(item.degree || item.degreeRaw || ''),
      branch: cleanText(item.branch || item.field || item.specialization || item.department || ''),
      year: cleanText(item.graduationYear || item.endYear || item.year || item.dates || '')
        || cleanText(profile?.batch || profile?.year || ''),
    };
  }
  for (const key of ['college', 'university', 'school', 'institution']) {
    const name = cleanText(profile?.[key]);
    const cleaned = cleanCollegeName(name);
    if (cleaned) {
      return {
        name: cleaned,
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

/**
 * Strip marks and scores that get saved into the institution line alongside
 * the college name: "..., Tirupati CGPA: 7.5/10" or "... 85%". Only the
 * college name itself is used for matching, school lookup and search keywords.
 */
function stripCollegeNoise(value) {
  let text = cleanText(value);
  if (!text) return '';
  text = text
    .replace(/(?:[,;|/\-\u2013\u2014]\s*)?\b(?:cgpa|gpa|sgpa|percentage|percent|grade|marks)\b\s*[:\-\u2013\u2014]?\s*\d+(?:\.\d+)?(?:\s*(?:\/|out\s+of)\s*\d+(?:\.\d+)?)?\s*%?/gi, ' ')
    .replace(/\s+\d+(?:\.\d+)?\s*\/\s*\d+(?:\.\d+)?\s*$/, ' ')
    .replace(/\s+\d{1,3}(?:\.\d+)?\s*%\s*$/, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s,;|\-\u2013\u2014]+|[\s,;|\-\u2013\u2014]+$/g, '')
    .trim();
  return text;
}

/**
 * The college name only: no CGPA/percentage and no city/address after the
 * first comma ("N.B.K.R. Institute of Science and Technology, Tirupati" ->
 * "N.B.K.R. Institute of Science and Technology").
 */
export function cleanCollegeName(value) {
  const raw = stripCollegeNoise(value);
  if (!raw) return '';
  const parts = raw.split(/\s*[,|;]\s*/).map((part) => part.trim()).filter(Boolean);
  return parts[0] || raw;
}

function splitCollegeParts(value) {
  const raw = stripCollegeNoise(value);
  if (!raw) return { primary: '', secondary: '' };
  const parts = raw.split(/\s*[,|;]\s*/).map((part) => part.trim()).filter(Boolean);
  if (!parts.length) return { primary: raw, secondary: '' };
  return { primary: parts[0], secondary: parts.slice(1).join(' ') };
}

/**
 * Word units with runs of initials merged: "N.B.K.R. Institute" becomes
 * ["nbkr", "institute"], so dotted Indian college names can match "NBKR" /
 * "NBKR Institute of Science and Technology" instead of losing every initial.
 */
function tokenizeCollege(value) {
  const words = normalizeCollegeName(value).split(' ').filter(Boolean);
  const tokens = [];
  const initials = new Set();
  let run = '';
  const flush = () => {
    if (!run) return;
    tokens.push(run);
    if (run.length >= 2) initials.add(run);
    run = '';
  };
  for (const word of words) {
    if (word.length === 1) {
      run += word;
      continue;
    }
    flush();
    tokens.push(word);
  }
  flush();
  return { tokens, initials };
}

function acronymCandidates(phrase) {
  const chunks = cleanText(phrase)
    .replace(/&/g, ' and ')
    .replace(/[,()/|;:\-–—]/g, ' ')
    .split(/\s+/)
    .map((chunk) => chunk.replace(/^[.'"]+|[.'"]+$/g, ''))
    .filter(Boolean);
  const contribution = (chunk) => {
    const normalized = normalizeWords(chunk);
    if (!normalized) return '';
    if (normalized.split(' ').every((word) => COLLEGE_CONNECTORS.has(word))) return '';
    const compact = String(chunk).replace(/[^A-Za-z0-9]/g, '');
    if (!compact) return '';
    // Dotted initials ("N.B.K.R.") and all-caps acronyms ("IIT", "SVCE")
    // contribute every letter; normal words contribute their first letter.
    if (/\./.test(chunk) && compact.length <= 8) return compact.toLowerCase();
    if (compact.length >= 2 && compact.length <= 8 && /^[A-Z0-9]+$/.test(compact)) {
      return compact.toLowerCase();
    }
    return compact[0].toLowerCase();
  };
  const build = (list) => list.map(contribution).join('');
  const out = [];
  const push = (value) => {
    const text = String(value || '').toLowerCase();
    if (text.length >= 3 && !out.includes(text)) out.push(text);
  };
  push(build(chunks));
  if (chunks.length > 1) push(build(chunks.slice(0, -1)));
  return out;
}

export function collegeTokens(value) {
  const { primary } = splitCollegeParts(value);
  const { tokens } = tokenizeCollege(primary);
  // Distinctive words identify the college; generic words ("college",
  // "university", "engineering") alone must never match another institution.
  return [...new Set(tokens.filter((word) => word.length >= 3 && !GENERIC_COLLEGE_WORDS.has(word)))];
}

export function collegeAcronym(value) {
  const { primary } = splitCollegeParts(value);
  const acronyms = acronymCandidates(primary);
  if (acronyms.length) return acronyms[0];
  const { initials } = tokenizeCollege(primary);
  return [...initials].sort((a, b) => b.length - a.length)[0] || '';
}

/** Compact terms used to score LinkedIn school-search result cards. */
export function collegeSearchTerms(collegeName) {
  const { primary } = splitCollegeParts(collegeName);
  const { tokens, initials } = tokenizeCollege(primary);
  const terms = new Set();
  for (const token of collegeCoreTokens(tokens)) {
    if (token.length >= 3) terms.add(token);
  }
  for (const token of collegeTokens(collegeName)) {
    if (token.length >= 3 && !COLLEGE_HONORIFICS.has(token)) terms.add(token);
  }
  for (const token of initials) if (token.length >= 3) terms.add(token);
  for (const acronym of acronymCandidates(primary)) terms.add(acronym);
  return [...terms];
}

function canonicalCollegeToken(word) {
  const value = String(word || '').toLowerCase();
  if (!value) return '';
  if (COLLEGE_TYPE_WORDS.has(value)) return COLLEGE_TYPE_WORDS.get(value);
  if (value === 'sciences') return 'science';
  if (value === 'technologies') return 'technology';
  if (value === 'studies') return 'study';
  if (value === 'arts') return 'art';
  return value;
}

function collegeTypeTokens(tokens) {
  const types = new Set();
  for (const token of tokens) {
    const type = COLLEGE_TYPE_WORDS.get(token);
    if (type) types.add(type);
  }
  return types;
}

function collegeCoreTokens(tokens) {
  const out = new Set();
  for (const token of tokens) {
    if (!token || token.length < 2) continue;
    if (COLLEGE_CONNECTORS.has(token)) continue;
    if (COLLEGE_HONORIFICS.has(token)) continue;
    if (COLLEGE_NOISE_WORDS.has(token)) continue;
    if (COLLEGE_TYPE_WORDS.has(token)) continue;
    const canonical = canonicalCollegeToken(token);
    if (canonical && !COLLEGE_CONNECTORS.has(canonical)) out.add(canonical);
  }
  return out;
}

/**
 * Split a profile's Education text into institution-sized pieces so a comma
 * location, degree line or bullet never mixes with the college name.
 */
function collegeSegments(value) {
  const raw = stripCollegeNoise(value);
  if (!raw) return [];
  return raw
    .split(/\r?\n|[|;·•,]+/)
    .map((part) => part.replace(/^[\s\-–—]+|[\s\-–—]+$/g, '').trim())
    .filter((part) => part.length >= 2);
}

function collegeTypeMatches(targetTypes, haystackTokens) {
  if (!targetTypes.size) return true;
  const haystackTypes = collegeTypeTokens(haystackTokens);
  // A bare acronym ("SVCE"/"NBKR") names the institution without a type word.
  if (!haystackTypes.size) return true;
  return [...targetTypes].some((type) => haystackTypes.has(type));
}

function matchesCollegePiece(piece, target) {
  if (!piece) return false;
  const haystack = tokenizeCollege(piece);
  if (!haystack.tokens.length) return false;
  // A different institution type ("Engineering College" vs "Institute") is
  // rejected even when the unique initials appear, unless the profile only
  // gives the bare acronym.
  if (!collegeTypeMatches(target.types, haystack.tokens)) return false;

  // Dotted initials and acronyms: "N.B.K.R." -> "nbkr", "SVCE", "NBKRIST".
  const haystackTokens = new Set(haystack.tokens);
  for (const acronym of target.acronyms) {
    if (acronym.length >= 3 && haystackTokens.has(acronym)) return true;
  }
  for (const initial of target.initials) {
    if (initial.length >= 3 && haystackTokens.has(initial)) return true;
  }
  // Reverse short form: candidate stored "SVCE"/"NBKRIST" while the profile
  // spells the full college name.
  for (const acronym of acronymCandidates(piece)) {
    if (acronym.length >= 3 && target.aliases.has(acronym)) return true;
  }
  for (const initial of haystack.initials) {
    if (initial.length >= 3 && target.aliases.has(initial)) return true;
  }

  // Full-name match requires every meaningful target word (place/name and
  // field words) to be present, and the institution type must agree so
  // "Sri Venkateswara University" never matches "Sri Venkateswara College of
  // Engineering". Extra campus/affiliation words are allowed.
  const haystackCore = collegeCoreTokens(haystack.tokens);
  if (!target.core.size) return false;
  for (const word of target.core) {
    if (!haystackCore.has(word)) return false;
  }
  if (target.types.size) {
    const haystackTypes = collegeTypeTokens(haystack.tokens);
    if (![...target.types].some((type) => haystackTypes.has(type))) return false;
  }
  return true;
}

/** True when a profile's Education text names the candidate's college. */
export function matchesCollege(text, collegeName) {
  if (!text || !collegeName) return false;
  const { primary } = splitCollegeParts(collegeName);
  const targetTokens = tokenizeCollege(primary);
  if (!targetTokens.tokens.length) return false;
  const target = {
    tokens: targetTokens.tokens,
    initials: targetTokens.initials,
    acronyms: acronymCandidates(primary),
    core: collegeCoreTokens(targetTokens.tokens),
    types: collegeTypeTokens(targetTokens.tokens),
    aliases: new Set([
      ...targetTokens.tokens,
      ...targetTokens.initials,
      ...acronymCandidates(primary),
    ]),
  };
  if (!target.core.size && !target.aliases.size) return false;

  const segments = collegeSegments(text);
  for (const segment of segments) {
    if (matchesCollegePiece(segment, target)) return true;
  }
  // Fall back to the whole string for text without separators.
  return segments.length <= 1 && matchesCollegePiece(String(text || ''), target);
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
  const { primary, secondary } = splitCollegeParts(collegeName);
  const { tokens, initials } = tokenizeCollege(primary);
  if (!tokens.length) return [];
  const out = [];
  const push = (slug) => {
    const value = String(slug || '').replace(/^-+|-+$/g, '').replace(/-{2,}/g, '-');
    if (value.length >= 3 && !out.includes(value)) out.push(value);
  };
  const join = (words) => words
    .map((word) => word.replace(/[^a-z0-9]/g, ''))
    .filter(Boolean)
    .join('-');
  const withoutLeadingThe = tokens[0] === 'the' ? tokens.slice(1) : tokens;
  push(join(withoutLeadingThe));
  // LinkedIn slugs often omit glue words ("and"/"of"), e.g.
  // nbkr-institute-of-science-technology.
  const withoutAnd = withoutLeadingThe.filter((word) => word !== 'and');
  if (withoutAnd.length !== withoutLeadingThe.length) push(join(withoutAnd));
  const withoutStops = withoutLeadingThe.filter((word) => !COLLEGE_CONNECTORS.has(word));
  if (withoutStops.length && withoutStops.join(' ') !== withoutLeadingThe.join(' ')) {
    push(join(withoutStops));
  }
  for (const initial of initials) push(initial);
  for (const acronym of acronymCandidates(primary)) push(acronym);
  // Some college pages omit the word "college" (e.g. "svce" vs "svce-college").
  const withoutCollegeWord = withoutLeadingThe.filter((word) => word !== 'college');
  if (withoutCollegeWord.length && withoutCollegeWord.length !== withoutLeadingThe.length) {
    push(join(withoutCollegeWord));
  }
  const secondaryTokens = secondary ? tokenizeCollege(secondary).tokens : [];
  if (secondaryTokens.length) {
    if (withoutStops.length) push(join([...withoutStops, ...secondaryTokens]));
  }
  return out.slice(0, 6);
}

/** Read a LinkedIn school/organization numeric id from school-page HTML. */
export function parseSchoolIdFromHtml(html) {
  const text = String(html || '');
  if (!text) return '';
  const patterns = [
    /urn:li:fsd_school:(\d{3,})/i,
    /urn:li:school:(\d{3,})/i,
    /"schoolId"\s*:\s*"?(\d{3,})/i,
    /"entityUrn"\s*:\s*"urn:li:fsd_school:(\d{3,})"/i,
    /"entityUrn"\s*:\s*"urn:li:(?:fsd_company|organization):(\d{3,})"/i,
    /urn:li:(?:fsd_company|organization):(\d{3,})/i,
    /"trackingUrn"\s*:\s*"urn:li:(?:organization|school):(\d{3,})"/i,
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
export function buildAlumniSearchUrls({ companyName = '', collegeName = '', companyId = '', schoolId = '', includePastCompany = false } = {}) {
  // Keywords and facets use the college name only, never a saved address/CGPA.
  collegeName = cleanCollegeName(collegeName) || cleanText(collegeName);
  const list = [];
  const seen = new Set();
  const add = (keywords, { companyFacet = false, pastCompanyFacet = false, schoolFacet = false, source = '' } = {}) => {
    const params = new URLSearchParams();
    params.set('keywords', String(keywords || '').trim());
    params.set('origin', 'FACETED_SEARCH');
    if (companyFacet && companyId) params.set('currentCompany', JSON.stringify([String(companyId)]));
    if (pastCompanyFacet && companyId) params.set('pastCompany', JSON.stringify([String(companyId)]));
    if (schoolFacet && schoolId) params.set('schoolFilter', JSON.stringify([String(schoolId)]));
    const url = `https://www.linkedin.com/search/results/people/?${params.toString()}`;
    if (seen.has(url)) return;
    seen.add(url);
    list.push({
      url,
      source,
      companyFacetApplied: Boolean(companyFacet && companyId),
      pastCompanyFacetApplied: Boolean(pastCompanyFacet && companyId),
      schoolFacetApplied: Boolean(schoolFacet && schoolId),
    });
  };

  if (companyId && schoolId) {
    // Direct LinkedIn People filter: company keyword + Current company + School
    // (the same query the browser URL uses). No extra keyword variants, so a
    // confirmed "No results found" moves on quickly to the Past company filter
    // and then to Stage 2.
    add(companyName, { companyFacet: true, schoolFacet: true, source: 'company+school-keyword' });
    if (includePastCompany) {
      // Alumni who left the company are only in LinkedIn's Past company facet.
      add(companyName, { pastCompanyFacet: true, schoolFacet: true, source: 'past-company+school-keyword' });
    }
  } else if (schoolId) {
    add(companyName, { schoolFacet: true, source: 'school+company-keyword' });
    if (includePastCompany) add(companyName, { pastCompanyFacet: true, schoolFacet: true, source: 'past-company+school-keyword' });
  } else if (companyId) {
    // School page not confirmed: current company facet + college keyword, and
    // the profile itself proves the college before any invite.
    add(collegeName, { companyFacet: true, source: 'company+college-keyword' });
    if (includePastCompany) add(collegeName, { pastCompanyFacet: true, source: 'past-company+college-keyword' });
  } else {
    // Global keyword search is only a fallback when the company could not be
    // confirmed. With a confirmed company facet it returns people from other
    // colleges and wastes time opening profiles that fail verification.
    add(`${companyName} ${collegeName}`, { source: 'keyword' });
  }
  if (!list.length) add(collegeName, { source: 'college-keyword' });
  return list;
}

function firstNameOf(name) {
  return String(name || '').replace(/[,(].*$/, '').trim().split(/\s+/)[0] || 'there';
}

// LinkedIn's connection-note box caps free accounts at 200 characters
// (Premium accounts get 300). Keeping every generated note within the free
// limit avoids the field silently truncating it, which used to fail the
// read-back verification and blocked the invite.
export const MAX_LINKEDIN_NOTE_LENGTH = 200;

function shortenNote(text, max = MAX_LINKEDIN_NOTE_LENGTH) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  if (value.length <= max) return value;
  const cut = value.slice(0, max - 1);
  const stop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '), cut.lastIndexOf(', '), cut.lastIndexOf(' '));
  const trimmed = (stop > 80 ? cut.slice(0, stop) : cut).replace(/[\s,;:!.-]+$/, '');
  return `${trimmed}.`.slice(0, max);
}

/**
 * Personalised same-college connection-request note (LinkedIn free max 200
 * chars, Premium 300). Uses the recipient's first name, the candidate's real
 * college/branch/year, the role and the company; never invents details.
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
  const college = cleanCollegeName(collegeName) || cleanText(collegeName);
  const roleText = cleanText(role);
  const rolePhrase = roleText ? `the ${roleText} role` : 'an open role';
  const roleShort = roleText || 'an open role';
  const companyText = cleanText(company) || 'your company';

  if (college) {
    // Ordered best-first. Variants 2 and 4 drop the filler wording but keep
    // the sender's name and year, so a long college + company still fits the
    // 200-char free-account limit without losing the personal introduction.
    const variants = [
      `Hi ${first}, I'm ${sender}${study ? ` (${study})` : ''}, also from ${college}. Applying for ${rolePhrase} at ${companyText} - happy to connect as a fellow alumnus. Thank you!`,
      `Hi ${first}, I'm ${sender}${study ? ` (${study})` : ''}, also from ${college}. Applying for ${roleShort} at ${companyText} - open to a referral? Thank you!`,
      `Hi ${first}, I'm ${sender}, also from ${college}. Applying for ${rolePhrase} at ${companyText} - happy to connect as a fellow alumnus. Thank you!`,
      `Hi ${first}, I'm ${sender}, also from ${college}. Applying for ${roleShort} at ${companyText} - open to a referral? Thank you!`,
      `Hi ${first}, also from ${college}. Applying for ${rolePhrase} at ${companyText} - would appreciate your referral or advice. Thank you!`,
    ];
    for (const variant of variants) {
      if (variant.length <= MAX_LINKEDIN_NOTE_LENGTH) return variant;
    }
    return shortenNote(variants[variants.length - 1]);
  }
  const plainVariants = [
    `Hi ${first}, I'm ${sender}${study ? ` (${study})` : ''}. Applying for ${rolePhrase} at ${companyText} - happy to connect. Thank you!`,
    `Hi ${first}, I'm ${sender}. Applying for ${roleShort} at ${companyText} - happy to connect. Thank you!`,
  ];
  for (const variant of plainVariants) {
    if (variant.length <= MAX_LINKEDIN_NOTE_LENGTH) return variant;
  }
  return shortenNote(plainVariants[plainVariants.length - 1]);
}

/** True when an alumni note visibly names the shared college. */
export function alumniNoteMentionsCollege(note, collegeName) {
  if (!cleanText(note) || !cleanText(collegeName)) return false;
  return matchesCollege(note, collegeName);
}

export { GENERIC_NOTE_WORDS };
