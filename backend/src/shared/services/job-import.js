// Pure helpers that turn a fetched job posting into a structured listing for the
// admin panel. Nothing here talks to the network, so the shaping of an imported
// job stays deterministic and testable.

import { keywordsFromJob, keywordMatches } from './job-analysis.js';
import { cleanCompanyName } from '../../../../landing-page/src/lib/jobIdentity.js';

const HEADING_HINTS = /^(about(?:\s+the)?(?:\s+(?:role|job|company|us|team|internship|program|opportunity))?|role(?:\s+overview)?|job\s+(?:description|summary|overview|details)|position\s+overview|overview|description|responsibilities|key\s+responsibilities|areas?\s+of\s+(?:responsibility|responsibilities)|main\s+(?:responsibilities|duties)|key\s+duties|duties|what\s+you(?:'|’)?ll\s+(?:do|work\s+on|build|own|achieve|bring|learn|love|need)|what\s+you\s+will\s+(?:do|work\s+on|build|own|achieve|bring|learn|need)|what\s+you\s+need|the\s+opportunity|your\s+role|day\s+to\s+day|the\s+role|requirements?|required(?:\s+(?:skills|qualifications|experience|technical\s+skills))?|must[\s-]?have(?:\s+skills)?|minimum\s+qualifications|basic\s+qualifications|preferred(?:\s+(?:skills|qualifications|experience))?|good[\s-]?to[\s-]?have|great[\s-]?to[\s-]?have|nice[\s-]?to[\s-]?have|qualifications?|skills?(?:\s+required)?|technical\s+skills|tech\s+stack|eligibility|who\s+can\s+apply|who\s+you\s+are|about\s+you|benefits?|perks|what\s+we\s+offer|compensation|stipend|salary|ctc|location|work\s+(?:mode|location|culture)|how\s+to\s+apply|selection\s+process|interview\s+(?:process|experience)|hiring\s+process|why\s+join|why\s+you(?:'|’)?ll\s+love|growth\s+path|education|batch|graduation|equal\s+opportunity|diversity|what\s+you(?:'|’)?ll\s+learn|learning\s+opportunities|what\s+you(?:'|’)?ll\s+be\s+part\s+of|how\s+you(?:'|’)?ll\s+(?:make\s+an\s+impact|contribute|help|make\s+a\s+difference)|what\s+makes\s+you\s+(?:a\s+)?(?:strong|great|good|ideal)\s+(?:fit|candidate)|what\s+makes\s+you\s+successful|bonus\s+points?\s+if\s+you\s+have|things?\s+to\s+know|what\s+you\s+can\s+expect|what\s+we(?:'|’)?re\s+looking\s+for|day[\s-]to[\s-]day\s+responsibilities|introduction)\b/i;

// Headings that end a junk/promo block on a job board page. Generic metadata
// labels ("Salary", "Location", "Batch" …) are not enough: the same words
// label the promo boxes inside those blocks.
const STRONG_SECTION_HEADING = /^(?:about\b|role\b|the\s+opportunity\b|job\s+(?:description|summary|overview)\b|position\s+overview\b|overview\b|description\b|responsibilit\w*|are?as?\s+of\s+responsibilit\w*|main\s+(?:responsibilities|duties)|key\s+duties|duties\b|what\s+you\b|your\s+role\b|day\s+to\s+day\b|the\s+role\b|requirements?\b|required\b|must[\s-]?have\b|minimum\s+qualifications|basic\s+qualifications|preferred\b|good[\s-]?to[\s-]?have\b|great[\s-]?to[\s-]?have\b|nice[\s-]?to[\s-]?have\b|qualifications?\b|skills?\b|technical\s+skills|tech\s+stack|eligibility\b|who\s+can\s+apply|who\s+you\s+are|about\s+you|benefits?\b|perks\b|what\s+we\s+offer|compensation\b|stipend\b|how\s+to\s+apply|selection\s+process|interview\s+(?:process|experience)|hiring\s+process|why\s+join\b|why\s+you(?:'|’)?ll\s+love\b|growth\s+path|work\s+culture|learning\s+opportunities|diversity\b|equal\s+opportunity\b)/i;

const NOISE_LINE = /^(?:apply(?:\s+now)?|back\s+to\s+(?:jobs|search)|share(?:\s+(?:this|job))?|save(?:\s+job)?|sign\s+in|log\s+in|login|register|report\s+(?:this\s+)?job|easy\s+apply|similar\s+jobs|show\s+more|read\s+more|see\s+more|view\s+all|cookie(?:s)?(?:\s+policy)?|privacy\s+policy|terms(?:\s+of\s+use)?|follow\s+us|subscribe|newsletter|skip\s+to\s+(?:content|main)|menu|search|home|jobs|careers|post\s+a\s+job|create\s+job\s+alert|job\s+alert)$/i;

// A language switcher lists every locale the career site ships with
// ("Deutsch (Deutschland)", "日本語 (日本)", "العَرَبِيَّة (السعودية)"). None of
// these lines are part of the posting.
const LOCALE_LINE = /^(?:English|Deutsch|Español|Français|Italiano|Português|Polski|Nederlands|Türkçe|Русский|Limba Română|Română|Čeština|Dansk|Magyar|Norsk|Svenska|Suomi|Ελληνικά|עברית|日本語|한국어|简体中文|中文|ไทย|Tiếng Việt|Bahasa|हिन्दी|[^\x00-\x7F]{2,})\s*\([^)]{2,40}\)$/i;
const LANGUAGE_MENU_LINE = /^(?:language|select (?:a )?language|choose (?:a )?language|language settings)$/i;

// Label/value pairs printed above the posting body ("Job Title:", "City:",
// "Posting Start Date:" …). They are lifted into structured job details instead
// of sitting at the top of the description as loose text.
const DETAIL_LABELS = [
  [/^job\s*(?:title|role)$/i, 'Job title'],
  [/^(?:job\s*(?:id|identification|number|no\.?)|requisition\s*(?:id|number|no\.?)|req(?:uisition)?\s*(?:id|number|no\.?)|posting\s*id|reference\s*(?:id|number|no\.?))$/i, 'Job ID'],
  [/^city$/i, 'City'],
  [/^(?:state(?:\s*\/\s*province)?|province|region)$/i, 'State'],
  [/^country$/i, 'Country'],
  [/^(?:posting\s*start\s*date|posting\s*date|posted\s*(?:on|date)?|date\s*posted)$/i, 'Posted on'],
  [/^(?:posting\s*end\s*date|apply\s*before|application\s*deadline|closes?(?:\s*on)?)$/i, 'Apply before'],
  [/^(?:employment\s*type|job\s*type|position\s*type|worker\s*type(?:\s*reference)?)$/i, 'Employment type'],
  [/^job\s*family$/i, 'Job family'],
  [/^pay\s*(?:rate\s*)?type$/i, 'Pay type'],
  [/^career\s*level$/i, 'Career level'],
  [/^(?:work\s*mode|work\s*arrangement|remote\s*status)$/i, 'Work mode'],
  [/^work\s*location$/i, 'Work location'],
  [/^(?:shift|schedule|travel(?:\s*required)?)$/i, 'Shift'],
  [/^(?:department|job\s*category|function|business\s*unit|division)$/i, 'Department'],
  [/^(?:salary(?:\s*range)?|compensation|ctc|pay\s*range)$/i, 'Salary'],
  [/^(?:experience(?:\s*required|\s*level)?|years?\s*of\s*experience)$/i, 'Experience'],
  [/^location$/i, 'Location'],
];

// Site chrome scraped from career pages: navigation, footers, social links,
// legal/EEO boilerplate, cookie banners and page-metadata blocks. These lines
// are dropped whole; only the actual posting content is kept.
const CHROME_LINE_EXACT = new Set([
  'skip to main content', 'skip to content', 'view more jobs', 'copy job link',
  'join our talent network', 'join our talent community', 'tips for a successful interview',
  'frequently asked questions', 'faq', 'request accommodations', 'request accommodation',
  'privacy notice', 'privacy statement', 'privacy policy', 'privacy and data impressum',
  'impressum', 'cookie notice', 'cookie policy', 'cookies, ads and emails', 'accessibility',
  'equal employment opportunity policy', 'equal opportunity employer', 'recruitment fraud alert',
  'manage', 'decline all', 'accept all', 'decline all accept all',
  'accept all cookies', 'decline all cookies', 'confirm my choices', 'cookie consent manager',
  'required cookies', 'functional cookies', 'show more details', 'provider', 'enabled',
  'opens in a new tab', 'information at a glance', 'get job alerts', 'register >',
  'search jobs >', 'join us', 'fraud awareness', 'start applying with linkedin', 'please wait...',
  'connect with us', 'join us on', 'download our app', 'find careers', 'military careers',
  'hourly', 'culture', 'amazon newsletter', 'application status', 'legal disclosures and notices',
  'instagram', 'linkedin', 'glassdoor', 'indeed', 'x (twitter)', 'twitter', 'youtube',
  'facebook', 'tiktok',
  'our company', 'who we are', 'team member stories', 'dell technologies capital', 'investors',
  'newsroom', 'recycling', 'corporate impact', 'customer stories', 'resources', 'dell rewards',
  'specialty product collections', 'security & trust center', 'trial software downloads',
  'our offerings', 'artificial intelligence', 'products', 'solutions', 'services', 'deals',
  'our partners', 'find a partner', 'find a reseller', 'oem solutions', 'partner program',
  'dell technologies', 'dell premier for business', 'dell financial services',
  'home', 'teams', 'locations', 'job categories', 'job category', 'job identification',
  'posting date', 'job schedule', 'job shift', 'my career', 'my applications', 'my profile',
  'account security', 'settings', 'sign out', 'accommodations', 'benefits',
  'inclusive experiences', 'how we hire', 'leadership principles', 'working at amazon',
  'trending', 'global benefits', 'job info', 'job details',
]);

const CHROME_LINE_PATTERNS = [
  /^skip to\b/,
  /uses cookies|cookies? and other tracking|cookie (?:notice|banner|preferences|policy)|cookies, ads and emails/,
  /equal (?:employment )?opportunity (?:employer|policy|statement)|equal employment opportunity\b/,
  /workplace accommodation|request(?:ing|s)? (?:an? )?accommodation|accommodation or adjustment|reasonable accommodation|equal opportunities? to all/,
  /contact your recruit(?:ing|er) partner|contact your recruiter/,
  /recruitment fraud|fraud alert|report fraud/,
  /anti-slavery|human trafficking|child labor|modern slavery/,
  /privacy (?:notice|policy|statement|impressum)|data impressum/,
  /^page\b.{0,120}\bloaded$/,
  /pass\s*out\s*only/,
  /join our talent (?:network|community)/,
  /^search\b.{0,60}\b(?:opportunities|jobs)$/,
  /veterans?, military spouses/,
  /all rights reserved|©\s*\d{4}|\bcopyright\b/,
  /terms (?:of|and) (?:use|service|conditions)/,
  /back to (?:top|jobs|search)/,
  /^start(?: applying with linkedin)?$/,
  /^please wait\b/,
  /^[×x]?\s*cookie consent manager$/,
  /consent to (?:all|cookies from provider)/,
  /this translation is generated by ai/,
  /opt(?:ing)? out of .{0,40}cookies/,
  /do not email your resume|not monitored for resumes|ombuds(?:man)?\b/,
  /^(?:receive notifications|explore (?:open roles|all jobs)|sign up for job alerts|join our talent)/,
  /^•?\s*(?:[a-z0-9-]+\.)+(?:com|in|net|org|io|co|ai|dev|app)(?:\/\S*)?$/i,
  /^(?:[a-z][\w&.'-]*\s+){0,2}(?:locations|offices)$/,
];

// Job boards and aggregators wrap a posting in their own promos: rating
// badges, "Don't miss this opportunity" panels, "New Match Found" upsells,
// study-material lists, share buttons, related jobs and footer menus. None of
// these lines belong to the posting that is saved for candidates.
const JOB_BOARD_NOISE = [
  /^jobdexo\b/i,
  /\|\s*jobdexo\b|—\s*jobdexo\b|\bjobdexo\.com\b/i,
  /^india['’]?s first job index\b/i,
  /^india['’]?s most trusted job index\b/i,
  /^1000\+ creators\b/i,
  /^jobdexo rating\b/i,
  /^good opportunity with decent prospects\b/i,
  /^salary insights$/i,
  /^view detailed salary insights\b/i,
  /^explore more$/i,
  /^employee reviews$/i,
  /^real experiences$/i,
  /^interview exp$/i,
  /^quick links$/i,
  /^for creators$/i,
  /^legal$/i,
  /^(?:latest jobs|internships|work from home|remote jobs|blog|about us|contact us|help center|safety tips|terms?\s*(?:&|and)\s*conditions|refund policy|disclaimer|community guidelines|become a creator|creator login|dashboard|my earnings|creator faq)$/i,
  /^job opportunities on\b.*verified by our creator network/i,
  /^we do not guarantee employment\b/i,
  /^we never charge any fee for job applications\b/i,
  /^found something suspicious\?/i,
  /^disclaimer:\s*this listing is indexed\b/i,
  /^(?:apply|continue apply) on official website\b/i,
  /^apply before \d/i,
  /^only \d+ days? left$/i,
  /^open resource\b/i,
  /^apply before others\b/i,
  /^(?:whatsapp|telegram|copy link)$/i,
  /^↑$/,
  /this\.textContent\s*=|setTimeout\(\(\)\s*=>/i,
];

function isJobBoardNoise(line) {
  const bare = String(line || '').replace(BULLET_PREFIX, '').trim();
  if (!bare) return false;
  return JOB_BOARD_NOISE.some((pattern) => pattern.test(bare));
}

// The board page (not LinkedIn) that carries an aggregator's iframe/panel text.
const JOB_BOARD_PAGE_SIGNATURE = /\bjobdexo\b|first job index|free study materials|new match found/i;

// Labels that start a junk block (job metadata, site footer): everything after
// them is dropped until the next real section heading.
const CHROME_SECTION_STARTERS = [
  /^job info$/, /^job details$/, /^job identification$/, /^global benefits$/,
  /^your success\b/, /^connect with us$/, /^join us on$/, /^download our app$/,
  /^find careers$/,
  /^don['’]?t miss this opportunity\b/, /^new match found$/, /^congrats!\s*you['’]re eligible for$/,
  /^creator pick\b/, /^free study materials\b/, /^share this job$/, /^more from\b/,
  /^more .* opportunities$/, /^quick info$/,
];

const CHROME_SECTION_HEADINGS = /^(?:trending|job info|job details|job identification|join us on|download our app|find careers|help|resources|faq|frequently asked questions|our company|connect with us|locations|equal (?:employment )?opportunity(?:\s+(?:employer|policy|statement))?|join our talent (?:network|community)|global benefits|free study materials\b.*|quick info|more from\b.*|share this job|don['’]?t miss this opportunity\b.*|new match found|creator pick\b.*)$|^working at\s|^your success\b/i;

const BULLET_PREFIX = /^\s*(?:[•·▪◦●‣∙*+\-–—]|\d{1,2}[.)])\s+/;

// A page that only lists many jobs is not a posting. The old check rejected any
// title containing "careers" and only recognised a handful of section words, so
// valid single-job pages (Keka's "Eligibility / What You'll Achieve / What
// You'll Bring") were reported as careers listings. Keep the listing check
// narrow and let real posting content through.
const LISTING_TITLE_EXACT = /^(?:careers?|jobs?|job\s+(?:search|board|openings?|list(?:ing)?s?)|open\s+(?:positions?|roles?|jobs?)|search\s+results?|home|homepage|all\s+jobs?|current\s+openings?|join\s+us|work\s+with\s+us|opportunities)$/i;
const LISTING_TITLE_PREFIX = /^(?:careers?|jobs?|job\s+openings?|open\s+(?:positions?|roles?|jobs?)|vacancies|opportunities)\b/i;
const LISTING_TITLE_SUFFIX = /\b(?:careers?|jobs?|job\s+board|career\s+site|open\s+positions?|job\s+openings?)$/i;
const ROLE_TITLE_SIGNAL = /\b(?:intern|internship|engineer|engineering|developer|development|programmer|analyst|analytics|designer|architect|consultant|specialist|manager|lead|trainee|apprentice|associate|assistant|executive|officer|coordinator|administrator|scientist|researcher|tester|testing|sde|swe|sdet|devops|qa|qc|data|software|frontend|front-end|backend|back-end|full[\s-]?stack|mobile|android|ios|ml|ai|machine\s+learning|cloud|security|network|support|operations|marketing|sales|finance|accountant|writer|editor|technician|operator|supervisor|director|head|partner|fresher|graduate|recruiter|design|product)\b/i;
const JOB_SECTION_SIGNAL = /\b(?:responsibilit(?:y|ies)|requirements?|qualifications?|skills?|eligibility|eligible|who\s+can\s+apply|who\s+you\s+are|about\s+(?:the\s+)?(?:role|job|position|opportunity|team|us|company|internship)|job\s+(?:description|summary|overview|details)|role\s+(?:overview|description|purpose|summary)|position\s+overview|day[\s-]to[\s-]day|your\s+(?:role|responsibilities|impact|day)|the\s+(?:role|opportunity|job|position)|what\s+you(?:'|’)?ll\s+(?:do|work\s+on|build|own|achieve|bring|learn|love|need|be\s+doing)|what\s+you\s+will\s+(?:do|work\s+on|build|own|achieve|bring|learn|love|need)|why\s+(?:join|you(?:'|’)?ll\s+(?:love|enjoy|join)|work\s+here)|what\s+we\s+offer|benefits?|perks?|must[\s-]?have|good[\s-]?to[\s-]?have|nice[\s-]?to[\s-]?have|great[\s-]?to[\s-]?have|experience\s+(?:required|with|in)|education|batch|graduation|selection\s+process|interview\s+process|hiring\s+process|how\s+to\s+apply|work\s+mode|work\s+location|stipend|salary|compensation|tech\s+stack|duties)\b/i;

/** True when a title only names a careers/jobs listing page. */
export function isGenericListingTitle(value) {
  const title = String(value || '').replace(/\s+/g, ' ').trim();
  if (!title) return true;
  if (LISTING_TITLE_EXACT.test(title)) return true;
  // A real role title may mention careers ("Careers Advisor", "Software
  // Engineering Intern - Careers"); never treat it as a listing label.
  if (ROLE_TITLE_SIGNAL.test(title)) return false;
  return LISTING_TITLE_PREFIX.test(title) || LISTING_TITLE_SUFFIX.test(title);
}

/**
 * Decide whether a fetched page is one job posting or a careers listing.
 * A single job is accepted when it has a real role title plus posting content;
 * listing pages with generic "Careers"/"Jobs" titles are still rejected.
 */
export function isSingleJobPosting({ title, description, url = '', sourceTitle = '' } = {}) {
  const titleText = String(title || '').replace(/\s+/g, ' ').trim();
  const body = String(description || '');
  const compact = body.replace(/\s+/g, ' ').trim();
  if (isGenericListingTitle(titleText)) return false;
  if (JOB_SECTION_SIGNAL.test(body)) return true;
  const roleTitle = ROLE_TITLE_SIGNAL.test(titleText) || ROLE_TITLE_SIGNAL.test(String(sourceTitle || ''));
  if (roleTitle && compact.length >= 180) return true;
  let path = '';
  try { path = new URL(url).pathname; } catch { path = ''; }
  const jobDetailUrl = /\/(?:jobdetails?|job-details?|jobs?\/view|job\/|jobs?\/\d+|positions?\/|openings?\/|vacanc(?:y|ies)\/)/i.test(path);
  const jobWords = /\b(?:role|position|responsibilit(?:y|ies)|requirements?|qualifications?|skills?|experience|eligib\w*|apply|applicants?|candidates?|internship|full[\s-]?time|part[\s-]?time|location|stipend|salary|benefits?|team|company|you(?:'|’)?ll|you\s+will|we(?:'|’)?re\s+looking|join\s+us|hiring|opportunity)\b/i;
  if (compact.length >= 180 && jobWords.test(compact) && (jobDetailUrl || compact.length >= 400)) return true;
  return false;
}

// Containers used by common ATS/career pages for the posting body. Keka puts
// the whole description inside .job-description-container; reading only that
// element keeps the site navigation/footer out of the saved description.
const JOB_BODY_CONTAINER_SELECTORS = [
  { className: 'job-description-container' },
  { className: 'show-more-less-html__markup' },
  { className: 'description__text' },
  { className: 'jobs-description__content' },
  { className: 'jobs-description' },
  { attr: 'data-testid', value: 'job-description' },
  { className: 'job-description' },
  { id: 'job-description' },
  { className: 'jobDescription' },
  { attr: 'itemprop', value: 'description' },
  { className: 'posting-description' },
];

function tagMatchesContainerSelector(tag, selector) {
  const attrValue = (name) => {
    const match = tag.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
    return match ? (match[1] || match[2] || match[3] || '') : '';
  };
  if (selector.className) return attrValue('class').split(/\s+/).includes(selector.className);
  if (selector.id) return attrValue('id') === selector.id;
  if (selector.attr) return attrValue(selector.attr) === selector.value;
  return false;
}

function extractBalancedInnerHtml(html, openTagStart, tagName) {
  const openTagEnd = html.indexOf('>', openTagStart);
  if (openTagEnd < 0) return '';
  const openTag = html.slice(openTagStart, openTagEnd + 1);
  if (/\/\s*>$/.test(openTag)) return '';
  const tagRe = new RegExp(`<\\/?${tagName}\\b[^>]*>`, 'gi');
  tagRe.lastIndex = openTagEnd + 1;
  let depth = 1;
  let match;
  while ((match = tagRe.exec(html))) {
    const token = match[0];
    if (/^<\//.test(token)) depth -= 1;
    else if (!/\/\s*>$/.test(token) && !/^<(?:br|hr|img|input|meta|link|source|area|base|col|embed|param|track|wbr)\b/i.test(token)) depth += 1;
    if (depth === 0) return html.slice(openTagEnd + 1, match.index);
  }
  return '';
}

/** Inner HTML of the page's dedicated job-description container, if any. */
export function extractJobDescriptionContainerHtml(html) {
  const source = String(html || '');
  if (!source) return '';
  for (const selector of JOB_BODY_CONTAINER_SELECTORS) {
    for (const match of source.matchAll(/<([a-z][a-z0-9-]*)\b[^>]*>/gi)) {
      if (!tagMatchesContainerSelector(match[0], selector)) continue;
      const inner = extractBalancedInnerHtml(source, match.index, match[1]);
      if (!inner) continue;
      const textLength = inner.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().length;
      if (textLength >= 120) return inner;
    }
  }
  return '';
}

// A careers page footer is a menu: a long run of short, capitalised, unpunctuated
// labels ("About / Leadership / Industries / Buildings …"). Real posting content
// is prose or bullets, so a run like this is site navigation, not a job section.
const NAV_LABEL_HINT = /\b(leadership|inclusion|diversity|industries|buildings|chemicals?|data centers?|healthcare|hospitality|lng|life sciences|low carbon|manufacturing|oil & gas|utilities|career journey|community|integrity|compliance|meet our|insights|privacy|cookies?|terms|manage preferences|accelerator|life at)\b/i;

function isNavigationEntry(line) {
  if (!line || line.length > 48) return false;
  if (/^(?:#{1,6}\s|[•·▪◦●‣∙])/.test(line)) return false;
  if (/[.,;:!?)]$/.test(line)) return false;
  if (!/^[A-Z0-9]/.test(line)) return false;
  const words = line.split(/\s+/).filter(Boolean);
  return words.length > 0 && words.length <= 4;
}

function dropNavigationRuns(lines) {
  const kept = [];
  let index = 0;
  while (index < lines.length) {
    if (!isNavigationEntry(lines[index])) {
      kept.push(lines[index]);
      index += 1;
      continue;
    }
    let end = index;
    while (end < lines.length && (isNavigationEntry(lines[end]) || !lines[end])) end += 1;
    const run = lines.slice(index, end).filter(Boolean);
    const hints = run.filter((line) => NAV_LABEL_HINT.test(line)).length;
    if (run.length >= 5 && (hints >= 2 || run.length >= 10)) {
      index = end;
      continue;
    }
    kept.push(...lines.slice(index, end));
    index = end;
  }
  return kept;
}

/** Drop a heading that has no body (a leftover section label). */
function stripEmptySections(markdown) {
  const blocks = String(markdown || '').split(/\n{2,}/);
  const kept = [];
  for (let index = 0; index < blocks.length; index += 1) {
    const block = blocks[index].trim();
    if (!block) continue;
    if (/^#{1,6}\s+/.test(block)) {
      const next = (blocks[index + 1] || '').trim();
      if (!next || /^#{1,6}\s+/.test(next)) continue;
    }
    kept.push(block);
  }
  return kept.join('\n\n').trim();
}

const SCRAPED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', mdash: '—', ndash: '–',
  hellip: '…', bull: '•', middot: '·', copy: '©', reg: '®', trade: '™',
  times: '×', rupee: '₹', euro: '€', pound: '£', yen: '¥',
};

/** Decode HTML entities a scraped page left in its visible text ("&amp;", "&#8217;"). */
export function decodeScrapedEntities(value) {
  let text = String(value ?? '');
  for (let pass = 0; pass < 2; pass += 1) {
    const next = text.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, (match, entity) => {
      const lower = entity.toLowerCase();
      if (lower.startsWith('#x')) {
        const code = parseInt(lower.slice(2), 16);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
      }
      if (lower.startsWith('#')) {
        const code = parseInt(lower.slice(1), 10);
        return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
      }
      return Object.prototype.hasOwnProperty.call(SCRAPED_ENTITIES, lower) ? SCRAPED_ENTITIES[lower] : match;
    });
    if (next === text) break;
    text = next;
  }
  return text;
}

// Emoji/symbol prefixes job boards put in front of section labels and links
// ("🎯 Don't miss", "📋 About the Role", "✅ Apply"). Strip them so heading and
// noise checks see the real words.
const LEADING_ICON_RE = /^(?:[\p{Extended_Pictographic}\u{FE0F}\u{200D}\u{20E3}\u2190-\u21FF\u2300-\u23FF\u25A0-\u25FF\u2600-\u27BF\u2B00-\u2BFF]\s*)+/u;

function stripLeadingIcons(line) {
  const bulletMatch = /^([•▪◦●‣∙]\s*)/.exec(line);
  const prefix = bulletMatch ? bulletMatch[1] : '';
  const rest = prefix ? line.slice(prefix.length) : line;
  const cleaned = rest.replace(LEADING_ICON_RE, '').trim();
  return prefix ? `${prefix}${cleaned}`.trim() : cleaned;
}

function tidy(line) {
  return String(line)
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

function titleCaseHeading(value) {
  const text = tidy(value).replace(/[:：]\s*$/, '');
  if (!text) return '';
  if (text === text.toUpperCase() && text.length > 3) {
    return text
      .toLowerCase()
      .replace(/\b\w/g, (c) => c.toUpperCase());
  }
  return text.replace(/^\w/, (c) => c.toUpperCase());
}

function looksLikeHeading(line) {
  if (!line || line.length > 80) return false;
  if (BULLET_PREFIX.test(line)) return false;
  if (/[.;,]$/.test(line)) return false;
  const words = line.split(/\s+/);
  if (words.length > 8) return false;
  if (HEADING_HINTS.test(line)) return true;
  // ALL CAPS section labels ("REQUIRED SKILLS", "ABOUT THE TEAM")
  if (line.length >= 4 && line.length <= 45 && line === line.toUpperCase() && /[A-Z]{3}/.test(line)) return true;
  return false;
}

function splitSentences(paragraph) {
  return paragraph
    .split(/(?<=[.!?])\s+(?=[A-Z0-9])/)
    .map((part) => part.trim())
    .filter((part) => part.length > 2);
}

const LIST_SECTION = /responsibilit|requirement|qualification|skill|stack|what you|your role|day to day|eligibility|who can apply|who you are|must have|preferred|good to have|great to have|nice to have|benefit|perks|offer|learn|make an impact|strong fit|great fit|what makes you|bonus points|things to know/i;

const DETAIL_LINE = /^([A-Za-z][A-Za-z /&.'’-]{2,40}?)\s*[:：]\s*(.*)$/;

function detailLabelFor(label) {
  const hit = DETAIL_LABELS.find(([pattern]) => pattern.test(String(label || '').trim()));
  return hit ? hit[1] : '';
}

/**
 * Read a posting's metadata block. Returns the pairs plus the line indexes that
 * hold them, so the same lines can be taken out of the description body.
 */
function readDetailPairs(lines) {
  const details = [];
  const consumed = new Set();
  const seen = new Set();
  for (let index = 0; index < lines.length; index += 1) {
    if (consumed.has(index)) continue;
    const match = lines[index].match(DETAIL_LINE);
    if (!match) continue;
    const label = detailLabelFor(match[1]);
    if (!label || seen.has(label)) continue;

    let valueLine = index;
    let value = tidy(match[2]).replace(/^[-–—•]+\s*/, '').trim();
    if (!value) {
      for (let next = index + 1; next < lines.length && next <= index + 3; next += 1) {
        const candidate = tidy(lines[next]);
        if (!candidate) continue;
        if (DETAIL_LINE.test(candidate)) break;
        valueLine = next;
        value = candidate.replace(/^#{1,6}\s+/, '').replace(/^[-–—•]\s*/, '').trim();
        break;
      }
    }
    // A sentence is posting text, not a field value: leave it in the body.
    if (!value || value.length > 100 || /[.!?…]$/.test(value)) continue;

    details.push({ label, value });
    seen.add(label);
    consumed.add(index);
    if (valueLine !== index) consumed.add(valueLine);
    if (details.length >= 8) break;
  }
  return { details, consumed };
}

/** Posting details ("City", "Posted on", "Job ID" …) read from a scraped page. */
export function extractJobDetails(raw) {
  const lines = String(raw || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => tidy(decodeScrapedEntities(line)));
  return readDetailPairs(lines).details;
}

/**
 * A careers page opens with its own menu ("• Life at X / • Early Careers /
 * • India / • Poland …"). Drop that leading label block; real postings start
 * with a section heading or prose.
 */
function dropLeadingMenu(lines) {
  let end = 0;
  while (end < lines.length && end < 40) {
    const line = lines[end];
    if (!line) { end += 1; continue; }
    if (/^#{1,6}\s+/.test(line)) break;
    const bare = line.replace(/^[•·▪◦●‣∙\-–—]\s*/, '');
    if (bare.length > 48 || /[.!?]$/.test(bare)) break;
    end += 1;
  }
  const block = lines.slice(0, end).filter(Boolean);
  // A posting that opens with a section heading ("Requirements" + a bullet
  // list) is content, never the careers menu.
  const startsWithHeading = block.some((line) =>
    HEADING_HINTS.test(line.replace(/^[•·▪◦●‣∙\-–—]\s*/, '').replace(/[:：]\s*$/, '')));
  if (startsWithHeading) return lines;
  const bullets = block.filter((line) => /^[•·▪◦●‣∙]/.test(line)).length;
  const hints = block.filter((line) => NAV_LABEL_HINT.test(line)).length;
  if (block.length >= 4 && (bullets >= 2 || hints >= 2)) return lines.slice(end);
  return lines;
}

/**
 * LinkedIn's public job page wraps the posting in site chrome: navigation,
 * repeated sign-in prompts, applicant counts and "People also viewed" lists.
 * These markers identify such a page so only the real posting is kept.
 */
const LINKEDIN_PAGE_SIGNATURE = /(?:people also viewed|similar searches|seniority level|explore top content on linkedin|skip to main content[\s\S]{0,300}\blinkedin\b|sign in with email or|am i a good fit for this job|tailor my resume)/i;

// Everything after the first marker is recommendations/footer, never the job.
// "Show more"/"Show less" is the description expander and "Seniority level"
// starts LinkedIn's job-metadata block, so both mark the end of the posting.
const LINKEDIN_END_LINE = /^(?:show\s+(?:more|less)|seniority\s+level|report\s+this\s+job|people\s+also\s+viewed|similar\s+searches|explore\s+top\s+content\s+on\s+linkedin|more\s+searches|show\s+more\s+jobs\s+like\s+this|show\s+fewer\s+jobs\s+like\s+this|referrals\s+increase\s+your\s+chances|see\s+who\s+you\s+know|get\s+notified\s+about\s+new\s+.+\s+jobs|get\s+notified\s+when\s+a\s+new\s+job\s+is\s+posted|sign\s+in\s+to\s+create\s+job\s+alert|about\s+the\s+company|meet\s+the\s+team|similar\s+jobs)\b/i;

// Chrome that surrounds the posting on LinkedIn's public job view. These are
// exact lines, so a real sentence that merely mentions "apply" is not dropped.
const LINKEDIN_NOISE_LINE = /^(?:skip\s+to\s+main\s+content|linkedin|expand\s+search|clear\s+text|join\s+now|sign\s+in(?:\s+with\s+email(?:\s+or)?)?|new\s+to\s+linkedin\?\s+join\s+now|email\s+or\s+phone|password|show|forgot\s+password\?|use\s+ai\s+to\s+assess\s+how\s+you\s+fit|get\s+ai-powered\s+advice.*|am\s+i\s+a\s+good\s+fit\s+for\s+this\s+job\?|tailor\s+my\s+resume|sign\s+in\s+to\s+access\s+ai-powered\s+advices|sign\s+in\s+to\s+evaluate\s+your\s+skills|sign\s+in\s+to\s+tailor\s+your\s+resume|this\s+button\s+displays\s+the\s+currently\s+selected\s+search\s+type.*|people|learning|home|my\s+network|jobs|messaging|notifications|me|for\s+business|try\s+premium.*|apply|save|over\s+\d+\s+applicants|\d+\s+(?:hour|day|week|month)s?\s+ago(?:\s+over\s+\d+\s+applicants)?|see\s+who\s+.+\s+has\s+hired\s+for\s+this\s+role|join\s+or\s+sign\s+in\s+to\s+save\s+this\s+job|join\s+to\s+save\s+.+|set\s+alert\s+for\s+similar\s+jobs|accessibility|user\s+agreement|privacy\s+policy|cookie\s+policy|copyright\s+policy|brand\s+policy|guest\s+controls|community\s+guidelines)$/i;

// Lines that read the same online and in an already-formatted description.
function linkedInLine(line) {
  return String(line || '')
    .replace(/^#{1,6}\s+/, '')
    .replace(/^[•·▪◦●‣∙\-–—]\s*/, '')
    .replace(/[:：]\s*$/, '')
    .trim();
}

function trimLinkedInPage(lines) {
  if (!LINKEDIN_PAGE_SIGNATURE.test(lines.join('\n'))) return lines;

  // End of the posting: job metadata, recommendations and footer follow.
  const end = lines.findIndex((line) => LINKEDIN_END_LINE.test(linkedInLine(line)));
  const body = end >= 0 ? lines.slice(0, end) : lines;

  // Remove the site chrome and the repeated sign-in/applicant header.
  const cleaned = body.filter((line) => !line || !LINKEDIN_NOISE_LINE.test(linkedInLine(line)));

  // Start at the first real section or prose paragraph. This drops the repeated
  // title/company/location lines that sit above the posting.
  const start = cleaned.findIndex((line) => {
    const bare = linkedInLine(line);
    if (!bare) return false;
    if (/^role\s*:/i.test(bare)) return true;
    if (looksLikeHeading(bare)) return true;
    return bare.length >= 80 && /[.!?]$/.test(bare);
  });
  return start > 0 ? cleaned.slice(start) : cleaned;
}

/**
 * Normalise a scraped page into tidy lines. Bullet glyphs are unified so the
 * formatter and the cleaner both see the same structure.
 */
function scrapedLines(raw) {
  return String(raw || '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u2022|\u25cf|\u25aa|\u25e6|\u00b7/g, '•')
    .split('\n')
    .map((line) => stripLeadingIcons(tidy(decodeScrapedEntities(line))));
}

/**
 * A job board page opens with its own header (role, salary badge, rating,
 * tabs) before the real posting text. Drop that leading block; the posting
 * starts at the first section heading or prose paragraph.
 */
function trimJobBoardHeader(lines) {
  if (!JOB_BOARD_PAGE_SIGNATURE.test(lines.join('\n'))) return lines;
  const start = lines.findIndex((line) => {
    if (!line) return false;
    const bare = line.replace(BULLET_PREFIX, '').trim();
    if (!bare) return false;
    if (/^#{1,6}\s+/.test(line)) {
      const headingText = bare.replace(/^#{1,6}\s+/, '');
      if (STRONG_SECTION_HEADING.test(headingText)) return true;
    }
    if (looksLikeHeading(bare) && STRONG_SECTION_HEADING.test(bare)) return true;
    return bare.length >= 80 && /[.!?]$/.test(bare);
  });
  return start > 0 ? lines.slice(start) : lines;
}

/**
 * Remove the page around a posting: site chrome, navigation, footers, legal
 * boilerplate and (on LinkedIn) sign-in prompts and recommendation lists.
 * Returns the remaining lines with their blank separators preserved.
 */
function cleanPageLines(scraped) {
  // A consent-manager panel is an overlay drawn at the end of the page; nothing
  // after it belongs to the posting.
  let pageLines = scraped;
  for (let index = scraped.length - 1; index > scraped.length / 2; index -= 1) {
    if (/^[×x]?\s*cookie consent manager$/i.test(scraped[index])) {
      pageLines = scraped.slice(0, index);
      break;
    }
  }

  // LinkedIn surrounds the posting with search chrome and recommendations.
  pageLines = trimLinkedInPage(pageLines);
  pageLines = trimJobBoardHeader(pageLines);

  // The "Job Title: / City: / Posting Start Date:" block is the posting's
  // metadata, returned separately as job details.
  const { consumed } = readDetailPairs(pageLines);

  // Drop scraped site chrome before formatting: navigation/footer/social/legal
  // lines one by one, and whole blocks that follow junk section labels.
  let lines = [];
  let inChromeSection = false;
  for (let lineIndex = 0; lineIndex < pageLines.length; lineIndex += 1) {
    const line = pageLines[lineIndex];
    if (consumed.has(lineIndex)) { lines.push(''); continue; }
    if (!line) { lines.push(''); continue; }
    // Some career sites separate blocks with a lone zero-width character.
    if (!line.replace(/[\u200b-\u200f\u034f\ufeff\s]+/g, '')) { lines.push(''); continue; }
    if (isJobBoardNoise(line)) continue;
    if (LANGUAGE_MENU_LINE.test(line) || LOCALE_LINE.test(line)) continue;
    const markdownHeading = /^#{1,6}\s+/.test(line);
    const headingText = line.replace(/^#{1,6}\s+/, '').replace(/[:：]\s*$/, '');
    if (markdownHeading || looksLikeHeading(line)) {
      if (CHROME_SECTION_HEADINGS.test(headingText)) {
        inChromeSection = true;
        continue;
      }
      // A cookie banner or menu label is not a section heading ("## Accept All").
      const bareHeading = headingText.replace(/[.:!?…\s]+$/, '').trim().toLowerCase();
      if (CHROME_LINE_EXACT.has(bareHeading) || NOISE_LINE.test(bareHeading)) {
        inChromeSection = false;
        continue;
      }
      if (inChromeSection && !STRONG_SECTION_HEADING.test(headingText)) continue;
      inChromeSection = false;
      lines.push(line);
      continue;
    }
    if (inChromeSection) continue;
    const bare = line
      .replace(BULLET_PREFIX, '')
      .replace(/[:.!?…：]+\s*$/, '')
      .replace(/[\u200b-\u200d\ufeff]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
    if (CHROME_SECTION_STARTERS.some((re) => re.test(bare))) {
      inChromeSection = true;
      continue;
    }
    if (CHROME_LINE_EXACT.has(bare)) continue;
    if (CHROME_LINE_PATTERNS.some((re) => re.test(bare))) continue;
    lines.push(line);
  }

  lines = dropNavigationRuns(lines);
  lines = dropLeadingMenu(lines);
  return lines;
}

/**
 * The posting text alone, without site chrome or recommendations. Used where the
 * caller needs plain text (keyword analysis, saved descriptions) rather than the
 * `## Heading` / `• bullet` layout.
 */
function cleanJobDescriptionOnce(raw) {
  return cleanPageLines(scrapedLines(raw))
    .filter((line) => line
      && !NOISE_LINE.test(line)
      && !isJobBoardNoise(line)
      && !/^[\u2022\u00b7\-\u2013\u2014.×;:\s]+$/.test(line)
      && !/^https?:\/\/\S+$/i.test(line)
      && !/^©|^copyright\b/i.test(line))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, 30000);
}

// Some ATS APIs (Workday JSON-LD) return the whole posting as one long line.
// A single chrome phrase inside that line ("equal employment opportunity") used
// to discard the entire posting, so split a wall of text into sentences and read
// it again when the normal pass returns nothing.
function splitWallOfText(raw) {
  const lines = scrapedLines(raw).filter(Boolean);
  if (lines.length !== 1 || lines[0].length < 300) return raw;
  return lines[0].replace(/([.!?])\s+(?=[A-Z0-9“"'(])/g, '$1\n');
}

export function cleanJobDescriptionText(raw) {
  const direct = cleanJobDescriptionOnce(raw);
  if (direct) return direct;
  const split = splitWallOfText(raw);
  return split === raw ? direct : cleanJobDescriptionOnce(split);
}

/**
 * Rebuild a scraped description as `## Heading` + `• bullet` sections so the
 * app can render it cleanly instead of dumping a wall of text.
 */
export function structureJobDescription(raw) {
  const direct = structureJobDescriptionOnce(raw);
  if (direct) return direct;
  const split = splitWallOfText(raw);
  return split === raw ? direct : structureJobDescriptionOnce(split);
}

function structureJobDescriptionOnce(raw) {
  const lines = cleanPageLines(scrapedLines(raw));

  const out = [];
  const seen = new Set();
  let section = '';

  const pushBlank = () => {
    if (out.length && out[out.length - 1] !== '') out.push('');
  };

  for (let index = 0; index < lines.length; index += 1) {
    let line = lines[index];
    if (!line) {
      pushBlank();
      continue;
    }
    if (NOISE_LINE.test(line) || isJobBoardNoise(line)) continue;
    if (/^[\u2022\u00b7\-\u2013\u2014.×;:\s]+$/.test(line)) continue;
    if (/^https?:\/\/\S+$/i.test(line)) continue;
    if (/^©|^copyright\b/i.test(line)) continue;

    // Join hard-wrapped lines that belong to the same sentence.
    while (
      index + 1 < lines.length &&
      lines[index + 1] &&
      /^[a-z(,;]/.test(lines[index + 1]) &&
      !BULLET_PREFIX.test(lines[index + 1]) &&
      line.length + lines[index + 1].length < 400
    ) {
      index += 1;
      line = `${line} ${lines[index]}`.trim();
    }

    // "Role: AI/ML Intern" is the posting title, not a section. Keep the line
    // whole; splitting it into a heading and a stray bullet loses the title.
    if (/^(?:role|job\s*title)\s*:/i.test(line) && line.length <= 140 && !/[.!?]$/.test(line)) {
      out.push(line);
      continue;
    }

    // A bulleted section label ("• Why Join Canonical?") is a heading.
    if (BULLET_PREFIX.test(line)) {
      const bulletless = line.replace(BULLET_PREFIX, '').trim();
      if (looksLikeHeading(bulletless)) {
        const heading = titleCaseHeading(bulletless);
        if (heading && heading.toLowerCase() !== section.toLowerCase()) {
          pushBlank();
          out.push(`## ${heading}`);
          out.push('');
          section = heading;
        }
        continue;
      }
    }

    // "Why Join Canonical? You will work on ..." is a question label plus its
    // answer on one line; split it so the section scans like the rest.
    const questionLead = !BULLET_PREFIX.test(line)
      ? line.match(/^((?:Why|What|Who|How|Where|When)\b[^.!?]{2,55}\?)\s+(.+)$/)
      : null;
    if (questionLead && HEADING_HINTS.test(questionLead[1])) {
      const heading = titleCaseHeading(questionLead[1]);
      if (heading && heading.toLowerCase() !== section.toLowerCase()) {
        pushBlank();
        out.push(`## ${heading}`);
        out.push('');
        section = heading;
      }
      const answer = questionLead[2].trim();
      if (answer) out.push(LIST_SECTION.test(section) ? `• ${answer}` : answer);
      continue;
    }

    // "Mandatory Skills: Advisory and consulting" is a label with its value on
    // the same line: keep it as a small section instead of a run-on paragraph.
    const labelled = line.match(/^([A-Z][A-Za-z /&'-]{2,40}):\s+(.{3,400})$/);
    const labelCore = labelled
      ? labelled[1].trim().replace(/^(?:mandatory|required|preferred|must[\s-]?have|key|main|core|essential)\s+/i, '')
      : '';
    const labelledValue = labelled ? labelled[2].trim() : '';
    const labelledIsSkillList = /skill|technolog|stack/i.test(labelled ? labelled[1] : '')
      && labelledValue.replace(/[.\s]+$/, '').split(/\s*[,;|]\s*/).filter(Boolean).length >= 3;
    if (labelled && labelCore && HEADING_HINTS.test(labelCore) && (!/[.!?]$/.test(labelledValue) || labelledIsSkillList || STRONG_SECTION_HEADING.test(labelCore))) {
      const heading = titleCaseHeading(labelled[1]);
      if (heading && heading.toLowerCase() !== section.toLowerCase()) {
        pushBlank();
        out.push(`## ${heading}`);
        out.push('');
        const cleanValue = labelledValue.replace(/^[-–—•]+\s*/, '').trim();
        if (cleanValue) {
          if (labelledIsSkillList) {
            cleanValue.replace(/[.\s]+$/, '')
              .split(/\s*[,;|]\s*/)
              .map((part) => part.trim())
              .filter(Boolean)
              .forEach((part) => out.push(`• ${part}`));
          } else {
            out.push(LIST_SECTION.test(heading) ? `• ${cleanValue}` : cleanValue);
          }
        }
        section = heading;
        continue;
      }
    }

    if (looksLikeHeading(line)) {
      const heading = titleCaseHeading(line);
      if (heading && heading.toLowerCase() !== section.toLowerCase()) {
        pushBlank();
        out.push(`## ${heading}`);
        out.push('');
        section = heading;
      }
      continue;
    }

    if (/^#{1,6}\s+/.test(line)) {
      const heading = titleCaseHeading(line.replace(/^#{1,6}\s+/, ''));
      if (heading) {
        pushBlank();
        out.push(`## ${heading}`);
        out.push('');
        section = heading;
      }
      continue;
    }

    // A comma-separated line is only a skill list when every part is a short,
    // bare term ("Python, SQL, Git"). Sentences such as "Experience with
    // autonomous agents (CrewAI, AutoGen, Swarm libraries)" or "Basic knowledge
    // of GitHub, SQL, and cloud platforms" must stay intact.
    const commaParts = line.split(/[,;|]/).map((part) => part.trim()).filter(Boolean);
    const looksLikeCommaList =
      line.length <= 200 &&
      commaParts.length >= 3 &&
      !/[.!?]$/.test(line) &&
      !/[()]/.test(line) &&
      commaParts.every((part) => part.length <= 36
        && part.split(/\s+/).length <= 3
        && !/\b(?:and|or|with|of|for|in|on|to|from|using|the|a|an)\b/i.test(part)) &&
      (LIST_SECTION.test(section) || /skill|technolog|stack/i.test(section));

    if (BULLET_PREFIX.test(line)) {
      line = `• ${line.replace(BULLET_PREFIX, '').trim()}`;
    } else if (looksLikeCommaList) {
      commaParts.forEach((part) => {
        if (!seen.has(part.toLowerCase())) {
          seen.add(part.toLowerCase());
          out.push(`• ${part}`);
        }
      });
      continue;
    } else if (LIST_SECTION.test(section) && line.length <= 200) {
      // Career sites render one responsibility per line without a bullet marker.
      out.push(`• ${line}`);
      continue;
    } else if (LIST_SECTION.test(section) && line.length > 200 && line.length <= 320) {
      // Long prose inside a list-ish section reads far better as bullets.
      splitSentences(line).forEach((sentence) => out.push(`• ${sentence}`));
      continue;
    }


    const key = line.toLowerCase();
    if (line.startsWith('• ') && seen.has(key)) continue;
    if (line.startsWith('• ')) seen.add(key);

    out.push(line);
  }

  return stripEmptySections(out
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim())
    .slice(0, 9000);
}

const PREFERRED_SECTION = /preferred|good[\s-]?to[\s-]?have|great[\s-]?to[\s-]?have|nice[\s-]?to[\s-]?have|desirable|bonus|added advantage|nice to have|plus/i;
const REQUIRED_SECTION = /required|must[\s-]?have|mandatory|qualifications|skills|requirements|eligibility|strong fit|what makes you|what you(?:'|’)?ll bring|what you bring/i;

/** Split the technical vocabulary found in a posting into required/preferred. */
export function inferSkills(description) {
  const body = String(description || '');
  // Single letters ("R", "AI") are almost always noise in a posting.
  const all = keywordsFromJob(body).filter((key) => key.length > 1 || key === 'C');
  if (!all.length) return { required: [], preferred: [] };

  const preferred = new Set();
  let sectionIsPreferred = false;

  body.split(/\n+/).forEach((line) => {
    const trimmed = tidy(line);
    if (!trimmed) return;
    const isHeadingLike = trimmed.length <= 90;
    if (isHeadingLike && PREFERRED_SECTION.test(trimmed)) {
      sectionIsPreferred = true;
      return;
    }
    if (isHeadingLike && REQUIRED_SECTION.test(trimmed) && !PREFERRED_SECTION.test(trimmed)) {
      sectionIsPreferred = false;
      return;
    }
    if (sectionIsPreferred) {
      all.filter((key) => keywordMatches(trimmed, key)).forEach((key) => preferred.add(key));
    }
  });

  const required = all.filter((key) => !preferred.has(key));
  // A posting rarely marks sections explicitly: keep the most prominent skills
  // as required and the tail as nice-to-have instead of calling everything equal.
  if (preferred.size === 0 && required.length > 6) {
    const tail = required.splice(6);
    tail.forEach((key) => preferred.add(key));
  }

  return { required: required.slice(0, 10), preferred: [...preferred].slice(0, 8) };
}

/** Work mode + city, in the shape the job cards and match engine expect. */
export function inferLocation(description, fallback = 'India') {
  const body = String(description || '');
  const city = body.match(/bengaluru|bangalore|hyderabad|mumbai|pune|chennai|gurugram|gurgaon|noida|delhi|kolkata|ahmedabad|jaipur|indore|kochi|coimbatore|visakhapatnam|tirupati/i)?.[0] || '';
  const pretty = city ? city.replace(/^bangalore$/i, 'Bengaluru').replace(/^gurgaon$/i, 'Gurugram').replace(/^\w/, (c) => c.toUpperCase()) : '';
  if (/work\s*from\s*home|fully\s*remote|100%\s*remote|remote\s+(?:role|position|job)/i.test(body)) return 'Remote';
  if (/hybrid/i.test(body)) return pretty ? `${pretty} (Hybrid)` : 'Hybrid';
  if (pretty) return `${pretty}, India`;
  if (/remote/i.test(body)) return 'Remote';
  return fallback;
}

export function inferJobType(title, description) {
  const head = `${title || ''} ${String(description || '').slice(0, 1200)}`;
  if (/intern(ship)?\b/i.test(title || '') || /internship/i.test(String(description || '').slice(0, 1500))) return 'Internship';
  if (/part[\s-]?time/i.test(head)) return 'Part Time';
  if (/contract(?:or)?\b/i.test(head)) return 'Contract';
  return 'Full Time';
}

export function inferExperience(title, description) {
  const body = `${title || ''} ${String(description || '').slice(0, 3000)}`;
  if (/fresher|entry[\s-]?level|0\s*(?:-|–|to)\s*[12]\s*years?|graduate\s+(?:program|hire|trainee)|no\s+(?:prior\s+)?experience/i.test(body)) {
    return { experienceLabel: '0–1 years', experienceMin: 0, experienceMax: 1 };
  }
  const range = body.match(/\b([1-6])\s*(?:-|–|to)\s*(\d)\s*\+?\s*years?/i);
  if (range) {
    const min = Number(range[1]);
    const max = Number(range[2]);
    const label = `${min}–${max} years`;
    return { experienceLabel: label, experienceMin: min, experienceMax: max };
  }
  const single = body.match(/\b([1-6])\+?\s*years?\b/i);
  if (single) {
    const min = Number(single[1]);
    return { experienceLabel: `${min}+ years`, experienceMin: min, experienceMax: min + 3 };
  }
  return { experienceLabel: '0–1 years', experienceMin: 0, experienceMax: 1 };
}

function secureUrl(value) {
  const url = String(value || '').trim();
  if (!url) return '';
  if (/^http:\/\//i.test(url) && !/localhost|127\.0\.0\.1/i.test(url)) return url.replace(/^http:/i, 'https:');
  return url;
}

/** Drop the page header (title/company/location repeat) from the description. */
export function dropHeaderLines(description, title, company, location = '') {
  const lines = String(description || '').split('\n');
  const norm = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const titleKey = norm(title);
  const companyKey = norm(company);
  const locationKey = norm(location);
  const locationCity = (String(location || '').match(/[a-zA-Z]{3,}/)?.[0] || '').toLowerCase();
  const isHeading = (line) => line.startsWith('## ');
  let removed = 0;
  while (lines.length && removed < 5) {
    const line = lines[0].trim();
    if (!line) { lines.shift(); continue; }
    if (isHeading(line)) break;
    const key = norm(line);
    const isHeader =
      key.length <= 120 && (
        (titleKey && (key === titleKey || key.startsWith(titleKey))) ||
        (companyKey && key.includes(companyKey)) ||
        (locationKey && key === locationKey) ||
        (locationCity && key.includes(locationCity))
      );
    if (!isHeader) break;
    lines.shift();
    removed += 1;
  }
  return lines.join('\n').trim();
}

/**
 * Build the job object the admin form / store expects.
 * `posting` comes from validateJobDescription, `meta` from the page metadata.
 */
export function buildJobDraft({ posting = {}, meta = {}, openUrl = '', applyUrl = '' } = {}) {
  const title = tidy(posting.title || meta.title || 'Job opening').slice(0, 120);
  const company = cleanCompanyName(posting.company || meta.company, 'Company').slice(0, 80);
  const jobDetails = extractJobDetails(posting.description || '');
  const description = dropHeaderLines(
    structureJobDescription(posting.description || ''),
    title,
    company,
    meta.location || '',
  );
  const skills = inferSkills(description || posting.description || '');
  const inferredLocation = inferLocation(`${title} ${posting.description || ''} ${meta.location || ''}`, meta.location || 'India');
  // A "City:/State:" block is authoritative when the body never names the city.
  const detailPlace = ['City', 'State']
    .map((label) => jobDetails.find((item) => item.label === label)?.value || '')
    .filter(Boolean)
    .join(', ');
  const location = inferredLocation === (meta.location || 'India') && detailPlace
    ? (/india/i.test(detailPlace) ? detailPlace : `${detailPlace}, India`)
    : inferredLocation;
  const type = inferJobType(title, posting.description || '');
  const experience = inferExperience(title, posting.description || '');
  const fresherFriendly = /\bintern(ship)?\b|fresher|entry[\s-]?level|new\s+grad|graduate\s+(?:program|scheme|trainee)|final\s+year|0\s*(?:-|–|to)\s*[12]\s*years?/i
    .test(`${title} ${String(posting.description || '').slice(0, 4000)}`);
  const category = /remote/i.test(location)
    ? 'Remote'
    : (type === 'Internship' || fresherFriendly ? 'Freshers' : 'Confidential');
  const companyWebsite = /^https?:\/\//i.test(String(meta.companyWebsite || '').trim())
    ? String(meta.companyWebsite).trim()
    : '';
  const companyDomain = String(meta.companyDomain || '').trim().toLowerCase();

  return {
    title,
    company,
    companyLogoUrl: meta.logo || '',
    ...(companyWebsite ? { companyWebsite } : {}),
    ...(companyDomain ? { companyDomain } : {}),
    location,
    category,
    type,
    ...experience,
    applyLink: secureUrl(applyUrl || openUrl),
    sourceUrl: secureUrl(openUrl || applyUrl),
    requiredSkills: skills.required,
    preferredSkills: skills.preferred,
    skills: [...skills.required, ...skills.preferred],
    jobDetails,
    description,
  };
}
