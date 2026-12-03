import { loadSessionFor } from "@/lib/access";
import { requireUser } from "@/lib/currentUser";
import { isUuid } from "@/lib/ids";
import { errorResponse } from "@/lib/http";
import { getServer } from "@/lib/server";
import { sessionEventStream } from "@/lib/sessionEvents";

/** GET /api/sessions/[id]/events — server-sent progress for the Processing screen (the owner, or anyone on a public session). */
export async function GET(request: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const who = await requireUser(request);
  if ("error" in who) return who.error;
  const { id } = await ctx.params;
  if (!isUuid(id)) return errorResponse(404, "Session not found.");
  const { db } = getServer();
  const found = await loadSessionFor(db, who.user, id, "read");
  if ("error" in found) return found.error;
  return new Response(sessionEventStream(db, id, request.signal), {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
