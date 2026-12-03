import { estimateTranslationUsd, parseTimestamp, type AskAction } from "@digestor/core";
import {
  charge, getAskMessage, getClip, getSession, listTracks, refundCharge, type ChargeResult, type CreditAction, type Db,
} from "@digestor/core/server";
import { parseApprovalPayload } from "./askText";
import type { CurrentUser } from "./currentUser";
import { diskTooFull } from "./disk";
import { errorResponse } from "./http";

export const PENDING_REFUSAL = "Your account is waiting for approval.";
export const SUSPENDED_REFUSAL = "Your account is paused.";
export const DISK_FULL = "The server is full right now. Please try again later.";
export const TOO_MANY_PROCESSING = "You already have a video processing. Start the next one when it's done.";

/** Dollars for a refusal sentence: a cost rounded up to the cent (never "$0.00" for something paid), credit left rounded down. */
const costText = (usd: number) => `$${(Math.ceil(Math.round(usd * 1e6) / 1e4) / 100).toFixed(2)}`;
const leftText = (usd: number) => `$${(Math.floor(Math.round(Math.max(0, usd) * 1e6) / 1e4) / 100).toFixed(2)}`;

/** The refusal of a paid action: pending or suspended 403, not enough credit 409 (with the price and what is left). */
export function spendRefusal(reason: Extract<ChargeResult, { ok: false }>["reason"], usd: number, balanceUsd: number): Response {
  if (reason === "pending") return errorResponse(403, PENDING_REFUSAL);
  if (reason === "suspended") return errorResponse(403, SUSPENDED_REFUSAL);
  if (reason === "concurrency") return errorResponse(409, TOO_MANY_PROCESSING);
  return errorResponse(409, `Not enough credit: this costs about ${costText(usd)} and you have ${leftText(balanceUsd)} left.`);
}

const givenBack = new WeakSet<Response>();

/** Marks a successful response of `withCharge`'s `run` as "nothing was started" (a duplicate request): its charge is given back. */
export function uncharged(res: Response): Response {
  givenBack.add(res);
  return res;
}

/**
 * Charges the user, then runs the paid work. Refused (pending, suspended, at the processing limit when `maxConcurrent`
 * is given for a new video, not enough credit): the refusal, and `run` never runs. `run` throwing, answering 400 or more, or answering `uncharged(...)`: the charge is given back in full,
 * then the error is rethrown or the response returned. Admins are never refused, but their charges are recorded.
 */
export async function withCharge(
  db: Db,
  user: CurrentUser,
  a: { action: CreditAction; usd: number; sessionId?: string | null; ref?: string | null; maxConcurrent?: number },
  run: () => Promise<Response>,
): Promise<Response> {
  const charged = await charge(db, {
    userId: user.id, action: a.action, usd: a.usd, sessionId: a.sessionId ?? null, ref: a.ref ?? null, maxConcurrent: a.maxConcurrent,
  });
  if (!charged.ok) return spendRefusal(charged.reason, a.usd, charged.balanceUsd);
  // A $0 charge (an approved user's free case) wrote no entry: nothing to give back.
  const giveBack = async (note: string) => {
    if (charged.entryId === "") return;
    await refundCharge(db, charged.entryId, note).catch((e: unknown) => console.error(`credit: refunding ${a.action} failed`, e));
  };
  let res: Response;
  try {
    res = await run();
  } catch (err) {
    await giveBack("not started: error");
    throw err;
  }
  if (res.status >= 400 || givenBack.has(res)) await giveBack(`not started: ${res.status}`);
  return res;
}

/** The upload size limit: the user's own, never above `MAX_UPLOAD_GB` (default 5), with the size as the refusal shows it. */
export function uploadLimit(user: Pick<CurrentUser, "maxUploadMb">): { maxBytes: number; label: string } {
  const n = Number(process.env.MAX_UPLOAD_GB);
  const serverMb = (Number.isFinite(n) && n > 0 ? n : 5) * 1024;
  const mb = Math.min(user.maxUploadMb, serverMb);
  const label = mb >= 1024 ? `${Number((mb / 1024).toPrecision(3))} GB` : `${Number(mb.toPrecision(3))} MB`;
  return { maxBytes: Math.floor(mb * 1024 ** 2), label };
}

export const tooLargeText = (label: string) => `This file is larger than your ${label} limit.`;

/**
 * The checks before a new video starts (upload, YouTube link, a monitor speech clip), outside the credit lock: the
 * account's status first (so a paused user is told so, not that the disk is full), then the data disk (503, a soft
 * guard). The processing limit is checked inside `charge`'s lock (`withCharge` with `maxConcurrent`). Null when it may go on.
 */
export async function newVideoPrecheck(user: CurrentUser, dataDir: string): Promise<Response | null> {
  if (user.role !== "admin" && user.status !== "approved") return spendRefusal(user.status === "pending" ? "pending" : "suspended", 0, 0);
  if (await diskTooFull(dataDir)) return errorResponse(503, DISK_FULL);
  return null;
}

const msOf = (v: unknown): number | null => {
  if (typeof v !== "string") return null;
  try {
    return parseTimestamp(v);
  } catch {
    return null;
  }
};

/** Clip lengths of a package's edited arguments (`clips: [{ start, end }]`, times as hh:mm:ss); unreadable clips count 0. */
function editedLengths(args: unknown): number[] {
  const clips = (args as { clips?: unknown } | null)?.clips;
  if (!Array.isArray(clips)) return [];
  return clips.map((c) => {
    const start = msOf((c as { start?: unknown } | null)?.start);
    const end = msOf((c as { end?: unknown } | null)?.end);
    return start !== null && end !== null ? Math.max(0, end - start) : 0;
  });
}

/**
 * What approving an Ask card costs: the subtitle drafts it would queue, `estimateTranslationUsd(clip length, language !==
 * the video's language)` each. A `make_clip_package` call: its clips (as edited, when `edits` changes it) in its subtitle
 * language; a `replace_clip` call: the clip's existing languages, on the new moment's length; an `update_clip` call that
 * adds a language: that clip. Every other tool, and a card without drafts: 0.
 */
export async function translationUsdForCard(db: Db, action: AskAction, edits?: { id: string; args: unknown }[]): Promise<number> {
  const payload = action.kind === "tool_approval" ? parseApprovalPayload(action.payload) : null;
  if (!payload) return 0;
  const message = await getAskMessage(db, action.messageId);
  const session = message ? await getSession(db, message.sessionId) : null;
  if (!session) return 0;
  const cost = (ms: number, language: string) => estimateTranslationUsd(ms, language !== session.language);
  let usd = 0;
  for (const call of payload.calls) {
    const edited = edits?.find((e) => e.id === call.id)?.args;
    if (call.name === "make_clip_package") {
      const args = (edited ?? call.args) as { subtitles?: unknown } | null;
      const language = edited !== undefined || !call.package ? args?.subtitles : call.package.subtitles;
      if (typeof language !== "string" || !language) continue;
      const lengths = edited === undefined && call.package ? call.package.clips.map((c) => c.endMs - c.startMs) : editedLengths(args);
      for (const ms of lengths) usd += cost(ms, language);
    } else if (call.name === "replace_clip") {
      // The clip keeps its subtitle languages and every draft is made again for the new moment: priced on the edited
      // times, else the card's snapped range, else the clip's current length (an upper bound).
      const args = call.args as { clipId?: unknown } | null;
      const clipId = typeof args?.clipId === "string" ? args.clipId : call.clips?.[0]?.id;
      if (!clipId) continue;
      const clip = await getClip(db, clipId).catch(() => null);
      if (!clip || clip.sessionId !== session.id) continue;
      const edit = edited !== undefined ? editedLengths({ clips: [edited] })[0] : undefined;
      const ms = edit ? edit : call.range ? call.range.endMs - call.range.startMs : clip.endMs - clip.startMs;
      for (const track of await listTracks(db, clip.id)) usd += cost(ms, track.language);
    } else if (call.name === "update_clip") {
      const args = call.args as { clipId?: unknown; addSubtitles?: unknown } | null;
      const language = typeof args?.addSubtitles === "string" ? args.addSubtitles.trim() : "";
      if (!language || typeof args?.clipId !== "string") continue;
      const clip = await getClip(db, args.clipId).catch(() => null);
      if (clip && clip.sessionId === session.id) usd += cost(clip.endMs - clip.startMs, language);
    }
  }
  return usd;
}
