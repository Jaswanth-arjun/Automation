import { SKILL_CATALOG } from '../../landing-page/src/lib/atsScore.js';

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

const NON_INDIA_RE = /\b(united states|usa|u\.s\.a?\.?|us only|us-remote|remote us|\bus\b|canada|united kingdom|uk|england|london|europe|emea|germany|france|spain|netherlands|ireland|poland|sweden|switzerland|australia|new zealand|singapore|japan|tokyo|china|hong kong|south korea|brazil|mexico|argentina|colombia|chile|south africa|nigeria|kenya|egypt|israel|dubai|uae|saudi|qatar|new york|san francisco|seattle|austin|boston|chicago|los angeles|toronto|vancouver|berlin|paris|amsterdam|dublin|sydney|melbourne)\b/i;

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

const SENIOR_TITLE_RE = /\b(senior|sr\.?|staff|principal|lead|manager|director|head|architect|vp|vice president|chief|officer|president|distinguished|fellow|partner|consultant ii|specialist [ivx]+)\b/i;
const LEVEL_SUFFIX_RE = /\b(?:engineer|developer|sde|swe|analyst|consultant|scientist|designer|architect)\s*(?:[-–]\s*)?(?:ii|iii|iv|2|3|4|5)\b/i;
const INTERN_TITLE_RE = /\b(intern|internship|trainee|apprentice|apprenticeship|co-op|placement)\b/i;
const GRAD_TITLE_RE = /\b(fresher|freshers|new grad|new graduate|graduate|recent grad|recent graduate|entry[- ]level|early career|campus|junior|software engineer i\b|sde\s*[-]?\s*1\b|sde1\b|engineer i\b|developer i\b|analyst i\b|associate software|associate engineer|associate developer|associate data|2026 batch|2027 batch)\b/i;
const GENERIC_ROLE_TITLE_RE = /\b(engineer|developer|software|sde|swe|data|analyst|scientist|designer|product|marketing|sales|support|operations|finance|hr|recruit|content|business|consultant|associate|technician|qa|test|devops|cloud|security|programmer|coder|web|mobile|frontend|backend|full[- ]?stack|ai|ml|machine learning)\b/i;
// Technical/engineering fresher titles are the safest auto-publish segment:
// profile matching will only show them to candidates whose skills fit, while
// non-technical generic titles without an explicit fresher signal stay in the
// smaller admin review queue.
const TECHNICAL_ROLE_TITLE_RE = /\b(engineer|engineering|developer|software|sde|swe|programmer|coder|web|frontend|front[- ]end|backend|back[- ]end|full[- ]?stack|mobile|android|ios|flutter|data|analyst|analytics|scientist|machine learning|ai|ml|devops|cloud|security|cyber|qa|quality assurance|test|sdet|database|platform|infrastructure|systems?|technical|it|solution|solutions|architect|computer|python|java|javascript|react|node|ui\/ux|finops)\b/i;
const ENTRY_SIGNAL_RE = /\b(fresher|freshers|new grad|new graduate|recent graduate|recent grad|entry[- ]level|early career|campus hire|campus hiring|graduate program|graduate scheme|trainee program|apprenticeship|no prior (?:work )?experience|no previous (?:work )?experience|final year|2026 batch|2027 batch|2026 passout|2027 passout|0\s*(?:-|–|—|to)\s*[12]\s*(?:years?|yrs?)|0\s*\+?\s*(?:years?|yrs?)\s+(?:of\s+)?(?:professional\s+|relevant\s+|industry\s+)?experience)\b/i;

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
  if (/\b(?:over|more than)\s*$/.test(before)) return true;
  return false;
}

export function extractMinExperienceYears(text) {
  const source = String(text || '');
  let min = 0;
  // Ranges such as "0-2 years" carry their lower bound as the minimum. Record
  // their spans so the single-number patterns below cannot re-read the upper
  // bound ("2 years experience") as a minimum.
  const rangeSpans = [];
  const rangePattern = /(\d+(?:\.\d+)?)\s*(?:-|–|—|to)\s*(\d+(?:\.\d+)?)\s*\+?\s*(?:years?|yrs?)\b/gi;
  let rangeMatch = rangePattern.exec(source);
  while (rangeMatch) {
    const value = Number(rangeMatch[1]);
    if (Number.isFinite(value) && value >= 0 && value <= 20) min = Math.max(min, value);
    rangeSpans.push([rangeMatch.index, rangeMatch.index + rangeMatch[0].length]);
    rangeMatch = rangePattern.exec(source);
  }
  const inRangeSpan = (index) => rangeSpans.some(([start, end]) => index >= start && index < end);
  const patterns = [
    /(\d+(?:\.\d+)?)\s*\+\s*(?:years?|yrs?)\b[^.\n]{0,35}(?:experience|exp\b)/gi,
    /(?:minimum|at least|min\.?|requires?)\s*(?:of\s*)?(\d+(?:\.\d+)?)\s*\+?\s*(?:years?|yrs?)\b/gi,
    /(\d+(?:\.\d+)?)\s*\+?\s*(?:years?|yrs?)\s+(?:of\s+)?(?:professional\s+|relevant\s+|hands[- ]on\s+|industry\s+|full[- ]time\s+)?experience\b/gi,
    /experience(?:\s+required)?\s*[:\-–]\s*(\d+(?:\.\d+)?)\s*\+?\s*(?:years?|yrs?)/gi,
    /(\d+(?:\.\d+)?)\s*\+?\s*(?:years?|yrs?)\s+(?:of\s+)?experience\s+(?:in|with)\b/gi,
  ];
  for (const pattern of patterns) {
    let match = pattern.exec(source);
    while (match) {
      const value = Number(match[1]);
      if (!inRangeSpan(match.index) && !isCompanyBoilerplate(source, match) && Number.isFinite(value) && value >= 0 && value <= 20) {
        min = Math.max(min, value);
      }
      match = pattern.exec(source);
    }
  }
  return min;
}

function parseMaxExperienceYears(text) {
  const source = String(text || '');
  let max = null;
  const ranges = [/(\d+(?:\.\d+)?)\s*(?:-|–|—|to)\s*(\d+(?:\.\d+)?)\s*\+?\s*(?:years?|yrs?)\b/gi];
  for (const pattern of ranges) {
    let match = pattern.exec(source);
    while (match) {
      const high = Number(match[2]);
      if (Number.isFinite(high) && high <= 20) max = max === null ? high : Math.max(max, high);
      match = pattern.exec(source);
    }
  }
  return max;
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
  workplaceType = '',
} = {}) {
  const cleanTitle = cleanOneLine(title, 180);
  const body = String(description || '');
  const combined = `${cleanTitle}\n${body}`;
  const titleLower = cleanTitle.toLowerCase();
  const typeLower = String(employmentType || '').toLowerCase();
  const rawMinYears = extractMinExperienceYears(combined);
  const maxYears = parseMaxExperienceYears(combined);
  const seniorTitle = SENIOR_TITLE_RE.test(cleanTitle) || LEVEL_SUFFIX_RE.test(cleanTitle);
  const internTitle = INTERN_TITLE_RE.test(cleanTitle) || /\b(intern|internship)\b/i.test(typeLower);
  const gradTitle = GRAD_TITLE_RE.test(cleanTitle);
  const entrySignal = ENTRY_SIGNAL_RE.test(body);
  const genericRoleTitle = GENERIC_ROLE_TITLE_RE.test(titleLower);
  const technicalRoleTitle = TECHNICAL_ROLE_TITLE_RE.test(titleLower);

  if (body.replace(/\s+/g, ' ').trim().length < 80) {
    return { fresher: false, confidence: 'none', reason: 'description-too-short', autoPublish: false, minYears: rawMinYears, maxYears, signals: [] };
  }
  if (seniorTitle) {
    return { fresher: false, confidence: 'none', reason: 'senior-title', autoPublish: false, minYears: rawMinYears, maxYears, signals: [] };
  }

  const signals = [];
  if (internTitle) signals.push('internship-title');
  if (gradTitle) signals.push('graduate-or-entry-title');
  if (entrySignal) signals.push('entry-level-description');
  if (technicalRoleTitle) signals.push('technical-role-title');
  if (rawMinYears === 0) signals.push('zero-min-experience');
  if (rawMinYears > 0) signals.push(`${rawMinYears}+-years-min`);
  if (parseMaxExperienceYears(body) !== null && parseMaxExperienceYears(body) <= 2) signals.push('early-career-range');

  // A genuine internship title wins over boilerplate "10+ years" company text.
  if (internTitle) {
    const minYears = Math.min(rawMinYears, 1);
    return { fresher: true, confidence: 'high', reason: 'internship-title', autoPublish: true, minYears, maxYears, signals };
  }
  if (rawMinYears >= 3) {
    return { fresher: false, confidence: 'none', reason: 'experience-too-high', autoPublish: false, minYears: rawMinYears, maxYears, signals };
  }
  if (gradTitle) {
    if (rawMinYears > 2) {
      return { fresher: false, confidence: 'none', reason: 'experience-too-high', autoPublish: false, minYears: rawMinYears, maxYears, signals };
    }
    return { fresher: true, confidence: 'high', reason: 'graduate-or-entry-title', autoPublish: true, minYears: rawMinYears, maxYears, signals };
  }
  if (entrySignal) {
    if (rawMinYears <= 1) {
      return { fresher: true, confidence: 'high', reason: 'entry-level-description', autoPublish: true, minYears: rawMinYears, maxYears, signals };
    }
    if (rawMinYears <= 2) {
      return { fresher: true, confidence: 'medium', reason: 'early-career-description', autoPublish: true, minYears: rawMinYears, maxYears, signals };
    }
  }
  if (genericRoleTitle && rawMinYears <= 1) {
    // Technical roles with no stated minimum (or a 1-year minimum) are
    // auto-published; matching keeps them out of unrelated users' dashboards.
    // Non-technical generic titles wait for a quick admin sanity check.
    const confidence = 'medium';
    return {
      fresher: true,
      confidence,
      reason: rawMinYears === 0 ? 'no-minimum-stated' : 'one-year-early-career',
      autoPublish: technicalRoleTitle,
      minYears: rawMinYears,
      maxYears,
      signals,
    };
  }
  return { fresher: false, confidence: 'none', reason: 'not-fresher-signal', autoPublish: false, minYears: rawMinYears, maxYears, signals };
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
  const company = cleanOneLine(raw.company || source.name || source.token, 120) || 'Company';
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

  return {
    id: id || raw.id || '',
    logo: String(raw.logo || '').trim(),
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
