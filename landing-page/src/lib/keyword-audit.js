/**
 * Keyword Analysis for the tailor report.
 *
 * The ATS score keeps its own tight keyword set. This audit is for the report
 * panel: it lists every requirement the job description actually states (the
 * saved job skills plus the requirement bullets and skill lists in the text),
 * and checks each one against the tailored resume. Nothing is invented and no
 * requirement is dropped just because the scoring catalog does not know it.
 */

const BULLET_RE = /^[\s\u2022\u25aa\u25cf\u00b7*\-\u2013\u2014>]*(?:\d+[.)]\s*)?/;
const HEADING_RE = /^(?:#{1,6}\s*)?(?:required|preferred|minimum|basic|technical|professional|core|key|must[- ]have|good[- ]to[- ]have|nice[- ]to[- ]have|desired|skills?|requirements?|qualifications?|competenc(?:y|ies))\b[^.]{0,60}$/i;
// Sections that describe the employer, not the candidate's requirements.
const SKIP_HEADING_RE = /\b(about|benefits?|perks?|life at|why join|equal[- ]opportunit|how to apply|education|degree)\b/i;
const LEAD_IN_RE = /^(?:strong|basic|foundational|good|solid|excellent|proven|hands[- ]on|working|practical|demonstrated|sound|advanced|ability to|exposure to|understanding of|familiarity with|knowledge of|experience (?:with|in)|proficiency in|application of|awareness of|comfort with|capacity to|willingness to)\s+/i;
const NOISE_RE = /\b(?:would|will|should|could|apply|applicants?|students?|these|actual|vary|beneficial|advantageous|based on)\b/i;

const normalize = (value) => String(value || '')
  .toLowerCase()
  .replace(/[^a-z0-9+#. ]+/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

const escapeRe = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Whole-word presence test on the normalized text. */
function hasPhrase(haystack, phrase) {
  const needle = normalize(phrase);
  if (!needle) return false;
  // A sentence-ending period is a word boundary ("Industry Trends."), but a dot
  // that starts a longer word is not ("Node" must not match inside "Node.js").
  return new RegExp(`(^|[^a-z0-9+#.])${escapeRe(needle)}(?![a-z0-9+#])(?!\\.[a-z0-9])`).test(haystack);
}

/** "Communication / Teamwork" is met by either side of the slash. */
function variantsOf(keyword) {
  return String(keyword || '')
    .split(/\s*\/\s*|\s+or\s+/i)
    .map(normalize)
    .filter(Boolean);
}

function presence(haystack, keyword) {
  const parts = variantsOf(keyword);
  if (!parts.length) return 'none';
  if (parts.some((part) => hasPhrase(haystack, part))) return 'exact';
  const words = normalize(keyword).split(' ').filter((word) => word.length > 2);
  if (words.length > 1 && words.some((word) => hasPhrase(haystack, word))) return 'partial';
  return 'none';
}

/** Turn one requirement bullet into a short keyword, or null. */
function keywordFromBullet(line) {
  let text = String(line || '').replace(BULLET_RE, '').trim();
  if (!text) return null;
  // "Basic Project Management: Experience working on..." keeps only the label.
  const colon = text.indexOf(':');
  if (colon > 0 && text.slice(0, colon).trim().split(/\s+/).length <= 5) text = text.slice(0, colon);
  // Drop examples and parentheticals; they are detail, not the keyword.
  text = text.replace(/[()]/g, ' ').split(/\s*(?:,\s*)?(?:such as|e\.g\.|i\.e\.|including|like)\b/i)[0];
  for (let step = 0; step < 4; step += 1) {
    const next = text.replace(LEAD_IN_RE, '').trim();
    if (next === text) break;
    text = next;
  }
  text = text.replace(/[\s.;:,–—-]+$/, '').trim();
  if (!text) return null;
  const words = text.split(/\s+/);
  if (words.length < 1 || words.length > 4) return null;
  if (!/[a-z]{2}/i.test(text)) return null;
  if (NOISE_RE.test(text)) return null;
  if (/^(?:what|why|how|who|where|when|great|good|nice|must|key|bonus|about|other|these|those|our|we|the|or|and|with|to|of|a|an)\b/i.test(text)) return null;
  if (/^(?:(?:technical|soft|professional|core)\s+)?(?:skills?|experience|qualifications?|requirements?|responsibilities)$/i.test(text)) return null;
  if (/\d/.test(text)) return null;
  return text;
}

/**
 * Every keyword the posting asks for: the saved job skills first, then the
 * requirement bullets and lists written in the description.
 */
export function collectJdKeywords({ jobDescription = '', jobTitle = '', baseKeywords = [] } = {}) {
  const found = [];
  const seen = new Set();
  const add = (value) => {
    const text = String(value || '').replace(/\s+/g, ' ').trim();
    const key = normalize(text);
    if (!key || seen.has(key)) return;
    seen.add(key);
    found.push(text);
  };

  (baseKeywords || []).forEach(add);

  const lines = String(jobDescription || '').split(/\r?\n/);
  let inList = false;
  for (const rawLine of lines) {
    const line = String(rawLine || '').replace(BULLET_RE, '').trim();
    if (!line) continue;
    const isMarkdownHeading = /^#{1,6}\s/.test(String(rawLine || '').trim());
    const looksLikeHeading = isMarkdownHeading || (line.length <= 70 && !/[.:;]$/.test(line) && HEADING_RE.test(line));
    if (looksLikeHeading) {
      inList = HEADING_RE.test(line) && !SKIP_HEADING_RE.test(line) && !/\bresponsibilit/i.test(line);
      continue;
    }
    if (!inList) continue;
    // "## Why Drivetrain.ai ?" and closing calls to action end the list.
    if (/^(?:why|apply|sounds|ready|interested|how)\b/i.test(line) || /\?\s*$/.test(line)) { inList = false; continue; }
    if (/[.!?]$/.test(line) && line.split(/\s+/).length > 12 && !line.includes(':')) { inList = false; continue; }
    keywordFromBullet(line) && add(keywordFromBullet(line));
    // "React, Node.js and MongoDB" style lines list several skills.
    if (/[,;|]/.test(line) && line.split(/\s+/).length <= 12) {
      line.split(/[,;|]|\s+and\s+/i)
        .map((part) => part.replace(/\([^)]*\)/g, ' ').replace(/[()]/g, ' ').replace(/\s+/g, ' ').trim())
        .filter(Boolean)
        .map((part) => keywordFromBullet(part))
        .filter(Boolean)
        .forEach(add);
    }
  }

  // Drop a phrase that only extends a keyword we already list
  // ("Data Analysis Skills" after "Data Analysis"), never a real skill that
  // happens to sit inside another one ("SQL" inside "PostgreSQL").
  return found.filter((keyword, index) => {
    const key = normalize(keyword);
    return !found.some((other, otherIndex) => {
      if (otherIndex === index) return false;
      const otherKey = normalize(other);
      if (!otherKey || otherKey === key) return false;
      return key.startsWith(`${otherKey} `) && key.split(' ').length > otherKey.split(' ').length;
    });
  });
}

/**
 * @returns {{ rows: Array<{keyword: string, status: string, tagIcon: string}>, keywords: string[] }}
 */
export function buildKeywordAudit({
  jobDescription = '',
  jobTitle = '',
  baseKeywords = [],
  tailoredText = '',
  originalText = '',
  beforeKeywords = [],
  addedKeywords = [],
} = {}) {
  const keywords = collectJdKeywords({ jobDescription, jobTitle, baseKeywords });
  const after = normalize(tailoredText);
  const before = normalize(originalText);
  const beforeSet = new Set((beforeKeywords || []).map(normalize).filter(Boolean));
  const addedSet = new Set((addedKeywords || []).map(normalize).filter(Boolean));

  const rows = keywords.map((keyword) => {
    const key = normalize(keyword);
    const afterState = presence(after, keyword);
    // Without the original text, fall back to the text audit of the run.
    const beforeState = before
      ? presence(before, keyword)
      : (beforeSet.has(key) ? 'exact' : 'none');
    const wasAdded = addedSet.has(key);
    let status = 'Missing';
    let tagIcon = '⚠';
    if (afterState === 'exact') {
      // No source text at all: a keyword the run did not add was already there.
      status = !wasAdded && (beforeState === 'exact' || beforeSet.has(key) || !before) ? 'Already Present' : 'Newly Added';
    } else if (afterState === 'partial') {
      status = 'Partial';
    } else if (beforeState !== 'none') {
      status = 'Removed';
    }
    if (status === 'Already Present') tagIcon = '✓';
    else if (status === 'Newly Added') tagIcon = '＋';
    else if (status === 'Partial') tagIcon = '●';
    else if (status === 'Removed') tagIcon = '✗';
    return { keyword, status, tagIcon };
  });

  return { rows, keywords };
}
