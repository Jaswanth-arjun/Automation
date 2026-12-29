/**
 * LinkedIn job links.
 *
 * A posting is identified by the numeric job id at the end of its slug
 * (…/jobs/view/<slug>-4489585002/). LinkedIn copies links with per-visit
 * tracking params (refId, trackingId, position, pageNum, trk …), so those are
 * dropped before the link is matched or imported.
 *
 * `https://www.linkedin.com/jobs/view/` — the jobs home — has no job id and is
 * not a posting. Reading it returns a careers/search listing, which used to be
 * reported as "that link opened a careers listing rather than a single job"
 * even though the real problem is the missing job number.
 */

const TRACKING_PARAMS = [
  'refId', 'trackingId', 'position', 'pageNum', 'trk', 'originalSubdomain',
  'lipi', 'midToken', 'midSig', 'eBP', 'lgCta', 'lgTemp',
];

const JOB_ID_RE = /linkedin\.com\/jobs\/(?:view|collections|job-posting)\/(?:[^/?#]*-)?(\d{6,})(?:[/?#]|$)/i;
const JOBS_URL_RE = /^https?:\/\/(?:[a-z0-9-]{2,63}\.)?linkedin\.com\/jobs\//i;

/** The numeric LinkedIn job id ('' when the link carries none). */
export function linkedInJobId(value) {
  const match = String(value || '').match(JOB_ID_RE);
  return match ? match[1] : '';
}

export function isLinkedInJobsUrl(value) {
  return JOBS_URL_RE.test(String(value || '').trim());
}

/** LinkedIn job link without its per-visit tracking params; other links unchanged. */
export function normalizeLinkedInJobUrl(value) {
  const raw = String(value || '').trim();
  if (!isLinkedInJobsUrl(raw)) return raw;
  try {
    const url = new URL(raw);
    for (const param of TRACKING_PARAMS) url.searchParams.delete(param);
    url.hash = '';
    return url.toString();
  } catch {
    return raw;
  }
}

/** '' when the link can be imported, otherwise the reason to show the user. */
export function linkedInLinkProblem(value) {
  const raw = String(value || '').trim();
  if (!isLinkedInJobsUrl(raw)) return '';
  if (linkedInJobId(raw)) return '';
  return 'That LinkedIn link has no job ID, so HAMZOOH cannot tell which job it is. Open the job on LinkedIn and copy the full job-page address — it ends with the job number (for example https://www.linkedin.com/jobs/view/4489585002/).';
}
