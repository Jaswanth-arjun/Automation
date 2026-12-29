const FALLBACK_TIMEZONE = 'Asia/Kolkata';

export function normalizeTimezone(value) {
  const tz = String(value || '').trim();
  if (!tz) return FALLBACK_TIMEZONE;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date());
    return tz;
  } catch {
    return FALLBACK_TIMEZONE;
  }
}

export function resolveDigestTimezone(value) {
  return normalizeTimezone(value || process.env.JOB_DIGEST_TIMEZONE || FALLBACK_TIMEZONE);
}

/** Calendar day (YYYY-MM-DD) and hour for an instant in a user's timezone. */
export function zonedParts(date = new Date(), timeZone = FALLBACK_TIMEZONE) {
  const tz = normalizeTimezone(timeZone);
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return { dayKey: '', hour: 0, minute: 0 };
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(d);
    const map = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    return {
      dayKey: `${map.year}-${map.month}-${map.day}`,
      hour: Number(map.hour) % 24,
      minute: Number(map.minute),
    };
  } catch {
    const map = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', {
        timeZone: FALLBACK_TIMEZONE,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).formatToParts(d).map((part) => [part.type, part.value]),
    );
    return {
      dayKey: `${map.year}-${map.month}-${map.day}`,
      hour: Number(map.hour) % 24,
      minute: Number(map.minute),
    };
  }
}

export function dayKeyFor(date = new Date(), timeZone = FALLBACK_TIMEZONE) {
  return zonedParts(date, timeZone).dayKey;
}

export function localHourFor(date = new Date(), timeZone = FALLBACK_TIMEZONE) {
  return zonedParts(date, timeZone).hour;
}

export function dateLabelFor(date = new Date(), timeZone = FALLBACK_TIMEZONE) {
  const tz = normalizeTimezone(timeZone);
  const d = date instanceof Date ? date : new Date(date);
  try {
    return new Intl.DateTimeFormat('en-IN', {
      timeZone: tz,
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    }).format(d);
  } catch {
    return new Intl.DateTimeFormat('en-IN', {
      timeZone: FALLBACK_TIMEZONE,
      day: 'numeric',
      month: 'long',
      year: 'numeric',
    }).format(d);
  }
}
