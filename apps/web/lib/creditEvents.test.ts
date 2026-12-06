import { describe, expect, it, vi } from "vitest";
import { CREDIT_CHANGED_EVENT, creditChanged, onCreditChanged, watchCredit } from "./creditEvents";

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("credit changed events", () => {
  it("creditChanged reaches every listener until it unsubscribes", () => {
    const target = new EventTarget();
    const a = vi.fn();
    const b = vi.fn();
    const offA = onCreditChanged(a, target);
    onCreditChanged(b, target);
    creditChanged(target);
    expect(CREDIT_CHANGED_EVENT).toBe("digestor:credit");
    offA();
    creditChanged(target);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(2);
  });

  it("does nothing without a window (server render)", () => {
    expect(() => creditChanged(undefined)).not.toThrow();
    expect(onCreditChanged(() => {}, undefined)).toBeTypeOf("function");
  });
});

describe("watchCredit (AccountMenu and useCreditLeft)", () => {
  it("reads at once and again after each creditChanged, applying the new amount", async () => {
    const target = new EventTarget();
    let credit = 2;
    const read = vi.fn(async () => credit);
    const seen: number[] = [];
    const stop = watchCredit(read, (v) => seen.push(v), target);
    await flush();
    expect(seen).toEqual([2]);
    credit = 1.99; // an Ask question was charged
    creditChanged(target);
    await flush();
    expect(seen).toEqual([2, 1.99]);
    stop();
    creditChanged(target);
    await flush();
    expect(read).toHaveBeenCalledTimes(2);
    expect(seen).toEqual([2, 1.99]);
  });

  it("drops a read that finishes after a newer one started, and ignores a failed read", async () => {
    const target = new EventTarget();
    const resolvers: ((v: number) => void)[] = [];
    const read = vi.fn(() => new Promise<number>((r) => resolvers.push(r)));
    const seen: number[] = [];
    watchCredit(read, (v) => seen.push(v), target);
    creditChanged(target);
    resolvers[1]!(1.5);
    await flush();
    resolvers[0]!(2); // the older read, answered late
    await flush();
    expect(seen).toEqual([1.5]);

    const failing = watchCredit(() => Promise.reject(new Error("offline")), (v) => seen.push(v as number), target);
    await flush();
    expect(seen).toEqual([1.5]);
    failing();
  });

  it("nothing is applied after stop, even for a read already in flight", async () => {
    const target = new EventTarget();
    let resolve!: (v: number) => void;
    const seen: number[] = [];
    const stop = watchCredit(() => new Promise<number>((r) => (resolve = r)), (v) => seen.push(v), target);
    stop();
    resolve(3);
    await flush();
    expect(seen).toEqual([]);
  });
});
