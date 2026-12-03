/** The shortest password an account takes (register, the admin's reset, `scripts/create-admin.ts`). */
export const MIN_PASSWORD_CHARS = 10;

/** Trim and lower-case an email; null when it isn't one address with a dotted domain (≤ 254 characters). */
export function normaliseEmail(raw: string): string | null {
  const e = raw.trim().toLowerCase();
  if (e.length > 254 || /\s/.test(e)) return null;
  const parts = e.split("@");
  if (parts.length !== 2) return null;
  const [local, domain] = parts;
  if (!local || !domain || !domain.includes(".") || domain.startsWith(".") || domain.endsWith(".")) return null;
  return e;
}
