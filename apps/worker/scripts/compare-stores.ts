/**
 * Compares the two vector stores before `VECTOR_STORE` is switched (Chroma and Postgres, the same data in both):
 * - Ask's search: for every video with an index, how many of the 6 nearest passages both stores share, for the eight
 *   fixed questions below;
 * - speed: the median and slowest of 20 speech searches per store (the monitor search evaluation's 20 questions, the 100
 *   nearest speeches, as the web asks). The question vectors are computed beforehand and each store gets one warm-up
 *   search, so only the stores are timed.
 * Exit code 1 when a video and question share fewer than 5 of 6 passages (a video with fewer than 6 chunks: at least 5,
 * or all of them), when a video is in Chroma but not in Postgres, when no video could be compared, or when Postgres'
 * median is 150 ms or more.
 *
 * Local model only, no paid calls, changes nothing. It loads a second copy of the model, so stop the worker first:
 *
 *   docker compose stop worker
 *   docker compose run --rm --no-deps worker pnpm --filter @digestor/worker exec tsx scripts/compare-stores.ts
 *   docker compose up -d worker
 */
import { readFileSync } from "node:fs";
import { ChromaClient } from "chromadb";
import { sql } from "drizzle-orm";
import type { VectorStore } from "@digestor/core";
import { closestSpeeches, createDb } from "@digestor/core/server";
import { GATE, comparedVideos, sharedPassages, timing } from "../src/eval/storeGate.js";
import { searchSpeechMeaning } from "../src/monitor/embedSpeeches.js";
import { createE5Embedder, type Embedder } from "../src/search/embed.js";
import { indexedSessions, searchTranscript } from "../src/search/index.js";

const QUESTIONS = [
  "What was said about money?",
  "Who criticised the government?",
  "What do they say about the future?",
  "Which promises were made?",
  "O que foi dito sobre dinheiro?",
  "Quem criticou o governo?",
  "O que falam sobre saúde e educação?",
  "Qual foi o momento mais tenso?",
];
const SPEECHES = 100; // the web's MEANING_TOP
const WARM_UP = "orçamento";
const STORES = ["chroma", "postgres"] as const;

const speechQuestions = (JSON.parse(readFileSync(new URL("../eval/monitor-search.golden.json", import.meta.url), "utf8")) as { queries: { q: string }[] })
  .queries.map((g) => g.q);
if (speechQuestions.length !== 20) throw new Error(`Expected 20 speech questions, found ${speechQuestions.length}.`);

const { db, close } = createDb(process.env.DATABASE_URL!);
const chromaUrl = new URL(process.env.CHROMA_URL ?? "http://localhost:8000");
const chroma = new ChromaClient({ host: chromaUrl.hostname, port: Number(chromaUrl.port || 80), ssl: chromaUrl.protocol === "https:" });

let failed = false;
try {
  const all = [...new Set([...QUESTIONS, ...speechQuestions, WARM_UP])];
  const vectors = new Map<string, number[]>();
  for (const [i, v] of (await createE5Embedder().embed(all, "query")).entries()) vectors.set(all[i]!, v);
  /** Answers from the vectors above, so a search through it costs only the store's own time. */
  const ready: Embedder = { embed: async (texts) => texts.map((t) => vectors.get(t)!) };
  const deps = (store: VectorStore) => ({ db, chroma, embedder: ready, store });

  // ── Ask: the passages both stores find ──
  const sessions = (await db.execute<{ id: string }>(sql`
    select s.id from sessions s where exists (select 1 from transcripts t where t.session_id = s.id) order by s.created_at`)).rows.map((r) => r.id);
  const inChroma = await indexedSessions(deps("chroma"), sessions);
  const inPostgres = await indexedSessions(deps("postgres"), sessions);
  console.log(`Ask: passages shared by both stores (of the top ${GATE.top}), per video and question\n`);
  console.log(`| video | ${QUESTIONS.map((_, i) => `q${i + 1}`).join(" | ")} |`);
  console.log(`|---|${QUESTIONS.map(() => "---").join("|")}|`);
  let compared = 0;
  for (const id of sessions.filter((s) => inChroma.has(s) && inPostgres.has(s))) {
    const cells: string[] = [];
    for (const q of QUESTIONS) {
      const r = sharedPassages(await searchTranscript(deps("chroma"), id, q, GATE.top), await searchTranscript(deps("postgres"), id, q, GATE.top));
      if (!r.ok) failed = true;
      cells.push(`${r.shared} of ${r.of}${r.ok ? "" : " (too few)"}`);
    }
    compared += 1;
    console.log(`| ${id} | ${cells.join(" | ")} |`);
  }
  console.log(`\n${QUESTIONS.map((q, i) => `q${i + 1}: ${q}`).join("\n")}\n`);
  const videos = comparedVideos(compared);
  console.log(videos.line);
  if (!videos.ok) failed = true;
  const list = (label: string, ids: string[]) => {
    if (ids.length) console.log(`${label}: ${ids.join(", ")}`);
    return ids.length;
  };
  list("Skipped, no index in either store", sessions.filter((s) => !inChroma.has(s) && !inPostgres.has(s)));
  list("Skipped, only in Postgres", sessions.filter((s) => !inChroma.has(s) && inPostgres.has(s)));
  // the switch would take search away from these videos, so they are a failure, not a skip
  if (list("NOT OK, only in Chroma (run copy-vectors.ts again)", sessions.filter((s) => inChroma.has(s) && !inPostgres.has(s)))) failed = true;

  // ── Speed: the speech search alone ──
  console.log(`\nSpeech search, the ${SPEECHES} nearest speeches, ${speechQuestions.length} questions after one warm-up, question vectors computed beforehand\n`);
  console.log("| store | median | slowest | warm-up |");
  console.log("|---|---|---|---|");
  const search = {
    chroma: (q: string) => searchSpeechMeaning(deps("chroma"), q, SPEECHES),
    postgres: (q: string) => closestSpeeches(db, vectors.get(q)!, SPEECHES),
  };
  for (const store of STORES) {
    const timed = async (q: string) => {
      const t0 = performance.now();
      const hits = await search[store](q);
      const ms = performance.now() - t0;
      if (hits.length === 0) throw new Error(`${store} found no speech for "${q}".`);
      return ms;
    };
    const warmUp = await timed(WARM_UP);
    const ms: number[] = [];
    for (const q of speechQuestions) ms.push(await timed(q));
    const t = timing(ms);
    if (store === "postgres" && t.medianMs >= GATE.medianMs) failed = true;
    console.log(`| ${store} | ${t.medianMs.toFixed(1)} ms | ${t.slowestMs.toFixed(1)} ms | ${warmUp.toFixed(1)} ms |`);
  }
  console.log(`\ncompare stores: ${failed ? "NOT OK" : "ok"} (at least ${GATE.shared} of ${GATE.top} passages, Postgres median under ${GATE.medianMs} ms)`);
  if (failed) process.exitCode = 1;
} finally {
  await close();
}
