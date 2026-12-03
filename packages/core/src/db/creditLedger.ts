import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "./client.ts";
import { creditEntries, sessions, users, type Stage } from "./schema.ts";

/** What a charge pays for. The worker never charges: the web app does, before it sends a job. */
export type CreditAction =
  | "upload"
  | "youtube"
  | "clip_speech"
  | "reanalyze"
  | "ask"
  | "library_ask"
  | "subtitle_translation"
  | "briefing_translation"
  | "find_more";

export type ChargeResult =
  | { ok: true; entryId: string }
  | { ok: false; reason: "pending" | "suspended" | "concurrency" | "credit"; balanceUsd: number };

/** A session that fails in one of these stages never reached transcription: its reservation is refunded in full. */
export const EARLY_FAIL_STAGES: Stage[] = ["uploaded", "downloading", "preparing"];

/** The charge made when a video is accepted (reserved for its longest allowed length, settled on the real one). */
const RESERVATION_ACTIONS: CreditAction[] = ["upload", "youtube"];

/** The charges that start a new video: each one is a video processing until its session row says otherwise. */
const NEW_VIDEO_ACTIONS: CreditAction[] = ["upload", "youtube", "clip_speech"];
/**
 * How long a new video's charge may wait for its session row (an upload streams before the row is written). Older
 * charges without a row are orphans (a session deleted before it settled) and stop counting, so they can't block a user.
 */
export const IN_FLIGHT_HOURS = 6;
/**
 * The one rule for "a video processing" (the per-user `max_concurrent` limit): a session in any stage before `ready`,
 * leaving out `failed` and `awaiting_context` (waiting for the journalist doesn't block a new video).
 */
export const PROCESSING_EXCLUDED: Stage[] = ["ready", "failed", "awaiting_context"];

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

/**
 * The user's videos processing, read under their credit lock: sessions in a stage before `ready` (not `failed`, not
 * `awaiting_context`), plus new-video charges not fully refunded whose session row doesn't exist yet (in flight).
 */
async function videosInFlight(tx: Pick<Db, "execute">, userId: string): Promise<number> {
  const res = await tx.execute(sql`
    select
      (select count(*)::int from ${sessions}
        where ${sessions.ownerId} = ${userId}
          and ${sessions.stage} not in (${sql.join(PROCESSING_EXCLUDED.map((x) => sql`${x}`), sql`, `)}))
      +
      (select count(*)::int from ${creditEntries} c
        where c.user_id = ${userId}
          and c.kind = 'charge'
          and c.action in (${sql.join(NEW_VIDEO_ACTIONS.map((x) => sql`${x}`), sql`, `)})
          and c.session_id is not null
          and c.created_at > now() - make_interval(hours => ${IN_FLIGHT_HOURS})
          and not exists (select 1 from ${sessions} s where s.id = c.session_id)
          and coalesce((select sum(r.amount_usd) from ${creditEntries} r where r.kind = 'refund' and r.ref = c.id::text), 0) < -c.amount_usd)
      as n`);
  const rows = (res as unknown as { rows: { n: number | string }[] }).rows;
  return Number(rows[0]?.n ?? 0);
}

// Amounts are stored signed: grants and refunds positive, charges negative; the balance is the sum.
const lockUser = (tx: Pick<Db, "execute">, userId: string) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"credit:" + userId}))`);

export async function creditBalance(db: Pick<Db, "select">, userId: string): Promise<number> {
  const [row] = await db
    .select({ total: sql<string>`coalesce(sum(${creditEntries.amountUsd}), 0)` })
    .from(creditEntries)
    .where(eq(creditEntries.userId, userId));
  return round6(Number(row?.total ?? 0));
}

/**
 * Charge a user. One transaction under the user's credit lock, so concurrent charges can never overdraw. Order: status
 * (pending, suspended), then the processing limit when `maxConcurrent` is given, then credit. Admins are never refused
 * for status or credit (their charges are recorded), but have a processing limit too. `usd <= 0` records nothing.
 */
export async function charge(
  db: Db,
  a: {
    userId: string;
    action: CreditAction;
    usd: number;
    sessionId?: string | null;
    ref?: string | null;
    /** A new video: refuse with `concurrency` when the user already has this many videos processing (see `videosInFlight`). */
    maxConcurrent?: number;
  },
): Promise<ChargeResult> {
  // A NaN or infinite amount is a bug in the caller's estimate: never let it pass as "free".
  if (!Number.isFinite(a.usd)) throw new Error(`charge: amount is not a finite number (${a.usd})`);
  return db.transaction(async (tx) => {
    await lockUser(tx, a.userId);
    const [user] = await tx.select({ role: users.role, status: users.status }).from(users).where(eq(users.id, a.userId));
    const balanceUsd = await creditBalance(tx, a.userId);
    // An unknown user is refused like a suspended one (reason "suspended"). Status is checked before the $0 shortcut.
    if (!user) return { ok: false as const, reason: "suspended" as const, balanceUsd };
    if (user.role !== "admin") {
      if (user.status === "pending") return { ok: false as const, reason: "pending" as const, balanceUsd };
      if (user.status !== "approved") return { ok: false as const, reason: "suspended" as const, balanceUsd };
    }
    // The processing limit, for a new video: counted under the same lock, so two starts at once can't both pass. Admins too.
    if (a.maxConcurrent !== undefined && (await videosInFlight(tx, a.userId)) >= a.maxConcurrent) {
      return { ok: false as const, reason: "concurrency" as const, balanceUsd };
    }
    if (user.role !== "admin" && a.usd > 0 && round6(balanceUsd - a.usd) < 0) {
      return { ok: false as const, reason: "credit" as const, balanceUsd };
    }
    if (!(a.usd > 0)) return { ok: true as const, entryId: "" };
    const [row] = await tx
      .insert(creditEntries)
      .values({
        userId: a.userId,
        amountUsd: String(round6(-a.usd)),
        kind: "charge",
        action: a.action,
        sessionId: a.sessionId ?? null,
        ref: a.ref ?? null,
      })
      .returning({ id: creditEntries.id });
    return { ok: true as const, entryId: row!.id };
  });
}

type ChargeRow = typeof creditEntries.$inferSelect;

/**
 * Give back part of a charge, in the caller's transaction (the user's lock already held). Every refund row carries
 * `ref` = the charge id, so "already given back" is the sum of those rows. Refunds `max(0, target - already)`, never
 * beyond the charge. The row is written even for 0 (a marker under `key`); a repeated key inserts nothing.
 */
async function giveBack(
  tx: Db,
  charged: ChargeRow,
  o: { targetUsd: number; key: string; note: string },
): Promise<void> {
  const [row] = await tx
    .select({ total: sql<string>`coalesce(sum(${creditEntries.amountUsd}), 0)` })
    .from(creditEntries)
    .where(and(eq(creditEntries.kind, "refund"), eq(creditEntries.ref, charged.id)));
  const already = Number(row?.total ?? 0);
  const charge = -Number(charged.amountUsd);
  const usd = round6(Math.max(0, Math.min(o.targetUsd - already, charge - already)));
  // Last guard: a NaN or infinite row would poison the user's balance for good.
  if (!Number.isFinite(usd)) throw new Error(`giveBack: refund amount is not finite (${usd})`);
  await tx
    .insert(creditEntries)
    .values({
      userId: charged.userId,
      amountUsd: String(usd),
      kind: "refund",
      sessionId: charged.sessionId,
      ref: charged.id,
      key: o.key,
      note: o.note,
    })
    .onConflictDoNothing({ target: creditEntries.key });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Give a charge back in full (key `refund:<entryId>`); what a settle already returned is not returned twice. */
export async function refundCharge(db: Db, entryId: string, note: string): Promise<void> {
  if (!UUID.test(entryId)) return;
  await db.transaction(async (tx) => {
    const [peek] = await tx.select().from(creditEntries).where(eq(creditEntries.id, entryId));
    if (!peek || peek.kind !== "charge") return;
    await lockUser(tx, peek.userId);
    await giveBack(tx, peek, { targetUsd: -Number(peek.amountUsd), key: `refund:${entryId}`, note });
  });
}

export async function grantCredit(db: Pick<Db, "insert">, a: { userId: string; usd: number; note?: string; by: string }): Promise<void> {
  await db.insert(creditEntries).values({
    userId: a.userId,
    amountUsd: String(round6(a.usd)),
    kind: "grant",
    note: a.note ?? null,
    createdBy: a.by,
  });
}

/** A signed correction by an admin. */
export async function adjustCredit(db: Pick<Db, "insert">, a: { userId: string; usd: number; note: string; by: string }): Promise<void> {
  await db.insert(creditEntries).values({
    userId: a.userId,
    amountUsd: String(round6(a.usd)),
    kind: "adjust",
    note: a.note,
    createdBy: a.by,
  });
}

/** Per user: granted (grants and adjustments), net spend (charges less refunds) and the balance. */
export async function creditSummary(
  db: Pick<Db, "select">,
): Promise<Map<string, { grantedUsd: number; chargedUsd: number; balanceUsd: number }>> {
  const rows = await db
    .select({
      userId: creditEntries.userId,
      granted: sql<string>`coalesce(sum(${creditEntries.amountUsd}) filter (where ${creditEntries.kind} in ('grant','adjust')), 0)`,
      spent: sql<string>`coalesce(sum(${creditEntries.amountUsd}) filter (where ${creditEntries.kind} in ('charge','refund')), 0)`,
      balance: sql<string>`coalesce(sum(${creditEntries.amountUsd}), 0)`,
    })
    .from(creditEntries)
    .groupBy(creditEntries.userId);
  return new Map(
    rows.map((r) => [
      r.userId,
      { grantedUsd: round6(Number(r.granted)), chargedUsd: round6(-Number(r.spent)), balanceUsd: round6(Number(r.balance)) },
    ]),
  );
}

/** The session's earliest charge among `actions` (a session has one new-video charge). */
async function videoChargeOf(tx: Db, sessionId: string, actions: CreditAction[]): Promise<ChargeRow | undefined> {
  const [charged] = await tx
    .select()
    .from(creditEntries)
    .where(
      and(
        eq(creditEntries.sessionId, sessionId),
        eq(creditEntries.kind, "charge"),
        inArray(creditEntries.action, actions),
      ),
    )
    .orderBy(asc(creditEntries.createdAt))
    .limit(1);
  return charged;
}

async function reservationGiveBack(
  db: Db, sessionId: string, actions: CreditAction[], key: string, note: string, target: (reservedUsd: number) => number,
) {
  await db.transaction(async (tx) => {
    const charged = await videoChargeOf(tx, sessionId, actions);
    if (!charged) return;
    await lockUser(tx, charged.userId);
    await giveBack(tx, charged, { targetUsd: target(-Number(charged.amountUsd)), key, note });
  });
}

/**
 * The video was processed: refund what the reservation held beyond the real cost. Writes its marker (key
 * `settle:<sessionId>`) even when nothing is due, so a second settle changes nothing. Only an `upload`/`youtube`
 * reservation is settled: a `clip_speech` charge was already the known estimate.
 */
export async function settleReservation(db: Db, sessionId: string, actualUsd: number): Promise<void> {
  if (!Number.isFinite(actualUsd)) throw new Error(`settleReservation: cost is not a finite number (${actualUsd})`);
  return reservationGiveBack(db, sessionId, RESERVATION_ACTIONS, `settle:${sessionId}`, "Settled to the real cost", (reserved) =>
    Math.max(0, reserved - actualUsd),
  );
}

/**
 * The video failed before transcription (or was over the owner's length limit): give back the rest of its charge, a
 * reservation or a `clip_speech` charge (key `fullrefund:<sessionId>`). Safe after a settle and when repeated.
 */
export function refundReservation(db: Db, sessionId: string, note: string): Promise<void> {
  return reservationGiveBack(db, sessionId, NEW_VIDEO_ACTIONS, `fullrefund:${sessionId}`, note, (reserved) => reserved);
}

/** The refund note of a new video's charge whose session row never appeared (see `refundOrphanVideoCharges`). */
const ORPHAN_NOTE = "The video never started";

/**
 * Give back new-video charges (`upload`, `youtube`, `clip_speech`) older than `IN_FLIGHT_HOURS` whose session row
 * doesn't exist and that aren't fully refunded: a start that died between the charge and the row (a crash while an
 * upload streamed, a failed clean-up). Nothing paid ran for them, since only a session row is ever processed. A charge
 * already settled (`settle:<sessionId>`) is left alone: its video was processed. Each goes through `refundCharge` (key
 * `refund:<chargeId>`, topped up, never beyond the charge), so a second run changes nothing. Run by the worker's sweep.
 * Returns how many charges were refunded; a failing one is logged and the rest still run, then the first error throws.
 */
export async function refundOrphanVideoCharges(db: Db, now: Date = new Date()): Promise<number> {
  const before = new Date(now.getTime() - IN_FLIGHT_HOURS * 3_600_000).toISOString();
  const res = await db.execute<{ id: string }>(sql`
    select c.id from ${creditEntries} c
    where c.kind = 'charge'
      and c.action in (${sql.join(NEW_VIDEO_ACTIONS.map((x) => sql`${x}`), sql`, `)})
      and c.session_id is not null
      and c.created_at < ${before}::timestamptz
      and not exists (select 1 from ${sessions} s where s.id = c.session_id)
      and not exists (select 1 from ${creditEntries} m where m.key = 'settle:' || c.session_id::text)
      and coalesce((select sum(r.amount_usd) from ${creditEntries} r where r.kind = 'refund' and r.ref = c.id::text), 0) < -c.amount_usd
    order by c.created_at`);
  let refunded = 0;
  const errors: unknown[] = [];
  for (const { id } of res.rows) {
    try {
      await refundCharge(db, id, ORPHAN_NOTE);
      refunded++;
    } catch (err) {
      console.error(`refundOrphanVideoCharges: could not refund charge ${id}; the admin adjusts it`, err);
      errors.push(err);
    }
  }
  if (errors.length > 0) throw new AggregateError(errors, "refundOrphanVideoCharges: a refund failed (see the log)");
  return refunded;
}

/** The refund note of a video that failed before anything paid ran. */
const EARLY_FAIL_NOTE = "Failed before transcription";

/**
 * A session failed while in `stageAtFailure`: when that is one of `EARLY_FAIL_STAGES` (nothing paid ran), its video
 * charge comes back in full (`refundReservation`); a later stage refunds nothing (the admin adjusts by hand).
 */
export async function refundIfFailedEarly(db: Db, sessionId: string, stageAtFailure: Stage): Promise<void> {
  if (!EARLY_FAIL_STAGES.includes(stageAtFailure)) return;
  await refundReservation(db, sessionId, EARLY_FAIL_NOTE);
}
