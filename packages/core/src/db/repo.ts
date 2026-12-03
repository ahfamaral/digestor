import { and, desc, eq, isNotNull, isNull, lt, ne, notInArray, sql, type SQL } from "drizzle-orm";
import type { ContextCard, Transcript } from "../schemas.ts";
import type { Db } from "./client.ts";
import { clips, contextCards, sessionRecords, sessions, transcripts, type Stage } from "./schema.ts";
import type { ChamberId } from "../chambers.ts";
import { deleteAskThreads } from "./personal.ts";

export type Session = typeof sessions.$inferSelect;

export async function createSession(
  db: Db,
  input: {
    id?: string;
    title: string;
    source: "upload" | "youtube";
    sourceUrl?: string;
    originalKey?: string;
    hint?: string | null;
    goal?: string | null;
    audioOnlyAck?: boolean;
    languageOverride?: string | null;
    /** Download only this part of the source (ms from its start); both or neither. */
    sourceRange?: { startMs: number; endMs: number } | null;
    /** The user who started it (the signed-in user; "owner" is the first admin). */
    ownerId: string;
  },
): Promise<Session> {
  const [row] = await db
    .insert(sessions)
    .values({
      ...(input.id ? { id: input.id } : {}),
      ownerId: input.ownerId,
      title: input.title,
      source: input.source,
      sourceUrl: input.sourceUrl ?? null,
      originalKey: input.originalKey ?? null,
      hint: input.hint ?? null,
      goal: input.goal ?? null,
      audioOnlyAck: input.audioOnlyAck ?? false,
      languageOverride: input.languageOverride ?? null,
      sourceStartMs: input.sourceRange?.startMs ?? null,
      sourceEndMs: input.sourceRange?.endMs ?? null,
    })
    .returning();
  return row!;
}

/** Sessions created more than `olderThanDays` ago whose source video hasn't been removed yet (public demo sessions never expire). */
export async function listSessionsWithExpiredVideo(db: Db, olderThanDays: number): Promise<Session[]> {
  const cutoff = new Date(Date.now() - olderThanDays * 86_400_000);
  // Public demo sessions keep their video, transcript index and run row: visitors can look around them for good.
  return db
    .select()
    .from(sessions)
    .where(and(lt(sessions.createdAt, cutoff), isNull(sessions.videoDeletedAt), eq(sessions.isPublic, false)));
}

/** `ready` sessions that still have their `audio.mp3` (the daily clean-up deletes it; nothing reads it after transcription). */
export async function listSessionsWithAudioToRelease(db: Db): Promise<Session[]> {
  return db.select().from(sessions).where(and(eq(sessions.stage, "ready"), isNotNull(sessions.audioKey)));
}

/**
 * How many of the owner's videos are processing (the per-user `max_concurrent` limit): sessions in a stage before
 * `ready`, leaving out `failed` and `awaiting_context` (waiting for the journalist doesn't block a new upload).
 */
export async function countProcessingSessions(db: Db, ownerId: string): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(sessions)
    .where(and(eq(sessions.ownerId, ownerId), notInArray(sessions.stage, ["ready", "failed", "awaiting_context"])));
  return row?.n ?? 0;
}

/** Deletes the session (its rows cascade) and its Ask threads in `ask_graph`, which no foreign key reaches. */
export async function deleteSession(db: Db, id: string): Promise<void> {
  await deleteAskThreads(db, id);
  await db.delete(sessions).where(eq(sessions.id, id));
}

export async function getSession(db: Db, id: string): Promise<Session | null> {
  const [row] = await db.select().from(sessions).where(eq(sessions.id, id));
  return row ?? null;
}

export async function updateSession(db: Db, id: string, patch: Partial<Session>): Promise<Session> {
  const { id: _id, ...rest } = patch;
  const [row] = await db.update(sessions).set({ ...rest, updatedAt: sql`now()` }).where(eq(sessions.id, id)).returning();
  if (!row) throw new Error(`Session not found: ${id}`);
  return row;
}

/** A database handle or an open transaction. */
export type DbOrTx = Db | Parameters<Parameters<Db["transaction"]>[0]>[0];

export async function setStage(db: DbOrTx, id: string, stage: Stage, progress: number, error?: string): Promise<void> {
  await db
    .update(sessions)
    .set({ stage, progress, error: error ?? null, updatedAt: sql`now()` })
    .where(eq(sessions.id, id));
}

/** Atomic compare-and-set: moves the session `from` → `to` only if it is still in `from`. Returns whether a row changed. */
export async function transitionStage(db: Db, id: string, from: Stage, to: Stage, progress: number): Promise<boolean> {
  const rows = await db
    .update(sessions)
    .set({ stage: to, progress, error: null, updatedAt: sql`now()` })
    .where(and(eq(sessions.id, id), eq(sessions.stage, from)))
    .returning({ id: sessions.id });
  return rows.length > 0;
}

export async function saveTranscript(db: Db, id: string, t: Transcript): Promise<void> {
  const values = {
    language: t.language,
    languageConfidence: t.languageConfidence,
    durationMs: t.durationMs,
    words: t.words,
  };
  await db
    .insert(transcripts)
    .values({ sessionId: id, ...values })
    .onConflictDoUpdate({ target: transcripts.sessionId, set: values });
}

export async function getTranscript(db: Db, id: string): Promise<Transcript | null> {
  const [row] = await db.select().from(transcripts).where(eq(transcripts.sessionId, id));
  if (!row) return null;
  return {
    language: row.language,
    languageConfidence: row.languageConfidence,
    durationMs: row.durationMs,
    words: row.words,
  };
}

export async function saveContextCard(db: Db, id: string, card: ContextCard, round: number): Promise<void> {
  await db
    .insert(contextCards)
    .values({ sessionId: id, card, round })
    .onConflictDoUpdate({ target: contextCards.sessionId, set: { card, round, updatedAt: new Date() } });
}

export async function getContextCard(db: Db, id: string): Promise<{ card: ContextCard; round: number } | null> {
  const [row] = await db.select().from(contextCards).where(eq(contextCards.sessionId, id));
  return row ? { card: row.card, round: row.round } : null;
}

export interface SessionSummary {
  id: string;
  title: string;
  language: string | null;
  profile: string | null;
  stage: Stage;
  source: "upload" | "youtube";
  error: string | null;
  videoRemoved: boolean;
  lastActivityAt: Date;
  createdAt: Date;
  durationMs: number | null;
  progress: number;
  /** The house of the linked official record the journalist accepted (`pending`/`running`/`waiting`/`matched`); a `suggested` or `failed` record is not a link. */
  chamber: ChamberId | null;
  /** Live clips of this owner. */
  clipCount: number;
  renderedClips: number;
}

/** The user's own sessions, newest activity first (the session's own update or its latest clip update). */
export async function listSessionSummaries(db: Db, ownerId: string, limit = 200): Promise<SessionSummary[]> {
  return summaries(db, and(eq(sessions.ownerId, ownerId))!, eq(clips.ownerId, ownerId), limit);
}

/** The sessions the admin made public (demos) that belong to other users, same shape; clip counts are the session owner's. */
export async function listPublicSessionSummaries(db: Db, excludeOwnerId: string, limit = 200): Promise<SessionSummary[]> {
  // Only ready ones: processing and the context check are the owner's screens (a viewer gets a 404 there).
  return summaries(db, and(eq(sessions.isPublic, true), eq(sessions.stage, "ready"), ne(sessions.ownerId, excludeOwnerId))!, sql`true`, limit);
}

async function summaries(db: Db, where: SQL, clipScope: SQL, limit: number): Promise<SessionSummary[]> {
  const agg = db
    .select({
      sessionId: clips.sessionId,
      lastClipAt: sql<Date | null>`max(${clips.updatedAt})`.as("last_clip_at"),
      rendered: sql<number>`count(*) filter (where ${clips.renderStatus} = 'done')::int`.as("rendered"),
      total: sql<number>`count(*)::int`.as("clip_count"),
    })
    .from(clips)
    .where(and(clipScope, isNull(clips.deletedAt)))
    .groupBy(clips.sessionId)
    .as("clip_agg");
  const activity = sql<Date>`greatest(${sessions.updatedAt}, ${agg.lastClipAt})`;
  const rows = await db
    .select({
      id: sessions.id, title: sessions.title, language: sessions.language, profile: sessions.profile,
      stage: sessions.stage, source: sessions.source, error: sessions.error, videoDeletedAt: sessions.videoDeletedAt,
      lastActivityAt: activity.mapWith(sessions.updatedAt), rendered: agg.rendered, total: agg.total,
      createdAt: sessions.createdAt, durationMs: sessions.durationMs, progress: sessions.progress, chamber: sessionRecords.chamber, recordStatus: sessionRecords.status,
    })
    .from(sessions)
    .leftJoin(agg, eq(agg.sessionId, sessions.id))
    .leftJoin(sessionRecords, eq(sessionRecords.sessionId, sessions.id))
    .where(where)
    .orderBy(desc(activity))
    .limit(limit);
  return rows.map((r) => ({
    id: r.id, title: r.title, language: r.language, profile: r.profile, stage: r.stage, source: r.source, error: r.error,
    videoRemoved: r.videoDeletedAt !== null, lastActivityAt: r.lastActivityAt, createdAt: r.createdAt, durationMs: r.durationMs,
    progress: r.progress, chamber: r.recordStatus === "suggested" || r.recordStatus === "failed" ? null : (r.chamber ?? null), clipCount: r.total ?? 0, renderedClips: r.rendered ?? 0,
  }));
}
