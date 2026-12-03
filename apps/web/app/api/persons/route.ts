import { searchPersons } from "@digestor/core/server";
import { requireUser } from "@/lib/currentUser";
import { getServer } from "@/lib/server";

/**
 * GET /api/persons?q= — people whose name contains the query (2+ characters, at most 10): official persons and the
 * signed-in user's own custom persons, never another user's.
 */
export async function GET(request: Request): Promise<Response> {
  const who = await requireUser(request);
  if ("error" in who) return who.error;
  const q = (new URL(request.url).searchParams.get("q") ?? "").trim();
  if (q.length < 2) return Response.json({ persons: [] });
  return Response.json({ persons: await searchPersons(getServer().db, q, who.user.id, 10) });
}
