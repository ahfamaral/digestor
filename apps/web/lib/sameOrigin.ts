import { errorResponse } from "@/lib/http";

/**
 * The host the browser addressed. Behind Caddy (production) `req.url` is the standalone server's listen address
 * (`https://0.0.0.0:3000/...`), so the host comes from `X-Forwarded-Host`, else `Host` (Caddy keeps both as the browser
 * sent them), else `req.url`. A cross-site page can't set either header on a request the browser sends.
 */
function requestHost(req: Request): string {
  const forwarded = req.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  return (forwarded || req.headers.get("host") || new URL(req.url).host).toLowerCase();
}

/**
 * CSRF guard for cookie-setting POST routes: a present `Origin` must name the host the request was sent to (browsers send
 * it on cross-site POSTs; the same rule Next.js applies to Server Actions), and `needsJson` routes must carry
 * `Content-Type: application/json` (a cross-site form can't send it).
 */
export function checkPost(req: Request, needsJson: boolean): Response | null {
  const origin = req.headers.get("origin");
  if (origin) {
    let originHost: string | null = null;
    try {
      originHost = new URL(origin).host.toLowerCase();
    } catch {
      originHost = null; // "null" (an opaque origin) or garbage
    }
    if (!originHost || originHost !== requestHost(req)) return errorResponse(403, "This request came from another site.");
  }
  if (needsJson && !(req.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
    return errorResponse(415, "Send the form as JSON.");
  }
  return null;
}
