// Edge-safe (no Node APIs): imported by middleware.ts as well as Node route handlers.
export const SESSION_COOKIE = "digestor_session";
export const AUTH_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

/** A cookie value shaped like our token (32 random bytes, base64url). The middleware checks only this; the database decides. */
export function looksLikeToken(value: string | undefined): boolean {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
}

/** Reads the session cookie from a raw Cookie header. */
export function sessionCookieFrom(req: Request): string | undefined {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === SESSION_COOKIE) return part.slice(eq + 1).trim();
  }
  return undefined;
}
