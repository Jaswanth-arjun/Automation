// Default LinkedIn connection-request note shown in the campaign forms.
// It names the exact role and job id and offers to share resume/GitHub/email,
// which got replies while generic "I'd love to connect" notes did not. The
// backend fills the placeholders per invite; clearing the field switches the
// automation back to AI-written notes.
export const DEFAULT_CONNECTION_NOTE = "Hi [Name], I'm interested in the [Job Role] at [Company Name] (Job ID: [Job ID]). I'd love to connect and explore a referral opportunity. If you're comfortable referring me, I can share my resume, GitHub profile, and email ID. Thank you!";

// Older built-in templates. A saved campaign/preference that still holds one of
// these is treated as "untouched default" and upgraded to the current template,
// so users do not keep sending a note they never wrote themselves.
const LEGACY_DEFAULT_CONNECTION_NOTES = [
  "Hi [Name], I came across a [Job Role] opening at [Company Name] (Job ID: [Job ID]) and I'm interested in applying. I'd love to connect and would appreciate your support with a referral if my profile aligns with the role. Thank you!",
  "Hi [Name], I'd love to connect and learn more about opportunities at your company!",
];

/** Saved note → note to show in the form (legacy defaults become the new one). */
export function resolveConnectionNote(value) {
  const note = String(value || '').trim();
  if (!note) return DEFAULT_CONNECTION_NOTE;
  if (LEGACY_DEFAULT_CONNECTION_NOTES.includes(note)) return DEFAULT_CONNECTION_NOTE;
  return note;
}
