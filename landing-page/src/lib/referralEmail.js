/**
 * Referral email draft — built for one specific job and one specific candidate.
 *
 * Everything here comes from two real sources: the posting being applied to and
 * the facts the candidate saved on their profile. Nothing is invented — a skill
 * the candidate never listed is never claimed, a link they never saved is left
 * out, and the job link is always the real company posting.
 *
 * Each posting produces its own email: the requirements named, the projects and
 * internships chosen, the "why this match" paragraph and even the opening/ask
 * phrasing are derived from that job's description and a stable hash of the job,
 * so two different applications never read like the same template.
 */

import { cleanCompanyName } from './jobIdentity.js';

const PROFILE_LINK_RE = /^(https?:\/\/)?[\w-]+(\.[\w-]+)+([/?#]\S*)?$/i;

export function ensureProfileUrl(value) {
  const text = String(value || '').trim();
  if (!text || !PROFILE_LINK_RE.test(text)) return '';
  return /^https?:\/\//i.test(text) ? text : `https://${text.replace(/^\/+/, '')}`;
}

function uniqueTexts(values) {
  const seen = new Set();
  return (Array.isArray(values) ? values : []).map((value) => String(value || '').trim()).filter((value) => {
    const key = value.toLowerCase();
    if (!value || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function naturalList(items) {
  const list = (items || []).filter(Boolean);
  if (list.length <= 1) return list[0] || '';
  if (list.length === 2) return `${list[0]} and ${list[1]}`;
  return `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`;
}

// Resume-parsed education often arrives with the year range repeated inside
// "degree" and "branch". Strip years and collapse the duplicated phrase so the
// sentence reads "2027 B.Tech in Computer Science and Engineering".
export function cleanEducationText(value) {
  return String(value || '')
    .replace(/\b(?:19|20)\d{2}\b/g, ' ')
    .replace(/\s*[–—]\s*/g, ' ')
    .replace(/\s+-\s+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function collapseRepeatedPhrases(value) {
  const words = String(value || '').split(/\s+/).filter(Boolean);
  for (let len = Math.floor(words.length / 2); len >= 2; len -= 1) {
    for (let start = 0; start + len * 2 <= words.length; start += 1) {
      const first = words.slice(start, start + len).join(' ').toLowerCase();
      const second = words.slice(start + len, start + len * 2).join(' ').toLowerCase();
      if (first === second) {
        words.splice(start + len, len);
        return words.join(' ');
      }
    }
  }
  return words.join(' ');
}

function profileLinkEntries(profile) {
  // Exactly the three links the template lists. Anything the candidate left
  // empty is skipped; a personal site saved in "other" fills the Portfolio slot.
  const candidates = [
    { label: 'GitHub', value: profile?.links?.github || profile?.github },
    { label: 'LinkedIn', value: profile?.links?.linkedin || profile?.linkedin },
    {
      label: 'Portfolio',
      value: profile?.links?.portfolio || profile?.portfolio || profile?.website
        || profile?.links?.other,
    },
  ];
  const seen = new Set();
  const links = [];
  for (const candidate of candidates) {
    const url = ensureProfileUrl(candidate.value);
    if (!url || seen.has(url.toLowerCase())) continue;
    seen.add(url.toLowerCase());
    links.push({ label: candidate.label, url });
  }
  return links;
}

// The email must point at the real company posting, never at this dashboard.
export function originalJobUrl(job) {
  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  for (const value of [job?.applyLink, job?.sourceUrl, job?.url]) {
    const url = ensureProfileUrl(value);
    if (!url) continue;
    if (/^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0)([:/]|$)/i.test(url)) continue;
    if (origin && url.toLowerCase().startsWith(origin.toLowerCase())) continue;
    return url;
  }
  return '';
}

function jdMentions(text, phrase) {
  const value = String(phrase || '').trim().toLowerCase();
  if (!value || value.length < 2) return false; // never let "C" match any letter
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`\\b${escaped}\\b`).test(text);
}

const canonSkill = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9+#.]/g, '');

function jobDescription(job) {
  return String(job?.description || job?.summary || job?.about || '').toLowerCase();
}

function jobTitleOf(job) {
  const raw = String(job?.title || job?.role || '').trim();
  return cleanRoleTitle(raw) || 'this role';
}

/** Required + preferred skills, accepting both admin and feed job shapes. */
function jobRequirements(job) {
  const required = uniqueTexts([
    ...(Array.isArray(job?.requiredSkills) ? job.requiredSkills : []),
    ...(Array.isArray(job?.mustHaveSkills) ? job.mustHaveSkills : []),
    ...(Array.isArray(job?.skills) ? job.skills : []),
  ]);
  const preferred = uniqueTexts([
    ...(Array.isArray(job?.preferredSkills) ? job.preferredSkills : []),
    ...(Array.isArray(job?.goodToHaveSkills) ? job.goodToHaveSkills : []),
  ]).filter((skill) => !required.some((item) => canonSkill(item) === canonSkill(skill)));
  return { required, preferred };
}

/** Every fact the candidate actually saved, used only to verify claims. */
function profileEvidence(profile) {
  const projects = (Array.isArray(profile?.projects) ? profile.projects : [])
    .map((project) => `${project?.title || ''} ${project?.technologies || ''} ${project?.description || ''}`);
  const experience = (Array.isArray(profile?.experience) ? profile.experience : [])
    .map((item) => `${item?.title || item?.role || ''} ${item?.company || ''} ${item?.description || ''}`);
  const education = (Array.isArray(profile?.education) ? profile.education : [])
    .map((item) => `${item?.degree || ''} ${item?.branch || ''} ${item?.institution || ''}`);
  return [
    ...(Array.isArray(profile?.skills) ? profile.skills : []),
    ...projects,
    ...experience,
    ...education,
    String(profile?.resume?.text || ''),
  ].join(' ');
}

// Rank the candidate's own skills by how well the posting asks for them. Only
// skills saved on the profile can appear — the JD never invents experience.
function rankSkillsForJob(userSkills, job) {
  const text = jobDescription(job);
  const { required, preferred } = jobRequirements(job);
  const requiredCanon = required.map(canonSkill);
  const preferredCanon = preferred.map(canonSkill);
  return userSkills.map((skill, index) => {
    const canon = canonSkill(skill);
    // A one-letter skill such as "C" is often a JD parsing artefact; only keep
    // it when the description actually spells it out.
    const backedByDescription = jdMentions(text, skill);
    const meaningful = canon.length >= 2 || backedByDescription;
    let score = 0;
    if (requiredCanon.includes(canon) && meaningful) score = 4;
    else if (preferredCanon.includes(canon) && meaningful) score = 3;
    else if (backedByDescription) score = 2;
    else if (canon.split(/[^a-z0-9+#.]+/).some((token) => token.length > 2 && jdMentions(text, token))) score = 1;
    return { skill, index, score };
  }).sort((a, b) => b.score - a.score || a.index - b.index);
}

// Name what the company actually says it works on, using the JD's own wording.
const FRONTEND_ROLE_RE = /\b(front[- ]?end|ui|ux|react|angular|vue|web)\b/i;
const BACKEND_ROLE_RE = /\b(back[- ]?end|server|api|platform|infrastructure|devops|data|ml|ai)\b/i;

function jdFocusPhrases(job) {
  const text = jobDescription(job);
  if (!text) return [];
  const rules = [
    { re: /\b(ui component|user interface|front[- ]?end|react|figma)\b/, phrase: 'interactive frontend interfaces' },
    { re: /\b(api integration|data contract|rest api|microservice)\b/, phrase: 'API-driven services' },
    { re: /\b(ai-assisted|ai\/llm|generative ai|large language model|agentic)\b/, phrase: 'AI-assisted development' },
    { re: /\b(performance|re-render|bundle size|devtools|low latency)\b/, phrase: 'fast, reliable experiences' },
    { re: /\baccessib\w*\b|\bresponsiv\w*\b|\bedge case\b/, phrase: 'quality and accessibility' },
    { re: /\bdevops\b|\bcloud\b|\bdeploy\w*\b|\bkubernetes\b|\bci\/cd\b/, phrase: 'cloud and DevOps work' },
    { re: /\bmachine learning\b|\bdata scien\w*\b|\banalytics\b|\bdata pipeline\b/, phrase: 'data-driven systems' },
    { re: /\b(payments?|banking|fintech|financial)\b/, phrase: 'financial systems at scale' },
    { re: /\b(kyc|aml|compliance|risk|fraud)\b/, phrase: 'compliance and risk workflows' },
    { re: /\b(security|threat|vulnerab\w*)\b/, phrase: 'security engineering' },
    { re: /\b(testing|quality assurance|automation framework|sdet)\b/, phrase: 'test automation and quality' },
    { re: /\b(mobile|android|ios|react native|flutter)\b/, phrase: 'mobile product work' },
    { re: /\b(distributed|scalab\w*|high[- ]volume|throughput)\b/, phrase: 'distributed, scalable systems' },
  ];
  const title = jobTitleOf(job);
  const frontendTitle = FRONTEND_ROLE_RE.test(title);
  const backendTitle = BACKEND_ROLE_RE.test(title) && !frontendTitle;
  return rules
    .filter((rule) => rule.re.test(text))
    .map((rule) => rule.phrase)
    // A backend/data posting that merely mentions React is not a frontend role.
    .filter((phrase) => !(backendTitle && phrase === 'interactive frontend interfaces'))
    .slice(0, 3);
}

const LEADING_VERB_RE = /^(?:i\s+)?(?:built|build|created|create|developed|develop|designed|design|made|make|worked on|working on)\b[\s,:–—-]*/i;
const CERT_SUFFIX_RE = /\s*(?:[-–—|•]\s*certificate\b.*|\(\s*certificate\s*\)|\bcertificate\s*)$/i;
const PLURAL_HEAD_EXCEPTIONS = new Set(['aws', 'ios', 'macos', 'redis', 'nextjs', 'nodejs', 'reactjs', 'vuejs', 'expressjs', 'kubernetes', 'postgres', 'graphql', 'devops', 'mlops']);
const UNCOUNTABLE_HEADS = new Set(['software', 'backend', 'frontend', 'infrastructure', 'architecture', 'analytics', 'automation', 'data', 'security', 'cloud', 'tooling', 'monitoring', 'observability']);
const JD_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'you', 'will', 'are', 'our', 'your', 'team', 'work', 'working',
  'role', 'experience', 'skills', 'ability', 'strong', 'using', 'have', 'from', 'this', 'that',
  'into', 'more', 'than', 'years', 'year', 'plus', 'preferred', 'required', 'responsibilities',
  'qualifications', 'about', 'company', 'intern', 'internship', 'engineer', 'developer', 'build',
  'building', 'design', 'develop', 'looking', 'seeking', 'candidate', 'good', 'great', 'best',
  'knowledge', 'understanding', 'familiarity', 'including', 'across', 'such', 'well', 'both',
]);

function cleanProseText(value) {
  return String(value || '')
    .replace(/([A-Za-z0-9/])-\s+([a-z])/g, '$1-$2')
    .replace(/\s+/g, ' ')
    .trim();
}

function decodeEntities(value) {
  return String(value || '')
    .replace(/&amp;/gi, '&')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

// A location tail such as "— Hyderabad, Telangana, India" or "(Remote)" is
// posting metadata, not part of the role name.
const LOCATION_TAIL_RE = /\s*[–—|-]\s*[A-Z][\w .']*(?:,\s*[A-Z][\w .']*){1,4}\s*$/;
const AT_COMPANY_TAIL_RE = /\s+at\s+[A-Z][\w&.'-]*(?:\s+[A-Z][\w&.'-]*){0,4}\s*$/;

function cleanRoleTitle(value) {
  let title = cleanProseText(decodeEntities(value)).replace(CERT_SUFFIX_RE, '').trim();
  // Drop a trailing "<...> at <Company>" plus any trailing location list.
  title = title.replace(AT_COMPANY_TAIL_RE, '').trim();
  title = title.replace(LOCATION_TAIL_RE, '').trim();
  title = title.replace(/\s*[–—|-]\s*$/, '').trim();
  return title;
}

// The bare role name without the "at Company — Location" wrapper used by job
// boards. Falls back to the full cleaned title when nothing would be left.
function roleNameForJob(job) {
  const raw = String(job?.title || job?.role || '').trim();
  const cleaned = cleanRoleTitle(raw) || 'this role';
  // "AI/ML Intern – Agentic AI at Stackular — Hyderabad, Telangana, India"
  const atIndex = cleanProseText(decodeEntities(raw)).lastIndexOf(' at ');
  if (atIndex > 12) {
    const stem = cleanRoleTitle(raw.slice(0, atIndex));
    if (stem && stem.length >= 8) return stem;
  }
  return cleaned;
}

function isMetaRequisitionTitle(title) {
  return /^(?:job\s+)?requisition\b/i.test(title) || /\breferrals?\s+only\b/i.test(title);
}

function articleFor(value) {
  return /^[aeiou]/i.test(String(value || '').trim()) ? 'an' : 'a';
}

// One short, readable clause from free text the candidate wrote: no leading
// "Built a…", no trailing full stop, never cut mid-word.
function shortClause(value, limit = 150) {
  let text = cleanProseText(value);
  if (!text) return '';
  text = text.replace(LEADING_VERB_RE, '').trim();
  if (text.length > limit) {
    const cut = text.slice(0, limit);
    const stop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('; '), cut.lastIndexOf(', '));
    text = stop > 70 ? cut.slice(0, stop) : cut.trim();
  }
  return text.replace(/[\s.;,]+$/, '').trim();
}

function isPluralOrUncountableHead(clause) {
  const head = clause.split(/\s+(?:with|for|using|that|which|in|on|of|to|from|by|and)\b|,/i)[0].trim();
  const lastWord = (head.split(/\s+/).pop() || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!lastWord) return false;
  if (UNCOUNTABLE_HEADS.has(lastWord)) return true;
  if (PLURAL_HEAD_EXCEPTIONS.has(lastWord)) return false;
  return lastWord.length > 3 && lastWord.endsWith('s') && !/(?:ss|us|is|ics|as|os)$/.test(lastWord);
}

// "an AI-powered health platform" — the description often arrives as a bare
// noun phrase, so give it the article a person would say out loud, unless it is
// already plural/uncountable or starts with a gerund.
function asNounClause(value) {
  const clause = shortClause(value);
  if (!clause) return '';
  // "I built X, a fee dashboard…" — a determiner that opened the candidate's
  // own sentence reads mid-sentence here, so lower-case it.
  if (/^(a|an|the)\b/i.test(clause)) return clause.replace(/^(a|an|the)\b/i, (word) => word.toLowerCase());
  if (/^(my|our|this|its|it)\b/i.test(clause)) return clause;
  if (/^[a-z]+ing\b/i.test(clause)) return `focused on ${clause.charAt(0).toLowerCase()}${clause.slice(1)}`;
  if (isPluralOrUncountableHead(clause)) return clause;
  return `${articleFor(clause)} ${clause}`;
}

function jdTerms(job) {
  const raw = `${job?.title || ''} ${job?.role || ''} ${jobDescription(job)}`;
  return uniqueTexts(
    raw
      .toLowerCase()
      .split(/[^a-z0-9+#./-]+/)
      .map((token) => token.replace(/^[-./]+|[-./]+$/g, ''))
      .filter((token) => token.length >= 3 && !JD_STOP_WORDS.has(token)),
  ).slice(0, 40);
}

// How the posting asks for a skill decides its weight. Checks listed skills,
// JD focus areas, and actual JD/title terms so different roles pick the most
// relevant project and experience.
function highlightScore(entry, job) {
  const blob = [entry.title, entry.role, entry.company, entry.technologies, entry.description]
    .map((value) => String(value || '').toLowerCase())
    .filter(Boolean)
    .join(' ');
  if (!blob) return 0;
  const { required, preferred } = jobRequirements(job);
  const listed = (skills, weight) => (skills || [])
    .map((skill) => String(skill || '').trim().toLowerCase())
    .filter((skill) => skill.length >= 3)
    .reduce((score, skill) => (blob.includes(skill) ? score + weight : score), 0);
  const focus = naturalList(jdFocusPhrases(job)).split(/ and |, /).filter((phrase) => phrase.length > 3);
  const focusScore = focus.reduce((score, phrase) => {
    const head = phrase.split(/\s+/)[0];
    return head.length >= 4 && blob.includes(head) ? score + 1 : score;
  }, 0);
  const descScore = jdTerms(job).reduce((score, term) => (
    new RegExp(`\\b${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(blob) ? score + 1 : score
  ), 0);
  return listed(required, 4) + listed(preferred, 3) + focusScore + Math.min(descScore, 6);
}

/**
 * The project/internship lines the mail leads with: whichever entries on the
 * profile overlap most with this posting's own language. Ties keep profile
 * order, and entries with no overlap fall back to the first saved entry.
 */
export function pickHighlights(profile, job, limit = 2) {
  const projects = (Array.isArray(profile?.projects) ? profile.projects : [])
    .filter((project) => String(project?.title || '').trim())
    .map((project, index) => ({ kind: 'project', entry: project, index, score: highlightScore(project, job) }));
  const experience = (Array.isArray(profile?.experience) ? profile.experience : [])
    .filter((item) => String(item?.title || item?.role || '').trim() || String(item?.company || '').trim())
    .map((item, index) => ({ kind: 'experience', entry: item, index, score: highlightScore(item, job) }));

  // A posting steers the choice whenever it overlaps with a saved entry;
  // completely unrelated postings keep the first entry they saved.
  const best = (items) => {
    if (!items.length) return null;
    const top = [...items].sort((a, b) => b.score - a.score || a.index - b.index)[0];
    return top.score >= 1 ? top : items[0];
  };

  const project = best(projects);
  const internship = best(experience);
  // A project leads the mail, then the internship, then a second project.
  const chosen = [project, internship].filter(Boolean);
  if (chosen.length < limit) {
    const spare = [...projects]
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .find((item) => item !== project);
    if (spare) chosen.push(spare);
  }

  return chosen.slice(0, Math.max(1, limit)).map(({ kind, entry, score }) => (kind === 'project'
    ? { kind, score, title: cleanProseText(entry.title), technologies: entry.technologies, description: entry.description }
    : { kind, score, title: cleanRoleTitle(entry.title || entry.role), company: cleanProseText(entry.company), description: entry.description }));
}

function projectLine(highlight) {
  const title = highlight.title;
  const clause = asNounClause(highlight.description);
  const tech = uniqueTexts(String(highlight.technologies || '').split(/[,/|]+/)).slice(0, 3);
  if (clause) return `I built ${title}, ${clause}.`;
  if (tech.length) return `I built ${title} using ${naturalList(tech)}.`;
  return `I built ${title}.`;
}

function experienceLine(highlight, withAlso = false) {
  const role = highlight.title;
  const company = String(highlight.company || '').trim();
  const clause = shortClause(highlight.description, 140);
  const head = [role ? `${articleFor(role)} ${role}` : 'an intern', company ? ` at ${company}` : ''].join('');
  const lead = withAlso ? 'I was also' : 'I was';
  if (clause) return `${lead} ${head}, working on ${clause}.`;
  return `${lead} ${head}.`;
}

/* ------------------------------------------------------------------ */
/* Per-job match reasoning                                             */
/* ------------------------------------------------------------------ */

function hashSeed(...parts) {
  const text = parts.filter(Boolean).join('|').toLowerCase();
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function pick(list, seed, shift = 0) {
  if (!list.length) return null;
  return list[(seed >>> shift) % list.length];
}

// Same idea as `pick`, but the rewrite round also advances the index so asking
// for another version of the same email never returns the identical sentence.
function pickRotating(list, seed, shift, round) {
  if (!list.length) return null;
  const offset = (seed >>> shift) + Math.max(0, Math.floor(round || 0));
  return list[offset % list.length];
}

function matchedRequiredSkills(profile, job) {
  const { required } = jobRequirements(job);
  if (!required.length) return [];
  const evidence = profileEvidence(profile);
  const profileSkills = uniqueTexts(profile?.skills);
  return required.filter((skill) => {
    const canon = canonSkill(skill);
    if (!canon || canon.length < 2) return false;
    if (profileSkills.some((saved) => canonSkill(saved) === canon)) return true;
    return jdMentions(evidence, skill);
  });
}

function educationSummary(profile) {
  const list = Array.isArray(profile?.education) ? profile.education : [];
  const entry = list.find((item) => item?.graduationYear && /b\.?tech|b\.?e\b|bachelor|b\.?sc|m\.?tech/i.test(`${item.degree || ''} ${item.branch || ''}`))
    || list.find((item) => item?.graduationYear)
    || list[0] || {};
  const rawDegree = entry.degree || entry.course || '';
  const rawBranch = entry.branch || entry.specialization || entry.field || '';
  const yearSource = [entry.graduationYear, rawDegree, rawBranch, profile?.batch].filter(Boolean).join(' ');
  const years = (yearSource.match(/\b(?:19|20)\d{2}\b/g) || []).map(Number);
  const endYear = years.length ? String(Math.max(...years)) : '';
  const degree = collapseRepeatedPhrases(cleanEducationText(rawDegree));
  const branch = collapseRepeatedPhrases(cleanEducationText(rawBranch));
  const branchIsRedundant = !branch
    || degree.toLowerCase().includes(branch.toLowerCase())
    || branch.toLowerCase().includes(degree.toLowerCase());
  const studyCore = [degree, branchIsRedundant ? '' : branch].filter(Boolean).join(' ');
  return { endYear, degree, branch, studyCore, study: [endYear, studyCore].filter(Boolean).join(' ') };
}

/**
 * Concrete, evidence-backed reasons this candidate fits this posting.
 * Every reason names a fact from the job or the profile — never a guess.
 */
export function buildReferralMatchReasons(profile = {}, job = {}, { compact = false } = {}) {
  const reasons = [];
  const { required } = jobRequirements(job);
  const matched = matchedRequiredSkills(profile, job);
  const focus = jdFocusPhrases(job);
  const focusText = naturalList(focus);
  const text = jobDescription(job);
  // A single letter such as "C" is usually an ATS parsing artefact; only name it
  // when the description really spells it out.
  const asked = required
    .filter((skill) => canonSkill(skill).length >= 2 || jdMentions(text, skill))
    .slice(0, 4);
  const matchedTop = matched.slice(0, 4);
  const hasProjects = Array.isArray(profile.projects) && profile.projects.length > 0;
  const hasExperience = Array.isArray(profile.experience) && profile.experience.length > 0;

  if (matchedTop.length && asked.length) {
    const where = hasProjects && hasExperience
      ? 'projects and internship work'
      : (hasExperience ? 'internship work' : 'project work');
    reasons.push({
      title: 'Skills the posting asks for',
      detail: compact
        // The evidence lines below already say where the work happened, so this
        // sentence only names the overlap.
        ? `The role asks for ${naturalList(asked)}, and ${naturalList(matchedTop)} ${matchedTop.length > 1 ? 'are' : 'is'} already part of my hands-on work.`
        : `The role asks for ${naturalList(asked)}, and I've used ${naturalList(matchedTop)} in my ${where}.`,
    });
  }

  if (!reasons.length && focusText) {
    reasons.push({
      title: 'Domain alignment',
      detail: `The role centres on ${focusText}, which is the area my recent work sits in.`,
    });
  }

  const { studyCore, endYear, degree } = educationSummary(profile);
  const core = degree || studyCore;
  const year = Number(endYear) || 0;
  const expected = year > new Date().getFullYear();
  const experienceLabel = String(job?.filters?.experienceLabel || '').trim();
  if (core && (year || experienceLabel)) {
    const lead = expected
      ? `I'm completing my ${core} in ${year}`
      : (year ? `I'm a ${year} ${core} graduate` : `I hold a ${core}`);
    const tail = experienceLabel
      ? (expected ? `, which puts me right in the ${experienceLabel} range.` : `, so the ${experienceLabel} range fits where I am right now.`)
      : ', which matches the level this role is hiring at.';
    reasons.push({ title: 'Eligibility', detail: `${lead}${tail}` });
  }

  return reasons.slice(0, 3);
}

/* ------------------------------------------------------------------ */
/* Email composition                                                   */
/* ------------------------------------------------------------------ */

const OPENINGS = [
  (role, company) => `I'm applying for the ${role} role at ${company} and wanted to reach out to you directly.`,
  (role, company) => `I've just applied for the ${role} opening at ${company} and hoped I could introduce myself.`,
  (role, company) => `I'm writing about the ${role} role at ${company} — I applied this week and wanted to connect with you.`,
  (role, company) => `The ${role} opening at ${company} caught my attention, so I applied and wanted to reach out to you directly.`,
  (role, company) => `I recently applied for the ${role} position at ${company} and would love to introduce myself.`,
];

const WHY_INTROS = [
  'A few specifics on why I think this is a fit:',
  'On the fit side, a few things line up:',
  'Here is why the role and my background line up:',
];

const ASKS = [
  (role) => `Would you be open to referring me for the ${role} role?`,
  () => 'If you think my background fits, would you be comfortable referring me?',
  () => 'Would you be willing to refer me for this opening?',
  () => 'If it looks like a fit, I would be grateful for a referral.',
];

const INTERESTS = [
  (focus, company) => `What drew me to ${company} is the ${focus} described in the posting.`,
  (focus, company) => `The posting's focus on ${focus} is exactly the kind of work I want to do.`,
  (focus, company) => `I was drawn to ${company} because the role sits close to ${focus}.`,
];

const RECIPIENT_LINES = [
  (role, company) => `Given your ${role} experience at ${company}, I'd really value your perspective.`,
  (role, company) => `Since you work as ${articleFor(role)} ${role} at ${company}, your view on the team would mean a lot.`,
  (role, company) => `I'd especially appreciate the read of someone doing ${role} work at ${company}.`,
];

const GENERIC_NAME_RE = /^(hiring|manager|team|recruiter|talent|hr|careers?|admin|support|people|referral|referrals|unknown|na|n\/a)$/i;

function cleanRecipientName(recipientName, company) {
  const name = String(recipientName || '').trim();
  if (!name) return 'there';
  const first = name.split(/\s+/)[0].replace(/[^\p{L}'.-]/gu, '');
  if (!first || GENERIC_NAME_RE.test(first)) return 'there';
  const companyKey = String(company || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (companyKey && companyKey === first.toLowerCase().replace(/[^a-z0-9]/g, '')) return 'there';
  if (companyKey && companyKey.length > 3 && name.toLowerCase().replace(/[^a-z0-9]/g, '').includes(companyKey)) return 'there';
  return first;
}

/**
 * The greeting name a recipient will actually see: first name of the contact,
 * or "there" when the contact has no usable personal name. Shared by the
 * composer preview and the send-time merge so both always agree.
 */
export function referralGreetingName(recipientName = '', company = '') {
  return cleanRecipientName(recipientName, company);
}

/**
 * Preview/display version of a draft: resolves the merge tag for the currently
 * selected recipient so no raw {{outreachEmployeeName}} is ever visible.
 */
export function referralPreviewBody(body, { recipientName = '', company = '' } = {}) {
  return String(body || '').replace(
    /\{\{outreachEmployeeName\}\}/g,
    referralGreetingName(recipientName, company),
  );
}

/**
 * Fill the per-contact greeting and add one recipient-aware line, so two people
 * at the same company never receive a byte-identical message.
 */
export function personalizeReferralBody(body, {
  recipientName = '',
  recipientRole = '',
  company = '',
  seedKey = '',
} = {}) {
  const text = String(body || '');
  if (!text) return '';
  const name = cleanRecipientName(recipientName, company);
  let output = text.replace(/\{\{outreachEmployeeName\}\}/g, name);

  const role = String(recipientRole || '').trim();
  const usableRole = role
    && !GENERIC_NAME_RE.test(role.split(/\s+/)[0])
    && role.length <= 60
    && !new RegExp(`\\b${String(company || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(role);
  if (!usableRole) return output;

  const paragraphs = output.split('\n\n');
  if (paragraphs.length < 3) return output;
  if (paragraphs.some((paragraph) => paragraph.toLowerCase().includes(role.toLowerCase()))) return output;

  const seed = hashSeed(seedKey, name, role, company);
  const line = pick(RECIPIENT_LINES, seed)(role, company || 'the company');
  paragraphs[1] = `${paragraphs[1]} ${line}`;
  output = paragraphs.join('\n\n');
  return output;
}

export function buildReferralEmail({
  profile = {},
  job = {},
  hasResume = false,
  resumeName = '',
  style = 'detailed',
  variation = 0,
} = {}) {
  const fullName = String(profile.fullName || '').trim() || 'Candidate';
  const jobTitle = jobTitleOf(job);
  const company = String(job?.company || '').trim() || 'your company';
  // `variation` lets "Rewrite message" produce a genuinely different composition
  // for the same job without ever inventing facts: only the order of evidence,
  // the opening/ask phrasing and the emphasis rotate.
  const round = Math.max(0, Math.floor(Number(variation) || 0));
  const baseSeed = hashSeed(job?.id, jobTitle, company, String(job?.description || '').slice(0, 120));
  const seed = (baseSeed + round * 2654435761) >>> 0;
  const userSkills = uniqueTexts(profile.skills);
  const ranked = rankSkillsForJob(userSkills, job);
  const relevant = ranked.filter(({ score }) => score > 0).slice(0, 5).map(({ skill }) => skill);
  const listedSkills = relevant.length >= 3
    ? relevant
    : ranked.slice(0, 5).map(({ skill }) => skill);
  const focus = jdFocusPhrases(job);
  const focusText = naturalList(focus);

  const { studyCore, study, endYear, degree } = educationSummary(profile);
  const coreStudy = degree || studyCore;
  const studyYear = Number(endYear) || 0;
  const stillStudying = studyYear > new Date().getFullYear();

  // Lead with the work that matches this posting. A "concise" rewrite keeps a
  // single strongest line; the detailed draft keeps two.
  const limit = style === 'concise' ? 1 : 2;
  const highlights = pickHighlights(profile, job, limit);
  const relevantHighlights = highlights.filter((highlight) => (highlight.score || 0) > 0);
  const pool = relevantHighlights.length ? relevantHighlights : highlights.slice(0, 1);
  // Alternate which saved entry leads, so a rewrite of the same posting does not
  // open with the same sentence every time.
  const rotated = round % 2 === 1 && pool.length > 1 ? [...pool.slice(1), pool[0]] : pool;
  const chosen = rotated.slice(0, limit);
  const evidence = chosen.map((highlight, index) => (
    highlight.kind === 'project' ? projectLine(highlight) : experienceLine(highlight, index > 0)
  )).filter(Boolean);

  // Nothing saved under projects/experience: fall back to the study line and the
  // skills that this posting actually asks for.
  const fallback = [];
  if (!evidence.length) {
    if (studyCore) {
      const studyLine = stillStudying
        ? `I'm completing my ${coreStudy} in ${studyYear} and actively looking for software engineering opportunities.`
        : (studyYear
          ? `I'm a ${studyYear} ${coreStudy} graduate, actively looking for software engineering opportunities.`
          : 'I\'m actively looking for software engineering opportunities.');
      fallback.push(studyLine);
    }
    if (listedSkills.length) {
      fallback.push(`I've worked on projects using ${naturalList(listedSkills)}.`);
    }
  }

  const metaTitle = isMetaRequisitionTitle(jobTitle);
  const opening = metaTitle
    ? `I'm reaching out about the open engineering role at ${company} and wanted to connect with you directly.`
    : (pickRotating(OPENINGS, seed, 0, round) || OPENINGS[0])(roleNameForJob(job), company);

  // The explicit "why this match" paragraph: job-specific, evidence-backed.
  const allReasons = buildReferralMatchReasons(profile, job, { compact: evidence.length > 0 })
    .filter((reason) => reason.title !== 'Eligibility' || evidence.length > 0);
  const reasons = style === 'concise' ? allReasons.slice(0, 2) : allReasons;
  const whyIntro = pickRotating(WHY_INTROS, seed, 5, round) || WHY_INTROS[0];
  const whyParagraph = reasons.length
    ? `${whyIntro} ${reasons.map((reason) => reason.detail).join(' ')}`
    : '';

  const interestLine = focusText && style !== 'concise'
    ? (pickRotating(INTERESTS, seed, 9, round) || INTERESTS[0])(focusText, company)
    : '';

  const ask = metaTitle
    ? `I'd love the chance to contribute to ${company}'s engineering team. Would you be open to referring me?`
    : (pickRotating(ASKS, seed, 3, round) || ASKS[0])(jobTitle);

  // Details are emitted only when the candidate actually saved them.
  const links = profileLinkEntries(profile);
  const linkByLabel = Object.fromEntries(links.map(({ label, url }) => [label, url]));
  const jobUrl = originalJobUrl(job);
  const details = [
    hasResume ? `Resume: attached${resumeName ? ` — ${resumeName}` : ''}` : '',
    linkByLabel.LinkedIn ? `LinkedIn: ${linkByLabel.LinkedIn}` : '',
    linkByLabel.GitHub ? `GitHub: ${linkByLabel.GitHub}` : '',
    linkByLabel.Portfolio ? `Portfolio: ${linkByLabel.Portfolio}` : '',
    jobUrl ? `Job Link: ${jobUrl}` : '',
  ].filter(Boolean);

  return [
    'Hi {{outreachEmployeeName}},',
    opening,
    whyParagraph,
    ...(evidence.length ? evidence : fallback),
    interestLine,
    ask,
    details.length ? `Here are my details for your reference:\n\n${details.join('\n')}` : '',
    'Thanks so much for your time!',
    `Best regards,\n${fullName}`,
  ].filter(Boolean).join('\n\n');
}

// Attachment name shared by the draft, the send payload and the UI banner:
// "Nelluru_Jaswanth_Certa_resume.pdf" — short, clean, no legal suffixes.
const RESUME_COMPANY_NOISE = new Set([
  'pvt', 'private', 'ltd', 'limited', 'inc', 'incorporated', 'corp', 'corporation',
  'llc', 'llp', 'plc', 'co', 'company', 'india', 'global', 'worldwide',
  'international', 'group', 'holdings', 'consultants', 'consulting', 'property',
  'technologies', 'technology', 'solutions', 'services', 'systems', 'software',
  'semiconductor', 'semiconductors', 'enterprises', 'ventures',
]);

function shortResumeCompanyToken(rawCompany) {
  const cleaned = cleanCompanyName(rawCompany || '')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[^A-Za-z0-9]+/g, ' ')
    .trim();
  if (!cleaned) return 'Company';
  const words = cleaned.split(/\s+/).filter(Boolean);
  const core = words.filter((w) => !RESUME_COMPANY_NOISE.has(w.toLowerCase()));
  const chosen = (core.length ? core : words).slice(0, 2);
  let token = chosen.join('_');
  if (token.length > 20 && chosen.length > 1) token = chosen[0];
  if (token.length > 20) token = token.slice(0, 20).replace(/_+$/g, '');
  return token || 'Company';
}

export function referralResumeFileName(profile, job) {
  const person = String(profile?.fullName || '')
    .trim()
    .toLowerCase()
    .replace(/\b[a-z]/g, (char) => char.toUpperCase())
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'Candidate';
  const company = shortResumeCompanyToken(job?.company);
  return `${person}_${company}_resume.pdf`;
}

export function referralSubject(job) {
  const title = String(job?.title || job?.role || '').trim() || 'Role';
  const company = String(job?.company || '').trim();
  return company
    ? `Application Referral Request: ${title} at ${company}`
    : `Application Referral Request: ${title}`;
}
