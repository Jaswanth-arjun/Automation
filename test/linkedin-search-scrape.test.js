import test from 'node:test';
import assert from 'node:assert/strict';

import { PEOPLE_SCRAPE_SCRIPT } from '../lib/tracker-engine.js';

function runScrape({ mainText = 'People results', jsonLd = [], anchors = [] } = {}) {
  const previousDocument = globalThis.document;
  const cards = anchors.map((anchor) => anchor.card);
  globalThis.document = {
    body: { innerText: mainText },
    querySelector(selector) {
      if (selector === 'main') return { innerText: mainText };
      return null;
    },
    querySelectorAll(selector) {
      if (selector.includes('application/ld+json')) {
        return jsonLd.map((value) => ({ textContent: JSON.stringify(value) }));
      }
      if (selector.includes('a[href*="/in/"]')) return anchors;
      return [];
    },
  };
  try {
    return new Function(`return ${PEOPLE_SCRAPE_SCRIPT}`)();
  } finally {
    globalThis.document = previousDocument;
  }
}

function fakeAnchor({ href, ariaLabel = '', spanText = '', cardText = '', imgAlt = '', cardSelector = () => null }) {
  const card = {
    innerText: cardText,
    querySelector(selector) {
      if (selector === 'img[alt]' && imgAlt) return { alt: imgAlt };
      return null;
    },
  };
  return {
    card,
    href,
    getAttribute(name) {
      if (name === 'href') return href;
      if (name === 'aria-label') return ariaLabel;
      return null;
    },
    querySelector(selector) {
      if (selector.includes('span[aria-hidden="true"]') && spanText) return { textContent: spanText };
      return null;
    },
    closest(selector) {
      return cardSelector(selector) || card;
    },
  };
}

test('scrape merges JSON-LD and DOM results, normalizes names and keeps current employer evidence', () => {
  const jsonLd = [{
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'Person',
        name: '',
        url: 'https://www.linkedin.com/in/ravi-kumar-123/?trk=people',
        jobTitle: 'Software Engineer at ABC Technologies',
      },
      {
        '@type': 'Organization',
        name: 'Not a person',
        url: 'https://www.linkedin.com/in/wrong-type',
      },
    ],
  }];
  const anchors = [
    fakeAnchor({
      href: 'https://www.linkedin.com/in/ravi-kumar-123/?trk=people',
      ariaLabel: 'View Ravi Kumar\u2019s profile',
      cardText: 'View Ravi Kumar\u2019s profile\nSoftware Engineer at ABC Technologies\nBengaluru, Karnataka, India',
    }),
    fakeAnchor({
      href: '/in/neha-verma-456/',
      ariaLabel: 'View Neha Verma\u2019s profile',
      cardText: 'View Neha Verma\u2019s profile\nCurrent: Globex Corp\nHR Manager',
    }),
    fakeAnchor({
      href: '/in/card-text-person-789/',
      imgAlt: 'Arjun Rao',
      cardText: 'Arjun Rao\nData Analyst at Initech',
    }),
    fakeAnchor({
      href: '/in/mutual-1/',
      ariaLabel: 'View mutual connections',
      cardText: 'Mutual connections',
    }),
    fakeAnchor({
      href: '/in/linkedin-member/',
      ariaLabel: 'LinkedIn Member',
      cardText: 'LinkedIn Member',
    }),
  ];

  const results = runScrape({ jsonLd, anchors });
  const byUrl = new Map(results.map((item) => [item.url, item]));

  const ravi = byUrl.get('https://www.linkedin.com/in/ravi-kumar-123');
  assert.ok(ravi, 'JSON-LD + DOM profile is present');
  assert.equal(ravi.name, 'Ravi Kumar', 'aria-label name is normalized');
  assert.equal(ravi.headline, 'Software Engineer at ABC Technologies', 'DOM fills the missing JSON-LD headline');
  assert.equal(ravi.location, 'Bengaluru, Karnataka, India');

  const neha = byUrl.get('/in/neha-verma-456');
  assert.ok(neha, 'DOM-only result is included even when JSON-LD exists');
  assert.equal(neha.name, 'Neha Verma');
  assert.equal(neha.headline, 'HR Manager');
  assert.equal(neha.currentEmployer, 'Globex Corp');
  assert.match(neha.employeeEvidence, /Current: Globex Corp/);

  const arjun = byUrl.get('/in/card-text-person-789');
  assert.ok(arjun, 'image alt and card text name fallback works');
  assert.equal(arjun.name, 'Arjun Rao');
  assert.equal(arjun.headline, 'Data Analyst at Initech');

  assert.equal(results.length, 3, 'organization, mutual connections and LinkedIn Member rows are excluded');
});

test('scrape returns [] immediately when LinkedIn reports no results', () => {
  const results = runScrape({
    mainText: 'No results found for this filter',
    anchors: [fakeAnchor({ href: '/in/someone/', ariaLabel: 'View Someone\u2019s profile', cardText: 'Someone' })],
  });
  assert.deepEqual(results, []);
});
