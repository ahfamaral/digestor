import { listSelections } from "@digestor/core/server";
import { requireUser } from "@/lib/currentUser";
import { errorResponse } from "@/lib/http";
import { isUuid } from "@/lib/ids";
import { readySession } from "@/lib/personal";
import { getServer } from "@/lib/server";

/**
 * GET /api/sessions/[id]/selections — the session owner's current selection per moment (no entry = proposed); on a
 * public session a viewer reads the owner's, read only.
 */
export async function GET(request: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const who = await requireUser(request);
  if ("error" in who) return who.error;
  const { id } = await ctx.params;
  if (!isUuid(id)) return errorResponse(404, "Session not found.");
  const { db } = getServer();
  const ready = await readySession(db, who.user, id, "read");
  if ("error" in ready) return ready.error;
  return Response.json({ selections: await listSelections(db, ready.session.ownerId, id) });
}
