import { SKILL_CATALOG } from '../../../../../../landing-page/src/lib/atsScore.js';
import { cleanCompanyName } from '../../../../../../landing-page/src/lib/jobIdentity.js';
import { companyDomainFromName, isAtsLogoUrl } from '../../../../../../landing-page/src/lib/companyLogo.js';

/**
 * Freshness + normalisation helpers for the automatic job feed.
 *
 * Public ATS boards return wildly different shapes. Everything in this file is
 * pure (no filesystem / network) so the scoring and test suite can exercise it
 * without touching the live internet.
 */

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  hellip: '…', bull: '•', middot: '·', copy: '©', reg: '®', trade: '™',
  eacute: 'é', egrave: 'è', agrave: 'à', uuml: 'ü', ouml: 'ö', auml: 'ä',
  pound: '£', euro: '€', yen: '¥', rupee: '₹', times: '×', divide: '÷',
};

export function decodeHtml(value) {
  return String(value ?? '').replace(/&(#x?[0-9a-f]+|[a-z][a-z0-9]+);/gi, (match, entity) => {
    const lower = entity.toLowerCase();
    if (lower.startsWith('#x')) {
      const code = parseInt(lower.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    if (lower.startsWith('#')) {
      const code = parseInt(lower.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, lower) ? NAMED_ENTITIES[lower] : match;
  });
}

export function normalizeWhitespace(value) {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

/** Convert ATS HTML (including Greenhouse's double-encoded HTML) to clean text. */
export function htmlToText(value) {
  let text = String(value ?? '');
  if (!text) return '';
  for (let pass = 0; pass < 2; pass += 1) {
    text = decodeHtml(text)
      .replace(/<(?:script|style)[^>]*>[\s\S]*?<\/(?:script|style)>/gi, ' ')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(?:p|div|li|h[1-6]|tr|section|article)>/gi, '\n')
      .replace(/<li[^>]*>/gi, '• ')
      .replace(/<\/?(?:ul|ol)[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, ' ');
  }
  return normalizeWhitespace(decodeHtml(text));
}

export function cleanOneLine(value, max = 200) {
  return normalizeWhitespace(String(value ?? '').replace(/\s+/g, ' ')).slice(0, max);
}

export function parseDate(value, fallback = null) {
  if (value === null || value === undefined || value === '') return fallback;
  let date;
  if (typeof value === 'number') {
    // Lever uses epoch milliseconds. Small numbers are epoch seconds.
    date = new Date(value < 1e12 ? value * 1000 : value);
  } else {
    const text = String(value).trim();
    if (/^\d{10,13}$/.test(text)) {
      const num = Number(text);
      date = new Date(num < 1e12 ? num * 1000 : num);
    } else {
      date = new Date(text);
    }
  }
  if (Number.isNaN(date.getTime())) return fallback;
  const year = date.getUTCFullYear();
  if (year < 2015 || year > 2100) return fallback;
  return date.toISOString();
}

export function daysBetween(later, earlier) {
  const a = new Date(later).getTime();
  const b = new Date(earlier).getTime();
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
  return (a - b) / 86400000;
}

/* ------------------------------------------------------------------ */
/* Location + fresher classification                                   */
/* ------------------------------------------------------------------ */

const INDIA_RE = /\b(india|indian|bengaluru|bangalore|hyderabad|pune|mumbai|navi mumbai|delhi|new delhi|gurugram|gurgaon|noida|greater noida|ghaziabad|faridabad|chennai|kolkata|ahmedabad|gandhinagar|jaipur|indore|kochi|cochin|coimbatore|chandigarh|mohali|panchkula|trivandrum|thiruvananthapuram|kozhikode|calicut|mysuru|mysore|visakhapatnam|vijayawada|bhubaneswar|nagpur|surat|vadodara|lucknow|kanpur|nashik|madurai|mangaluru|mangalore|dehradun|goa|jodhpur|udaipur|raipur|ranchi|patna|guwahati|aurangabad|salem|tiruchirappalli|warangal|guntur|nellore|rajahmundry|kakinada|hubli|belgaum|tamil nadu|karnataka|telangana|maharashtra|kerala|andhra pradesh|uttar pradesh|west bengal|rajasthan|gujarat|haryana|punjab|odisha|odissa|assam|jharkhand|uttarakhand|chhattisgarh|madhya pradesh|himachal pradesh|jammu|kashmir|tripura|meghalaya|manipur|nagaland|mizoram|arunachal|sikkim|pondicherry|puducherry|andaman|dadra|daman|diu|ladakh|lakshadweep)\b/i;

const NON_INDIA_RE = /\b(apac|asia[- ]pacific|latam|south america|belgrade|serbia|united states|usa|u\.s\.a?\.?|us only|us-remote|remote us|\bus\b|canada|united kingdom|uk|england|london|europe|emea|germany|france|spain|netherlands|ireland|poland|sweden|switzerland|australia|new zealand|singapore|japan|tokyo|china|hong kong|south korea|brazil|mexico|argentina|colombia|chile|south africa|nigeria|kenya|egypt|israel|dubai|uae|saudi|qatar|new york|san francisco|seattle|austin|boston|chicago|los angeles|toronto|vancouver|berlin|paris|amsterdam|dublin|sydney|melbourne|sunnyvale|santa clara|san jose|palo alto|mountain view|menlo park|redwood city|san diego|irvine|cupertino|fremont|bellevue|redmond|cupertino|phoenix|denver|dallas|houston|atlanta|miami|raleigh|philadelphia|pittsburgh|detroit|minneapolis|salt lake city|california|texas|washington state|massachusetts|illinois|colorado|georgia|florida|arizona|oregon|utah|minnesota|ontario|quebec|british columbia)\b|,\s*(?:ca|ny|tx|wa|ma|il|co|ga|fl|nc|va|nj|pa|oh|mi|az|or|ut|mn|md|dc|ct|mo|wi|ks|ne|nv|nm|id|ia|ar|ok|ky|la|ms|al|sc|sd|nd|nh|mt|wy|vt|me|hi|ak|ri|de|wv|on|bc|qc|ab)\b/i;

export function isIndiaLocation(location) {
  return INDIA_RE.test(String(location || ''));
}

/**
 * India roles + globally remote roles pass. A remote role explicitly tied to
 * another country (for example "Remote - US") is skipped so the feed stays
 * useful for fresher candidates applying from India.
 */
export function isEligibleLocation({ location = '', workplaceType = '', isRemote = false, description = '' } = {}) {
  const place = cleanOneLine([location, workplaceType].filter(Boolean).join(' '), 240);
  if (isIndiaLocation(place)) return true;
  const remote = Boolean(isRemote) || /\bremote\b/i.test(place) || /\bremote\b/i.test(String(workplaceType || ''));
  if (!remote) return false;
  if (NON_INDIA_RE.test(place)) return false;
  // Bare "Remote" / "Remote, Global" passes. If the header gives no country at
  // all, the posting still counts as remote-friendly.
  return true;
}

const SENIOR_TITLE_RE = /\b(senior|sr\.?|staff|principal|lead|manager|director|head|architect|vp|vice president|chief|officer|president|distinguished|fellow|partner|consultant ii|specialist [ivx]+|mid[- ]?level|experienced|seasoned|expert|veteran|individual contributor|founding)\b/i;
const LEVEL_SUFFIX_RE = /\b(?:engineer|developer|sde|swe|analyst|consultant|scientist|designer|architect|specialist)\s*(?:[-–]\s*)?(?:ii|iii|iv|v|[2-9])\b|\b(?:level|tier|l)\s*[2-7]\b|\bmember of (?:the )?technical staff\b/i;
const INTERN_TITLE_RE = /\b(intern|internship|trainee|apprentice|apprenticeship|co-op|placement)\b/i;
const GRAD_TITLE_RE = /\b(freshers?|(?:fresh|new|recent)[- ]grads?|(?:fresh|new|recent)[- ]graduates?|graduate|entry[- ]level|early[- ]career|campus (?:hire|hiring|recruitment)|junior|(?:engineer|developer|analyst)\s+I|(?:sde|swe|engineer|developer)\s*[-–]?\s*1|20\d{2} batch)\b/i;
const STUDENT_TITLE_RE = /\b(?:student program|campus ambassador)\b/i;
// A zero-experience requirement is enough to auto-publish technical roles.
// Generic non-technical roles with that evidence alone go to review.
const TECHNICAL_ROLE_TITLE_RE = /\b(engineer|engineering|developer|software|sde|swe|programmer|coder|web|frontend|front[- ]end|backend|back[- ]end|full[- ]?stack|mobile|android|ios|flutter|data|analyst|analytics|scientist|machine learning|ai|ml|devops|cloud|security|cyber|qa|quality assurance|test|sdet|database|platform|infrastructure|systems?|technical|it|solution|solutions|architect|computer|python|java|javascript|react|node|ui\/ux|finops)\b/i;
const ENTRY_SIGNAL_RE = /\b(?:freshers?|(?:fresh|new|recent)[- ](?:grads?|graduates?)|entry[- ]level (?:role|position|opening|opportunity|candidates?)|graduate (?:program|scheme)|no (?:prior |previous )?(?:professional |work )?experience (?:required|needed|necessary)|final[- ]year students?|20\d{2} (?:batch|passouts?))\b/i;
const EXPERIENCE_RANGE_RE = /\b(\d+(?:\.\d+)?)\s*(?:[-–—−]|to)\s*(\d+(?:\.\d+)?)\s*\+?\s*(?:years?|yrs?)\b/gi;
const ZERO_EXPERIENCE_RE = /\b0\s*\+?\s*(?:years?|yrs?)\s*(?:of\s+)?(?:[a-z][a-z-]*\s+){0,5}(?:experience|exp)\b|\b(?:experience|exp)(?:\s+(?:required|level))?\s*[:–-]\s*0\s*\+?\s*(?:years?|yrs?)\b(?!\s*[-–—])/i;
const NOT_CANDIDATE_SIGNAL_RE = /\b(?:mentor(?:ing)?|manag(?:e|ing)|supervis(?:e|ing)|recruit(?:ing)?|train(?:ing)?|support(?:ing)?|not (?:open|suitable|eligible)|do not (?:accept|hire))\b[^.!?\n]*$/i;

/**
 * Read the minimum experience requirement, preferring explicit phrases such as
 * "0-2 years", "2+ years of experience" or "minimum 3 years". Bare phrases
 * like "engineers with 10+ years of experience" in company boilerplate are not
 * treated as a requirement.
 */
/** Company boilerplate like "we have 10+ years of experience" is not a requirement. */
function isCompanyBoilerplate(source, match) {
  const before = source.slice(Math.max(0, match.index - 45), match.index).toLowerCase();
  const matched = match[0].toLowerCase();
  if (/\b(?:minimum|at least|min\.?|requires?|required)\b/.test(matched)) return false;
  if (/\b(?:our|the)\s+(?:company|team|firm|organi[sz]ation|business|platform|bank)\b/.test(before)) return true;
  if (/\b(?:we|company|firm|organi[sz]ation|business|platform)\s+(?:have|has|bring|brings|boast|boasts|offer|offers|operate|operates|serve|serves)\b/.test(before)) return true;
  return false;
}

function readExperience(text) {
  const source = decodeHtml(text).replace(/\b(two|three|four|five|six|seven|eight|nine|ten)\b(?=\s*(?:[-–—−]|to\b|\+|years?\b|yrs?\b))/gi,
    (word) => ({ two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 })[word.toLowerCase()]);
  let min = 0;
  let max = null;
  let zeroRange = false;
  // Ranges such as "0-2 years" carry their lower bound as the minimum. Record
  // their spans so the single-number patterns below cannot re-read the upper
  // bound ("2 years experience") as a minimum.
  const rangeSpans = [];
  for (const match of source.matchAll(EXPERIENCE_RANGE_RE)) {
    const [range, low, high] = match;
    const end = match.index + range.length;
    rangeSpans.push([match.index, end]);
    if (isCompanyBoilerplate(source, match)) continue;
    const before = source.slice(Math.max(0, match.index - 60), match.index);
    const after = source.slice(end, end + 100);
    const experienceContext = /\b(?:experience|exp)(?:\s+(?:required|level))?\s*[:–-]?\s*$/i.test(before)
      || /^\s*(?:of\s+)?(?:[a-z][a-z-]*\s+){0,6}(?:experience|exp)\b/i.test(after)
      || /^\s+of\s+(?:building|shipping|working|developing|coding|programming|hands-on)\b/i.test(after);
    if (Number(low) !== 0 && !experienceContext && !/\b(?:requires?|minimum|at least)\s*$/i.test(before)) continue;
    min = Math.max(min, Number(low));
    max = Math.max(max ?? 0, Number(high));
    if (Number(low) === 0 && Number(high) <= 2 && experienceContext) zeroRange = true;
  }
  const patterns = [
    /\b(?:minimum|at least|min\.?|requires?|required|must have|needs?|more than|over)\s*(?:of\s+|a\s+)?(\d+(?:\.\d+)?)\s*\+?\s*(?:years?|yrs?)\b/gi,
    /\b(\d+(?:\.\d+)?)\s*\+?\s*(?:years?|yrs?)['’]?\s+(?:of\s+)?(?:[a-z][a-z+#./-]*\s+){0,7}?(?:experience|exp)\b/gi,
    /\bexperience(?:\s+(?:required|level))?\s*[:\-–]?\s*(?:of\s+)?(\d+(?:\.\d+)?)\s*\+?\s*(?:years?|yrs?)\b/gi,
    /\b(\d+(?:\.\d+)?)\s*\+?\s*[- ]?(?:years?|yrs?)\s+(?:of\s+)?(?:building|shipping|working|developing|coding|programming)\b/gi,
    /\b(\d+(?:\.\d+)?)\s*\+?\s*yoe\b/gi,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      const end = match.index + match[0].length;
      if (rangeSpans.some(([start, stop]) => match.index < stop && end > start)) continue;
      if (!isCompanyBoilerplate(source, match)) min = Math.max(min, Number(match[1]));
    }
  }
  for (const match of source.matchAll(/\b(\d+)\s*\+?\s*(?:months?|mos?)\s+(?:of\s+)?(?:professional\s+|relevant\s+|work\s+)?experience\b/gi)) {
    if (!isCompanyBoilerplate(source, match)) min = Math.max(min, Number(match[1]) / 12);
  }
  return { min, max, explicitZero: zeroRange || ZERO_EXPERIENCE_RE.test(source) };
}

export function extractMinExperienceYears(text) {
  return readExperience(text).min;
}

/**
 * Decide whether a posting belongs in the fresher feed.
 * Returns a classification with:
 *   fresher: false for skip
 *   confidence: 'high' | 'medium' | 'low'
 *   autoPublish: true for high-confidence roles and technical/early-career
 *     medium-confidence roles, false when an admin should review the item.
 */
export function classifyFresher({
  title = '',
  description = '',
  employmentType = '',
} = {}) {
  const cleanTitle = cleanOneLine(decodeHtml(title), 180);
  const body = htmlToText(description);
  const { min: minYears, max: maxYears, explicitZero } = readExperience(`${cleanTitle}\n${body}`);
  const internTitle = INTERN_TITLE_RE.test(cleanTitle) || /\b(intern|internship)\b/i.test(employmentType);
  const gradTitle = GRAD_TITLE_RE.test(cleanTitle) || STUDENT_TITLE_RE.test(cleanTitle);
  const entrySignal = [...body.matchAll(new RegExp(ENTRY_SIGNAL_RE, 'gi'))].some((match) => {
    const clauseStart = Math.max(...['.', '!', '?', '\n', ';'].map((mark) => body.lastIndexOf(mark, match.index)));
    return !NOT_CANDIDATE_SIGNAL_RE.test(body.slice(clauseStart + 1, match.index));
  });
  const signals = [];
  if (internTitle) signals.push('internship-title');
  if (gradTitle) signals.push('graduate-or-entry-title');
  if (entrySignal) signals.push('entry-level-description');
  if (explicitZero) signals.push('zero-min-experience');
  if (minYears > 0) signals.push(`${minYears}+-years-min`);
  const reject = (reason) => ({ fresher: false, confidence: 'none', reason, autoPublish: false, minYears, maxYears, signals });
  const accept = (reason, confidence = 'high', autoPublish = true) => ({ fresher: true, confidence, reason, autoPublish, minYears, maxYears, signals });

  if (SENIOR_TITLE_RE.test(cleanTitle) || LEVEL_SUFFIX_RE.test(cleanTitle)) return reject('senior-title');
  if (minYears >= 2) return reject('experience-too-high');
  const internshipsCount = /\b(?:through|including|from|or)\s+(?:\w+\s+){0,2}internships?\b|\binternships?\s+(?:experience\s+)?(?:counts?|accepted|qualif(?:y|ies))\b/i.test(body);
  if (minYears > 0 && (minYears > 1 || !internshipsCount || !(internTitle || gradTitle || entrySignal))) {
    return reject('experience-too-high');
  }
  if (/\b(?:freshers?|(?:new|fresh|recent)[- ](?:grads?|graduates?))\s+(?:are\s+)?not\s+(?:eligible|accepted|considered)\b/i.test(body)) return reject('experience-required-in-description');
  if (body.replace(/\s+/g, ' ').trim().length < 80 && !entrySignal && !explicitZero) return reject('description-too-short');
  if (internTitle) return accept('internship-title');
  if (gradTitle) return accept('graduate-or-entry-title');
  if (entrySignal) return accept('entry-level-description');
  if (explicitZero) return accept('zero-experience-required', 'medium', TECHNICAL_ROLE_TITLE_RE.test(cleanTitle));
  return reject('not-fresher-signal');
}

export function shouldAutoPublish(classification) {
  if (!classification?.fresher) return false;
  if (typeof classification.autoPublish === 'boolean') return classification.autoPublish;
  return classification.confidence === 'high';
}

/* ------------------------------------------------------------------ */
/* Skills                                                              */
/* ------------------------------------------------------------------ */

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Generic aliases ("go", "r", "c") create false positives in normal prose.
const SAFE_ALIAS_OVERRIDES = {
  Go: ['golang', 'go language', 'go developer', 'go engineer', 'go backend'],
  R: ['r programming', 'r language', 'rstats', 'r studio'],
  C: ['c programming', 'c language', 'c developer', 'c engineer'],
};

const SKILL_MATCHERS = SKILL_CATALOG.map(([canonical, aliases]) => {
  const usable = (SAFE_ALIAS_OVERRIDES[canonical] || aliases)
    .filter((alias) => String(alias).length >= 2 || canonical === 'C++' || canonical === 'C#')
    .filter((alias) => !['ai', 'ml', 'ds', 'api'].includes(String(alias).toLowerCase()) || canonical === 'AI');
  return {
    canonical,
    patterns: usable.map((alias) => new RegExp(`(^|[^a-z0-9+#])${escapeRegex(alias)}(?=$|[^a-z0-9+#])`, 'i')),
  };
});

/** Detect known skills in a posting, most specific first, capped for storage. */
export function extractJobSkills(text, limit = 18) {
  const source = String(text || '');
  if (!source) return [];
  const found = [];
  for (const skill of SKILL_MATCHERS) {
    if (skill.patterns.some((pattern) => pattern.test(source))) found.push(skill.canonical);
    if (found.length >= limit) break;
  }
  return found;
}

/* ------------------------------------------------------------------ */
/* Record shape shared by jobs.json and the frontend                   */
/* ------------------------------------------------------------------ */

function employmentTypeLabel(raw, classification) {
  const source = `${raw.employmentType || ''} ${raw.commitment || ''}`.trim();
  if (classification?.reason === 'internship-title' || /\b(intern|internship)\b/i.test(source)) return 'Internship';
  if (/\b(part[- ]?time)\b/i.test(source)) return 'Part Time';
  if (/\b(contract|contractor|temporary|temp|freelance)\b/i.test(source)) return 'Contract';
  if (/\b(intern|internship|trainee|apprentice)\b/i.test(source)) return 'Internship';
  return 'Full Time';
}

function workModeFor(raw, location) {
  const work = `${raw.workplaceType || ''} ${raw.location || ''} ${raw.employmentType || ''}`.toLowerCase();
  if (raw.isRemote === true || /\bremote\b/.test(work)) return 'Remote';
  if (/\bhybrid\b/.test(work)) return 'Hybrid';
  return location || 'On-site';
}

export function buildJobRecord(raw, { source = {}, now = new Date(), classification = null, id = '' } = {}) {
  const nowIso = new Date(now).toISOString();
  const role = cleanOneLine(raw.role || raw.title, 180) || 'Fresher Role';
  const company = cleanCompanyName(raw.company || source.name || source.token, 'Company').slice(0, 120);
  const description = String(raw.description || '').slice(0, 24000);
  const cls = classification || classifyFresher({ title: role, description, employmentType: raw.employmentType, workplaceType: raw.workplaceType });
  const location = cleanOneLine(raw.location || (raw.isRemote ? 'Remote' : 'India'), 160) || 'India';
  const type = employmentTypeLabel(raw, cls);
  const workMode = workModeFor(raw, location);
  const skills = extractJobSkills(`${role}\n${description}`);
  const minYears = Math.max(0, Math.min(2, Number(cls.minYears) || 0));
  const postedAt = parseDate(raw.postedAt, nowIso) || nowIso;
  const applyLink = String(raw.applyLink || raw.sourceUrl || '').trim();
  const sourceUrl = String(raw.sourceUrl || applyLink).trim();

  const rawLogo = String(raw.logo || '').trim();
  const logoDomain = companyDomainFromName(company);
  const logo = rawLogo && !isAtsLogoUrl(rawLogo)
    ? rawLogo
    : (logoDomain ? `https://logos.hunter.io/${logoDomain}` : '');

  return {
    id: id || raw.id || '',
    logo,
    role,
    company,
    filters: {
      experience: 'Freshers',
      visibility: 'Confidential',
      workMode,
      type,
      category: 'Freshers',
      location,
      experienceLabel: type === 'Internship' ? 'Internship' : (minYears <= 0 ? '0-1 years' : '0-2 years'),
      experienceMin: minYears,
      experienceMax: Math.max(minYears + 1, cls.maxYears || (minYears <= 0 ? 1 : 2)),
    },
    mustHaveSkills: skills.slice(0, 9),
    goodToHaveSkills: skills.slice(9, 18),
    applyLink,
    description,
    jobDetails: [],
    sourceUrl,
    postedAt,
    postedBy: { id: 'job-feed', email: '', name: 'Hamzooh Job Feed' },
    source: 'auto',
    ingestion: {
      provider: source.provider || raw.provider || '',
      sourceId: source.id || (source.provider && source.token ? `${source.provider}:${source.token}` : ''),
      feedJobId: String(raw.feedId || raw.id || ''),
      confidence: cls.confidence,
      autoPublish: shouldAutoPublish(cls),
      reason: cls.reason,
      status: shouldAutoPublish(cls) ? 'published' : 'pending-review',
      firstSeenAt: nowIso,
      lastSeenAt: nowIso,
      misses: 0,
    },
  };
}

/** A public job link must be http(s) and not a generic careers home page. */
export function isUsableApplyLink(value) {
  try {
    const url = new URL(String(value || ''));
    if (!/^https?:$/i.test(url.protocol)) return false;
    return Boolean(url.hostname && url.hostname.includes('.'));
  } catch {
    return false;
  }
}
