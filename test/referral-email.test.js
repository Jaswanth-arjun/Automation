import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildReferralEmail,
  referralSubject,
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

test('resume-parsed education is collapsed into one clean degree line', () => {
  const raw = 'B.Tech in Computer Science and Engineering 2023 – Computer Science and Engineering 2023 – 2027';
  assert.equal(
    collapseRepeatedPhrases(cleanEducationText(raw)),
    'B.Tech in Computer Science and Engineering',
  );
  const mail = buildReferralEmail({ profile: PROFILE, job: JOB, hasResume: true });
  assert.match(mail, /I'm a 2027 B\.Tech in Computer Science and Engineering student/);
  assert.doesNotMatch(mail, /2023 – Computer Science/);
});

test('profile links appear only when saved; template detail lines stay in order', () => {
  const mail = buildReferralEmail({
    profile: PROFILE,
    job: JOB,
    hasResume: true,
    resumeName: referralResumeFileName(PROFILE, JOB),
  });
  assert.match(mail, /^Hi \{\{outreachEmployeeName\}\},/);
  assert.match(mail, /I'm applying for the Frontend Engineer - Internship role at Certa and wanted to reach out to you directly\./);
  assert.ok(!/Saw you were hiring/.test(mail));
  assert.match(mail, /I'd love to join Certa as a Frontend Engineer - Internship\. Would you be open to referring me\?/);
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

test('skills sentence reflects the job description, not the whole profile', () => {
  const description = 'Build UI components in React. Translate Figma designs into code. ' +
    'Care about performance and API integration with loading and error handling. ' +
    'JavaScript and TypeScript fundamentals, debugging and accessibility.';
  const mail = buildReferralEmail({
    profile: { ...PROFILE, skills: ['JavaScript', 'Python', 'Java', 'C', 'React', 'API Integration'] },
    job: { ...JOB, description },
    hasResume: true,
  });
  assert.match(mail, /projects using JavaScript, React and API Integration/);
  assert.doesNotMatch(mail, /projects using[^\n]*\bJava\b/);
  assert.doesNotMatch(mail, /projects using[^\n]*\bC\b/);
  assert.match(mail, /Certa's focus on interactive frontend interfaces and API-driven products/);
});

test('no description keeps the plain profile-based sentence', () => {
  const mail = buildReferralEmail({
    profile: PROFILE,
    job: JOB,
    hasResume: true,
  });
  assert.match(mail, /projects using JavaScript, React and API Integration/);
  assert.ok(!/focus on/.test(mail));
});

test('attachment name is FirstName_LastName_Company_resume.pdf without "tailored"', () => {
  assert.equal(
    referralResumeFileName(PROFILE, JOB),
    'Nelluru_Jaswanth_Certa_resume.pdf',
  );
  assert.equal(
    referralResumeFileName({ fullName: 'Ada Lovelace' }, { company: 'Model Career Centre' }),
    'Ada_Lovelace_Model_Career_Centre_resume.pdf',
  );
  const mail = buildReferralEmail({
    profile: PROFILE,
    job: JOB,
    hasResume: true,
    resumeName: referralResumeFileName(PROFILE, JOB),
  });
  assert.ok(!/tailored/i.test(mail));
});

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

test('email leads with the project and internship that match the posting', () => {
  const aiJob = {
    title: 'AI/ML Engineer Intern',
    company: 'Sariki Technologies',
    applyLink: 'https://sarikitech.com/careers/ai-ml-intern',
    requiredSkills: ['Python', 'RAG', 'LangChain'],
    description: 'Build LLM and retrieval systems for local government and schools in more than one language.',
  };
  const mail = buildReferralEmail({ profile: RICH_PROFILE, job: aiJob, hasResume: true });

  // Short, human opening — no generic student paragraph.
  assert.match(mail, /^Hi \{\{outreachEmployeeName\}\},\n\nI'm applying for the AI\/ML Engineer Intern role at Sariki Technologies and wanted to reach out to you directly\./);
  assert.match(mail, /I built Personal Health Copilot, a trilingual health-record platform/);
  assert.match(mail, /I was also an AI Intern at Datavalley AI, working on software agents and RAG pipelines/);
  assert.doesNotMatch(mail, /I built College Fee System/);
  assert.doesNotMatch(mail, /actively looking for Software Engineering opportunities/);
  assert.ok(mail.indexOf('I built') < mail.indexOf('I was also'));

  // The details block is untouched and still comes after the ask.
  assert.match(mail, /I'd love to join Sariki Technologies as an AI\/ML Engineer Intern\./);
  assert.ok(mail.indexOf('Would you be open to referring me?') < mail.indexOf('Here are my details'));
  assert.ok(mail.indexOf('Resume: attached') < mail.indexOf('LinkedIn:'));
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

test('subject uses the real role and company', () => {
  assert.equal(
    referralSubject(JOB),
    'Application Referral Request: Frontend Engineer - Internship at Certa',
  );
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
  assert.doesNotMatch(mail, /as a Job Requisition for Executive Referrals only/);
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
