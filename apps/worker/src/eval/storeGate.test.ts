import { describe, expect, it } from "vitest";
import { GATE, comparedVideos, sharedPassages, storeOption, timing } from "./storeGate.js";

describe("storeOption", () => {
  it("reads --store and leaves the other arguments in their order", () => {
    expect(storeOption(["a.json", "--store", "postgres", "--pool", "out.json", "--sweep"], {})).toEqual({
      store: "postgres", rest: ["a.json", "--pool", "out.json", "--sweep"],
    });
    expect(storeOption(["--store=chroma", "a.json"], { VECTOR_STORE: "postgres" })).toEqual({ store: "chroma", rest: ["a.json"] });
  });
  it("defaults to VECTOR_STORE, and to Chroma without it", () => {
    expect(storeOption(["--sweep"], { VECTOR_STORE: "postgres" })).toEqual({ store: "postgres", rest: ["--sweep"] });
    expect(storeOption([], {}).store).toBe("chroma");
  });
  it.each([[["--store", "pgvector"]], [["--store"]], [["--store="]], [["--store", "--sweep"]], [["--store=Postgres"]]])("refuses %j", (args) => {
    expect(() => storeOption(args, { VECTOR_STORE: "postgres" })).toThrow(/--store must be chroma or postgres/);
  });
});

describe("sharedPassages", () => {
  const hit = (n: number) => ({ startMs: n * 1000, endMs: n * 1000 + 900, text: `passage ${n}` });
  const hits = (...ns: number[]) => ns.map(hit);

  it("counts the passages both lists hold, whatever their order, and needs 5 of 6", () => {
    expect(sharedPassages(hits(1, 2, 3, 4, 5, 6), hits(6, 5, 4, 3, 2, 1))).toEqual({ shared: 6, of: 6, ok: true });
    expect(sharedPassages(hits(1, 2, 3, 4, 5, 6), hits(1, 2, 3, 4, 5, 9))).toEqual({ shared: 5, of: 6, ok: true });
    expect(sharedPassages(hits(1, 2, 3, 4, 5, 6), hits(1, 2, 3, 4, 8, 9))).toEqual({ shared: 4, of: 6, ok: false });
  });
  it("a video with fewer than 6 chunks: at least 5 of them, or all when there are fewer", () => {
    expect(sharedPassages(hits(1, 2, 3), hits(3, 1, 2))).toEqual({ shared: 3, of: 3, ok: true });
    expect(sharedPassages(hits(1, 2, 3), hits(3, 1))).toEqual({ shared: 2, of: 3, ok: false });
  });
  it("the same times with another text are not the same passage; a store that finds nothing fails", () => {
    expect(sharedPassages(hits(1, 2), [hit(1), { ...hit(2), text: "other" }]).ok).toBe(false);
    expect(sharedPassages(hits(1, 2, 3, 4, 5, 6), [])).toEqual({ shared: 0, of: 6, ok: false });
    expect(sharedPassages([], []).ok).toBe(false);
  });
});

describe("comparedVideos", () => {
  it("passes with at least one video; none compared proves nothing, so it fails and says so", () => {
    expect(comparedVideos(4)).toEqual({ ok: true, line: "4 video(s) compared." });
    expect(comparedVideos(0)).toEqual({ ok: false, line: "NOT OK, no video was compared: none has an index in both stores." });
  });
});

describe("timing", () => {
  it("median and slowest, unsorted input, even and odd counts", () => {
    expect(timing([30, 10, 20])).toEqual({ medianMs: 20, slowestMs: 30 });
    expect(timing([40, 10, 20, 30])).toEqual({ medianMs: 25, slowestMs: 40 });
  });
  it("the gate's numbers", () => {
    expect(GATE).toEqual({ top: 6, shared: 5, medianMs: 150 });
  });
});
