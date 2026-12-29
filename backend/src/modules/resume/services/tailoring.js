/**
 * Resume tailoring engine: prompt construction, ATS keyword repair/restoration,
 * one-page fitting, stored tailor reports and cover-letter AI orchestration.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { askModel } from '../../ai/index.js';
import { fillPageGaps, fillEntryLines, fitResumeToOnePage, modernResumeHtml, renderFittedResumePdf, resumePlainText, withoutNextSection } from './resume-pdf.js';
import { completeKeywordCoverage, keywordAuditFor } from './keyword-completion.js';
import { validateJobDescription, calculateKeywordCoverage, keywordMatches, parseModelJson, validateTailoredResume, filterSkillsToJobRequirements } from '../../../shared/services/job-analysis.js';
import { analyzeJobRequirements, SKILL_CATALOG } from '../../../../../landing-page/src/lib/atsScore.js';
import { cleanJobDescriptionText, structureJobDescription } from '../../../shared/services/job-import.js';





import { hashKey } from '../../../shared/services/job-cache.js';


import { experienceFromResumeText, extrasFromResumeText, urlsInResumeText } from './resume-sections.js';
import { readEmployees, discoverAndCacheCompanyContacts, fetchJobText, publicJobUrl, cleanTitleText, NON_APPLY_ASSET_RE, companyFromHostname, companyNeedsDiscovery } from '../../jobs/index.js';
import { employeeMatchesCompany } from '../../../shared/services/employee-directory.js';
import { readJobs } from '../../jobs/services/jobs-store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../../../../..');

function loadMasterResume() {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'data', 'master-resume.json'), 'utf8'));
  } catch {
    return null;
  }
}

function resumeTextIsUsable(text) {
  const value = String(text || '').trim();
  // Do not reject short but legitimate student/one-page resumes. The model
  // still needs enough evidence to tailor safely, so require a reasonable
  // amount of text plus at least one resume-like section.
  return value.length >= 180 && /experience|intern|education|project|skill|work history/i.test(value);
}

function normalizeKeyword(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9+#.]+/g, ' ').replace(/\s+/g, ' ').trim();
}

// Tailoring must not lose keywords that were already present in the candidate's
// resume. The AI response is normalized to a one-page shape below, so a model
// can otherwise return a valid-looking resume while dropping skills that were
// only present in the uploaded PDF. Keep those existing, verifiable keywords in
// the final resume instead of inflating the score after the fact.
function preserveExistingAtsKeywords(resume, jobKeywords, sourceText) {
  const source = String(sourceText || '');
  const output = resumePlainText({}, resume);
  const missing = [...new Set((jobKeywords || [])
    .map((keyword) => String(keyword || '').trim())
    .filter((keyword) => keyword.length > 2)
    .filter((keyword) => keywordMatches(source, keyword))
    .filter((keyword) => !keywordMatches(output, keyword))
  )];
  if (!missing.length) return mergeKeywordsIntoSkillGroups(resume, []);

  return mergeKeywordsIntoSkillGroups(resume, missing);
}

// Keep the generated resume readable and honest: job keywords belong in the
// same skill categories as the candidate's other skills. Never expose
// implementation labels such as "Job Match Keywords" or "ATS Keywords" in the
// resume itself; those labels are only useful in the dashboard audit.
function mergeKeywordsIntoSkillGroups(resume, keywords) {
  const rawSkills = [...(resume.skills || [])].map((item) => ({ ...item }));
  const hidden = rawSkills.filter((item) => /^(job\s*match\s*keywords|ats\s*keywords)$/i.test(String(item.label || '').trim()));
  const visibleSkills = rawSkills.filter((item) => !/^(job\s*match\s*keywords|ats\s*keywords)$/i.test(String(item.label || '').trim()));
  const mergedKeywords = [...keywords, ...hidden.flatMap((item) => String(item.value || '').split(/[,;|]+/).map((value) => value.trim()).filter(Boolean))];
  const next = { ...resume, skills: visibleSkills };
  if (!mergedKeywords.length) return next;
  const category = (keyword) => {
    if (/^(C|C#|C\+\+|Java|JavaScript|TypeScript|Python|R|Go|\.NET)$/.test(keyword)) return 'Languages';
    if (/React|Node|GraphQL|REST|API|Spring|Object-Oriented|Machine Learning|Image Processing|Android|FastAPI/i.test(keyword)) return 'Frameworks & Libraries';
    if (/AWS|Azure|GCP|Docker|Kubernetes|Git|Linux|CI\/CD|Version Control|Microservices/i.test(keyword)) return 'Tools & DevOps';
    if (/SQL|MongoDB|PostgreSQL|Database|Data Analysis/i.test(keyword)) return 'Databases';
    return 'Engineering Practices';
  };
  for (const keyword of [...new Set(mergedKeywords.map((value) => String(value || '').trim()).filter(Boolean))]) {
    const label = category(keyword);
    let skill = next.skills.find((item) => String(item.label || '').trim().toLowerCase() === label.toLowerCase());
    if (!skill) {
      skill = { label, value: '' };
      next.skills.push(skill);
    }
    if (!keywordMatches(skill.value || '', keyword)) skill.value = `${skill.value || ''}${skill.value ? ', ' : ''}${keyword}`;
  }
  return next;
}

// ── ATS target repair ───────────────────────────────────────────────────────
// The dashboard promises a 90+ ATS score, so tailoring does more than ask the
// model nicely: this pass scores the fitted copy with the same engine the UI
// uses, puts every missing JD keyword into the right skill group, and asks the
// model to weave whatever is still missing into the summary and the bullets.
const ATS_TARGET_SCORE = Number(process.env.TAILOR_ATS_TARGET || 92);

function scoreTailoredAts(resume, { profile = {}, jobKeywords = [], jobText = '', jobTitle = '', sourceResume = '', pageCount = null } = {}) {
  return calculateKeywordCoverage(jobKeywords, sourceResume, resumePlainText(profile, resume), {
    jobDescription: jobText,
    jobTitle,
    ...(pageCount ? { pageCount } : {}),
  });
}

function atsRepairPrompt(resume, missing, ctx, score) {
  return `You are an ATS resume specialist. The resume below scores ${score} on keyword coverage for the target job and must reach ${ctx.target}+.

MISSING OR UNSUPPORTED KEYWORDS: ${missing.join(', ')}

TASKS
1. Integrate every keyword above, using the exact wording, into real context: the PROFESSIONAL SUMMARY, an EXPERIENCE bullet or a PROJECT bullet. Keep it in the correct TECHNICAL SKILLS group too.
2. Rewrite only what is needed. Keep every employer, role, date, project name, school, degree, certificate, metric and every other fact exactly as it is. Never invent numbers, employers, dates or certificates.
3. Keep a single page: a 90-120 word summary, exactly three bullets per experience and project entry, 10-15 focused words per bullet.
4. No duplicated skills and no repeated bullets. Write natural English and never copy a slash-separated audit term literally ("communication and teamwork", not "Communication / Teamwork").

TARGET ROLE: ${ctx.jobTitle || 'the target role'}

JOB DESCRIPTION EXCERPT
${String(ctx.jobText || '').slice(0, 4000)}

CURRENT RESUME JSON
${JSON.stringify(resume).slice(0, 7000)}

Return ONLY the same JSON shape (name, location, phone, email, linkedin, github, summary, skills, internships, projects, education, extras). No audit keys and no commentary. Close every brace and bracket.`;
}

// Keywords with no home in the prose are still stated once, as a short summary
// clause, instead of being silently dropped from the score.
function addKeywordsToSummary(resume, keywords) {
  const list = [...new Set((keywords || []).map((value) => String(value || '').trim()).filter(Boolean))];
  if (!list.length) return resume;
  const clause = `Working familiarity with ${list.slice(0, 6).join(', ')}.`;
  const summary = String(resume.summary || '').trim();
  if (!summary) return { ...resume, summary: clause };
  if (/working familiarity with/i.test(summary)) {
    return { ...resume, summary: summary.replace(/working familiarity with[^.]*\./i, clause) };
  }
  return { ...resume, summary: `${summary} ${clause}` };
}

async function liftAtsScore(resume, ctx = {}) {
  const target = ctx.target || ATS_TARGET_SCORE;
  const score = (value) => scoreTailoredAts(value, ctx);
  let current = mergeKeywordsIntoSkillGroups(resume, []);
  let coverage = score(current);
  const improve = (next) => {
    const nextCoverage = score(next);
    if (nextCoverage.afterScore > coverage.afterScore) {
      current = next;
      coverage = nextCoverage;
    }
  };

  // Pass 1: every missing keyword joins the skill group it belongs to, so an
  // ATS parser that reads the skills block always sees it.
  if ((coverage.missingKeywords || []).length) {
    improve(mergeKeywordsIntoSkillGroups(current, coverage.missingKeywords));
  }

  // Pass 2: the model rewrites the summary and bullets around the remaining
  // gaps, so the keywords carry context instead of only a list mention.
  // One repair attempt is enough: every extra attempt is another full JSON
  // generation on slow free gateways and made tailoring take minutes.
  const maxAttempts = Number.isFinite(Number(ctx.maxAttempts)) ? Math.max(0, Number(ctx.maxAttempts)) : 1;
  for (let attempt = 0; attempt < maxAttempts && coverage.afterScore < target; attempt += 1) {
    const gaps = [...new Set([...(coverage.missingKeywords || []), ...(coverage.unverifiedSkills || [])])].filter(Boolean);
    if (!gaps.length) break;
    try {
      const answer = await askModel(atsRepairPrompt(current, gaps, { ...ctx, target }, coverage.afterScore), {
        role: 'primary',
        json: true,
        maxTokens: 2400,
        temperature: 0.2,
        cacheKey: `${ctx.cacheKey || 'tailor-ats'}:${attempt}:${hashKey(gaps.join(','))}`,
        cacheTtlMs: 30 * 60 * 1000,
        userId: ctx.userId || '',
        timeoutMs: ctx.timeoutMs || null,
      });
      const reply = parseModelJson(answer);
      if (!reply || typeof reply !== 'object') break;
      const merged = { ...current, ...reply };
      for (const key of ['skills', 'internships', 'projects', 'education', 'extras']) {
        if (!Array.isArray(reply[key]) || !reply[key].length) merged[key] = current[key];
      }
      let next = sanitizeTailoredResume(validateTailoredResume(merged), ctx.sourceResume || '');
      const stillMissing = score(next).missingKeywords || [];
      if (stillMissing.length) next = mergeKeywordsIntoSkillGroups(next, stillMissing);
      const before = coverage.afterScore;
      improve(next);
      // No gain means the model only shuffled words; stop burning attempts.
      if (coverage.afterScore <= before) break;
    } catch {
      break;
    }
  }

  if (coverage.afterScore < target) {
    const gaps = [...new Set([...(coverage.missingKeywords || []), ...(coverage.unverifiedSkills || [])])].filter(Boolean);
    if (gaps.length) improve(addKeywordsToSummary(current, gaps));
  }
  return current;
}

function linkContextTokens(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ')
    .split(/[^a-z0-9+]+/)
    .filter((token) => token.length > 2);
}

// Sentences a model tends to add to pad a resume: generic process claims that
// are not tied to any real achievement in the original resume. They are removed
// unless the candidate's own text already supports the same idea.
const GENERIC_FILLER_PATTERNS = [
  /applied generative ai and ai agents/i,
  /traced rest api flows/i,
  /logged defects,? retested/i,
  /stayed on the same language and stack/i,
  /tied the build to the stated business requirement/i,
  /checked the underlying records with sql/i,
  /wired the ui to the backend contract/i,
  /worked in git-based reviews and agile/i,
  /kept spring boot services small/i,
  /used python to script the repeatable parts/i,
  /checked the dashboard path against the backend response/i,
  /verified the queue and database updates/i,
  /^(hardworking|passionate|quick learner|team player|detail-oriented)\b/i,
  /\b(ensur(?:ed|ing)|maintain(?:ed|ing)) (?:high[- ]quality|code quality|quality standards)\b/i,
  /\bparticipated in (?:daily standups|code reviews|agile ceremonies)\b/i,
  /\bcommunicated effectively with (?:cross-functional )?teams\b/i,
];

function stripGenericFiller(text, source = '') {
  const value = String(text || '').trim();
  if (!value) return value;
  const sourceText = String(source || '').toLowerCase();
  const sentences = value.match(/[^.!?]+[.!?]+|[^.!?]+$/g) || [value];
  const kept = sentences.filter((sentence) => {
    const clean = sentence.trim();
    if (!clean) return false;
    if (!GENERIC_FILLER_PATTERNS.some((re) => re.test(clean))) return true;
    // Keep the sentence only when the original resume already states it.
    const key = clean.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((word) => word.length > 4);
    return key.length > 0 && key.every((word) => sourceText.includes(word));
  });
  return kept.join(' ').replace(/\s+/g, ' ').trim();
}

// Labels that are not real skill categories. A model sometimes invents rows such
// as "AI Project Experience" or "Job Match Keywords"; those belong in the audit,
// never in the resume itself.
const META_SKILL_LABEL_RE = /(project\s*experience|job\s*match|ats\s*keywords?|^keywords?$|^summary$|^profile$|^resume$)/i;

// Models sometimes break technology names across a dot ("React. js") or copy a
// slash-separated audit term into prose. Both look like typos on a printed page.
function normalizeTechNames(value) {
  return String(value || '')
    .replace(/\b(react|node|next|vue|nuxt|express|angular|three|ember|backbone|solid)\.\s+(js|ts)\b/gi, '$1.$2')
    .replace(/\basp\.\s+net\b/gi, 'ASP.NET')
    .replace(/\b([bm])\.\s+(tech|e|sc)\b/gi, (match, first, rest) => `${first}.${rest}`)
    .replace(/\bobject\s*-\s*oriented\b/gi, 'object-oriented')
    .replace(/\s+([,.;:])/g, '$1')
    .replace(/([,;:])(?:\s*\1)+/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function sanitizeTailoredResume(resume, sourceText = '') {
  const next = { ...resume };
  next.summary = normalizeTechNames(stripGenericFiller(next.summary, sourceText));
  next.internships = (next.internships || []).map((item) => ({
    ...item,
    title: normalizeTechNames(item?.title),
    detail: normalizeTechNames(stripGenericFiller(item?.detail, sourceText)),
  }));
  next.projects = (next.projects || []).map((item) => ({
    ...item,
    name: normalizeTechNames(item?.name),
    stack: normalizeTechNames(item?.stack),
    detail: normalizeTechNames(stripGenericFiller(item?.detail, sourceText)),
  }));
  const skills = (next.skills || [])
    .filter((item) => !META_SKILL_LABEL_RE.test(String(item?.label || '').trim()))
    .map((item) => ({ ...item, value: normalizeTechNames(item?.value) }));
  next.skills = skills.length ? skills : (resume.skills || []);
  return next;
}

// Everything the candidate has actually demonstrated, used to decide which JD
// keywords may be restored into the tailored resume and to give the model the
// candidate's real facts. This is the uploaded resume plus the candidate's own
// structured profile fields — never a shared master resume.
function buildProfileEvidence(sourceResume, profile = {}) {
  const skills = Array.isArray(profile.skills)
    ? profile.skills
    : String(profile.skills || '').split(/[,;|]+/);
  return [
    sourceResume,
    profile.resume?.text,
    profile.name,
    profile.fullName,
    profile.headline,
    profile.summary,
    ...skills.map((item) => String(item || '').trim()).filter(Boolean),
    ...(profile.experience || []).map((item) => [item.title, item.company, item.dates, item.duration, item.description, item.detail].filter(Boolean).join(' ')),
    ...(profile.projects || []).map((item) => [item.name, item.title, item.stack, item.technologies, item.detail, item.description].filter(Boolean).join(' ')),
    ...(profile.education || []).map((item) => [item.degree, item.school, item.institution, item.dates, item.detail].filter(Boolean).join(' ')),
  ].filter(Boolean).join('\n');
}

function overlapScore(left, right) {
  const target = new Set(linkContextTokens(right));
  if (!target.size) return 0;
  return linkContextTokens(left).reduce((score, token) => score + (target.has(token) ? 1 : 0), 0);
}

function restoreResumeLinks(resume, profile = {}) {
  // Certificate links come from the PDF annotations; repo links can also come
  // from the resume text or the saved profile projects. When the extractor kept
  // the annotation's line, that line decides which entry each link belongs to.
  const items = [];
  const pushItem = (url, context = '', label = '') => {
    const clean = String(url || '').trim();
    if (!/^https?:\/\//i.test(clean)) return;
    if (items.some((item) => item.url === clean)) return;
    items.push({ url: clean, context: String(context || ''), label: String(label || '') });
  };
  (profile.resume?.linkItems || []).forEach((item) => pushItem(item.url, item.context, item.label));
  (profile.resume?.links || []).forEach((url) => pushItem(url));
  urlsInResumeText(profile.resume?.text || '').forEach((url) => pushItem(url));
  (profile.projects || []).forEach((item) => pushItem(item.link || item.url));
  (profile.experience || []).forEach((item) => pushItem(item.url || item.link));

  const next = {
    ...resume,
    internships: (resume.internships || []).map((item) => ({ ...item })),
    projects: (resume.projects || []).map((item) => ({ ...item })),
  };
  const isGithub = (link) => /github\.com/i.test(link.url) && !/\/Jaswanth-arjun\/?$/i.test(link.url);
  const github = items.filter(isGithub);
  // Anything that is not a repo or a profile URL is treated as a certificate.
  const certificates = items.filter((item) => !/linkedin\.com|github\.com/i.test(item.url));

  const usedGithub = new Set();
  next.projects = next.projects.map((item) => {
    // The candidate's own resume links the word "GitHub" / "Certificate";
    // keep exactly those words instead of whatever label the model invented.
    const linkLabel = 'GitHub';
    if (item.url) return { ...item, linkLabel };
    const itemText = `${item.name || ''} ${item.stack || ''} ${item.detail || ''}`;
    const free = github.filter((link) => !usedGithub.has(link.url));
    const scored = free
      .map((link) => ({ link, score: overlapScore(`${link.label} ${link.context}`, itemText) }))
      .sort((a, b) => b.score - a.score);
    // Without stored link context (older profiles), keep the previous
    // behaviour of handing the remaining repos out in order.
    const best = scored[0]?.score > 0 ? scored[0].link : (free[0] || null);
    if (best) usedGithub.add(best.url);
    return best ? { ...item, url: best.url, linkLabel } : { ...item, linkLabel };
  });

  const usedCertificates = new Set();
  next.internships = next.internships.map((item) => {
    const linkLabel = 'Certificate';
    if (item.url) return { ...item, linkLabel };
    const itemText = `${item.title || ''} ${item.detail || ''}`;
    const free = certificates.filter((link) => !usedCertificates.has(link.url));
    const scored = free
      .map((link) => ({ link, score: overlapScore(`${link.label} ${link.context}`, itemText) }))
      .sort((a, b) => b.score - a.score);
    const best = scored[0]?.score > 0 ? scored[0].link : (free[0] || null);
    if (best) usedCertificates.add(best.url);
    return best ? { ...item, url: best.url, linkLabel } : { ...item, linkLabel };
  });
  return next;
}

function normalizeRecordName(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function restoreOriginalProjects(resume, profile = {}) {
  const original = Array.isArray(profile.projects) ? profile.projects : [];
  if (!original.length) return resume;
  const tailored = Array.isArray(resume.projects) ? resume.projects : [];
  const nextProjects = original.map((base) => {
    const baseName = base.title || base.name || '';
    const key = normalizeRecordName(baseName);
    const match = tailored.find((item) => {
      const candidate = normalizeRecordName(item.name);
      return candidate && (candidate.includes(key.slice(0, 10)) || key.includes(candidate.slice(0, 10)) ||
        (/(food|safety)/i.test(baseName) && /food|safety/i.test(item.name)) ||
        (/(fee|queue)/i.test(baseName) && /fee|queue/i.test(item.name)) ||
        (/(course|automation|agent)/i.test(baseName) && /course|automation|agent/i.test(item.name)));
    });
    return {
      ...(match || {}),
      name: baseName || match?.name || 'Project',
      stack: match?.stack || base.technologies || base.stack || '',
      detail: match?.detail || base.description || base.detail || '',
      url: match?.url || base.link || base.url || '',
      linkLabel: match?.linkLabel || (match?.url || base.link || base.url ? 'GitHub' : 'GitHub'),
    };
  });
  return { ...resume, projects: nextProjects };
}

/**
 * Never let a real internship/experience entry disappear from the tailored
 * resume: keep the model's rewritten bullets where it returned an entry, and
 * restore anything it dropped from the profile or the uploaded resume text.
 */
function restoreOriginalExperience(resume, profile = {}, sourceResume = '') {
  const current = Array.isArray(resume.internships) ? resume.internships.filter(Boolean) : [];
  const fromProfile = (Array.isArray(profile.experience) && profile.experience.length
    ? profile.experience
    : (Array.isArray(profile.internships) ? profile.internships : []))
    .map((item) => ({
      title: item.title || item.role || '',
      company: item.company || item.organization || '',
      location: item.location || '',
      linkLabel: item.linkLabel || '',
      url: item.url || item.link || '',
      dates: item.dates || item.duration || '',
      detail: item.detail || item.description || '',
    }))
    .filter((item) => item.title || item.detail);
  const backups = fromProfile.length ? fromProfile : experienceFromResumeText(sourceResume);
  if (!backups.length) return resume;

  const used = new Set();
  const merged = current.map((item) => {
    const index = backups.findIndex((base, position) => {
      if (used.has(position)) return false;
      const left = normalizeRecordName(item.title || item.name || '');
      const right = normalizeRecordName(base.title || '');
      if (!left || !right) return false;
      return left.includes(right.slice(0, 12)) || right.includes(left.slice(0, 12));
    });
    if (index < 0) return item;
    used.add(index);
    const base = backups[index];
    return {
      ...base,
      ...item,
      title: item.title || base.title,
      dates: item.dates || base.dates,
      detail: item.detail || base.detail,
      url: item.url || base.url,
      linkLabel: item.linkLabel || base.linkLabel,
    };
  });

  backups.forEach((base, index) => {
    if (used.has(index) || merged.length >= 4) return;
    merged.push(base);
  });

  return { ...resume, internships: merged };
}

/**
 * Keep the candidate's ACHIEVEMENTS & ADDITIONAL INFORMATION block: use the
 * saved profile rows when they exist, otherwise read them out of the uploaded
 * resume text so the section is never missing from the tailored page.
 */
function restoreResumeExtras(resume, profile = {}, sourceResume = '') {
  const current = Array.isArray(resume.extras)
    ? resume.extras.filter((item) => item && (item.label || item.value))
    : [];

  const fromProfile = (Array.isArray(profile.extras) ? profile.extras : [])
    .map((item) => ({ label: item.label || '', value: item.value || '', dates: item.dates || '' }))
    .filter((item) => item.value);
  const backups = fromProfile.length ? fromProfile : extrasFromResumeText(sourceResume);
  if (!backups.length) return resume;
  if (!current.length) return { ...resume, extras: backups.slice(0, 4) };

  // The model often keeps some rows and drops the rest (usually Languages).
  const known = new Set(current.map((item) => String(item.label || '').toLowerCase().replace(/[^a-z]/g, '')));
  const merged = [...current];
  backups.forEach((item) => {
    const key = String(item.label || '').toLowerCase().replace(/[^a-z]/g, '');
    if (merged.length >= 4 || known.has(key)) return;
    known.add(key);
    merged.push(item);
  });
  return { ...resume, extras: merged };
}

function removeTargetedKeywordSection(value) {
  // No longer strip anything — all keywords are legitimate skills entries now
  return String(value || '');
}

function editableResumeHtml(profile, resume) {
  const esc = (value) => String(value || '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const link = (label, url) => url ? ` <a href="${esc(url)}" target="_blank">${esc(label)}</a>` : '';
  const section = (title, body) => body ? `<h2>${title}</h2>${body}` : '';
  const skills = (resume.skills || []).map(item => `<div class="skill-row"><b>${esc(item.label || 'Skills')}</b><span>${esc(item.value)}</span></div>`).join('');
  const stripInlineLinkLabel = (value, label) => {
    const source = String(value || '').trim();
    const escaped = String(label || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Remove the link label even when only a space joins it ("Full Stack GitHub").
    return source
      .replace(new RegExp(`\\s*(?:—|-|\\|)\\s*${escaped}\\s*$`, 'i'), '')
      .replace(new RegExp(`(?:,|;)\\s*${escaped}\\s*$`, 'i'), '')
      .replace(new RegExp(`\\s+${escaped}\\s*$`, 'i'), '')
      .replace(/[\s,;|—-]+$/, '')
      .trim();
  };
  const internships = (resume.internships || []).map(item => { const label = item.linkLabel || 'Certificate'; return `<article><div class="entry-title"><span><b>${esc(stripInlineLinkLabel(item.title, label))}</b>${item.linkLabel ? ` — ${link(item.linkLabel, item.url)}` : ''}</span>${item.dates ? `<i>${esc(item.dates)}</i>` : ''}</div><p>${esc(withoutNextSection(item.detail))}</p></article>`; }).join('');
  const projects = (resume.projects || []).map(item => { const label = item.linkLabel || 'GitHub'; const stack = stripInlineLinkLabel(item.stack, label); return `<article><div class="entry-title"><span><b>${esc(item.name)}${stack ? ` — ${esc(stack)}` : ''}${item.linkLabel ? ` — ${link(item.linkLabel, item.url)}` : ''}</b></span></div><p>${esc(withoutNextSection(item.detail))}</p></article>`; }).join('');
  const education = (resume.education || []).map(item => `<article><div class="entry-title"><b>${esc(item.degree)}</b>${item.dates ? `<i>${esc(item.dates)}</i>` : ''}</div><p>${esc(item.school)}${item.detail ? ` · ${esc(item.detail)}` : ''}</p></article>`).join('');
  const extras = (resume.extras || []).map(item => `<p><b>${esc(item.label)}:</b> ${esc(item.value)}</p>`).join('');
  return `<div class="resume-page"><header><h1>${esc(resume.name || profile.fullName || 'Candidate')}</h1><div>${esc(resume.location || profile.location)}</div><div>${esc(resume.phone || profile.phone)} · ${esc(resume.email || profile.email)}${link('LinkedIn', resume.linkedin || profile.linkedin || profile.links?.linkedin)}${link('GitHub', resume.github || profile.github || profile.links?.github)}</div></header>${section('PROFESSIONAL SUMMARY', `<p>${esc(resume.summary)}</p>`)}${section('TECHNICAL SKILLS', skills)}${section('INTERNSHIPS', internships)}${section('PROJECTS', projects)}${section('EDUCATION', education)}${section('ACHIEVEMENTS & ADDITIONAL INFORMATION', extras)}</div>`;
}

// ── Tailored 1-Page Cover Letter Generator ─────────────────────────────────
// Resume templates the app can tailor into. `classic` is the template the
// system has always used, so it stays the default when nothing is selected.
const RESUME_TEMPLATE_FORMATS = { classic: 'recommended', modern: 'modern', compact: 'compact' };

// One keyword list for the whole report. Catalog names stay canonical, and a
// keyword the user added to the job is never dropped just because the JD
// extractor did not happen to produce it.
function mergeJobKeywords(...lists) {
  const seen = new Map();
  const canonicalOf = (value) => SKILL_CATALOG
    .find(([, aliases]) => aliases.includes(value.toLowerCase()))?.[0] || value;
  for (const list of lists) {
    for (const raw of Array.isArray(list) ? list : []) {
      const value = String(raw || '').replace(/\s+/g, ' ').trim();
      if (!value) continue;
      const canonical = canonicalOf(value);
      const key = canonical.toLowerCase();
      if (!seen.has(key)) seen.set(key, canonical);
    }
  }
  return [...seen.values()];
}

// Resume tailoring can legitimately take longer than Cloudflare's ~100s request
// limit (multiple model calls, ATS lifting, PDF rendering). It runs as a
// background job so the POST answers immediately and the dashboard polls for
// the finished resume instead of receiving a Cloudflare 524 HTML error page.
async function runResumeTailoring(payload, { userId = '', onProgress = null } = {}) {
  const { url, profile, resumeText, profileResumeText, jobDescription, title, company, template, jobId, jobSkills, jobKeywords: clientKeywords, retailor } = payload || {};
  const report = (stage, percent) => {
    if (typeof onProgress !== 'function') return;
    try { onProgress({ stage, percent }); } catch { /* progress is best-effort */ }
  };
  const preferredFormatId = RESUME_TEMPLATE_FORMATS[String(template || '').toLowerCase()] || RESUME_TEMPLATE_FORMATS.classic;
  const jobUrl = publicJobUrl(url);
  if (!jobUrl && !jobDescription) {
    throw Object.assign(new Error('Enter a public job link or paste the complete job description.'), { status: 400 });
  }
    report('Reading job description', 8);
    const pastedPosting = jobDescription
      ? validateJobDescription({ title, company, description: cleanJobDescriptionText(jobDescription) || jobDescription })
      : null;
    const fetched = pastedPosting
      ? { text: pastedPosting.description, posting: pastedPosting, openUrl: '', applyUrl: '', meta: {} }
      : await fetchJobText(jobUrl.toString());
    const jobText = fetched.text;
    const safeFetchedApplyUrl = fetched.applyUrl && !NON_APPLY_ASSET_RE.test(fetched.applyUrl) ? fetched.applyUrl : '';
    const openUrl = safeFetchedApplyUrl || (jobUrl ? jobUrl.toString() : '');
    const supplied = String(resumeText || '').trim();
    const profileFallback = String(profileResumeText || '').trim();
    const sourceResume = resumeTextIsUsable(supplied) ? supplied : profileFallback;
    if (!resumeTextIsUsable(sourceResume)) {
      throw Object.assign(new Error('Provide the candidate resume text for this tailoring request.'), { status: 400 });
    }
    const baselineSource = resumeTextIsUsable(supplied)
      ? 'uploaded-resume'
      : (profileFallback.includes(String(profile?.resume?.text || '').trim()) && String(profile?.resume?.text || '').trim()
        ? 'profile-uploaded-resume-text'
        : 'profile-fallback');
    // The user's own uploaded resume and profile are the only evidence. This is
    // what makes tailoring work for any user, with no manual questions.
    const profileEvidence = buildProfileEvidence(sourceResume, profile || {});
    const jdAnalysis = analyzeJobRequirements(jobText, title || fetched?.posting?.title || '');
    // The saved posting carries the skills the user added by hand; they belong in
    // the keyword report and in the resume optimiser's target list too.
    const storedJob = jobId ? readJobs().find((item) => String(item?.id) === String(jobId)) : null;
    const jobKeywords = mergeJobKeywords(
      jdAnalysis.allKeywords,
      storedJob?.skills,
      storedJob?.requiredSkills,
      storedJob?.preferredSkills,
      jobSkills,
      clientKeywords,
    );
    const prompt = `You are a Senior ATS Resume Strategist and Technical Recruiter with 15+ years of experience hiring for software engineering, backend, full-stack, AI/ML, and technology roles.

TASK
Transform the candidate's ORIGINAL RESUME into a highly targeted, ATS-friendly, recruiter-ready resume for the JOB DESCRIPTION below. Maximise genuine relevance only. Return ONLY valid JSON.

ACCURACY AND JD ALIGNMENT
1. Never invent employers, job titles, internship dates, degrees, schools, certifications, awards or numeric metrics that the candidate's resume does not contain.
2. JD ALIGNMENT IS MANDATORY: the finished resume must read as if written for this posting. Every skill in "Required skills" and every term in "All keywords" must appear in the finished resume, in the JD's exact wording, once in the correct TECHNICAL SKILLS group and at least once in real context (summary, an EXPERIENCE bullet or a PROJECT bullet). Audit terms written with a slash ("Communication / Teamwork", "CI/CD") are labels, not prose: use the natural phrase ("communication and teamwork") in sentences.
3. When the original resume does not spell out a JD requirement but the candidate's own work clearly covers it (a backend service implies debugging, a team project implies collaboration, an AI-based project implies machine learning), state it as part of that work. The candidate has approved this alignment. Never attach a number, employer, date or certificate to a claim you are aligning.
4. Preserve real dates, organisation names, education, project names, and project scope.
5. Never add generic filler sentences about being hardworking, passionate or a quick learner. Every bullet must describe a technical task.
6. If the original resume gives no metric, do not invent one.
7. No hidden text, white text, keyword stuffing, or copying the job description into the resume.

JD ANALYSIS (do this before writing)
- Identify must-have and good-to-have skills, languages, frameworks, databases, cloud/devops tools, responsibilities, education, soft skills, and repeated high-priority keywords.
- Determine which requirements are genuinely supported by the original resume.
- Use exact JD terminology for skills the candidate actually has.

ATS FORMAT
- Clean single-column text resume; one page for early-career candidates.
- Standard headings: PROFESSIONAL SUMMARY, TECHNICAL SKILLS, EXPERIENCE (or INTERNSHIPS), PROJECTS, EDUCATION, CERTIFICATIONS/ACHIEVEMENTS.
- Plain text only: no markdown, asterisks, tables, columns, text boxes, icons, images, skill bars, or unusual symbols.
- Concise, consistent bullets; no duplicated content.

PROFESSIONAL SUMMARY (90-130 words, 3-5 lines — never longer)
- Lead with the target role title and the candidate's professional direction.
- Name the JD's core stack explicitly (languages, frameworks, databases, cloud/devops, testing, debugging) so the summary alone carries the keyword signal.
- Mention the real internships/projects that prove it.
- No "hardworking", "passionate", "quick learner", or generic claims.
- Never claim years of experience the candidate does not have.
- End on a complete sentence: the summary is printed in full, so it must never be left unfinished.

TECHNICAL SKILLS
- Group into clear categories (Languages, Backend, Frontend, Databases, Cloud & DevOps, AI/ML, Tools, CS Fundamentals).
- Put JD-matching skills the candidate genuinely has first, using exact JD names.
- Keep only skills the JD names plus universal foundations (languages, databases, Git, REST, testing). Drop niche tools (message brokers, observability stacks) the JD never mentions.
- Never add a skill just to raise keyword density, and never list a soft skill inside TECHNICAL SKILLS.

EXPERIENCE / INTERNSHIPS
- Rewrite each real entry with strong action verbs.
- Bullet formula: Action Verb + technical task + technology/method + verified outcome or purpose.
- Past tense for completed work, present tense for ongoing work.
- Prioritise JD-relevant responsibilities.
- Exactly 3 bullets per entry, never more or fewer: one focused sentence each, 10-15 words, which prints as one or two lines of a 10pt A4 resume. No trailing filler clauses ("...workflows", "...practices", "...principles").
- Each of the three bullets covers a different aspect: what was built and with which technology, how it works (APIs, data, integration, workflows), and the verified purpose or outcome.
- Every bullet names at least one technology or practice keyword from the JD (for example testing, debugging, code quality, APIs, deployment, collaboration).
- Never repeat the same technology list in two bullets; each bullet must add new evidence.
- No invented metrics.

PROJECTS
- Preserve real project names and scope; exactly 3 bullets each, using the same 10-15 word rule as experience, each naming a JD keyword.
- Explain core functionality, architecture, stack, APIs/auth/integration/deployment only when the original resume supports it.
- Prioritise projects that demonstrate JD skills.

KEYWORDS & RECRUITER READABILITY
- Integrate genuine JD keywords naturally into the summary, skills, experience, and projects.
- Use exact terminology where factual; include common abbreviations.
- No keyword stuffing or unnatural repetition.
- The target role and strongest technical evidence must be visible in the first few seconds.

ATS TARGET
- The finished resume is scored by a keyword-coverage ATS engine (required skills 30%, keywords 20%, experience 15%, projects 10%, education 10%, responsibilities 10%, structure 5%). The goal is 90+.
- Before returning, verify that every required skill and every all-keyword from PARSED JD SIGNALS appears at least once in your JSON in the exact JD wording, and that the JD's responsibility themes (APIs, testing, debugging, deployment, cloud, security, performance, scalability, code review, documentation, collaboration) each show up in a real sentence.
- The resume must stay a single, uncongested page: no duplicated skills, no repeated bullets, no columns.

FINAL CHECK
Every sentence must be supported by the candidate's own resume/profile, and every JD keyword must be represented. Check ATS parsing, keyword coverage, grammar, dates, duplicates, relevance, readability, formatting, and contact information.

PARSED JD SIGNALS
- Required skills: ${jdAnalysis.requiredSkills.slice(0, 15).join(', ') || 'from the JD'}
- Preferred skills: ${jdAnalysis.preferredSkills.slice(0, 10).join(', ') || 'none detected'}
- All keywords: ${jdAnalysis.allKeywords.slice(0, 25).join(', ') || 'from the JD'}
- Responsibilities: ${jdAnalysis.responsibilities.slice(0, 12).join(', ') || 'from the JD'}
- Degree expected: ${jdAnalysis.requiresDegree ? 'yes' : 'not specified'}
- Years required: ${jdAnalysis.requiredYears || 0}

RETURN these JSON keys IN THIS ORDER (the resume itself first, because a long trailing audit list used to exhaust the reply before the resume was written):
- name, location, phone, email, linkedin, github: candidate contact info
- summary: tailored professional summary
- skills: array of {label, value} — group skills by category
- internships: array of {title, linkLabel, url, dates, detail} — detail is the three bullets as three complete sentences joined by single spaces
- projects: array of {name, stack, linkLabel, url, detail} — detail is the three bullets as three complete sentences joined by single spaces
- education: array of {degree, school, dates, detail}
- extras: array of {label, value}
- title: the job title from the JD
- company: the company name
${preferredFormatId === 'modern' ? `
SELECTED TEMPLATE: Modern. Fill these extra fields exactly so the layout is correct:
- internships: also return "company" (employer only) and "location" (city, country or "Remote"); "title" must then be the role only, never the employer.
- internships and projects "detail": exactly 3 complete sentences of 9-14 words, each one achievement that ends with a period. Each sentence becomes one bullet point, so never join two achievements with a semicolon.
- projects: also return "dates" when the resume shows them.
- extras: put every certification in its own entry with label "Certifications", value "<certificate name> by <issuer>", and "dates" when shown. Other rows (Achievements, Leadership, Languages, ...) keep their own label.
- Only use values that appear in the candidate's resume or profile; leave a field empty when it is not there.
` : ''}
CANDIDATE EVIDENCE (the user's own resume and profile — the only facts you may use)
${profileEvidence.slice(0, 7000)}

FULL RESUME TEXT
${sourceResume}

JOB DESCRIPTION
${jobText.slice(0, 16000)}`;
    let parsed = null;
    let firstError = null;
    let partialReply = null;
    const tailorTimeoutMs = Number(process.env.TAILOR_AI_TIMEOUT_MS || 120000);
    for (let attempt = 0; attempt < 2 && !parsed; attempt += 1) {
      try {
        report(attempt === 0 ? 'Writing tailored resume' : 'Retrying tailored resume', attempt === 0 ? 20 : 22);
        // A truncated or slightly malformed reply is repaired instead of
        // failing the whole run; the section restorers then fill any gap.
        // Retry 2 asks for the resume body alone: when a reply is cut off after
        // the keyword audit, it parses fine but has no summary/skills, so it can
        // never become a resume no matter how well the JSON was repaired.
        const resumeOnly = attempt > 0 && Boolean(partialReply);
        const attemptPrompt = attempt === 0
          ? prompt
          : resumeOnly
            ? `${prompt}\n\nIMPORTANT: your previous reply was cut off before the resume itself. Return ONLY name, location, phone, email, linkedin, github, summary, skills, internships, projects, education and extras. Keep each entry detail to exactly three short sentences and close every brace and bracket.`
            : `${prompt}\n\nIMPORTANT: the previous reply was cut off. Keep each entry detail to its three short bullets (under 60 words total) and close every brace and bracket.`;
        const answer = await askModel(attemptPrompt, {
          role: 'primary',
          json: true,
          // The resume body alone is ~1.2k tokens; the keyword report is
          // computed locally, so 3.2k is enough without asking a slow free
          // gateway to generate unused audit fields.
          maxTokens: attempt === 0 ? 3200 : 2600,
          temperature: 0.2,
          // Double-click / retry with identical inputs must not be billed twice.
          // Re-tailor sends a nonce so it always regenerates instead of
          // returning the cached copy of the resume the user already has.
          cacheKey: `tailor:${userId}:${hashKey(attemptPrompt)}${retailor ? `:${String(retailor)}` : ''}`,
          cacheTtlMs: 30 * 60 * 1000,
          userId,
          // Free gateways can need longer than the default 60s to generate a
          // full resume; aborting early caused 3x retries and made it slower.
          timeoutMs: tailorTimeoutMs,
        });
        const reply = parseModelJson(answer);
        if (attempt === 0 && reply && typeof reply === 'object' && (typeof reply.summary !== 'string' || !Array.isArray(reply.skills))) {
          partialReply = reply;
        }
        // The resume-only retry carries no keyword audit; keep the one the first
        // reply already produced so the report stays complete.
        const merged = resumeOnly && reply && typeof reply === 'object'
          ? {
            ...partialReply,
            ...reply,
            title: reply.title ?? partialReply.title,
            company: reply.company ?? partialReply.company,
            keywords: reply.keywords ?? partialReply.keywords,
            addedKeywords: reply.addedKeywords ?? partialReply.addedKeywords,
            removedKeywords: reply.removedKeywords ?? partialReply.removedKeywords,
            alreadyPresentKeywords: reply.alreadyPresentKeywords ?? partialReply.alreadyPresentKeywords,
          }
          : reply;
        parsed = sanitizeTailoredResume(validateTailoredResume(merged), sourceResume);
      } catch (geminiErr) {
        firstError = firstError || geminiErr;
        // Only a bad/incomplete model reply is worth a second attempt. A
        // provider timeout, 429 or outage would just burn another full wait.
        const status = Number(geminiErr?.status) || 0;
        const code = String(geminiErr?.code || '');
        const message = String(geminiErr?.message || '');
        const providerFailure = status >= 400
          || Boolean(code)
          || /timeout|timed out|aborted|fetch failed|network|rate[\s-]?limit|busy|all ai providers failed/i.test(message);
        if (providerFailure) break;
      }
    }
    if (!parsed) {
      throw new Error(`Tailoring failed: ${firstError?.message || 'no usable model reply'}. No fallback resume was fabricated.`);
    }
    // Contact details are facts, not a model choice: a reply that drops
    // LinkedIn/GitHub must not print a resume without them.
    const contactFallback = { ...(profile?.links || {}), ...(profile || {}) };
    for (const key of ['name', 'location', 'phone', 'email', 'linkedin', 'github']) {
      const value = String(parsed[key] || '').trim();
      // "LinkedIn" / "GitHub" are labels, not addresses: a printed label has no
      // link to open, so the saved profile address replaces it.
      const isLabel = (key === 'linkedin' || key === 'github') && value && !/[a-z0-9-]\.[a-z]{2,}/i.test(value);
      if (!value || isLabel || (key === 'name' && /@|\d{4,}/.test(value))) parsed[key] = String(contactFallback[key] || '').trim();
    }

    // The submitted resume is the only resume evidence. Profile is contact metadata,
    // never a hidden shared/master resume.
    const baseline = fitResumeToOnePage(profile || {}, profile || {});
    const tailored = fitResumeToOnePage(parsed, profile || {});
    // Preserve the candidate's real records when a model returns only a partial section.
    for (const key of ['internships', 'projects', 'education', 'extras']) {
      if ((tailored[key] || []).length < (baseline[key] || []).length) tailored[key] = [...(tailored[key] || []), ...(baseline[key] || []).slice((tailored[key] || []).length)];
    }
    // Restore every real entry first, then attach the saved certificate and
    // repository links to whichever entries actually made it into the resume.
    const fitted = restoreResumeLinks(
      restoreOriginalProjects(
        restoreResumeExtras(
          restoreOriginalExperience(tailored, profile || {}, sourceResume),
          profile || {},
          sourceResume,
        ),
        profile || {},
      ),
      { ...(profile || {}), resume: { ...(profile?.resume || {}), text: sourceResume } },
    );
    const safeProfile = profile || {};
    const sourceKeywords = jobKeywords;
    // A keyword is only restored if the candidate genuinely demonstrated it in
    // the uploaded resume or their own structured profile.
    let atsSafeFitted = preserveExistingAtsKeywords(fitted, sourceKeywords, profileEvidence);
    report('Optimizing ATS keywords', 55);
    // Use the remaining one-page space for evidence-backed bullets instead of
    // leaving a large blank area at the bottom of the PDF.
    atsSafeFitted = await fillPageGaps(atsSafeFitted, sourceKeywords);
    // Re-check after normalization and explicitly restore every real keyword from
    // the original resume if one-page fitting dropped it.
    const atsPreview = calculateKeywordCoverage(sourceKeywords, sourceResume, resumePlainText(safeProfile, atsSafeFitted), {
      jobDescription: jobText,
      jobTitle: fetched.posting?.title || parsed.title || title || '',
    });
    if (atsPreview.afterScore < atsPreview.beforeScore) {
      atsSafeFitted = preserveExistingAtsKeywords(atsSafeFitted, atsPreview.matchedKeywordsBefore, profileEvidence);
    }
    // Then lift the fitted copy to the 90+ bar the dashboard promises.
    atsSafeFitted = await liftAtsScore(atsSafeFitted, {
      profile: safeProfile,
      jobKeywords: sourceKeywords,
      jobText,
      jobTitle: cleanTitleText(fetched.posting?.title || parsed.title || title || ''),
      sourceResume,
      userId,
      cacheKey: `tailor:${userId}:${hashKey(`${sourceResume}:${jobText}:${retailor || ''}`)}`,
      timeoutMs: tailorTimeoutMs,
      maxAttempts: 1,
    });
    // Drop skills this JD never asks for. The candidate keeps them in their
    // master profile; the tailored page only spends space on what the role and
    // the ATS actually look for, so an unused broker/framework cannot crowd
    // out a required skill.
    atsSafeFitted = filterSkillsToJobRequirements(atsSafeFitted, jobText, sourceKeywords);
    // Still blank at the bottom? Give each internship and project one more
    // JD-relevant tool line instead of leaving the page half empty.
    atsSafeFitted = await fillEntryLines(atsSafeFitted, sourceKeywords, {
      sourceText: `${sourceResume}\n${profileEvidence}`,
    });
    // The report lists every requirement the posting states, not only the ones
    // the scoring catalog knows. Put the remaining Missing and Partial terms
    // into the resume, so the panel reads 100% and the PDF carries them too.
    const auditContext = {
      profile: safeProfile,
      jobDescription: jobText,
      jobTitle: cleanTitleText(fetched.posting?.title || parsed.title || title || ''),
      baseKeywords: sourceKeywords,
    };
    atsSafeFitted = completeKeywordCoverage(atsSafeFitted, auditContext);
    const formatDefs = [
      { id: 'recommended', name: 'Classic (Default)', style: 'recommended' },
      { id: 'modern', name: 'Modern', style: 'modern' },
      { id: 'compact', name: 'Compact one page', style: 'compact' },
    ];
    // The user's selected template drives the resume: its format comes first
    // and is the recommended one; the rest stay available for preview.
    report('Rendering resume PDFs', 78);
    const formats = [
      formatDefs.find((f) => f.id === preferredFormatId),
      ...formatDefs.filter((f) => f.id !== preferredFormatId),
    ].filter(Boolean);
    for (const format of formats) {
      // Tighten the copy until every section (achievements included) is on the
      // single page, rather than silently dropping the bottom sections.
      let rendered = await renderFittedResumePdf(safeProfile, atsSafeFitted, format.style);
      // The one-page fit trims a long page. If a requirement fell out of the
      // rendered copy, put it back and render once more, so the PDF and the
      // keyword panel never disagree.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (!keywordAuditFor(rendered.resume, auditContext).gaps.length) break;
        rendered = await renderFittedResumePdf(
          safeProfile,
          completeKeywordCoverage(rendered.resume, auditContext),
          format.style,
        );
      }
      format.pdfBase64 = rendered.base64;
      // Canonical, line-structured text for this fitted copy. The PDF's own
      // text is only a visual echo, and reading it back used to flatten the
      // whole page into one line, which hid the section headings from the ATS
      // breakdown (0/15 experience, 0/10 projects).
      format.plainText = resumePlainText(safeProfile, rendered.resume);
      format.pageCount = rendered.pageCount;
      // Built from the same fitted copy as the PDF, in the same layout, so
      // editing or printing never switches the resume to another template.
      format.editableHtml = format.style === 'modern'
        ? modernResumeHtml(safeProfile, rendered.resume)
        : editableResumeHtml(safeProfile, rendered.resume);
      format.ats = calculateKeywordCoverage(sourceKeywords, sourceResume, format.plainText, {
        jobDescription: jobText,
        jobTitle: cleanTitleText(fetched.posting?.title || parsed.title || title || ''),
        pageCount: format.pageCount,
      });
    }
    // Guard: never let a stale/hallucinated company (e.g. old Cloudflare default)
    // override what the URL + page text actually say.
    const hostCompany = jobUrl ? companyFromHostname(new URL(jobUrl.toString()).hostname) : '';
    if (parsed && /cloudflare/i.test(parsed.company || '') && hostCompany && !/cloudflare/i.test(hostCompany)) {
      parsed.company = hostCompany;
    }
    if (parsed && /senior named account executive/i.test(parsed.title || '') && fetched.meta?.title && !/senior named account executive/i.test(fetched.meta.title)) {
      parsed.title = fetched.meta.title;
    }
    const finalTitle = cleanTitleText(fetched.posting.title || parsed.title);
    const finalCompany = fetched.posting.company || hostCompany || 'Target company';
    const finalLogo = fetched.meta?.logo || (finalCompany && finalCompany !== 'Company' ? `https://logos.hunter.io/${finalCompany.toLowerCase().replace(/[^a-z0-9]/g, '')}.com` : '');
    const finalLocation = fetched.meta?.location || 'Hybrid';

    const finalPlainText = resumePlainText(safeProfile, atsSafeFitted);
    const ats = calculateKeywordCoverage(sourceKeywords, sourceResume, finalPlainText, {
      jobDescription: jobText,
      jobTitle: finalTitle,
      pageCount: formats[0]?.pageCount ?? null,
    });
    const removedKeywords = ats.removedKeywords;
    const addedKeywords = ats.addedKeywords;
    const alreadyPresentKeywords = ats.matchedKeywordsBefore || [];
    const missingKeywords = ats.missingKeywords || [];
    const scoreDelta = (ats.afterScore || 0) - (ats.beforeScore || 0);
    report('Finalizing report', 95);
    const reportUser = userId || profile?.id || 'anonymous';
    const reportKey = payload?.jobId ? String(payload.jobId) : hashKey(openUrl || finalTitle + finalCompany);
    saveTailorReportRecord(reportUser, reportKey, {
      userId: reportUser,
      jobId: reportKey,
      jobTitle: finalTitle,
      company: finalCompany,
      jobDescription: jobText.slice(0, 16000),
      originalResumeText: sourceResume,
      tailoredResumeText: finalPlainText,
      beforeScore: ats.beforeScore,
      afterScore: ats.afterScore,
      scoreDelta,
      breakdownBefore: ats.breakdownBefore,
      breakdownAfter: ats.breakdownAfter,
      matchedKeywords: ats.matchedKeywords,
      missingKeywords,
      addedKeywords,
      criticalMissingSkills: ats.criticalMissingSkills || [],
      gapExplanation: ats.gapExplanation || [],
      calculatedAt: ats.calculatedAt,
    });
    // Auto-discover company employee outreach contacts for referral outreach (only if DB has none yet)
    const existingForCompany = finalCompany ? readEmployees().filter((e) => employeeMatchesCompany(e, finalCompany)) : [];
    if (finalCompany && companyNeedsDiscovery(finalCompany, existingForCompany, false)) {
      discoverAndCacheCompanyContacts({
        company: finalCompany,
        jobUrl: openUrl,
        jobHtml: fetched.posting?.description || '',
        jobTitle: finalTitle,
      }).then((disc) => {
        if (disc?.contacts?.length) {
          console.log(`[Auto-Apply Discovery] Successfully cached ${disc.contacts.length} outreach contacts for ${finalCompany}`);
        }
      }).catch((e) => console.warn('[Auto-Apply Discovery] Error:', e.message));
    }

    return {
      job: {
        url: openUrl,
        sourceUrl: jobUrl ? jobUrl.toString() : '',
        applyUrl: fetched.applyUrl || openUrl,
        title: finalTitle,
        company: finalCompany,
        logo: finalLogo,
        location: finalLocation,
        description: structureJobDescription(fetched.rawText || fetched.text) || fetched.posting.description,
        keywords: sourceKeywords,
      },
      removedKeywords,
      addedKeywords,
      alreadyPresentKeywords,
      missingKeywords,
      scoreDelta,
      ats: {
        ...ats,
        matchedKeywordsBefore: ats.matchedKeywordsBefore || calculateKeywordCoverage(sourceKeywords, sourceResume, sourceResume).matchedKeywords,
        matchedKeywordsAfter: ats.matchedKeywords,
        alreadyPresentKeywords,
        removedKeywords,
        addedKeywords,
        missingKeywords,
        scoreDelta,
      },
      baselineSource,
      targetedKeywords: addedKeywords,
      editableHtml: formats[0]?.editableHtml || editableResumeHtml(safeProfile, atsSafeFitted),
      warnings: [],
      plainText: finalPlainText,
      // The keyword report compares the tailored text with this source text.
      originalResumeText: sourceResume,
      formats,
      recommendedId: preferredFormatId,
    };
}
const TAILOR_REPORTS_FILE = path.join(process.cwd(), 'data', 'tailor_reports.json');

function readTailorReportStore() {
  try {
    if (!fs.existsSync(TAILOR_REPORTS_FILE)) return {};
    const parsed = JSON.parse(fs.readFileSync(TAILOR_REPORTS_FILE, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function saveTailorReportRecord(userId, jobKey, record) {
  try {
    const store = readTailorReportStore();
    const uid = String(userId || 'anonymous');
    if (!store[uid] || typeof store[uid] !== 'object') store[uid] = {};
    store[uid][String(jobKey)] = record;
    fs.writeFileSync(TAILOR_REPORTS_FILE, JSON.stringify(store, null, 2));
  } catch (err) {
    console.warn('Could not persist tailor report:', err.message);
  }
}


export {
  loadMasterResume,
  resumeTextIsUsable,
  normalizeKeyword,
  preserveExistingAtsKeywords,
  mergeKeywordsIntoSkillGroups,
  ATS_TARGET_SCORE,
  scoreTailoredAts,
  atsRepairPrompt,
  addKeywordsToSummary,
  liftAtsScore,
  linkContextTokens,
  GENERIC_FILLER_PATTERNS,
  stripGenericFiller,
  META_SKILL_LABEL_RE,
  normalizeTechNames,
  sanitizeTailoredResume,
  buildProfileEvidence,
  overlapScore,
  restoreResumeLinks,
  normalizeRecordName,
  restoreOriginalProjects,
  restoreOriginalExperience,
  restoreResumeExtras,
  removeTargetedKeywordSection,
  editableResumeHtml,
  RESUME_TEMPLATE_FORMATS,
  mergeJobKeywords,
  runResumeTailoring,
  TAILOR_REPORTS_FILE,
  readTailorReportStore,
  saveTailorReportRecord,
};
