/**
 * Resume, cover-letter, tailoring and ATS API routes.
 */
import crypto from 'crypto';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import puppeteer from 'puppeteer-core';
import { getSystemChromePath } from '../../../shared/services/chrome-path.js';
import { getTaskExtensionState, getTask } from '../../applications/services/application-tasks.js';
import { executeModel, roleForTask, parseModelJson as parseAiJson } from '../../ai/services/model-router.js';
import { askModel, refundAiAction, aiErrorDetails } from '../../ai/index.js';
import { aiTierStorage } from '../../../shared/services/request-context.js';
import { guardFeature, refundFeature, resolveUser } from '../../billing/services/entitlements.js';
import { FEATURE_KEYS } from '../../billing/services/plans.js';
import { startBackgroundJob, getBackgroundJob, updateBackgroundJob } from '../../jobs/services/feed/background-jobs.js';
import { renderCoverLetterPdf } from '../services/cover-letter-pdf.js';
import { buildCoverLetterContext, coverLetterPrompt, fallbackCoverLetter, withFullText } from '../services/cover-letter.js';
import { calculateAtsScore, analyzeJobRequirements } from '../../../../../landing-page/src/lib/atsScore.js';
import { hashKey } from '../../../shared/services/job-cache.js';
import { runResumeTailoring, mergeJobKeywords, readTailorReportStore } from '../services/tailoring.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../../../../..');
const RESUME_DIR = path.join(ROOT_DIR, 'data', 'resumes');


function resolveResumeFile(filename) {
  const requested = String(filename || '');
  const base = path.basename(requested);
  if (!base || base !== requested || !/\.pdf$/i.test(base)) return '';
  const full = path.join(RESUME_DIR, base);
  // `base` is already a bare filename, so this stays inside data/resumes.
  try {
    if (!fs.existsSync(full)) return '';
  } catch {
    return '';
  }
  return full;
}



export function registerResumeRoutes(app) {
  // Turn the edited HTML resume into a real PDF. This is separate from the
  // original structured PDF renderer because the editor may contain newly-added
  // anchor tags (LinkedIn/GitHub/certificate links) that must remain clickable.
  app.post('/api/resume/render-edited-pdf', async (req, res) => {
    let browser;
    try {
      const html = String(req.body?.html || '')
        .replace(/<(?:script|iframe|object|embed|applet)[\s\S]*?<\/(?:script|iframe|object|embed|applet)>/gi, '')
        .replace(/<(?:script|iframe|object|embed|applet|meta)[^>]*\/?>/gi, '');
      if (!html.trim()) return res.status(400).json({ error: 'Edited resume content is empty.' });
      const executablePath = getSystemChromePath();
      if (!executablePath) return res.status(503).json({ error: 'Chrome browser is required to create the edited PDF.' });

      browser = await puppeteer.launch({ headless: true, executablePath, args: ['--no-sandbox', '--disable-setuid-sandbox'] });
      const page = await browser.newPage();
      await page.setContent(`<!doctype html><html><head><meta charset="utf-8"><style>
        @page { size: A4; margin: 0; }
        * { box-sizing: border-box; }
        html, body { margin: 0; padding: 0; background: #fff; color: #111; }
        /* Chromium lays out an A4 page in CSS pixels (~794px wide). The editor
           HTML used PDF points (595px), which made edited downloads render at
           roughly 75% size with oversized margins. Use the whole printable A4
           width and point-sized typography, matching the PDFKit renderer. */
        body { font-family: "Times New Roman", Times, serif; font-size: 10pt; line-height: 1.18; }
        .resume-page { width: 100%; min-height: 100%; padding: 8.6pt 28.8pt 8pt; margin: 0; }
        .resume-page.modern { --u: 1pt; }
        .resume-page header { text-align: center; border: 0; padding: 0; margin: 0; }
        .resume-page h1 { font-size: 16.5pt; line-height: 1; margin: 0 0 3pt; text-transform: uppercase; }
        .resume-page h2 { font-size: 10.5pt; line-height: 1; border-bottom: 1px solid #222; padding: 0 0 2pt; margin: 3.2pt 0 2pt; }
        .resume-page p { font-size: 10pt; line-height: 1.18; margin: 0 0 1pt; }
        .resume-page article { margin: 0 0 2px; }
        .resume-page .entry-title { display: flex; justify-content: space-between; gap: 10px; line-height: 1.1; }
        .resume-page .skill-row { display: grid; grid-template-columns: 140pt 1fr; gap: 0; margin: 0; line-height: 1.12; }
        .resume-page a { color: #1649d8; text-decoration: none; }
        .resume-page i { font-weight: normal; }
      </style></head><body>${html}</body></html>`, { waitUntil: 'networkidle0' });
      await page.evaluate(() => document.fonts?.ready);
      const pdf = await page.pdf({ format: 'A4', printBackground: true, preferCSSPageSize: true, margin: { top: 0, right: 0, bottom: 0, left: 0 } });
      res.json({ pdfBase64: Buffer.from(pdf).toString('base64') });
    } catch (error) {
      console.error('Edited PDF render failed:', error);
      res.status(500).json({ error: error.message || 'Could not create the edited PDF.' });
    } finally {
      if (browser) await browser.close().catch(() => {});
    }
  });


  app.post('/api/cover-letter/generate', async (req, res) => {
    // Cover letters share the tailoring allowance: Free 5/mo, Pro 50/mo.
    if (!guardFeature(req, res, FEATURE_KEYS.RESUME_TAILOR)) return;
    try {
      const { jobTitle = '', company = '', jobLocation = '', jobDescription = '', profile = {}, resumeText = '' } = req.body || {};
      const candidateName = profile.fullName || 'Nelluru Jaswanth';
      const email = profile.email || 'tejanelluru14@gmail.com';
      const phone = profile.phone || '+91 9876543210';
      const location = profile.location || profile.city || 'Bengaluru, Karnataka, India';
      const today = new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
      const skillsList = Array.isArray(profile.skills) ? profile.skills.slice(0, 6).join(', ') : 'Java, Full Stack Development, API Integration, Android Development';
      const currentExp = profile.experience?.[0] || {};
      const previousExp = profile.experience?.[1] || currentExp;

      const fallbackCoverLetter = {
        applicantName: candidateName,
        applicantAddress: location,
        applicantEmail: email,
        applicantPhone: phone,
        date: today,
        hiringManager: "Hiring Manager",
        companyName: company || 'Company Name',
        companyAddress: jobLocation || 'Bengaluru, Karnataka, India',
        salutation: 'Dear Hiring Manager,',
        paragraphs: [
          `I am writing to express my interest in the ${jobTitle || 'position'} role at ${company || 'your company'}. With a strong background in ${skillsList}, I am eager to bring my skills and passion to your team. The opportunity to contribute to ${company || 'your company'}'s specific mission and engineering initiatives excites me, as I believe my expertise in software development and system architecture aligns well with your goals.`,
          `Throughout my career and academic journey, I have developed strong problem-solving capabilities and built production-ready applications. At ${currentExp.company || 'Model Career Centre - APSSDC'}, I successfully contributed as a ${currentExp.title || 'Java Full Stack Developer Intern'}, demonstrating my ability to build modular APIs, integrate scalable backends, and optimize workflow efficiency. My experience in cloud platforms and application development has equipped me with the necessary skills to make a meaningful impact at ${company || 'your organization'}.`,
          `Beyond my technical skills, I am a strong collaborator and proactive problem-solver. I thrive in fast-paced environments and am always eager to learn and adapt to modern development workflows. I am confident that my experience, technical curiosity, and enthusiasm would make me a valuable addition to your team.`,
          `I would welcome the opportunity to discuss how my qualifications align with the needs of ${company || 'your company'}. Thank you for your time and consideration. I look forward to hearing from you.`,
        ],
        signOff: 'Best Regards,',
        fullText: ''
      };
      fallbackCoverLetter.fullText = [
        'Cover Letter\n',
        fallbackCoverLetter.applicantName,
        fallbackCoverLetter.applicantAddress,
        `${fallbackCoverLetter.applicantEmail}${fallbackCoverLetter.applicantPhone ? ` | ${fallbackCoverLetter.applicantPhone}` : ''}`,
        fallbackCoverLetter.date,
        '\n' + fallbackCoverLetter.hiringManager,
        fallbackCoverLetter.companyName,
        fallbackCoverLetter.companyAddress,
        '\n' + fallbackCoverLetter.salutation + '\n',
        ...fallbackCoverLetter.paragraphs.map(p => p + '\n'),
        fallbackCoverLetter.signOff,
        fallbackCoverLetter.applicantName
      ].join('\n');

      // Try high-fidelity AI generation via askGemini (GPT-6 Luna / Gemini)
      try {
        const prompt = `You are an expert career consultant. Generate a tailored 1-page professional cover letter strictly following this 4-paragraph structure matching the standard Shine cover letter template:
  Applicant: ${candidateName}, Location: ${location}, Email: ${email}, Phone: ${phone}
  Job: ${jobTitle} at ${company} (${jobLocation})
  Candidate Skills: ${skillsList}
  Candidate Experience: ${currentExp.title || ''} at ${currentExp.company || ''}
  Resume Summary: ${String(resumeText || '').slice(0, 1000)}

  Structure requirements:
  - Paragraph 1: Express interest in ${jobTitle} at ${company}, mention relevant skills (${skillsList}), and alignment with company goals.
  - Paragraph 2: Highlight achievements and specific experience from ${currentExp.company || 'recent projects'}, demonstrating competencies for ${jobTitle}.
  - Paragraph 3: Highlight collaboration, problem-solving, rapid learning, and fast-paced adaptability.
  - Paragraph 4: Enthusiastic closing welcoming an interview and thanking the hiring manager.

  Return ONLY a valid JSON object matching this schema:
  {
    "applicantName": "${candidateName}",
    "applicantAddress": "${location}",
    "applicantEmail": "${email}",
    "applicantPhone": "${phone}",
    "date": "${today}",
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

        const aiRaw = await askModel(prompt, {
          role: 'primary',
          json: true,
          maxTokens: 1400,
          temperature: 0.35,
          // Same job + same candidate + same resume → same letter, no second bill.
          cacheKey: `cover-letter:${resolveUser(req)?.id || ''}:${hashKey(prompt)}`,
          cacheTtlMs: 60 * 60 * 1000,
          userId: resolveUser(req)?.id || '',
        });
        const jsonStr = String(aiRaw || '').replace(/```json|```/gi, '').trim();
        const parsed = JSON.parse(jsonStr);
        if (parsed && Array.isArray(parsed.paragraphs) && parsed.paragraphs.length >= 3) {
          parsed.fullText = [
            'Cover Letter\n',
            parsed.applicantName || candidateName,
            parsed.applicantAddress || location,
            `${parsed.applicantEmail || email}${parsed.applicantPhone ? ` | ${parsed.applicantPhone}` : ''}`,
            parsed.date || today,
            '\n' + (parsed.hiringManager || 'Hiring Manager'),
            parsed.companyName || company,
            parsed.companyAddress || jobLocation,
            '\n' + (parsed.salutation || 'Dear Hiring Manager,') + '\n',
            ...parsed.paragraphs.map(p => p + '\n'),
            parsed.signOff || 'Best Regards,',
            parsed.applicantName || candidateName
          ].join('\n');
          return res.json({ ok: true, coverLetter: parsed });
        }
      } catch (aiErr) {
        console.warn('AI cover letter generation fell back to deterministic template:', aiErr?.message);
        // The deterministic template is free to produce; do not charge the
        // tailoring credit for a letter the model never wrote.
        refundAiAction(req, FEATURE_KEYS.RESUME_TAILOR);
      }

      return res.json({ ok: true, coverLetter: fallbackCoverLetter });
    } catch (err) {
      refundAiAction(req, FEATURE_KEYS.RESUME_TAILOR);
      return res.status(500).json({ ok: false, error: err.message });
    }
  });


  app.post('/api/cover-letter/render-pdf', async (req, res) => {
    try {
      const { coverLetter, company = '' } = req.body || {};
      if (!coverLetter) return res.status(400).json({ error: 'Cover letter content is required.' });

      const pdfBase64 = await renderCoverLetterPdf(coverLetter, company);
      res.json({ ok: true, pdfBase64 });
    } catch (err) {
      console.error('Cover letter PDF render failed:', err);
      res.status(500).json({ error: err.message || 'Could not create PDF.' });
    }
  });


  // Auto Apply agent: an application form that marks a cover letter as required
  // gets one written for that job here. Authenticated by the running task token,
  // so the extension never needs the dashboard session.
  app.post('/api/extension/cover-letter', async (req, res) => {
    try {
      const {
        taskId = '', taskToken = '', jobTitle = '', company = '', jobLocation = '',
        jobDescription = '', profile = {}, resumeText = '',
      } = req.body || {};
      if (!taskId || !taskToken) {
        return res.status(401).json({ ok: false, error: 'Both taskId and taskToken are required.' });
      }
      await getTaskExtensionState(taskId, taskToken);

      const ctx = buildCoverLetterContext({ jobTitle, company, jobLocation, jobDescription, profile, resumeText });
      let letter = fallbackCoverLetter(ctx);
      try {
        const task = await getTask(taskId);
        const result = await executeModel({
          role: roleForTask('answer_inference'),
          messages: [{ role: 'user', content: coverLetterPrompt(ctx) }],
          maxTokens: 1400,
          temperature: 0.35,
          json: true,
          taskId,
          userId: task?.userId || resolveUser(req)?.id || '',
          budget: task?.limits || {},
          paid: true,
        });
        const parsed = parseAiJson(result?.text);
        if (parsed && Array.isArray(parsed.paragraphs) && parsed.paragraphs.length >= 3) {
          letter = withFullText(parsed, ctx);
        }
      } catch (aiErr) {
        // The deterministic letter is still a complete, sendable cover letter.
        console.warn('[extension/cover-letter] model unavailable, using template:', aiErr?.message);
      }

      const pdfBase64 = await renderCoverLetterPdf(letter, company);
      const safeCompany = String(company || 'Role').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'Role';
      res.json({ ok: true, coverLetter: letter, pdfBase64, fileName: `Hamzooh-Cover-Letter-${safeCompany}.pdf` });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message || 'Could not write the cover letter.' });
    }
  });


  app.post('/api/external-job/tailor', (req, res) => {
    // Resume tailoring is the metered AI action (Free 5/mo, Pro 50/mo).
    if (!guardFeature(req, res, FEATURE_KEYS.RESUME_TAILOR)) return;
    const user = resolveUser(req);
    const ownerUserId = user?.id || 'anonymous';
    const tier = aiTierStorage.getStore() || 'legacy';
    const payload = req.body || {};
    const jobKey = `resume-tailor:${ownerUserId}:${crypto.randomUUID()}`;
    const started = startBackgroundJob(jobKey, 'Resume tailoring', () => aiTierStorage.run(tier, async () => {
      try {
        const data = await runResumeTailoring(payload, {
          userId: user?.id || '',
          onProgress: (progress) => updateBackgroundJob(jobKey, progress),
        });
        return { ok: true, data };
      } catch (err) {
        console.error('External resume tailor failed:', err);
        // A failed run must not consume the Free user's monthly tailoring credit.
        if (user) refundFeature(user, FEATURE_KEYS.RESUME_TAILOR, 1);
        return { ok: false, ...aiErrorDetails(err, 'Could not tailor a resume for that job link.') };
      }
    }), { meta: { kind: 'resume-tailor', ownerUserId } });
    if (!started.ok) {
      if (user) refundFeature(user, FEATURE_KEYS.RESUME_TAILOR, 1);
      return res.status(409).json(started);
    }
    return res.status(202).json({ ok: true, started: true, job: started.job });
  });


  app.get('/api/external-job/tailor/jobs/:key', (req, res) => {
    const job = getBackgroundJob(req.params.key);
    const ownerUserId = resolveUser(req)?.id || 'anonymous';
    if (!job || job.meta?.kind !== 'resume-tailor' || job.meta?.ownerUserId !== ownerUserId) {
      return res.status(404).json({
        error: 'That tailoring job was not found. It may have expired after a server restart — start tailoring again.',
      });
    }
    if (job.running) {
      return res.json({
        ok: true,
        running: true,
        job: {
          key: job.key,
          label: job.label,
          startedAt: job.startedAt,
          durationMs: job.durationMs,
          progress: job.progress || null,
        },
      });
    }
    const result = job.result || {};
    if (job.ok && result.data) {
      return res.json({ ok: true, running: false, result: result.data });
    }
    const status = Number(result.status);
    const payload = result.payload || { error: result.error || job.error || 'Could not tailor a resume for that job link.' };
    if (result.retryAfterMs) res.setHeader('Retry-After', String(Math.max(1, Math.ceil(Number(result.retryAfterMs) / 1000))));
    return res.status(status >= 400 && status < 600 ? status : 500).json(payload);
  });


  app.get('/api/tailor-reports/:jobId', (req, res) => {
    const userId = resolveUser(req)?.id || req.query.userId || 'anonymous';
    const store = readTailorReportStore();
    const report = store[String(userId)]?.[String(req.params.jobId)] || null;
    res.json({ ok: true, report });
  });


  app.post('/api/ats/score', (req, res) => {
    try {
      const { resumeText = '', originalResumeText = '', jobDescription = '', jobTitle = '', pageCount = null, weights = null, jobKeywords: clientKeywords = [] } = req.body || {};
      const jdAnalysis = analyzeJobRequirements(jobDescription, jobTitle);
      // Keywords the client holds for this job (the skills saved on the posting)
      // are audited alongside the ones extracted from the description.
      const jobKeywords = mergeJobKeywords(jdAnalysis.allKeywords, clientKeywords);
      const afterAts = calculateAtsScore({
        resumeText,
        jobDescription,
        jobKeywords,
        jobTitle,
        pageCount,
        ...(weights ? { weights } : {}),
      });
      const beforeAts = originalResumeText
        ? calculateAtsScore({
          resumeText: originalResumeText,
          jobDescription,
          jobKeywords,
          jobTitle,
          ...(weights ? { weights } : {}),
        })
        : null;
      res.json({
        ok: true,
        ats: {
          ...afterAts,
          beforeScore: beforeAts ? beforeAts.score : null,
          afterScore: afterAts.score,
          scoreDelta: beforeAts ? afterAts.score - beforeAts.score : null,
          breakdownBefore: beforeAts?.breakdown || null,
          breakdownAfter: afterAts.breakdown,
          jobKeywords,
          calculatedAt: new Date().toISOString(),
        },
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });


  app.get('/api/resumes/download/:filename', (req, res) => {
    const full = resolveResumeFile(req.params.filename);
    if (!full) return res.status(404).json({ error: 'Resume file not found.' });
    res.download(full, path.basename(full));
  });

  app.get('/api/resumes/:filename', (req, res) => {
    const full = resolveResumeFile(req.params.filename);
    if (!full) return res.status(404).json({ error: 'Resume file not found.' });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${path.basename(full)}"`);
    res.sendFile(full);
  });


}
