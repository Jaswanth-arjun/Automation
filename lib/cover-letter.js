// Cover letter content for the Auto Apply agent.
//
// When an application form marks a cover letter as required and the candidate
// has not written one for this role, the extension asks for one here. The same
// four-paragraph structure as the dashboard generator is used, so the letter
// the agent attaches matches what the candidate sees in HAMZOOH.

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

function todayLabel(date = new Date()) {
  return `${MONTH_NAMES[date.getMonth()]} ${date.getDate()}, ${date.getFullYear()}`;
}

/** Everything the letter needs, taken from the task and the candidate profile. */
export function buildCoverLetterContext({
  jobTitle = '',
  company = '',
  jobLocation = '',
  jobDescription = '',
  profile = {},
  resumeText = '',
} = {}) {
  const candidateName = profile.fullName || 'Nelluru Jaswanth';
  const email = profile.email || 'tejanelluru14@gmail.com';
  const phone = profile.phone || '+91 9876543210';
  const location = profile.location || profile.city || 'Bengaluru, Karnataka, India';
  const skillsList = Array.isArray(profile.skills) && profile.skills.length
    ? profile.skills.slice(0, 6).join(', ')
    : 'Java, Full Stack Development, API Integration, Android Development';
  const currentExp = (Array.isArray(profile.experience) && profile.experience[0]) || {};
  return {
    jobTitle: jobTitle || '',
    company: company || '',
    jobLocation: jobLocation || '',
    jobDescription: String(jobDescription || '').slice(0, 2000),
    candidateName,
    email,
    phone,
    location,
    skillsList,
    currentExp,
    resumeText: String(resumeText || ''),
    date: todayLabel(),
  };
}

/** A free, deterministic letter. Used when the model is unavailable. */
export function fallbackCoverLetter(ctx) {
  const {
    jobTitle, company, jobLocation, candidateName, email, phone, location, skillsList, currentExp,
  } = ctx;
  const companyName = company || 'your company';
  const letter = {
    applicantName: candidateName,
    applicantAddress: location,
    applicantEmail: email,
    applicantPhone: phone,
    date: ctx.date,
    hiringManager: 'Hiring Manager',
    companyName: company || 'Company Name',
    companyAddress: jobLocation || 'Bengaluru, Karnataka, India',
    salutation: 'Dear Hiring Manager,',
    paragraphs: [
      `I am writing to express my interest in the ${jobTitle || 'position'} role at ${companyName}. With a strong background in ${skillsList}, I am eager to bring my skills and passion to your team. The opportunity to contribute to ${companyName}'s mission and engineering initiatives excites me, as I believe my expertise in software development and system architecture aligns well with your goals.`,
      `Throughout my career and academic journey, I have developed strong problem-solving capabilities and built production-ready applications. At ${currentExp.company || 'Model Career Centre - APSSDC'}, I successfully contributed as a ${currentExp.title || 'Java Full Stack Developer Intern'}, demonstrating my ability to build modular APIs, integrate scalable backends, and optimize workflow efficiency. My experience in cloud platforms and application development has equipped me with the necessary skills to make a meaningful impact at ${companyName}.`,
      'Beyond my technical skills, I am a strong collaborator and proactive problem-solver. I thrive in fast-paced environments and am always eager to learn and adapt to modern development workflows. I am confident that my experience, technical curiosity, and enthusiasm would make me a valuable addition to your team.',
      `I would welcome the opportunity to discuss how my qualifications align with the needs of ${companyName}. Thank you for your time and consideration. I look forward to hearing from you.`,
    ],
    signOff: 'Best Regards,',
    fullText: '',
  };
  return withFullText(letter, ctx);
}

/** One plain-text version of the letter, used for the PDF and any text box. */
export function withFullText(letter, ctx = {}) {
  if (!letter) return letter;
  const name = letter.applicantName || ctx.candidateName || '';
  const lines = [
    'Cover Letter\n',
    name,
    letter.applicantAddress || ctx.location || '',
    `${letter.applicantEmail || ctx.email || ''}${letter.applicantPhone ? ` | ${letter.applicantPhone}` : ''}`,
    letter.date || ctx.date || '',
    `\n${letter.hiringManager || 'Hiring Manager'}`,
    letter.companyName || ctx.company || '',
    letter.companyAddress || ctx.jobLocation || '',
    `\n${letter.salutation || 'Dear Hiring Manager,'}\n`,
    ...(Array.isArray(letter.paragraphs) ? letter.paragraphs.map((p) => `${p}\n`) : []),
    letter.signOff || 'Best Regards,',
    name,
  ];
  letter.fullText = lines.filter((line) => line != null && line !== '').join('\n');
  return letter;
}

/** Prompt for the model. Same structure the dashboard generator asks for. */
export function coverLetterPrompt(ctx) {
  const { jobTitle, company, jobLocation, candidateName, email, phone, location, skillsList, currentExp, resumeText, jobDescription, date } = ctx;
  return `You are an expert career consultant. Generate a tailored 1-page professional cover letter strictly following this 4-paragraph structure matching the standard Shine cover letter template:
Applicant: ${candidateName}, Location: ${location}, Email: ${email}, Phone: ${phone}
Job: ${jobTitle || 'Role'} at ${company || 'Company'} (${jobLocation || 'Not stated'})
Candidate Skills: ${skillsList}
Candidate Experience: ${currentExp.title || ''} at ${currentExp.company || ''}
Resume Summary: ${String(resumeText || '').slice(0, 1000)}
Job description excerpt: ${jobDescription || 'Not provided'}

Structure requirements:
- Paragraph 1: Express interest in ${jobTitle || 'the role'} at ${company || 'the company'}, mention relevant skills (${skillsList}), and alignment with company goals.
- Paragraph 2: Highlight achievements and specific experience from ${currentExp.company || 'recent projects'}, demonstrating competencies for ${jobTitle || 'the role'}.
- Paragraph 3: Highlight collaboration, problem-solving, rapid learning, and fast-paced adaptability.
- Paragraph 4: Enthusiastic closing welcoming an interview and thanking the hiring manager.

Return ONLY a valid JSON object matching this schema:
{
  "applicantName": "${candidateName}",
  "applicantAddress": "${location}",
  "applicantEmail": "${email}",
  "applicantPhone": "${phone}",
  "date": "${date}",
  "hiringManager": "Hiring Manager",
  "companyName": "${company}",
  "companyAddress": "${jobLocation || 'Corporate Office'}",
  "salutation": "Dear Hiring Manager,",
  "paragraphs": [
    "paragraph 1 text",
    "paragraph 2 text",
    "paragraph 3 text",
    "paragraph 4 text"
  ],
  "signOff": "Best Regards,"
}`;
}
