/**
 * IT role classification.
 *
 * The fresher classifier answers "is this entry level?". It does not answer
 * "is this a technical role?", and the only IT check that existed was a single
 * loose regex used as an auto-publish gate. That is how "People Operations
 * Intern" and "Customer Support Agent" reached the public feed: both are
 * legitimately entry level, so nothing stopped them.
 *
 * This module is the missing second half. It maps a posting onto a concrete IT
 * family, and it returns `unknown` when the evidence is not there rather than
 * guessing. Pure functions only, so the whole policy is unit testable.
 */

/**
 * Families are ordered: the first match wins, because "Machine Learning
 * Engineer" must not be filed as a generic engineer and "QA Automation
 * Engineer" must not be filed as a developer.
 */
export const IT_ROLE_FAMILIES = [
  {
    key: 'ai-ml',
    label: 'AI / ML',
    title: /\b(?:ai|a\.i\.|artificial intelligence|machine learning|ml|deep learning|nlp|computer vision|genai|gen ai|generative ai|llm|data scientist|applied scientist|research engineer|mlops|ai automation)\b/i,
  },
  {
    key: 'data',
    label: 'Data',
    title: /\b(?:data engineer|data analyst|data analytics|business intelligence|bi developer|analytics engineer|database (?:developer|engineer|administrator|admin)|dba|etl developer|big data)\b/i,
  },
  {
    key: 'qa',
    label: 'QA / Testing',
    title: /\b(?:qa|q\.a\.|quality assurance|quality engineer|sdet|test engineer|testing engineer|automation tester|automation test|manual tester|test analyst|software tester)\b/i,
  },
  {
    key: 'devops-cloud',
    label: 'DevOps / Cloud',
    title: /\b(?:devops|dev ops|sre|site reliability|platform engineer|cloud engineer|cloud (?:architect|administrator|admin|ops)|infrastructure engineer|build (?:and|&) release|release engineer|kubernetes|docker engineer)\b/i,
  },
  {
    key: 'security',
    label: 'Security',
    title: /\b(?:security engineer|security analyst|cyber ?security|information security|appsec|application security|soc analyst|penetration test|pentester|security (?:operations|consultant|specialist)|grc analyst)\b/i,
  },
  {
    key: 'mobile',
    label: 'Mobile',
    title: /\b(?:android|ios|mobile (?:developer|engineer)|react native|flutter|swift developer|kotlin developer|xamarin)\b/i,
  },
  {
    key: 'frontend',
    label: 'Frontend',
    title: /\b(?:frontend|front[- ]end|ui developer|ui engineer|react (?:developer|engineer)|angular|vue|next\.?js|web developer|web engineer|javascript developer|typescript developer)\b/i,
  },
  {
    key: 'backend',
    label: 'Backend',
    title: /\b(?:backend|back[- ]end|api developer|server side|microservices|java developer|python developer|node(?:\.?js)? developer|golang developer|go developer|php developer|ruby developer|\.net developer|c# developer|c\+\+ developer|rust developer|spring boot)\b/i,
  },
  {
    key: 'fullstack',
    label: 'Full Stack',
    title: /\b(?:full[- ]?stack|full stack developer|mern|mean stack)\b/i,
  },
  {
    key: 'software-engineering',
    label: 'Software Engineering',
    title: /\b(?:software engineer|software developer|software development engineer|sde|swe|application developer|applications developer|programmer|computer scientist|software (?:architect|specialist|consultant)|member of technical staff|graduate engineer|associate engineer|engineer trainee|developer trainee|software trainee)\b/i,
  },
  {
    key: 'it-support',
    label: 'IT Support / Systems',
    title: /\b(?:it support|technical support engineer|desktop support|system administrator|systems administrator|sysadmin|systems engineer|network engineer|network administrator|help ?desk|service desk|it engineer|it analyst|technical consultant)\b/i,
  },
];

/**
 * Titles that look technical but are not engineering roles. A "Sales Engineer"
 * or "Technical Recruiter" is a real job and must not be published to an IT
 * fresher feed just because the word "engineer" appears.
 */
const NON_IT_TITLE = /\b(?:sales engineer|pre[- ]?sales|solutions? consultant|technical recruiter|technical writer|technical sales|account (?:executive|manager)|customer success|marketing|content writer|graphic design|ux designer|ui designer|product designer|product manager|project manager|program manager|business analyst|hr |human resources|talent acquisition|recruit(?:er|ment)|finance|accountant|payroll|operations? (?:intern|associate|executive|manager)|people operations|office (?:manager|assistant)|admin(?:istrative)? assistant|receptionist|customer support|customer service|support (?:agent|executive|associate)|sales (?:intern|associate|executive)|business development)\b/i;

/** Words that only ever appear in a genuine engineering posting. */
const STRONG_TECH_TITLE = /\b(?:software|developer|programmer|sde|swe|devops|sre|sdet|qa engineer|full[- ]?stack|frontend|front[- ]end|backend|back[- ]end|data engineer|data analyst|machine learning|ai engineer|ml engineer|cloud engineer|security engineer|android|ios|flutter|react native|kubernetes|database|api|microservices|computer science)\b/i;

const TECH_DESCRIPTION = /\b(?:javascript|typescript|python|java\b|golang|rust|c\+\+|c#|\.net|react|angular|vue|node\.?js|sql|mongodb|postgres|mysql|redis|docker|kubernetes|aws|azure|gcp|git|rest api|graphql|microservices|ci\/cd|linux|pandas|numpy|tensorflow|pytorch|scikit|html|css|spring boot|django|flask|express)\b/gi;

/**
 * Classify a posting into an IT family.
 *
 * Returns:
 *   { isIt: true,  family, label, confidence: 'high'|'medium', evidence }
 *   { isIt: false, family: '', reason }
 *
 * `high` means the title alone is unambiguous. `medium` means the title is
 * generic ("Graduate Engineer", "Trainee") but the description names real
 * technology. `unknown` never reaches the feed without review.
 */
export function classifyItRole({ title = '', description = '' } = {}) {
  const cleanTitle = String(title || '').replace(/\s+/g, ' ').trim();
  const body = String(description || '');

  if (!cleanTitle) return { isIt: false, family: '', label: '', confidence: 'none', reason: 'no-title' };

  // A non-IT title is rejected even when the description is full of jargon: a
  // recruiter posting lists the stack they hire for.
  if (NON_IT_TITLE.test(cleanTitle)) {
    return { isIt: false, family: '', label: '', confidence: 'none', reason: 'non-it-title' };
  }

  for (const family of IT_ROLE_FAMILIES) {
    if (family.title.test(cleanTitle)) {
      return {
        isIt: true,
        family: family.key,
        label: family.label,
        confidence: 'high',
        reason: 'title-match',
        evidence: cleanTitle.slice(0, 120),
      };
    }
  }

  // A generic title ("Graduate Trainee", "Associate", "Engineer") needs real
  // technology in the body before it counts as an IT role.
  const techHits = [...new Set((body.match(TECH_DESCRIPTION) || []).map((hit) => hit.toLowerCase()))];
  if (STRONG_TECH_TITLE.test(cleanTitle) && techHits.length >= 1) {
    return {
      isIt: true,
      family: 'software-engineering',
      label: 'Software Engineering',
      confidence: 'medium',
      reason: 'generic-title-with-tech-description',
      evidence: techHits.slice(0, 5).join(', '),
    };
  }
  if (techHits.length >= 3) {
    return {
      isIt: true,
      family: 'software-engineering',
      label: 'Software Engineering',
      confidence: 'medium',
      reason: 'description-tech-evidence',
      evidence: techHits.slice(0, 5).join(', '),
    };
  }

  return {
    isIt: false,
    family: '',
    label: '',
    confidence: 'none',
    reason: techHits.length ? 'insufficient-tech-evidence' : 'no-tech-evidence',
  };
}

/** Convenience boolean for callers that only need the gate. */
export function isItRole({ title = '', description = '' } = {}) {
  return classifyItRole({ title, description }).isIt;
}

/** Target families the product advertises, for the admin summary. */
export const TARGET_FAMILY_KEYS = IT_ROLE_FAMILIES.map((family) => family.key);
