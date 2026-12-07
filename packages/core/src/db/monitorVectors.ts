import { sql, type SQL } from "drizzle-orm";
import type { Db } from "./client.ts";
import { markEmbedded, markRecordsEmbedded, type RecordKind } from "./monitorEmbeddings.ts";

// The monitor's vectors in Postgres (pgvector): speech chunks and one vector per roll call or bill. Scores are cosine
// similarity, `1 - (embedding <=> query)`, as Chroma's were.

export type SpeechChunks = { speechKey: string; chunks: { text: string; embedding: number[] }[] };

/** Rows per INSERT (a 384-number vector is about 3 KB of text). */
const INSERT_PART = 200;
/** Today's rule: look at this many chunks per wanted speech, at most `MAX_CHUNKS`, then keep the best per speech. */
const CHUNKS_PER_HIT = 4;
const MAX_CHUNKS = 1000;

/**
 * The index has no vectors, or lacks some that are recorded as embedded (not copied yet, or written by a release that
 * knew only Chroma): not the same as "nothing matched", and never answered from the part that is there.
 */
export class VectorsMissingError extends Error {
  constructor() {
    super("The meaning index has no vectors yet, or not all of them.");
    this.name = "VectorsMissingError";
  }
}

/** A vector as pgvector reads it from text, for a `::vector` parameter. */
export const vectorLiteral = (v: number[]): string => `[${v.join(",")}]`;

/**
 * Stores each speech's chunks and marks it embedded, in one transaction. The bookkeeping row is upserted, never
 * replaced (the chunks cascade from it); a speech's old chunks are deleted first, so none survives a re-chunk.
 */
export async function saveSpeechChunks(db: Db, rows: SpeechChunks[], model: string): Promise<void> {
  if (rows.length === 0) return;
  await db.transaction(async (tx) => {
    for (const r of rows) {
      await markEmbedded(tx, [{ speechKey: r.speechKey, chunks: r.chunks.length }]);
      await tx.execute(sql`delete from parl_speech_chunks where speech_key = ${r.speechKey}`);
      for (let i = 0; i < r.chunks.length; i += INSERT_PART) {
        const part = r.chunks.slice(i, i + INSERT_PART);
        const values = part.map((c, j) => sql`(${r.speechKey}, ${i + j}, ${c.text}, ${model}, ${vectorLiteral(c.embedding)}::vector)`);
        await tx.execute(sql`insert into parl_speech_chunks (speech_key, chunk, text, model, embedding) values ${sql.join(values, sql`, `)}`);
      }
    }
  });
}

/** Stores one vector per record and marks it embedded (with its text's hash), in one transaction. */
export async function saveRecordVectors(
  db: Db, kind: RecordKind, rows: { id: string; hash: string; embedding: number[] }[], model: string,
): Promise<void> {
  if (rows.length === 0) return;
  await db.transaction(async (tx) => {
    await markRecordsEmbedded(tx, kind, rows.map((r) => ({ id: r.id, hash: r.hash })));
    for (let i = 0; i < rows.length; i += INSERT_PART) {
      const values = rows.slice(i, i + INSERT_PART).map((r) => sql`(${kind}, ${r.id}, ${model}, ${vectorLiteral(r.embedding)}::vector)`);
      await tx.execute(sql`
        insert into parl_record_vectors (kind, id, model, embedding) values ${sql.join(values, sql`, `)}
        on conflict (kind, id) do update set model = excluded.model, embedding = excluded.embedding`);
    }
  });
}

async function anyRow(db: Db, from: SQL): Promise<boolean> {
  const r = await db.execute<{ found: boolean }>(sql`select exists (select 1 ${from}) as found`);
  return r.rows[0]?.found === true;
}

/** A speech recorded with chunks has none here (one recorded with 0 chunks has no sentence, so it lacks nothing). */
const speechWithoutChunks = sql`from parl_speech_embeddings e
  where e.chunks > 0 and not exists (select 1 from parl_speech_chunks c where c.speech_key = e.speech_key)`;

/**
 * The speeches with the chunk nearest the vector: the nearest `min(k * 4, 1000)` chunks, the best per speech, at most
 * `k`. An empty index, or a recorded speech without its chunks, throws `VectorsMissingError`.
 */
export async function closestSpeeches(db: Db, vector: number[], k: number): Promise<{ speechKey: string; score: number }[]> {
  if (!(await anyRow(db, sql`from parl_speech_chunks`)) || (await anyRow(db, speechWithoutChunks))) throw new VectorsMissingError();
  const q = vectorLiteral(vector);
  const r = await db.execute<{ speech_key: string; score: number }>(sql`
    with near as (
      select speech_key, chunk, (embedding <=> ${q}::vector) as dist from parl_speech_chunks
      order by dist, speech_key, chunk limit ${Math.min(k * CHUNKS_PER_HIT, MAX_CHUNKS)}
    ), best as (
      select distinct on (speech_key) speech_key, dist from near order by speech_key, dist, chunk
    )
    select speech_key, (1 - dist)::float8 as score from best order by dist, speech_key limit ${k}`);
  return r.rows.map((x) => ({ speechKey: x.speech_key, score: Number(x.score) }));
}

/**
 * Only these records (one array parameter via `sql.param`; duplicates harmless) scored against the vector, best first,
 * ties by id. One not embedded yet is skipped; a kind without any vector, or a given record that is recorded as embedded
 * but has no vector, throws `VectorsMissingError`.
 */
export async function closestRecords(db: Db, kind: RecordKind, vector: number[], ids: string[], k: number): Promise<{ id: string; score: number }[]> {
  if (!(await anyRow(db, sql`from parl_record_vectors where kind = ${kind}`))) throw new VectorsMissingError();
  if (ids.length === 0) return [];
  const gap = sql`from parl_record_embeddings e where e.kind = ${kind} and e.id = any(${sql.param(ids)}::text[])
    and not exists (select 1 from parl_record_vectors v where v.kind = e.kind and v.id = e.id)`;
  if (await anyRow(db, gap)) throw new VectorsMissingError();
  const q = vectorLiteral(vector);
  const r = await db.execute<{ id: string; score: number }>(sql`
    select id, (1 - (embedding <=> ${q}::vector))::float8 as score from parl_record_vectors
    where kind = ${kind} and id = any(${sql.param(ids)}::text[])
    order by embedding <=> ${q}::vector, id limit ${k}`);
  return r.rows.map((x) => ({ id: x.id, score: Number(x.score) }));
}

/** The stored chunks of these speeches (text and vector), in chunk order; unknown keys skipped. */
export async function speechChunksByKeys(db: Db, keys: string[]): Promise<{ speechKey: string; text: string; embedding: number[] }[]> {
  if (keys.length === 0) return [];
  const r = await db.execute<{ speech_key: string; text: string; embedding: string }>(sql`
    select speech_key, text, embedding::text as embedding from parl_speech_chunks
    where speech_key = any(${sql.param(keys)}::text[]) order by speech_key, chunk`);
  return r.rows.map((x) => ({ speechKey: x.speech_key, text: x.text, embedding: JSON.parse(x.embedding) as number[] }));
}
