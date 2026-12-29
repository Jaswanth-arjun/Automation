// Pure helpers for external-job tailoring. Keep these independent of the web route
// so extraction and scoring remain deterministic and testable.
import {
  SKILL_CATALOG,
  analyzeJobRequirements,
  calculateAtsScore,
  hasSkillMatch,
  hasPartialSkillMatch,
  aliasesForSkill,
  aliasRegex,
} from '../../../../landing-page/src/lib/atsScore.js';
import { cleanCompanyName } from '../../../../landing-page/src/lib/jobIdentity.js';


function text(value) { return String(value || '').replace(/\s+/g, ' ').trim(); }
function decodeJsonLd(raw) {
  const source = String(raw || '')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/\r\n?/g, '\n');
  try { return JSON.parse(source); } catch {}
  // Some job boards print raw line breaks or tabs inside JSON strings, which
  // strict JSON rejects. Escape them inside string values and try again so the
  // posting's own JSON-LD description is still readable.
  try {
    let out = '';
    let inString = false;
    let escaped = false;
    for (const ch of source) {
      if (escaped) { out += ch; escaped = false; continue; }
      if (ch === '\\') { out += ch; escaped = true; continue; }
      if (ch === '"') { inString = !inString; out += ch; continue; }
      if (inString && ch === '\n') { out += '\\n'; continue; }
      if (inString && ch === '\t') { out += '\\t'; continue; }
      out += ch;
    }
    return JSON.parse(out);
  } catch { return null; }
}
function jsonLdObjects(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value.flatMap(jsonLdObjects);
  if (typeof value !== 'object') return [];
  return [value, ...(Array.isArray(value['@graph']) ? value['@graph'].flatMap(jsonLdObjects) : [])];
}
function stripHtml(value) { return text(String(value || '').replace(/<[^>]*>/g, ' ')); }
function isJobPosting(item) { return String(item?.['@type'] || '').toLowerCase().split(/\s+/).includes('jobposting'); }
const JSONLD_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', mdash: '—', ndash: '–',
  hellip: '…', bull: '•', middot: '·', copy: '©', reg: '®', trade: '™',
};
function decodeHtmlEntities(value) {
  return String(value || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, (match, entity) => {
    const lower = entity.toLowerCase();
    if (lower.startsWith('#x')) {
      const code = parseInt(lower.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    if (lower.startsWith('#')) {
      const code = parseInt(lower.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return Object.prototype.hasOwnProperty.call(JSONLD_ENTITIES, lower) ? JSONLD_ENTITIES[lower] : match;
  });
}

export function extractJobPostingJsonLd(html) {
  const candidates = [];
  for (const match of String(html || '').matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    for (const item of jsonLdObjects(decodeJsonLd(match[1]))) if (isJobPosting(item)) candidates.push(item);
  }
  const item = candidates[0];
  if (!item) return null;
  const companyRaw = typeof item.hiringOrganization === 'object' ? item.hiringOrganization.name : item.hiringOrganization;
  let company = cleanCompanyName(decodeHtmlEntities(companyRaw)).replace(/^\d+\s+/, '');
  // Aggregator pages put the board host in hiringOrganization; that is not
  // the employer, so let the page metadata name the company instead.
  if (/^(?:[a-z0-9-]+\.)+(?:com|in|net|org|io|co|ai|dev|app|jobs)$/i.test(company)) company = '';
  const description = decodeHtmlEntities(stripHtml(item.description));
  const title = text(decodeHtmlEntities(item.title || item.name));
  if (!title || !company || description.length < 80) return null;
  return { title, company, description };
}

/**
 * Raw markup of the same JobPosting description. Career sites that render the
 * posting in the browser still publish it here, and the markup keeps the
 * section headings and bullets that formatting needs.
 */
export function extractJobPostingDescriptionHtml(html) {
  for (const match of String(html || '').matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    for (const item of jsonLdObjects(decodeJsonLd(match[1]))) {
      if (isJobPosting(item) && typeof item.description === 'string' && item.description.trim()) return item.description;
    }
  }
  return '';
}

export function validateJobDescription({ title, company, description } = {}) {
  const body = text(description);
  if (body.length < 80) throw new Error('The job description is missing or too short. Paste the complete responsibilities and requirements.');
  if (/^(home|sign in|log in|careers|job search|cookie|access denied|untitled)$/i.test(text(title)) || /access denied|enable javascript|subscribe to continue|buy now|free trial|awswaf|challenge-container|not a robot|captcha/i.test(body.slice(0, 1000))) {
    throw new Error('That page is not a usable job posting. Paste the job description and role title.');
  }
  return { title: text(title) || 'Target role', company: text(company) || 'Target company', description: body };
}

export function keywordsFromJob(description, jobTitle = '') {
  return analyzeJobRequirements(description, jobTitle).allKeywords;
}

/**
 * Keep only the skills this job description actually asks for.
 *
 * The candidate's original resume is never modified. This trims the tailored
 * copy so a real but unrelated technology (a niche message broker, an unused
 * framework) does not take space on the single page. Matching uses the same
 * alias/boundary rules as the ATS engine, so "JS" and "JavaScript" behave the
 * same. Universal foundations (languages, databases, Git, REST, testing) always
 * survive, and non-catalog labels need the exact phrase in the JD.
 */
const SOFT_SKILLS = new Set(['Communication / Teamwork', 'Problem-Solving']);

// Universal engineering foundations that are never "unrelated" to a software
// internship, so they survive even when the posting does not name them.
const CORE_SKILLS = new Set([
  'C', 'C#', 'C++', '.NET', 'Go', 'Java', 'JavaScript', 'TypeScript', 'Python',
  'Rust', 'Ruby', 'PHP', 'Kotlin', 'Swift', 'Scala', 'R', 'SQL', 'MongoDB',
  'PostgreSQL', 'MySQL', 'HTML', 'CSS', 'REST', 'Git', 'Docker', 'CI/CD',
  'Linux/UNIX', 'Operating Systems', 'Object-Oriented Programming (OOP)',
  'Data Structures and Algorithms (DSA)', 'TCP/IP', 'Debugging', 'Testing',
  'Spring Boot', 'Node.js', 'Express.js', 'React', 'Next.js', 'Angular',
  'Vue.js', 'Django', 'Flask', 'FastAPI', 'Hibernate',
]);

function normalizePhrase(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9+#.]+/g, ' ').replace(/\s+/g, ' ').trim();
}

export function filterSkillsToJobRequirements(resume = {}, jobText = '', jobKeywords = []) {
  const jdCorpus = `${jobText || ''}\n${(jobKeywords || []).join(', ')}`.trim();
  if (!jdCorpus) return resume;
  const jdPhrase = ` ${normalizePhrase(jdCorpus)} `;
  // Only trim when the JD actually names a concrete technology. A requisition
  // with no technical signal at all gives nothing to trim against, so the real
  // skill block is left intact.
  const technicalSignals = (jobKeywords || [])
    .map((keyword) => canonicalForToken(keyword))
    .filter((canonical) => canonical && !SOFT_SKILLS.has(canonical));
  if (!technicalSignals.length) return resume;
  const isRelevant = (token) => {
    const value = String(token || '').trim();
    if (!value) return false;
    const canonical = canonicalForToken(value);
    // Soft skills belong in the summary/bullets, not in a technical skills row.
    if (canonical && SOFT_SKILLS.has(canonical)) return false;
    if (canonical && CORE_SKILLS.has(canonical)) return true;
    if (canonical) return hasSkillMatch(jdCorpus, canonical);
    // A non-catalog label ("Event-Driven Architecture", "Feature Flags") is kept
    // only when the posting itself uses that exact phrase.
    return jdPhrase.includes(` ${normalizePhrase(value)} `);
  };
  const splitSkills = (value) => String(value || '')
    .split(/[,;|]+/)
    .map((item) => item.replace(/\([^)]*\)/g, '').trim())
    .filter(Boolean);
  const rows = [];
  let totalTokens = 0;
  for (const row of (resume.skills || [])) {
    const kept = [];
    for (const token of splitSkills(row.value)) {
      totalTokens += 1;
      if (!isRelevant(token)) continue;
      if (kept.some((item) => item.toLowerCase() === token.toLowerCase())) continue;
      kept.push(token);
    }
    if (kept.length) rows.push({ ...row, value: kept.join(', ') });
  }
  const keptCount = rows.reduce((sum, row) => sum + row.value.split(/,\s*/).length, 0);
  // A JD that names only a skill or two (or a generic requisition) must not gut
  // the block down to nothing: keep the candidate's real skills in that case.
  if (!rows.length || (keptCount < 3 && totalTokens > keptCount)) return resume;
  return { ...resume, skills: rows };
}

function canonicalForToken(token) {
  const value = String(token || '').trim();
  if (!value) return '';
  const hit = SKILL_CATALOG.find(([, aliases]) => aliases.some((alias) => aliasRegex(alias).test(value)));
  return hit ? hit[0] : '';
}
function aliasesFor(canonical) {
  return aliasesForSkill(canonical);
}
function aliasPattern(alias) {
  return aliasRegex(alias);
}
export function keywordMatches(body, canonical) {
  return hasSkillMatch(body, canonical);
}
function matchingAlias(body, canonical) {
  const value = String(body || '');
  return aliasesFor(canonical).find((alias) => aliasPattern(alias).test(value)) || '';
}
function hasAlias(body, canonical) {
  return hasSkillMatch(body, canonical);
}
function hasPartial(body, canonical) {
  return hasPartialSkillMatch(body, canonical);
}
export function calculateKeywordCoverage(jobKeywords, beforeText, afterText, options = {}) {
  const { jobDescription = '', jobTitle = '', pageCount = null } = options || {};
  // Every keyword the caller has for this job is audited — catalog matches are
  // canonicalised elsewhere, but a keyword the user added must never be
  // silently filtered out of the report.
  const keywords = [...new Map((jobKeywords || [])
    .map((key) => String(key || '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .map((key) => [key.toLowerCase(), key])).values()];
  const before = String(beforeText || ''), after = String(afterText || '');
  const matchedBefore = keywords.filter((key) => hasAlias(before, key));
  const matchedAfter = keywords.filter((key) => hasAlias(after, key));
  const partialBefore = keywords.filter((key) => !matchedBefore.includes(key) && hasPartial(before, key));
  const partialAfter = keywords.filter((key) => !matchedAfter.includes(key) && hasPartial(after, key));
  const missing = keywords.filter((key) => !matchedAfter.includes(key) && !partialAfter.includes(key));
  const evidence = Object.fromEntries(keywords.map((key) => {
    const snippet = (body, present) => {
      if (!present) return '';
      const alias = matchingAlias(body, key);
      const index = alias ? body.toLowerCase().indexOf(alias.toLowerCase()) : -1;
      return index < 0 ? '' : body.slice(Math.max(0, index - 40), index + alias.length + 80);
    };
    return [key, { before: snippet(before, matchedBefore.includes(key)), after: snippet(after, matchedAfter.includes(key)) }];
  }));

  const beforeAts = calculateAtsScore({
    resumeText: before,
    jobDescription,
    jobKeywords: keywords,
    matchedKeywords: matchedBefore,
    partialKeywords: partialBefore,
    jobTitle,
  });
  const afterAts = calculateAtsScore({
    resumeText: after,
    jobDescription,
    jobKeywords: keywords,
    matchedKeywords: matchedAfter,
    partialKeywords: partialAfter,
    jobTitle,
    pageCount,
  });

  return {
    scoringVersion: afterAts.version,
    scoreCap: afterAts.cap,
    requirementsCount: keywords.length,
    jobKeywords: keywords,
    evidence,
    matchedKeywordsBefore: matchedBefore,
    matchedKeywordsAfter: matchedAfter,
    matchedKeywords: matchedAfter,
    partialKeywordsBefore: partialBefore,
    partialKeywordsAfter: partialAfter,
    addedKeywords: matchedAfter.filter((key) => !matchedBefore.includes(key)),
    removedKeywords: matchedBefore.filter((key) => !matchedAfter.includes(key) && !partialAfter.includes(key)),
    missingKeywords: missing,
    criticalMissingSkills: afterAts.criticalMissingSkills || [],
    preferredMissingSkills: afterAts.preferredMissingSkills || [],
    unverifiedSkills: afterAts.unverifiedSkills || [],
    achievable90Plus: afterAts.achievable90Plus,
    gapExplanation: afterAts.gapExplanation || [],
    breakdownBefore: beforeAts.breakdown || {},
    breakdownAfter: afterAts.breakdown || {},
    breakdown: afterAts.breakdown || {},
    weights: afterAts.weights,
    beforeScore: beforeAts.score,
    afterScore: afterAts.score,
    scoreDelta: afterAts.score - beforeAts.score,
    calculatedAt: new Date().toISOString(),
    hasRequirements: keywords.length > 0,
  };
}

/**
 * Close a JSON document that a model cut short: drop the incomplete trailing
 * element, then append the brackets that are still open.
 */
function closeOpenJson(text) {
  const source = String(text || '');
  const stack = [];
  let inString = false;
  let escaped = false;
  let lastSafe = -1;
  let lastSafeStack = '';

  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') { inString = true; continue; }
    if (char === '{' || char === '[') { stack.push(char); continue; }
    if (char === '}' || char === ']') { stack.pop(); continue; }
    if (char === ',' && stack.length) {
      // Everything before this comma is complete; remember where to cut back to.
      lastSafe = index;
      lastSafeStack = stack.join('');
    }
  }

  const closers = (open) => [...open].reverse().map((char) => (char === '{' ? '}' : ']')).join('');
  const trimmed = source.replace(/[\s,]*$/, '');
  if (!inString && !stack.length) return trimmed;
  if (lastSafe > 0) return `${source.slice(0, lastSafe)}${closers(lastSafeStack)}`;
  return trimmed ? `${trimmed}${closers(stack.join(''))}` : '';
}

/**
 * Parse a model reply that should be JSON. Handles stray control characters,
 * trailing commas and replies that were truncated before the closing braces.
 */
export function parseModelJson(raw) {
  const text = String(raw || '');
  const start = text.indexOf('{');
  if (start < 0) throw new Error('The model did not return JSON.');
  const body = text.slice(start);
  const candidates = [body, body.slice(0, body.lastIndexOf('}') + 1)];

  for (const candidate of candidates) {
    if (!candidate) continue;
    try { return JSON.parse(candidate); } catch { /* try a cleaned copy */ }
    const cleaned = candidate
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, ' ')
      .replace(/,\s*([}\]])/g, '$1');
    try { return JSON.parse(cleaned); } catch { /* try to close it */ }
  }

  const salvaged = closeOpenJson(body);
  if (salvaged) {
    try { return JSON.parse(salvaged); } catch { /* fall through */ }
  }
  throw new Error('The model returned malformed JSON.');
}

export function validateTailoredResume(value, evidence = '') {
  if (!value || typeof value !== 'object' || typeof value.summary !== 'string' || !Array.isArray(value.skills)) throw new Error('The tailoring model returned an invalid resume. Please retry.');
  for (const key of ['internships', 'projects', 'education', 'extras']) if (value[key] !== undefined && !Array.isArray(value[key])) throw new Error(`The tailoring model returned invalid ${key} data.`);
  // Some models answer with `experience` instead of `internships`, or send an
  // empty `internships` plus a filled `experience`. Accept both so the section
  // is never dropped from the rendered resume.
  const experience = Array.isArray(value.experience) ? value.experience : [];
  if (!Array.isArray(value.internships) || !value.internships.length) {
    if (experience.length) value.internships = experience;
  }
  if (value.experience !== undefined) delete value.experience;
  // Skill relevance is enforced later in the route: the model may keep a real
  // skill, but the tailored copy is trimmed to the JD's requirements and no
  // unsupported technical skill is allowed to survive the final pass.
  return value;
}
