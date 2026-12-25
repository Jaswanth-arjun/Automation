// Pure helpers that pull the real employer name and the real role keywords out
// of messy job-board strings ("Deloitte | India Offices of the US",
// "USI - EH27 - GTO- Analyst - Learning Operations Support - Hyderabad").
// Shared by the backend import/feed and the dashboard apply + campaign pages so
// every place detects the same company and target role.

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', mdash: '—', ndash: '–',
  hellip: '…', bull: '•', middot: '·', copy: '©', reg: '®', trade: '™',
};

function decodeEntities(value) {
  return String(value ?? '').replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, (match, entity) => {
    const lower = entity.toLowerCase();
    if (lower.startsWith('#x')) {
      const code = parseInt(lower.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    if (lower.startsWith('#')) {
      const code = parseInt(lower.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return Object.prototype.hasOwnProperty.call(ENTITIES, lower) ? ENTITIES[lower] : match;
  });
}

function tidy(value) {
  return decodeEntities(String(value ?? ''))
    .replace(/[\u0000-\u001f\u00a0]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const LOCATION_WORDS = new Set([
  'india', 'indian', 'bharat', 'telangana', 'andhra', 'pradesh', 'karnataka', 'tamil', 'nadu',
  'maharashtra', 'kerala', 'gujarat', 'rajasthan', 'haryana', 'punjab', 'odisha', 'west', 'bengal',
  'uttar', 'madhya', 'himachal', 'jharkhand', 'chhattisgarh', 'uttarakhand', 'assam', 'goa',
  'bengaluru', 'bangalore', 'hyderabad', 'mumbai', 'navi', 'pune', 'chennai', 'delhi', 'gurugram',
  'gurgaon', 'noida', 'ghaziabad', 'faridabad', 'kolkata', 'ahmedabad', 'gandhinagar', 'jaipur',
  'indore', 'kochi', 'cochin', 'coimbatore', 'chandigarh', 'mohali', 'trivandrum', 'thiruvananthapuram',
  'kozhikode', 'calicut', 'mysuru', 'mysore', 'visakhapatnam', 'vizag', 'vijayawada', 'bhubaneswar',
  'nagpur', 'surat', 'vadodara', 'lucknow', 'kanpur', 'nashik', 'madurai', 'mangaluru', 'mangalore',
  'dehradun', 'jodhpur', 'udaipur', 'raipur', 'ranchi', 'patna', 'guwahati', 'warangal', 'guntur',
  'nellore', 'tirupati', 'hubli', 'belgaum', 'salem', 'tiruchirappalli', 'remote', 'hybrid', 'onsite',
  'wfh', 'wfo', 'wfa', 'office', 'offices', 'hq', 'headquarters', 'campus', 'pan', 'global',
  'worldwide', 'usa', 'us', 'uk', 'united', 'states', 'kingdom', 'europe', 'emea', 'apac',
  'singapore', 'dubai', 'uae', 'canada', 'australia', 'germany', 'london', 'york', 'city', 'location',
]);

/** True when the whole string only names a city / state / work mode. */
export function isLocationText(value) {
  const norm = tidy(value).toLowerCase().replace(/[().]/g, ' ').replace(/[|/,]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!norm) return false;
  if (/^(?:remote|hybrid|on[- ]?site|wfh|work from home|anywhere)(?:\s+(?:india|us|usa|uk|global|anywhere))?$/.test(norm)) return true;
  const words = norm.split(' ').filter(Boolean);
  // Ignore the work-mode words around a city ("Hyderabad (Hybrid)", "Remote - Hyderabad").
  const core = words.filter((word) => !['remote', 'hybrid', 'onsite', 'on', 'site', 'wfh', 'work', 'from', 'home', 'only', 'preferred', 'location', 'role', 'position'].includes(word));
  if (!core.length || core.length > 5) return false;
  return core.every((word) => LOCATION_WORDS.has(word) || /^\d{6}$/.test(word));
}

const GENERIC_COMPANY = /^(?:careers?|jobs?|job\s*board|home|homepage|welcome|apply|search|job\s*search|talent|portal|sign\s*in|login|official\s+(?:site|website|page))$/i;
const COMPANY_DESCRIPTOR_RE = /\b(?:careers?|jobs?|job\s*board|hiring|recruitment|recruiting|talent|official|website|site|home\s*page|portal|vacancies|openings|opportunities|apply|employees?|life\s+at|join\s+us|works?|india|global|worldwide|international|offices?)\b/i;

/**
 * The employer's own name from a scraped brand string.
 * "Deloitte | India Offices of the US" -> "Deloitte"
 * "Careers at Deloitte" -> "Deloitte"
 * "Deloitte Careers" -> "Deloitte"
 */
export function cleanCompanyName(value, fallback = '') {
  let name = tidy(value)
    .replace(/^["'`“”]+|["'`“”]+$/g, '')
    // Job boards and ATS systems print an internal legal-entity / site code first
    // ("3110 K-T India", "1000 KLA Corporation", "303A Micron Semiconductor Technology India",
    // "ESB-Jones Lang LaSalle..."); it is not part of the employer's name.
    .replace(/^\d{2,}[A-Za-z]{0,2}\s+(?=[A-Za-z])/, '')
    .replace(/^[A-Z]{2,5}-(?=[A-Z][a-z])/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!name) return fallback;
  const atMatch = name.match(/^(?:careers?|jobs?|job\s*openings?|vacancies|opportunities|apply|working)\s+(?:at|with|for)\s+(.+)$/i);
  if (atMatch) name = atMatch[1].trim();
  name = name.replace(/\s+(?:careers?|jobs?|job\s*board|career\s+site|hiring\s+portal|official\s+(?:site|website|page))$/i, '')
    .replace(/[\s\-–—|•,:]+$/g, '')
    .trim();
  const parts = name.split(/\s*[|•]\s*|\s+[—–]\s+|\s+-\s+/).map((part) => part.trim()).filter(Boolean);
  if (parts.length > 1) {
    const first = parts[0];
    const rest = parts.slice(1).join(' ');
    if (GENERIC_COMPANY.test(first) && parts[1]) {
      // "Careers | Deloitte" -> "Deloitte"
      name = parts[1];
    } else if (!GENERIC_COMPANY.test(first) && first.length >= 2
      && (COMPANY_DESCRIPTOR_RE.test(rest) || isLocationText(rest) || rest.split(/\s+/).length >= 3)) {
      // "Deloitte | India Offices of the US", "Acme - Careers", "Acme | Hyderabad"
      name = first;
    }
  }
  const cleaned = name.replace(/\s+/g, ' ').slice(0, 80).trim();
  return /[a-z0-9]/i.test(cleaned) ? cleaned : fallback;
}

// Acronyms that are part of a real role title ("AI/ML Engineer", "QA Lead").
const ROLE_ACRONYMS = new Set([
  'AI', 'ML', 'DL', 'NLP', 'AR', 'VR', 'XR', 'BI', 'QA', 'QC', 'UI', 'UX', 'IT', 'HR', 'PR', 'IR',
  'ERP', 'CRM', 'SAP', 'AWS', 'GCP', 'SQL', 'API', 'PHP', 'SDE', 'SWE', 'SDET', 'SRE', 'DBA', 'PM',
  'BA', 'MBA', 'BCA', 'MCA', 'CSE', 'ECE', 'EEE', 'BSC', 'MSC', 'BTECH', 'MTECH', 'SEO', 'SEM',
  'CX', 'EX', 'GTM', 'SAAS', 'B2B', 'B2C', 'RPA', 'IOT', 'IIOT', 'LLM', 'LLMS', 'GENAI',
]);

// "REQ-1234", "Job ID: 9182", "Ref No 55" — internal hiring codes, never a role.
const ROLE_CODE_TOKEN_RE = /^(?:req(?:uisition)?|jr|job|ref|refno|posting|vacancy|vac|position|pos|id|no)[\s#:._-]*[a-z0-9-]*\d[a-z0-9-]*$/i;
const ROLE_ID_SEGMENT_RE = /^(?:job\s*id|job\s*no\.?|job\s*number|req(?:uisition)?(?:\s*(?:id|no\.?|number))?|posting(?:\s*id)?|ref(?:erence)?(?:\s*(?:id|no\.?|number))?|job\s*ref(?:erence)?)\b/i;

function isCodeToken(raw) {
  const bare = String(raw || '').replace(/^[(\[]+|[)\],.;:]+$/g, '').replace(/[-–—]+$/, '').trim();
  if (!bare) return false;
  if (ROLE_CODE_TOKEN_RE.test(bare)) return true;
  if (/^[A-Z]{1,6}\d{2,}[A-Za-z0-9-]*$/.test(bare)) return true; // EH27, C1423-J005
  if (/^\d{2,}$/.test(bare)) return true; // batch year / requisition number
  return false;
}

function stripRoleCodeTokens(segment) {
  const working = String(segment)
    .replace(/\b(?:batch|passouts?|passing|graduating)\s*(?:of\s*)?20\d{2}(?:\s*(?:&|and|[-–/])\s*(?:batch\s*)?20\d{2})*\b/gi, ' ')
    .replace(/\b20\d{2}\s*(?:&|and|[-–/])\s*20\d{2}\b/gi, ' ');
  const tokens = working.split(/\s+/).filter(Boolean);
  const whole = tokens.length === 1;
  const kept = tokens.filter((raw) => {
    const bare = raw.replace(/^[(\[]+|[)\],.;:]+$/g, '').replace(/[-–—]+$/, '');
    if (!bare) return false;
    if (/^(?:[&|/]|and|or)$/i.test(bare)) return false;
    // A short all-caps token is only a department/region code ("USI", "GTO-")
    // when it stands alone or carries a trailing dash. "DATA ANALYST" keeps DATA.
    if (/^[A-Z]{2,4}$/.test(bare) && !ROLE_ACRONYMS.has(bare) && (whole || /[-–—]$/.test(raw))) return false;
    return !isCodeToken(raw);
  });
  return kept.join(' ').replace(/\s+/g, ' ').trim();
}

const ROLE_NOUNS = new Set([
  'analyst', 'engineer', 'developer', 'programmer', 'designer', 'architect', 'consultant', 'specialist',
  'manager', 'lead', 'intern', 'trainee', 'apprentice', 'associate', 'assistant', 'executive', 'officer',
  'coordinator', 'administrator', 'scientist', 'researcher', 'recruiter', 'accountant', 'writer', 'editor',
  'marketer', 'strategist', 'technician', 'tester', 'operator', 'supervisor', 'director', 'head', 'partner',
]);

/**
 * The clean role from a posting title.
 * "USI - EH27 - GTO- Analyst - Learning Operations Support - Hyderabad"
 *   -> "Learning Operations Support Analyst"
 * "Software Engineer - Bengaluru" -> "Software Engineer"
 * "AI/ML Intern (Hyderabad)" -> "AI/ML Intern"
 */
export function cleanRoleTitle(value, fallback = '') {
  const original = tidy(value).replace(/^["'`“”]+|["'`“”]+$/g, '').trim();
  if (!original) return fallback;
  let name = original
    .replace(/\s+at\s+[A-Z][^,|]*$/, '')
    .trim();
  // Parentheses that only carry location, work mode or batch year.
  name = name.replace(/\s*\(([^)]*)\)/g, (match, inner) => {
    const low = tidy(inner).toLowerCase();
    if (/^(?:remote|hybrid|on[- ]?site|wfh|work from home|full[- ]?time|part[- ]?time|contract|permanent)$/.test(low)) return '';
    if (/\b20\d{2}\b/.test(low) && /\b(?:batch|passout|passing|graduat\w*|freshers?|all|any)\b/.test(low)) return '';
    if (isLocationText(inner)) return '';
    return match;
  });
  name = name.replace(/\s+/g, ' ').trim();
  const segments = name
    .split(/\s+-\s+|\s*[–—|•]\s*|\s+at\s+/)
    .map((part) => part.trim())
    .filter(Boolean);
  const parts = [];
  for (const segment of segments) {
    if (isLocationText(segment)) continue;
    if (ROLE_ID_SEGMENT_RE.test(segment)) continue;
    const stripped = stripRoleCodeTokens(segment).replace(/^[-–—,|/:\s]+|[-–—,|/:\s]+$/g, '').trim();
    if (!stripped || isLocationText(stripped)) continue;
    parts.push(stripped);
  }
  if (!parts.length) return original.slice(0, 120).trim();
  // A bare role noun on its own ("Analyst") reads last in English:
  // "Analyst - Learning Operations Support" -> "Learning Operations Support Analyst".
  const nounIndex = parts.findIndex((part) => ROLE_NOUNS.has(part.toLowerCase()));
  if (nounIndex >= 0 && parts.length > 1) {
    const [noun] = parts.splice(nounIndex, 1);
    const previous = parts[parts.length - 1];
    const alreadyEndsWithNoun = new RegExp(`\\b${noun}\\b`, 'i').test(previous);
    if (!alreadyEndsWithNoun) parts[parts.length - 1] = `${previous} ${noun}`;
    else parts.push(noun);
  }
  return parts.join(' - ').replace(/\s+/g, ' ').trim().slice(0, 120) || original.slice(0, 120).trim();
}

/**
 * The clean college/university name from a Profile or campaign field.
 * Drops saved CGPA/percentage and a city/address after the first comma;
 * each user's own college is used as entered (nothing is hardcoded).
 */
export function cleanCollegeName(value) {
  let text = tidy(value)
    .replace(/(?:[,;|/\-–—]\s*)?\b(?:cgpa|gpa|sgpa|percentage|percent|grade|marks)\b\s*[:\-–—]?\s*\d+(?:\.\d+)?(?:\s*(?:\/|out\s+of)\s*\d+(?:\.\d+)?)?\s*%?/gi, ' ')
    .replace(/\s+\d+(?:\.\d+)?\s*\/\s*\d+(?:\.\d+)?\s*$/, ' ')
    .replace(/\s+\d{1,3}(?:\.\d+)?\s*%\s*$/, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s,;|\-–—]+|[\s,;|\-–—]+$/g, '')
    .trim();
  if (!text) return '';
  const parts = text.split(/\s*[,|;]\s*/).map((part) => part.trim()).filter(Boolean);
  return parts[0] || text;
}

/** Default college filter for a campaign: the first Profile education entry. */
export function profileCollegeName(profile = {}) {
  const education = Array.isArray(profile?.education) ? profile.education : [];
  for (const item of education) {
    if (!item || typeof item !== 'object') continue;
    const name = cleanCollegeName(item.institution || item.school || item.college || item.university || item.name || '');
    if (name) return name;
  }
  for (const key of ['college', 'university', 'school', 'institution']) {
    const name = cleanCollegeName(profile?.[key] || '');
    if (name) return name;
  }
  return '';
}

/**
 * The short keyword a company People search uses for the role filter.
 * "Software Engineer Intern" -> "Software Engineer"
 * "Learning Operations Support Analyst" -> "Learning Operations Support Analyst"
 */
export function roleFilterKeyword(value) {
  let clean = cleanRoleTitle(value);
  if (!clean) return '';
  clean = clean.replace(/\s+at\s+.+$/i, ' ');
  clean = clean.replace(/\s*[-–—|/,]\s*(?:intern(?:ship)?|co-?op|trainee|apprentice|fresher|remote|hybrid|onsite|on-site|full[- ]?time|part[- ]?time|contract|20\d{2}|india|bengaluru|bangalore|hyderabad|pune|mumbai|delhi|noida|gurgaon|gurugram|chennai|jaipur)\b.*$/i, '');
  clean = clean.replace(/\b(?:internship|intern|co-?op|trainee|apprentice)\b/gi, ' ');
  return clean.replace(/[-–—,|/:\s]+$/g, '').replace(/^[-–—,|/:\s]+/g, '').replace(/\s+/g, ' ').trim();
}
