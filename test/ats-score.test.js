import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateAtsScore, analyzeJobRequirements } from '../landing-page/src/lib/atsScore.js';
import { calculateKeywordCoverage, keywordsFromJob } from '../lib/job-analysis.js';

const BASE_JAVA_PYTHON_RESUME = `NELLURI JASWANTH
Hyderabad, India | jaswanth@example.com | +91 98765 43210
linkedin.com/in/jaswanth | github.com/jaswanth

SUMMARY
Full Stack Software Engineer Intern experienced in Java, Spring Boot, React, MySQL, MongoDB, Docker, and Git. Built scalable microservices and REST APIs.

SKILLS
Languages: Java, Python, JavaScript, SQL, C
Frameworks & Libraries: React, Spring Boot, REST, Microservices, OOP
Databases: MySQL, MongoDB
Tools: Git, GitHub, Docker, Postman, Linux

EXPERIENCE
Java Full Stack Developer Intern, APSSDC (2025)
Built modular Spring Boot REST APIs and microservices serving 1,200 daily users.
Optimized MySQL database queries, improving dashboard load latency by 60%.
Automated CI/CD Docker deployments and unit testing, reducing failed releases by 25%.

PROJECTS
Campus Portal (React, Spring Boot, MySQL)
Designed and deployed a responsive React dashboard handling 800 sessions per day with JWT authentication.

EDUCATION
B.Tech in Computer Science and Engineering, NBKR Institute of Science and Technology (2027)`;

const JDS = {
  java: {
    title: 'Java Backend Developer',
    description: 'Looking for a Java Developer skilled in Java, Spring Boot, Hibernate, Microservices, REST APIs, MySQL, Docker, Git, OOP, and JUnit testing. Build scalable backend services and optimize database queries.',
  },
  python: {
    title: 'Python Backend Developer',
    description: 'Seeking a Python Developer with FastAPI, Django, PostgreSQL, Redis, Docker, Git, REST APIs, and automated testing. Preferred: Kubernetes and AWS.',
  },
  mern: {
    title: 'MERN Stack Developer',
    description: 'Hiring a MERN Stack Developer proficient in MongoDB, Express.js, React, Node.js, JavaScript, TypeScript, Redux, REST APIs, and Git. Build responsive frontend UI and scalable backend APIs.',
  },
  aiml: {
    title: 'AI/ML Engineer',
    description: 'Hiring an AI/ML Engineer with Python, Machine Learning, Deep Learning, PyTorch, TensorFlow, Scikit-learn, Pandas, NumPy, LLM, RAG, LangChain, and Docker. Train and deploy ML models and inference pipelines.',
  },
  fullstack: {
    title: 'Full Stack Developer',
    description: 'Full Stack Developer needed with JavaScript, React, Node.js, Java, Spring Boot, SQL, MongoDB, Docker, Git, REST APIs, and CI/CD. Collaborate on architecture, frontend, backend, and deployment.',
  },
};

test('same resume scores genuinely differently across Java, Python, MERN, AI/ML, and Full Stack JDs', () => {
  const scores = {};
  for (const [key, jd] of Object.entries(JDS)) {
    const res = calculateAtsScore({
      resumeText: BASE_JAVA_PYTHON_RESUME,
      jobDescription: jd.description,
      jobTitle: jd.title,
      pageCount: 1,
    });
    scores[key] = res;
    assert.ok(res.score > 0 && res.score <= 98, `${key} score out of bounds: ${res.score}`);
    assert.equal(Object.keys(res.breakdown).length, 7, `${key} should return all 7 weighted factors`);
  }

  // Candidate has strong Java/Full Stack experience, minimal AI/ML stack:
  assert.ok(scores.java.score > scores.aiml.score, `Expected Java (${scores.java.score}) > AI/ML (${scores.aiml.score})`);
  assert.ok(scores.fullstack.score > scores.aiml.score, `Expected Full Stack (${scores.fullstack.score}) > AI/ML (${scores.aiml.score})`);
  assert.ok(scores.aiml.criticalMissingSkills.includes('PyTorch') || scores.aiml.criticalMissingSkills.includes('TensorFlow'));

  const uniqueScores = new Set(Object.values(scores).map((s) => s.score));
  assert.ok(uniqueScores.size >= 3, `Expected distinct scores across diverse JDs, got: ${JSON.stringify(Object.fromEntries(Object.entries(scores).map(([k, v]) => [k, v.score])))}`);
});

test('different resumes against the same job produce genuinely different scores', () => {
  const strong = calculateAtsScore({
    resumeText: BASE_JAVA_PYTHON_RESUME,
    jobDescription: JDS.java.description,
    jobTitle: JDS.java.title,
    pageCount: 1,
  });
  const thin = calculateAtsScore({
    resumeText: 'SUMMARY\nSoftware intern.\nSKILLS\nJava, SQL\nEDUCATION\nB.Tech',
    jobDescription: JDS.java.description,
    jobTitle: JDS.java.title,
    pageCount: 1,
  });
  assert.ok(strong.score > thin.score + 20, `Expected strong (${strong.score}) >> thin (${thin.score})`);
});

test('contextual evidence matters: skills backed by experience/projects outscore bare skill-list stuffing', () => {
  const stuffed = `${BASE_JAVA_PYTHON_RESUME.replace(/Python/g, '')}\nPyTorch, TensorFlow, Scikit-learn, Pandas, NumPy, LangChain, RAG, LLM`;
  const evaluated = calculateAtsScore({
    resumeText: stuffed,
    jobDescription: JDS.aiml.description,
    jobTitle: JDS.aiml.title,
    pageCount: 1,
  });
  assert.ok(evaluated.unverifiedSkills.length >= 3, 'Bare skills without experience/project context should be flagged as unverifiedSkills');
  assert.ok(evaluated.score < 90, `Unverified skill stuffing should not reach 90+, got ${evaluated.score}`);
});

test('mandatory vs preferred distinction works in JD analysis', () => {
  const analysis = analyzeJobRequirements(JDS.python.description, JDS.python.title);
  assert.ok(analysis.requiredSkills.includes('Python'));
  assert.ok(analysis.requiredSkills.includes('FastAPI'));
  assert.ok(analysis.preferredSkills.includes('Kubernetes'));
  assert.ok(analysis.preferredSkills.includes('AWS'));
});

test('before-and-after coverage computes genuine score improvement and added keywords', () => {
  const jdKeywords = keywordsFromJob(JDS.fullstack.description, JDS.fullstack.title);
  const before = BASE_JAVA_PYTHON_RESUME.replace('Docker', '').replace('CI/CD', '');
  const after = `${BASE_JAVA_PYTHON_RESUME}\nBuilt Node.js services with CI/CD pipelines.`;
  const cov = calculateKeywordCoverage(jdKeywords, before, after, {
    jobDescription: JDS.fullstack.description,
    jobTitle: JDS.fullstack.title,
    pageCount: 1,
  });
  assert.ok(cov.afterScore > cov.beforeScore, `Expected afterScore (${cov.afterScore}) > beforeScore (${cov.beforeScore})`);
  assert.equal(cov.scoreDelta, cov.afterScore - cov.beforeScore);
  assert.ok(cov.addedKeywords.includes('Node.js'));
  assert.ok(cov.calculatedAt);
});

test('an empty resume scores zero instead of a placeholder number', () => {
  assert.equal(calculateAtsScore({ resumeText: '' }).score, 0);
  assert.equal(calculateAtsScore({ resumeText: '   ' }).score, 0);
});

test('keywords the catalog does not know are read from the JD skill list', () => {
  const jd = [
    'Requirements:',
    '- Strong experience with Python and React',
    '- Familiarity with Figma, NestJS and Salesforce CRM',
    '- Excellent communication skills',
    '',
    'Responsibilities',
    'Build and ship features with the team every week.',
  ].join('\n');
  const { allKeywords } = analyzeJobRequirements(jd, 'Software Engineer Intern');
  for (const expected of ['Python', 'React', 'Figma', 'NestJS', 'Salesforce CRM']) {
    assert.ok(allKeywords.includes(expected), `missing keyword: ${expected}`);
  }
  assert.ok(!allKeywords.some((keyword) => /communication skills|responsibilities|strong experience/i.test(keyword)));
});
