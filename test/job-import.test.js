import test from 'node:test';
import assert from 'node:assert/strict';

import { structureJobDescription, cleanJobDescriptionText, buildJobDraft, isSingleJobPosting, isGenericListingTitle, extractJobDescriptionContainerHtml } from '../lib/job-import.js';
import { cleanCompanyName, cleanRoleTitle, roleFilterKeyword } from '../landing-page/src/lib/jobIdentity.js';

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

test('company name drops board taglines and site labels', () => {
  assert.equal(cleanCompanyName('Deloitte | India Offices of the US'), 'Deloitte');
  assert.equal(cleanCompanyName('Careers at Deloitte'), 'Deloitte');
  assert.equal(cleanCompanyName('Deloitte Careers'), 'Deloitte');
  assert.equal(cleanCompanyName('Careers | Deloitte'), 'Deloitte');
  assert.equal(cleanCompanyName('Acme Corp - Careers'), 'Acme Corp');
  assert.equal(cleanCompanyName('Acme | Hyderabad'), 'Acme');
  assert.equal(cleanCompanyName('Honeywell Technologies'), 'Honeywell Technologies');
  assert.equal(cleanCompanyName('Deloitte India'), 'Deloitte India');
  assert.equal(cleanCompanyName('3110 K-T India'), 'K-T India');
  assert.equal(cleanCompanyName('1000 KLA Corporation'), 'KLA Corporation');
  assert.equal(cleanCompanyName('&amp;', 'Company'), 'Company');
});

test('a draft stores the real employer name, not the brand tagline', () => {
  const draft = buildJobDraft({
    posting: { title: 'Analyst', company: 'Deloitte | India Offices of the US', description: 'Responsibilities\nSupport the learning operations team.' },
    meta: { title: 'Analyst', company: 'Deloitte | India Offices of the US', location: 'Hyderabad' },
    openUrl: 'https://example.com/job/2',
  });
  assert.equal(draft.company, 'Deloitte');
});

test('target role and role filter use the real role keyword only', () => {
  assert.equal(
    cleanRoleTitle('USI - EH27 - GTO- Analyst - Learning Operations Support - Hyderabad'),
    'Learning Operations Support Analyst',
  );
  assert.equal(cleanRoleTitle('Software Engineer - Bengaluru'), 'Software Engineer');
  assert.equal(cleanRoleTitle('AI/ML Intern (Hyderabad)'), 'AI/ML Intern');
  assert.equal(cleanRoleTitle('Data Analyst - Remote (India)'), 'Data Analyst');
  assert.equal(cleanRoleTitle('Graduate Engineer 2026 & 2027 - Acme'), 'Graduate Engineer - Acme');
  assert.equal(cleanRoleTitle('SDE 1 - Bengaluru'), 'SDE 1');
  assert.equal(cleanRoleTitle('Software Engineer Intern'), 'Software Engineer Intern');
  assert.equal(roleFilterKeyword('Software Engineer Intern'), 'Software Engineer');
  assert.equal(
    roleFilterKeyword('USI - EH27 - GTO- Analyst - Learning Operations Support - Hyderabad'),
    'Learning Operations Support Analyst',
  );
  assert.equal(roleFilterKeyword(''), '');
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

// Job boards wrap the posting in rating badges, promo panels, study-material
// upsells, share rows, related jobs, metadata cards and footer menus. The saved
// description must contain only the posting itself, neatly structured.
const JOB_BOARD_PAGE = [
  'Graduate Engineer 2026 &amp; 2027 – Canonical at job-boards.greenhouse.io — All Batches | Jobdexo — India\'s First Job Index for Freshers',
  '🏢 job-boards.greenhouse.io',
  'Graduate Engineer 2026 &amp; 2027 – Canonical',
  '💼 Fulltime',
  '📍 Remote',
  '💰 Salary',
  '₹10–18 Lpa',
  '📍 Location',
  'Remote',
  '⏳ Deadline',
  '30 Dec 2026',
  '👍',
  'Jobdexo Rating: Good',
  'Good opportunity with decent prospects for freshers.',
  '💰 Salary Insights',
  '📊 View Detailed Salary Insights ↗',
  '🔗 Explore More',
  '🏢 Work Culture',
  'Employee Reviews',
  '🎤 Interview Exp',
  'Real Experiences',
  '🛠 Skills Required',
  '🎤 Interview Experience',
  'The interview process has a timed coding test and a technical round.',
  '🎯',
  "Don't miss this opportunity!",
  'Apply before 30 Dec 2026',
  '• only 29 days left',
  '✅ Apply on Official Website →',
  '✕',
  '✅ Continue Apply on Official Website →',
  '🎉',
  'New Match Found',
  "Congrats! You're Eligible For",
  '🏢 Company',
  '💰 Salary',
  '60',
  '🚀 Apply Before Others →',
  'Creator Pick • Promoted by Creator',
  '📚 Free Study Materials (4)',
  'Aptitude Practice Questions',
  'Helps you sharpen quantitative and logical reasoning needed for screening.',
  'Open Resource ↗',
  '✅ Eligibility Criteria',
  'Bachelor\'s degree in Computer Science or related streams; graduating batch 2026 or 2027.',
  '🎯',
  "Don't miss this opportunity!",
  'Creators Pick • Promoted by Creator',
  '📋 About the Role',
  'Canonical builds Ubuntu and open-source tools used by millions of developers.',
  'Key Responsibilities',
  '• Design, develop, and maintain core components of Ubuntu.',
  '• Write clean, testable code in Python, Go, Rust, C/C++, and JavaScript.',
  '• Contribute patches and improvements to upstream open-source projects.',
  'Growth Path: Starting as a Graduate Engineer, you can progress to Software Engineer and Technical Lead.',
  '• Why Join Canonical?',
  '• You will work on products that shape the future of open source.',
  '• 🎯',
  '• 📤 Share this Job',
  '• 📱 WhatsApp',
  '• ✈️ Telegram',
  '• 🔗 Copy Link',
  '• 🏢 More from job-boards.greenhouse.io',
  '• Backend Software Engineering Intern',
  '• 📍 Bengaluru, Karnataka • ⏳ 15 Jul',
  '• Apply →',
  '• 📋 Quick Info',
  '## Job Id',
  'C1423-J005',
  '## Posted',
  '-13448s ago',
  'Jobdexo',
  "India's First Job Index",
  'Quick Links',
  '• Latest Jobs',
  '• Internships',
  'Legal',
  '• Terms & Conditions',
  '• Disclaimer',
].join('\n');

test('job board page keeps only the posting and structures it cleanly', () => {
  const output = structureJobDescription(JOB_BOARD_PAGE);
  const junk = [
    'Jobdexo', 'Fulltime', '₹10–18 Lpa', 'Salary', 'Deadline', 'Jobdexo Rating',
    'Salary Insights', 'Explore More', 'Employee Reviews', 'Real Experiences', "Don't miss",
    'Apply on Official Website', 'New Match Found', 'Free Study Materials', 'Aptitude Practice',
    'Open Resource', 'Creator Pick', 'WhatsApp', 'Copy Link', 'More from', 'Backend Software',
    'Quick Info', 'Job Id', 'C1423-J005', 'Posted', 'Latest Jobs', 'Terms & Conditions',
    'this.textContent', '&amp;',
  ];
  for (const line of junk) {
    assert.ok(!output.includes(line), `expected "${line}" to be removed, got:\n${output}`);
  }
  assert.ok(output.startsWith('## Interview Experience'), 'the posting starts at its first real section heading');
  assert.ok(output.includes('## Eligibility Criteria'), 'emoji-prefixed section labels must stay as headings');
  assert.ok(output.includes('## About the Role'), 'emoji-prefixed section labels must stay as headings');
  assert.ok(output.includes('## Key Responsibilities'), 'real section headings must survive');
  assert.ok(output.includes('• Design, develop, and maintain core components of Ubuntu.'), 'real bullets must survive');
  assert.ok(output.includes('## Growth Path'), 'a labelled section heading must be formatted');
  assert.ok(output.includes('## Why Join Canonical?'), 'a bulleted section label must become a heading');
  assert.ok(!output.includes('## Salary'), 'promo metadata must not become a section heading');
});

// Keka career pages put the posting in server-rendered HTML with their own
// labels ("The Opportunity", "What You'll Achieve", "What You'll Bring") and no
// JSON-LD. They are real single-job pages even without the usual
// "Responsibilities / Qualifications" wording.
const KEKA_POSTING_TEXT = [
  '• Title: Software Engineering Intern - (Client / Mobile - Android, iOS)',
  '• Department: Technology / Mobile Engineering',
  '• Eligibility: Final-year students or recent graduates (B.Tech / B.E. / MCA or equivalent)',
  'The Opportunity',
  'Nudge is building India’s commerce rewards platform. As a Client Intern, you will build features in this app alongside our mobile engineers.',
  'What You’ll Achieve',
  '• Build screens and flows for bill scanning, account linking, rewards and in-app games.',
  '• Integrate with backend REST APIs, handle networking, caching and offline behaviour.',
  'What You’ll Bring',
  '• Hands-on experience building apps on at least one mobile platform: Android (Kotlin/Java), iOS (Swift).',
  '• Strong fundamentals in Data Structures and Algorithms, and familiarity with Git.',
  'Why You’ll Love Working Here',
  '• Direct Mentorship: Work closely with the engineers who built the app.',
].join('\n');

test('single-job detection accepts Keka-style postings without classic section labels', () => {
  assert.equal(isSingleJobPosting({
    title: 'Software Engineering Intern - Client (Mobile)',
    description: KEKA_POSTING_TEXT,
    url: 'https://nudge.keka.com/careers/jobdetails/94987',
  }), true);
  const draft = buildJobDraft({
    posting: { title: 'Software Engineering Intern - Client (Mobile)', company: 'Nudge', description: KEKA_POSTING_TEXT },
    meta: { title: 'Software Engineering Intern - Client (Mobile)', company: 'Nudge', location: 'Bengaluru' },
    openUrl: 'https://nudge.keka.com/careers/jobdetails/94987',
  });
  assert.equal(draft.title, 'Software Engineering Intern - Client (Mobile)');
  assert.equal(draft.company, 'Nudge');
  assert.ok(draft.description.includes('Build screens and flows for bill scanning'), 'the posting body must survive');
});

test('careers listing titles are rejected while real role titles stay accepted', () => {
  assert.equal(isGenericListingTitle('Careers at Nudge'), true);
  assert.equal(isGenericListingTitle('Nudge Careers'), true);
  assert.equal(isGenericListingTitle('Open Positions | Nudge'), true);
  assert.equal(isGenericListingTitle('Jobs'), true);
  assert.equal(isGenericListingTitle('Software Engineering Intern - Client (Mobile)'), false);
  assert.equal(isGenericListingTitle('Software Engineering Intern - Careers'), false);
  assert.equal(isSingleJobPosting({
    title: 'Careers at Nudge',
    description: `Open positions at Nudge. ${'Join our team and apply for our open roles today. '.repeat(12)}`,
    url: 'https://nudge.keka.com/careers',
  }), false);
});

test('job description container extraction reads nested posting markup without page chrome', () => {
  const body = 'Build screens and flows for bill scanning, account linking, rewards and in-app games. '.repeat(4);
  const html = `<!doctype html><html><body>
    <header><a href="/careers">Home</a><h1>Software Engineering Intern</h1></header>
    <div class="job-description-container kch-description-color">
      <ul><li><strong>Title:</strong> Software Engineering Intern</li></ul>
      <div><h3>The Opportunity</h3><p>${body}</p><div><span>Nested posting content.</span></div></div>
    </div>
    <footer><a href="/careers">View all job openings</a></footer>
  </body></html>`;
  const inner = extractJobDescriptionContainerHtml(html);
  assert.ok(inner.includes('Build screens and flows for bill scanning'), 'posting text must be extracted');
  assert.ok(inner.includes('Nested posting content'), 'nested elements must stay inside the container');
  assert.ok(!inner.includes('View all job openings'), 'footer must not be included');
  assert.ok(!inner.includes('Home'), 'header must not be included');
});

// Workday and some ATS JSON-LD blobs send the whole posting as one long line
// without bullet or paragraph breaks. A chrome phrase inside that line ("equal
// employment opportunity") used to discard every word of the posting.
test('single-line posting text survives a chrome phrase inside it', () => {
  const wall = 'Mechanical Design Engineer role at KLA. '
    + 'Build and test semiconductor inspection tools with the team. '.repeat(8)
    + 'KLA is an equal employment opportunity employer. '
    + 'Work with cross functional partners on product quality. '.repeat(6);
  const structured = structureJobDescription(wall);
  assert.ok(structured.length > 200, `expected structured posting text, got: ${structured}`);
  assert.ok(structured.includes('Mechanical Design Engineer'), 'posting text must survive');
  assert.ok(cleanJobDescriptionText(wall).length > 200, 'plain posting text must survive');
});

