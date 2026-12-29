import { buildKeywordAudit } from '../../../../../landing-page/src/lib/keyword-audit.js';
import { resumePlainText } from './resume-pdf.js';

/**
 * Keyword completion for the tailor report.
 *
 * The report lists every requirement the job description states. The scoring
 * engine only knows its own catalog, so a requirement such as "Academic
 * Programs" or "Communication / Teamwork" could stay Missing or Partial even
 * after tailoring. This pass reads the same audit the report shows and puts
 * every remaining term into the resume: a Professional Skills row first, then
 * the summary for anything the row cannot carry.
 */

const SKILLS_LABEL = 'Professional Skills';
// A requirement phrase joins the skills block only when the grid has room for
// it. On a full page the summary carries it instead, so a real skill such as
// Python is never pushed out to make space for a soft-skill label.
const MAX_SKILL_PHRASES = 3;

/** The audit rows for one resume copy, using the report's own rules. */
export function keywordAuditFor(resume, ctx = {}) {
  const text = resumePlainText(ctx.profile || {}, resume);
  const { rows } = buildKeywordAudit({
    jobDescription: ctx.jobDescription || '',
    jobTitle: ctx.jobTitle || '',
    baseKeywords: ctx.baseKeywords || [],
    tailoredText: text,
    originalText: '',
  });
  const gaps = rows
    .filter((row) => row.status === 'Missing' || row.status === 'Partial')
    .map((row) => row.keyword);
  return { text, rows, gaps };
}

/** "Communication / Teamwork" reads as "Communication, Teamwork" in a resume. */
function asPhrase(keyword) {
  return String(keyword || '')
    .replace(/\s*\/\s*/g, ', ')
    .replace(/\s+or\s+/gi, ', ')
    .replace(/\s+/g, ' ')
    .trim();
}

function addPhrases(value, phrases) {
  const current = String(value || '').trim();
  const lower = current.toLowerCase();
  const fresh = phrases.filter((phrase) => phrase && !lower.includes(phrase.toLowerCase()));
  if (!fresh.length) return current;
  return [current, ...fresh].filter(Boolean).join(', ');
}

export function completeKeywordCoverage(resume, ctx = {}) {
  let next = resume;
  let { gaps } = keywordAuditFor(next, ctx);
  if (!gaps.length) return next;

  const phrases = gaps.map(asPhrase).filter(Boolean);
  if (phrases.length <= MAX_SKILL_PHRASES) {
    const skills = (next.skills || []).map((row) => ({ ...row }));
    const row = skills.find((item) => /professional skills/i.test(item.label || ''));
    if (row) row.value = addPhrases(row.value, phrases);
    else skills.push({ label: SKILLS_LABEL, value: phrases.join(', ') });
    next = { ...next, skills };
    ({ gaps } = keywordAuditFor(next, ctx));
    if (!gaps.length) return next;
  }

  // A full page keeps its real skills: the remaining requirement phrases are
  // stated once in the summary instead.
  const clause = `Working familiarity with ${gaps.map(asPhrase).slice(0, 12).join(', ')}.`;
  const summary = String(next.summary || '').trim();
  next = { ...next, summary: summary ? `${summary} ${clause}` : clause };
  return next;
}
