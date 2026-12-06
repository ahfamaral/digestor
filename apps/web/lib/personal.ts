import { JOB_OPTIONS, QUEUES, cutsMidSentence, findBoundaries, videoRemovedMessage, type Range } from "@digestor/core";
import {
  claimMomentCheck, getAnalysisVersion, getClip, getClipAny, getMoment, getTranscript, releaseMomentCheck, type Clip, type Db, type Session,
} from "@digestor/core/server";
import { loadSessionFor, type Access, type AccessMode } from "./access";
import type { CurrentUser } from "./currentUser";
import { retentionDays } from "./env";
import { errorResponse } from "./http";
import type { JobSender } from "./server";

export const NOT_READY = "This video isn't ready yet.";
/** The 409 sentence once the session's video was removed, naming the configured `VIDEO_RETENTION_DAYS`. */
export const videoRemoved = (): string => videoRemovedMessage(retentionDays());
export const QUEUE_FAILED = "Couldn't queue the job. Please try again.";

/**
 * The session when the user reaches it in `mode` (see `loadSessionFor`) and it is `ready`; otherwise the error
 * response to return (404 when missing or not theirs, 409 while not ready).
 */
export async function readySession(
  db: Db,
  user: CurrentUser,
  sessionId: string,
  mode: AccessMode,
): Promise<{ session: Session; access: Access } | { error: Response }> {
  const found = await loadSessionFor(db, user, sessionId, mode);
  if ("error" in found) return found;
  if (found.session.stage !== "ready") return { error: errorResponse(409, NOT_READY) };
  return found;
}

/**
 * The clip and its session when the clip exists (live, or deleted too with `includeDeleted`), belongs to the session's
 * owner, the user reaches that session in `mode` (`"write"`: the owner; `"read"`: also a viewer of a public session),
 * and the session is `ready`; otherwise the error response (404 "Clip not found." / 409).
 */
export async function readyClip(
  db: Db,
  user: CurrentUser,
  clipId: string,
  mode: AccessMode,
  opts: { includeDeleted?: boolean } = {},
): Promise<{ clip: Clip; session: Session; access: Access } | { error: Response }> {
  const clip = await (opts.includeDeleted ? getClipAny(db, clipId) : getClip(db, clipId));
  const notFound = { error: errorResponse(404, "Clip not found.") };
  if (!clip) return notFound;
  const ready = await readySession(db, user, clip.sessionId, mode);
  if ("error" in ready) return ready.error.status === 404 ? notFound : ready;
  // The personal layer of someone else (never shown, not even on a public session).
  if (clip.ownerId !== ready.session.ownerId) return notFound;
  return { clip, session: ready.session, access: ready.access };
}

/** The moment's session id, or null when the moment (or its analysis) doesn't exist. */
export async function sessionIdOfMoment(db: Db, momentId: string): Promise<string | null> {
  const moment = await getMoment(db, momentId);
  if (!moment) return null;
  return (await getAnalysisVersion(db, moment.analysisId))?.sessionId ?? null;
}

/**
 * Asks the worker to run the clip checks for a moment. The send is claimed in the database first (R29), so parallel
 * or repeated requests queue one job; false when there was nothing to send (checks exist, or a claim is waiting). A
 * failed send frees the claim and rethrows.
 */
export async function sendMomentCheck(db: Db, boss: JobSender, momentId: string): Promise<boolean> {
  if (!(await claimMomentCheck(db, momentId))) return false;
  try {
    await boss.send(QUEUES.checkMoment, { momentId }, JOB_OPTIONS);
  } catch (err) {
    await releaseMomentCheck(db, momentId).catch((e: unknown) => console.error("moment check: release failed", e));
    throw err;
  }
  return true;
}

/** Checks are lazy and best-effort: a failed enqueue is logged, never shown (export and Prepare ask again). */
export async function sendMomentCheckQuietly(db: Db, boss: JobSender, momentId: string): Promise<void> {
  try {
    await sendMomentCheck(db, boss, momentId);
  } catch (err) {
    console.error("moment check: enqueue failed", err);
  }
}

/** R30: once the video is removed, a kept clip and its subtitles are frozen (their rendered files still download). */
export function frozenError(session: Session): Response | null {
  return session.videoDeletedAt ? errorResponse(409, videoRemoved()) : null;
}

/** True when the cut starts or ends inside a sentence (an Alt cut); false when there is no transcript to tell. */
export async function midSentenceFor(db: Db, session: Pick<Session, "id" | "durationMs">, range: Range): Promise<boolean> {
  const transcript = await getTranscript(db, session.id);
  if (!transcript) return false;
  const boundaries = findBoundaries(transcript.words, session.durationMs ?? transcript.durationMs);
  return boundaries.length >= 2 && cutsMidSentence(boundaries, range);
}
