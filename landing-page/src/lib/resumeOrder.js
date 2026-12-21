/**
 * Resume version ordering shared by the Resume page.
 *
 * The active resume the tailoring engine will use always stays first. Every
 * other version follows newest-first, so newly generated resumes appear right
 * after the active resume instead of above it.
 */

export function resumeTimeOf(item) {
  const raw = item?.uploadedAt || item?.createdAt || item?.updatedAt || item?.savedAt || item?.date || 0;
  const time = new Date(raw).getTime();
  if (Number.isFinite(time)) return time;
  // Older records used an Indian-style DD/MM/YYYY display string, which Date
  // cannot parse once the day is above 12.
  const dmy = String(raw || '').match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})/);
  if (dmy) {
    const day = Number(dmy[1]);
    const month = Number(dmy[2]) - 1;
    let year = Number(dmy[3]);
    if (year < 100) year += 2000;
    if (day >= 1 && day <= 31 && month >= 0 && month <= 11) {
      const parsed = new Date(year, month, day).getTime();
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return 0;
}

export function newestFirst(list) {
  const items = Array.isArray(list) ? list : [];
  return items
    .map((item, index) => ({ item, index, time: resumeTimeOf(item) }))
    .sort((a, b) => (b.time - a.time) || (b.index - a.index))
    .map((entry) => entry.item);
}

export function activeFirstThenNewest(list) {
  const sorted = newestFirst(list);
  const activeIndex = sorted.findIndex((item) => item?.isActive);
  if (activeIndex < 0) return sorted;
  const active = sorted[activeIndex];
  return [active, ...sorted.filter((_, index) => index !== activeIndex)];
}
