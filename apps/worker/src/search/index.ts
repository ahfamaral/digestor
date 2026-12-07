import type { ChromaClient } from "chromadb";
import { toSentences, type Sentence, type VectorStore, type Word } from "@digestor/core";
import {
  closestTranscriptChunks,
  deleteTranscriptChunks,
  replaceTranscriptChunks,
  sessionsWithChunks,
  type Db,
} from "@digestor/core/server";
import { E5_MODEL, type Embedder } from "./embed.js";

/** The transcript index lives in Chroma and in Postgres (both written); `store` picks the one that is read. */
export type SearchDeps = { db: Db; chroma: ChromaClient; embedder: Embedder; store: VectorStore };
/** What deleting needs: Postgres always, Chroma when it is there. */
export type IndexDeletionDeps = { db: Db; chroma?: ChromaClient };
export type Chunk = { id: string; text: string; startMs: number; endMs: number; speakers: string[] };
export type SearchHit = { text: string; startMs: number; endMs: number; speakers: string[]; score: number };

const MIN_CHUNK_MS = 45_000;
const MAX_CHUNK_MS = 60_000;
const ADD_BATCH = 100;

/** One Chroma collection per session. Chroma names allow [a-zA-Z0-9._-]. */
export const collectionName = (sessionId: string): string => `session_${sessionId.replaceAll("-", "")}`;

/** 45-60 s windows built from whole sentences; the last chunk may be shorter, an overlong sentence stands alone. */
export function chunkTranscript(words: Word[]): Chunk[] {
  const chunks: Chunk[] = [];
  let cur: Sentence[] = [];
  const flush = () => {
    const first = cur[0];
    const last = cur[cur.length - 1];
    if (!first || !last) return;
    chunks.push({
      id: `c${chunks.length}`,
      text: cur.map((s) => s.text).join(" "),
      startMs: first.startMs,
      endMs: last.endMs,
      speakers: [...new Set(cur.map((s) => s.speaker))],
    });
    cur = [];
  };
  for (const sentence of toSentences(words)) {
    const first = cur[0];
    if (first && sentence.endMs - first.startMs > MAX_CHUNK_MS) flush();
    cur.push(sentence);
    if (sentence.endMs - cur[0]!.startMs >= MIN_CHUNK_MS) flush();
  }
  flush();
  return chunks;
}

/**
 * Embeds once, then re-creates the session's Chroma collection and replaces its Postgres chunks, so a retry never
 * duplicates chunks. Reading Postgres, a Chroma failure is only logged: nothing indexes the video again later, and the
 * store that is read still gets its chunks. Any other failure throws. Returns the chunk count.
 */
export async function indexSession(deps: SearchDeps, sessionId: string, words: Word[]): Promise<number> {
  const chunks = chunkTranscript(words);
  const embeddings = await deps.embedder.embed(
    chunks.map((c) => c.text),
    "passage",
  );
  if (embeddings.length !== chunks.length) throw new Error("The embedder returned the wrong number of vectors.");
  try {
    await fillCollection(deps.chroma, sessionId, chunks, embeddings);
  } catch (err) {
    if (deps.store !== "postgres") throw err;
    console.error(`index: Chroma could not store the transcript of session ${sessionId}; Postgres still gets it`, err);
  }
  await replaceTranscriptChunks(
    deps.db,
    sessionId,
    chunks.map((c, i) => ({ text: c.text, startMs: c.startMs, endMs: c.endMs, speakers: c.speakers, embedding: embeddings[i]! })),
    E5_MODEL,
  );
  return chunks.length;
}

async function fillCollection(chroma: ChromaClient, sessionId: string, chunks: Chunk[], embeddings: number[][]): Promise<void> {
  await deleteCollection(chroma, sessionId);
  const collection = await chroma.getOrCreateCollection({
    name: collectionName(sessionId),
    embeddingFunction: null,
    configuration: { hnsw: { space: "cosine" } },
  });
  for (let i = 0; i < chunks.length; i += ADD_BATCH) {
    const part = chunks.slice(i, i + ADD_BATCH);
    await collection.add({
      ids: part.map((c) => c.id),
      embeddings: embeddings.slice(i, i + ADD_BATCH),
      documents: part.map((c) => c.text),
      metadatas: part.map((c) => ({ startMs: c.startMs, endMs: c.endMs, speakers: c.speakers })),
    });
  }
}

/** Nearest chunks first; score is cosine similarity (1 = identical). A session without an index throws, in either store. */
export async function searchTranscript(deps: SearchDeps, sessionId: string, query: string, k = 6): Promise<SearchHit[]> {
  if (deps.store === "postgres") {
    const [vector] = await deps.embedder.embed([query], "query");
    if (!vector) return [];
    return closestTranscriptChunks(deps.db, sessionId, vector, k);
  }
  const collection = await deps.chroma.getCollection({ name: collectionName(sessionId) });
  const [vector] = await deps.embedder.embed([query], "query");
  if (!vector) return [];
  const res = await collection.query({ queryEmbeddings: [vector], nResults: k, include: ["documents", "metadatas", "distances"] });
  const hits: SearchHit[] = [];
  for (const [i, text] of (res.documents[0] ?? []).entries()) {
    const meta = res.metadatas[0]?.[i];
    if (text === null || !meta) continue;
    hits.push({
      text,
      startMs: Number(meta.startMs),
      endMs: Number(meta.endMs),
      speakers: Array.isArray(meta.speakers) ? meta.speakers.map(String) : [],
      score: 1 - (res.distances[0]?.[i] ?? 1),
    });
  }
  return hits;
}

export const isNotFound = (err: unknown) => err instanceof Error && /not.?found|does not exist/i.test(`${err.name} ${err.message}`);

/**
 * Which of these sessions have a transcript index (Ask across videos searches only those), in the store that is read.
 * Chroma: one lookup per session, in parallel: listing every collection would page through all of them (test runs
 * leave thousands in a dev Chroma).
 */
export async function indexedSessions(deps: Pick<SearchDeps, "db" | "chroma" | "store">, sessionIds: string[]): Promise<Set<string>> {
  if (deps.store === "postgres") return sessionsWithChunks(deps.db, sessionIds);
  const found = await Promise.all(
    sessionIds.map(async (id) => {
      try {
        await deps.chroma.getCollection({ name: collectionName(id) });
        return id;
      } catch (err) {
        if (isNotFound(err)) return null;
        throw err;
      }
    }),
  );
  return new Set(found.filter((id): id is string => id !== null));
}

async function deleteCollection(chroma: ChromaClient, sessionId: string): Promise<void> {
  try {
    await chroma.deleteCollection({ name: collectionName(sessionId) });
  } catch (err) {
    if (isNotFound(err)) return;
    throw err;
  }
}

/** Drops the session's index: the Postgres chunks first, then the Chroma collection; a missing one is not an error. Safe to repeat. */
export async function deleteSessionIndex(deps: IndexDeletionDeps, sessionId: string): Promise<void> {
  await deleteTranscriptChunks(deps.db, sessionId);
  if (deps.chroma) await deleteCollection(deps.chroma, sessionId);
}
