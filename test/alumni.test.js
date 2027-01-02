import test from 'node:test';
import assert from 'node:assert/strict';

import {
  primaryCollege,
  matchesCollege,
  matchesCompany,
  schoolSlugCandidates,
  parseSchoolIdFromHtml,
  buildAlumniSearchUrls,
  buildAlumniNote,
  alumniNoteMentionsCollege,
  MAX_LINKEDIN_NOTE_LENGTH,
} from '../lib/alumni.js';

const SVCE = 'Sri Venkateswara College of Engineering';

test('primaryCollege reads the saved profile education list and legacy fields', () => {
  const fromList = primaryCollege({
    fullName: 'Asha Rao',
    batch: '2027',
    education: [{ institution: SVCE, degree: 'B.E.', branch: 'CSE', graduationYear: '2027' }],
  });
  assert.equal(fromList.name, SVCE);
  assert.equal(fromList.branch, 'CSE');
  assert.equal(fromList.year, '2027');

  const legacy = primaryCollege({ college: 'Anna University', year: '2026', department: 'IT' });
  assert.equal(legacy.name, 'Anna University');
  assert.equal(legacy.year, '2026');
  assert.equal(legacy.branch, 'IT');

  assert.equal(primaryCollege({ fullName: 'No College' }).name, '');
});

test('college name cleaning drops a saved address and CGPA from search and notes', () => {
  const raw = 'N.B.K.R. Institute of Science and Technology, Tirupati CGPA: 7.5/10';
  const college = primaryCollege({
    education: [{ institution: raw, degree: 'B.Tech', branch: 'CSE', graduationYear: '2027' }],
  });
  assert.equal(college.name, 'N.B.K.R. Institute of Science and Technology');

  const urls = buildAlumniSearchUrls({ companyName: 'KLA', collegeName: raw, companyId: '12345' });
  assert.ok(urls.length);
  for (const item of urls) {
    const keywords = new URL(item.url).searchParams.get('keywords') || '';
    assert.doesNotMatch(keywords, /cgpa|tirupati|7\.5/i, `clean keywords in ${item.source}`);
  }
  const keywordUrl = urls.find((item) => item.source === 'company+college-keyword');
  assert.match(new URL(keywordUrl.url).searchParams.get('keywords'), /N\.B\.K\.R\. Institute of Science and Technology/);

  const note = buildAlumniNote({
    name: 'Ravi Kumar',
    collegeName: raw,
    senderName: 'Asha Rao',
    senderField: 'CSE',
    senderYear: '2027',
    role: 'Software Engineer Intern',
    company: 'KLA',
  });
  assert.doesNotMatch(note, /cgpa|tirupati|7\.5/i);
  assert.match(note, /N\.B\.K\.R\. Institute of Science and Technology/);
  assert.equal(matchesCollege('N.B.K.R. Institute of Science and Technology, Tirupati', raw), true);
  assert.equal(primaryCollege({ college: 'Sri Venkateswara College of Engineering - 85%' }).name, 'Sri Venkateswara College of Engineering');
});

test('matchesCollege confirms the real college, acronym and rejects a different college', () => {
  assert.equal(matchesCollege('Sri Venkateswara College of Engineering, Chennai', SVCE), true);
  assert.equal(matchesCollege('B.E. at SVCE · 2023 - 2027', SVCE), true);
  assert.equal(matchesCollege('Anna University, Guindy', SVCE), false);
  assert.equal(matchesCollege('Government Engineering College, Thrissur', SVCE), false);
  assert.equal(matchesCollege('', SVCE), false);
  assert.equal(matchesCollege('some text', ''), false);
});

test('matchesCompany checks the target employer in profile experience text', () => {
  assert.equal(matchesCompany('Harman International · Software Engineer · Present', 'Harman'), true);
  assert.equal(matchesCompany('HARMAN (A Samsung company)', 'Harman International'), true);
  assert.equal(matchesCompany('Google · Software Engineer · Present', 'Harman'), false);
});

test('school slug candidates cover the full name, acronym and college-word variant', () => {
  const slugs = schoolSlugCandidates(SVCE);
  assert.ok(slugs.includes('sri-venkateswara-college-of-engineering'));
  assert.ok(slugs.includes('svce'));
  assert.ok(slugs.includes('sri-venkateswara-of-engineering'));
  assert.deepEqual(schoolSlugCandidates(''), []);
});

test('parseSchoolIdFromHtml reads the school id from school and organization URNs', () => {
  assert.equal(parseSchoolIdFromHtml('<code>urn:li:fsd_school:1503</code>'), '1503');
  assert.equal(parseSchoolIdFromHtml('<code>urn:li:school:1504</code>'), '1504');
  assert.equal(parseSchoolIdFromHtml('{"trackingUrn":"urn:li:school:1505"}'), '1505');
  assert.equal(parseSchoolIdFromHtml('{"entityUrn":"urn:li:fsd_company:2151499"}'), '2151499');
  assert.equal(parseSchoolIdFromHtml('"schoolId":"998877"'), '998877');
  assert.equal(parseSchoolIdFromHtml('no identifiers here'), '');
});

test('matchesCollege handles NBKR/NBKRIST formatting variants and rejects similar wrong colleges', () => {
  const nbkr = 'N.B.K.R. Institute of Science and Technology, Tirupati';
  assert.equal(matchesCollege('N.B.K.R. Institute of Science and Technology, Tirupati', nbkr), true);
  assert.equal(matchesCollege('NBKR Institute of Science and Technology', nbkr), true);
  assert.equal(matchesCollege('NBKR', nbkr), true);
  assert.equal(matchesCollege('NBKRIST', nbkr), true);
  assert.equal(matchesCollege('B.Tech, NBKR Institute of Science & Technology', nbkr), true);
  assert.equal(matchesCollege('NBKR Institute of Science and Technology - Autonomous', nbkr), true);
  assert.equal(matchesCollege('Sri Venkateswara Institute of Science and Technology', nbkr), false);
  assert.equal(matchesCollege('Anna University', nbkr), false);
  assert.equal(matchesCollege('NBKR Engineering College', nbkr), false, 'institute must not match college');
  assert.equal(matchesCollege('', nbkr), false);

  // University vs engineering college sharing the same place name must not match.
  assert.equal(matchesCollege('Sri Venkateswara University', SVCE), false);
  assert.equal(matchesCollege('Sri Venkateswara College of Engineering and Technology', SVCE), true);
  assert.equal(matchesCollege('SVCE, Sriperumbudur', SVCE), true);
  assert.equal(matchesCollege('Engineering College', SVCE), false);

  const svec = 'Sree Vidyanikethan Engineering College';
  assert.equal(matchesCollege('Sree Vidyanikethan Engineering College, Tirupati', svec), true);
  assert.equal(matchesCollege('SVEC', svec), true);
  assert.equal(matchesCollege('Sree Vidyanikethan Institute of Technology', svec), false);
});

test('alumni search URLs use the direct company keyword + current company + school filter', () => {
  const urls = buildAlumniSearchUrls({
    companyName: 'Harman',
    collegeName: SVCE,
    companyId: '12345',
    schoolId: '67890',
  });
  assert.equal(urls.length, 1, 'one direct filter search, no slow keyword variants');
  assert.equal(urls[0].source, 'company+school-keyword');
  assert.equal(urls[0].companyFacetApplied, true);
  assert.equal(urls[0].schoolFacetApplied, true);
  const first = new URL(urls[0].url);
  assert.equal(first.searchParams.get('keywords'), 'Harman');
  assert.equal(first.searchParams.get('origin'), 'FACETED_SEARCH');
  assert.equal(first.searchParams.get('currentCompany'), '["12345"]');
  assert.equal(first.searchParams.get('schoolFilter'), '["67890"]');
  assert.equal(first.searchParams.get('pastCompany'), null);

  const noSchool = buildAlumniSearchUrls({ companyName: 'Harman', collegeName: SVCE, companyId: '12345' });
  assert.equal(noSchool[0].source, 'company+college-keyword');
  assert.equal(noSchool[0].schoolFacetApplied, false);
  assert.equal(noSchool[0].companyFacetApplied, true);
  assert.equal(noSchool.some((item) => item.source === 'keyword'), false, 'no global keyword search when the company is confirmed');
  assert.ok(noSchool.every((item) => item.companyFacetApplied));

  const noCompany = buildAlumniSearchUrls({ companyName: 'Harman', collegeName: SVCE });
  assert.ok(noCompany.some((item) => item.source === 'keyword'));
});

test('alumni search can also use LinkedIn Past company facet for former employees', () => {
  const urls = buildAlumniSearchUrls({
    companyName: 'KLA',
    collegeName: SVCE,
    companyId: '12345',
    schoolId: '67890',
    includePastCompany: true,
  });
  assert.equal(urls[0].source, 'company+school-keyword');
  assert.equal(urls[1].source, 'past-company+school-keyword');
  assert.equal(urls.length, 2, 'current company first, then past company, nothing else');
  const past = urls[1];
  assert.equal(past.pastCompanyFacetApplied, true);
  assert.equal(past.companyFacetApplied, false);
  const params = new URL(past.url).searchParams;
  assert.equal(params.get('keywords'), 'KLA');
  assert.equal(params.get('pastCompany'), '["12345"]');
  assert.equal(params.get('schoolFilter'), '["67890"]');
  assert.equal(params.get('currentCompany'), null);
});

test('buildAlumniNote writes a personalised same-college note within LinkedIn free note limit', () => {
  assert.equal(MAX_LINKEDIN_NOTE_LENGTH, 200);
  const note = buildAlumniNote({
    name: 'Ravi Kumar',
    collegeName: SVCE,
    senderName: 'Asha Rao',
    senderField: 'CSE',
    senderYear: '2027',
    role: 'Software Engineer',
    company: 'Harman International',
  });
  assert.ok(note.length <= MAX_LINKEDIN_NOTE_LENGTH, `note length ${note.length}`);
  assert.match(note, /^Hi Ravi,/);
  assert.match(note, /Asha Rao/);
  assert.match(note, /2027 CSE/);
  assert.match(note, /Sri Venkateswara College of Engineering/);
  assert.match(note, /also from/);
  assert.match(note, /fellow alumnus/i);
  assert.match(note, /Software Engineer/);
  assert.match(note, /Harman International/);
  assert.equal(alumniNoteMentionsCollege(note, SVCE), true);
  assert.equal(/\[|\{/.test(note), false, 'no placeholders');

  const longNote = buildAlumniNote({
    name: 'Ravi Kumar',
    collegeName: 'Sri Venkateswara College of Engineering and Technology, Chennai Campus',
    senderName: 'Asha Rao',
    senderField: 'Computer Science and Engineering',
    senderYear: '2027',
    role: 'Senior Software Development Engineer Intern',
    company: 'Harman International Industries Incorporated',
  });
  assert.ok(longNote.length <= MAX_LINKEDIN_NOTE_LENGTH, `long note length ${longNote.length}`);
  assert.match(longNote, /[.!]$/);
  assert.match(longNote, /also from/);
  assert.doesNotMatch(longNote, /[\u2014\u2013]/i, 'no em/en dash mojibake');
  assert.equal(alumniNoteMentionsCollege(longNote, 'Sri Venkateswara College of Engineering and Technology, Chennai Campus'), true);
  assert.equal(alumniNoteMentionsCollege(
    "Hi Ravi, I'm Asha Rao, also from N.B.K.R. Institute of Science and Technology. Applying for the Software Engineer role at Harman. Thank you!",
    'N.B.K.R. Institute of Science and Technology, Tirupati',
  ), true);
  assert.equal(alumniNoteMentionsCollege('Hi Ravi, applying for the Software Engineer role at Harman. Thank you!', SVCE), false);

  const bare = buildAlumniNote({
    name: 'Ravi Kumar',
    collegeName: 'N.B.K.R. Institute of Science and Technology, Tirupati',
    senderName: 'Asha Rao',
    role: 'Software Engineer',
    company: 'Harman',
  });
  assert.ok(bare.length <= MAX_LINKEDIN_NOTE_LENGTH);
  assert.match(bare, /also from N\.B\.K\.R\. Institute of Science and Technology\./);
  assert.equal(alumniNoteMentionsCollege(bare, 'N.B.K.R. Institute of Science and Technology'), true);

  // Exact alumni from the failing screenshot: name, sender, year and college
  // must all survive inside the 200-char free-account field limit.
  const screenshotNote = buildAlumniNote({
    name: 'Sravan Kumar Doniparthi',
    collegeName: 'N.B.K.R. Institute of Science and Technology',
    senderName: 'NELLURU JASWANTH',
    senderYear: '2027',
    role: 'Software Engineer',
    company: 'Genpact',
  });
  assert.ok(screenshotNote.length <= MAX_LINKEDIN_NOTE_LENGTH, `screenshot note length ${screenshotNote.length}`);
  assert.match(screenshotNote, /^Hi Sravan,/);
  assert.match(screenshotNote, /NELLURU JASWANTH/);
  assert.match(screenshotNote, /also from N\.B\.K\.R\. Institute of Science and Technology/);
  assert.match(screenshotNote, /Software Engineer/);
  assert.match(screenshotNote, /Genpact/);

  // Full registered company name + branch/year from the same failing run must
  // still fit inside the 200-char free-account limit for both alumni.
  for (const alumniName of ['Sravan Kumar Doniparthi', 'Nischala Nandam']) {
    const fullNote = buildAlumniNote({
      name: alumniName,
      collegeName: 'N.B.K.R. Institute of Science and Technology',
      senderName: 'NELLURU JASWANTH',
      senderField: 'CSE',
      senderYear: '2027',
      role: 'Software Engineer',
      company: 'Genpact India Pvt. Ltd.',
    });
    assert.ok(fullNote.length <= MAX_LINKEDIN_NOTE_LENGTH, `${alumniName} note length ${fullNote.length}`);
    assert.match(fullNote, /^Hi (Sravan|Nischala),/);
    assert.match(fullNote, /NELLURU JASWANTH/);
    assert.match(fullNote, /2027 CSE/);
    assert.match(fullNote, /also from N\.B\.K\.R\. Institute of Science and Technology/);
    assert.match(fullNote, /Software Engineer/);
    assert.match(fullNote, /Genpact India Pvt\. Ltd\./);
    assert.equal(alumniNoteMentionsCollege(fullNote, 'N.B.K.R. Institute of Science and Technology'), true);
  }
});
