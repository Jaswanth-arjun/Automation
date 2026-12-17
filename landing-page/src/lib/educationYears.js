/**
 * Education year helpers shared by the profile parser, the digest and the
 * resume/matching code.
 *
 * Resumes write education dates as a range: "2023 – 2027" for a B.Tech that
 * starts in 2023 and finishes in 2027. The graduation year is the END of the
 * range. Reading the first year put a 2027 pass-out in the 2023 batch.
 */

/** Every plausible calendar year in a text, in the order written. */
export function yearsFromText(value) {
  return (String(value ?? '').match(/\b(?:19|20)\d{2}\b/g) || [])
    .map(Number)
    .filter((year) => year >= 1980 && year <= 2100);
}

/** Graduation year = last year of the range. "2023 – 2027" → "2027". */
export function graduationYearFrom(value) {
  const years = yearsFromText(value);
  return years.length ? String(Math.max(...years)) : '';
}

/** Start year = first year of the range. "2023 – 2027" → "2023". */
export function startYearFrom(value) {
  const years = yearsFromText(value);
  return years.length ? String(Math.min(...years)) : '';
}

/**
 * Batch = graduation year of the newest degree. Older school entries (for
 * example Intermediate 2021 – 2023) and a stale batch saved as a start year
 * never win over the real graduation year.
 */
export function resolveGraduationBatch(profile = {}) {
  const education = Array.isArray(profile?.education) ? profile.education : [];
  const years = [
    ...education.map((item) => graduationYearFrom(item?.graduationYear || item?.endYear || item?.year || item?.dates)),
    graduationYearFrom(profile?.batch),
  ]
    .filter(Boolean)
    .map(Number);
  return years.length ? String(Math.max(...years)) : '';
}
