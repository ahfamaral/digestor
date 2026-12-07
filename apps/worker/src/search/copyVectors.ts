import type { ChromaClient, Collection, GetResult, Metadata } from "chromadb";
import { sql, type SQL } from "drizzle-orm";
import { EMBEDDING_DIMENSIONS } from "@digestor/core";
import {
  replaceTranscriptChunks, sessionsWithChunks, vectorLiteral, type Db, type DbOrTx, type RecordKind, type TranscriptChunk,
} from "@digestor/core/server";
import { RECORD_COLLECTIONS, type RecordDeps } from "../monitor/embedRecords.js";
import { MONITOR_COLLECTION } from "../monitor/embedSpeeches.js";
import { E5_MODEL } from "./embed.js";
import { collectionName, isNotFound } from "./index.js";

/**
 * Copies the vectors that are only in Chroma (indexed before the worker wrote to both stores) into Postgres. Nothing is
 * embedded. Safe to stop, to run again and to run beside the worker: what the worker wrote since the copy began is never
 * overwritten. Goes away with Chroma.
 */
export type Part = {
  /** Vectors this run found in Chroma (for sessions: in the collections of sessions that still have their video). */
  source: number;
  /** Rows this run inserted or corrected. A vector already stored as it is in Chroma is neither copied nor skipped. */
  copied: number;
  /**
   * Vectors this run left out: nobody recorded them (an orphan, or a chunk past the speech's count), their item was
   * embedded again since the copy began (the worker stored it), or they are unusable. For sessions: every chunk of a
   * session whose collection is damaged or went away, or that changed since the copy listed it (video removed, indexed).
   */
  skipped: number;
  /** Rows Postgres should hold at the end: the recorded chunks or records; for sessions, what their collections hold. */
  expected: number;
  /** Rows Postgres holds at the end, whoever wrote them. */
  stored: number;
  /** The lowest cosine between a sample of stored rows and their source; null with nothing to compare, and for sessions. */
  worstCosine: number | null;
};
/** `ok` describes the end state, not what this run copied: everything expected is stored and the sample equals its source. */
export type CopyReport = { speeches: Part; rollCalls: Part; bills: Part; sessions: Part; ok: boolean };
/** `collection` / `collections`: test names for the monitor's collections. */
export type CopyDeps = { db: Db; chroma: ChromaClient; log(line: string): void } & Pick<RecordDeps, "collection" | "collections">;

/** Rows per Chroma read and per Postgres transaction. */
const PAGE = 500;
/** Rows per INSERT (a 384-number vector is about 3 KB of text). */
const INSERT_PART = 200;
const SAMPLE = 200;
const MIN_COSINE = 0.9999;
const LOG_EVERY = 5000;
/**
 * Two vectors closer than this (Euclidean) are the same one: Chroma normalises what it stores, so it gives back the
 * worker's numbers with the last digit changed. Such a row isn't written again.
 */
const SAME_VECTOR = 1e-5;

type Checked = { part: Part; ok: boolean };
type Source = { id: string; text: string | null; embedding: number[] };
/** One monitor collection and its place in Postgres. */
type Target = {
  label: string;
  collection: string;
  /** Stores one page in one transaction; returns the rows inserted or changed, and how many it left out. */
  save(rows: Source[]): Promise<{ copied: number; skipped: number }>;
  /** `incomplete`: items (speeches or records) that don't have exactly their recorded rows. */
  count(): Promise<{ expected: number; stored: number; incomplete: number }>;
  /** Random stored rows under their Chroma id; `text` is null where Postgres keeps none. */
  sample(): Promise<Source[]>;
};

const usable = (v: number[] | null | undefined): v is number[] => v?.length === EMBEDDING_DIMENSIONS;

/** What a Chroma call answers, or null when the collection doesn't exist (any more). */
async function unlessGone<T>(call: Promise<T>): Promise<T | null> {
  try {
    return await call;
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
}
const open = (chroma: ChromaClient, name: string): Promise<Collection | null> => unlessGone(chroma.getCollection({ name }));

/** A row deleted while this reads can shift one past a page's edge: the check at the end finds it, the next run copies it. */
async function* pages(col: Collection, include: ("documents" | "embeddings" | "metadatas")[]): AsyncGenerator<GetResult<Metadata>> {
  for (let offset = 0; ; offset += PAGE) {
    const got = await col.get({ limit: PAGE, offset, include });
    if (got.ids.length > 0) yield got;
    if (got.ids.length < PAGE) return;
  }
}

export async function copyVectors(d: CopyDeps): Promise<CopyReport> {
  // The database's own clock, as text: a JS date would drop the microseconds `embedded_at` has.
  const began = (await d.db.execute<{ at: string }>(sql`select clock_timestamp()::text as at`)).rows[0]!.at;
  const speeches = await copyMonitor(d, speechTarget(d, began));
  const rollCalls = await copyMonitor(d, recordTarget(d, "roll_call", "roll calls", began));
  const bills = await copyMonitor(d, recordTarget(d, "bill", "bills", began));
  const sessions = await copySessions(d);
  return {
    speeches: speeches.part, rollCalls: rollCalls.part, bills: bills.part, sessions: sessions.part,
    ok: [speeches, rollCalls, bills, sessions].every((p) => p.ok),
  };
}

// ── The monitor's collections ────────────────────────────────────────────────────────────────────────────────────────

async function copyMonitor(d: CopyDeps, t: Target): Promise<Checked> {
  const col = await open(d.chroma, t.collection);
  const part: Part = { source: 0, copied: 0, skipped: 0, expected: 0, stored: 0, worstCosine: null };
  if (col) {
    for await (const got of pages(col, ["documents", "embeddings"])) {
      const rows = got.ids.flatMap((id, i): Source[] => {
        const embedding = got.embeddings[i];
        return usable(embedding) ? [{ id, text: got.documents[i] ?? null, embedding }] : [];
      });
      const saved = await t.save(rows);
      const before = part.source;
      part.source += got.ids.length;
      part.copied += saved.copied;
      part.skipped += saved.skipped + got.ids.length - rows.length;
      if (Math.floor(part.source / LOG_EVERY) > Math.floor(before / LOG_EVERY)) d.log(`${t.label}: ${part.source} read, ${part.copied} copied`);
    }
  }
  const { expected, stored, incomplete } = await t.count();
  Object.assign(part, { expected, stored });
  const sample = await compare(col, await t.sample());
  part.worstCosine = sample.worst;
  if (incomplete > 0) d.log(`${t.label}: ${incomplete} without all their vectors in Postgres`);
  if (sample.gone > 0) d.log(`${t.label}: ${sample.gone} of the compared rows have no source in Chroma`);
  if (sample.otherText > 0) d.log(`${t.label}: ${sample.otherText} of the compared rows have another text than their source`);
  if (sample.worst !== null && !(sample.worst >= MIN_COSINE)) d.log(`${t.label}: a compared row differs from its source (cosine ${sample.worst})`);
  const ok =
    stored === expected && incomplete === 0 && sample.gone === 0 && sample.otherText === 0 && (sample.worst === null || sample.worst >= MIN_COSINE);
  return { part, ok };
}

function cosine(a: number[], b: number[]): number {
  let [dot, aa, bb] = [0, 0, 0];
  for (const [i, x] of a.entries()) {
    const y = b[i] ?? 0;
    dot += x * y;
    aa += x * x;
    bb += y * y;
  }
  return dot / Math.sqrt(aa * bb);
}

/** The stored rows against a fresh read of their source. */
async function compare(col: Collection | null, stored: Source[]): Promise<{ worst: number | null; gone: number; otherText: number }> {
  const out = { worst: null as number | null, gone: 0, otherText: 0 };
  if (stored.length === 0) return out;
  const got = col ? await col.get({ ids: stored.map((r) => r.id), include: ["documents", "embeddings"] }) : null;
  const at = new Map(got?.ids.map((id, i) => [id, i]));
  for (const r of stored) {
    const i = at.get(r.id);
    const source = i === undefined ? undefined : got?.embeddings[i];
    if (i === undefined || !source) {
      out.gone++;
      continue;
    }
    const c = cosine(r.embedding, source);
    out.worst = out.worst === null ? c : Math.min(out.worst, c);
    const text = got?.documents[i] ?? null;
    if (r.text !== null && text !== null && r.text !== text) out.otherText++;
  }
  return out;
}

/**
 * The bookkeeping rows of these items that are unchanged since the copy began, locked until the page is stored, so the
 * daily job can't change one between this check and the write. `skip locked`: an item the job is writing right now is
 * the job's, and never waiting for it means the two can't block each other.
 */
const unchanged = (began: string): SQL => sql`embedded_at <= ${began}::timestamptz for share skip locked`;

async function insertParts(tx: DbOrTx, values: SQL[], insert: (part: SQL) => SQL): Promise<number> {
  let written = 0;
  for (let i = 0; i < values.length; i += INSERT_PART) {
    written += (await tx.execute(insert(sql.join(values.slice(i, i + INSERT_PART), sql`, `)))).rowCount ?? 0;
  }
  return written;
}

/** `${speechKey}#${i}`, split at the last `#`; null for any other id. */
function speechChunkId(id: string): { speechKey: string; chunk: number } | null {
  const m = /^(.+)#(0|[1-9]\d*)$/s.exec(id);
  return m ? { speechKey: m[1]!, chunk: Number(m[2]) } : null;
}

function speechTarget(d: CopyDeps, began: string): Target {
  return {
    label: "speeches",
    collection: d.collection ?? MONITOR_COLLECTION,
    save: (rows) =>
      d.db.transaction(async (tx) => {
        const chunks = rows.flatMap((r) => {
          const at = speechChunkId(r.id);
          return at && r.text !== null ? [{ ...at, text: r.text, embedding: r.embedding }] : [];
        });
        const keys = [...new Set(chunks.map((c) => c.speechKey))];
        const known = await tx.execute<{ speech_key: string; chunks: number }>(sql`
          select speech_key, chunks from parl_speech_embeddings where speech_key = any(${sql.param(keys)}::text[]) and ${unchanged(began)}`);
        const countOf = new Map(known.rows.map((k) => [k.speech_key, k.chunks]));
        const kept = chunks.filter((c) => c.chunk < (countOf.get(c.speechKey) ?? 0));
        const copied = await insertParts(
          tx,
          kept.map((c) => sql`(${c.speechKey}, ${c.chunk}, ${c.text}, ${E5_MODEL}, ${vectorLiteral(c.embedding)}::vector)`),
          (values) => sql`
            insert into parl_speech_chunks as t (speech_key, chunk, text, model, embedding) values ${values}
            on conflict (speech_key, chunk) do update set text = excluded.text, model = excluded.model, embedding = excluded.embedding
            where (t.text, t.model) is distinct from (excluded.text, excluded.model) or (t.embedding <-> excluded.embedding) > ${SAME_VECTOR}`,
        );
        return { copied, skipped: rows.length - kept.length };
      }),
    async count() {
      const r = await d.db.execute<{ expected: number; stored: number; incomplete: number }>(sql`
        select coalesce(sum(e.chunks), 0)::int as expected, coalesce(sum(c.n), 0)::int as stored,
          count(*) filter (where e.chunks <> coalesce(c.n, 0))::int as incomplete
        from parl_speech_embeddings e left join (select speech_key, count(*) as n from parl_speech_chunks group by speech_key) c using (speech_key)`);
      return r.rows[0]!;
    },
    async sample() {
      const r = await d.db.execute<{ id: string; text: string; embedding: string }>(sql`
        select speech_key || '#' || chunk as id, text, embedding::text as embedding from parl_speech_chunks order by random() limit ${SAMPLE}`);
      return r.rows.map((x) => ({ id: x.id, text: x.text, embedding: JSON.parse(x.embedding) as number[] }));
    },
  };
}

function recordTarget(d: CopyDeps, kind: RecordKind, label: string, began: string): Target {
  return {
    label,
    collection: d.collections?.[kind] ?? RECORD_COLLECTIONS[kind],
    save: (rows) =>
      d.db.transaction(async (tx) => {
        const known = await tx.execute<{ id: string }>(sql`
          select id from parl_record_embeddings where kind = ${kind} and id = any(${sql.param(rows.map((r) => r.id))}::text[]) and ${unchanged(began)}`);
        const ids = new Set(known.rows.map((k) => k.id));
        const kept = rows.filter((r) => ids.has(r.id));
        const copied = await insertParts(
          tx,
          kept.map((r) => sql`(${kind}, ${r.id}, ${E5_MODEL}, ${vectorLiteral(r.embedding)}::vector)`),
          (values) => sql`
            insert into parl_record_vectors as t (kind, id, model, embedding) values ${values}
            on conflict (kind, id) do update set model = excluded.model, embedding = excluded.embedding
            where t.model is distinct from excluded.model or (t.embedding <-> excluded.embedding) > ${SAME_VECTOR}`,
        );
        return { copied, skipped: rows.length - kept.length };
      }),
    async count() {
      const r = await d.db.execute<{ expected: number; stored: number; incomplete: number }>(sql`
        select count(*)::int as expected, count(v.id)::int as stored, (count(*) - count(v.id))::int as incomplete
        from parl_record_embeddings e left join parl_record_vectors v on v.kind = e.kind and v.id = e.id where e.kind = ${kind}`);
      return r.rows[0]!;
    },
    async sample() {
      const r = await d.db.execute<{ id: string; embedding: string }>(sql`
        select id, embedding::text as embedding from parl_record_vectors where kind = ${kind} order by random() limit ${SAMPLE}`);
      return r.rows.map((x) => ({ id: x.id, text: null, embedding: JSON.parse(x.embedding) as number[] }));
    },
  };
}

// ── Sessions (Ask's transcript chunks) ───────────────────────────────────────────────────────────────────────────────

/** Sessions the copy may touch: the video is still there, and the worker isn't indexing it right now (it writes both stores itself). */
const COPYABLE = sql`video_deleted_at is null and stage <> 'indexing'`;

/** `updatedAt` as text: a JS date would drop the microseconds it is compared with. */
async function copyableSessions(db: Db): Promise<{ id: string; updatedAt: string }[]> {
  const r = await db.execute<{ id: string; updated_at: string }>(
    sql`select id, updated_at::text as updated_at from sessions where ${COPYABLE} order by created_at, id`,
  );
  return r.rows.map((x) => ({ id: x.id, updatedAt: x.updated_at }));
}

/** The collection's chunks in order, or "damaged" when it isn't exactly `c0`, `c1`, … with a text, times and a vector each. */
async function readSession(col: Collection): Promise<TranscriptChunk[] | "damaged"> {
  const chunks: TranscriptChunk[] = [];
  let read = 0;
  for await (const got of pages(col, ["documents", "embeddings", "metadatas"])) {
    read += got.ids.length;
    for (const [i, id] of got.ids.entries()) {
      const n = /^c(0|[1-9]\d*)$/.exec(id)?.[1];
      const [text, embedding, meta] = [got.documents[i], got.embeddings[i], got.metadatas[i]];
      const [startMs, endMs] = [meta?.startMs, meta?.endMs];
      if (n === undefined || typeof text !== "string" || !usable(embedding) || !isMs(startMs) || !isMs(endMs)) return "damaged";
      const speakers = Array.isArray(meta?.speakers) ? meta.speakers.map(String) : [];
      chunks[Number(n)] = { text, startMs, endMs, speakers, embedding };
    }
  }
  return chunks.length === read ? chunks : "damaged"; // ids are unique, so a longer array has a hole
}
const isMs = (v: unknown): v is number => Number.isInteger(v);

/**
 * Stores what was read, unless the session changed since it was listed; returns the chunks written. Chroma is read
 * before the lock, so the collection could have been made again in between. Three checks under the lock keep that old
 * text out: indexing sets the stage first (and `setStage` waits for this lock), so a run under way shows as `indexing`;
 * a finished one left its chunks here; and one whose Postgres write failed left neither, but it moved `updated_at`.
 */
function storeSession(db: Db, session: { id: string; updatedAt: string }, chunks: TranscriptChunk[]): Promise<number> {
  return db.transaction(async (tx) => {
    const row = await tx.execute(sql`
      select 1 from sessions where id = ${session.id} and ${COPYABLE} and updated_at = ${session.updatedAt}::timestamptz for no key update`);
    if (row.rows.length === 0 || (await sessionsWithChunks(tx, [session.id])).has(session.id)) return 0;
    await replaceTranscriptChunks(tx, session.id, chunks, E5_MODEL);
    return chunks.length;
  });
}

/** Transcript chunks have no bookkeeping row: a session is copied whole, and only while Postgres has no chunk of it. */
async function copySessions(d: CopyDeps): Promise<Checked> {
  const part: Part = { source: 0, copied: 0, skipped: 0, expected: 0, stored: 0, worstCosine: null };
  let ok = true;
  for (const session of await copyableSessions(d.db)) {
    const col = await open(d.chroma, collectionName(session.id));
    const size = col && (await unlessGone(col.count()));
    if (!col || !size) continue;
    part.source += size;
    if ((await sessionsWithChunks(d.db, [session.id])).has(session.id)) continue;
    const chunks = await unlessGone(readSession(col));
    if (chunks === "damaged") d.log(`sessions: the collection of ${session.id} is damaged and was left out`);
    const copied = chunks === null || chunks === "damaged" ? 0 : await storeSession(d.db, session, chunks);
    part.copied += copied;
    if (copied === 0) part.skipped += size;
  }
  const noCollection: string[] = [];
  for (const { id } of await copyableSessions(d.db)) {
    const col = await open(d.chroma, collectionName(id));
    const expected = col && (await unlessGone(col.count()));
    if (expected === null) {
      noCollection.push(id);
      continue;
    }
    const stored = Number((await d.db.execute<{ n: string }>(sql`select count(*) as n from transcript_chunks where session_id = ${id}`)).rows[0]!.n);
    part.expected += expected;
    part.stored += stored;
    if (stored !== expected) {
      ok = false;
      d.log(`sessions: ${id} has ${stored} of ${expected} chunks in Postgres`);
    }
  }
  const indexing = (await d.db.execute<{ id: string }>(sql`
    select id from sessions where video_deleted_at is null and stage = 'indexing' order by created_at, id`)).rows.map((r) => r.id);
  if (noCollection.length + indexing.length > 0) {
    const list = (ids: string[]) => (ids.length > 0 ? ` (${ids.join(", ")})` : "");
    d.log(`sessions left out: ${noCollection.length} without a collection${list(noCollection)}, ${indexing.length} being indexed${list(indexing)}`);
  }
  // Retention may have run beside the copy, or in an older release that doesn't know the table.
  const gone = await d.db.execute(sql`
    delete from transcript_chunks c using sessions s where s.id = c.session_id and s.video_deleted_at is not null`);
  if (gone.rowCount) d.log(`sessions: deleted ${gone.rowCount} chunks of videos already removed`);
  return { part, ok };
}
