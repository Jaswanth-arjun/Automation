/**
 * Referral email draft.
 *
 * The mail is built only from facts the candidate saved on their profile and
 * from the job they are applying to. Nothing is hardcoded: a profile link the
 * candidate never added is simply left out, and the job link is always the real
 * company posting (never this dashboard).
 *
 * It reads like a note a person would actually send — one line saying you saw
 * the opening, one or two lines naming the project/internship that matches this
 * posting, one line asking for the referral — instead of a generic "I am a
 * student looking for opportunities" paragraph. The evidence lines are chosen
 * per posting, so every job gets its own email.
 */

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

// Rank the candidate's own skills by how well the posting asks for them. Only
// skills saved on the profile can appear — the JD never invents experience.
function rankSkillsForJob(userSkills, job) {
  const text = jobDescription(job);
  const required = (job?.requiredSkills || []).map(canonSkill);
  const preferred = (job?.preferredSkills || []).map(canonSkill);
  return userSkills.map((skill, index) => {
    const canon = canonSkill(skill);
    // A one-letter skill such as "C" is often a JD parsing artefact; only keep
    // it when the description actually spells it out.
    const backedByDescription = jdMentions(text, skill);
    const meaningful = canon.length >= 2 || backedByDescription;
    let score = 0;
    if (required.includes(canon) && meaningful) score = 4;
    else if (preferred.includes(canon) && meaningful) score = 3;
    else if (backedByDescription) score = 2;
    else if (canon.split(/[^a-z0-9+#.]+/).some((token) => token.length > 2 && jdMentions(text, token))) score = 1;
    return { skill, index, score };
  }).sort((a, b) => b.score - a.score || a.index - b.index);
}

// Name what the company actually says it works on, using the JD's own wording.
function jdFocusPhrases(job) {
  const text = jobDescription(job);
  if (!text) return [];
  const rules = [
    { re: /\b(ui component|user interface|front[- ]?end|react|figma)\b/, phrase: 'interactive frontend interfaces' },
    { re: /\b(api integration|data contract|rest api)\b/, phrase: 'API-driven products' },
    { re: /\b(ai-assisted|ai\/llm|generative ai|large language model)\b/, phrase: 'AI-assisted development' },
    { re: /\b(performance|re-render|bundle size|devtools)\b/, phrase: 'fast, reliable experiences' },
    { re: /\baccessib\w*\b|\bresponsiv\w*\b|\bedge case\b/, phrase: 'quality and accessibility' },
    { re: /\bdevops\b|\bcloud\b|\bdeploy\w*\b|\bkubernetes\b/, phrase: 'cloud and delivery work' },
    { re: /\bmachine learning\b|\bdata scien\w*\b|\banalytics\b/, phrase: 'data-driven systems' },
  ];
  return rules.filter((rule) => rule.re.test(text)).map((rule) => rule.phrase).slice(0, 2);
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

function cleanRoleTitle(value) {
  return cleanProseText(value).replace(CERT_SUFFIX_RE, '').trim();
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
  return listed(job?.requiredSkills, 4) + listed(job?.preferredSkills, 3)
    + listed(job?.skills, 3) + focusScore + Math.min(descScore, 6);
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

  return chosen.slice(0, Math.max(1, limit)).map(({ kind, entry }) => (kind === 'project'
    ? { kind, title: cleanProseText(entry.title), technologies: entry.technologies, description: entry.description }
    : { kind, title: cleanRoleTitle(entry.title || entry.role), company: cleanProseText(entry.company), description: entry.description }));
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

export function buildReferralEmail({ profile = {}, job = {}, hasResume = false, resumeName = '', style = 'detailed' } = {}) {
  const fullName = String(profile.fullName || '').trim() || 'Candidate';
  const jobTitle = String(job.title || job.role || 'this role').trim();
  const company = String(job.company || '').trim() || 'your company';
  const userSkills = uniqueTexts(profile.skills);
  // Pick the posting's priorities from the skills the candidate really has.
  const ranked = rankSkillsForJob(userSkills, job);
  const relevant = ranked.filter(({ score }) => score > 0).slice(0, 5).map(({ skill }) => skill);
  const listedSkills = relevant.length >= 3
    ? relevant
    : ranked.slice(0, 5).map(({ skill }) => skill);
  const focusText = naturalList(jdFocusPhrases(job));

  // "2027 B.Tech in Computer Science and Engineering" — only from saved
  // education, never a guessed year, degree or branch.
  const educationList = Array.isArray(profile.education) ? profile.education : [];
  const education = educationList.find((entry) => entry?.graduationYear && /b\.?tech|b\.?e\b|bachelor/i.test(`${entry.degree || ''} ${entry.branch || ''}`))
    || educationList.find((entry) => entry?.graduationYear)
    || educationList[0] || {};
  const rawDegree = education.degree || education.course || '';
  const rawBranch = education.branch || education.specialization || education.field || '';
  const yearSource = [education.graduationYear, rawDegree, rawBranch, profile.batch].filter(Boolean).join(' ');
  const years = (yearSource.match(/\b(?:19|20)\d{2}\b/g) || []).map(Number);
  const endYear = years.length ? String(Math.max(...years)) : '';
  const degree = collapseRepeatedPhrases(cleanEducationText(rawDegree));
  const branch = collapseRepeatedPhrases(cleanEducationText(rawBranch));
  const branchIsRedundant = !branch
    || degree.toLowerCase().includes(branch.toLowerCase())
    || branch.toLowerCase().includes(degree.toLowerCase());
  const studyCore = [degree, branchIsRedundant ? '' : branch].filter(Boolean).join(' ');
  const study = [endYear, studyCore].filter(Boolean).join(' ');

  // Lead with the work that matches this posting. A "concise" rewrite keeps a
  // single strongest line; the detailed draft keeps two.
  const highlights = pickHighlights(profile, job, style === 'concise' ? 1 : 2);
  const evidence = highlights.slice(0, style === 'concise' ? 1 : 2).map((highlight, index) => (
    highlight.kind === 'project' ? projectLine(highlight) : experienceLine(highlight, index > 0)
  )).filter(Boolean);

  // Nothing saved under projects/experience: fall back to the study line and the
  // skills that this posting actually asks for.
  const fallback = [];
  if (!evidence.length) {
    if (studyCore) fallback.push(`I'm ${articleFor(study)} ${study} student, actively looking for Software Engineering opportunities.`);
    if (listedSkills.length) {
      fallback.push(`I've worked on projects using ${naturalList(listedSkills)}.${focusText ? ` That lines up with ${company}'s focus on ${focusText}.` : ''}`);
    }
  }

  // These mails go to people who work at the company (or to the inboxes
  // published for it), not to a hiring post that asked for applicants, so the
  // note opens with where the candidate is applying rather than "saw you were
  // hiring".
  const metaTitle = isMetaRequisitionTitle(jobTitle);
  const opening = metaTitle
    ? `I'm reaching out regarding the open role at ${company} (${jobTitle}) and wanted to connect with you directly.`
    : `I'm applying for the ${jobTitle} role at ${company} and wanted to reach out to you directly.`;

  const matchedSkillList = relevant.slice(0, 4);
  const fitLine = style !== 'concise' && evidence.length && (matchedSkillList.length >= 2 || focusText)
    ? (matchedSkillList.length >= 2 && focusText
      ? `With hands-on experience in ${naturalList(matchedSkillList)}, I'm excited about ${company}'s work on ${focusText}.`
      : matchedSkillList.length >= 2
        ? `My background in ${naturalList(matchedSkillList)} aligns closely with what your team is looking for.`
        : `I'm especially excited about ${company}'s focus on ${focusText}.`)
    : '';

  const ask = metaTitle
    ? `I'd love the chance to contribute to ${company}'s engineering team. Would you be open to referring me?`
    : `I'd love to join ${company} as ${articleFor(jobTitle)} ${jobTitle}. Would you be open to referring me?`;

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
    ...(evidence.length ? evidence : fallback),
    fitLine,
    ask,
    details.length ? `Here are my details for your reference:\n\n${details.join('\n')}` : '',
    'Thanks so much for your time!',
    `Best regards,\n${fullName}`,
  ].filter(Boolean).join('\n\n');
}

// Attachment name shared by the draft, the send payload and the UI banner:
// "Nelluru_Jaswanth_Certa_resume.pdf" — no "tailored", no stale file names.
export function referralResumeFileName(profile, job) {
  const person = String(profile?.fullName || '')
    .trim()
    .toLowerCase()
    .replace(/\b[a-z]/g, (char) => char.toUpperCase())
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'Candidate';
  const company = String(job?.company || '')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'Company';
  return `${person}_${company}_resume.pdf`;
}

export function referralSubject(job) {
  const title = String(job?.title || job?.role || '').trim() || 'Role';
  const company = String(job?.company || '').trim();
  return company
    ? `Application Referral Request: ${title} at ${company}`
    : `Application Referral Request: ${title}`;
}
