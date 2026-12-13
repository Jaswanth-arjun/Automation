// Genuine Weighted ATS Scoring Engine (used by both backend and frontend).
//
// Evaluates a resume against a specific job description across 7 configurable
// weighted dimensions totaling 100%:
//   1. Required technical skills match     (30%)
//   2. Job-specific keyword match          (20%)
//   3. Relevant experience match           (15%)
//   4. Project relevance                   (10%)
//   5. Education and qualifications        (10%)
//   6. Responsibilities alignment          (10%)
//   7. Resume structure & ATS readability   (5%)
//
// Never returns a hardcoded, random, or fixed score. Empty resume => 0.

export const SCORE_CAP = 98;
export const SCORE_VERSION = 'ats-engine-v2';

export const DEFAULT_ATS_WEIGHTS = {
  requiredSkills: 30,
  jobKeywords: 20,
  experience: 15,
  projects: 10,
  education: 10,
  responsibilities: 10,
  structure: 5,
};

// Comprehensive normalized skill & synonym catalog.
export const SKILL_CATALOG = [
  ['AI', ['ai', 'artificial intelligence', 'generative ai', 'genai']],
  ['C', ['c']],
  ['C#', ['c#', 'c sharp', 'csharp']],
  ['C++', ['c++', 'cpp']],
  ['.NET', ['.net', 'dotnet', 'asp.net']],
  ['R', ['r']],
  ['Go', ['go', 'golang']],
  ['Java', ['java']],
  ['JavaScript', ['javascript', 'js', 'ecmascript', 'es6']],
  ['TypeScript', ['typescript', 'ts']],
  ['Python', ['python']],
  ['Rust', ['rust']],
  ['Ruby', ['ruby', 'rails', 'ruby on rails']],
  ['PHP', ['php', 'laravel']],
  ['Kotlin', ['kotlin']],
  ['Swift', ['swift']],
  ['Scala', ['scala']],
  ['SQL', ['sql']],
  ['React', ['react', 'reactjs', 'react.js']],
  ['Next.js', ['next.js', 'nextjs']],
  ['Angular', ['angular', 'angularjs']],
  ['Vue.js', ['vue', 'vue.js', 'vuejs']],
  ['Redux', ['redux', 'redux toolkit']],
  ['Tailwind CSS', ['tailwind', 'tailwindcss', 'tailwind css']],
  ['Node.js', ['node.js', 'nodejs']],
  ['Express.js', ['express', 'express.js', 'expressjs']],
  ['Spring Boot', ['spring boot', 'springboot', 'spring']],
  ['Hibernate', ['hibernate', 'jpa']],
  ['FastAPI', ['fastapi']],
  ['Django', ['django']],
  ['Flask', ['flask']],
  ['AWS', ['aws', 'amazon web services', 'ec2', 's3', 'lambda']],
  ['Azure', ['azure', 'microsoft azure']],
  ['GCP', ['gcp', 'google cloud', 'google cloud platform']],
  ['Docker', ['docker', 'containerization']],
  ['Kubernetes', ['kubernetes', 'k8s']],
  ['Terraform', ['terraform', 'iac']],
  ['Jenkins', ['jenkins']],
  ['Git', ['git', 'github', 'gitlab']],
  ['HTML', ['html', 'html5']],
  ['CSS', ['css', 'css3']],
  ['REST', ['rest', 'restful', 'rest api', 'restful api']],
  ['GraphQL', ['graphql']],
  ['WebSockets', ['websockets', 'websocket', 'socket.io']],
  ['MongoDB', ['mongodb', 'mongo', 'mongoose']],
  ['PostgreSQL', ['postgresql', 'postgres']],
  ['MySQL', ['mysql']],
  ['Redis', ['redis']],
  ['Kafka', ['kafka', 'apache kafka']],
  ['Elasticsearch', ['elasticsearch']],
  ['Spark', ['spark', 'apache spark', 'pyspark']],
  ['Airflow', ['airflow', 'apache airflow']],
  ['Machine Learning', ['machine learning', 'ml']],
  ['Deep Learning', ['deep learning', 'dl', 'neural networks']],
  ['TensorFlow', ['tensorflow']],
  ['PyTorch', ['pytorch']],
  ['Scikit-learn', ['scikit-learn', 'sklearn']],
  ['Pandas', ['pandas']],
  ['NumPy', ['numpy']],
  ['NLP', ['nlp', 'natural language processing']],
  ['LLM', ['llm', 'large language models', 'large language model']],
  ['RAG', ['rag', 'retrieval augmented generation', 'retrieval-augmented generation']],
  ['LangChain', ['langchain']],
  ['Computer Vision', ['computer vision', 'opencv']],
  ['Data Analysis', ['data analysis', 'data analytics', 'analytics']],
  ['Power BI', ['power bi', 'powerbi']],
  ['Tableau', ['tableau']],
  ['Agile', ['agile', 'scrum']],
  ['CI/CD', ['ci/cd', 'continuous integration', 'continuous deployment', 'github actions']],
  ['Microservices', ['microservices', 'microservice']],
  ['System Design', ['system design', 'distributed systems']],
  ['Object-Oriented Programming (OOP)', ['object-oriented programming', 'object oriented programming', 'oop']],
  ['Object-Oriented Design', ['object-oriented design', 'object oriented design', 'ood']],
  ['Data Structures and Algorithms (DSA)', ['data structures and algorithms', 'data structures', 'algorithms', 'dsa']],
  ['Operating Systems', ['operating systems', 'operating system']],
  ['TCP/IP', ['tcp/ip', 'tcp ip']],
  ['UDP/IP', ['udp/ip', 'udp ip']],
  ['API Integration', ['api integration', 'third-party apis']],
  ['Debugging', ['debugging']],
  ['Troubleshooting', ['troubleshooting']],
  ['Performance Optimization', ['performance optimization', 'optimization']],
  ['Testing', ['testing', 'software testing', 'unit testing', 'junit', 'jest', 'pytest', 'cypress']],
  ['Problem-Solving', ['problem-solving', 'problem solving']],
  ['Communication / Teamwork', ['communication', 'communicate', 'communicating', 'teamwork', 'team work', 'collaboration', 'collaborate', 'collaborating']],
  ['OAuth / JWT', ['oauth', 'jwt', 'authentication', 'authorization']],
  ['Linux/UNIX', ['linux/unix', 'linux', 'unix']],
  ['IoT', ['iot', 'internet of things']],
  ['Embedded Software', ['embedded software', 'embedded systems', 'firmware']],
  ['Android', ['android', 'android sdk']],
  ['Multithreading / Concurrency', ['multithreading', 'multi-threading', 'concurrency']],
];

const VERB = /^(built|develop(?:ed|s|ing)?|design(?:ed|s|ing)?|implement(?:ed|s|ing)?|automat(?:ed|es|ing)|optimi[sz](?:ed|es|ing)|led|lead|launch(?:ed|es|ing)?|improv(?:ed|es|ing)|migrat(?:ed|es|ing)|deploy(?:ed|s|ing)?|reduc(?:ed|es|ing)|creat(?:ed|es|ing)|engineer(?:ed|s|ing)?|architect(?:ed|s|ing)?|deliver(?:ed|s|ing)?|maintain(?:ed|s|ing)?|analy[sz](?:ed|es|ing)|integrat(?:ed|es|ing)|collaborat(?:ed|es|ing)|initiat(?:ed|es|ing)|streamlin(?:ed|es|ing)|accelerat(?:ed|es|ing)|resolv(?:ed|es|ing)|own(?:ed|s)?|drove|driven|scal(?:ed|es|ing)|test(?:ed|s|ing)?|refactor(?:ed|s|ing)?|document(?:ed|s|ing)?|mentor(?:ed|s|ing)?|manag(?:ed|es|ing)|coordinat(?:ed|es|ing)|support(?:ed|s|ing)?|conduct(?:ed|s|ing)?|achiev(?:ed|es|ing)|increas(?:ed|es|ing)|generat(?:ed|es|ing)|verif(?:ied|ies|ying)|validat(?:ed|es|ing)|troubleshot|debug(?:ged|s|ging)?|monitor(?:ed|s|ing)?)\b/i;

const RESPONSIBILITY_TERMS = [
  'api', 'apis', 'backend', 'frontend', 'full stack', 'database', 'databases', 'architecture',
  'testing', 'deployment', 'deploy', 'cloud', 'security', 'performance', 'scalability', 'scalable',
  'pipeline', 'pipelines', 'model', 'models', 'training', 'inference', 'ui', 'ux', 'responsive',
  'integration', 'automation', 'debugging', 'monitoring', 'ci/cd', 'microservices', 'analytics',
  'collaboration', 'code review', 'agile', 'documentation',
];

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function aliasRegex(alias) {
  return new RegExp(`(^|[^a-z0-9+#])${String(alias).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|[^a-z0-9+#])`, 'i');
}

export function aliasesForSkill(canonical) {
  return SKILL_CATALOG.find(([name]) => name === canonical)?.[1] || [canonical];
}

export function hasSkillMatch(body, canonical) {
  const value = String(body || '');
  if (!value) return false;
  return aliasesForSkill(canonical).some((alias) => aliasRegex(alias).test(value));
}

export function hasPartialSkillMatch(body, canonical) {
  const value = String(body || '').toLowerCase();
  if (!value) return false;
  return aliasesForSkill(canonical).some((alias) => {
    const words = alias.split(/\s+/).filter((word) => word.length > 3);
    return words.length > 1 && words.filter((word) => value.includes(word.toLowerCase())).length >= Math.ceil(words.length / 2);
  });
}

// Section headings in a real PDF come back glued to the surrounding text
// ("… users EXPERIENCE Java Intern …") when the extractor loses the line
// breaks. Put them back on their own line before sectioning so experience and
// projects are never reported as missing from a resume that has them.
const INLINE_HEADING_RE = /(?:^|\s)(PROFESSIONAL SUMMARY|TECHNICAL SKILLS|WORK EXPERIENCE|INTERNSHIPS?|EXPERIENCE|PROJECTS|EDUCATION|CERTIFICATIONS?|ACHIEVEMENTS|SKILLS|SUMMARY)(?=\s|$)/g;

function normalizeSectionHeadings(body) {
  return String(body || '')
    .replace(/\r/g, '')
    .replace(INLINE_HEADING_RE, (match, heading) => `\n${heading}\n`);
}

function splitResumeSections(body) {
  const lines = normalizeSectionHeadings(body).split(/\r?\n/);
  const sections = { header: [], summary: [], skills: [], experience: [], projects: [], education: [], other: [] };
  let current = 'header';
  for (const line of lines) {
    const clean = line.trim();
    if (!clean) continue;
    if (/^(professional\s+summary|summary|objective|profile)\b[:\s]*$/i.test(clean) || /^(summary|objective)\s*:/i.test(clean)) {
      current = 'summary';
    } else if (/^(technical\s+skills|skills|core\s+competencies|technologies)\b[:\s]*$/i.test(clean) || /^(skills|technical skills)\s*:/i.test(clean)) {
      current = 'skills';
    } else if (/^(experience|work\s+experience|internships?|employment|career\s+history)\b[:\s]*$/i.test(clean)) {
      current = 'experience';
    } else if (/^(projects?|academic\s+projects|personal\s+projects)\b[:\s]*$/i.test(clean)) {
      current = 'projects';
    } else if (/^(education|academic\s+background|qualifications?)\b[:\s]*$/i.test(clean)) {
      current = 'education';
    } else if (/^(certifications?|achievements?|awards?|leadership|extracurricular|extras?)\b[:\s]*$/i.test(clean)) {
      current = 'other';
    }
    sections[current].push(clean);
  }
  return {
    header: sections.header.join('\n'),
    summary: sections.summary.join('\n'),
    skills: sections.skills.join('\n'),
    experience: sections.experience.join('\n'),
    projects: sections.projects.join('\n'),
    education: sections.education.join('\n'),
    other: sections.other.join('\n'),
  };
}

function lineUnits(body) {
  return String(body || '')
    .split(/\r?\n/)
    .map((line) => line.replace(/^[\s•▪·*\-–—]+/, '').trim())
    .filter((line) => line && line.split(/\s+/).length >= 4);
}

function wordCountOf(body) {
  return String(body || '').trim().split(/\s+/).filter(Boolean).length;
}

/**
 * Extract structured requirements from a job description:
 * mandatory vs preferred skills, required years, degree/field, responsibilities.
 */
const KEYWORD_HEADING_RE = /^(?:technical\s+skills?|skills?|required\s+skills?|preferred\s+skills?|requirements?|qualifications?|tech\s+stack|technologies|tools?|must\s+have|nice\s+to\s+have|what\s+you.?ll\s+need)\b/i;
const KEYWORD_FILLER_RE = /^(?:experience\s+(?:with|in|of)|proficiency\s+(?:with|in)|knowledge\s+of|familiarity\s+with|exposure\s+to|understanding\s+of|ability\s+to|hands[- ]on\s+(?:experience\s+)?(?:with|in))\s+/i;
const KEYWORD_STOPWORDS = new Set([
  'and', 'or', 'the', 'with', 'for', 'from', 'that', 'this', 'you', 'your', 'our', 'their', 'will',
  'have', 'has', 'are', 'was', 'were', 'can', 'may', 'must', 'should', 'would', 'ability', 'skills',
  'experience', 'knowledge', 'work', 'working', 'team', 'teams', 'role', 'company', 'job', 'plus',
  'etc', 'such', 'as', 'including', 'strong', 'good', 'excellent', 'basic', 'advanced', 'years',
]);

const SECTION_HEADING_RE = /^(responsibilities|what you.?ll do|about (?:the role|us|you)|benefits|perks|what we offer|why join|location|apply|how to apply|the role|role|good to have)\b/i;
const LEAD_IN_RE = /^(?:strong|excellent|solid|good|proven|hands[- ]on|deep|basic|advanced|working|practical|demonstrated|experience|proficiency|knowledge|exposure|understanding|ability|familiarity|skills?|with|in|of|to|using)\b[\s,:]*/i;

// A keyword a person would recognise as a technology or tool: written as a
// proper noun, or carrying a tech punctuation mark. Keeps prose such as
// "Excellent communication skills" out while catching the names the catalog
// does not know yet (Figma, NestJS, Salesforce CRM…).
function looksLikeKeyword(value) {
  const text = String(value || '').trim();
  if (!text || text.length > 32) return false;
  const words = text.split(/\s+/).filter(Boolean);
  if (!words.length || words.length > 4) return false;
  const named = words.every((word) => /^[A-Z0-9]/.test(word)
    || KEYWORD_STOPWORDS.has(word.toLowerCase().replace(/[^a-z]/g, '')));
  return /[+#./]/.test(text) || named;
}

/**
 * Keywords the description lists explicitly but the skill catalog does not
 * know ("Figma, Salesforce CRM, NestJS"). Only list-shaped text under a
 * skills/requirements heading is read, so ordinary sentences never leak in.
 */
function explicitListKeywords(jd = '') {
  const found = [];
  const lines = String(jd || '').split(/\r?\n/);
  let inList = false;
  for (const line of lines) {
    const clean = line.replace(/[\u2022\u25aa\u25cf\u00b7*\-\u2013\u2014]/g, ' ').replace(/^\s*\d+[.)]\s*/, '').trim();
    if (!clean) continue;
    const heading = KEYWORD_HEADING_RE.exec(clean);
    if (heading) {
      const rest = clean.slice(heading[0].length).replace(/^[\s:–—-]+/, '').trim();
      inList = !rest;
      if (rest) {
        for (const part of rest.split(/[,;|/]|\s+and\s+/i)) found.push(part);
      }
      continue;
    }
    if (!inList) continue;
    // A list ends at a new section heading or at a full sentence of prose.
    if (SECTION_HEADING_RE.test(clean)) { inList = false; continue; }
    if (/[.!?]$/.test(clean) && clean.split(/\s+/).length > 6) { inList = false; continue; }
    for (const part of clean.split(/[,;|/]|\s+and\s+/i)) found.push(part);
  }
  return found.map((part) => {
    let text = String(part || '').replace(/\s+/g, ' ').trim();
    // "Strong experience with Python" → "Python": peel the lead-in words off.
    for (let step = 0; step < 4; step += 1) {
      const next = text.replace(KEYWORD_FILLER_RE, '').replace(LEAD_IN_RE, '').trim();
      if (next === text) break;
      text = next;
    }
    return text.replace(/[.;:,]+$/, '').trim();
  }).filter(looksLikeKeyword);
}

export function analyzeJobRequirements(jobDescription = '', jobTitle = '') {
  const jd = String(jobDescription || '');
  const title = String(jobTitle || '');
  const combined = `${title}\n${jd}`;
  const sentences = combined.split(/[\n.;]+/).map((s) => s.trim()).filter(Boolean);

  const requiredSkills = [];
  const preferredSkills = [];
  const allKeywords = [];

  for (const [canonical, aliases] of SKILL_CATALOG) {
    const matched = aliases.some((alias) => aliasRegex(alias).test(combined));
    if (!matched) continue;
    allKeywords.push(canonical);

    const matchingSentences = sentences.filter((s) => aliases.some((alias) => aliasRegex(alias).test(s)));
    const onlyInPreferred = matchingSentences.length > 0
      && matchingSentences.every((s) => /\b(preferred|nice to have|bonus|plus|desirable|optional|good to have|familiarity)\b/i.test(s));

    if (onlyInPreferred) preferredSkills.push(canonical);
    else requiredSkills.push(canonical);
  }

  // Add the named technologies the catalog missed, exactly as the posting
  // writes them, so the keyword report is complete rather than partial.
  for (const keyword of explicitListKeywords(jd)) {
    const known = SKILL_CATALOG.find(([, aliases]) => aliases.includes(keyword.toLowerCase()));
    const canonical = known?.[0] || keyword;
    if (!allKeywords.some((item) => item.toLowerCase() === canonical.toLowerCase())) allKeywords.push(canonical);
  }

  // Extract years of experience required (0 for intern/fresher roles).
  let requiredYears = 0;
  if (!/\b(intern|internship|fresher|entry[- ]level|new grad|graduate)\b/i.test(title)) {
    const yearMatches = [...jd.matchAll(/\b(\d{1,2})\s*(?:\+|to\s*\d{1,2}|-\s*\d{1,2})?\s*years?\s+(?:of\s+)?experience\b/gi)];
    if (yearMatches.length) {
      requiredYears = Math.min(12, Math.max(...yearMatches.map((m) => Number(m[1]) || 0)));
    }
  }

  // Extract education expectation.
  const requiresDegree = /\b(bachelor|b\.?\s?tech|b\.?\s?e\.?|b\.?\s?sc?|master|m\.?\s?tech|m\.?\s?s\.?|degree|computer science|engineering|graduate)\b/i.test(jd);

  // Extract responsibility themes present in the JD.
  const jdLower = combined.toLowerCase();
  const responsibilities = RESPONSIBILITY_TERMS.filter((term) => new RegExp(`\\b${term.replace('/', '\\/')}\\b`, 'i').test(jdLower));

  return {
    allKeywords: [...new Set(allKeywords)],
    requiredSkills: [...new Set(requiredSkills)],
    preferredSkills: [...new Set(preferredSkills)],
    requiredYears,
    requiresDegree,
    responsibilities,
  };
}

/**
 * Genuine multi-factor ATS evaluation.
 */
export function calculateAtsScore({
  resumeText = '',
  jobDescription = '',
  jobKeywords = [],
  matchedKeywords = [],
  partialKeywords = [],
  jobTitle = '',
  pageCount = null,
  weights = DEFAULT_ATS_WEIGHTS,
} = {}) {
  const body = String(resumeText || '');
  const words = wordCountOf(body);
  const w = { ...DEFAULT_ATS_WEIGHTS, ...(weights || {}) };

  if (!body.trim()) {
    return {
      version: SCORE_VERSION,
      score: 0,
      cap: SCORE_CAP,
      weights: w,
      breakdown: {},
      wordCount: 0,
      criticalMissingSkills: [],
      preferredMissingSkills: [],
      unverifiedSkills: [],
      achievable90Plus: false,
      gapExplanation: ['No resume text provided yet.'],
      summary: 'No resume text to score yet.',
    };
  }

  const sections = splitResumeSections(body);
  const evidenceCorpus = `${sections.experience}\n${sections.projects}\n${sections.summary}\n${sections.other}`.trim() || body;
  const units = lineUnits(body);

  const jdAnalysis = jobDescription
    ? analyzeJobRequirements(jobDescription, jobTitle)
    : {
      allKeywords: [...new Set((jobKeywords || []).map(String).filter(Boolean))],
      requiredSkills: [...new Set((jobKeywords || []).map(String).filter(Boolean))],
      preferredSkills: [],
      requiredYears: 0,
      requiresDegree: /\beducation\b/i.test(body),
      responsibilities: [],
    };

  // Merge caller-supplied jobKeywords with JD-extracted keywords without duplicates.
  const allKeywords = [...new Set([...jdAnalysis.allKeywords, ...(jobKeywords || []).map(String).filter(Boolean)])];
  const requiredSkills = jdAnalysis.requiredSkills.length ? jdAnalysis.requiredSkills : allKeywords;
  const preferredSkills = jdAnalysis.preferredSkills.filter((s) => !requiredSkills.includes(s));

  const explicitMatched = new Set((matchedKeywords || []).map(String));
  const explicitPartial = new Set((partialKeywords || []).map(String));

  const isMatched = (skill) => (jobDescription ? hasSkillMatch(body, skill) : explicitMatched.has(skill) || hasSkillMatch(body, skill));
  const isPartial = (skill) => !isMatched(skill) && (explicitPartial.has(skill) || hasPartialSkillMatch(body, skill));
  const hasContextEvidence = (skill) => hasSkillMatch(evidenceCorpus, skill);

  // ── 1. Required technical skills match (30%) ──
  // Mandatory skills carry 1.5 weight, preferred carry 0.75.
  // Skills listed only in SKILLS without experience/project/summary context get 0.65 credit.
  let skillWeightSum = 0;
  let skillEarned = 0;
  const criticalMissingSkills = [];
  const preferredMissingSkills = [];
  const unverifiedSkills = [];

  for (const skill of requiredSkills) {
    skillWeightSum += 1.5;
    if (isMatched(skill)) {
      if (hasContextEvidence(skill)) {
        skillEarned += 1.5;
      } else {
        skillEarned += 1.5 * 0.8;
        unverifiedSkills.push(skill);
      }
    } else if (isPartial(skill)) {
      skillEarned += 1.5 * 0.45;
    } else {
      criticalMissingSkills.push(skill);
    }
  }
  for (const skill of preferredSkills) {
    skillWeightSum += 0.75;
    if (isMatched(skill)) {
      skillEarned += hasContextEvidence(skill) ? 0.75 : 0.75 * 0.8;
    } else if (isPartial(skill)) {
      skillEarned += 0.75 * 0.4;
    } else {
      preferredMissingSkills.push(skill);
    }
  }
  const reqSkillRatio = skillWeightSum > 0 ? clamp(skillEarned / skillWeightSum, 0, 1) : (allKeywords.length === 0 ? 0.5 : 0);
  const reqSkillPoints = +(reqSkillRatio * w.requiredSkills).toFixed(1);

  // ── 2. Job-specific keyword match (20%) ──
  const exactHits = allKeywords.filter((k) => isMatched(k)).length;
  const partialHits = allKeywords.filter((k) => isPartial(k)).length;
  const keywordRatio = allKeywords.length ? clamp((exactHits + partialHits * 0.6) / allKeywords.length, 0, 1) : 0.5;
  const keywordPoints = +(keywordRatio * w.jobKeywords).toFixed(1);

  // ── 3. Relevant experience match (15%) ──
  const expText = sections.experience || '';
  const hasExpSection = /\b(experience|internships?|employment)\b/i.test(body) && expText.length > 30;
  const expUnits = lineUnits(expText);
  const expMetricUnits = expUnits.filter((u) => /\d/.test(u.replace(/\b(19|20)\d{2}\b/g, '')));
  const expVerbUnits = expUnits.filter((u) => VERB.test(u));
  const expSkillOverlap = requiredSkills.length
    ? requiredSkills.filter((s) => hasSkillMatch(expText, s)).length / requiredSkills.length
    : (expUnits.length ? 0.6 : 0);

  let expRatio = 0;
  if (hasExpSection) {
    expRatio =
      0.42
      + 0.22 * clamp(expMetricUnits.length / 1.5, 0, 1)
      + 0.16 * clamp(expVerbUnits.length / 2, 0, 1)
      + 0.20 * clamp(expSkillOverlap * 1.6, 0, 1);
  } else if (sections.projects.length > 60 && jdAnalysis.requiredYears === 0) {
    // Entry-level/internship candidates with strong projects but no prior internship get partial credit.
    expRatio = 0.5;
  }
  if (jdAnalysis.requiredYears >= 2 && !new RegExp(`\\b[${jdAnalysis.requiredYears}-9]\\+?\\s*years?\\b`, 'i').test(body)) {
    expRatio = Math.min(expRatio, 0.65);
  }
  const experiencePoints = +(clamp(expRatio, 0, 1) * w.experience).toFixed(1);

  // ── 4. Project relevance (10%) ──
  const projText = sections.projects || '';
  const hasProjSection = /\bprojects?\b/i.test(body) && projText.length > 30;
  const projSkillOverlap = requiredSkills.length
    ? requiredSkills.filter((s) => hasSkillMatch(projText, s)).length / requiredSkills.length
    : (projText.length > 60 ? 0.7 : 0);
  const projMetric = /\d/.test(projText.replace(/\b(19|20)\d{2}\b/g, '')) ? 1 : 0;
  const projRatio = hasProjSection
    ? clamp(0.45 + 0.40 * clamp(projSkillOverlap * 1.5, 0, 1) + 0.15 * projMetric, 0, 1)
    : (hasExpSection ? 0.4 : 0);
  const projectPoints = +(projRatio * w.projects).toFixed(1);

  // ── 5. Education and qualifications (10%) ──
  const hasEdu = /\beducation\b/i.test(body);
  const hasDegree = /\b(b\.?\s?tech|b\.?\s?e\.?|bachelor|b\.?\s?sc?|m\.?\s?tech|master|m\.?\s?sc?|bca|mca|computer science|information technology|software engineering)\b/i.test(body);
  const hasCsField = /\b(computer science|cse|information technology|software|engineering|data science|ai|artificial intelligence|electronics)\b/i.test(sections.education || body);
  const hasCerts = /\b(certif|aws|azure|google|oracle|coursera|nptel)\b/i.test(body);
  let eduRatio = 0;
  if (hasEdu) eduRatio += 0.4;
  if (hasDegree) eduRatio += 0.35;
  if (hasCsField || !jdAnalysis.requiresDegree) eduRatio += 0.15;
  if (hasCerts || hasDegree) eduRatio += 0.1;
  const educationPoints = +(clamp(eduRatio, 0, 1) * w.education).toFixed(1);

  // ── 6. Responsibilities alignment (10%) ──
  const titleWords = [...new Set(String(jobTitle || '').toLowerCase().match(/[a-z]{4,}/g) || [])]
    .filter((t) => !['intern', 'internship', 'junior', 'senior', 'engineer', 'developer', 'bachelors'].includes(t));
  const titleHitRatio = titleWords.length
    ? titleWords.filter((tw) => new RegExp(`\\b${tw}`, 'i').test(body)).length / titleWords.length
    : 0.7;
  const respCorpus = `${evidenceCorpus}\n${body}`;
  const respMatched = jdAnalysis.responsibilities.length
    ? jdAnalysis.responsibilities.filter((term) => new RegExp(`\\b${term.replace('/', '\\/')}\\b`, 'i').test(respCorpus)).length / jdAnalysis.responsibilities.length
    : 0.7;
  const respRatio = clamp(0.7 * respMatched + 0.3 * titleHitRatio, 0, 1);
  const responsibilityPoints = +(respRatio * w.responsibilities).toFixed(1);

  // ── 7. Resume structure and ATS readability (5%) ──
  const hasSkillsHeading = /\bskills?\b/i.test(body);
  const hasEmail = /[\w.+-]+@[\w-]+\.[\w.]+/.test(body);
  const hasPhone = /(\+?\d[\d\s().-]{8,}\d)/.test(body);
  const hasLinks = /linkedin\.com|github\.com|gitlab\.com|portfolio/i.test(body);
  const pageFits = pageCount ? pageCount <= 1 : words <= 800;
  const goodWordCount = words >= 250 && words <= 850;
  const structRatio =
    (hasSkillsHeading && hasEdu && (hasExpSection || hasProjSection) ? 0.35 : 0.15)
    + (hasEmail && hasPhone ? 0.25 : (hasEmail || hasPhone ? 0.12 : 0))
    + (hasLinks ? 0.15 : 0)
    + (pageFits && goodWordCount ? 0.25 : 0.1);
  const structurePoints = +(clamp(structRatio, 0, 1) * w.structure).toFixed(1);

  const rawTotal = reqSkillPoints + keywordPoints + experiencePoints + projectPoints + educationPoints + responsibilityPoints + structurePoints;
  const score = clamp(Math.round(rawTotal), 0, SCORE_CAP);

  const breakdown = {
    requiredSkills: {
      label: 'Required technical skills',
      weight: w.requiredSkills,
      points: reqSkillPoints,
      max: w.requiredSkills,
      detail: `${requiredSkills.length - criticalMissingSkills.length}/${requiredSkills.length} mandatory${preferredSkills.length ? ` · ${preferredSkills.length - preferredMissingSkills.length}/${preferredSkills.length} preferred` : ''}`,
    },
    jobKeywords: {
      label: 'Job-specific keywords',
      weight: w.jobKeywords,
      points: keywordPoints,
      max: w.jobKeywords,
      detail: `${exactHits}/${allKeywords.length} exact${partialHits ? ` (+${partialHits} partial)` : ''}`,
    },
    experience: {
      label: 'Relevant experience',
      weight: w.experience,
      points: experiencePoints,
      max: w.experience,
      detail: hasExpSection ? `${expMetricUnits.length} quantified bullet(s) · ${expVerbUnits.length} action-verb bullet(s)` : 'No experience/internship section',
    },
    projects: {
      label: 'Project relevance',
      weight: w.projects,
      points: projectPoints,
      max: w.projects,
      detail: hasProjSection ? 'Projects aligned with target stack' : 'No projects section found',
    },
    education: {
      label: 'Education & qualifications',
      weight: w.education,
      points: educationPoints,
      max: w.education,
      detail: hasDegree ? 'Degree & academic field verified' : 'Missing clear degree details',
    },
    responsibilities: {
      label: 'Responsibilities alignment',
      weight: w.responsibilities,
      points: responsibilityPoints,
      max: w.responsibilities,
      detail: jdAnalysis.responsibilities.length
        ? `${Math.round(respMatched * jdAnalysis.responsibilities.length)}/${jdAnalysis.responsibilities.length} responsibility themes covered`
        : 'Role & responsibility alignment',
    },
    structure: {
      label: 'Structure & ATS readability',
      weight: w.structure,
      points: structurePoints,
      max: w.structure,
      detail: `${words} words${pageCount ? ` · ${pageCount} page` : ''} · ${hasEmail && hasPhone ? 'contact complete' : 'incomplete contact'}`,
    },
  };

  const gapExplanation = [];
  if (criticalMissingSkills.length) {
    gapExplanation.push(`Missing mandatory JD skills not supported by original resume: ${criticalMissingSkills.slice(0, 6).join(', ')}`);
  }
  if (unverifiedSkills.length) {
    gapExplanation.push(`Listed in Skills without project/experience bullet evidence: ${unverifiedSkills.slice(0, 5).join(', ')}`);
  }
  if (jdAnalysis.requiredYears >= 2 && experiencePoints < w.experience * 0.75) {
    gapExplanation.push(`Role requests ${jdAnalysis.requiredYears}+ years of experience; candidate evidence reflects less.`);
  }
  if (!expMetricUnits.length && hasExpSection) {
    gapExplanation.push('Add measurable impact numbers (%, latency, users) to Experience bullets.');
  }

  const weakest = Object.values(breakdown)
    .filter((item) => item.points < item.max * 0.85)
    .sort((a, b) => (b.max - b.points) - (a.max - a.points))
    .slice(0, 2)
    .map((item) => item.detail);

  return {
    version: SCORE_VERSION,
    score,
    cap: SCORE_CAP,
    weights: w,
    breakdown,
    wordCount: words,
    matchedKeywords: allKeywords.filter((k) => isMatched(k)),
    partialKeywords: allKeywords.filter((k) => isPartial(k)),
    missingKeywords: allKeywords.filter((k) => !isMatched(k) && !isPartial(k)),
    criticalMissingSkills,
    preferredMissingSkills,
    unverifiedSkills,
    achievable90Plus: criticalMissingSkills.length <= 1 && jdAnalysis.requiredYears <= 1,
    gapExplanation,
    summary: weakest.length
      ? `${score}% ATS score — improve: ${weakest.join('; ')}.`
      : `${score}% ATS score — strong keyword coverage, contextual evidence, and structure.`,
  };
}
