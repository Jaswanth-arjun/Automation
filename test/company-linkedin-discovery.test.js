import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  normalizeLinkedInCompanyUrl,
  parseCompanyIdentityFromHtml,
  scoreLinkedInCandidate,
  classifyConfidenceScore,
  buildLinkedInSearchQueries,
  discoverOfficialLinkedInCompany,
  setManualLinkedInCompanyOverride,
} from '../lib/company-linkedin-discovery.js';

function makeTempCache() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'li-discovery-'));
  return path.join(dir, 'company-linkedin-cache.json');
}

function fakeResponse(body, { url = '', status = 200, contentType = 'text/html' } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    url,
    headers: { get: (name) => (name.toLowerCase() === 'content-type' ? contentType : null) },
    async text() { return typeof body === 'string' ? body : JSON.stringify(body); },
    async json() { return typeof body === 'string' ? JSON.parse(body) : body; },
  };
}

test('normalizeLinkedInCompanyUrl accepts company pages and rejects profiles/placeholders', () => {
  assert.equal(normalizeLinkedInCompanyUrl('https://www.linkedin.com/company/ritualnet/people/'), 'https://www.linkedin.com/company/ritualnet');
  assert.equal(normalizeLinkedInCompanyUrl('linkedin.com/company/Acme-Inc/about'), 'https://www.linkedin.com/company/acme-inc');
  assert.equal(normalizeLinkedInCompanyUrl('https://www.linkedin.com/in/john-doe/'), '');
  assert.equal(normalizeLinkedInCompanyUrl('https://www.linkedin.com/company/unavailable/'), '');
  assert.equal(normalizeLinkedInCompanyUrl('https://www.linkedin.com/jobs/view/12345'), '');
  assert.equal(normalizeLinkedInCompanyUrl('https://example.com/company/ritual'), '');
});

test('classifyConfidenceScore enforces bands and contradiction override', () => {
  assert.equal(classifyConfidenceScore(95), 'verified');
  assert.equal(classifyConfidenceScore(90), 'verified');
  assert.equal(classifyConfidenceScore(89), 'high_confidence');
  assert.equal(classifyConfidenceScore(75), 'high_confidence');
  assert.equal(classifyConfidenceScore(74), 'possible_match');
  assert.equal(classifyConfidenceScore(50), 'possible_match');
  assert.equal(classifyConfidenceScore(49), 'rejected');
  assert.equal(classifyConfidenceScore(100, { contradictory: true }), 'rejected');
});

test('parseCompanyIdentityFromHtml extracts JSON-LD, OG tags, website, logo and LinkedIn links', () => {
  const html = `
    <html>
      <head>
        <title>Software Engineer Intern - Ritual</title>
        <meta property="og:site_name" content="Ritual" />
        <meta property="og:image" content="https://ritual.net/logo.png" />
        <meta property="og:description" content="Decentralized sovereign execution layer for AI and cryptography." />
        <script type="application/ld+json">
          {
            "@context": "https://schema.org",
            "@type": "JobPosting",
            "title": "Software Engineer Intern",
            "hiringOrganization": {
              "@type": "Organization",
              "name": "Ritual",
              "sameAs": ["https://ritual.global"],
              "logo": "https://ritual.net/logo.png"
            }
          }
        </script>
      </head>
      <body>
        <a href="https://www.linkedin.com/company/ritualnet/">LinkedIn</a>
      </body>
    </html>
  `;
  const identity = parseCompanyIdentityFromHtml(html, 'https://job-boards.greenhouse.io/ritual/jobs/4068271007');
  assert.equal(identity.job_title, 'Software Engineer Intern');
  assert.equal(identity.company_name, 'Ritual');
  assert.equal(identity.company_website, 'https://ritual.global');
  assert.deepEqual(identity.logos, ['https://ritual.net/logo.png']);
  assert.equal(identity.linkedin_links[0]?.url, 'https://www.linkedin.com/company/ritualnet');
});

test('Ritual Greenhouse acceptance test: verifies ritualnet and rejects Ritual Vitamins (ritual.com)', async () => {
  const jobUrl = 'https://job-boards.greenhouse.io/ritual/jobs/4068271007';
  const cacheFile = makeTempCache();

  const fetchImpl = async (url) => {
    const target = String(url);
    if (target === jobUrl) {
      return fakeResponse(`
        <html>
          <head>
            <meta property="og:title" content="Software Engineer Intern" />
            <meta property="og:site_name" content="Ritual" />
            <meta property="og:image" content="https://ritual.net/brand/mark.png" />
          </head>
          <body>
            <h1>Software Engineer Intern</h1>
            <p>Ritual builds decentralized AI infrastructure and cryptography. Website: https://ritual.global</p>
          </body>
        </html>
      `, { url: jobUrl });
    }
    if (target.includes('boards-api.greenhouse.io/v1/boards/ritual/jobs/4068271007')) {
      return fakeResponse({
        title: 'Software Engineer Intern',
        company_name: 'Ritual',
        location: { name: 'Remote' },
        content: 'Build sovereign AI execution layer. Visit https://ritual.global',
      }, { url: target, contentType: 'application/json' });
    }
    if (target.includes('boards-api.greenhouse.io/v1/boards/ritual')) {
      return fakeResponse({ name: 'Ritual', content: '' }, { url: target, contentType: 'application/json' });
    }
    // Simulate redirect from ritual.global -> ritual.net
    if (target === 'https://ritual.global') {
      return fakeResponse(`
        <html>
          <head>
            <link rel="canonical" href="https://ritual.net/" />
            <meta property="og:description" content="Sovereign execution layer for decentralized AI and autonomous agents." />
            <meta property="og:image" content="https://ritual.net/brand/mark.png" />
            <script type="application/ld+json">
              {
                "@type": "Organization",
                "name": "Ritual",
                "url": "https://ritual.net",
                "sameAs": ["https://www.linkedin.com/company/ritualnet"]
              }
            </script>
          </head>
          <body><footer><a href="https://www.linkedin.com/company/ritualnet/">LinkedIn</a></footer></body>
        </html>
      `, { url: 'https://ritual.net/' });
    }
    return fakeResponse('', { url: target, status: 404 });
  };

  const result = await discoverOfficialLinkedInCompany({
    jobUrl,
    fetchImpl,
    cacheFile,
    searchFn: async () => ({
      configured: true,
      results: [
        {
          url: 'https://www.linkedin.com/company/ritual',
          title: 'Ritual | LinkedIn',
          snippet: 'Reinventing daily multivitamins and health supplements.',
          website: 'https://ritual.com',
        },
      ],
    }),
  });

  assert.equal(result.company_name, 'Ritual');
  assert.equal(result.company_website, 'https://ritual.net');
  assert.equal(result.linkedin_company_url, 'https://www.linkedin.com/company/ritualnet');
  assert.equal(result.domain_match, true);
  assert.equal(result.logo_match, true);
  assert.ok(result.confidence_score >= 90, `expected >= 90, got ${result.confidence_score}`);
  assert.equal(result.verification_status, 'verified');

  // Ensure Ritual Vitamins (ritual.com) is strictly rejected as contradictory.
  const vitaminsScore = scoreLinkedInCandidate({
    companyName: 'Ritual',
    verifiedDomains: ['ritual.global', 'ritual.net'],
    companyDescription: 'Decentralized AI infrastructure and cryptography.',
    candidate: {
      url: 'https://www.linkedin.com/company/ritual',
      name: 'Ritual',
      website: 'https://ritual.com',
      description: 'Health vitamins and supplements.',
    },
  });
  assert.equal(vitaminsScore.contradictory, true);
  assert.equal(vitaminsScore.status, 'rejected');
});

test('high score never overrides a contradictory website domain', () => {
  const scored = scoreLinkedInCandidate({
    companyName: 'EDMO',
    verifiedDomains: ['goedmo.com'],
    companyDescription: 'AI-powered platform for universities.',
    companyLogos: ['https://goedmo.com/logo.png'],
    candidate: {
      url: 'https://www.linkedin.com/company/edmo',
      name: 'EDMO',
      website: 'https://unrelated-edmo.org',
      linkedFromOfficialWebsite: true,
      logoMatch: true,
      industryMatch: true,
    },
  });
  assert.equal(scored.contradictory, true);
  assert.equal(scored.status, 'rejected');
});

test('duplicate company names with missing direct link fall back to search and reject mismatches', async () => {
  const cacheFile = makeTempCache();
  const seenQueries = [];

  const result = await discoverOfficialLinkedInCompany({
    companyName: 'EDMO',
    companyWebsite: 'https://goedmo.com',
    fetchImpl: async () => fakeResponse('', { status: 404 }),
    cacheFile,
    searchFn: async (query) => {
      seenQueries.push(query);
      return {
        configured: true,
        results: [
          {
            url: 'https://www.linkedin.com/company/edmo-unrelated',
            title: 'EDMO | LinkedIn',
            website: 'https://edmo.org',
          },
          {
            url: 'https://www.linkedin.com/in/edmo-founder',
            title: 'EDMO Founder | LinkedIn',
          },
        ],
      };
    },
  });

  assert.deepEqual(seenQueries, buildLinkedInSearchQueries('EDMO', 'goedmo.com'));
  assert.equal(result.linkedin_company_url, null);
  assert.equal(result.verification_status, 'rejected');
  assert.equal(result.message, 'Official LinkedIn page not verified');
});

test('missing website with no search hits returns unverified/rejected without fabricating a URL', async () => {
  const cacheFile = makeTempCache();
  const result = await discoverOfficialLinkedInCompany({
    companyName: 'MysteryStartupXYZ',
    fetchImpl: async () => fakeResponse('', { status: 404 }),
    searchFn: async () => ({ configured: false, results: [] }),
    cacheFile,
  });
  assert.equal(result.linkedin_company_url, null);
  assert.equal(result.verification_status, 'rejected');
  assert.equal(result.message, 'Official LinkedIn page not verified');
});

test('manual override persists and is never overwritten by automated discovery', async () => {
  const cacheFile = makeTempCache();
  const manual = setManualLinkedInCompanyOverride({
    companyName: 'Acme Corp',
    companyWebsite: 'https://acme.io',
    linkedinCompanyUrl: 'https://www.linkedin.com/company/acme-official',
    notes: 'Confirmed from investor deck',
    cacheFile,
  });
  assert.equal(manual.source, 'manual');
  assert.equal(manual.confidence_score, 100);
  assert.equal(manual.verification_status, 'verified');

  const fetched = await discoverOfficialLinkedInCompany({
    companyName: 'Acme Corp',
    companyWebsite: 'https://acme.io',
    fetchImpl: async () => { throw new Error('Should not hit network when manual override exists'); },
    cacheFile,
  });
  assert.equal(fetched.source, 'manual');
  assert.equal(fetched.linkedin_company_url, 'https://www.linkedin.com/company/acme-official');
});

