import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import pg from "pg";
import { sql } from "drizzle-orm";
import { createDb, type Db } from "./client.ts";
import { replaceSpeechWindow, upsertMembers } from "./monitor.ts";
import { forgetEmbeddings, forgetRecordEmbeddings, markEmbedded, markRecordsEmbedded } from "./monitorEmbeddings.ts";
import { closestRecords, closestSpeeches, saveRecordVectors, saveSpeechChunks, speechChunksByKeys, VectorsMissingError } from "./monitorVectors.ts";
import { EMBEDDING_DIMENSIONS } from "../vectorStore.ts";

let db: Db;
let close: () => Promise<void>;
beforeAll(() => {
  ({ db, close } = createDb(process.env.TEST_DATABASE_URL!));
});
afterAll(() => close());
beforeEach(async () => {
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  await pool.query("TRUNCATE parl_speech_embeddings, parl_record_embeddings, parl_speeches, parl_members RESTART IDENTITY CASCADE");
  await pool.end();
});

const axis = (i: number) => Array.from({ length: EMBEDDING_DIMENSIONS }, (_, j) => (j === i ? 1 : 0));
const count = async (t: string) => Number((await db.execute<{ n: string }>(sql.raw(`select count(*) as n from ${t}`))).rows[0]!.n);

describe("speech chunks", () => {
  it("ranks the best chunk per speech, scores as numbers", async () => {
    await saveSpeechChunks(db, [
      { speechKey: "a", chunks: [{ text: "a0", embedding: axis(0) }, { text: "a1", embedding: axis(1) }] },
      { speechKey: "b", chunks: [{ text: "b0", embedding: axis(2) }] },
    ], "m");
    const hits = await closestSpeeches(db, axis(1), 10);
    expect(hits).toEqual([{ speechKey: "a", score: 1 }, { speechKey: "b", score: 0 }]);
    expect(typeof hits[0]!.score).toBe("number");
    expect(await closestSpeeches(db, axis(1), 1)).toEqual([{ speechKey: "a", score: 1 }]);
  });

  it("breaks equal scores by speech key", async () => {
    await saveSpeechChunks(db, [
      { speechKey: "z", chunks: [{ text: "", embedding: axis(3) }] },
      { speechKey: "m", chunks: [{ text: "", embedding: axis(3) }] },
    ], "m");
    expect((await closestSpeeches(db, axis(3), 10)).map((h) => h.speechKey)).toEqual(["m", "z"]);
  });

  it("saving a speech again with fewer chunks leaves no old chunk; empty chunks record 0", async () => {
    await saveSpeechChunks(db, [{ speechKey: "a", chunks: [0, 1, 2].map((i) => ({ text: `t${i}`, embedding: axis(i) })) }], "m");
    await saveSpeechChunks(db, [{ speechKey: "a", chunks: [{ text: "only", embedding: axis(5) }] }], "m");
    expect((await speechChunksByKeys(db, ["a"])).map((c) => c.text)).toEqual(["only"]);
    await saveSpeechChunks(db, [{ speechKey: "e", chunks: [] }], "m");
    const r = await db.execute<{ chunks: number }>(sql`select chunks from parl_speech_embeddings where speech_key = 'e'`);
    expect(r.rows[0]!.chunks).toBe(0);
    await saveSpeechChunks(db, [], "m");
  });

  it("the same speech twice in one call keeps only the last chunks", async () => {
    await saveSpeechChunks(db, [
      { speechKey: "a", chunks: [{ text: "one", embedding: axis(0) }, { text: "two", embedding: axis(1) }] },
      { speechKey: "a", chunks: [{ text: "three", embedding: axis(2) }] },
    ], "m");
    expect((await speechChunksByKeys(db, ["a"])).map((c) => c.text)).toEqual(["three"]);
  });

  it("returns stored text and embeddings in chunk order", async () => {
    await saveSpeechChunks(db, [{ speechKey: "a", chunks: [{ text: "x", embedding: axis(4) }, { text: "y", embedding: axis(7) }] }], "m");
    const got = await speechChunksByKeys(db, ["a", "nope"]);
    expect(got.map((c) => [c.speechKey, c.text])).toEqual([["a", "x"], ["a", "y"]]);
    expect(got[1]!.embedding).toEqual(axis(7));
    expect(await speechChunksByKeys(db, [])).toEqual([]);
  });

  it("a refresh that deletes and re-inserts the speech keeps its vectors", async () => {
    const ids = await upsertMembers(db, [{ house: "camara", externalId: 7, name: "A", party: null, uf: null, photoUrl: null }]);
    const m = ids.get(7)!;
    const row = { startsAt: "2026-03-01T10:00", phase: null, kind: null, summary: "", text: "Discurso.", keywords: "" };
    await replaceSpeechWindow(db, m, "2026-02-01", "2026-11-11", [row]);
    const key = (await db.execute<{ speech_key: string }>(sql`select speech_key from parl_speeches`)).rows[0]!.speech_key;
    await saveSpeechChunks(db, [{ speechKey: key, chunks: [{ text: "Discurso.", embedding: axis(0) }] }], "m");
    await replaceSpeechWindow(db, m, "2026-02-01", "2026-11-11", [row]);
    expect(await closestSpeeches(db, axis(0), 5)).toEqual([{ speechKey: key, score: 1 }]);
  });

  it("forgetEmbeddings removes the vectors", async () => {
    await saveSpeechChunks(db, [{ speechKey: "a", chunks: [{ text: "x", embedding: axis(0) }] }], "m");
    await forgetEmbeddings(db, ["a"]);
    expect(await count("parl_speech_chunks")).toBe(0);
  });

  it("inserts many chunks in parts", async () => {
    const chunks = Array.from({ length: 450 }, (_, i) => ({ text: `t${i}`, embedding: axis(i % 50) }));
    await saveSpeechChunks(db, [{ speechKey: "big", chunks }], "m");
    expect(await count("parl_speech_chunks")).toBe(450);
  });

  it("nothing copied yet: throws VectorsMissingError", async () => {
    await expect(closestSpeeches(db, axis(0), 5)).rejects.toBeInstanceOf(VectorsMissingError);
  });

  it("a speech recorded as embedded without its chunks here: throws instead of ranking the rest", async () => {
    await markEmbedded(db, [{ speechKey: "old", chunks: 2 }]); // as before the copy, or by a release that writes Chroma only
    await saveSpeechChunks(db, [{ speechKey: "new", chunks: [{ text: "x", embedding: axis(0) }] }], "m");
    await expect(closestSpeeches(db, axis(0), 5)).rejects.toBeInstanceOf(VectorsMissingError);
    await saveSpeechChunks(db, [{ speechKey: "old", chunks: [{ text: "y", embedding: axis(1) }] }], "m");
    expect((await closestSpeeches(db, axis(0), 5)).map((h) => h.speechKey)).toEqual(["new", "old"]);
  });

  it("a speech with no sentence (0 chunks) isn't missing, nor is one not embedded yet", async () => {
    const ids = await upsertMembers(db, [{ house: "camara", externalId: 7, name: "A", party: null, uf: null, photoUrl: null }]);
    await replaceSpeechWindow(db, ids.get(7)!, "2026-02-01", "2026-11-11", [
      { startsAt: "2026-03-01T10:00", phase: null, kind: null, summary: "", text: "Discurso.", keywords: "" },
    ]);
    await saveSpeechChunks(db, [{ speechKey: "header", chunks: [] }, { speechKey: "a", chunks: [{ text: "x", embedding: axis(0) }] }], "m");
    expect(await closestSpeeches(db, axis(0), 5)).toEqual([{ speechKey: "a", score: 1 }]);
  });
});

describe("record vectors", () => {
  const rec = (id: string, i: number) => ({ id, hash: `h${id}`, embedding: axis(i) });

  it("only the given ids are scored; kinds do not mix; duplicates do not matter", async () => {
    await saveRecordVectors(db, "bill", [rec("1", 0), rec("2", 1)], "m");
    await saveRecordVectors(db, "roll_call", [rec("1", 1)], "m");
    expect(await closestRecords(db, "bill", axis(1), ["1", "1"], 10)).toEqual([{ id: "1", score: 0 }]);
    expect(await closestRecords(db, "roll_call", axis(1), ["1", "2"], 10)).toEqual([{ id: "1", score: 1 }]);
    expect(await closestRecords(db, "bill", axis(1), [], 10)).toEqual([]);
    expect(await closestRecords(db, "bill", axis(1), ["2", "1"], 1)).toEqual([{ id: "2", score: 1 }]);
  });

  it("works with 6,000 ids; equal scores come back in id order", async () => {
    const rows = Array.from({ length: 6000 }, (_, i) => rec(String(i).padStart(5, "0"), 9));
    await saveRecordVectors(db, "bill", rows, "m");
    const hits = await closestRecords(db, "bill", axis(9), rows.map((r) => r.id), 3);
    expect(hits).toEqual(["00000", "00001", "00002"].map((id) => ({ id, score: 1 })));
  });

  it("saving again replaces the vector and the hash", async () => {
    await saveRecordVectors(db, "bill", [rec("1", 0)], "m");
    await saveRecordVectors(db, "bill", [{ id: "1", hash: "new", embedding: axis(2) }], "m");
    expect(await closestRecords(db, "bill", axis(2), ["1"], 5)).toEqual([{ id: "1", score: 1 }]);
    expect((await db.execute<{ hash: string }>(sql`select hash from parl_record_embeddings where id = '1'`)).rows[0]!.hash).toBe("new");
    await saveRecordVectors(db, "bill", [], "m");
  });

  it("forgetRecordEmbeddings removes the vectors", async () => {
    await saveRecordVectors(db, "bill", [rec("1", 0)], "m");
    await forgetRecordEmbeddings(db, "bill", ["1"]);
    expect(await count("parl_record_vectors")).toBe(0);
  });

  it("nothing copied yet for that kind: throws VectorsMissingError", async () => {
    await expect(closestRecords(db, "bill", axis(0), ["1"], 5)).rejects.toBeInstanceOf(VectorsMissingError);
    await saveRecordVectors(db, "bill", [rec("1", 0)], "m");
    await expect(closestRecords(db, "roll_call", axis(0), ["1"], 5)).rejects.toBeInstanceOf(VectorsMissingError);
    await expect(closestRecords(db, "bill", axis(0), [], 5)).resolves.toEqual([]);
  });

  it("a given id recorded as embedded without its vector here: throws; outside the given ids or of the other kind it doesn't matter", async () => {
    await saveRecordVectors(db, "bill", [rec("1", 0), rec("2", 1)], "m");
    await markRecordsEmbedded(db, "bill", [{ id: "3", hash: "h3" }]);
    await markRecordsEmbedded(db, "roll_call", [{ id: "1", hash: "h1" }]);
    await expect(closestRecords(db, "bill", axis(0), ["1", "3"], 5)).rejects.toBeInstanceOf(VectorsMissingError);
    expect(await closestRecords(db, "bill", axis(0), ["1", "2"], 5)).toEqual([{ id: "1", score: 1 }, { id: "2", score: 0 }]);
  });

  it("a new record not embedded yet is skipped, not missing", async () => {
    await saveRecordVectors(db, "bill", [rec("1", 0)], "m");
    expect(await closestRecords(db, "bill", axis(0), ["1", "new"], 5)).toEqual([{ id: "1", score: 1 }]);
  });
});
