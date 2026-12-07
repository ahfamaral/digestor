import { vectorStoreFrom, type VectorStore } from "@digestor/core";

// The move from Chroma to Postgres (pgvector): how the evaluation scripts pick a store, and the rules
// `scripts/compare-stores.ts` applies to both.

/** The gate: of each question's `top` passages at least `shared` in both stores; Postgres' median speech search under `medianMs`. */
export const GATE = { top: 6, shared: 5, medianMs: 150 } as const;

/**
 * `--store chroma|postgres` (or `--store=…`), else `VECTOR_STORE`; `rest` is every other argument in order. Anything
 * else after `--store` throws: an evaluation must never quietly measure the other store.
 */
export function storeOption(args: string[], env: Record<string, string | undefined>): { store: VectorStore; rest: string[] } {
  let store = vectorStoreFrom(env);
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg !== "--store" && !arg.startsWith("--store=")) {
      rest.push(arg);
      continue;
    }
    const value = arg === "--store" ? args[++i] : arg.slice("--store=".length);
    if (value !== "chroma" && value !== "postgres") throw new Error(`--store must be chroma or postgres, not "${value ?? ""}".`);
    store = value;
  }
  return { store, rest };
}

type Found = { startMs: number; endMs: number; text: string };

/**
 * How many passages the two stores' answers to one question share, whatever their order. `of` is how many there were to
 * share (a short video has fewer than `GATE.top` chunks, and then both stores return all of them); finding nothing at
 * all never passes.
 */
export function sharedPassages(a: Found[], b: Found[]): { shared: number; of: number; ok: boolean } {
  const key = (h: Found) => `${h.startMs}-${h.endMs} ${h.text}`;
  const inB = new Set(b.map(key));
  const shared = new Set(a.map(key).filter((k) => inB.has(k))).size;
  const of = Math.max(a.length, b.length);
  return { shared, of, ok: of > 0 && shared >= Math.min(GATE.shared, of) };
}

/** The gate's line on how many videos were compared. None compared shows nothing about Ask, so it fails. */
export function comparedVideos(n: number): { ok: boolean; line: string } {
  return n > 0
    ? { ok: true, line: `${n} video(s) compared.` }
    : { ok: false, line: "NOT OK, no video was compared: none has an index in both stores." };
}

export function timing(ms: number[]): { medianMs: number; slowestMs: number } {
  const sorted = [...ms].sort((x, y) => x - y);
  const mid = Math.floor(sorted.length / 2);
  return { medianMs: sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2, slowestMs: sorted[sorted.length - 1]! };
}
