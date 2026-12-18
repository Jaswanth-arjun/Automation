import test from 'node:test';
import assert from 'node:assert/strict';
import { extractJobPostingJsonLd, validateJobDescription, keywordsFromJob, calculateKeywordCoverage, validateTailoredResume, filterSkillsToJobRequirements } from '../lib/job-analysis.js';

test('JSON-LD @graph JobPosting is preferred and preserves real metadata', () => {
  const html = `<script type="application/ld+json">{"@graph":[{"@type":"Organization","name":"Wrong"},{"@type":"JobPosting","title":"AI/C++ Engineer","hiringOrganization":{"name":"Acme"},"description":"Build production systems with AI, C++, and Go. ${'Requirements and responsibilities '.repeat(5)}"}]}</script>`;
  assert.deepEqual(extractJobPostingJsonLd(html), {
    title: 'AI/C++ Engineer', company: 'Acme',
    description: `Build production systems with AI, C++, and Go. ${'Requirements and responsibilities '.repeat(5)}`.replace(/\s+/g, ' ').trim()
  });
});

test('JSON-LD with raw line breaks inside strings is still read', () => {
  const html = `<script type="application/ld+json">{
  "@context": "https://schema.org/",
  "@type": "JobPosting",
  "title": "Graduate Engineer &amp; Trainee",
  "hiringOrganization": { "@type": "Organization", "name": "Acme" },
  "description": "About the Role\nWe build reliable software for banks and payment teams.\n\nRequirements:\n• Python\n• SQL\n${'More detail about the role, team and learning budget. '.repeat(3)}"
}</script>`;
  const posting = extractJobPostingJsonLd(html);
  assert.ok(posting, 'JSON-LD with raw newlines must parse');
  assert.equal(posting.title, 'Graduate Engineer & Trainee');
  assert.equal(posting.company, 'Acme');
  assert.match(posting.description, /About the Role/);
});

test('JSON-LD company taglines are cleaned to the employer name', () => {
  const html = `<script type="application/ld+json">{"@type":"JobPosting","title":"Analyst","hiringOrganization":{"name":"Deloitte | India Offices of the US"},"description":"${'Support learning operations and reporting for the team. '.repeat(4)}"}</script>`;
  assert.equal(extractJobPostingJsonLd(html).company, 'Deloitte');
});

test('an aggregator host is not used as the company name', () => {
  const html = `<script type="application/ld+json">{"@type":"JobPosting","title":"Graduate Engineer","hiringOrganization":{"name":"job-boards.greenhouse.io"},"description":"Build reliable software and tooling for developer teams. ${'More details about the role and responsibilities. '.repeat(3)}"}</script>`;
  assert.equal(extractJobPostingJsonLd(html), null);
});

test('blocked and insufficient pages are rejected', () => {
  assert.throws(() => validateJobDescription({ title: 'Careers', description: 'Sign in to continue' }), /not a usable|too short/);
  assert.throws(() => validateJobDescription({ title: 'Untitled', description: 'A complete-looking page that is actually a JavaScript shell. '.repeat(3) }), /not a usable/);
  assert.throws(() => validateJobDescription({ title: '', description: 'AWSWAF challenge-container: verify that you are not a robot. '.repeat(3) }), /not a usable/);
  assert.throws(() => validateJobDescription({ title: 'Engineer', description: 'Short' }), /too short/);
});

test('keyword matching uses boundaries and aliases for short technical names', () => {
  const keys = keywordsFromJob('Need AI, C, C#, C++, R, Go, .NET, JS and Python.');
  assert.deepEqual(new Set(keys.filter((key) => ['AI', 'C', 'C#', 'C++', 'R', 'Go', '.NET', 'JavaScript', 'Python'].includes(key))), new Set(['AI', 'C', 'C#', 'C++', 'R', 'Go', '.NET', 'JavaScript', 'Python']));
  const score = calculateKeywordCoverage(['AI', 'C#', 'C++'], 'AI and C#', 'AI, C#, C++');
  assert.deepEqual(score.matchedKeywordsBefore, ['AI', 'C#']);
  assert.deepEqual(score.matchedKeywordsAfter, ['AI', 'C#', 'C++']);
  assert.deepEqual(score.addedKeywords, ['C++']);
  assert.equal(calculateKeywordCoverage([], '', '').afterScore, 0);
  assert.equal(calculateKeywordCoverage([], '', '').hasRequirements, false);
});

test('short keywords do not match inside unrelated words and aliases provide evidence', () => {
  const google = calculateKeywordCoverage(['Go'], '', 'Google Cloud and algorithms');
  assert.deepEqual(google.matchedKeywordsAfter, []);
  assert.deepEqual(google.missingKeywords, ['Go']);
  const golang = calculateKeywordCoverage(['Go'], '', 'Built services with Golang');
  assert.deepEqual(golang.matchedKeywordsAfter, ['Go']);
  assert.match(golang.evidence.Go.after, /Golang/);
});

test('every keyword the job carries is audited, even outside the skill catalog', () => {
  const coverage = calculateKeywordCoverage(
    ['React', 'Figma', 'Salesforce CRM', 'Python'],
    'Built React and Python apps.',
    'Built React and Python apps with Figma designs.',
  );
  assert.deepEqual(coverage.jobKeywords, ['React', 'Figma', 'Salesforce CRM', 'Python']);
  assert.equal(coverage.requirementsCount, 4);
  assert.ok(coverage.matchedKeywordsAfter.includes('Figma'));
  assert.ok(coverage.missingKeywords.includes('Salesforce CRM'));
});

test('ATS estimate keeps an uncertainty margin and never reports 100%', () => {
  const score = calculateKeywordCoverage(['C++', 'REST'], 'C++ REST', 'C++ REST');
  assert.ok(score.beforeScore > 0 && score.beforeScore < 98);
  assert.ok(score.afterScore > 0 && score.afterScore < 98);
  assert.ok(score.scoreCap <= 98);
});

test('invalid model output is rejected instead of fabricated', () => {
  assert.throws(() => validateTailoredResume({ skills: [] }), /invalid resume/);
  assert.throws(() => validateTailoredResume({ summary: 'ok', skills: [], projects: 'fake' }), /invalid projects/);
});

test('skills are trimmed to the JD when it names concrete technologies', () => {
  const resume = {
    skills: [
      { label: 'Backend', value: 'Java, Spring Boot, Kafka, RabbitMQ' },
      { label: 'Cloud & DevOps', value: 'Docker, AWS, Azure' },
    ],
  };
  const jd = 'Build backend services with Java and Spring Boot. Deploy containers with Docker on AWS. REST APIs required.';
  const keywords = ['Java', 'Spring Boot', 'AWS', 'Docker', 'REST APIs'];
  const out = filterSkillsToJobRequirements(resume, jd, keywords);
  const text = out.skills.map((row) => row.value).join(', ');
  assert.match(text, /Java/);
  assert.match(text, /Spring Boot/);
  assert.match(text, /Docker/);
  assert.match(text, /AWS/);
  assert.doesNotMatch(text, /Kafka|RabbitMQ|Azure/);
});

test('a generic requisition still drops niche tools but keeps real foundations', () => {
  const resume = {
    skills: [
      { label: 'Backend', value: 'Java, Spring Boot, Kafka, RabbitMQ' },
      { label: 'Databases', value: 'MySQL, MongoDB' },
    ],
  };
  const jd = 'This requisition screens applicants across IBM units. Exposure to academic programs; understanding of business operations; data analysis and communication.';
  const keywords = ['AI', 'Data Analysis', 'Communication / Teamwork'];
  const out = filterSkillsToJobRequirements(resume, jd, keywords);
  const text = out.skills.map((row) => row.value).join(', ');
  assert.match(text, /Java/);
  assert.match(text, /Spring Boot/);
  assert.match(text, /MySQL/);
  assert.doesNotMatch(text, /Kafka|RabbitMQ/);
});
