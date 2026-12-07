import { sql } from "drizzle-orm";
import type { DbOrTx } from "./repo.ts";
import { VectorsMissingError, vectorLiteral } from "./monitorVectors.ts";

// Ask's transcript index in Postgres (pgvector): one row per chunk of a session. Scores are cosine similarity,
// `1 - (embedding <=> query)`, as Chroma's were. The primary key (session_id, chunk) serves the per-session search.

export type TranscriptChunk = { text: string; startMs: number; endMs: number; speakers: string[]; embedding: number[] };
export type TranscriptHit = { text: string; startMs: number; endMs: number; speakers: string[]; score: number };

/** Rows per INSERT (a 384-number vector is about 3 KB of text). */
const INSERT_PART = 200;

/** Replaces the session's chunks (delete and insert in one transaction, so a search never sees half of them). */
export async function replaceTranscriptChunks(db: DbOrTx, sessionId: string, chunks: TranscriptChunk[], model: string): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`delete from transcript_chunks where session_id = ${sessionId}`);
    for (let i = 0; i < chunks.length; i += INSERT_PART) {
      const values = chunks.slice(i, i + INSERT_PART).map(
        (c, j) =>
          sql`(${sessionId}, ${i + j}, ${c.startMs}, ${c.endMs}, ${sql.param(c.speakers)}::text[], ${c.text}, ${model}, ${vectorLiteral(c.embedding)}::vector)`,
      );
      await tx.execute(
        sql`insert into transcript_chunks (session_id, chunk, start_ms, end_ms, speakers, text, model, embedding) values ${sql.join(values, sql`, `)}`,
      );
    }
  });
}

/** The session's `k` nearest chunks, best first (equal scores by chunk). A session with no chunk throws `VectorsMissingError`. */
export async function closestTranscriptChunks(db: DbOrTx, sessionId: string, vector: number[], k: number): Promise<TranscriptHit[]> {
  const r = await db.execute<{ text: string; start_ms: number; end_ms: number; speakers: string[]; score: number }>(sql`
    select text, start_ms, end_ms, speakers, (1 - (embedding <=> ${vectorLiteral(vector)}::vector))::float8 as score
    from transcript_chunks where session_id = ${sessionId}
    order by embedding <=> ${vectorLiteral(vector)}::vector, chunk limit ${k}`);
  if (r.rows.length === 0) throw new VectorsMissingError(); // only the session filters, so no row means no index
  return r.rows.map((x) => ({ text: x.text, startMs: x.start_ms, endMs: x.end_ms, speakers: x.speakers, score: Number(x.score) }));
}

/** Which of these sessions have at least one chunk. */
export async function sessionsWithChunks(db: DbOrTx, sessionIds: string[]): Promise<Set<string>> {
  if (sessionIds.length === 0) return new Set();
  const r = await db.execute<{ session_id: string }>(
    sql`select distinct session_id from transcript_chunks where session_id = any(${sql.param(sessionIds)}::uuid[])`,
  );
  return new Set(r.rows.map((x) => x.session_id));
}

export async function deleteTranscriptChunks(db: DbOrTx, sessionId: string): Promise<void> {
  await db.execute(sql`delete from transcript_chunks where session_id = ${sessionId}`);
}

/**
 * Chunks of sessions whose video was removed (retention beside the copy, or an older release that doesn't know the
 * table); returns how many it deleted.
 */
export async function deleteChunksOfRemovedVideos(db: DbOrTx): Promise<number> {
  const r = await db.execute(sql`
    delete from transcript_chunks c using sessions s where s.id = c.session_id and s.video_deleted_at is not null`);
  return r.rowCount ?? 0;
}
