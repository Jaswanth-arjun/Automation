import test from 'node:test';
import assert from 'node:assert/strict';

import { structureJobDescription, buildJobDraft } from '../lib/job-import.js';

const ORACLE_PAGE = [
  'Job Description',
  'As an Intern here at Honeywell, you will gain hands-on experience and contribute to real projects.',
  '',
  'Responsibilities',
  'Support the team in daytoday activities and projects',
  'Assist with data analysis and reporting',
  'Conduct research and gather information for various projects',
  '',
  'Qualifications',
  "Pursuing a Bachelor's degree in a relevant field (e.g., Engineering, Business).",
  '',
  'About Us',
  'Honeywell Technologies is a global, pure-play automation company with a legacy of innovating.',
  '',
  'About',
  'Leadership',
  'Inclusion & Diversity',
  'Accelerator Operating System',
  'Industries',
  'Buildings',
  'Chemicals & Materials',
  'Data Centers',
  'Healthcare',
  'Heavy Industries',
  'Hospitality',
  'LNG',
  'Life Sciences',
  'Low Carbon Energy',
  'Manufacturing',
  'Oil & Gas',
  'Utilities',
  'Life at Honeywell',
  'Your Career Journey',
  'In the Community',
  'Integrity & Compliance',
  'Meet Our People',
  'News',
  'Insights Hub',
  'Privacy preferences',
  'Terms & Conditions',
  'Your Privacy Choices',
  'Manage Cookies',
  '',
  'Accept All',
  'Reject All',
  'Manage Preferences',
].join('\n');

test('job import drops footer navigation and consent banner', () => {
  const output = structureJobDescription(ORACLE_PAGE);

  for (const junk of ['Leadership', 'Inclusion & Diversity', 'Data Centers', 'Insights Hub', 'Manage Cookies', 'Accept All', 'Reject All', 'Manage Preferences']) {
    assert.ok(!output.includes(junk), `expected "${junk}" to be removed, got:\n${output}`);
  }
  assert.ok(!/^## About$/m.test(output), 'the empty "About" menu heading should be dropped');
  assert.ok(!output.includes('## Accept All'), 'a consent button must never become a section heading');
  assert.ok(output.includes('As an Intern here at Honeywell'), 'real job prose must survive');
  assert.ok(output.includes('## Qualifications'), 'real section headings must survive');
  assert.ok(output.includes("Pursuing a Bachelor's degree"), 'real qualification lines must survive');
});

test('job import keeps genuine short bullet lists', () => {
  const posting = [
    'Requirements',
    '• Python',
    '• SQL',
    '• Excel',
    '• Communication',
    '• Teamwork',
    '• Problem solving',
  ].join('\n');
  const output = structureJobDescription(posting);
  for (const skill of ['Python', 'SQL', 'Excel', 'Communication', 'Teamwork']) {
    assert.ok(output.includes(skill), `${skill} should remain in the posting`);
  }
});

test('buildJobDraft keeps a full title and the posting body', () => {
  const draft = buildJobDraft({
    posting: { title: "Intern (Bachelor's)", company: 'Honeywell Technologies', description: 'Responsibilities\nSupport the team in reporting.' },
    meta: { title: "Intern (Bachelor's)", company: 'Honeywell Technologies', location: 'Bengaluru, India' },
    openUrl: 'https://example.com/job/1',
  });
  assert.equal(draft.title, "Intern (Bachelor's)");
  assert.equal(draft.company, 'Honeywell Technologies');
  assert.equal(draft.location, 'Bengaluru, India');
  assert.equal(draft.type, 'Internship');
});

// A SAP SuccessFactors career site puts its consent banner, language switcher,
// careers menu and metadata block straight into the page text.
const SUCCESSFACTORS_PAGE = [
  'Accept All Cookies',
  'Language',
  'العَرَبِيَّة (السعودية)',
  'Deutsch (Deutschland)',
  'English (United States)',
  'Español (España)',
  'Français (France)',
  '日本語 (日本)',
  'Polski',
  'Português (Brasil)',
  '简体中文 (中国大陆)',
  '• Life at Wipro',
  '• Early Careers',
  '• Experienced Professionals',
  '• Benelux',
  '• Brazil',
  '• India',
  '• Poland',
  '',
  '## Job Description',
  '',
  'Start applying with LinkedIn',
  'Start',
  'Please wait...',
  'Job Title:',
  '',
  '## Developer L1',
  '',
  'City:',
  'Hyderabad',
  'State/Province:',
  'Telangana',
  'Posting Start Date:',
  '11/12/26',
  'Wipro Limited is a leading technology services and consulting company.',
  '',
  '## Role Purpose',
  '',
  'The purpose of this role is to support basic development activities by assisting in coding and unit testing under close guidance from team members.',
  '',
  '## Areas of responsibility',
  '',
  'Coding and Configuration-Assist in basic coding under close guidance from Developer.',
].join('\n');

test('successfactors page keeps only the posting and lifts its metadata block', () => {
  const draft = buildJobDraft({
    posting: { title: 'DEVELOPER L1', company: 'Wipro', description: SUCCESSFACTORS_PAGE },
    meta: { title: 'DEVELOPER L1', company: 'Wipro', location: 'Hyderabad' },
    openUrl: 'https://careers.wipro.com/job/Hyderabad-DEVELOPER-L1/218041-en_US/',
  });

  for (const junk of ['Accept All Cookies', 'Deutsch (Deutschland)', 'English (United States)', 'Please wait', 'Start applying with LinkedIn', 'Job Title:', 'State/Province:', 'Life at Wipro']) {
    assert.ok(!draft.description.includes(junk), `expected "${junk}" to be removed, got:\n${draft.description}`);
  }
  assert.deepEqual(draft.jobDetails, [
    { label: 'Job title', value: 'Developer L1' },
    { label: 'City', value: 'Hyderabad' },
    { label: 'State', value: 'Telangana' },
    { label: 'Posted on', value: '11/12/26' },
  ]);
  assert.ok(draft.description.includes('## Role Purpose'), 'real section headings must survive');
  assert.ok(draft.description.includes('support basic development activities'), 'real posting prose must survive');
  assert.equal(draft.location, 'Hyderabad, India');
});

// LinkedIn's signed-out job view puts search chrome, repeated sign-in prompts,
// the applicant count, the job-metadata block and recommendation lists around
// the posting. Only the posting itself may be kept.
const LINKEDIN_PAGE = [
  'Skip to main content',
  'LinkedIn',
  'AI/ML Intern – Agentic AI (Autonomous Agents) in Hyderabad',
  'Expand search',
  'Sign in',
  'Join now',
  'AI/ML Intern – Agentic AI (Autonomous Agents)',
  'Stackular  Hyderabad, Telangana, India',
  '16 hours ago   Over 200 applicants',
  'See who Stackular has hired for this role',
  'Apply',
  'Save',
  'Use AI to assess how you fit',
  'Get AI-powered advice on this job and more exclusive features.',
  'Am I a good fit for this job?',
  'Tailor my resume',
  '',
  'Role: AI/ML Intern – Agentic AI (Autonomous Agents)',
  '',
  'Internship Duration: 6 Months',
  '',
  'Location: Raidurg Main Road, Hyderabad.',
  '',
  'Work mode: On-site',
  '',
  'Stipend: 35,000 INR/Month.',
  '',
  'About us: At Stackular, we are more than just a team – we are a product development community driven by a shared vision.',
  '',
  'Role Overview',
  '',
  "We're looking for driven interns who want to work on cutting-edge Agentic AI systems.",
  '',
  "What You'll Work On",
  '',
  'Designing and experimenting with autonomous AI agents',
  'Building agent workflows using LangChain, OpenAI tools, RAG pipelines, etc.',
  '',
  'What You Need',
  '',
  'Strong Python skills (or solid programming in any language)',
  'Basic knowledge of GitHub, SQL, and cloud platforms',
  '',
  'Great to Have',
  '',
  'Experience with autonomous agents (CrewAI, AutoGen, Swarm libraries)',
  'Exposure to vector databases',
  '',
  'Who Can Apply',
  '',
  'Final-year students or recent graduates in Computer Science or related disciplines.',
  '',
  'Show more',
  'Seniority level',
  'Internship',
  'Employment type',
  'Internship',
  'Industries',
  'IT Services and IT Consulting',
  '',
  'Referrals increase your chances of interviewing at Stackular by 2x',
  'See who you know',
  'People also viewed',
  'AI / ML Engineer',
  'Accenture in India',
  'Hyderabad, Telangana, India',
  '1 month ago',
  'Similar Searches',
  'Software Intern jobs',
  '636 open jobs',
  'Show less',
  'Explore top content on LinkedIn',
  'More searches',
].join('\n');

test('linkedin page keeps the posting and drops its chrome and metadata', () => {
  const draft = buildJobDraft({
    posting: { title: 'AI/ML Intern – Agentic AI (Autonomous Agents)', company: 'Stackular', description: LINKEDIN_PAGE },
    meta: { title: 'AI/ML Intern – Agentic AI (Autonomous Agents)', company: 'Stackular', location: 'Hyderabad, Telangana, India' },
    openUrl: 'https://www.linkedin.com/jobs/view/4489585002/',
  });

  const junk = [
    'Expand search', 'Sign in', 'Join now', 'Over 200 applicants', 'Use AI to assess',
    'Tailor my resume', 'Show more', 'Seniority level', 'Employment type', 'Industries',
    'IT Services and IT Consulting', 'Referrals increase', 'People also viewed', 'Accenture',
    'Similar Searches', 'Software Intern jobs',
  ];
  for (const line of junk) {
    assert.ok(!draft.description.includes(line), `expected "${line}" to be removed, got:\n${draft.description}`);
  }
  assert.ok(draft.description.includes('Role: AI/ML Intern – Agentic AI'), 'the posting title must survive');
  assert.ok(draft.description.includes('## Role Overview'), 'real section headings must survive');
  assert.ok(draft.description.includes('## Who Can Apply'), 'the last real section must survive');
  assert.ok(draft.description.includes('Final-year students or recent graduates'), 'the last bullets must survive');
  // A parenthetical/comma sentence is prose, not a bare skill list.
  assert.ok(
    draft.description.includes('• Experience with autonomous agents (CrewAI, AutoGen, Swarm libraries)'),
    'a parenthetical list must stay on one line',
  );
  assert.ok(
    draft.description.includes('• Basic knowledge of GitHub, SQL, and cloud platforms'),
    'a comma-separated sentence must not be split into skills',
  );
  assert.ok(
    draft.jobDetails.some((item) => item.label === 'Work mode' && item.value === 'On-site'),
    'the posting metadata block must be lifted into job details',
  );
});

