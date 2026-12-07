/**
 * Copies the vectors from Chroma to Postgres (`parl_speech_chunks`, `parl_record_vectors`, `transcript_chunks`) and
 * checks the result: every recorded vector is there, and 200 random ones per monitor collection equal their source.
 * Loads no embedding model and changes nothing in Chroma. Safe to stop, to run again (a second run writes nothing) and
 * to run beside the worker. Exit code 1 when the check fails: run it again first (the daily job may have been writing).
 *
 *   docker compose exec worker pnpm --filter @digestor/worker exec tsx scripts/copy-vectors.ts
 */
import { ChromaClient } from "chromadb";
import { createDb } from "@digestor/core/server";
import { copyVectors, type Part } from "../src/search/copyVectors.js";

const { db, close } = createDb(process.env.DATABASE_URL!);
const chromaUrl = new URL(process.env.CHROMA_URL ?? "http://localhost:8000");
const chroma = new ChromaClient({ host: chromaUrl.hostname, port: Number(chromaUrl.port || 80), ssl: chromaUrl.protocol === "https:" });
const started = Date.now();
const line = (label: string, p: Part) =>
  `${label}: ${p.source} in Chroma, ${p.copied} copied, ${p.skipped} skipped; ${p.stored} of ${p.expected} expected are in Postgres` +
  (p.worstCosine === null ? "" : `; worst cosine ${p.worstCosine.toFixed(6)}`);
try {
  const r = await copyVectors({ db, chroma, log: (l) => console.log(`  ${l}`) });
  console.log(line("speeches", r.speeches));
  console.log(line("roll calls", r.rollCalls));
  console.log(line("bills", r.bills));
  console.log(line("sessions", r.sessions));
  console.log(`copy vectors: ${r.ok ? "ok" : "NOT OK"} in ${Math.round((Date.now() - started) / 1000)} s`);
  if (!r.ok) process.exitCode = 1;
} finally {
  await close();
}
