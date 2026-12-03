import { getAnalysisVersion, getAskAction, getAskMessage, getClipAny, getMoment, getSession, getTrack, type Db, type Session } from "@digestor/core/server";
import type { CurrentUser } from "./currentUser";
import { errorResponse } from "./http";
import { isUuid } from "./ids";

/**
 * Who may reach a session. `owner`: its owner, who may read and change it. `viewer`: anyone signed in, on a session the
 * admin made public (a demo), read only: they see the owner's layer (selections, clips, subtitle drafts) but never change
 * it and never download its clip files, the zip or SRT/VTT. Admins get no extra access here.
 */
export type Access = "owner" | "viewer";

/** `"read"`: the owner or, on a public session, a viewer. `"write"`: the owner only (also for owner-only reads). */
export type AccessMode = "read" | "write";

export function sessionAccess(session: Pick<Session, "ownerId" | "isPublic">, user: CurrentUser | null): Access | null {
  if (!user) return null;
  if (session.ownerId === user.id) return "owner";
  return session.isPublic ? "viewer" : null;
}

/**
 * The session and how the user reaches it, or 404 "Session not found." — the same answer whether the session doesn't
 * exist or isn't theirs (a private session of someone else, or a public one with `"write"`), so ids can't be probed.
 */
export async function loadSessionFor(
  db: Db,
  user: CurrentUser | null,
  sessionId: string,
  mode: AccessMode,
): Promise<{ session: Session; access: Access } | { error: Response }> {
  const session = isUuid(sessionId) ? await getSession(db, sessionId) : null;
  const access = session ? sessionAccess(session, user) : null;
  if (!session || !access || (mode === "write" && access !== "owner")) return { error: errorResponse(404, "Session not found.") };
  return { session, access };
}

export type OwnedKind = "clip" | "track" | "moment" | "analysis" | "askAction" | "libraryMessage";

/**
 * The session a row belongs to, or null when the row (or what it hangs on) doesn't exist. A deleted clip still has its
 * session (undo finds it). Library (Ask across videos) messages belong to no session: always null; their routes match
 * `owner_id` to the user instead.
 */
export async function sessionIdOf(db: Db, kind: OwnedKind, id: string): Promise<string | null> {
  if (!isUuid(id)) return null;
  switch (kind) {
    case "clip":
      return (await getClipAny(db, id))?.sessionId ?? null;
    case "track": {
      const track = await getTrack(db, id);
      return track ? sessionIdOf(db, "clip", track.clipId) : null;
    }
    case "moment": {
      const moment = await getMoment(db, id);
      return moment ? sessionIdOf(db, "analysis", moment.analysisId) : null;
    }
    case "analysis":
      return (await getAnalysisVersion(db, id))?.sessionId ?? null;
    case "askAction": {
      const action = await getAskAction(db, id);
      return action ? ((await getAskMessage(db, action.messageId))?.sessionId ?? null) : null;
    }
    case "libraryMessage":
      return null;
  }
}

/**
 * Whether a viewer (not the owner) may fetch this file of a public session: the preview copy, the audio, thumbnails and
 * Who's who frames yes; anything under `clips/` (rendered and burned videos, audio cuts, SRT/VTT) never. The key is the
 * path inside the session's folder (`clips/<id>.mp4`) or the whole storage key (`<sessionId>/clips/<id>.mp4`).
 */
export function viewerMayRead(fileKey: string): boolean {
  return !/(^|\/)clips\//i.test(fileKey);
}
