import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildReferralEmail,
  buildReferralMatchReasons,
  referralSubject,
  referralPreviewBody,
  referralGreetingName,
  cleanEducationText,
  collapseRepeatedPhrases,
  originalJobUrl,
  referralResumeFileName,
} from '../landing-page/src/lib/referralEmail.js';

const JOB = {
  role: 'Frontend Engineer - Internship',
  company: 'Certa',
  applyLink: 'https://jobs.ashbyhq.com/certa/9f7caf0b-46ff-49ab-ae78-62deadec106e',
  requiredSkills: ['AI', 'C', 'JavaScript', 'TypeScript', 'React', 'Operating Systems'],
  preferredSkills: ['API Integration', 'Debugging'],
};

const PROFILE = {
  fullName: 'NELLURU JASWANTH',
  batch: '2023',
  skills: ['JavaScript', 'Python', 'SQL', 'Java', 'C', 'React', 'API Integration'],
  education: [{
    degree: 'B.Tech in Computer Science and Engineering 2023 – Computer Science and Engineering 2023 – 2027',
    branch: 'Computer Science and Engineering',
    graduationYear: '2027',
  }],
  links: {
    linkedin: 'https://www.linkedin.com/in/nelluru-jaswanth-a611ba2b3/',
    github: 'https://github.com/Jaswanth-arjun',
    portfolio: '',
    other: '',
  },
};

const RICH_PROFILE = {
  ...PROFILE,
  projects: [
    {
      title: 'Personal Health Copilot',
      technologies: 'Next.js, FastAPI, RAG',
      description: 'A trilingual health-record platform that answers questions from Indian medical documents with grounded safety checks.',
    },
    {
      title: 'College Fee System',
      technologies: 'React, Node.js, SQL',
      description: 'A fee dashboard used by 1,200 students with online payments and receipts.',
    },
  ],
  experience: [{
    title: 'AI Intern',
    company: 'Datavalley AI',
    duration: 'Jun 2025 - Aug 2025',
    description: 'Built software agents and RAG pipelines for document search.',
  }],
};

const AI_JOB = {
  title: 'AI/ML Engineer Intern',
  company: 'Sariki Technologies',
  applyLink: 'https://sarikitech.com/careers/ai-ml-intern',
  requiredSkills: ['Python', 'RAG', 'LangChain'],
  description: 'Build LLM and retrieval systems for local government and schools in more than one language.',
};

test('resume-parsed education is collapsed into one clean degree line', () => {
  const raw = 'B.Tech in Computer Science and Engineering 2023 – Computer Science and Engineering 2023 – 2027';
  assert.equal(
    collapseRepeatedPhrases(cleanEducationText(raw)),
    'B.Tech in Computer Science and Engineering',
  );
  const mail = buildReferralEmail({ profile: PROFILE, job: JOB, hasResume: true });
  assert.match(mail, /I'm completing my B\.Tech in Computer Science and Engineering in 2027/);
  assert.doesNotMatch(mail, /2023 – Computer Science/);
});

test('profile links appear only when saved; detail lines stay in order', () => {
  const mail = buildReferralEmail({
    profile: PROFILE,
    job: JOB,
    hasResume: true,
    resumeName: referralResumeFileName(PROFILE, JOB),
  });
  assert.match(mail, /^Hi \{\{outreachEmployeeName\}\},/);
  assert.ok(!/Saw you were hiring/.test(mail));
  assert.match(mail, /Thanks so much for your time!/);
  assert.ok(!/I hope you're doing well|eager to learn, contribute/i.test(mail));
  assert.match(mail, /Resume: attached — Nelluru_Jaswanth_Certa_resume\.pdf/);
  assert.match(mail, /LinkedIn: https:\/\/www\.linkedin\.com\/in\/nelluru-jaswanth-a611ba2b3\//);
  assert.match(mail, /GitHub: https:\/\/github\.com\/Jaswanth-arjun/);
  assert.ok(!/Portfolio:/.test(mail));
  assert.match(mail, /Job Link: https:\/\/jobs\.ashbyhq\.com\/certa\//);
  assert.ok(mail.indexOf('Resume:') < mail.indexOf('LinkedIn:'));
  assert.ok(mail.indexOf('LinkedIn:') < mail.indexOf('GitHub:'));
  assert.ok(mail.indexOf('GitHub:') < mail.indexOf('Job Link:'));
});

test('no saved links or resume means those lines are omitted entirely', () => {
  const mail = buildReferralEmail({
    profile: { ...PROFILE, links: {} },
    job: JOB,
    hasResume: false,
    style: 'concise',
  });
  assert.ok(!/Resume:/.test(mail));
  assert.ok(!/LinkedIn:/.test(mail));
  assert.ok(!/GitHub:/.test(mail));
  assert.ok(!/Portfolio:/.test(mail));
  assert.ok(!/I hope you're doing well\./.test(mail));
  assert.match(mail, /Job Link: https:\/\/jobs\.ashbyhq\.com\/certa\//);
});

test('job link is the real posting, never the dashboard or localhost', () => {
  assert.equal(
    originalJobUrl({ url: 'http://localhost:5173/dashboard/jobs/abc', applyLink: JOB.applyLink }),
    JOB.applyLink,
  );
  assert.equal(originalJobUrl({ url: 'http://localhost:5173/dashboard/jobs/abc' }), '');
});

test('every email states a concrete, job-grounded match and why it fits', () => {
  const description = 'Build UI components in React. Translate Figma designs into code. ' +
    'Care about performance and API integration with loading and error handling. ' +
    'JavaScript and TypeScript fundamentals, debugging and accessibility.';
  const mail = buildReferralEmail({
    profile: { ...PROFILE, skills: ['JavaScript', 'Python', 'Java', 'C', 'React', 'API Integration'] },
    job: { ...JOB, description },
    hasResume: true,
  });
  // The match paragraph names the posting's own requirements...
  assert.match(mail, /The role asks for [^\n]*JavaScript/);
  // ...and a "why" reason tied to the candidate's saved facts.
  assert.match(mail, /(hands-on work|my project work|projects and internship work)/);
  // The job's own focus area is used, not a generic "exciting company" line.
  assert.match(mail, /interactive frontend interfaces|API-driven services/);
  // A one-letter ATS artefact never shows up as a required skill.
  assert.doesNotMatch(mail, /asks for[^\n]*\bC\b/);
  assert.doesNotMatch(mail, /projects using[^\n]*\bJava\b/);
});

test('two different postings produce genuinely different emails', () => {
  const aiMail = buildReferralEmail({ profile: RICH_PROFILE, job: AI_JOB, hasResume: true });
  const frontendMail = buildReferralEmail({ profile: RICH_PROFILE, job: JOB, hasResume: true });
  assert.notEqual(aiMail, frontendMail);

  // Each one names its own requirements and leads with its own evidence.
  assert.match(aiMail, /Python/);
  assert.match(aiMail, /I built Personal Health Copilot/);
  assert.match(frontendMail, /JavaScript/);
  assert.match(frontendMail, /I built College Fee System/);
  assert.doesNotMatch(frontendMail, /I built Personal Health Copilot/);
});

test('rewriting the same posting produces a different composition', () => {
  const first = buildReferralEmail({ profile: RICH_PROFILE, job: JOB, hasResume: true, variation: 0 });
  const second = buildReferralEmail({ profile: RICH_PROFILE, job: JOB, hasResume: true, variation: 1 });
  assert.notEqual(first, second);
  // Facts stay identical: same details footer and same greeting tag.
  assert.match(second, /^Hi \{\{outreachEmployeeName\}\},/);
  assert.match(second, /Here are my details for your reference:/);
  assert.match(second, /Job Link: https:\/\/jobs\.ashbyhq\.com\/certa\//);
});

test('match reasons are evidence-backed and never invent a match', () => {
  const reasons = buildReferralMatchReasons(RICH_PROFILE, AI_JOB);
  assert.ok(reasons.length >= 1);
  assert.ok(reasons.every((reason) => reason.detail && reason.title));
  assert.match(reasons.map((r) => r.detail).join(' '), /Python/);

  // A posting with no overlap must not claim one.
  const unrelated = { ...JOB, requiredSkills: ['Rust', 'Kubernetes'], preferredSkills: [], description: '' };
  const reasonsForUnrelated = buildReferralMatchReasons(RICH_PROFILE, unrelated);
  assert.ok(!reasonsForUnrelated.some((reason) => /Rust|Kubernetes/.test(reason.detail)));
});

test('a posting that names none of the projects keeps the first one', () => {
  const unrelated = { ...JOB, requiredSkills: ['Rust', 'Kubernetes'], preferredSkills: [], description: '' };
  const mail = buildReferralEmail({ profile: RICH_PROFILE, job: unrelated, hasResume: true });
  assert.match(mail, /I built Personal Health Copilot/);
  assert.doesNotMatch(mail, /I built College Fee System/);
});

test('a posting that names React leads with the project built in React', () => {
  const mail = buildReferralEmail({ profile: RICH_PROFILE, job: JOB, hasResume: true });
  assert.match(mail, /I built College Fee System/);
});

test('concise rewrite keeps one evidence line and the same details block', () => {
  const mail = buildReferralEmail({ profile: RICH_PROFILE, job: JOB, hasResume: true, style: 'concise' });
  assert.equal((mail.match(/I built /g) || []).length, 1);
  assert.doesNotMatch(mail, /I was also/);
  assert.match(mail, /Resume: attached/);
  assert.match(mail, /Job Link: https:\/\/jobs\.ashbyhq\.com\/certa\//);
});

test('composer preview shows the recipient name, never the raw merge tag', () => {
  const draft = buildReferralEmail({ profile: PROFILE, job: JOB, hasResume: true });
  assert.match(draft, /^Hi \{\{outreachEmployeeName\}\},/);

  const preview = referralPreviewBody(draft, { recipientName: 'Leena Sharma', company: 'Certa' });
  assert.match(preview, /^Hi Leena,/);
  assert.doesNotMatch(preview, /\{\{/);

  // No contact selected (or a generic contact record) reads as "Hi there,".
  assert.match(referralPreviewBody(draft, { recipientName: '', company: 'Certa' }), /^Hi there,/);
  assert.match(referralPreviewBody(draft, { recipientName: 'Hiring Manager', company: 'Certa' }), /^Hi there,/);
  assert.equal(referralGreetingName('Leena Sharma', 'Certa'), 'Leena');
  assert.equal(referralGreetingName('Hiring Team', 'Certa'), 'there');
  assert.equal(referralGreetingName('Certa Careers', 'Certa'), 'there');
});

test('subject uses the real role and company', () => {
  assert.equal(
    referralSubject(JOB),
    'Application Referral Request: Frontend Engineer - Internship at Certa',
  );
});

test('draft builder tolerates a missing job while the apply page is still loading', () => {
  // Apply.jsx builds its initial state before the "job not found" guard; on a
  // hard refresh the job store is still syncing, so `job` can be undefined.
  assert.doesNotThrow(() => buildReferralEmail({ profile: PROFILE, job: null, hasResume: false }));
  assert.doesNotThrow(() => buildReferralEmail({ profile: PROFILE, job: undefined, hasResume: false }));
  assert.equal(referralSubject(null), 'Application Referral Request: Role');
});

test('cleans certificate suffix, plural article grammar, hyphen spacing, and requisition title noise', () => {
  const messyProfile = {
    fullName: 'Nelluru Jaswanth',
    skills: ['Java', 'Redis', 'REST APIs', 'React', 'CI/CD'],
    projects: [
      {
        title: 'Food Safety & Hygiene Monitoring',
        technologies: 'Java, Redis, REST APIs',
        description: 'distributed backend services with REST APIs, Redis caching, and CI/CD- based deployments.',
      },
      {
        title: 'Portfolio Studio',
        technologies: 'React, Tailwind CSS',
        description: 'an interactive UI builder for frontend teams.',
      },
    ],
    experience: [
      {
        title: 'Full Stack Web Development Intern – Certificate',
        company: 'Acme Tech',
        description: 'scalable backend services using REST APIs and CI/CD pipelines.',
      },
    ],
  };
  const ibmJob = {
    title: 'Job Requisition for Executive Referrals only',
    company: 'IBM',
    description: 'Looking for engineers experienced in distributed backend services, Java, Redis, and REST APIs.',
    requiredSkills: ['Java', 'Redis'],
  };
  const mail = buildReferralEmail({ profile: messyProfile, job: ibmJob, hasResume: true });
  assert.doesNotMatch(mail, /– Certificate/);
  assert.doesNotMatch(mail, /a distributed backend services/i);
  assert.doesNotMatch(mail, /CI\/CD-\s+based/);
  // The requisition wording is never echoed back to the employee.
  assert.doesNotMatch(mail, /Job Requisition for Executive Referrals only/);
  assert.match(mail, /I built Food Safety & Hygiene Monitoring, distributed backend services with REST APIs, Redis caching, and CI\/CD-based deployments\./);
  assert.match(mail, /I was also a Full Stack Web Development Intern at Acme Tech/);

  const frontendJob = {
    title: 'Frontend Engineer',
    company: 'Stripe',
    description: 'Build interactive React user interfaces and UI components.',
    requiredSkills: ['React'],
  };
  const frontendMail = buildReferralEmail({ profile: messyProfile, job: frontendJob, hasResume: true });
  assert.match(frontendMail, /I built Portfolio Studio/);
  assert.notEqual(mail, frontendMail);
});
