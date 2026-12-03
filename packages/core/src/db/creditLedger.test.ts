import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import pg from "pg";
import { eq } from "drizzle-orm";
import { createDb, type Db } from "./client.ts";
import { createUser, setUserStatus } from "./accounts.ts";
import { createSession, deleteSession, setStage } from "./repo.ts";
import { creditEntries } from "./schema.ts";
import {
  EARLY_FAIL_STAGES, IN_FLIGHT_HOURS, PROCESSING_EXCLUDED, adjustCredit, charge, creditBalance, creditSummary, grantCredit,
  refundCharge, refundIfFailedEarly, refundOrphanVideoCharges, refundReservation, settleReservation,
} from "./creditLedger.ts";

let db: Db;
let close: () => Promise<void>;

beforeAll(() => {
  ({ db, close } = createDb(process.env.TEST_DATABASE_URL!));
});
afterAll(() => close());
beforeEach(async () => {
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  await pool.query("DELETE FROM credit_entries");
  await pool.query("DELETE FROM auth_sessions");
  await pool.query("DELETE FROM users WHERE id <> 'owner'");
  await pool.end();
});

let n = 0;
async function approved(usd: number) {
  const u = (await createUser(db, { email: `u${++n}@x.com`, password: "pw" }))!;
  await setUserStatus(db, u.id, "approved", "owner");
  if (usd > 0) await grantCredit(db, { userId: u.id, usd, by: "owner" });
  return u.id;
}

describe("charge", () => {
  it("refuses a pending or suspended user, and one without enough credit", async () => {
    const p = (await createUser(db, { email: "p@x.com", password: "pw" }))!;
    await grantCredit(db, { userId: p.id, usd: 5, by: "owner" });
    expect(await charge(db, { userId: p.id, action: "ask", usd: 0.01 })).toMatchObject({ ok: false, reason: "pending" });
    await setUserStatus(db, p.id, "suspended", "owner");
    expect(await charge(db, { userId: p.id, action: "ask", usd: 0.01 })).toMatchObject({ ok: false, reason: "suspended" });
    const a = await approved(0.1);
    expect(await charge(db, { userId: a, action: "upload", usd: 0.45 })).toEqual({ ok: false, reason: "credit", balanceUsd: 0.1 });
    expect(await creditBalance(db, a)).toBe(0.1);
  });
  it("never refuses the admin but still records the charge", async () => {
    expect((await charge(db, { userId: "owner", action: "upload", usd: 0.45 })).ok).toBe(true);
    expect(await creditBalance(db, "owner")).toBe(-0.45);
  });
  it("records nothing for zero from an approved user, but still refuses a pending one", async () => {
    const a = await approved(1);
    expect(await charge(db, { userId: a, action: "ask", usd: 0 })).toEqual({ ok: true, entryId: "" });
    expect(await creditBalance(db, a)).toBe(1);
    expect(await db.select().from(creditEntries).where(eq(creditEntries.userId, a))).toHaveLength(1);
    const p = (await createUser(db, { email: "pz@x.com", password: "pw" }))!;
    expect(await charge(db, { userId: p.id, action: "ask", usd: 0 })).toMatchObject({ ok: false, reason: "pending" });
  });
  it("throws on a non-finite amount instead of passing it as free", async () => {
    const p = (await createUser(db, { email: "pn@x.com", password: "pw" }))!;
    await expect(charge(db, { userId: p.id, action: "ask", usd: NaN })).rejects.toThrow();
    await expect(charge(db, { userId: p.id, action: "ask", usd: Infinity })).rejects.toThrow();
  });
  it("concurrent charges never overdraw", async () => {
    const a = await approved(0.5);
    const results = await Promise.all(Array.from({ length: 5 }, () => charge(db, { userId: a, action: "upload", usd: 0.45 })));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(await creditBalance(db, a)).toBe(0.05);
  });
  it("entries outlive their session", async () => {
    const a = await approved(1);
    const s = await createSession(db, { ownerId: "owner", title: "T", source: "upload" });
    const r = await charge(db, { userId: a, action: "upload", usd: 0.3, sessionId: s.id });
    expect(r.ok).toBe(true);
    await deleteSession(db, s.id);
    expect(await db.select().from(creditEntries).where(eq(creditEntries.sessionId, s.id))).toHaveLength(1);
    expect(await creditBalance(db, a)).toBe(0.7);
  });
});

describe("charge with a processing limit (maxConcurrent)", () => {
  const video = (userId: string, sessionId: string, action: "upload" | "youtube" | "clip_speech" = "upload") =>
    charge(db, { userId, action, usd: 0.3, sessionId, maxConcurrent: 1 });
  const freshId = () => crypto.randomUUID();

  it("counts the user's processing sessions: at the limit it refuses with 'concurrency' and writes nothing", async () => {
    const a = await approved(5);
    const s = await createSession(db, { ownerId: a, title: "busy", source: "upload" });
    await setStage(db, s.id, "transcribing", 10);
    expect(await video(a, freshId())).toEqual({ ok: false, reason: "concurrency", balanceUsd: 5 });
    expect(await db.select().from(creditEntries).where(eq(creditEntries.kind, "charge"))).toHaveLength(0);
    await setStage(db, s.id, "awaiting_context", 55); // waiting for the journalist doesn't count
    expect((await video(a, freshId())).ok).toBe(true);
  });

  it("counts every stage before ready except failed and awaiting_context (PROCESSING_EXCLUDED, the one rule)", async () => {
    expect(PROCESSING_EXCLUDED).toEqual(["ready", "failed", "awaiting_context"]);
    for (const stage of ["uploaded", "downloading", "transcribing", "preparing_preview"] as const) {
      const a = await approved(5);
      const s = await createSession(db, { ownerId: a, title: stage, source: "upload" });
      await setStage(db, s.id, stage, 10);
      expect(await video(a, freshId())).toMatchObject({ ok: false, reason: "concurrency" });
    }
    for (const stage of PROCESSING_EXCLUDED) {
      const a = await approved(5);
      const s = await createSession(db, { ownerId: a, title: stage, source: "upload" });
      await setStage(db, s.id, stage, 10);
      expect((await video(a, freshId())).ok).toBe(true);
    }
  });

  it("counts a reservation whose session row doesn't exist yet (an upload still streaming), for every new-video action", async () => {
    for (const action of ["upload", "youtube", "clip_speech"] as const) {
      const a = await approved(5);
      expect((await video(a, freshId(), action)).ok).toBe(true);
      expect(await video(a, freshId(), "youtube")).toMatchObject({ ok: false, reason: "concurrency" });
    }
  });

  it("a fully refunded reservation (a start that failed) no longer counts", async () => {
    const a = await approved(5);
    const first = await video(a, freshId());
    await refundCharge(db, (first as { entryId: string }).entryId, "not started");
    expect((await video(a, freshId())).ok).toBe(true);
  });

  it("once the session row exists it counts by its stage, not twice", async () => {
    const a = await approved(5);
    const id = freshId();
    expect((await charge(db, { userId: a, action: "upload", usd: 0.3, sessionId: id, maxConcurrent: 2 })).ok).toBe(true);
    await createSession(db, { id, ownerId: a, title: "T", source: "upload" });
    expect((await charge(db, { userId: a, action: "upload", usd: 0.3, sessionId: freshId(), maxConcurrent: 2 })).ok).toBe(true);
    expect(await charge(db, { userId: a, action: "upload", usd: 0.3, sessionId: freshId(), maxConcurrent: 2 })).toMatchObject({ reason: "concurrency" });
  });

  it("concurrent new videos at a limit of 1: exactly one is charged", async () => {
    const a = await approved(5);
    const results = await Promise.all(Array.from({ length: 4 }, () => video(a, freshId())));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok && r.reason === "concurrency")).toHaveLength(3);
    expect(await creditBalance(db, a)).toBeCloseTo(4.7, 6);
  });

  it("status comes first: a suspended user at the limit is told they are paused; the admin has a limit too", async () => {
    const a = await approved(5);
    await video(a, freshId());
    await setUserStatus(db, a, "suspended", "owner");
    expect(await video(a, freshId())).toMatchObject({ ok: false, reason: "suspended" });
    expect((await charge(db, { userId: "owner", action: "upload", usd: 0.3, sessionId: freshId(), maxConcurrent: 0 }))).toMatchObject({ reason: "concurrency" });
  });

  it("without maxConcurrent nothing is counted (paid actions on an existing video)", async () => {
    const a = await approved(5);
    await video(a, freshId());
    expect((await charge(db, { userId: a, action: "ask", usd: 0.01 })).ok).toBe(true);
  });
});

describe("refunds", () => {
  it("refundCharge twice restores the balance once; '' is a no-op", async () => {
    const a = await approved(1);
    const r = await charge(db, { userId: a, action: "ask", usd: 0.4 });
    if (!r.ok) throw new Error("charge");
    await refundCharge(db, r.entryId, "failed");
    await refundCharge(db, r.entryId, "failed");
    await refundCharge(db, "", "nothing");
    expect(await creditBalance(db, a)).toBe(1);
  });
  it("settle refunds the unused part once; an early-failure refund then gives back the rest", async () => {
    const a = await approved(1);
    const s = await createSession(db, { ownerId: "owner", title: "T", source: "upload" });
    await charge(db, { userId: a, action: "upload", usd: 0.71, sessionId: s.id });
    await settleReservation(db, s.id, 0.2);
    await settleReservation(db, s.id, 0.2);
    expect(await creditBalance(db, a)).toBe(0.8);
    await refundReservation(db, s.id, "failed early");
    expect(await creditBalance(db, a)).toBe(1);
    await refundReservation(db, s.id, "failed early");
    expect(await creditBalance(db, a)).toBe(1);
  });
  it("a full refund first blocks nothing but never exceeds the charge", async () => {
    const a = await approved(1);
    const s = await createSession(db, { ownerId: "owner", title: "T", source: "youtube" });
    await charge(db, { userId: a, action: "youtube", usd: 0.71, sessionId: s.id });
    await refundReservation(db, s.id, "failed early");
    await settleReservation(db, s.id, 0.2);
    expect(await creditBalance(db, a)).toBe(1);
  });
  it("settle with the cost at or above the reservation writes a marker; a later settle is a no-op", async () => {
    const a = await approved(1);
    const s = await createSession(db, { ownerId: "owner", title: "T", source: "upload" });
    await charge(db, { userId: a, action: "upload", usd: 0.3, sessionId: s.id });
    await settleReservation(db, s.id, 0.5);
    expect(await db.select().from(creditEntries).where(eq(creditEntries.key, `settle:${s.id}`))).toHaveLength(1);
    await settleReservation(db, s.id, 0.1);
    expect(await creditBalance(db, a)).toBe(0.7);
  });
  it("settle rejects a non-finite cost, writes nothing, and a later valid settle still works", async () => {
    const a = await approved(1);
    const s = await createSession(db, { ownerId: "owner", title: "T", source: "upload" });
    await charge(db, { userId: a, action: "upload", usd: 0.71, sessionId: s.id });
    await expect(settleReservation(db, s.id, NaN)).rejects.toThrow();
    await expect(settleReservation(db, s.id, Infinity)).rejects.toThrow();
    expect(await db.select().from(creditEntries).where(eq(creditEntries.kind, "refund"))).toHaveLength(0);
    expect(await creditBalance(db, a)).toBe(0.29);
    await settleReservation(db, s.id, 0.2);
    expect(await creditBalance(db, a)).toBe(0.8);
  });
  it("settle does nothing with no reservation", async () => {
    const s = await createSession(db, { ownerId: "owner", title: "T", source: "upload" });
    await settleReservation(db, s.id, 0.1);
    expect(await db.select().from(creditEntries)).toHaveLength(0);
  });
  it("refundCharge after settle tops up to the full charge, never more", async () => {
    const a = await approved(1);
    const s = await createSession(db, { ownerId: "owner", title: "T", source: "upload" });
    const r = await charge(db, { userId: a, action: "upload", usd: 0.71, sessionId: s.id });
    if (!r.ok) throw new Error("charge");
    await settleReservation(db, s.id, 0.2);
    await refundCharge(db, r.entryId, "x");
    await refundCharge(db, r.entryId, "x");
    expect(await creditBalance(db, a)).toBe(1);
    await refundReservation(db, s.id, "y");
    expect(await creditBalance(db, a)).toBe(1);
  });
  it("refundCharge first, then settle, changes nothing more", async () => {
    const a = await approved(1);
    const s = await createSession(db, { ownerId: "owner", title: "T", source: "upload" });
    const r = await charge(db, { userId: a, action: "upload", usd: 0.71, sessionId: s.id });
    if (!r.ok) throw new Error("charge");
    await refundCharge(db, r.entryId, "x");
    await settleReservation(db, s.id, 0.2);
    expect(await creditBalance(db, a)).toBe(1);
  });
  it("refundCharge with an id that is not a uuid is a no-op", async () => {
    await refundCharge(db, "not-a-uuid", "x");
    await refundCharge(db, "00000000-0000-0000-0000-000000000000", "x");
  });
  it("concurrent settle and full refund end at the full charge back", async () => {
    const a = await approved(1);
    const s = await createSession(db, { ownerId: "owner", title: "T", source: "upload" });
    await charge(db, { userId: a, action: "upload", usd: 0.71, sessionId: s.id });
    await Promise.all([settleReservation(db, s.id, 0.2), refundReservation(db, s.id, "x"), settleReservation(db, s.id, 0.2)]);
    expect(await creditBalance(db, a)).toBe(1);
  });
});

describe("refundIfFailedEarly", () => {
  it.each(["uploaded", "downloading", "preparing"] as const)("gives the whole reservation back after a failure in %s, once", async (stage) => {
    const a = await approved(1);
    const s = await createSession(db, { ownerId: "owner", title: "T", source: "youtube" });
    await charge(db, { userId: a, action: "youtube", usd: 0.71, sessionId: s.id });
    await refundIfFailedEarly(db, s.id, stage);
    await refundIfFailedEarly(db, s.id, stage);
    expect(await creditBalance(db, a)).toBe(1);
  });
  it("gives back what a settle kept when the session then fails early", async () => {
    const a = await approved(1);
    const s = await createSession(db, { ownerId: "owner", title: "T", source: "upload" });
    await charge(db, { userId: a, action: "upload", usd: 0.71, sessionId: s.id });
    await settleReservation(db, s.id, 0.2);
    await refundIfFailedEarly(db, s.id, "preparing");
    expect(await creditBalance(db, a)).toBe(1);
  });
  it.each(["transcribing", "understanding", "awaiting_context", "indexing", "ready", "failed"] as const)(
    "refunds nothing for %s (paid work ran)",
    async (stage) => {
      const a = await approved(1);
      const s = await createSession(db, { ownerId: "owner", title: "T", source: "upload" });
      await charge(db, { userId: a, action: "upload", usd: 0.71, sessionId: s.id });
      await refundIfFailedEarly(db, s.id, stage);
      expect(await creditBalance(db, a)).toBe(0.29);
    },
  );
  it("refunds a clip-speech charge in full too (nothing paid ran), but a settle never touches it", async () => {
    const a = await approved(1);
    const s = await createSession(db, { ownerId: "owner", title: "T", source: "youtube" });
    await charge(db, { userId: a, action: "clip_speech", usd: 0.05, sessionId: s.id });
    await settleReservation(db, s.id, 0.01);
    expect(await creditBalance(db, a)).toBe(0.95);
    await refundIfFailedEarly(db, s.id, "downloading");
    expect(await creditBalance(db, a)).toBe(1);
  });
  it("does nothing for a session with no charge", async () => {
    const s = await createSession(db, { ownerId: "owner", title: "T", source: "upload" });
    await refundIfFailedEarly(db, s.id, "preparing");
    expect(await db.select().from(creditEntries)).toHaveLength(0);
  });
  it("EARLY_FAIL_STAGES are the stages before transcription", () => {
    expect(EARLY_FAIL_STAGES).toEqual(["uploaded", "downloading", "preparing"]);
  });
});

describe("refundOrphanVideoCharges", () => {
  const HOUR = 3_600_000;
  const later = (hours: number) => new Date(Date.now() + hours * HOUR);
  async function videoCharge(userId: string, action: "upload" | "youtube" | "clip_speech", sessionId = crypto.randomUUID()) {
    const r = await charge(db, { userId, action, usd: 0.71, sessionId });
    if (!r.ok) throw new Error("charge");
    return { entryId: r.entryId, sessionId };
  }

  it.each(["upload", "youtube", "clip_speech"] as const)("gives back a %s charge older than IN_FLIGHT_HOURS whose session row never appeared, once", async (action) => {
    const a = await approved(1);
    const { entryId } = await videoCharge(a, action);
    expect(await refundOrphanVideoCharges(db, later(IN_FLIGHT_HOURS - 1))).toBe(0); // still in flight
    expect(await creditBalance(db, a)).toBe(0.29);
    expect(await refundOrphanVideoCharges(db, later(IN_FLIGHT_HOURS + 1))).toBe(1);
    expect(await refundOrphanVideoCharges(db, later(IN_FLIGHT_HOURS + 1))).toBe(0); // a second run: fully refunded, skipped
    expect(await creditBalance(db, a)).toBe(1);
    const refunds = await db.select().from(creditEntries).where(eq(creditEntries.kind, "refund"));
    expect(refunds).toMatchObject([{ ref: entryId, key: `refund:${entryId}`, amountUsd: "0.710000" }]);
  });

  it("never touches a charge whose session row exists, nor one already settled, nor other actions", async () => {
    const a = await approved(2);
    const kept = await videoCharge(a, "upload");
    await createSession(db, { id: kept.sessionId, ownerId: a, title: "T", source: "upload" });
    const settled = await videoCharge(a, "youtube");
    await createSession(db, { id: settled.sessionId, ownerId: a, title: "T", source: "youtube" });
    await settleReservation(db, settled.sessionId, 0.2);
    await deleteSession(db, settled.sessionId); // processed, then gone: not an orphan
    await charge(db, { userId: a, action: "ask", usd: 0.01, sessionId: crypto.randomUUID() });
    const before = await creditBalance(db, a);
    expect(await refundOrphanVideoCharges(db, later(IN_FLIGHT_HOURS + 1))).toBe(0);
    expect(await creditBalance(db, a)).toBe(before);
  });

  it("skips a fully refunded orphan and tops up a partly refunded one", async () => {
    const a = await approved(2);
    const full = await videoCharge(a, "upload");
    await refundCharge(db, full.entryId, "start failed");
    const partly = await videoCharge(a, "youtube");
    await db.insert(creditEntries).values({ userId: a, amountUsd: "0.2", kind: "refund", ref: partly.entryId, sessionId: partly.sessionId, key: "test-part" });
    expect(await refundOrphanVideoCharges(db, later(IN_FLIGHT_HOURS + 1))).toBe(1);
    expect(await creditBalance(db, a)).toBe(2);
  });

  it("concurrent runs refund an orphan once", async () => {
    const a = await approved(1);
    await videoCharge(a, "upload");
    await Promise.all([1, 2, 3].map(() => refundOrphanVideoCharges(db, later(IN_FLIGHT_HOURS + 1))));
    expect(await creditBalance(db, a)).toBe(1);
  });
});

describe("grants, adjustments and summary", () => {
  it("sums per user: granted, net spend and balance", async () => {
    const a = await approved(2);
    const r = await charge(db, { userId: a, action: "ask", usd: 0.5 });
    if (!r.ok) throw new Error("charge");
    await charge(db, { userId: a, action: "ask", usd: 0.25 });
    await refundCharge(db, r.entryId, "x");
    await adjustCredit(db, { userId: a, usd: -0.1, note: "fix", by: "owner" });
    expect(await creditBalance(db, a)).toBe(1.65);
    expect((await creditSummary(db)).get(a)).toEqual({ grantedUsd: 1.9, chargedUsd: 0.25, balanceUsd: 1.65 });
  });
  it("lists the early-fail stages", () => {
    expect(EARLY_FAIL_STAGES).toEqual(["uploaded", "downloading", "preparing"]);
  });
});
