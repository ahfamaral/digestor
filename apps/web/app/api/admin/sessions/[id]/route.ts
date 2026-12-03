import { z } from "zod";
import { setSessionPublic } from "@digestor/core/server";
import { requireAdmin } from "@/lib/currentUser";
import { errorResponse } from "@/lib/http";
import { isUuid } from "@/lib/ids";
import { getServer } from "@/lib/server";

const BodySchema = z.object({ isPublic: z.boolean() }).strict();

/** PATCH /api/admin/sessions/[id] `{ isPublic }`: shows one of the admin's own videos to everyone as a demo, or hides it again. */
export async function PATCH(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const got = await requireAdmin(req);
  if ("error" in got) return got.error;
  const { id } = await ctx.params;
  if (!isUuid(id)) return errorResponse(404, "Session not found.");
  const parsed = BodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return errorResponse(400, "Send isPublic as true or false.");
  const done = await setSessionPublic(getServer().db, id, got.user.id, parsed.data.isPublic);
  return done ? Response.json({ ok: true }) : errorResponse(404, "Session not found.");
}
