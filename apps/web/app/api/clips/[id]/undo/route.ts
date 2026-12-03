import { listClipEvents, undoLastEvent } from "@digestor/core/server";
import { requireUser } from "@/lib/currentUser";
import { errorResponse } from "@/lib/http";
import { isUuid } from "@/lib/ids";
import { frozenError, midSentenceFor, readyClip } from "@/lib/personal";
import { getServer } from "@/lib/server";

const NOTHING_TO_UNDO = "There is nothing to undo.";

/**
 * POST /api/clips/[id]/undo — reverts the latest change (also brings back a deleted clip) but never a clip's creation unless it is Ask's own. An optional body
 * `{ "ifActor": "ask" }` makes it conditional: the latest change must have been made by the Ask agent, so the
 * Ask drawer's Undo never reverts something the user did afterwards. 409 once the video is removed (R30).
 */
export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const who = await requireUser(request);
  if ("error" in who) return who.error;
  const { id } = await ctx.params;
  if (!isUuid(id)) return errorResponse(404, "Clip not found.");
  const { db } = getServer();
  const found = await readyClip(db, who.user, id, "write", { includeDeleted: true });
  if ("error" in found) return found.error;
  const frozen = frozenError(found.session);
  if (frozen) return frozen;
  const body: unknown = await request.json().catch(() => null);
  const latest = (await listClipEvents(db, id)).filter((e) => e.undoneAt === null).at(-1);
  if ((body as { ifActor?: unknown } | null)?.ifActor === "ask") {
    if (latest?.actor !== "ask") return errorResponse(409, NOTHING_TO_UNDO);
  } else if (latest?.kind === "create") {
    // Prepare's Undo never removes the clip itself (a second quick click would); Ask's own undo does.
    return errorResponse(409, NOTHING_TO_UNDO);
  }
  const reverted = await undoLastEvent(db, id);
  if (!reverted) return errorResponse(409, NOTHING_TO_UNDO);
  return Response.json({ ...reverted, midSentence: await midSentenceFor(db, found.session, reverted) });
}
