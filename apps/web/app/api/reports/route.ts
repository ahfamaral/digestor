import { z } from "zod";
import { addProblemReport, listAllProblemReports, listProblemReports } from "@digestor/core/server";
import { loadSessionFor } from "@/lib/access";
import { requireUser } from "@/lib/currentUser";
import { errorResponse } from "@/lib/http";
import { getServer } from "@/lib/server";

const BodySchema = z
  .object({
    sessionId: z.string().uuid(),
    targetKind: z.enum(["moment", "topic", "briefing", "quote", "clip", "track", "attribution"]),
    targetId: z.string().trim().min(1).max(100),
    note: z.string().trim().max(1000).optional(),
  })
  .strict();

/** GET /api/reports — `{ reports }`, newest first: the signed-in user's own reports; the admin sees every user's. */
export async function GET(request: Request): Promise<Response> {
  const who = await requireUser(request);
  if ("error" in who) return who.error;
  const { db } = getServer();
  const reports = who.user.role === "admin" ? await listAllProblemReports(db) : await listProblemReports(db, who.user.id);
  return Response.json({ reports });
}

/** POST /api/reports — "Report a problem" on one of the user's own sessions: `{ sessionId, targetKind, targetId, note? }` → 201. */
export async function POST(request: Request): Promise<Response> {
  const who = await requireUser(request);
  if ("error" in who) return who.error;
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return errorResponse(400, "Send the report as JSON.");
  }
  const parsed = BodySchema.safeParse(raw);
  if (!parsed.success) return errorResponse(400, "Tell us which part has a problem (the note is optional, up to 1000 characters).");
  const { db } = getServer();
  const found = await loadSessionFor(db, who.user, parsed.data.sessionId, "write");
  if ("error" in found) return found.error;
  const report = await addProblemReport(db, { ownerId: who.user.id, ...parsed.data, note: parsed.data.note ?? "" });
  return Response.json(report, { status: 201 });
}
