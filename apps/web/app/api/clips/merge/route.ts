import { mergeClips } from "@digestor/core/server";
import { z } from "zod";
import { requireUser } from "@/lib/currentUser";
import { errorResponse } from "@/lib/http";
import { isUuid } from "@/lib/ids";
import { frozenError, midSentenceFor, readyClip } from "@/lib/personal";
import { getServer } from "@/lib/server";

const Body = z.strictObject({ clipIds: z.tuple([z.string().refine(isUuid), z.string().refine(isUuid)]) });

/**
 * POST /api/clips/merge — joins two clips that overlap partly or touch into the earlier one (the other is absorbed;
 * Undo on the survivor splits them again). 409 once the video is removed (R30).
 */
export async function POST(request: Request): Promise<Response> {
  const who = await requireUser(request);
  if ("error" in who) return who.error;
  const parsed = Body.safeParse(await request.json().catch(() => null));
  if (!parsed.success || parsed.data.clipIds[0] === parsed.data.clipIds[1]) return errorResponse(400, "Send the two clips to merge.");
  const ids = parsed.data.clipIds;
  const { db } = getServer();
  const found = await readyClip(db, who.user, ids[0], "write");
  if ("error" in found) return found.error;
  const frozen = frozenError(found.session);
  if (frozen) return frozen;
  const result = await mergeClips(db, who.user.id, ids, "user");
  if (!result.ok) {
    if (result.reason === "not_touching") return errorResponse(409, "Only clips that overlap or touch can be merged.");
    if (result.reason === "contained") return errorResponse(409, "One of these clips is already inside the other, so there's nothing to merge.");
    return errorResponse(409, "One of these clips no longer exists. Reload the page and try again.");
  }
  return Response.json({ ...result.clip, midSentence: await midSentenceFor(db, found.session, result.clip) });
}
