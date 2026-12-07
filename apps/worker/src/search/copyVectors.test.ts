import { randomUUID } from "node:crypto";
import { ChromaClient, type Collection } from "chromadb";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { EMBEDDING_DIMENSIONS, OWNER_ID, type Stage, type Word } from "@digestor/core";
import {
  createDb, createSession, markRecordsEmbedded, replaceBillAuthors, replaceSpeechWindow, replaceTranscriptChunks, setStage, updateSession, upsertBills,
  upsertMembers, upsertRollCalls, type Db, type RollCallInput,
} from "@digestor/core/server";
import { embedRecords, type RecordDeps } from "../monitor/embedRecords.js";
import { embedSpeeches } from "../monitor/embedSpeeches.js";
import { copyVectors, type CopyDeps } from "./copyVectors.js";
import { E5_MODEL, FakeEmbedder } from "./embed.js";
import { collectionName, indexSession } from "./index.js";

const chroma = new ChromaClient({ host: new URL(process.env.CHROMA_URL ?? "http://chroma:8000").hostname, port: 8000 });
const made: string[] = [];
let db: Db;
let close: () => Promise<void>;
beforeAll(() => {
  ({ db, close } = createDb(process.env.TEST_DATABASE_URL!));
});
afterAll(async () => {
  for (const name of made) await chroma.deleteCollection({ name }).catch(() => undefined);
  await close();
});
beforeEach(async () => {
  await db.execute(sql`TRUNCATE sessions, parl_record_embeddings, parl_speech_embeddings, parl_speeches, parl_roll_calls, parl_bills, parl_bill_authors, parl_members RESTART IDENTITY CASCADE`);
});

type TestDeps = RecordDeps & CopyDeps & { collection: string; collections: { roll_call: string; bill: string }; lines: string[] };
function deps(): TestDeps {
  const name = () => {
    const n = `test_copy_${randomUUID().replaceAll("-", "")}`;
    made.push(n);
    return n;
  };
  const lines: string[] = [];
  return {
    db, chroma, embedder: new FakeEmbedder(), store: "chroma", collection: name(), collections: { roll_call: name(), bill: name() },
    lines, log: (line) => void lines.push(line),
  };
}

const rollCall = (id: string, description: string): RollCallInput => ({
  id, date: "2026-03-01", registeredAt: null, description, yes: 1, no: 1, other: 0, billId: null, billLabel: null, billSummary: "",
});
const longText = Array.from({ length: 40 }, (_, i) => `Esta é a frase número ${i} do discurso sobre a reforma da previdência e a saúde.`).join(" ");
/** One sentence of 3 s per entry: about 16 sentences make a chunk. */
const talk = (sentences: number): Word[] =>
  Array.from({ length: sentences * 10 }, (_, i) => ({
    text: i % 10 === 9 ? `word${i}.` : `word${i}`, startMs: i * 300, endMs: i * 300 + 280, confidence: 0.9, speaker: i < sentences * 5 ? "A" : "B",
  }));
const vectorOf = (i: number) => Array.from({ length: EMBEDDING_DIMENSIONS }, (_, j) => (j === i % EMBEDDING_DIMENSIONS ? 1 : 0));

/** Two speeches (one of several chunks), two roll calls and two bills, in Chroma and in Postgres, as the worker writes them. */
async function seedMonitor(d: TestDeps): Promise<void> {
  const ids = await upsertMembers(db, [{ house: "camara", externalId: 7, name: "A", party: null, uf: null, photoUrl: null }]);
  await replaceSpeechWindow(db, ids.get(7)!, "2026-02-01", "2026-11-11", [
    { startsAt: "2026-03-01T10:00", phase: null, kind: null, summary: "", text: longText, keywords: "" },
    { startsAt: "2026-03-02T10:00", phase: null, kind: null, summary: "", text: "Um discurso curto.", keywords: "" },
  ]);
  await upsertRollCalls(db, [rollCall("1-1", "Aprovado."), rollCall("2-1", "Rejeitado.")]);
  await upsertBills(db, [1, 2].map((i) => ({ id: i, type: "PL", number: i, year: 2026, summary: `Assunto ${i}.`, presentedAt: "2026-03-01T10:00" })));
  await replaceBillAuthors(db, [1, 2], [1, 2].map((billId) => ({ billId, memberId: ids.get(7)!, firstAuthor: true })));
  await embedSpeeches(d);
  await embedRecords(d, "roll_call");
  await embedRecords(d, "bill");
}
async function newSession(stage: Stage = "ready"): Promise<string> {
  const s = await createSession(db, { title: "t", source: "upload", ownerId: OWNER_ID });
  await setStage(db, s.id, stage, 100);
  made.push(collectionName(s.id));
  return s.id;
}
async function indexedSession(d: TestDeps, sentences = 60): Promise<string> {
  const id = await newSession();
  await indexSession(d, id, talk(sentences));
  return id;
}

/** Back to before this release: everything is in Chroma and recorded, no vector is in Postgres. */
const emptyPostgres = () => db.execute(sql`TRUNCATE parl_speech_chunks, parl_record_vectors, transcript_chunks`);
type Stored = { row: string; embedding: number[]; xmin: string };
/** Every stored row: its columns but the vector as text, the vector, and the transaction that wrote it (a rewritten row has another one). */
async function rows(): Promise<Stored[]> {
  const of = (table: string) => sql`select (to_jsonb(t) - 'embedding')::text as row, t.embedding::text as embedding, t.xmin::text as xmin from ${sql.raw(table)} t`;
  const r = await db.execute<{ row: string; embedding: string; xmin: string }>(
    sql`${of("parl_speech_chunks")} union all ${of("parl_record_vectors")} union all ${of("transcript_chunks")} order by 1`,
  );
  return r.rows.map((v) => ({ ...v, embedding: JSON.parse(v.embedding) as number[] }));
}
/** The same rows; the vectors up to the rounding of Chroma's own normalisation. */
function expectSameRows(now: Stored[], then: Stored[]): void {
  expect(now.map((r) => r.row)).toEqual(then.map((r) => r.row));
  for (const [i, r] of now.entries()) expect(Math.hypot(...r.embedding.map((v, j) => v - then[i]!.embedding[j]!))).toBeLessThan(1e-5);
}
const sumOfChunks = async () => Number((await db.execute<{ n: string }>(sql`select sum(chunks) as n from parl_speech_embeddings`)).rows[0]!.n);
const chunksOf = async (id: string) => Number((await db.execute<{ n: string }>(sql`select count(*) as n from transcript_chunks where session_id = ${id}`)).rows[0]!.n);
const recordVector = async (id: string) =>
  JSON.parse((await db.execute<{ v: string }>(sql`select embedding::text as v from parl_record_vectors where kind = 'roll_call' and id = ${id}`)).rows[0]!.v) as number[];

/** The real client, running `then` once, right after the first `method` call on the collection `name` answered ("open": right after it was opened). */
function after(name: string, method: "open" | "get" | "count", then: () => Promise<unknown>): ChromaClient {
  let done = false;
  const wrap = (col: Collection) =>
    new Proxy(col, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as unknown;
        if (typeof value !== "function") return value;
        return async (...args: unknown[]) => {
          const out = await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
          if (prop === method && !done) {
            done = true;
            await then();
          }
          return out;
        };
      },
    });
  return {
    getCollection: async (args: { name: string }) => {
      const col = await chroma.getCollection(args);
      if (args.name !== name) return col;
      if (method === "open" && !done) {
        done = true;
        await then();
      }
      return wrap(col);
    },
  } as unknown as ChromaClient;
}

const EMPTY = { source: 0, copied: 0, skipped: 0, expected: 0, stored: 0, worstCosine: null };

describe("copyVectors (real Chroma and Postgres)", () => {
  it("copies every collection: the rows are the ones the worker would have written", async () => {
    const d = deps();
    await seedMonitor(d);
    const id = await indexedSession(d, 200); // more than 10 chunks: c10 must not come before c2
    const before = await rows();
    const [chunks, sessionChunks] = [await sumOfChunks(), await chunksOf(id)];
    expect(chunks).toBeGreaterThan(3);
    expect(sessionChunks).toBeGreaterThan(10);
    await emptyPostgres();

    const r = await copyVectors(d);
    expect(r).toMatchObject({
      speeches: { source: chunks, copied: chunks, skipped: 0, expected: chunks, stored: chunks },
      rollCalls: { source: 2, copied: 2, skipped: 0, expected: 2, stored: 2 },
      bills: { source: 2, copied: 2, skipped: 0, expected: 2, stored: 2 },
      sessions: { source: sessionChunks, copied: sessionChunks, skipped: 0, expected: sessionChunks, stored: sessionChunks, worstCosine: null },
      ok: true,
    });
    for (const p of [r.speeches, r.rollCalls, r.bills]) expect(p.worstCosine).toBeGreaterThanOrEqual(0.9999);
    expectSameRows(await rows(), before);
    expect(before.every((b) => b.row.includes(E5_MODEL))).toBe(true);
  });

  it("a second run writes nothing and still reports ok", async () => {
    const d = deps();
    await seedMonitor(d);
    await indexedSession(d);
    await emptyPostgres();
    const first = await copyVectors(d);
    const before = await rows();
    const second = await copyVectors(d);
    expect(await rows()).toEqual(before);
    const again = (p: typeof first.speeches) => ({ ...p, copied: 0 });
    expect(second).toEqual({
      speeches: again(first.speeches), rollCalls: again(first.rollCalls), bills: again(first.bills), sessions: again(first.sessions), ok: true,
    });
  });

  it("reads and writes more than one page", async () => {
    const d = deps();
    const all = Array.from({ length: 620 }, (_, i) => ({ id: String(i), hash: "h" }));
    await markRecordsEmbedded(db, "bill", all);
    const col = await chroma.getOrCreateCollection({ name: d.collections.bill, embeddingFunction: null });
    await col.add({ ids: all.map((r) => r.id), embeddings: all.map((_, i) => vectorOf(i)), documents: all.map((r) => r.id) });
    const r = await copyVectors(d);
    expect(r.bills).toEqual({ source: 620, copied: 620, skipped: 0, expected: 620, stored: 620, worstCosine: 1 });
    expect(r.ok).toBe(true);
  });

  it("skips and counts vectors nobody recorded: an unknown key, a chunk past the speech's count, an id that isn't one, an unknown record", async () => {
    const d = deps();
    await seedMonitor(d);
    const before = await rows();
    const chunks = await sumOfChunks();
    await emptyPostgres();
    const key = (await db.execute<{ k: string; n: number }>(sql`select speech_key as k, chunks as n from parl_speech_embeddings where chunks > 1`)).rows[0]!;
    const speeches = await chroma.getCollection({ name: d.collection });
    const ids = ["7:2020-01-01T10:00:gone#0", `${key.k}#${key.n}`, "no-chunk-number"];
    await speeches.add({ ids, embeddings: ids.map((_, i) => vectorOf(i)), documents: ids });
    const rollCalls = await chroma.getCollection({ name: d.collections.roll_call });
    await rollCalls.add({ ids: ["9-9"], embeddings: [vectorOf(1)], documents: ["gone"] });

    const r = await copyVectors(d);
    expect(r.speeches).toMatchObject({ source: chunks + 3, copied: chunks, skipped: 3, expected: chunks, stored: chunks });
    expect(r.rollCalls).toMatchObject({ source: 3, copied: 2, skipped: 1, expected: 2, stored: 2 });
    expect(r.ok).toBe(true);
    expectSameRows(await rows(), before);
  });

  it("doesn't rewrite rows the worker already stored", async () => {
    const d = deps();
    await seedMonitor(d);
    const before = await rows();
    const r = await copyVectors(d);
    expect([r.speeches.copied, r.rollCalls.copied, r.bills.copied]).toEqual([0, 0, 0]);
    expect(await rows()).toEqual(before);
    expect(r.ok).toBe(true);
  });

  it("a vector missing in Chroma makes ok false, for a speech chunk and for a record", async () => {
    const d = deps();
    await seedMonitor(d);
    await emptyPostgres();
    const chunks = await sumOfChunks();
    const speeches = await chroma.getCollection({ name: d.collection });
    await speeches.delete({ ids: [(await speeches.get({ include: [], limit: 1 })).ids[0]!] });
    const r = await copyVectors(d);
    expect(r.speeches).toMatchObject({ expected: chunks, stored: chunks - 1 });
    expect(r.ok).toBe(false);
    expect(d.lines.join("\n")).toContain("speeches:");

    const e = deps();
    await embedRecords(e, "roll_call"); // nothing new: only creates the collection, so both records are missing
    const none = await copyVectors({ ...d, collections: { ...d.collections, roll_call: e.collections.roll_call } });
    expect(none.rollCalls).toMatchObject({ source: 0, expected: 2, stored: 2 });
    expect(none.ok).toBe(false); // stored by the first run, but nothing is left to compare them with
  });

  it("a monitor collection that doesn't exist while records are marked as embedded makes ok false", async () => {
    const d = deps();
    await seedMonitor(d);
    await emptyPostgres();
    const chunks = await sumOfChunks();
    const r = await copyVectors({ ...d, collection: "test_copy_never_made", collections: { ...d.collections, bill: "test_copy_never_made" } });
    expect(r.speeches).toEqual({ ...EMPTY, expected: chunks });
    expect(r.bills).toEqual({ ...EMPTY, expected: 2 });
    expect(r.rollCalls).toMatchObject({ copied: 2, stored: 2 });
    expect(r.ok).toBe(false);
  });

  it("a collection that doesn't exist counts 0 and isn't an error", async () => {
    const d = deps();
    await newSession(); // a session that was never indexed
    expect(await copyVectors(d)).toEqual({ speeches: EMPTY, rollCalls: EMPTY, bills: EMPTY, sessions: EMPTY, ok: true });
  });
});

describe("copyVectors beside the daily job", () => {
  it("a record embedded again while it runs keeps its new vector, the others are still corrected", async () => {
    const d = deps();
    await seedMonitor(d);
    await db.execute(sql`update parl_record_vectors set embedding = ${JSON.stringify(vectorOf(5))}::vector where id = '2-1'`); // an older vector: overwritten
    const text = "Aprovado o novo texto.";
    const chromaThen = after(d.collections.roll_call, "get", async () => {
      await upsertRollCalls(db, [rollCall("1-1", text)]);
      await embedRecords(d, "roll_call");
    });
    const r = await copyVectors({ ...d, chroma: chromaThen });
    const [fresh] = await new FakeEmbedder().embed([text], "passage");
    const [other] = await new FakeEmbedder().embed(["Rejeitado."], "passage");
    (await recordVector("1-1")).forEach((v, i) => expect(v).toBeCloseTo(fresh![i]!, 5));
    (await recordVector("2-1")).forEach((v, i) => expect(v).toBeCloseTo(other![i]!, 5));
    expect(r.rollCalls).toMatchObject({ source: 2, copied: 1, skipped: 1, expected: 2, stored: 2 });
    expect(r.ok).toBe(true);
  });

  it("never waits for an item the job is writing right now: it is left to the job and the check says it isn't there yet", async () => {
    const d = deps();
    await seedMonitor(d);
    await emptyPostgres();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const ready = new Promise<void>((resolve) => (locked = resolve));
    const job = db.transaction(async (tx) => {
      await markRecordsEmbedded(tx, "roll_call", [{ id: "1-1", hash: "new" }]);
      locked();
      await held;
    });
    await ready;
    try {
      const r = await copyVectors(d);
      expect(r.rollCalls).toMatchObject({ copied: 1, skipped: 1, expected: 2, stored: 1 });
      expect(r.ok).toBe(false);
    } finally {
      release();
      await job;
    }
  });

  it("a stored vector or text that differs from its source makes ok false", async () => {
    const d = deps();
    await seedMonitor(d);
    // Recorded later than the copy begins, so the copy must not touch them and only the comparison can see the difference.
    await db.execute(sql`update parl_record_embeddings set embedded_at = now() + interval '1 hour'`);
    await db.execute(sql`update parl_speech_embeddings set embedded_at = now() + interval '1 hour'`);
    expect((await copyVectors(d)).ok).toBe(true);
    await db.execute(sql`update parl_speech_chunks set text = 'another text' where text = 'Um discurso curto.'`);
    const text = await copyVectors(d);
    expect(text.speeches.worstCosine).toBeGreaterThanOrEqual(0.9999);
    expect(text.ok).toBe(false);
    await db.execute(sql`update parl_speech_chunks set text = 'Um discurso curto.' where text = 'another text'`);
    await db.execute(sql`update parl_record_vectors set embedding = ${JSON.stringify(vectorOf(5))}::vector where id = '2-1'`);
    const vector = await copyVectors(d);
    expect(vector.rollCalls.worstCosine).toBeLessThan(0.9999);
    expect(vector.ok).toBe(false);
  });
});

describe("copyVectors: sessions", () => {
  it("leaves chunks already in Postgres alone; a session with some missing there makes ok false", async () => {
    const d = deps();
    const id = await indexedSession(d);
    const n = await chunksOf(id);
    await db.execute(sql`delete from transcript_chunks where session_id = ${id} and chunk = 0`);
    const r = await copyVectors(d);
    expect(r.sessions).toEqual({ source: n, copied: 0, skipped: 0, expected: n, stored: n - 1, worstCosine: null });
    expect(r.ok).toBe(false);
    expect(d.lines.join("\n")).toContain(id);
  });

  it("a session whose video was removed isn't copied, also when that happens during the run, and loses leftover chunks", async () => {
    const d = deps();
    const removed = await indexedSession(d);
    const going = await indexedSession(d);
    const kept = await indexedSession(d);
    await db.execute(sql`delete from transcript_chunks where session_id <> ${removed}`);
    await updateSession(db, removed, { videoDeletedAt: new Date() });
    const chromaThen = after(collectionName(going), "count", () => updateSession(db, going, { videoDeletedAt: new Date() }));
    const r = await copyVectors({ ...d, chroma: chromaThen });
    const n = await chunksOf(kept);
    expect(n).toBeGreaterThan(0);
    expect([await chunksOf(removed), await chunksOf(going)]).toEqual([0, 0]);
    expect(r.sessions).toMatchObject({ source: 2 * n, copied: n, skipped: n, expected: n, stored: n });
    expect(r.ok).toBe(true);
  });

  it("a session being indexed right now is the worker's: not copied, not checked", async () => {
    const d = deps();
    const id = await indexedSession(d);
    await emptyPostgres();
    await setStage(db, id, "indexing", 70);
    const r = await copyVectors(d);
    expect(r).toMatchObject({ sessions: EMPTY, ok: true });
    expect(await chunksOf(id)).toBe(0);
    expect(d.lines).toEqual([`sessions left out: 0 without a collection, 1 being indexed (${id})`]);
  });

  it("a session that starts indexing after its collection was read isn't written", async () => {
    const d = deps();
    const id = await indexedSession(d);
    const n = await chunksOf(id);
    await emptyPostgres();
    const r = await copyVectors({ ...d, chroma: after(collectionName(id), "get", () => setStage(db, id, "indexing", 70)) });
    expect(r.sessions).toEqual({ ...EMPTY, source: n, skipped: n });
    expect(r.ok).toBe(true);
    expect(await chunksOf(id)).toBe(0);
  });

  it("a session indexed again between the read and the write never gets the old text, even if its Postgres write failed", async () => {
    const d = deps();
    const id = await indexedSession(d, 60);
    const old = await chunksOf(id);
    await emptyPostgres();
    const chromaThen = after(collectionName(id), "get", async () => {
      await setStage(db, id, "indexing", 70);
      await indexSession(d, id, talk(120));
      await emptyPostgres(); // as if only Chroma had been written
      await setStage(db, id, "ready", 100);
    });
    const r = await copyVectors({ ...d, chroma: chromaThen });
    expect(r.sessions).toMatchObject({ source: old, copied: 0, skipped: old, stored: 0 });
    expect(r.ok).toBe(false);
    const again = await copyVectors(d);
    expect(again.sessions.copied).toBeGreaterThan(old);
    expect(again.ok).toBe(true);
  });

  it("a collection deleted while the copy runs is skipped: the other sessions, the check and the clean-up still run", async () => {
    const d = deps();
    const [opened, counted, kept, removed] = [await indexedSession(d), await indexedSession(d), await indexedSession(d), await indexedSession(d)];
    const n = await chunksOf(kept);
    await db.execute(sql`delete from transcript_chunks where session_id <> ${removed}`);
    await updateSession(db, removed, { videoDeletedAt: new Date() });
    const drop = (id: string) => () => chroma.deleteCollection({ name: collectionName(id) });
    const [a, b] = [after(collectionName(opened), "open", drop(opened)), after(collectionName(counted), "count", drop(counted))];
    const both = { getCollection: (args: { name: string }) => (args.name === collectionName(opened) ? a : b).getCollection(args) } as unknown as ChromaClient;
    const r = await copyVectors({ ...d, chroma: both });
    expect(r.sessions).toEqual({ source: 2 * n, copied: n, skipped: n, expected: n, stored: n, worstCosine: null });
    expect(r.ok).toBe(true);
    expect([await chunksOf(opened), await chunksOf(counted), await chunksOf(kept), await chunksOf(removed)]).toEqual([0, 0, n, 0]);
    expect(d.lines).toContain(`sessions left out: 2 without a collection (${opened}, ${counted}), 0 being indexed`);
  });

  it("a damaged collection (a chunk missing in the middle, vectors of another size, a time that isn't one) is left out whole and reported", async () => {
    const d = deps();
    const gap = await indexedSession(d);
    const short = await newSession();
    const untimed = await newSession();
    const n = await chunksOf(gap);
    await emptyPostgres();
    await (await chroma.getCollection({ name: collectionName(gap) })).delete({ ids: ["c1"] });
    const col = await chroma.getOrCreateCollection({ name: collectionName(short), embeddingFunction: null });
    await col.add({ ids: ["c0"], embeddings: [[1, 0, 0]], documents: ["t"], metadatas: [{ startMs: 0, endMs: 1, speakers: ["A"] }] });
    const times = await chroma.getOrCreateCollection({ name: collectionName(untimed), embeddingFunction: null });
    await times.add({ ids: ["c0"], embeddings: [vectorOf(0)], documents: ["t"], metadatas: [{ startMs: "soon", endMs: 1, speakers: ["A"] }] });
    const r = await copyVectors(d);
    expect(r.sessions).toMatchObject({ source: n + 1, copied: 0, skipped: n + 1, expected: n + 1, stored: 0 });
    expect(r.ok).toBe(false);
    for (const id of [gap, short, untimed]) expect(d.lines).toContain(`sessions: the collection of ${id} is damaged and was left out`);
  });

  it("copies beside a session that already has its chunks", async () => {
    const d = deps();
    const [a, b] = [await indexedSession(d), await indexedSession(d)];
    const n = await chunksOf(a);
    await db.execute(sql`delete from transcript_chunks where session_id = ${b}`);
    await replaceTranscriptChunks(db, a, Array.from({ length: n }, (_, i) => ({ text: "newer", startMs: i, endMs: i + 1, speakers: ["A"], embedding: vectorOf(i) })), E5_MODEL);
    const r = await copyVectors(d);
    expect(r.sessions).toMatchObject({ source: 2 * n, copied: n, skipped: 0, expected: 2 * n, stored: 2 * n });
    const texts = await db.execute<{ text: string }>(sql`select distinct text from transcript_chunks where session_id = ${a}`);
    expect(texts.rows).toEqual([{ text: "newer" }]);
  });
});
