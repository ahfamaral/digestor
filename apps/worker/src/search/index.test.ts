import { randomUUID } from "node:crypto";
import { ChromaClient } from "chromadb";
import { afterAll, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { OWNER_ID, type Word } from "@digestor/core";
import { VectorsMissingError, createDb, createSession, deleteSession } from "@digestor/core/server";
import { FakeEmbedder } from "./embed.js";
import { chunkTranscript, collectionName, deleteSessionIndex, indexSession, indexedSessions, searchTranscript } from "./index.js";

/** ~3 s sentences, 300 ms per word, so a 3-minute talk is about 60 sentences. */
function talk(sentences: number, speakerOf: (i: number) => string = () => "A"): Word[] {
  const words: Word[] = [];
  let t = 0;
  for (let s = 0; s < sentences; s++) {
    for (let w = 0; w < 10; w++) {
      const last = w === 9;
      words.push({ text: last ? `sentence${s}word${w}.` : `s${s}w${w}`, startMs: t, endMs: t + 280, confidence: 0.9, speaker: speakerOf(s) });
      t += 300;
    }
  }
  return words;
}

describe("chunkTranscript", () => {
  it("windows are 45–60 s and end on sentence boundaries", () => {
    const words = talk(60, (i) => (i < 30 ? "A" : "B"));
    const chunks = chunkTranscript(words);
    expect(chunks.length).toBeGreaterThan(2);
    for (const [i, c] of chunks.entries()) {
      const len = c.endMs - c.startMs;
      expect(len).toBeLessThanOrEqual(60_000);
      if (i < chunks.length - 1) expect(len).toBeGreaterThanOrEqual(45_000);
      expect(c.text.trimEnd().endsWith(".")).toBe(true);
    }
    expect(chunks[0]!.startMs).toBe(0);
    expect(chunks.at(-1)!.endMs).toBe(words.at(-1)!.endMs);
    expect(new Set(chunks.map((c) => c.id)).size).toBe(chunks.length);
    expect(chunks.flatMap((c) => c.speakers)).toContain("B");
  });
  it("returns nothing for an empty transcript", () => expect(chunkTranscript([])).toEqual([]));
});

const chroma = new ChromaClient({ host: new URL(process.env.CHROMA_URL ?? "http://chroma:8000").hostname, port: 8000 });
const { db, close } = createDb(process.env.TEST_DATABASE_URL!);
const created: string[] = [];
/** A real session row: the Postgres chunks reference it. */
const newSession = async () => {
  const s = await createSession(db, { title: "t", source: "upload", ownerId: OWNER_ID });
  created.push(s.id);
  return s.id;
};
afterAll(async () => {
  for (const id of created) await deleteSessionIndex({ db, chroma }, id).catch(() => undefined);
  for (const id of created) await deleteSession(db, id).catch(() => undefined);
  await close();
});

describe("indexSession / searchTranscript (real Chroma and Postgres, FakeEmbedder)", () => {
  const embedder = new FakeEmbedder();
  const deps = { db, chroma, embedder, store: "chroma" as const };
  const pgDeps = { ...deps, store: "postgres" as const };
  const chunkCount = async (id: string) => Number((await db.execute<{ n: string }>(sql`select count(*) as n from transcript_chunks where session_id = ${id}`)).rows[0]!.n);

  it("indexSession is idempotent and both stores hold the same chunks", async () => {
    const id = await newSession();
    const words = talk(40);
    const n = await indexSession(deps, id, words);
    expect(n).toBe(chunkTranscript(words).length);
    expect(await indexSession(deps, id, words)).toBe(n);
    const col = await chroma.getCollection({ name: collectionName(id) });
    expect(await col.count()).toBe(n);
    expect(await chunkCount(id)).toBe(n);
  });

  it("searchTranscript returns the closest chunk first", async () => {
    const id = await newSession();
    const words = talk(60);
    await indexSession(deps, id, words);
    const target = chunkTranscript(words)[1]!;
    const hits = await searchTranscript(deps, id, target.text, 3);
    expect(hits).toHaveLength(3);
    expect(hits[0]).toMatchObject({ text: target.text, startMs: target.startMs, endMs: target.endMs, speakers: ["A"] });
    expect(hits[0]!.score).toBeCloseTo(1, 3);
    expect(hits[0]!.score).toBeGreaterThan(hits[1]!.score);
  });

  it("searchTranscript gives the same hits from both stores", async () => {
    const id = await newSession();
    const words = talk(60, (i) => (i < 30 ? "A" : "B"));
    await indexSession(deps, id, words);
    const query = chunkTranscript(words)[2]!.text;
    const fromChroma = await searchTranscript(deps, id, query, 4);
    const fromPostgres = await searchTranscript(pgDeps, id, query, 4);
    expect(fromPostgres.map((h) => ({ ...h, score: undefined }))).toEqual(fromChroma.map((h) => ({ ...h, score: undefined })));
    fromPostgres.forEach((h, i) => expect(h.score).toBeCloseTo(fromChroma[i]!.score, 4));
  });

  it("reading follows the store: Postgres makes no Chroma call, and a session without an index throws in both", async () => {
    const id = await newSession();
    await indexSession(deps, id, talk(20));
    const noChroma = { ...pgDeps, chroma: new Proxy({}, { get: () => () => Promise.reject(new Error("Chroma was called")) }) as unknown as ChromaClient };
    expect((await searchTranscript(noChroma, id, "anything", 2)).length).toBe(2);
    expect(await indexedSessions(noChroma, [id])).toEqual(new Set([id]));
    const none = await newSession();
    await expect(searchTranscript(pgDeps, none, "q")).rejects.toBeInstanceOf(VectorsMissingError);
    await expect(searchTranscript(deps, none, "q")).rejects.toThrow();
  });

  it("reading Chroma, a failed Chroma write throws and leaves the Postgres chunks of the old index alone", async () => {
    const id = await newSession();
    await indexSession(deps, id, talk(20));
    const before = await chunkCount(id);
    const down = { ...deps, chroma: { deleteCollection: async () => Promise.reject(new Error("chroma down")) } as unknown as ChromaClient };
    await expect(indexSession(down, id, talk(30))).rejects.toThrow("chroma down");
    expect(await chunkCount(id)).toBe(before);
  });

  it("reading Postgres, a failed Chroma write is logged and the video can still be searched", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const id = await newSession();
      const words = talk(30);
      const down = { ...pgDeps, chroma: { deleteCollection: async () => Promise.reject(new Error("chroma down")) } as unknown as ChromaClient };
      expect(await indexSession(down, id, words)).toBe(chunkTranscript(words).length);
      const target = chunkTranscript(words)[1]!;
      expect((await searchTranscript(down, id, target.text, 1))[0]).toMatchObject({ text: target.text });
      expect(log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(id), expect.objectContaining({ message: "chroma down" }));
    } finally {
      log.mockRestore();
    }
  });

  it("a failed Postgres write throws whichever store is read", async () => {
    const gone = randomUUID(); // no session row, so the chunks' foreign key refuses them
    await expect(indexSession(deps, gone, talk(20))).rejects.toThrow();
    await expect(indexSession(pgDeps, gone, talk(20))).rejects.toThrow();
    await deleteSessionIndex(deps, gone);
  });

  it("indexedSessions keeps only the sessions that have an index", async () => {
    const id = await newSession();
    await indexSession(deps, id, talk(20));
    const missing = randomUUID();
    expect(await indexedSessions(deps, [missing, id])).toEqual(new Set([id]));
    expect(await indexedSessions(pgDeps, [missing, id])).toEqual(new Set([id]));
    await deleteSessionIndex(deps, id);
    expect(await indexedSessions(deps, [id])).toEqual(new Set());
    expect(await indexedSessions(pgDeps, [id])).toEqual(new Set());
    expect(await chunkCount(id)).toBe(0);
  });

  it("deleteSessionIndex tolerates a missing collection and works without Chroma", async () => {
    await expect(deleteSessionIndex({ db, chroma }, randomUUID())).resolves.toBeUndefined();
    const id = await newSession();
    await indexSession(deps, id, talk(20));
    await deleteSessionIndex({ db }, id);
    expect(await chunkCount(id)).toBe(0);
    await deleteSessionIndex({ db, chroma }, id); // the collection is still there; now it goes
  });
});

describe.skipIf(!process.env.RUN_E5_TEST)("real e5 model", () => {
  it("ranks a translated sentence above an unrelated one", { timeout: 300_000 }, async () => {
    const { createE5Embedder } = await import("./embed.js");
    const e = createE5Embedder();
    const [q] = await e.embed(["Where was the minister born?"], "query");
    const [a, b] = await e.embed(["O ministro nasceu em Lisboa.", "A receita leva três ovos e farinha."], "passage");
    const dot = (x: number[], y: number[]) => x.reduce((s, v, i) => s + v * y[i]!, 0);
    expect(q!.length).toBe(384);
    expect(dot(q!, a!)).toBeGreaterThan(dot(q!, b!));
  });
});
