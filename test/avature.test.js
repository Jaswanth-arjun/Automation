import test from 'node:test';
import assert from 'node:assert/strict';

import {
  isAvatureJobDetailPage,
  buildAvaturePostingPage,
  prettifyAvatureLocation,
} from '../lib/avature.js';
import { buildJobDraft, isSingleJobPosting } from '../lib/job-import.js';

const AVATURE_PAGE = `<!DOCTYPE html>
<html><head>
  <title>Intern -  - 33582 - Harman</title>
  <meta name="avature.portal.id" content="16"/>
  <meta name="avature.portal.page" content="JobDetail"/>
  <meta property="og:title" content="Intern" />
  <meta property="og:site_name" content="Harman" />
  <meta property="og:image" content="https://jobsearch.harman.com/portal/16/images/logo--hiring-organization.png" />
</head><body>
  <article class="article article--details tf_sectionApplyButton">
    <div class="article__header"><div class="article__header__text">
      <h3 class="article__header__text__title title title--04">General information</h3>
    </div></div>
    <div class="article__content article__content--view"><div class="article__content__view">
      <div class="article__content__view__field regular-fields-label--inline">
        <div class="article__content__view__field__label">Location:</div>
        <div class="article__content__view__field__value">IN_Bangalore_Sattva Knowledge Court Bdg_HII</div>
      </div>
      <div class="article__content__view__field">
        <div class="article__content__view__field__label">Job Family:</div>
        <div class="article__content__view__field__value">General &amp; Administration</div>
      </div>
      <div class="article__content__view__field">
        <div class="article__content__view__field__label">Worker Type Reference:</div>
        <div class="article__content__view__field__value">Intern (Fixed Term) (Trainee) - Intern</div>
      </div>
      <div class="article__content__view__field">
        <div class="article__content__view__field__label">Job ID:</div>
        <div class="article__content__view__field__value">R-57757-2026</div>
      </div>
    </div></div>
  </article>
  <article class="article article--details description-separator tf_sectionApplyButton">
    <div class="article__header"><div class="article__header__text">
      <h3 class="article__header__text__title title title--04">Description &amp; Requirements</h3>
    </div></div>
    <div class="article__content article__content--view"><div class="article__content__view">
      <div class="article__content__view__field ">
        <div class="article__content__view__field__value">
          <p><b><span>How You’ll Make An Impact</span></b></p>
          <p><span>• Write, test, and maintain Embedded C code for automotive software components under engineer guidance.</span></p>
          <p><b><span>What Makes You A Strong Fit</span></b></p>
          <p><span>• Strong C programming skills including pointers, arrays, memory handling, and functions.</span></p>
          <p><b><span>Things To Know</span></b></p>
          <p><span>This internship opportunity is based in Bengaluru, India.</span></p>
          <p><span>A supportive environment to build practical technical ski</span></span><span><span>lls.</span></span></p>
        </div>
      </div>
    </div></div>
  </article>
  <script type="application/ld+json">{"@context":"https://schema.org/","@type":"JobPosting","title":"Intern","datePosted":"2026-12-22"}</script>
</body></html>`;

// Mirrors the server's HTML-to-lines conversion for the synthetic Avature page.
function pageLines(html) {
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“' };
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li[^>]*>/gi, '\n• ')
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article|ul|ol|table)>/gi, '\n')
    .replace(/<h([1-6])[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, (match, entity) => {
      const lower = entity.toLowerCase();
      if (lower.startsWith('#x')) return String.fromCodePoint(parseInt(lower.slice(2), 16));
      if (lower.startsWith('#')) return String.fromCodePoint(parseInt(lower.slice(1), 10));
      return Object.prototype.hasOwnProperty.call(named, lower) ? named[lower] : match;
    })
    .split('\n')
    .map((line) => line.replace(/[ \t\u00a0]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

test('Avature job detail pages are detected and listing pages are ignored', () => {
  assert.equal(isAvatureJobDetailPage(AVATURE_PAGE), true);
  assert.equal(isAvatureJobDetailPage('<html><head><meta name="avature.portal.page" content="JobList"></head></html>'), false);
  assert.equal(isAvatureJobDetailPage('<html><body>plain page</body></html>'), false);
});

test('Avature location codes become readable city, country text', () => {
  assert.equal(prettifyAvatureLocation('IN_Bangalore_Sattva Knowledge Court Bdg_HII'), 'Bengaluru, India');
  assert.equal(prettifyAvatureLocation('Chennai, India'), 'Chennai, India');
  assert.equal(prettifyAvatureLocation(''), '');
});

test('Harman-style Avature page imports as a structured job with details and headings', () => {
  const page = buildAvaturePostingPage(AVATURE_PAGE, 'https://jobsearch.harman.com/en_US/careers/JobDetail/Intern/33582');
  assert.ok(page, 'adapter must return a page');
  assert.equal(page.metaOverride.title, 'Intern');
  assert.equal(page.metaOverride.company, 'Harman');
  assert.equal(page.metaOverride.location, 'Bengaluru, India');
  assert.match(page.metaOverride.logo, /logo--hiring-organization\.png$/);
  assert.equal(page.finalUrl, 'https://jobsearch.harman.com/en_US/careers/JobDetail/Intern/33582');

  const draft = buildJobDraft({
    posting: {
      title: page.metaOverride.title,
      company: page.metaOverride.company,
      description: pageLines(page.html),
    },
    meta: page.metaOverride,
    openUrl: page.finalUrl,
  });

  assert.equal(draft.title, 'Intern');
  assert.equal(draft.company, 'Harman');
  assert.equal(draft.type, 'Internship');
  assert.equal(draft.location, 'Bengaluru, India');
  assert.equal(draft.category, 'Freshers');
  assert.match(draft.companyLogoUrl, /logo--hiring-organization\.png$/);

  const details = Object.fromEntries(draft.jobDetails.map((item) => [item.label, item.value]));
  assert.equal(details.Location, 'Bengaluru, India');
  assert.equal(details['Job family'], 'General & Administration');
  assert.equal(details['Employment type'], 'Intern (Fixed Term) (Trainee) - Intern');
  assert.equal(details['Job ID'], 'R-57757-2026');
  assert.equal(details['Posted on'], '2026-12-22');

  assert.ok(draft.description.includes('## How You’ll Make An Impact'));
  assert.ok(draft.description.includes('## What Makes You A Strong Fit'));
  assert.ok(draft.description.includes('## Things To Know'));
  assert.ok(draft.description.includes('• Write, test, and maintain Embedded C code'));
  assert.ok(draft.description.includes('skills.'), 'split inline spans must rejoin into one word');
  assert.ok(!draft.description.includes('ski lls'), 'split inline spans must not leave a gap');
  assert.equal(isSingleJobPosting({ title: draft.title, description: draft.description, url: page.finalUrl }), true);
});

test('non-Avature HTML is not treated as an Avature posting', () => {
  assert.equal(buildAvaturePostingPage('<html><body><h1>Engineer</h1></body></html>', 'https://example.com/job'), null);
});
