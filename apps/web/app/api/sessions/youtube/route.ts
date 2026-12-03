import { randomUUID } from "node:crypto";
import { z } from "zod";
import { InvalidYouTubeUrlError, parseYouTubeUrl, reservationUsd } from "@digestor/core";
import { createSession, deleteSession, linkRecord } from "@digestor/core/server";
import { requireUser } from "@/lib/currentUser";
import { errorResponse } from "@/lib/http";
import { readLanguageInput, START_FAILED } from "@/lib/languageInput";
import { readRecordInput } from "@/lib/recordInput";
import { readHintInput } from "@/lib/hintInput";
import { readGoalInput } from "@/lib/goalInput";
import { sendStart } from "@/lib/jobs";
import { getServer } from "@/lib/server";
import { newVideoPrecheck, withCharge } from "@/lib/spend";

const BodySchema = z.object({ url: z.string(), hint: z.string().optional(), goal: z.string().optional(), record: z.string().optional(), chamber: z.unknown().optional(), language: z.unknown().optional() });

/**
 * POST /api/sessions/youtube { url, hint?, goal?, record?, chamber?, language? } — the worker downloads the video. Paid:
 * after the account's status and the data disk, it reserves the user's longest video under their processing limit
 * (the length is unknown until the worker reads it; settled there); a failed start gives it back.
 */
export async function POST(req: Request): Promise<Response> {
  const who = await requireUser(req);
  if ("error" in who) return who.error;
  const parsed = BodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return errorResponse(400, "Paste a YouTube link.");

  let url: string;
  try {
    url = parseYouTubeUrl(parsed.data.url).url;
  } catch (err) {
    if (err instanceof InvalidYouTubeUrlError) return errorResponse(400, err.message);
    throw err;
  }

  const record = readRecordInput(parsed.data.record, parsed.data.chamber);
  if ("error" in record) return record.error;

  const language = readLanguageInput(parsed.data.language);
  if ("error" in language) return language.error;
  const note = readHintInput(parsed.data.hint);
  if ("error" in note) return note.error;
  const goalInput = readGoalInput(parsed.data.goal);
  if ("error" in goalInput) return goalInput.error;

  const { user } = who;
  const { db, storage, boss } = getServer();
  const refused = await newVideoPrecheck(user, storage.rootDir); // status, then the disk; the processing limit is in the charge
  if (refused) return refused;

  const sessionId = randomUUID();
  const usd = reservationUsd(user.maxVideoMinutes, { captions: true, goal: goalInput.goal !== null });
  return withCharge(db, user, { action: "youtube", usd, sessionId, maxConcurrent: user.maxConcurrent }, async () => {
    let created = false;
    try {
      // The title is the link until the download step fills in the real one.
      await createSession(db, { id: sessionId, ownerId: user.id, title: url, source: "youtube", sourceUrl: url, hint: note.hint, goal: goalInput.goal, languageOverride: language.code });
      created = true;
      // The session row has to exist before its record can be linked (foreign key), so a link failure can't stop the session
      // from starting: log it and go on. The record stays optional: it can be linked from Who's who at any time.
      if (record.ref) {
        try {
          await linkRecord(db, sessionId, record.ref);
        } catch (err) {
          console.error("upload: linking the record failed", err);
        }
      }
      await sendStart(boss, sessionId);
    } catch (err) {
      console.error("youtube: starting the session failed", err);
      if (created) await deleteSession(db, sessionId).catch((e) => console.error("youtube: removing the session row failed", e));
      return errorResponse(503, START_FAILED);
    }
    return Response.json({ sessionId });
  });
}
