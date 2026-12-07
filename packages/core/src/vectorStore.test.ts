import { describe, expect, it } from "vitest";
import { vectorStoreFrom } from "./vectorStore.ts";

describe("vectorStoreFrom", () => {
  it("is chroma unless the value is exactly postgres", () => {
    expect(vectorStoreFrom({})).toBe("chroma");
    expect(vectorStoreFrom({ VECTOR_STORE: "" })).toBe("chroma");
    expect(vectorStoreFrom({ VECTOR_STORE: "pg" })).toBe("chroma");
    expect(vectorStoreFrom({ VECTOR_STORE: "postgres" })).toBe("postgres");
  });
});
