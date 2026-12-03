import { createHash } from "node:crypto";
import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import type { MomentWithHighlights } from "../analysisTypes.ts";
import { saveMoments, type NewMoment } from "./analysis.ts";
import { topicForStart } from "../moments.ts";
import { attachWords } from "../subtitleText.ts";
import { applyTrackLines, checkTrackLines, trackLinesVersion, type TrackLineInput, type TrackLineProblem } from "../trackLines.ts";
import type {
  AskActionKind, AskAction, AskMessage, AskMessageStatus, AskMessageWithActions, AskRole, Clip, ClipActor, ClipFormat,
  ClipEvent, CardClip, StaleClip, ToolApprovalPayload, ToolApprovalResolution, FindMoreRequest, ProblemReport, ProblemTargetKind, RenderStatus, SelectionStatus, Track, TrackCue, TrackStatus, CueWord,
} from "../personalTypes.ts";
import { GRANULARITY, ProfileIdSchema, type Granularity } from "../profiles.ts";
import { defaultSubtitlePosition, type SubtitlePosition, type SubtitleStyle } from "../subtitleStyle.ts";
import type { Db } from "./client.ts";
import {
  askActions, askMessages, analysisVersions, clipEvents, clips, findMoreRequests, momentHighlights, moments, problemReports, selections, sessions, subtitleTracks,
  topics,
} from "./schema.ts";

/** An Ask write was planned on a clip version that no longer holds, or the clip is gone. */
export class StaleClipError extends Error {
  constructor(readonly clipId: string) {
    super(`Clip changed or removed: ${clipId}`);
    this.name = "StaleClipError";
  }
}

/** `applyClipUpdate` was asked to rename a clip whose title is the official analysis's (only clips the owner or Ask made can be renamed). */
export class ClipTitleNotOwnError extends Error {
  constructor(readonly clipId: string) {
    super(`The title of clip ${clipId} comes from the analysis`);
    this.name = "ClipTitleNotOwnError";
  }
}

const bumpVersion = { editVersion: sql`${clips.editVersion} + 1` };

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Conn = Db | Tx;

// ---------------------------------------------------------------- personal moments

function granularityFor(lenMs: number): Granularity {
  const ids = Object.keys(GRANULARITY) as Granularity[];
  const dist = (r: [number, number]) => (lenMs < r[0] ? r[0] - lenMs : lenMs > r[1] ? lenMs - r[1] : 0);
  const inAccept = ids.filter((g) => dist(GRANULARITY[g].acceptMs) === 0);
  const pool = inAccept.length ? inAccept : ids;
  const key = (g: Granularity) => (inAccept.length ? dist(GRANULARITY[g].targetMs) : dist(GRANULARITY[g].acceptMs));
  return pool.reduce((best, g) => (key(g) < key(best) ? g : best));
}

export async function createPersonalMoment(
  db: Conn,
  a: { analysisId: string; ownerId: string; startMs: number; endMs: number; title: string; origin: "ask" | "user" },
): Promise<MomentWithHighlights> {
  // The topic holding its start, else the nearest one: never "no topic" (shown apart) while the analysis has topics.
  const all = await db.select({ id: topics.id, startMs: topics.startMs, endMs: topics.endMs }).from(topics).where(eq(topics.analysisId, a.analysisId));
  const topic = topicForStart(all, a.startMs);
  const [row] = await db
    .insert(moments)
    .values({
      analysisId: a.analysisId,
      topicId: topic?.id ?? null,
      granularity: granularityFor(a.endMs - a.startMs),
      startMs: a.startMs,
      endMs: a.endMs,
      title: a.title,
      why: "",
      relevance: 0,
      ownerId: a.ownerId,
      origin: a.origin,
    })
    .returning();
  return { ...row!, highlights: [] };
}

export async function listPersonalMoments(db: Db, ownerId: string, analysisId: string): Promise<MomentWithHighlights[]> {
  const rows = await db
    .select()
    .from(moments)
    .where(and(eq(moments.analysisId, analysisId), eq(moments.ownerId, ownerId)))
    .orderBy(asc(moments.startMs), asc(moments.id));
  // Only "Find more" moments carry highlight types (the model's picks); Ask and user moments have none.
  const found = rows.filter((r) => r.origin === "find_more").map((r) => r.id);
  const tags = found.length ? await db.select().from(momentHighlights).where(inArray(momentHighlights.momentId, found)) : [];
  return rows.map((r) => ({ ...r, highlights: tags.filter((h) => h.momentId === r.id).map(({ type, method, value }) => ({ type, method, value })) }));
}

// ---------------------------------------------------------------- find more

const activeFindMore = ["pending", "running"] as const;

/**
 * Asks for a "Find more" run: creates the request, or resets a `done`/`failed` one to `pending` (its earlier moments stay
 * until the new run replaces them). null while one is `pending` or `running`: the caller must not send a second job.
 */
export async function requestFindMore(
  db: Db,
  a: { ownerId: string; analysisId: string; personId: string },
): Promise<FindMoreRequest | null> {
  const [row] = await db
    .insert(findMoreRequests)
    .values({ ...a, status: "pending" })
    .onConflictDoUpdate({
      target: [findMoreRequests.ownerId, findMoreRequests.analysisId, findMoreRequests.personId],
      set: { status: "pending", error: null, momentCount: 0, updatedAt: new Date() },
      setWhere: inArray(findMoreRequests.status, ["done", "failed"]),
    })
    .returning();
  return row ?? null;
}

/** pending → running; false when it isn't pending (already taken, or gone). */
export async function claimFindMore(db: Db, id: string): Promise<boolean> {
  const rows = await db
    .update(findMoreRequests)
    .set({ status: "running" })
    .where(and(eq(findMoreRequests.id, id), eq(findMoreRequests.status, "pending")))
    .returning({ id: findMoreRequests.id });
  return rows.length > 0;
}

/**
 * Stores the run's moments as the owner's `find_more` moments and marks the request `done`, in one transaction. This
 * request's earlier moments go first, except those with a selection or a live clip; other people's and Ask's moments stay. Returns the
 * count, or 0 and stores nothing when the request isn't `running` any more.
 */
export async function finishFindMore(db: Db, id: string, rows: NewMoment[]): Promise<number> {
  return db.transaction(async (tx) => {
    const t = tx as unknown as Db;
    const [req] = await tx
      .update(findMoreRequests)
      .set({ status: "done", error: null, momentCount: rows.length })
      .where(and(eq(findMoreRequests.id, id), eq(findMoreRequests.status, "running")))
      .returning();
    if (!req) return 0;
    // Earlier moments go, except those the owner has a selection on (any status) or a clip made from (even a deleted one, which undo can restore): their work is never deleted.
    await tx.delete(moments).where(and(eq(moments.findMoreRequestId, id), sql`not exists (select 1 from selections s where s.moment_id = ${moments.id})
      and not exists (select 1 from clips c where c.moment_id = ${moments.id})`));
    await saveMoments(
      t,
      req.analysisId,
      rows.map((r) => ({ ...r, origin: "find_more" as const, ownerId: req.ownerId, findMoreRequestId: id, insideIdx: undefined })),
    );
    return rows.length;
  });
}

/** Marks a `pending` or `running` request failed with a user-facing message. */
export async function failFindMore(db: Db, id: string, message: string): Promise<void> {
  await db
    .update(findMoreRequests)
    .set({ status: "failed", error: message })
    .where(and(eq(findMoreRequests.id, id), inArray(findMoreRequests.status, [...activeFindMore])));
}

export async function getFindMore(db: Db, a: { ownerId: string; analysisId: string; personId: string }): Promise<FindMoreRequest | null> {
  const [row] = await db
    .select()
    .from(findMoreRequests)
    .where(and(eq(findMoreRequests.ownerId, a.ownerId), eq(findMoreRequests.analysisId, a.analysisId), eq(findMoreRequests.personId, a.personId)));
  return row ?? null;
}

/**
 * Ranges the owner already sees in an analysis version (official moments, their personal ones), for dropping a "Find
 * more" draft that repeats one. This request's own earlier moments count only when they are kept (a selection or a live clip).
 */
export async function listShownRanges(
  db: Db,
  a: { analysisId: string; ownerId: string; requestId: string },
): Promise<{ granularity: Granularity; startMs: number; endMs: number }[]> {
  const rows = await db
    .select({
      granularity: moments.granularity, startMs: moments.startMs, endMs: moments.endMs,
      requestId: moments.findMoreRequestId,
      selected: sql<boolean>`exists (select 1 from selections s where s.moment_id = ${moments.id})
        or exists (select 1 from clips c where c.moment_id = ${moments.id})`,
    })
    .from(moments)
    .where(and(eq(moments.analysisId, a.analysisId), or(isNull(moments.ownerId), eq(moments.ownerId, a.ownerId))));
  return rows.filter((r) => r.requestId !== a.requestId || r.selected).map(({ granularity, startMs, endMs }) => ({ granularity, startMs, endMs }));
}

export async function getFindMoreById(db: Db, id: string): Promise<FindMoreRequest | null> {
  const [row] = await db.select().from(findMoreRequests).where(eq(findMoreRequests.id, id));
  return row ?? null;
}

// ---------------------------------------------------------------- selections

/** `null` removes the row ("proposed"). */
export async function setSelection(db: Db, ownerId: string, momentId: string, status: SelectionStatus | null): Promise<void> {
  if (status === null) {
    await db.delete(selections).where(and(eq(selections.ownerId, ownerId), eq(selections.momentId, momentId)));
    return;
  }
  await db
    .insert(selections)
    .values({ ownerId, momentId, status })
    .onConflictDoUpdate({ target: [selections.ownerId, selections.momentId], set: { status, updatedAt: new Date() } });
}

export async function listSelections(db: Db, ownerId: string, sessionId: string): Promise<Record<string, SelectionStatus>> {
  const rows = await db
    .select({ momentId: selections.momentId, status: selections.status })
    .from(selections)
    .innerJoin(moments, eq(moments.id, selections.momentId))
    .innerJoin(analysisVersions, eq(analysisVersions.id, moments.analysisId))
    .where(and(eq(selections.ownerId, ownerId), eq(analysisVersions.sessionId, sessionId)));
  return Object.fromEntries(rows.map((r) => [r.momentId, r.status]));
}

/**
 * The owner's selections in a session, counted per analysis version. Selections are per moment, so after a re-analysis
 * the ones on an older version's moments no longer show; the Full briefing names them with this.
 */
export async function countSelectionsByAnalysis(
  db: Db,
  ownerId: string,
  sessionId: string,
): Promise<{ analysisId: string; version: number; count: number }[]> {
  return db
    .select({ analysisId: analysisVersions.id, version: analysisVersions.version, count: sql<number>`count(*)::int` })
    .from(selections)
    .innerJoin(moments, eq(moments.id, selections.momentId))
    .innerJoin(analysisVersions, eq(analysisVersions.id, moments.analysisId))
    .where(and(eq(selections.ownerId, ownerId), eq(analysisVersions.sessionId, sessionId)))
    .groupBy(analysisVersions.id, analysisVersions.version);
}

// ---------------------------------------------------------------- moment checks

/** A claim older than this is presumed lost (its job died) and may be taken again. */
const CHECK_CLAIM_MS = 10 * 60_000;

/**
 * Compare-and-set before sending `moment.check` (R29): true only for the caller that may send it — the moment has no
 * checks and no claim younger than 10 minutes. pg-boss's singletonKey doesn't dedupe on our standard queues.
 */
export async function claimMomentCheck(db: Db, momentId: string): Promise<boolean> {
  const now = new Date();
  const rows = await db
    .update(moments)
    .set({ checksRequestedAt: now })
    .where(
      and(
        eq(moments.id, momentId),
        isNull(moments.checks),
        or(isNull(moments.checksRequestedAt), lt(moments.checksRequestedAt, new Date(now.getTime() - CHECK_CLAIM_MS))),
      ),
    )
    .returning({ id: moments.id });
  return rows.length > 0;
}

/** Drops a claim whose job couldn't be sent or gave up, so the next request (e.g. "Check again") can claim it. */
export async function releaseMomentCheck(db: Db, momentId: string): Promise<void> {
  await db.update(moments).set({ checksRequestedAt: null }).where(and(eq(moments.id, momentId), isNull(moments.checks)));
}

// ---------------------------------------------------------------- clips

export type ClipPatch = Partial<
  Pick<Clip, "startMs" | "endMs" | "format" | "cropOffset" | "subtitleStyle" | "subtitlePosition" | "subtitleHighlight" | "credit" | "noCreditNeeded" | "warningsAck" | "protectedAck">
>;

const alive = isNull(clips.deletedAt);

async function lockClip(tx: Tx, id: string): Promise<Clip | null> {
  const [row] = await tx.select().from(clips).where(eq(clips.id, id)).for("update");
  return row ?? null;
}

/** A bounds/format/crop change makes a finished render and its burned subtitle tracks out of date. */
async function staleIfDone(tx: Tx, clipId: string): Promise<void> {
  await tx
    .update(clips)
    .set({ renderStatus: "stale" })
    .where(and(eq(clips.id, clipId), eq(clips.renderStatus, "done")));
  await staleBurnsIfDone(tx, clipId);
}

/** A subtitle style or position change only affects the burned-in videos: the plain render stays valid. */
async function staleBurnsIfDone(tx: Tx, clipId: string): Promise<void> {
  await tx
    .update(subtitleTracks)
    .set({ burnStatus: "stale" })
    .where(and(eq(subtitleTracks.clipId, clipId), eq(subtitleTracks.burnStatus, "done")));
}

/**
 * Cues are clip-relative, so a bounds change outdates every `ready` track built for other bounds and clears its
 * approval (R27). An `outdated` track whose built range matches again (an undo) comes back as `ready`, unapproved.
 */
async function outdateTracks(tx: Tx, clipId: string, bounds: { startMs: number; endMs: number }): Promise<void> {
  const same = and(eq(subtitleTracks.builtStartMs, bounds.startMs), eq(subtitleTracks.builtEndMs, bounds.endMs));
  await tx
    .update(subtitleTracks)
    .set({ status: "outdated", approvedAt: null })
    .where(and(eq(subtitleTracks.clipId, clipId), eq(subtitleTracks.status, "ready"), sql`not coalesce(${same}, false)`));
  await tx
    .update(subtitleTracks)
    .set({ status: "ready", approvedAt: null })
    .where(and(eq(subtitleTracks.clipId, clipId), eq(subtitleTracks.status, "outdated"), same));
}

/**
 * The track and acknowledgement side of a bounds change, in the caller's transaction: the tracks (outdated, R27) and
 * the warnings acknowledgement (R28: checks were made for the original cut). A finished render and its burns are
 * staled separately (`staleIfDone`); a burn still queued or rendering is caught by the burn job and `finishTrackBurn`.
 */
async function afterBoundsChange(tx: Tx, clipId: string, bounds: { startMs: number; endMs: number }): Promise<void> {
  await tx.update(clips).set({ warningsAck: false }).where(eq(clips.id, clipId));
  await outdateTracks(tx, clipId, bounds);
}

type NewClip = { sessionId: string; ownerId: string; momentId?: string | null; startMs: number; endMs: number; actor: ClipActor; format?: ClipFormat };

async function insertClip(tx: Tx, a: NewClip): Promise<Clip> {
  // The style of the clip whose style was set (or that was created) last: render writes bump updated_at, so not that.
  const [last] = await tx
    .select({ subtitleStyle: clips.subtitleStyle, subtitleHighlight: clips.subtitleHighlight })
    .from(clipEvents)
    .innerJoin(clips, eq(clips.id, clipEvents.clipId))
    .where(and(eq(clips.ownerId, a.ownerId), alive, inArray(clipEvents.kind, ["style", "create"])))
    .orderBy(desc(clipEvents.at), desc(clipEvents.id))
    .limit(1);
  // The credit typed once is the session's default: the one saved last on a live clip here (`creditSetAt`).
  const [remembered] = await tx
    .select({ credit: clips.credit })
    .from(clips)
    .where(and(
      eq(clips.ownerId, a.ownerId), eq(clips.sessionId, a.sessionId), alive,
      isNotNull(clips.creditSetAt),
    ))
    .orderBy(desc(clips.creditSetAt), desc(clips.id))
    .limit(1);
  const [sess] = await tx.select({ profile: sessions.profile }).from(sessions).where(eq(sessions.id, a.sessionId));
  const profile = ProfileIdSchema.safeParse(sess?.profile);
  const [row] = await tx
    .insert(clips)
    .values({
      sessionId: a.sessionId,
      ownerId: a.ownerId,
      momentId: a.momentId ?? null,
      startMs: a.startMs,
      endMs: a.endMs,
      ...(a.format ? { format: a.format } : {}),
      subtitleStyle: last?.subtitleStyle ?? "yellow",
      subtitleHighlight: last?.subtitleHighlight ?? false,
      subtitlePosition: profile.success ? defaultSubtitlePosition(profile.data) : "bottom",
      credit: remembered?.credit?.trim() ? remembered.credit : null, // a cleared line was the last word: no default
    })
    .returning();
  await tx.insert(clipEvents).values({
    clipId: row!.id,
    actor: a.actor,
    kind: "create",
    before: null,
    after: { startMs: a.startMs, endMs: a.endMs, momentId: a.momentId ?? null },
  });
  return row!;
}

export async function createClip(db: Db, a: NewClip): Promise<Clip> {
  return db.transaction((tx) => insertClip(tx, a));
}

/**
 * "Confirm selection": one live clip per moment (bounds = the moment's). Serialised per session by an advisory
 * lock, so parallel confirms insert each missing clip once. Returns the clips of the given moments.
 */
export async function confirmClips(
  db: Db,
  ownerId: string,
  sessionId: string,
  wanted: { id: string; startMs: number; endMs: number }[],
): Promise<Clip[]> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${sessionId}))`);
    const live = await tx
      .select()
      .from(clips)
      .where(and(eq(clips.ownerId, ownerId), eq(clips.sessionId, sessionId), alive));
    const byMoment = new Map(
      live.flatMap((c) => [...(c.momentId ? [c.momentId] : []), ...c.mergedMomentIds].map((id) => [id, c] as const)),
    );
    const out: Clip[] = [];
    for (const m of wanted) {
      let clip = byMoment.get(m.id);
      if (!clip) {
        clip = await insertClip(tx, { sessionId, ownerId, momentId: m.id, startMs: m.startMs, endMs: m.endMs, actor: "user" });
        byMoment.set(m.id, clip);
      }
      if (!out.some((c) => c.id === clip.id)) out.push(clip);
    }
    return out;
  });
}

export type MergeResult = { ok: true; clip: Clip; absorbedId: string } | { ok: false; reason: "not_found" | "not_touching" | "contained" };

/**
 * Merges two clips of one session that overlap partly or touch into the earlier one (by start, then creation): it
 * spans both, remembers the absorbed clip's moments, and the later clip is soft-deleted. Undoing the survivor's `merge`
 * event restores both.
 */
export async function mergeClips(db: Db, ownerId: string, clipIds: [string, string], actor: ClipActor): Promise<MergeResult> {
  return db.transaction(async (tx): Promise<MergeResult> => {
    const [peek] = await tx.select({ sessionId: clips.sessionId }).from(clips).where(and(eq(clips.id, clipIds[0]), alive));
    if (!peek) return { ok: false, reason: "not_found" };
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${peek.sessionId}))`);
    const rows: Clip[] = [];
    for (const id of [...clipIds].sort()) {
      const row = await lockClip(tx, id);
      if (!row || row.deletedAt || row.ownerId !== ownerId || row.sessionId !== peek.sessionId) return { ok: false, reason: "not_found" };
      rows.push(row);
    }
    if (rows.length !== 2 || rows[0]!.id === rows[1]!.id) return { ok: false, reason: "not_found" };
    // The survivor is chosen in SQL (microsecond created_at) by the same rule as `listClips`: (startMs, createdAt, id).
    const order = await tx
      .select({ id: clips.id })
      .from(clips)
      .where(inArray(clips.id, rows.map((r) => r.id)))
      .orderBy(asc(clips.startMs), asc(clips.createdAt), asc(clips.id));
    const [first, second] = order.map((o) => rows.find((r) => r.id === o.id)!) as [Clip, Clip];
    if (first.endMs < second.startMs) return { ok: false, reason: "not_touching" };
    // One clip inside the other (same start, or the later one ends no later): merging would add nothing.
    if (first.startMs === second.startMs || second.endMs <= first.endMs) return { ok: false, reason: "contained" };
    const bounds = { startMs: first.startMs, endMs: second.endMs };
    const merged = [...new Set([...first.mergedMomentIds, ...(second.momentId ? [second.momentId] : []), ...second.mergedMomentIds])]
      .filter((id) => id !== first.momentId);
    const now = new Date();
    await tx.update(clips).set({ ...bounds, mergedMomentIds: merged, updatedAt: now, ...bumpVersion }).where(eq(clips.id, first.id));
    await tx.update(clips).set({ deletedAt: now, updatedAt: now }).where(eq(clips.id, second.id));
    await tx.insert(clipEvents).values({
      clipId: first.id,
      actor,
      kind: "merge",
      before: { startMs: first.startMs, endMs: first.endMs, mergedMomentIds: first.mergedMomentIds },
      after: { ...bounds, mergedMomentIds: merged, absorbedClipId: second.id },
    });
    await afterBoundsChange(tx, first.id, bounds);
    await staleIfDone(tx, first.id);
    const [fresh] = await tx.select().from(clips).where(eq(clips.id, first.id));
    return { ok: true, clip: fresh!, absorbedId: second.id };
  });
}

/** The clips whose creation event was by Ask (a later Ask edit of a user's clip doesn't count). */
export async function clipsMadeByAsk(db: Db, clipIds: string[]): Promise<Set<string>> {
  if (clipIds.length === 0) return new Set();
  const rows = await db
    .select({ clipId: clipEvents.clipId })
    .from(clipEvents)
    .where(and(inArray(clipEvents.clipId, clipIds), eq(clipEvents.kind, "create"), eq(clipEvents.actor, "ask")));
  return new Set(rows.map((r) => r.clipId));
}

export async function listClips(db: Db, ownerId: string, sessionId: string): Promise<Clip[]> {
  return db
    .select()
    .from(clips)
    .where(and(eq(clips.ownerId, ownerId), eq(clips.sessionId, sessionId), alive))
    .orderBy(asc(clips.startMs), asc(clips.createdAt), asc(clips.id));
}

/** A clip as the Sessions page shows it in a row's clips strip. */
export interface ClipPreview {
  id: string;
  sessionId: string;
  startMs: number;
  endMs: number;
  format: ClipFormat;
  merged: boolean;
  rendered: boolean;
  /** The clip's moment thumbnail, when it has one. */
  thumbKey: string | null;
  momentId: string | null;
  /** Its subtitle tracks' languages, sorted. */
  languages: string[];
  /** The session has no picture (an audio-only file): its renders show a waveform. */
  audio: boolean;
}

/** Live clips of these sessions, each session's in Prepare order (`listClips`). */
export async function listClipPreviews(db: Db, ownerId: string, sessionIds: string[]): Promise<ClipPreview[]> {
  if (sessionIds.length === 0) return [];
  const rows = await db
    .select({
      id: clips.id, sessionId: clips.sessionId, startMs: clips.startMs, endMs: clips.endMs, format: clips.format,
      mergedMomentIds: clips.mergedMomentIds, renderStatus: clips.renderStatus, momentId: clips.momentId, thumbKey: moments.thumbKey,
      hasVideo: sessions.hasVideo,
    })
    .from(clips)
    .innerJoin(sessions, eq(sessions.id, clips.sessionId))
    .leftJoin(moments, eq(moments.id, clips.momentId))
    .where(and(eq(clips.ownerId, ownerId), inArray(clips.sessionId, sessionIds), alive))
    .orderBy(asc(clips.sessionId), asc(clips.startMs), asc(clips.createdAt), asc(clips.id));
  const tracks = rows.length === 0
    ? []
    : await db
        .select({ clipId: subtitleTracks.clipId, language: subtitleTracks.language })
        .from(subtitleTracks)
        .where(inArray(subtitleTracks.clipId, rows.map((r) => r.id)));
  const languagesByClip = new Map<string, string[]>();
  for (const t of tracks) {
    const list = languagesByClip.get(t.clipId);
    if (list) list.push(t.language);
    else languagesByClip.set(t.clipId, [t.language]);
  }
  return rows.map((r) => ({
    id: r.id, sessionId: r.sessionId, startMs: r.startMs, endMs: r.endMs, format: r.format,
    merged: r.mergedMomentIds.length > 0, rendered: r.renderStatus === "done",
    thumbKey: r.thumbKey ?? null, momentId: r.momentId,
    languages: (languagesByClip.get(r.id) ?? []).sort(),
    audio: !r.hasVideo,
  }));
}

/** Deleted clips are not returned. */
export async function getClip(db: Db, id: string): Promise<Clip | null> {
  const [row] = await db.select().from(clips).where(and(eq(clips.id, id), alive));
  return row ?? null;
}

/**
 * The clips of an approval card that changed since it was made: gone, deleted, not this owner's, or at another edit
 * version. One entry per such clip, in card order.
 */
export async function staleCardClips(db: Db, ownerId: string, cardClips: CardClip[]): Promise<StaleClip[]> {
  const out: StaleClip[] = [];
  for (const c of cardClips) {
    const row = await getClipAny(db, c.id);
    if (!row || row.deletedAt || row.ownerId !== ownerId) out.push({ n: c.n, removed: true });
    else if (row.editVersion !== c.version) out.push({ n: c.n, removed: false });
  }
  return out;
}

/** Like `getClip` but also returns a soft-deleted clip (undo needs to find it). */
export async function getClipAny(db: Db, id: string): Promise<Clip | null> {
  const [row] = await db.select().from(clips).where(eq(clips.id, id));
  return row ?? null;
}

export async function updateClip(db: Db, id: string, patch: ClipPatch, actor: ClipActor, opts?: { expectVersion?: number }): Promise<Clip> {
  return db.transaction(async (tx) => {
    const before = await lockClip(tx, id);
    if (opts?.expectVersion !== undefined && (!before || before.deletedAt || before.editVersion !== opts.expectVersion)) throw new StaleClipError(id);
    if (!before || before.deletedAt) throw new Error(`Clip not found: ${id}`);
    const changed = <K extends keyof ClipPatch>(k: K) => patch[k] !== undefined && patch[k] !== before[k];
    const boundsChanged = changed("startMs") || changed("endMs");
    const formatChanged = changed("format") || changed("cropOffset");
    const styleChanged = changed("subtitleStyle") || changed("subtitlePosition") || changed("subtitleHighlight");
    const creditChanged = changed("credit") || changed("noCreditNeeded");
    const [row] = await tx
      .update(clips)
      .set({ ...patch, updatedAt: new Date(), ...(changed("credit") ? { creditSetAt: new Date() } : {}), ...(boundsChanged || formatChanged || creditChanged ? bumpVersion : {}) })
      .where(eq(clips.id, id))
      .returning();
    if (boundsChanged) {
      await tx.insert(clipEvents).values({
        clipId: id,
        actor,
        kind: "bounds",
        before: { startMs: before.startMs, endMs: before.endMs },
        after: { startMs: row!.startMs, endMs: row!.endMs },
      });
    }
    if (formatChanged) {
      await tx.insert(clipEvents).values({
        clipId: id,
        actor,
        kind: "format",
        before: { format: before.format, cropOffset: before.cropOffset },
        after: { format: row!.format, cropOffset: row!.cropOffset },
      });
    }
    if (styleChanged) {
      await tx.insert(clipEvents).values({
        clipId: id,
        actor,
        kind: "style",
        before: { subtitleStyle: before.subtitleStyle, subtitlePosition: before.subtitlePosition, subtitleHighlight: before.subtitleHighlight },
        after: { subtitleStyle: row!.subtitleStyle, subtitlePosition: row!.subtitlePosition, subtitleHighlight: row!.subtitleHighlight },
      });
    }
    if (boundsChanged) await afterBoundsChange(tx, id, row!);
    if (styleChanged) await staleBurnsIfDone(tx, id);
    if (boundsChanged || formatChanged || creditChanged) {
      await staleIfDone(tx, id);
      const [fresh] = await tx.select().from(clips).where(eq(clips.id, id));
      return fresh!;
    }
    return row!;
  });
}

/**
 * Ask's `update_clip`: format (the crop goes back to the centre), credit line, title and one new subtitle language in
 * one transaction, one `update` event and one version bump. The title is the clip's moment's, so it is renamed only
 * when that moment is this owner's own, else `ClipTitleNotOwnError` (nothing is written). A new language is a
 * `preparing` track; the caller claims and sends its job. `expectVersion` guards a card planned on an older version.
 */
export async function applyClipUpdate(
  db: Db,
  a: { clipId: string; ownerId: string; format?: ClipFormat; credit?: string | null; title?: string; addLanguage?: string; actor: ClipActor; expectVersion?: number },
): Promise<{ clip: Clip; trackId: string | null }> {
  return db.transaction(async (tx) => {
    const before = await lockClip(tx, a.clipId);
    if (a.expectVersion !== undefined && (!before || before.deletedAt || before.editVersion !== a.expectVersion)) throw new StaleClipError(a.clipId);
    if (!before || before.deletedAt || before.ownerId !== a.ownerId) throw new Error(`Clip not found: ${a.clipId}`);
    let titleBefore: { momentId: string; title: string } | undefined;
    if (a.title !== undefined) {
      const [moment] = before.momentId ? await tx.select().from(moments).where(eq(moments.id, before.momentId)) : [];
      if (!moment || moment.ownerId !== a.ownerId) throw new ClipTitleNotOwnError(a.clipId);
      titleBefore = { momentId: moment.id, title: moment.title };
    }
    const patch: Partial<typeof clips.$inferInsert> = {};
    if (a.format !== undefined && a.format !== before.format) {
      patch.format = a.format;
      patch.cropOffset = 0;
    }
    const creditChanged = a.credit !== undefined && a.credit !== before.credit;
    if (creditChanged) {
      patch.credit = a.credit;
      patch.creditSetAt = new Date();
    }
    let trackId: string | null = null;
    if (a.addLanguage !== undefined) {
      const [track] = await tx.insert(subtitleTracks).values({ clipId: a.clipId, language: a.addLanguage }).onConflictDoNothing().returning();
      if (!track) throw new Error(`Clip ${a.clipId} already has a ${a.addLanguage} track`);
      trackId = track.id;
    }
    if (titleBefore && a.title !== titleBefore.title) await tx.update(moments).set({ title: a.title! }).where(eq(moments.id, titleBefore.momentId));
    await tx.update(clips).set({ ...patch, updatedAt: new Date(), ...bumpVersion }).where(eq(clips.id, a.clipId));
    if (patch.format !== undefined || creditChanged) await staleIfDone(tx, a.clipId);
    const [fresh] = await tx.select().from(clips).where(eq(clips.id, a.clipId));
    const snapshot = (c: Clip) => ({ format: c.format, cropOffset: c.cropOffset, credit: c.credit, creditSetAt: c.creditSetAt });
    await tx.insert(clipEvents).values({
      clipId: a.clipId,
      actor: a.actor,
      kind: "update",
      before: { ...snapshot(before), ...(titleBefore ? { title: titleBefore } : {}) },
      after: { ...snapshot(fresh!), ...(a.title !== undefined ? { title: { momentId: titleBefore!.momentId, title: a.title } } : {}), addedTrackId: trackId },
    });
    return { clip: fresh!, trackId };
  });
}

type ReplaceSnapshotTrack = Omit<Track, "approvedAt" | "updatedAt"> & { approvedAt: string | null; updatedAt: string };

/**
 * Ask's `replace_clip`: the clip keeps its id (its place in the list), format, crop, credit, style and languages, and
 * moves to a new personal moment (origin `ask`, approved) with the new bounds, in one transaction under the session
 * lock. The old moment, and a merge survivor's absorbed moments (`mergedMomentIds`, cleared), go back to undecided
 * (else "Prepare clips" would bring them back as other clips, or this clip would keep covering them). Its tracks
 * are deleted and one `preparing` track per language inserted (the caller claims and sends their jobs); a finished
 * render goes stale. One `replace` event holds everything `undoLastEvent` needs to restore the old clip exactly.
 */
export async function replaceClipMoment(
  db: Db,
  a: { clipId: string; ownerId: string; analysisId: string; startMs: number; endMs: number; title: string; actor: ClipActor; expectVersion?: number },
): Promise<{ clip: Clip; momentId: string; trackIds: string[] }> {
  return db.transaction(async (tx) => {
    const [peek] = await tx.select({ sessionId: clips.sessionId }).from(clips).where(eq(clips.id, a.clipId));
    if (!peek) throw a.expectVersion !== undefined ? new StaleClipError(a.clipId) : new Error(`Clip not found: ${a.clipId}`);
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${peek.sessionId}))`);
    const before = await lockClip(tx, a.clipId);
    if (a.expectVersion !== undefined && (!before || before.deletedAt || before.editVersion !== a.expectVersion)) throw new StaleClipError(a.clipId);
    if (!before || before.deletedAt || before.ownerId !== a.ownerId) throw new Error(`Clip not found: ${a.clipId}`);
    const oldTracks = await tx.select().from(subtitleTracks).where(eq(subtitleTracks.clipId, a.clipId)).orderBy(asc(subtitleTracks.language));
    let oldSelection: SelectionStatus | null = null;
    if (before.momentId) {
      const [sel] = await tx.select({ status: selections.status }).from(selections).where(and(eq(selections.ownerId, a.ownerId), eq(selections.momentId, before.momentId)));
      oldSelection = sel?.status ?? null;
      await tx.delete(selections).where(and(eq(selections.ownerId, a.ownerId), eq(selections.momentId, before.momentId)));
    }
    // A merge survivor's absorbed moments leave with the old cut: the clip no longer covers them, so they go back to
    // undecided too (else they would look clipped, and skipping one would dismiss this clip).
    const mergedSelections: Record<string, SelectionStatus> = {};
    if (before.mergedMomentIds.length > 0) {
      const rows = await tx
        .select({ momentId: selections.momentId, status: selections.status })
        .from(selections)
        .where(and(eq(selections.ownerId, a.ownerId), inArray(selections.momentId, before.mergedMomentIds)));
      for (const r of rows) mergedSelections[r.momentId] = r.status;
      await tx.delete(selections).where(and(eq(selections.ownerId, a.ownerId), inArray(selections.momentId, before.mergedMomentIds)));
    }
    const moment = await createPersonalMoment(tx, { analysisId: a.analysisId, ownerId: a.ownerId, startMs: a.startMs, endMs: a.endMs, title: a.title, origin: "ask" });
    await tx.insert(selections).values({ ownerId: a.ownerId, momentId: moment.id, status: "approved" }).onConflictDoUpdate({ target: [selections.ownerId, selections.momentId], set: { status: "approved", updatedAt: new Date() } });
    await tx.delete(subtitleTracks).where(eq(subtitleTracks.clipId, a.clipId));
    const trackIds: string[] = [];
    for (const t of oldTracks) {
      const [row] = await tx.insert(subtitleTracks).values({ clipId: a.clipId, language: t.language }).returning({ id: subtitleTracks.id });
      trackIds.push(row!.id);
    }
    await tx
      .update(clips)
      .set({ momentId: moment.id, mergedMomentIds: [], startMs: a.startMs, endMs: a.endMs, warningsAck: false, protectedAck: false, updatedAt: new Date(), ...bumpVersion })
      .where(eq(clips.id, a.clipId));
    await staleIfDone(tx, a.clipId);
    await tx.insert(clipEvents).values({
      clipId: a.clipId,
      actor: a.actor,
      kind: "replace",
      before: {
        startMs: before.startMs, endMs: before.endMs, momentId: before.momentId, mergedMomentIds: before.mergedMomentIds, warningsAck: before.warningsAck,
        protectedAck: before.protectedAck, oldSelection, mergedSelections, tracks: oldTracks,
      },
      after: { startMs: a.startMs, endMs: a.endMs, momentId: moment.id },
    });
    const [fresh] = await tx.select().from(clips).where(eq(clips.id, a.clipId));
    return { clip: fresh!, momentId: moment.id, trackIds };
  });
}

/**
 * Soft delete: the row and its events stay so `undoLastEvent` can restore it. Test-only today (no route deletes a
 * clip; merge soft-deletes through `mergeClips`): tests use it to set up a deleted clip and the `delete` undo.
 */
export async function deleteClip(db: Db, id: string, actor: ClipActor): Promise<void> {
  await db.transaction(async (tx) => {
    const before = await lockClip(tx, id);
    if (!before || before.deletedAt) return;
    await tx.update(clips).set({ deletedAt: new Date(), updatedAt: new Date() }).where(eq(clips.id, id));
    await tx.insert(clipEvents).values({ clipId: id, actor, kind: "delete", before: null, after: null });
  });
}

/**
 * Undo of a replace: the personal moment the replace made (origin `ask`, this owner's) goes too, unless a live clip
 * still uses it (as its moment or a merged one) or it still has a selection (the journalist decided on it since).
 */
async function dropOrphanAskMoment(tx: Tx, ownerId: string, momentId: string): Promise<void> {
  await tx.delete(moments).where(and(
    eq(moments.id, momentId),
    eq(moments.ownerId, ownerId),
    eq(moments.origin, "ask"),
    sql`not exists (select 1 from ${clips} where ${clips.ownerId} = ${ownerId} and ${clips.deletedAt} is null and (${clips.momentId} = ${momentId} or ${momentId} = any(${clips.mergedMomentIds})))`,
    sql`not exists (select 1 from ${selections} where ${selections.ownerId} = ${ownerId} and ${selections.momentId} = ${momentId})`,
  ));
}

/**
 * Reverts the most recent not-undone event. Returns the clip after the revert (its `deletedAt` is set when the
 * creation was undone), or null when there was nothing to undo.
 */
export async function undoLastEvent(db: Db, clipId: string): Promise<Clip | null> {
  return db.transaction(async (tx) => {
    // Same session lock as confirmClips/mergeClips, taken before any row lock, so a merge of the same pair cannot deadlock.
    const [peek] = await tx.select({ sessionId: clips.sessionId }).from(clips).where(eq(clips.id, clipId));
    if (!peek) return null;
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${peek.sessionId}))`);
    const clip = await lockClip(tx, clipId);
    if (!clip) return null;
    const [ev] = await tx
      .select()
      .from(clipEvents)
      .where(and(eq(clipEvents.clipId, clipId), isNull(clipEvents.undoneAt)))
      .orderBy(desc(clipEvents.id))
      .limit(1);
    if (!ev) return null;
    // A deleted clip's only legitimate undo is its own delete (an absorbed clip returns with its merge's undo).
    if (clip.deletedAt && ev.kind !== "delete") return null;
    const now = new Date();
    let set: Partial<typeof clips.$inferInsert> = { updatedAt: now, ...(ev.kind === "style" ? {} : { editVersion: bumpVersion.editVersion as unknown as number }) };
    let staleRender = ev.kind === "bounds" || ev.kind === "format" || ev.kind === "merge" || ev.kind === "replace";
    let replacedMomentId: string | null = null;
    if (ev.kind === "bounds" || ev.kind === "format" || ev.kind === "style") {
      set = { ...set, ...(ev.before as object) };
    } else if (ev.kind === "create") {
      set = { ...set, deletedAt: now };
      // An Ask clip approved its moment when it was made; undoing the creation takes that approval back.
      if (clip.momentId) {
        await tx.delete(selections).where(and(
          eq(selections.ownerId, clip.ownerId),
          eq(selections.momentId, clip.momentId),
          eq(selections.status, "approved"),
          inArray(selections.momentId, tx.select({ id: moments.id }).from(moments).where(and(eq(moments.id, clip.momentId), eq(moments.origin, "ask")))),
        ));
      }
    } else if (ev.kind === "update") {
      const b = ev.before as { format: ClipFormat; cropOffset: number; credit: string | null; creditSetAt: string | null; title?: { momentId: string; title: string } };
      const a = ev.after as { addedTrackId?: string | null };
      set = { ...set, format: b.format, cropOffset: b.cropOffset, credit: b.credit, creditSetAt: b.creditSetAt ? new Date(b.creditSetAt) : null };
      // As in applyClipUpdate: only a format, crop or credit that changes back outdates a finished render.
      staleRender = b.format !== clip.format || b.cropOffset !== clip.cropOffset || b.credit !== clip.credit;
      if (b.title) await tx.update(moments).set({ title: b.title.title }).where(eq(moments.id, b.title.momentId));
      if (a.addedTrackId) {
        await tx.delete(subtitleTracks).where(and(
          eq(subtitleTracks.id, a.addedTrackId),
          isNull(subtitleTracks.approvedAt),
          sql`${subtitleTracks.burnStatus} not in ('queued', 'rendering')`,
        ));
      }
    } else if (ev.kind === "replace") {
      const b = ev.before as {
        startMs: number; endMs: number; momentId: string | null; mergedMomentIds?: string[]; warningsAck: boolean; protectedAck: boolean;
        oldSelection: SelectionStatus | null; mergedSelections?: Record<string, SelectionStatus>; tracks: ReplaceSnapshotTrack[];
      };
      const a = ev.after as { momentId: string };
      set = { ...set, startMs: b.startMs, endMs: b.endMs, momentId: b.momentId, mergedMomentIds: b.mergedMomentIds ?? [], warningsAck: b.warningsAck, protectedAck: b.protectedAck };
      replacedMomentId = a.momentId;
      await tx.delete(subtitleTracks).where(eq(subtitleTracks.clipId, clipId));
      for (const t of b.tracks) {
        await tx.insert(subtitleTracks).values({
          ...t,
          clipId,
          approvedAt: t.approvedAt ? new Date(t.approvedAt) : null,
          updatedAt: new Date(),
          burnStatus: t.burnStatus === "done" ? "stale" : t.burnStatus === "queued" || t.burnStatus === "rendering" ? "none" : t.burnStatus,
        });
      }
      await tx.delete(selections).where(and(eq(selections.ownerId, clip.ownerId), eq(selections.momentId, a.momentId), eq(selections.status, "approved")));
      const restore = [...(b.momentId && b.oldSelection ? [[b.momentId, b.oldSelection] as const] : []), ...Object.entries(b.mergedSelections ?? {})];
      for (const [momentId, status] of restore) {
        await tx.insert(selections).values({ ownerId: clip.ownerId, momentId, status }).onConflictDoUpdate({ target: [selections.ownerId, selections.momentId], set: { status, updatedAt: new Date() } });
      }
    } else if (ev.kind === "merge") {
      set = { ...set, ...(ev.before as object) };
      const { absorbedClipId } = ev.after as { absorbedClipId: string };
      await tx.update(clips).set({ deletedAt: null, updatedAt: now }).where(eq(clips.id, absorbedClipId));
    } else {
      set = { ...set, deletedAt: null };
    }
    await tx.update(clips).set(set).where(eq(clips.id, clipId));
    await tx.update(clipEvents).set({ undoneAt: now }).where(eq(clipEvents.id, ev.id));
    if (replacedMomentId) await dropOrphanAskMoment(tx, clip.ownerId, replacedMomentId);
    if (staleRender) await staleIfDone(tx, clipId);
    if (ev.kind === "style") await staleBurnsIfDone(tx, clipId);
    if (ev.kind === "bounds" || ev.kind === "merge") await afterBoundsChange(tx, clipId, ev.before as { startMs: number; endMs: number });
    const [fresh] = await tx.select().from(clips).where(eq(clips.id, clipId));
    return fresh!;
  });
}

export async function listClipEvents(db: Db, clipId: string): Promise<ClipEvent[]> {
  return db.select().from(clipEvents).where(eq(clipEvents.clipId, clipId)).orderBy(asc(clipEvents.id));
}

/** Worker progress/failure markers (`rendering`, `failed`). */
export async function setClipRenderStatus(db: Db, id: string, status: RenderStatus): Promise<void> {
  await db.update(clips).set({ renderStatus: status, updatedAt: new Date() }).where(and(eq(clips.id, id), alive));
}

/** Marks a render failed only while it is still queued or rendering (never overwrites done/stale). */
export async function failClipRender(db: Db, id: string): Promise<void> {
  await db
    .update(clips)
    .set({ renderStatus: "failed", updatedAt: new Date() })
    .where(and(eq(clips.id, id), alive, inArray(clips.renderStatus, ["queued", "rendering"])));
}

/**
 * Atomic claim before enqueueing a render: `queued` only from none, failed or stale, or from a `done` render made before
 * renders wrote the audio copy (no `audio_key`: "Make the audio").
 */
export async function claimClipRender(db: Db, id: string): Promise<boolean> {
  const rows = await db
    .update(clips)
    .set({ renderStatus: "queued", updatedAt: new Date() })
    .where(and(
      eq(clips.id, id),
      alive,
      or(inArray(clips.renderStatus, ["none", "failed", "stale"]), and(eq(clips.renderStatus, "done"), isNull(clips.audioKey))),
    ))
    .returning({ id: clips.id });
  return rows.length > 0;
}

/**
 * Records a finished render in one statement: `done` only if bounds, format, crop and credit are still exactly what was
 * rendered, otherwise `stale`. The keys (video and its audio copy) are stored either way. Null when the clip no longer exists.
 */
export async function finishClipRender(
  db: Db,
  id: string,
  rendered: { startMs: number; endMs: number; format: ClipFormat; cropOffset: number; credit: string | null },
  keys: { renderKey: string; audioKey: string },
): Promise<"done" | "stale" | null> {
  const [row] = await db
    .update(clips)
    .set({
      renderKey: keys.renderKey,
      audioKey: keys.audioKey,
      renderStatus: sql`CASE WHEN ${clips.startMs} = ${rendered.startMs} AND ${clips.endMs} = ${rendered.endMs} AND ${clips.format} = ${rendered.format} AND ${clips.cropOffset} = ${rendered.cropOffset} AND ${clips.credit} IS NOT DISTINCT FROM ${rendered.credit}::text THEN 'done' ELSE 'stale' END`,
      updatedAt: new Date(),
    })
    .where(and(eq(clips.id, id), alive))
    .returning({ renderStatus: clips.renderStatus });
  return row ? (row.renderStatus as "done" | "stale") : null;
}

// ---------------------------------------------------------------- subtitle tracks

/** What a burned-in render depends on: the cue texts plus the clip geometry, credit and subtitle look. */
export function burnSignature(
  track: { cues: TrackCue[] },
  clip: {
    startMs: number; endMs: number; format: ClipFormat; cropOffset: number; credit: string | null;
    subtitleStyle: SubtitleStyle; subtitlePosition: SubtitlePosition; subtitleHighlight?: boolean;
  },
): string {
  const { startMs, endMs, format, cropOffset, credit, subtitleStyle, subtitlePosition, subtitleHighlight } = clip;
  // The highlight joins the signature only when on, so burns made before it existed keep their signature.
  return createHash("sha1")
    .update(JSON.stringify({
      texts: track.cues.map((c) => c.text), times: track.cues.map((c) => [c.startMs, c.endMs]), startMs, endMs, format, cropOffset, credit, subtitleStyle, subtitlePosition,
      ...(subtitleHighlight ? { subtitleHighlight } : {}),
    }))
    .digest("hex");
}

export async function getTrack(db: Db, id: string): Promise<Track | null> {
  const [row] = await db.select().from(subtitleTracks).where(eq(subtitleTracks.id, id));
  return row ?? null;
}

export async function listTracks(db: Db, clipId: string): Promise<Track[]> {
  return db.select().from(subtitleTracks).where(eq(subtitleTracks.clipId, clipId)).orderBy(asc(subtitleTracks.language));
}

/** Null if the clip already has a track in this language. */
export async function createTrack(db: Db, clipId: string, language: string, opts?: { rebuild?: boolean }): Promise<Track | null> {
  return db.transaction(async (tx) => {
    const [row] = await tx.insert(subtitleTracks).values({ clipId, language }).onConflictDoNothing().returning();
    // A rebuild of the same language doesn't change what the clip carries.
    if (row && !opts?.rebuild) await tx.update(clips).set(bumpVersion).where(eq(clips.id, clipId));
    return row ?? null;
  });
}

/** Removes a track that never got going (its prepare job couldn't be queued); only while `preparing`. */
export async function deleteTrack(db: Db, id: string): Promise<void> {
  await db.transaction(async (tx) => {
    const rows = await tx
      .delete(subtitleTracks)
      .where(and(eq(subtitleTracks.id, id), eq(subtitleTracks.status, "preparing")))
      .returning({ clipId: subtitleTracks.clipId });
    if (rows[0]) await tx.update(clips).set(bumpVersion).where(eq(clips.id, rows[0].clipId));
  });
}

/**
 * Removes a failed or outdated track so the language can be built again ("Try again", "Rebuild"); with `ready`, a
 * ready one too (Rebuild on a finished track: its edits and approval go with it). A burn still being made keeps the
 * row, so this never races a burn. True when a row was deleted.
 */
export async function deleteFailedTrack(db: Db, id: string, opts?: { ready?: boolean }): Promise<boolean> {
  const rows = await db
    .delete(subtitleTracks)
    .where(
      and(
        eq(subtitleTracks.id, id),
        inArray(subtitleTracks.status, opts?.ready ? ["failed", "outdated", "ready"] : ["failed", "outdated"]),
        sql`${subtitleTracks.burnStatus} not in ('queued', 'rendering')`,
      ),
    )
    .returning({ id: subtitleTracks.id });
  return rows.length > 0;
}

/**
 * "Remove" on a subtitle language the journalist doesn't want: deletes a track that isn't approved (a draft, a failed
 * or an outdated one) and counts as a clip change (`edit_version`, like adding a language). An approved track must be
 * unapproved first; one still being prepared, or whose burned video is being made, is `busy`. On success the removed
 * row comes back so the caller can delete its files.
 */
export async function removeTrack(db: Db, id: string): Promise<{ removed: Track } | { error: "missing" | "approved" | "busy" }> {
  return db.transaction(async (tx) => {
    const [track] = await tx.select().from(subtitleTracks).where(eq(subtitleTracks.id, id)).for("update");
    if (!track) return { error: "missing" as const };
    if (track.approvedAt !== null) return { error: "approved" as const };
    if (track.status === "preparing" || track.burnStatus === "queued" || track.burnStatus === "rendering") return { error: "busy" as const };
    await tx.delete(subtitleTracks).where(eq(subtitleTracks.id, id));
    await tx.update(clips).set(bumpVersion).where(eq(clips.id, track.clipId));
    return { removed: track };
  });
}

/**
 * Records whether the user wants a burned-in version of this track. A request is a `burnStatus` other than `none`:
 * `stale` means "requested, not built (or out of date)". Asking turns `none` into `stale`; dropping the request
 * turns stale, failed or done into `none`. A burn that is queued or rendering is never touched (the caller checks
 * the returned status). Returns the track, or null when it doesn't exist.
 */
export async function requestTrackBurn(db: Db, id: string, want: boolean): Promise<Track | null> {
  await db
    .update(subtitleTracks)
    .set({ burnStatus: want ? "stale" : "none" })
    .where(and(eq(subtitleTracks.id, id), inArray(subtitleTracks.burnStatus, want ? ["none"] : ["stale", "failed", "done"])));
  return getTrack(db, id);
}

async function lockTrack(tx: Tx, id: string): Promise<Track> {
  const [row] = await tx.select().from(subtitleTracks).where(eq(subtitleTracks.id, id)).for("update");
  if (!row) throw new Error(`Track not found: ${id}`);
  return row;
}

/**
 * Backfill (once): gives a `ready` track's lines the word times of freshly built lines (`attachWords`), under the row
 * lock, changing nothing else (text, approval, burn status). Null when the track is gone or not `ready`.
 */
export async function attachTrackWords(
  db: Db,
  id: string,
  built: { startMs: number; endMs: number; words: CueWord[] }[],
): Promise<{ attached: number; lines: number } | null> {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(subtitleTracks).where(eq(subtitleTracks.id, id)).for("update");
    if (!row || row.status !== "ready") return null;
    const { cues, attached } = attachWords(row.cues, built);
    if (attached > 0) await tx.update(subtitleTracks).set({ cues }).where(eq(subtitleTracks.id, id));
    return { attached, lines: row.cues.length };
  });
}

/**
 * Stores a track's cues. `built` is the clip range they were made for: when the clip's bounds no longer match it (a
 * trim landed while the track was preparing), the track is stored `outdated` instead of `status`. The clip row is
 * locked first (the order updateClip uses: clip, then track), so a trim still in its transaction is waited for.
 */
export async function setTrackCues(
  db: Db,
  id: string,
  cues: TrackCue[],
  status: TrackStatus,
  built?: { startMs: number; endMs: number },
): Promise<Track> {
  return db.transaction(async (tx) => {
    let next = status;
    if (built) {
      const [peek] = await tx.select({ clipId: subtitleTracks.clipId }).from(subtitleTracks).where(eq(subtitleTracks.id, id));
      if (!peek) throw new Error(`Track not found: ${id}`);
      const clip = await lockClip(tx, peek.clipId);
      if (!clip || clip.startMs !== built.startMs || clip.endMs !== built.endMs) next = "outdated";
    }
    const [row] = await tx
      .update(subtitleTracks)
      .set({
        cues,
        status: next,
        ...(built ? { builtStartMs: built.startMs, builtEndMs: built.endMs } : {}),
        error: null,
        approvedAt: null,
        burnStatus: sql`CASE WHEN ${subtitleTracks.burnStatus} = 'done' THEN 'stale' ELSE ${subtitleTracks.burnStatus} END`,
      })
      .where(eq(subtitleTracks.id, id))
      .returning();
    if (!row) throw new Error(`Track not found: ${id}`);
    return row;
  });
}

/** Marks a track that is still `preparing` as failed with a user-facing message; a ready track is never touched. */
export async function failTrack(db: Db, id: string, message: string): Promise<boolean> {
  const rows = await db
    .update(subtitleTracks)
    .set({ status: "failed", error: message })
    .where(and(eq(subtitleTracks.id, id), eq(subtitleTracks.status, "preparing")))
    .returning({ id: subtitleTracks.id });
  return rows.length > 0;
}

/** Clears approval, recomputes `missing`, and outdates a finished burn. */
export async function editTrackCues(db: Db, id: string, edits: { i: number; text: string }[]): Promise<Track> {
  return db.transaction(async (tx) => {
    const track = await lockTrack(tx, id);
    const cues = track.cues.map((c) => ({ ...c }));
    for (const e of edits) {
      const c = cues[e.i];
      if (c) {
        c.text = e.text;
        c.missing = e.text.trim() === "";
      }
    }
    const [row] = await tx
      .update(subtitleTracks)
      .set({
        cues,
        approvedAt: null,
        burnStatus: track.burnStatus === "done" ? "stale" : track.burnStatus,
      })
      .where(eq(subtitleTracks.id, id))
      .returning();
    return row!;
  });
}

/**
 * Saves an edited list of lines (times changed, lines deleted or added) for a `ready` track: `base` is the
 * `trackLinesVersion` of the lines the editor started from, so a list built on lines that changed meanwhile is refused
 * (`changed`). The lines must pass `checkTrackLines` against the clip range the track was built for. Like a text edit,
 * it clears approval and outdates a finished burn.
 */
export async function setTrackLines(
  db: Db,
  id: string,
  lines: TrackLineInput[],
  base: string,
): Promise<{ track: Track } | { error: "not_ready" | "changed" } | { problems: { i: number; problem: TrackLineProblem }[] }> {
  return db.transaction(async (tx) => {
    const track = await lockTrack(tx, id);
    if (track.status !== "ready" || track.builtStartMs === null || track.builtEndMs === null) return { error: "not_ready" as const };
    if (trackLinesVersion(track.cues) !== base) return { error: "changed" as const };
    const problems = checkTrackLines(lines, track.builtEndMs - track.builtStartMs);
    if (problems.length > 0) return { problems };
    const [row] = await tx
      .update(subtitleTracks)
      .set({
        cues: applyTrackLines(track.cues, lines),
        approvedAt: null,
        burnStatus: track.burnStatus === "done" ? "stale" : track.burnStatus,
      })
      .where(eq(subtitleTracks.id, id))
      .returning();
    return { track: row! };
  });
}

/** Approves a `ready` track whose lines are all filled; an outdated (or not yet built) one is `not_ready`. */
export async function approveTrack(db: Db, id: string): Promise<"ok" | "missing_cues" | "not_ready"> {
  return db.transaction(async (tx) => {
    const track = await lockTrack(tx, id);
    if (track.status !== "ready") return "not_ready";
    if (track.cues.length === 0 || track.cues.some((c) => c.missing || c.text.trim() === "")) return "missing_cues";
    await tx.update(subtitleTracks).set({ approvedAt: new Date() }).where(eq(subtitleTracks.id, id));
    return "ok";
  });
}

/**
 * "Undo approval": the lines stay as they are, the track is no longer approved (so the clip fails the export
 * checklist until it is approved again). A burned version is kept: approving the same lines again brings it back.
 * Null unless the track is `ready`.
 */
export async function unapproveTrack(db: Db, id: string): Promise<Track | null> {
  const [row] = await db
    .update(subtitleTracks)
    .set({ approvedAt: null })
    .where(and(eq(subtitleTracks.id, id), eq(subtitleTracks.status, "ready")))
    .returning();
  return row ?? null;
}

/** Burned-in versions exist only for approved tracks that are current (`ready`, not outdated). */
export async function claimTrackBurn(db: Db, id: string): Promise<boolean> {
  const rows = await db
    .update(subtitleTracks)
    .set({ burnStatus: "queued" })
    .where(
      and(
        eq(subtitleTracks.id, id),
        eq(subtitleTracks.status, "ready"),
        sql`${subtitleTracks.approvedAt} is not null`,
        sql`exists (select 1 from ${clips} where ${clips.id} = ${subtitleTracks.clipId} and ${clips.deletedAt} is null)`,
        inArray(subtitleTracks.burnStatus, ["none", "failed", "stale"]),
      ),
    )
    .returning({ id: subtitleTracks.id });
  return rows.length > 0;
}

export async function failTrackBurn(db: Db, id: string): Promise<void> {
  await db
    .update(subtitleTracks)
    .set({ burnStatus: "failed" })
    .where(and(eq(subtitleTracks.id, id), inArray(subtitleTracks.burnStatus, ["queued", "rendering"])));
}

export async function setTrackBurnStatus(db: Db, id: string, status: RenderStatus): Promise<void> {
  await db.update(subtitleTracks).set({ burnStatus: status }).where(eq(subtitleTracks.id, id));
}

/**
 * `done` only if the track is still `ready` and approved and its cues and the clip's geometry/credit still match the
 * signature the burn was made from (a trim undone meanwhile restores the bounds but clears the approval); the key is
 * stored either way. Null when the track is missing or its clip was deleted.
 */
export async function finishTrackBurn(
  db: Db,
  id: string,
  signature: string,
  key: string,
): Promise<"done" | "stale" | null> {
  return db.transaction(async (tx) => {
    const [peek] = await tx.select({ clipId: subtitleTracks.clipId }).from(subtitleTracks).where(eq(subtitleTracks.id, id));
    if (!peek) return null;
    const clip = await lockClip(tx, peek.clipId); // same order as updateClip: clip, then track
    const [track] = await tx.select().from(subtitleTracks).where(eq(subtitleTracks.id, id)).for("update");
    if (!clip || clip.deletedAt || !track) return null;
    const current = track.status === "ready" && track.approvedAt !== null && burnSignature(track, clip) === signature;
    const status = current ? "done" : "stale";
    await tx.update(subtitleTracks).set({ burnKey: key, burnStatus: status }).where(eq(subtitleTracks.id, id));
    return status;
  });
}

// ---------------------------------------------------------------- ask

export async function addAskMessage(
  db: Db,
  a: { sessionId: string; ownerId: string; role: AskRole; text: string; status?: AskMessageStatus },
): Promise<AskMessage> {
  const [row] = await db.insert(askMessages).values(a).returning();
  return row!;
}

export type AskEnqueue = (answerId: string) => Promise<void>;
export const ASK_QUEUE_FAILED = "Couldn't start this answer. Please ask again.";
export class AskQueueError extends Error {
  constructor() {
    super(ASK_QUEUE_FAILED);
    this.name = "AskQueueError";
  }
}

/**
 * The one way to start an Ask answer: stores the question (`done`), then a `pending` answer (inserted second with its own
 * clock_timestamp, since now() is the same inside a transaction and the order would tie), in one transaction, then enqueues the answer. `onlyIfEmpty` serialises
 * per session (advisory lock, taken always) and returns null when the owner already has any Ask message there (archived ones count). A failed enqueue:
 * `rollback` removes both rows and throws `AskQueueError`; `fail` keeps the question and fails the answer.
 */
export async function startAskQuestion(
  db: Db,
  enqueue: AskEnqueue,
  a: { sessionId: string; ownerId: string; text: string; onlyIfEmpty?: boolean; onEnqueueError: "rollback" | "fail" },
): Promise<{ question: AskMessage; answer: AskMessage } | null> {
  const stored = await db.transaction(async (tx) => {
    // Serialised per session, always: `onlyIfEmpty` checks for messages, and "New conversation" never archives a
    // question that is being stored (`archiveAskConversation` takes the same lock).
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${a.sessionId}))`);
    if (a.onlyIfEmpty) {
      const [any] = await tx
        .select({ id: askMessages.id })
        .from(askMessages)
        .where(and(eq(askMessages.sessionId, a.sessionId), eq(askMessages.ownerId, a.ownerId)))
        .limit(1);
      if (any) return null;
    }
    const [question] = await tx
      .insert(askMessages)
      .values({ sessionId: a.sessionId, ownerId: a.ownerId, role: "user", text: a.text, status: "done", createdAt: sql`clock_timestamp()` })
      .returning();
    const [answer] = await tx
      .insert(askMessages)
      .values({ sessionId: a.sessionId, ownerId: a.ownerId, role: "assistant", text: "", status: "pending", createdAt: sql`clock_timestamp()` })
      .returning();
    return { question: question!, answer: answer! };
  });
  if (!stored) return null;
  try {
    await enqueue(stored.answer.id);
  } catch (err) {
    console.error("ask: enqueue failed", err);
    if (a.onEnqueueError === "rollback") {
      await deleteAskMessages(db, [stored.question.id, stored.answer.id]).catch((e: unknown) => console.error("ask: rollback failed", e));
      throw new AskQueueError();
    }
    const failed = await finishAskMessage(db, stored.answer.id, { text: ASK_QUEUE_FAILED, status: "failed" });
    return { question: stored.question, answer: failed };
  }
  return stored;
}

export async function finishAskMessage(
  db: Db,
  id: string,
  a: { text: string; toolCalls?: unknown; status: Exclude<AskMessageStatus, "pending" | "running" | "waiting"> },
): Promise<AskMessage> {
  const [row] = await db
    .update(askMessages)
    .set({ text: a.text, toolCalls: a.toolCalls ?? null, status: a.status })
    .where(eq(askMessages.id, id))
    .returning();
  if (!row) throw new Error(`Ask message not found: ${id}`);
  return row;
}

/**
 * Compare-and-set `pending` → `running` before a worker answers (T14): true only for the caller that claimed it. A
 * retry that finds the message already `running` knows an earlier attempt died partway.
 */
export async function claimAskMessage(db: Db, id: string): Promise<boolean> {
  const rows = await db
    .update(askMessages)
    .set({ status: "running" })
    .where(and(eq(askMessages.id, id), eq(askMessages.status, "pending")))
    .returning({ id: askMessages.id });
  return rows.length > 0;
}

/**
 * `running` → `pending` (or back to `waiting` for a resumed answer): the run failed before changing anything, so
 * pg-boss's retry may run it again.
 */
export async function releaseAskMessage(db: Db, id: string, to: "pending" | "waiting" = "pending"): Promise<void> {
  await db
    .update(askMessages)
    .set({ status: to })
    .where(and(eq(askMessages.id, id), eq(askMessages.status, "running")));
}

/** Compare-and-set `waiting` → `running` before `ask.resume` continues an answer: true only for the caller that claimed it. */
export async function claimWaitingAskMessage(db: Db, id: string): Promise<boolean> {
  const rows = await db
    .update(askMessages)
    .set({ status: "running" })
    .where(and(eq(askMessages.id, id), eq(askMessages.status, "waiting")))
    .returning({ id: askMessages.id });
  return rows.length > 0;
}

/**
 * The `tool_approval` action of one answer's model turn (`payload.step`): created once (a unique index on message +
 * step), and only the call that created it moves the message `running` → `waiting`, in the same transaction, so the
 * card and the paused answer appear together. A second call (the graph re-running its approve node on resume) returns
 * the stored action untouched.
 */
export async function createToolApproval(db: Db, messageId: string, payload: ToolApprovalPayload): Promise<AskAction> {
  return db.transaction(async (tx) => {
    const inserted = await tx.insert(askActions).values({ messageId, kind: "tool_approval", payload }).onConflictDoNothing().returning();
    if (inserted[0]) {
      await tx
        .update(askMessages)
        .set({ status: "waiting" })
        .where(and(eq(askMessages.id, messageId), eq(askMessages.status, "running")));
      return inserted[0];
    }
    const [row] = await tx
      .select()
      .from(askActions)
      .where(and(eq(askActions.messageId, messageId), eq(askActions.kind, "tool_approval"), sql`${askActions.payload}->>'step' = ${String(payload.step)}`));
    if (!row) throw new Error(`Tool approval of message ${messageId} step ${payload.step} not found`);
    return row;
  });
}

/** The `tool_approval` action of one answer's model turn, if it was created. */
export async function getToolApproval(db: Db, messageId: string, step: number): Promise<AskAction | null> {
  const [row] = await db
    .select()
    .from(askActions)
    .where(and(eq(askActions.messageId, messageId), eq(askActions.kind, "tool_approval"), sql`${askActions.payload}->>'step' = ${String(step)}`));
  return row ?? null;
}

/** Whether the answer still has an undecided `tool_approval` card (a `waiting` answer without one is about to continue). */
export async function hasPendingToolApproval(db: Db, messageId: string): Promise<boolean> {
  const rows = await db
    .select({ id: askActions.id })
    .from(askActions)
    .where(and(eq(askActions.messageId, messageId), eq(askActions.kind, "tool_approval"), eq(askActions.status, "pending")))
    .limit(1);
  return rows.length > 0;
}

/**
 * Records the journalist's decision on a `tool_approval` action: compare-and-set from `pending` (true only for the
 * caller that resolved it), with the resolution, and marks the waiting answer as touched now (the drawer measures
 * "taking too long" from there).
 */
export async function resolveToolApproval(db: Db, id: string, resolution: ToolApprovalResolution): Promise<boolean> {
  return db.transaction(async (tx) => {
    const status = resolution.decision === "reject" ? "dismissed" : "confirmed";
    const [row] = await tx
      .update(askActions)
      .set({ status, resolution })
      .where(and(eq(askActions.id, id), eq(askActions.status, "pending"), eq(askActions.kind, "tool_approval")))
      .returning({ messageId: askActions.messageId });
    if (!row) return false;
    await tx
      .update(askMessages)
      .set({ updatedAt: new Date() })
      .where(and(eq(askMessages.id, row.messageId), eq(askMessages.status, "waiting")));
    return true;
  });
}

/**
 * Undoes `resolveToolApproval` when its `ask.resume` job could not be queued, so the card can be clicked again: only
 * a resolved card whose answer still waits (a send that threw after storing the job may have let the resume run).
 */
export async function reopenToolApproval(db: Db, id: string): Promise<void> {
  await db
    .update(askActions)
    .set({ status: "pending", resolution: null })
    .where(
      and(
        eq(askActions.id, id),
        eq(askActions.kind, "tool_approval"),
        inArray(askActions.status, ["confirmed", "dismissed"]),
        sql`exists (select 1 from ${askMessages} where ${askMessages.id} = ${askActions.messageId} and ${askMessages.status} = 'waiting')`,
      ),
    );
}

/** Whether the LangGraph checkpointer's tables exist here (the worker's `PostgresSaver.setup()` creates them). */
async function hasAskGraphTables(db: Conn): Promise<boolean> {
  const r = await db.execute<{ t: string | null }>(sql`select to_regclass('ask_graph.checkpoints')::text as t`);
  return r.rows[0]?.t != null;
}

const ASK_GRAPH_TABLES = ["checkpoint_writes", "checkpoint_blobs", "checkpoints"] as const;

/** Deletes every Ask thread of a session (retention, session deletion). Run it before the messages go: it finds threads by them. */
export async function deleteAskThreads(db: Db, sessionId: string): Promise<void> {
  if (!(await hasAskGraphTables(db))) return;
  for (const table of ASK_GRAPH_TABLES) {
    await db.execute(
      sql`delete from ${sql.identifier("ask_graph")}.${sql.identifier(table)} where thread_id in (select id::text from ask_messages where session_id = ${sessionId})`,
    );
  }
}

export async function getAskMessage(db: Db, id: string): Promise<AskMessage | null> {
  const [row] = await db.select().from(askMessages).where(eq(askMessages.id, id));
  return row ?? null;
}

/** Removes ask messages (their actions cascade); used to roll back a question whose job could not be queued. */
export async function deleteAskMessages(db: Db, ids: string[]): Promise<void> {
  if (ids.length > 0) await db.delete(askMessages).where(inArray(askMessages.id, ids));
}

export async function listAskMessages(db: Db, ownerId: string, sessionId: string): Promise<AskMessageWithActions[]> {
  const msgs = await db
    .select()
    .from(askMessages)
    .where(and(eq(askMessages.ownerId, ownerId), eq(askMessages.sessionId, sessionId)))
    .orderBy(asc(askMessages.createdAt), asc(askMessages.id));
  if (msgs.length === 0) return [];
  const actions = await db
    .select()
    .from(askActions)
    .where(inArray(askActions.messageId, msgs.map((m) => m.id)));
  return msgs.map((m) => ({ ...m, actions: actions.filter((a) => a.messageId === m.id) }));
}

/**
 * "New conversation": archives the owner's current Ask conversation on a session (every message not archived yet gets
 * one `archivedAt`), so Ask no longer replays it and the drawer starts empty. Refused (`busy`) while an answer is
 * pending, running or waiting at an approval card, or a card still waits for a click (a bulk selection); `empty` when there is nothing to archive. Serialised with
 * `startAskQuestion` by the session's advisory lock.
 */
export async function archiveAskConversation(
  db: Db,
  ownerId: string,
  sessionId: string,
): Promise<{ archived: number } | { error: "busy" | "empty" }> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${sessionId}))`);
    const current = and(eq(askMessages.ownerId, ownerId), eq(askMessages.sessionId, sessionId), isNull(askMessages.archivedAt));
    const rows = await tx.select({ id: askMessages.id, status: askMessages.status }).from(askMessages).where(current);
    if (rows.length === 0) return { error: "empty" as const };
    if (rows.some((r) => r.status === "pending" || r.status === "running" || r.status === "waiting")) return { error: "busy" as const };
    // A card still waiting for a click (a bulk selection to confirm) would be lost in the archive.
    const [open] = await tx
      .select({ id: askActions.id })
      .from(askActions)
      .where(and(inArray(askActions.messageId, rows.map((r) => r.id)), eq(askActions.status, "pending")))
      .limit(1);
    if (open) return { error: "busy" as const };
    const done = await tx.update(askMessages).set({ archivedAt: sql`now()` }).where(current).returning({ id: askMessages.id });
    return { archived: done.length };
  });
}

export async function createAskAction(
  db: Db,
  a: { messageId: string; kind: AskActionKind; payload: unknown },
): Promise<AskAction> {
  const [row] = await db.insert(askActions).values(a).returning();
  return row!;
}

export async function getAskAction(db: Db, id: string): Promise<AskAction | null> {
  const [row] = await db.select().from(askActions).where(eq(askActions.id, id));
  return row ?? null;
}

/**
 * Confirms a `bulk_selection` action: resolves it (compare-and-set from `pending`) and applies the status to every
 * moment in ONE transaction. Returns false, changing nothing, when the action is no longer pending.
 * `status` null means back to proposed.
 */
export async function confirmBulkSelection(
  db: Db,
  ownerId: string,
  actionId: string,
  momentIds: string[],
  status: SelectionStatus | null,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const resolved = await tx
      .update(askActions)
      .set({ status: "confirmed" })
      .where(and(eq(askActions.id, actionId), eq(askActions.status, "pending"), eq(askActions.kind, "bulk_selection")))
      .returning({ id: askActions.id });
    if (resolved.length === 0) return false;
    for (const momentId of momentIds) {
      if (status === null) {
        await tx.delete(selections).where(and(eq(selections.ownerId, ownerId), eq(selections.momentId, momentId)));
      } else {
        await tx
          .insert(selections)
          .values({ ownerId, momentId, status })
          .onConflictDoUpdate({ target: [selections.ownerId, selections.momentId], set: { status, updatedAt: new Date() } });
      }
    }
    return true;
  });
}

/** Resolves a `bulk_selection` action: compare-and-set from `pending`, true only for the caller that resolved it. */
export async function resolveAskAction(db: Db, id: string, status: "confirmed" | "dismissed"): Promise<boolean> {
  const rows = await db
    .update(askActions)
    .set({ status })
    .where(and(eq(askActions.id, id), eq(askActions.status, "pending"), eq(askActions.kind, "bulk_selection")))
    .returning({ id: askActions.id });
  return rows.length > 0;
}

// ---------------------------------------------------------------- problem reports

export async function addProblemReport(
  db: Db,
  a: { ownerId: string; sessionId: string; targetKind: ProblemTargetKind; targetId: string; note: string },
): Promise<ProblemReport> {
  const [row] = await db.insert(problemReports).values(a).returning();
  return row!;
}

export async function listProblemReports(db: Db, ownerId: string): Promise<ProblemReport[]> {
  return db
    .select()
    .from(problemReports)
    .where(eq(problemReports.ownerId, ownerId))
    .orderBy(desc(problemReports.createdAt), desc(problemReports.id));
}

/** Every user's reports, newest first (the admin's view). */
export async function listAllProblemReports(db: Db): Promise<ProblemReport[]> {
  return db.select().from(problemReports).orderBy(desc(problemReports.createdAt), desc(problemReports.id));
}
