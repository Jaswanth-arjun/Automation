import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..', '..');

export function jobsFilePath() {
  return process.env.JOBS_FILE
    ? path.resolve(process.env.JOBS_FILE)
    : path.join(ROOT_DIR, 'data', 'jobs.json');
}

export function readJobs() {
  const file = jobsFilePath();
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function writeJobs(jobs) {
  const file = jobsFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const payload = JSON.stringify(Array.isArray(jobs) ? jobs : [], null, 2);
  // Write-then-rename keeps a reader from ever seeing a half-written job file.
  const temp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, payload, 'utf8');
    fs.renameSync(temp, file);
  } catch {
    try { fs.unlinkSync(temp); } catch { /* ignore */ }
    fs.writeFileSync(file, payload, 'utf8');
  }
}

// Canonical form of a job link so tracking params/protocol/case do not hide duplicates.
export function normalizeJobLinkKey(value) {
  try {
    const url = new URL(String(value));
    url.hash = '';
    ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'utm_id', 'gclid', 'fbclid', 'ref', 'source', 'refId', 'trackingId', 'position', 'pageNum', 'trk', 'originalSubdomain']
      .forEach((p) => url.searchParams.delete(p));
    let s = url.toString();
    while (s.endsWith('/')) s = s.slice(0, -1);
    return s.toLowerCase();
  } catch {
    const raw = String(value || '').trim().toLowerCase();
    return raw || null;
  }
}

export function roleCompanyKey(role, company) {
  const clean = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  return `${clean(role)}|${clean(company)}`;
}
