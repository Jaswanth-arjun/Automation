/**
 * Company logo resolution for job cards.
 *
 * Job links often point at an applicant tracking system (Lever, Ashby,
 * Greenhouse, Workday, ...). The favicon of that host is the ATS provider's
 * mark, not the employer's. This helper finds the employer's own domain and
 * builds a logo source list from it.
 */

const ATS_HOSTS = [
  'lever.co', 'ashbyhq.com', 'greenhouse.io', 'greenhouse-mail.io',
  'smartrecruiters.com', 'workday.com', 'myworkdayjobs.com', 'keka.com',
  'phenompeople.com', 'linkedin.com', 'licdn.com', 'indeed.com',
  'glassdoor.com', 'naukri.com', 'icims.com', 'taleo.net',
  'successfactors.com', 'recruitee.com', 'teamtailor.com', 'personio.de',
  'personio.com', 'bamboohr.com', 'jobvite.com', 'freshteam.com',
  'zohorecruit.com', 'darwinbox.com', 'rippling.com', 'wellfound.com',
  'instahyre.com', 'cutshort.io', 'hirist.com', 'foundit.in', 'monster.com',
  'shine.com', 'timesjobs.com', 'turbohire.co', 'recruiterbox.com',
  'workatastartup.com', 'ycombinator.com', 'unstop.com', 'internshala.com',
  'hackerrank.com', 'codility.com', 'hirevue.com', 'mynexthire.com',
  'jobdexo.com', 'jobgether.com', 'avature.net',
];

const CITY_WORDS = /\b(hyderabad|bangalore|bengaluru|pune|mumbai|chennai|delhi|new delhi|noida|gurgaon|gurugram|kolkata|ahmedabad|india)\b/g;

const hostOf = (url) => {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; }
};

export function isAtsHost(host) {
  const clean = String(host || '').toLowerCase().replace(/^www\./, '');
  if (!clean) return false;
  return ATS_HOSTS.some((known) => clean === known || clean.endsWith(`.${known}`));
}

/** True when a stored logo URL belongs to an ATS/job-board, not the employer. */
export function isAtsLogoUrl(url) {
  const value = String(url || '').trim();
  if (!value) return false;
  let parsed;
  try { parsed = new URL(value); } catch { return false; }
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  if (isAtsHost(host)) return true;
  if (host === 'logos.hunter.io') {
    const domain = decodeURIComponent(parsed.pathname.replace(/^\/+/, '')).toLowerCase();
    return isAtsHost(domain);
  }
  const domainParam = parsed.searchParams.get('domain');
  if (domainParam && isAtsHost(domainParam)) return true;
  return false;
}

/** "Weekday Works" → "weekdayworks.com". Empty when no safe guess exists. */
export function companyDomainFromName(company) {
  const slug = String(company || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/\b(inc|llc|ltd|limited|pvt|private|corp|corporation|co|technologies|technology|solutions|systems|labs|group|holdings|company|careers|jobs|recruitment|hiring)\b/g, ' ')
    .replace(CITY_WORDS, ' ')
    .replace(/[^a-z0-9]/g, '');
  if (!slug || slug.length < 3 || /\d/.test(slug)) return '';
  return `${slug}.com`;
}

function domainFromUrl(url) {
  const host = hostOf(url);
  if (!host || !host.includes('.') || isAtsHost(host)) return '';
  const parts = host.split('.');
  return parts.length > 2 ? parts.slice(-2).join('.') : host;
}

function domainFromLogoUrl(url) {
  const value = String(url || '').trim();
  if (!value) return '';
  let parsed;
  try { parsed = new URL(value); } catch { return ''; }
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  if (host === 'logos.hunter.io') {
    const domain = decodeURIComponent(parsed.pathname.replace(/^\/+/, '')).toLowerCase();
    return domain && !isAtsHost(domain) ? domain : '';
  }
  const domainParam = parsed.searchParams.get('domain');
  if (domainParam && !isAtsHost(domainParam)) return domainParam.toLowerCase();
  return '';
}

/** Employer domain for a job record, or '' when no safe guess exists. */
export function companyDomainFromJob(job = {}) {
  for (const value of [job.companyWebsite, job.website, job.companyDomain, job.companyUrl]) {
    const domain = domainFromUrl(value);
    if (domain) return domain;
  }
  const stored = job.companyLogoUrl || job.logo;
  const fromLogo = domainFromLogoUrl(stored);
  if (fromLogo) return fromLogo;
  const fromLink = domainFromUrl(job.applyLink || job.sourceUrl || '');
  if (fromLink) return fromLink;
  return companyDomainFromName(job.company);
}

/** Ordered logo URLs for a job card. Failed URLs fall through to the next. */
export function companyLogoSources(job = {}) {
  const list = [];
  const push = (url) => {
    if (url && !list.includes(url)) list.push(url);
  };
  const stored = job.companyLogoUrl || job.logo;
  if (stored && !isAtsLogoUrl(stored)) push(stored);
  const domain = companyDomainFromJob(job);
  if (domain) {
    push(`https://logos.hunter.io/${domain}`);
    push(`https://www.google.com/s2/favicons?domain=${domain}&sz=128`);
    push(`https://icons.duckduckgo.com/ip3/${domain}.ico`);
  }
  return list;
}

/** Best single logo URL for a job, or '' when none is known. */
export function companyLogoUrl(job = {}) {
  return companyLogoSources(job)[0] || '';
}
