import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { createDb, type Db } from "./client.ts";
import { createSession, deleteSession, updateSession } from "./repo.ts";
import { VectorsMissingError } from "./monitorVectors.ts";
import {
  closestTranscriptChunks, deleteChunksOfRemovedVideos, deleteTranscriptChunks, replaceTranscriptChunks, sessionsWithChunks,
} from "./transcriptChunks.ts";
import { EMBEDDING_DIMENSIONS } from "../vectorStore.ts";

let db: Db;
let close: () => Promise<void>;
const made: string[] = [];
beforeAll(() => {
  ({ db, close } = createDb(process.env.TEST_DATABASE_URL!));
});
afterAll(async () => {
  for (const id of made) await deleteSession(db, id).catch(() => undefined);
  await close();
});

const newSession = async () => {
  const s = await createSession(db, { title: "t", source: "upload", ownerId: "owner" });
  made.push(s.id);
  return s.id;
};
const axis = (i: number) => Array.from({ length: EMBEDDING_DIMENSIONS }, (_, j) => (j === i ? 1 : 0));
const chunk = (text: string, i: number, speakers = ["A"]) => ({ text, startMs: i * 1000, endMs: i * 1000 + 900, speakers, embedding: axis(i) });

describe("transcript chunks", () => {
  it("ranks best first with the stored times and speakers, and never returns another session's chunk", async () => {
    const a = await newSession();
    const b = await newSession();
    await replaceTranscriptChunks(db, a, [chunk("zero", 0, ["A", "B"]), chunk("one", 1)], "m");
    await replaceTranscriptChunks(db, b, [chunk("other", 1)], "m");
    const hits = await closestTranscriptChunks(db, a, axis(1), 5);
    expect(hits).toEqual([
      { text: "one", startMs: 1000, endMs: 1900, speakers: ["A"], score: 1 },
      { text: "zero", startMs: 0, endMs: 900, speakers: ["A", "B"], score: 0 },
    ]);
    expect(typeof hits[0]!.score).toBe("number");
    expect(await closestTranscriptChunks(db, a, axis(1), 1)).toHaveLength(1);
  });

  it("breaks equal scores by chunk and replaces, not appends", async () => {
    const a = await newSession();
    await replaceTranscriptChunks(db, a, [chunk("old", 5)], "m");
    await replaceTranscriptChunks(db, a, [{ ...chunk("x", 3), embedding: axis(3) }, { ...chunk("y", 4), embedding: axis(3) }], "m");
    const hits = await closestTranscriptChunks(db, a, axis(3), 5);
    expect(hits.map((h) => h.text)).toEqual(["x", "y"]);
  });

  it("throws VectorsMissingError for a session with no chunk, and removes chunks on delete", async () => {
    const a = await newSession();
    await expect(closestTranscriptChunks(db, a, axis(0), 3)).rejects.toBeInstanceOf(VectorsMissingError);
    await replaceTranscriptChunks(db, a, [chunk("t", 0)], "m");
    expect(await sessionsWithChunks(db, [a, "00000000-0000-4000-8000-000000000000"])).toEqual(new Set([a]));
    await deleteTranscriptChunks(db, a);
    expect(await sessionsWithChunks(db, [a])).toEqual(new Set());
    await replaceTranscriptChunks(db, a, [chunk("t", 0)], "m");
    await deleteSession(db, a);
    expect(await sessionsWithChunks(db, [a])).toEqual(new Set());
    expect(await sessionsWithChunks(db, [])).toEqual(new Set());
  });

  it("deletes the chunks of removed videos only, public or private, and counts them", async () => {
    const [kept, keptPublic, removed, removedPublic] = [await newSession(), await newSession(), await newSession(), await newSession()];
    const all = [kept, keptPublic, removed, removedPublic];
    await deleteChunksOfRemovedVideos(db); // what other tests left behind
    for (const id of all) await replaceTranscriptChunks(db, id, [chunk("a", 0), chunk("b", 1)], "m");
    for (const id of [keptPublic, removedPublic]) await updateSession(db, id, { isPublic: true });
    for (const id of [removed, removedPublic]) await updateSession(db, id, { videoDeletedAt: new Date() });
    expect(await deleteChunksOfRemovedVideos(db)).toBe(4);
    expect(await sessionsWithChunks(db, all)).toEqual(new Set([kept, keptPublic]));
    expect(await deleteChunksOfRemovedVideos(db)).toBe(0);
  });

  it("a replace whose insert fails keeps the old chunks", async () => {
    const a = await newSession();
    await replaceTranscriptChunks(db, a, [chunk("old0", 0), chunk("old1", 1)], "m");
    await expect(replaceTranscriptChunks(db, a, [chunk("new0", 0), { ...chunk("new1", 1), embedding: [1, 0, 0] }], "m")).rejects.toThrow();
    expect((await closestTranscriptChunks(db, a, axis(0), 5)).map((h) => h.text)).toEqual(["old0", "old1"]);
  });

  it("indexed again while searched: the old chunks come back complete until the commit", async () => {
    const a = await newSession();
    await replaceTranscriptChunks(db, a, [chunk("old0", 0), chunk("old1", 1)], "m");
    const other = new pg.Client({ connectionString: process.env.TEST_DATABASE_URL });
    await other.connect();
    try {
      const { drizzle } = await import("drizzle-orm/node-postgres");
      const odb = drizzle(other) as unknown as Db;
      let release!: () => void;
      const hold = new Promise<void>((r) => (release = r));
      let written!: () => void;
      const wroteNew = new Promise<void>((r) => (written = r));
      const writer = odb.transaction(async (tx) => {
        await replaceTranscriptChunks(tx, a, [chunk("new0", 0)], "m");
        written();
        await hold;
      });
      try {
        await wroteNew;
        expect((await closestTranscriptChunks(db, a, axis(0), 5)).map((h) => h.text).sort()).toEqual(["old0", "old1"]);
      } finally {
        release();
        await writer;
      }
      expect((await closestTranscriptChunks(db, a, axis(0), 5)).map((h) => h.text)).toEqual(["new0"]);
    } finally {
      await other.end();
    }
  });
});
