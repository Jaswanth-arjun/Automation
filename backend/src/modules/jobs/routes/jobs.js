/**
 * Jobs API routes: posting CRUD, link import, company logo lookup and official
 * LinkedIn company discovery.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import multer from 'multer';
import { readJobs, writeJobs, normalizeJobLinkKey } from '../services/jobs-store.js';
import { fetchJobText, publicJobUrl } from '../services/job-page.js';
import { buildJobDraft, isSingleJobPosting } from '../../../shared/services/job-import.js';
import { resolveCompanyLogo } from '../../../shared/services/company-logo-resolver.js';
import { discoverOfficialLinkedInCompany, setManualLinkedInCompanyOverride } from '../../../shared/services/company-linkedin-discovery.js';
import { linkedInLinkProblem, normalizeLinkedInJobUrl } from '../../linkedin-automation/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../../../../..');
const uploadsDir = path.join(ROOT_DIR, 'uploads');

// ─── Multer for logo uploads ───
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

const LOGO_EXT = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

const logoStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadsDir),
  filename: (req, file, cb) => {
    const ext = LOGO_EXT[String(file.mimetype || '').toLowerCase()] || '.png';
    cb(null, `logo-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext}`);
  },
});
const uploadLogo = multer({
  storage: logoStorage,
  limits: { fileSize: 5 * 1024 * 1024 },
  // Anything else could be served back from /uploads as an executable type
  // (an .html or .svg upload would be stored XSS on this origin).
  fileFilter: (req, file, cb) => {
    const ok = Boolean(LOGO_EXT[String(file.mimetype || '').toLowerCase()]);
    cb(ok ? null : Object.assign(new Error('Upload a PNG, JPG, WebP or GIF image.'), { status: 400 }), ok);
  },
});



export function registerJobsRoutes(app) {
// ─── Job Posting API ───
// Jobs are stored in data/jobs.json through the jobs-store service so the admin
// API, automatic fresher-job importer and daily digest all read the same file.
app.get('/api/jobs', (req, res) => {
  res.json(readJobs());
});

app.post('/api/jobs/upload-logo', uploadLogo.single('logo'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No logo file uploaded.' });
  res.json({ path: `/uploads/${req.file.filename}` });
});

// Resolve a working company logo for any job card whose logo URLs fail. The
// answer is cached, and a resolved logo also repairs the stored job record so
// the same lookup does not run again.
app.get('/api/company-logo', async (req, res) => {
  const company = String(req.query.company || '').slice(0, 120);
  const website = String(req.query.website || '').slice(0, 300);
  const logo = String(req.query.logo || '').slice(0, 600);
  const applyLink = String(req.query.applyLink || '').slice(0, 600);
  const jobId = String(req.query.jobId || '').slice(0, 120);
  try {
    const resolved = await resolveCompanyLogo({ company, website, logo, applyLink });
    if (resolved?.logo && jobId) {
      try {
        const jobs = readJobs();
        const job = jobs.find((item) => String(item?.id) === jobId);
        if (job && job.logo !== resolved.logo) {
          job.logo = resolved.logo;
          writeJobs(jobs);
        }
      } catch { /* the logo still renders even if the saved record is read-only */ }
    }
    res.json(resolved || { domain: '', logo: '', sources: [] });
  } catch {
    res.json({ domain: '', logo: '', sources: [] });
  }
});

// Discover and verify a company's official LinkedIn page from a job URL.
app.post('/api/company/discover-linkedin', async (req, res) => {
  try {
    const body = req.body || {};
    const jobUrl = String(body.jobUrl || body.job_url || '').trim().slice(0, 1000);
    const companyName = String(body.companyName || body.company_name || body.company || '').trim().slice(0, 120);
    const companyWebsite = String(body.companyWebsite || body.company_website || body.website || '').trim().slice(0, 400);
    if (!jobUrl && !companyName && !companyWebsite) {
      return res.status(400).json({ error: 'Provide jobUrl, companyName, or companyWebsite.' });
    }
    const result = await discoverOfficialLinkedInCompany({
      jobUrl,
      companyName,
      companyWebsite,
      description: String(body.description || '').slice(0, 4000),
      industry: String(body.industry || '').slice(0, 160),
      useCache: body.useCache !== false,
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err?.message || 'LinkedIn company discovery failed.' });
  }
});

// Save a manual correction when automated LinkedIn verification fails.
app.put('/api/company/discover-linkedin', (req, res) => {
  try {
    const body = req.body || {};
    const saved = setManualLinkedInCompanyOverride({
      companyName: String(body.companyName || body.company_name || body.company || '').trim().slice(0, 120),
      companyWebsite: String(body.companyWebsite || body.company_website || body.website || '').trim().slice(0, 400),
      jobUrl: String(body.jobUrl || body.job_url || '').trim().slice(0, 1000),
      linkedinCompanyUrl: String(body.linkedinCompanyUrl || body.linkedin_company_url || '').trim().slice(0, 400),
      notes: String(body.notes || '').trim().slice(0, 200),
    });
    res.json(saved);
  } catch (err) {
    res.status(400).json({ error: err?.message || 'Could not save manual LinkedIn company override.' });
  }
});

// Read a public job link and return a ready-to-review listing for the admin panel.
app.post('/api/jobs/import', async (req, res) => {
  const jobUrl = publicJobUrl(req.body?.url);
  if (!jobUrl) {
    return res.status(400).json({ error: 'Enter the complete public job link, starting with https://' });
  }
  // A LinkedIn job link carries the posting's numeric ID at the end of its
  // slug. `/jobs/view/` on its own is LinkedIn's jobs home, so reading it finds
  // a search page and used to be reported as a confusing "careers listing".
  const linkProblem = linkedInLinkProblem(jobUrl.toString());
  if (linkProblem) {
    return res.status(422).json({ error: linkProblem });
  }
  // Tracking params change per visit; drop them so the same posting is read and
  // recognised as the same job.
  const targetUrl = normalizeLinkedInJobUrl(jobUrl.toString());
  try {
    const fetched = await fetchJobText(targetUrl);
    const draft = buildJobDraft({
      // Use the line-preserving page text so the description can be formatted.
      posting: { ...fetched.posting, description: fetched.rawText || fetched.posting?.description || '' },
      meta: fetched.meta,
      openUrl: fetched.openUrl,
      applyUrl: fetched.applyUrl,
    });
    if (!draft.description) {
      return res.status(422).json({ error: 'The description on that page could not be read. Paste it manually instead.' });
    }
    const titleText = draft.title.trim();
    if (!isSingleJobPosting({
      title: titleText,
      sourceTitle: fetched.meta?.title || '',
      description: draft.description,
      url: targetUrl,
    })) {
      return res.status(422).json({
        error: 'That link opened a careers listing rather than a single job. Open the job and copy its own address (the one with the job title).',
      });
    }
    try {
      const resolved = await resolveCompanyLogo({
        company: draft.company,
        logo: draft.companyLogoUrl || '',
        applyLink: draft.applyLink || draft.sourceUrl || '',
      });
      if (resolved?.logo) draft.companyLogoUrl = resolved.logo;
    } catch { /* keep the logo read from the page */ }
    res.json({ job: draft, sourceUrl: targetUrl, fetchedAt: new Date().toISOString() });
  } catch (err) {
    res.status(422).json({ error: err.message || 'That job link could not be read.' });
  }
});

// The metadata block of a posting ("Job ID", "City", "Posted on" …), shown on
// the job page as structured facts instead of loose text in the description.
function cleanJobDetails(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => ({
      label: String(item?.label || '').trim().slice(0, 40),
      value: String(item?.value || '').trim().slice(0, 160),
    }))
    .filter((item) => item.label && item.value)
    .slice(0, 10);
}

function cleanOwner(value) {
  if (!value || typeof value !== 'object') return null;
  const id = String(value.id || '').trim();
  const email = String(value.email || '').trim();
  const name = String(value.name || value.displayName || '').trim();
  if (!id && !email) return null;
  return { id, email, name };
}

app.put('/api/jobs/:id', (req, res) => {
  const jobs = readJobs();
  const id = decodeURIComponent(req.params.id || '').trim();
  const idx = jobs.findIndex((job) => String(job.id) === id);
  if (idx === -1) return res.status(404).json({ error: 'Job not found.' });

  const { logo, role, company, companyWebsite, companyDomain, filters, mustHaveSkills, goodToHaveSkills, applyLink, description, sourceUrl, jobDetails, postedBy } = req.body || {};
  const job = jobs[idx];
  jobs[idx] = {
    ...job,
    ...(logo !== undefined ? { logo: logo || '' } : {}),
    ...(role ? { role } : {}),
    ...(company ? { company } : {}),
    ...(companyWebsite !== undefined ? { companyWebsite: String(companyWebsite || '').trim() } : {}),
    ...(companyDomain !== undefined ? { companyDomain: String(companyDomain || '').trim().toLowerCase() } : {}),
    ...(filters ? { filters } : {}),
    ...(Array.isArray(mustHaveSkills) ? { mustHaveSkills } : {}),
    ...(Array.isArray(goodToHaveSkills) ? { goodToHaveSkills } : {}),
    ...(applyLink ? { applyLink } : {}),
    ...(description ? { description } : {}),
    ...(Array.isArray(jobDetails) ? { jobDetails: cleanJobDetails(jobDetails) } : {}),
    ...(sourceUrl !== undefined ? { sourceUrl: String(sourceUrl || '') } : {}),
    ...(cleanOwner(postedBy) ? { postedBy: cleanOwner(postedBy) } : {}),
    updatedAt: new Date().toISOString(),
  };
  writeJobs(jobs);
  res.json({ message: 'Job updated successfully!', job: jobs[idx] });
});

app.post('/api/jobs', (req, res) => {
  const { logo, role, company, companyWebsite, companyDomain, filters, mustHaveSkills, goodToHaveSkills, applyLink, description, sourceUrl, jobDetails, postedBy } = req.body || {};
  if (!role || !company || !applyLink || !description) {
    return res.status(400).json({ error: 'role, company, applyLink, and description are required.' });
  }

  // Duplicate guard: the same link, or the same role+company pair, must never
  // create a second posting. The existing job is returned so the caller can
  // reuse its id instead of posting again.
  const jobs = readJobs();
  const incomingLinks = [normalizeJobLinkKey(applyLink), normalizeJobLinkKey(sourceUrl)].filter(Boolean);
  const roleKey = String(role).toLowerCase().trim();
  const companyKey = String(company).toLowerCase().trim();
  const existing = jobs.find((job) => {
    const jobLinks = [job.applyLink, job.sourceUrl].filter(Boolean).map(normalizeJobLinkKey);
    if (incomingLinks.length && jobLinks.some((link) => incomingLinks.includes(link))) return true;
    return String(job.role || job.title || '').toLowerCase().trim() === roleKey
      && String(job.company || '').toLowerCase().trim() === companyKey;
  });
  if (existing) {
    return res.json({ message: 'This job is already posted — reusing the existing listing.', existing: true, job: existing });
  }

  const job = {
    id: crypto.randomUUID(),
    logo: logo || '',
    role,
    company,
    filters: filters || {},
    mustHaveSkills: Array.isArray(mustHaveSkills) ? mustHaveSkills : [],
    goodToHaveSkills: Array.isArray(goodToHaveSkills) ? goodToHaveSkills : [],
    applyLink,
    description,
    jobDetails: cleanJobDetails(jobDetails),
    ...(sourceUrl ? { sourceUrl: String(sourceUrl) } : {}),
    ...(companyWebsite ? { companyWebsite: String(companyWebsite).trim() } : {}),
    ...(companyDomain ? { companyDomain: String(companyDomain).trim().toLowerCase() } : {}),
    ...(cleanOwner(postedBy) ? { postedBy: cleanOwner(postedBy) } : {}),
    postedAt: new Date().toISOString(),
  };

  jobs.push(job);
  writeJobs(jobs);

  res.json({ message: 'Job posted successfully!', job });
});

app.delete('/api/jobs/:id', (req, res) => {
  const jobs = readJobs();
  const rawTarget = decodeURIComponent(req.params.id || '').trim();

  let idx = jobs.findIndex(j => String(j.id).trim() === rawTarget);

  if (idx === -1) {
    idx = jobs.findIndex(j => String(j.id).toLowerCase() === rawTarget.toLowerCase());
  }

  if (idx === -1) {
    idx = jobs.findIndex(j => {
      const key = `${(j.role || j.title || '').toLowerCase().trim()}-${(j.company || '').toLowerCase().trim()}`;
      return key === rawTarget.toLowerCase() || (j.role || j.title || '').toLowerCase().trim() === rawTarget.toLowerCase();
    });
  }

  if (idx === -1) return res.status(404).json({ error: 'Job not found.' });

  // Delete logo file if exists
  const job = jobs[idx];
  if (job.logo && job.logo.startsWith('/uploads/')) {
    // Resolve and confine deletion to the uploads folder; a crafted logo path
    // like "/uploads/../../data/file" must never delete arbitrary files.
    const uploadsRoot = path.resolve(ROOT_DIR, 'uploads') + path.sep;
    const logoFilePath = path.resolve(ROOT_DIR, '.' + job.logo);
    if (logoFilePath.startsWith(uploadsRoot) && fs.existsSync(logoFilePath)) {
      try { fs.unlinkSync(logoFilePath); } catch { }
    }
  }

  jobs.splice(idx, 1);
  writeJobs(jobs);
  res.json({ success: true, message: 'Job deleted.', deletedId: job.id });
});


}
