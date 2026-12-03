import { z } from "zod";
import { ASK_USD_PER_QUESTION, JOB_OPTIONS, QUEUES } from "@digestor/core";
import { AskQueueError, listAskMessages, startAskQuestion } from "@digestor/core/server";
import { loadSessionFor } from "@/lib/access";
import { requireUser } from "@/lib/currentUser";
import { errorResponse } from "@/lib/http";
import { isUuid } from "@/lib/ids";
import { QUEUE_FAILED, readySession } from "@/lib/personal";
import { getServer } from "@/lib/server";
import { withCharge } from "@/lib/spend";

const BodySchema = z.object({ question: z.string().trim().min(1).max(500) }).strict();

/**
 * GET /api/sessions/[id]/ask — the owner's Ask conversation for this video, oldest first, with each answer's actions.
 * Owner only: Ask threads stay private on a public session too.
 */
export async function GET(request: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const who = await requireUser(request);
  if ("error" in who) return who.error;
  const { id } = await ctx.params;
  if (!isUuid(id)) return errorResponse(404, "Session not found.");
  const { db } = getServer();
  const found = await loadSessionFor(db, who.user, id, "write");
  if ("error" in found) return found.error;
  return Response.json({ messages: await listAskMessages(db, who.user.id, id) });
}

/**
 * POST /api/sessions/[id]/ask — `{ question }` (1–500 chars). Stores the question, then a `pending` answer (inserted
 * second, so the worker's history lookup finds the question), and queues the answer. A failed enqueue removes both.
 * Paid per question; a question that isn't started gives the charge back.
 */
export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const who = await requireUser(request);
  if ("error" in who) return who.error;
  const { id } = await ctx.params;
  if (!isUuid(id)) return errorResponse(404, "Session not found.");
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return errorResponse(400, "Send the question as JSON.");
  }
  const parsed = BodySchema.safeParse(raw);
  if (!parsed.success) return errorResponse(400, "Ask a question of 1 to 500 characters.");

  const { db, boss } = getServer();
  const ready = await readySession(db, who.user, id, "write");
  if ("error" in ready) return ready.error;

  return withCharge(db, who.user, { action: "ask", usd: ASK_USD_PER_QUESTION, sessionId: id }, async () => {
    try {
      const started = await startAskQuestion(
        db,
        (messageId) => boss.send(QUEUES.ask, { messageId }, { ...JOB_OPTIONS, singletonKey: messageId }).then(() => {}),
        { sessionId: id, ownerId: who.user.id, text: parsed.data.question, onEnqueueError: "rollback" },
      );
      return Response.json({ question: started!.question, answer: started!.answer }, { status: 202 });
    } catch (err) {
      if (err instanceof AskQueueError) return errorResponse(503, QUEUE_FAILED);
      throw err;
    }
  });
}
