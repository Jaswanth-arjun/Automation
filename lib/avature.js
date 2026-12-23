// Avature career portals (jobsearch.harman.com, *.avature.net) serve the
// entire posting in server-rendered HTML, so no browser is needed. Avature
// splits a posting into "article--details" blocks: one holds label/value facts
// ("General information": Location, Job ID, ...) and one holds the description.
// This module turns that markup into a page the shared job parser understands.

import { decodeScrapedEntities } from './job-import.js';

const FORMER_CITIES = {
  bangalore: 'Bengaluru',
  bombay: 'Mumbai',
  calcutta: 'Kolkata',
  madras: 'Chennai',
  gurgaon: 'Gurugram',
};

const COUNTRY_NAMES = {
  IN: 'India', US: 'United States', GB: 'United Kingdom', DE: 'Germany',
  CA: 'Canada', AU: 'Australia', SG: 'Singapore', JP: 'Japan', PL: 'Poland',
  MX: 'Mexico', BR: 'Brazil', CN: 'China', FR: 'France', NL: 'Netherlands',
  SE: 'Sweden', CH: 'Switzerland', AT: 'Austria', CZ: 'Czechia', HU: 'Hungary',
  RO: 'Romania', ES: 'Spain', IT: 'Italy', KR: 'South Korea',
};

const text = (value) => decodeScrapedEntities(String(value ?? '').replace(/<[^>]*>/g, ' '))
  .replace(/\u00a0/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

const escapeHtmlText = (value) => String(value ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

function metaValue(html, name) {
  const wanted = String(name || '').toLowerCase();
  for (const tag of String(html || '').matchAll(/<meta\b[^>]*>/gi)) {
    const raw = tag[0];
    const key = (raw.match(/\b(?:name|property)\s*=\s*["']([^"']*)["']/i) || [])[1] || '';
    if (key.trim().toLowerCase() !== wanted) continue;
    const content = (raw.match(/\bcontent\s*=\s*["']([^"']*)["']/i) || [])[1] || '';
    return decodeScrapedEntities(content).trim();
  }
  return '';
}

/** Avature location codes look like "IN_Bangalore_Sattva Knowledge Court". */
export function prettifyAvatureLocation(raw) {
  const value = text(raw);
  if (!value) return '';
  const match = value.match(/^([A-Za-z]{2})_([^_]+)(?:_[\s\S]*)?$/);
  if (!match) return value;
  const countryCode = match[1].toUpperCase();
  const cityRaw = match[2].replace(/\s+/g, ' ').trim();
  const city = FORMER_CITIES[cityRaw.toLowerCase()] || cityRaw;
  const country = COUNTRY_NAMES[countryCode];
  return country ? `${city}, ${country}` : `${city}, ${countryCode}`;
}

function avatureLabel(rawLabel) {
  const clean = String(rawLabel || '').replace(/[:：]\s*$/, '').trim();
  const map = [
    [/^location$/i, 'Location'],
    [/^job\s*(?:id|identification|number)$/i, 'Job ID'],
    [/^job\s*family$/i, 'Job family'],
    [/^(?:worker\s*type(?:\s*reference)?|employment\s*type|job\s*type|position\s*type)$/i, 'Employment type'],
    [/^pay\s*(?:rate\s*)?type$/i, 'Pay type'],
    [/^career\s*level$/i, 'Career level'],
    [/^(?:department|function|division)$/i, 'Department'],
    [/^(?:posting\s*(?:start\s*)?date|date\s*posted|posted\s*on)$/i, 'Posted on'],
  ];
  for (const [pattern, label] of map) {
    if (pattern.test(clean)) return label;
  }
  if (!clean || clean.length > 40) return '';
  return clean.charAt(0).toUpperCase() + clean.slice(1);
}

/** True for a single Avature job detail page (not a listing page). */
export function isAvatureJobDetailPage(html) {
  const source = String(html || '');
  return /jobdetail/i.test(metaValue(source, 'avature.portal.page'))
    && Boolean(metaValue(source, 'avature.portal.id'));
}

/**
 * Build a parser-ready page from Avature job detail HTML. Returns null when the
 * page has no readable description.
 */
export function buildAvaturePostingPage(html, pageUrl = '') {
  const source = String(html || '');
  if (!isAvatureJobDetailPage(source)) return null;

  const titleTag = text((source.match(/<title[^>]*>([^<]*)<\/title>/i) || [])[1] || '');
  const title = metaValue(source, 'og:title')
    || titleTag.split(/\s+-\s+/)[0].trim()
    || 'Job opening';
  const company = metaValue(source, 'og:site_name')
    || titleTag.split(/\s+-\s+/).pop().trim();
  let logo = metaValue(source, 'og:image');
  if (logo && !/^https?:\/\//i.test(logo) && pageUrl) {
    try { logo = new URL(logo, pageUrl).toString(); } catch { logo = ''; }
  }

  const details = [];
  const descriptionParts = [];
  const seenLabels = new Set();
  const fieldPattern = /<div\b[^>]*class=["']article__content__view__field(?:\s[^"']*)?["'][^>]*>\s*(?:<div\b[^>]*class=["']article__content__view__field__label["'][^>]*>([\s\S]*?)<\/div>\s*)?<div\b[^>]*class=["']article__content__view__field__value["'][^>]*>([\s\S]*?)<\/div>/gi;
  for (const article of source.matchAll(/<article\b[^>]*class=["'][^"']*\barticle--details\b[^"']*["'][^>]*>([\s\S]*?)<\/article>/gi)) {
    for (const field of article[1].matchAll(fieldPattern)) {
      const label = text(field[1] || '');
      const valueHtml = field[2] || '';
      if (label) {
        const rawValue = text(valueHtml);
        if (!rawValue) continue;
        const labelName = avatureLabel(label);
        if (!labelName || seenLabels.has(labelName)) continue;
        const value = labelName === 'Location' ? prettifyAvatureLocation(rawValue) : rawValue;
        if (!value) continue;
        seenLabels.add(labelName);
        details.push({ label: labelName, value });
      } else if (text(valueHtml).length >= 80) {
        descriptionParts.push(valueHtml.trim());
      }
    }
  }
  if (!descriptionParts.length) return null;

  // Avature splits words across styled <span> runs ("ski" + "lls."); joining
  // adjacent spans keeps the original word intact.
  const descriptionHtml = descriptionParts
    .join('\n')
    .replace(/(?:<\/span>\s*)+(?:<span\b[^>]*>\s*)+/gi, (match) => (/\s/.test(match.replace(/<\/?span\b[^>]*>/gi, '')) ? ' ' : ''));
  const datePosted = decodeScrapedEntities((source.match(/"datePosted"\s*:\s*"([^"]{4,40})"/) || [])[1] || '').trim();
  if (datePosted && !seenLabels.has('Posted on')) {
    seenLabels.add('Posted on');
    details.push({ label: 'Posted on', value: datePosted });
  }

  const location = details.find((item) => item.label === 'Location')?.value || '';
  const jobId = details.find((item) => item.label === 'Job ID')?.value || '';
  const employmentType = details.find((item) => item.label === 'Employment type')?.value || '';

  const posting = {
    '@context': 'https://schema.org/',
    '@type': 'JobPosting',
    title,
    description: descriptionHtml,
    hiringOrganization: { '@type': 'Organization', name: company },
    ...(location ? { jobLocation: { '@type': 'Place', address: { '@type': 'PostalAddress', addressLocality: location } } } : {}),
    ...(jobId ? { identifier: { '@type': 'PropertyValue', name: company, value: jobId } } : {}),
    ...(employmentType ? { employmentType } : {}),
    ...(datePosted ? { datePosted } : {}),
  };

  const detailsHtml = details
    .map((item) => `<p>${escapeHtmlText(item.label)}: ${escapeHtmlText(item.value)}</p>`)
    .join('\n');
  const bodyHtml = `<div class="job-description">\n${detailsHtml}\n${descriptionHtml}\n</div>`;
  const titleHtml = escapeHtmlText(title);
  const companyHtml = escapeHtmlText(company);

  return {
    html: `<!doctype html><html><head><title>${titleHtml}</title>`
      + `<meta property="og:title" content="${titleHtml}">`
      + `<meta property="og:site_name" content="${companyHtml}">`
      + (logo ? `<meta property="og:image" content="${escapeHtmlText(logo)}">` : '')
      + `<script type="application/ld+json">${JSON.stringify(posting).replace(/</g, '\\u003c')}</script>`
      + `</head><body><h1>${titleHtml}</h1>${bodyHtml}</body></html>`,
    finalUrl: pageUrl || '',
    metaOverride: {
      title,
      company,
      ...(logo ? { logo } : {}),
      ...(location ? { location } : {}),
    },
  };
}
