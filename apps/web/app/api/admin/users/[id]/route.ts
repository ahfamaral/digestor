import { z } from "zod";
import { MIN_PASSWORD_CHARS } from "@digestor/core";
import { adjustCredit, getUser, grantCredit, setPassword, setUserLimits, setUserStatus, type Db } from "@digestor/core/server";
import { requireAdmin } from "@/lib/currentUser";
import { errorResponse } from "@/lib/http";
import { getServer } from "@/lib/server";

const BodySchema = z
  .object({
    status: z.enum(["pending", "approved", "suspended"]),
    grantUsd: z.number().min(0).max(100),
    adjustUsd: z.number().min(-100).max(100),
    note: z.string().trim().max(200),
    limits: z
      .object({
        maxVideoMinutes: z.number().int().min(1).max(600),
        maxUploadMb: z.number().int().min(1).max(10240),
        maxConcurrent: z.number().int().min(1).max(5),
      })
      .partial()
      .strict(),
    password: z.string().min(MIN_PASSWORD_CHARS).max(1000),
  })
  .partial()
  .strict();

/**
 * PATCH /api/admin/users/[id]: status, a grant, a signed adjustment (needs a note), limits and a new password, all in
 * one transaction. The admin can't suspend themself. Admin only.
 */
export async function PATCH(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const got = await requireAdmin(req);
  if ("error" in got) return got.error;
  const { id } = await ctx.params;
  const parsed = BodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success || Object.keys(parsed.data).length === 0) return errorResponse(400, "Check the values and try again.");
  const b = parsed.data;
  if (b.adjustUsd !== undefined && !b.note) return errorResponse(400, "Add a note for the credit change.");
  if (id === got.user.id && b.status !== undefined && b.status !== "approved") return errorResponse(400, "You can't pause your own account.");

  const { db } = getServer();
  const user = await getUser(db, id);
  if (!user) return errorResponse(404, "User not found.");
  const by = got.user.id;
  await db.transaction(async (tx) => {
    if (b.status !== undefined && b.status !== user.status) await setUserStatus(tx, id, b.status, by);
    if (b.grantUsd) await grantCredit(tx, { userId: id, usd: b.grantUsd, note: b.note || "Granted by the owner", by });
    if (b.adjustUsd) await adjustCredit(tx, { userId: id, usd: b.adjustUsd, note: b.note!, by });
    if (b.limits && Object.keys(b.limits).length > 0) {
      await setUserLimits(tx, id, {
        maxVideoMinutes: b.limits.maxVideoMinutes ?? user.maxVideoMinutes,
        maxUploadMb: b.limits.maxUploadMb ?? user.maxUploadMb,
        maxConcurrent: b.limits.maxConcurrent ?? user.maxConcurrent,
      });
    }
    if (b.password !== undefined) await setPassword(tx as unknown as Db, id, b.password);
  });
  return Response.json({ ok: true });
}
