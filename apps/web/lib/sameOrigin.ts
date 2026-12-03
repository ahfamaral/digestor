import { errorResponse } from "@/lib/http";

/**
 * CSRF guard for cookie-setting POST routes: a present `Origin` must match the request's own origin (browsers send it on
 * cross-site POSTs), and `needsJson` routes must carry `Content-Type: application/json` (a cross-site form can't send it).
 */
export function checkPost(req: Request, needsJson: boolean): Response | null {
  const origin = req.headers.get("origin");
  if (origin && origin !== new URL(req.url).origin) return errorResponse(403, "This request came from another site.");
  if (needsJson && !(req.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) {
    return errorResponse(415, "Send the form as JSON.");
  }
  return null;
}
