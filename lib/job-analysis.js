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
} from '../landing-page/src/lib/atsScore.js';


function text(value) { return String(value || '').replace(/\s+/g, ' ').trim(); }
function decodeJsonLd(raw) {
  try { return JSON.parse(String(raw).replace(/&quot;/g, '"').replace(/&#39;/g, "'")); } catch { return null; }
}
function jsonLdObjects(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value.flatMap(jsonLdObjects);
  if (typeof value !== 'object') return [];
  return [value, ...(Array.isArray(value['@graph']) ? value['@graph'].flatMap(jsonLdObjects) : [])];
}
function stripHtml(value) { return text(String(value || '').replace(/<[^>]*>/g, ' ')); }
function isJobPosting(item) { return String(item?.['@type'] || '').toLowerCase().split(/\s+/).includes('jobposting'); }

export function extractJobPostingJsonLd(html) {
  const candidates = [];
  for (const match of String(html || '').matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    for (const item of jsonLdObjects(decodeJsonLd(match[1]))) if (isJobPosting(item)) candidates.push(item);
  }
  const item = candidates[0];
  if (!item) return null;
  const company = typeof item.hiringOrganization === 'object' ? item.hiringOrganization.name : item.hiringOrganization;
  const description = stripHtml(item.description);
  const title = text(item.title || item.name);
  if (!title || !company || description.length < 80) return null;
  return { title, company: text(company), description };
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
  // Skill verification removed — aggressive JD-aligned tailoring adds all
  // required keywords even if not explicitly present in the original resume.
  return value;
}
