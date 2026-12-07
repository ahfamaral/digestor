/** Where vectors are read from: Chroma (default) or Postgres (pgvector). Anything but "postgres" means Chroma. */
export type VectorStore = "chroma" | "postgres";

export function vectorStoreFrom(env: Record<string, string | undefined>): VectorStore {
  return env.VECTOR_STORE === "postgres" ? "postgres" : "chroma";
}

/** The size of `Xenova/multilingual-e5-small` embeddings: every `embedding` column is `vector(384)`. */
export const EMBEDDING_DIMENSIONS = 384;
