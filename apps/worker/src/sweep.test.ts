import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { PgBoss } from "pg-boss";
import { QUEUES } from "@digestor/core";
import {
  IN_FLIGHT_HOURS, charge, claimClipRender, createClip, refundCharge, createDb, createUser, creditBalance, grantCredit, setUserStatus, createSession, createTrack, getAnalysisVersion, getClip, getSession, getTrack,
  addLibraryAskMessage, claimLibraryAskMessage, getLibraryAskMessage, claimFindMore, claimProxy, claimRecordFetch, requestProxy, getSessionRecord, linkRecord, createCustomPerson, getFindMore, getTranslation, requestFindMore, requestTranslation, setTrackBurnStatus, startAnalysisVersion, updateSession, type Db, type Stage,
} from "@digestor/core/server";
import { STUCK_MESSAGE, sweepOrphanCharges, sweepStaleJobRows, sweepStaleSessions } from "./sweep.js";

const url = process.env.TEST_DATABASE_URL;
const d = url ? describe : describe.skip;
const MIN = 60_000;

d("sweepStaleSessions", () => {
  let db: Db;
  let close: () => Promise<void>;
  beforeAll(async () => {
    ({ db, close } = createDb(url!));
    // The test database has no pgboss schema until pg-boss has started against it.
    const boss = new PgBoss(url!);
    boss.on("error", () => {});
    await boss.start();
    for (const q of [QUEUES.start, QUEUES.resume, QUEUES.reanalyze, QUEUES.translateBriefing, QUEUES.prepareTrack, QUEUES.renderClip, QUEUES.burnTrack, QUEUES.findMore, QUEUES.names, QUEUES.proxy, QUEUES.askLibrary, QUEUES.ask, QUEUES.askResume]) {
      await boss.createQueue(q);
    }
    await boss.stop({ graceful: false });
  });
  afterAll(async () => {
    await db.execute(sql`delete from pgboss.job where data->>'testSweep' = 'yes'`);
    await close();
  });

  async function seed(stage: Stage, ageMin: number, ownerId = "owner") {
    const s = await createSession(db, { ownerId, source: "upload", title: "sweep" });
    await updateSession(db, s.id, { stage });
    // updateSession always stamps updated_at = now(), so age the row directly.
    await db.execute(sql`update sessions set updated_at = ${new Date(Date.now() - ageMin * MIN).toISOString()}::timestamptz where id = ${s.id}`);
    return s.id;
  }
  async function job(queue: string, sessionId: string, state: string) {
    await jobWith(queue, { sessionId }, state);
  }
  async function jobWith(queue: string, payload: Record<string, string>, state: string) {
    const data = JSON.stringify({ ...payload, testSweep: "yes" });
    await db.execute(sql`insert into pgboss.job (name, data, state) values (${queue}, ${data}::jsonb, ${state}::pgboss.job_state)`);
  }
  const META = { profile: "general", reason: "initial", models: {}, promptVersions: {} };
  async function runningVersion(sessionId: string, ageMin: number) {
    const v = await startAnalysisVersion(db, sessionId, META);
    await db.execute(sql`update analysis_versions set created_at = ${new Date(Date.now() - ageMin * MIN).toISOString()}::timestamptz where id = ${v.id}`);
    return v.id;
  }

  it("fails a stale session with no job but spares one with an active job", async () => {
    const dead = await seed("transcribing", 200);
    const alive = await seed("transcribing", 200);
    await job(QUEUES.start, alive, "active");
    const ids = await sweepStaleSessions(db);
    expect(ids).toContain(dead);
    expect(ids).not.toContain(alive);
    const s = await getSession(db, dead);
    expect(s).toMatchObject({ stage: "failed", error: "Processing stopped unexpectedly. Please start over." });
    expect((await getSession(db, alive))?.stage).toBe("transcribing");
  });

  it("a live proxy job keeps a preparing_preview session alive; without one it is failed", async () => {
    const dead = await seed("preparing_preview", 200);
    const alive = await seed("preparing_preview", 200);
    await job(QUEUES.proxy, alive, "active");
    const ids = await sweepStaleSessions(db);
    expect(ids).toContain(dead);
    expect(ids).not.toContain(alive);
    expect((await getSession(db, alive))?.stage).toBe("preparing_preview");
  });

  it("spares a recent in-progress session and ignores awaiting_context", async () => {
    const recent = await seed("preparing", 10);
    const waiting = await seed("awaiting_context", 500);
    const ids = await sweepStaleSessions(db);
    expect(ids).not.toContain(recent);
    expect(ids).not.toContain(waiting);
    expect((await getSession(db, waiting))?.stage).toBe("awaiting_context");
  });

  it("sweep fails a stale running re-analysis version but not one with a live job", async () => {
    const dead = await seed("ready", 500);
    const alive = await seed("ready", 500);
    const deadV = await runningVersion(dead, 200);
    const aliveV = await runningVersion(alive, 200);
    await job(QUEUES.reanalyze, alive, "retry");
    const freshSession = await seed("ready", 500);
    const freshV = await runningVersion(freshSession, 5);
    const ids = await sweepStaleSessions(db);
    expect(ids).not.toContain(dead); // the session itself is ready: untouched
    expect((await getSession(db, dead))?.stage).toBe("ready");
    expect((await getAnalysisVersion(db, deadV))?.status).toBe("failed");
    expect((await getAnalysisVersion(db, aliveV))?.status).toBe("running");
    expect((await getAnalysisVersion(db, freshV))?.status).toBe("running");
  });

  it("a stuck session failed before transcription gets its reservation back; one failed later does not", async () => {
    const user = async () => {
      const u = (await createUser(db, { email: `sweep-${Math.random().toString(36).slice(2)}@x.com`, password: "pw" }))!;
      await setUserStatus(db, u.id, "approved", "owner");
      await grantCredit(db, { userId: u.id, usd: 1, by: "owner" });
      return u.id;
    };
    const early = await user();
    const late = await user();
    const stuckDownload = await seed("downloading", 200, early);
    const stuckTranscribe = await seed("transcribing", 200, late);
    await charge(db, { userId: early, action: "youtube", usd: 0.71, sessionId: stuckDownload });
    await charge(db, { userId: late, action: "upload", usd: 0.71, sessionId: stuckTranscribe });
    const ids = await sweepStaleSessions(db);
    expect(ids).toEqual(expect.arrayContaining([stuckDownload, stuckTranscribe]));
    expect(await creditBalance(db, early)).toBe(1);
    expect(await creditBalance(db, late)).toBe(0.29);
    await sweepStaleSessions(db); // nothing more: the sessions are failed now
    expect(await creditBalance(db, early)).toBe(1);
  });

  async function paidUser(usd = 1) {
    const u = (await createUser(db, { email: `sweep-${Math.random().toString(36).slice(2)}@x.com`, password: "pw" }))!;
    await setUserStatus(db, u.id, "approved", "owner");
    await grantCredit(db, { userId: u.id, usd, by: "owner" });
    return u.id;
  }

  it("a session left in 'uploaded' with no live job is failed and refunded; one with a queued start job is spared", async () => {
    const u = await paidUser();
    const stuck = await seed("uploaded", 200, u);
    const queued = await seed("uploaded", 200, u);
    await job(QUEUES.start, queued, "created");
    const recent = await seed("uploaded", 10, u);
    await charge(db, { userId: u, action: "upload", usd: 0.71, sessionId: stuck });
    const ids = await sweepStaleSessions(db);
    expect(ids).toContain(stuck);
    expect(ids).not.toContain(queued);
    expect(ids).not.toContain(recent);
    expect(await getSession(db, stuck)).toMatchObject({ stage: "failed", error: "Processing stopped unexpectedly. Please start over." });
    expect((await getSession(db, queued))?.stage).toBe("uploaded");
    expect((await getSession(db, recent))?.stage).toBe("uploaded");
    expect(await creditBalance(db, u)).toBe(1);
  });

  it("a refund that throws leaves the session unfailed (same transaction); the next sweep fails and refunds it", async () => {
    const u = await paidUser();
    const id = await seed("downloading", 200, u);
    // A NaN amount makes the refund throw (giveBack's finite guard) after the session row was updated in the transaction.
    const [bad] = (await db.execute<{ id: string }>(sql`
      insert into credit_entries (user_id, amount_usd, kind, action, session_id) values (${u}, 'NaN', 'charge', 'youtube', ${id}) returning id
    `)).rows;
    const repair = () => db.execute(sql`update credit_entries set amount_usd = -0.71 where id = ${bad!.id}::uuid`);
    try {
      await expect(sweepStaleSessions(db)).rejects.toThrow(AggregateError);
      expect((await getSession(db, id))?.stage).toBe("downloading");
    } finally {
      await repair(); // never leave a NaN row behind for other tests' sweeps
    }
    expect(await sweepStaleSessions(db)).toContain(id);
    expect((await getSession(db, id))?.stage).toBe("failed");
    expect(await creditBalance(db, u)).toBe(1);
  });

  it("fails the running version of a session it fails", async () => {
    const id = await seed("finding_moments", 300);
    const v = await runningVersion(id, 1); // version is recent, but the session is dead
    expect(await sweepStaleSessions(db)).toContain(id);
    expect((await getAnalysisVersion(db, v))?.status).toBe("failed");
  });
});

d("sweepOrphanCharges", () => {
  let db: Db;
  let close: () => Promise<void>;
  beforeAll(() => {
    ({ db, close } = createDb(url!));
  });
  afterAll(() => close());

  const later = (hours: number) => new Date(Date.now() + hours * 3_600_000);
  async function paidUser(usd = 2) {
    const u = (await createUser(db, { email: `orphan-${Math.random().toString(36).slice(2)}@x.com`, password: "pw" }))!;
    await setUserStatus(db, u.id, "approved", "owner");
    await grantCredit(db, { userId: u.id, usd, by: "owner" });
    return u.id;
  }
  async function videoCharge(userId: string, action: "upload" | "youtube" | "clip_speech", sessionId: string = crypto.randomUUID()) {
    const r = await charge(db, { userId, action, usd: 0.71, sessionId });
    if (!r.ok) throw new Error("charge refused");
    return r.entryId;
  }

  it("gives back a new-video charge with no session row once it is older than IN_FLIGHT_HOURS, once across two sweeps", async () => {
    const u = await paidUser(1);
    const entryId = await videoCharge(u, "upload");
    await sweepOrphanCharges(db, later(IN_FLIGHT_HOURS - 1)); // still in flight (an upload may be streaming)
    expect(await creditBalance(db, u)).toBe(0.29);
    await sweepOrphanCharges(db, later(IN_FLIGHT_HOURS + 1));
    await sweepOrphanCharges(db, later(IN_FLIGHT_HOURS + 1));
    expect(await creditBalance(db, u)).toBe(1);
    const refunds = (await db.execute<{ ref: string; key: string }>(sql`select ref, key from credit_entries where kind = 'refund' and user_id = ${u}`)).rows;
    expect(refunds).toEqual([{ ref: entryId, key: `refund:${entryId}` }]);
    // The user's processing slot is free again (the charge no longer counts in flight either).
    expect((await charge(db, { userId: u, action: "youtube", usd: 0.3, sessionId: crypto.randomUUID(), maxConcurrent: 1 })).ok).toBe(true);
  });

  it("never touches a charge whose session row exists, and skips a fully refunded one", async () => {
    const u = await paidUser(2);
    const sessionId = crypto.randomUUID();
    await videoCharge(u, "youtube", sessionId);
    await createSession(db, { id: sessionId, ownerId: u, source: "youtube", title: "has a row" });
    const refunded = await videoCharge(u, "clip_speech");
    await refundCharge(db, refunded, "start failed");
    const before = await creditBalance(db, u);
    expect(before).toBe(1.29);
    await sweepOrphanCharges(db, later(IN_FLIGHT_HOURS + 1));
    expect(await creditBalance(db, u)).toBe(before);
    const rows = (await db.execute<{ n: number }>(sql`select count(*)::int as n from credit_entries where kind = 'refund' and user_id = ${u}`)).rows;
    expect(rows[0]!.n).toBe(1); // only the earlier refund
  });
});

d("sweepStaleJobRows (R32)", () => {
  let db: Db;
  let close: () => Promise<void>;
  beforeAll(() => {
    ({ db, close } = createDb(url!));
  });
  afterAll(async () => {
    await db.execute(sql`delete from pgboss.job where data->>'testSweep' = 'yes'`);
    await close();
  });

  const ago = (min: number) => new Date(Date.now() - min * MIN).toISOString();
  async function jobWith(queue: string, payload: Record<string, string>, state: string) {
    const data = JSON.stringify({ ...payload, testSweep: "yes" });
    await db.execute(sql`insert into pgboss.job (name, data, state) values (${queue}, ${data}::jsonb, ${state}::pgboss.job_state)`);
  }
  async function clipIn() {
    const s = await createSession(db, { ownerId: "owner", source: "upload", title: "rows" });
    return createClip(db, { sessionId: s.id, ownerId: "owner", startMs: 0, endMs: 30_000, actor: "user" });
  }

  it("fails stuck translations, tracks, renders and burns older than 30 min with no live job", async () => {
    const s = await createSession(db, { ownerId: "owner", source: "upload", title: "rows" });
    const v = await startAnalysisVersion(db, s.id, { profile: "general", reason: "initial", models: {}, promptVersions: {} });
    await requestTranslation(db, v.id, "pt", "briefing");
    await requestTranslation(db, v.id, "de", "briefing");
    await requestTranslation(db, v.id, "fr", "briefing");
    await db.execute(sql`update translations set updated_at = ${ago(45)}::timestamptz where analysis_id = ${v.id} and language in ('pt', 'de')`);
    await jobWith(QUEUES.translateBriefing, { analysisId: v.id, language: "de" }, "retry"); // de is alive, fr is recent

    const clip = await clipIn();
    const stuckTrack = (await createTrack(db, clip.id, "pt"))!;
    const liveTrack = (await createTrack(db, clip.id, "de"))!;
    const freshTrack = (await createTrack(db, clip.id, "fr"))!;
    await db.execute(sql`update subtitle_tracks set updated_at = ${ago(45)}::timestamptz where id in (${stuckTrack.id}, ${liveTrack.id})`);
    await jobWith(QUEUES.prepareTrack, { trackId: liveTrack.id }, "active");

    const stuckClip = await clipIn();
    const liveClip = await clipIn();
    for (const c of [stuckClip, liveClip]) await claimClipRender(db, c.id);
    await db.execute(sql`update clips set render_status = 'rendering' where id = ${stuckClip.id}`);
    await db.execute(sql`update clips set updated_at = ${ago(45)}::timestamptz where id in (${stuckClip.id}, ${liveClip.id})`);
    await jobWith(QUEUES.renderClip, { clipId: liveClip.id }, "created");

    const burnClip = await clipIn();
    const stuckBurn = (await createTrack(db, burnClip.id, "pt"))!;
    const doneJobBurn = (await createTrack(db, burnClip.id, "de"))!;
    await setTrackBurnStatus(db, stuckBurn.id, "queued");
    await setTrackBurnStatus(db, doneJobBurn.id, "rendering");
    await db.execute(sql`update subtitle_tracks set status = 'ready', updated_at = ${ago(45)}::timestamptz where clip_id = ${burnClip.id}`);
    await jobWith(QUEUES.burnTrack, { trackId: doneJobBurn.id }, "completed"); // a finished job is not live

    const counts = await sweepStaleJobRows(db);
    expect(counts).toMatchObject({ translations: 1, tracks: 1, renders: 1, burns: 2 });

    expect(await getTranslation(db, v.id, "pt", "briefing")).toMatchObject({ status: "failed", error: STUCK_MESSAGE });
    expect((await getTranslation(db, v.id, "de", "briefing"))?.status).toBe("pending");
    expect((await getTranslation(db, v.id, "fr", "briefing"))?.status).toBe("pending");
    expect(await getTrack(db, stuckTrack.id)).toMatchObject({ status: "failed", error: STUCK_MESSAGE });
    expect((await getTrack(db, liveTrack.id))?.status).toBe("preparing");
    expect((await getTrack(db, freshTrack.id))?.status).toBe("preparing");
    expect((await getClip(db, stuckClip.id))?.renderStatus).toBe("failed");
    expect((await getClip(db, liveClip.id))?.renderStatus).toBe("queued");
    expect((await getTrack(db, stuckBurn.id))?.burnStatus).toBe("failed");
    expect((await getTrack(db, doneJobBurn.id))?.burnStatus).toBe("failed");
    expect((await getTrack(db, stuckBurn.id))?.status).toBe("ready"); // the subtitles themselves are untouched

    // the existing retry paths work again: a failed render can be claimed, a failed translation re-requested
    expect(await claimClipRender(db, stuckClip.id)).toBe(true);
    await requestTranslation(db, v.id, "pt", "briefing");
    expect(await getTranslation(db, v.id, "pt", "briefing")).toMatchObject({ status: "pending", error: null });
  });

  it("sweep fails a stuck find-more request (pending or running, 30 min, no live job)", async () => {
    const s = await createSession(db, { ownerId: "owner", source: "upload", title: "rows" });
    const v = await startAnalysisVersion(db, s.id, { profile: "general", reason: "initial", models: {}, promptVersions: {} });
    const [a, b, c, fresh] = await Promise.all(["A", "B", "C", "D"].map((n) => createCustomPerson(db, { displayName: n, createdBy: "t" })));
    const rows = [];
    for (const p of [a!, b!, c!, fresh!]) rows.push((await requestFindMore(db, { ownerId: "owner", analysisId: v.id, personId: p.id }))!);
    await claimFindMore(db, rows[1]!.id); // b is running
    await db.execute(sql`update find_more_requests set updated_at = ${ago(45)}::timestamptz where id in (${rows[0]!.id}, ${rows[1]!.id}, ${rows[2]!.id})`);
    await jobWith(QUEUES.findMore, { requestId: rows[2]!.id }, "active"); // c is alive, d is recent

    expect(await sweepStaleJobRows(db)).toMatchObject({ findMore: 2 });
    const get = (i: number) => getFindMore(db, { ownerId: "owner", analysisId: v.id, personId: [a!, b!, c!, fresh!][i]!.id });
    expect(await get(0)).toMatchObject({ status: "failed", error: STUCK_MESSAGE });
    expect(await get(1)).toMatchObject({ status: "failed", error: STUCK_MESSAGE });
    expect((await get(2))?.status).toBe("pending");
    expect((await get(3))?.status).toBe("pending");
    // asking again works after the sweep
    expect((await requestFindMore(db, { ownerId: "owner", analysisId: v.id, personId: a!.id }))?.status).toBe("pending");
  });

  it("sweep fails a stuck answer across videos (pending or running, 30 min, no live job)", async () => {
    await db.execute(sql`delete from library_ask_messages`);
    const rows = [];
    for (let i = 0; i < 4; i++) rows.push(await addLibraryAskMessage(db, { ownerId: "owner", role: "assistant", text: "", status: "pending" }));
    await claimLibraryAskMessage(db, rows[1]!.id); // running
    const done = await addLibraryAskMessage(db, { ownerId: "owner", role: "assistant", text: "Old answer." });
    const old = [rows[0]!.id, rows[1]!.id, rows[2]!.id, done.id];
    await db.execute(sql`update library_ask_messages set updated_at = ${ago(45)}::timestamptz where id in (${sql.join(old.map((id) => sql`${id}`), sql`, `)})`);
    await jobWith(QUEUES.askLibrary, { messageId: rows[2]!.id }, "retry"); // alive; rows[3] is recent

    expect(await sweepStaleJobRows(db)).toMatchObject({ libraryAsk: 2 });
    const status = async (id: string) => (await getLibraryAskMessage(db, id))?.status;
    expect(await getLibraryAskMessage(db, rows[0]!.id)).toMatchObject({ status: "failed", text: STUCK_MESSAGE });
    expect(await status(rows[1]!.id)).toBe("failed");
    expect(await status(rows[2]!.id)).toBe("pending");
    expect(await status(rows[3]!.id)).toBe("pending");
    expect(await getLibraryAskMessage(db, done.id)).toMatchObject({ status: "done", text: "Old answer." });
  });

  it("sweep fails a stuck record fetch (pending or running, 30 min, no live names/start job); a re-link counts as fresh", async () => {
    const ref = { chamber: "senado" as const, date: "2026-09-02", sessionCode: null, url: "https://x" };
    const ids: string[] = [];
    for (const n of ["a", "b", "c", "d", "e"]) {
      const s = await createSession(db, { ownerId: "owner", source: "upload", title: `rec ${n}` });
      await linkRecord(db, s.id, ref);
      ids.push(s.id);
    }
    await claimRecordFetch(db, ids[1]!); // b is running
    await db.execute(sql`update session_records set updated_at = ${ago(45)}::timestamptz where session_id in (${ids[0]!}, ${ids[1]!}, ${ids[2]!}, ${ids[3]!})`);
    await jobWith(QUEUES.names, { sessionId: ids[2]! }, "active"); // c has a live names job
    await jobWith(QUEUES.start, { sessionId: ids[3]! }, "created"); // d's graph has yet to run its record step; e is recent
    expect(await sweepStaleJobRows(db)).toMatchObject({ records: 2 });
    const status = async (i: number) => (await getSessionRecord(db, ids[i]!))?.status;
    expect([await status(0), await status(1), await status(2), await status(3), await status(4)]).toEqual(["failed", "failed", "pending", "pending", "pending"]);
    expect(await getSessionRecord(db, ids[0]!)).toMatchObject({ error: STUCK_MESSAGE });
    await linkRecord(db, ids[0]!, ref); // linking again after the failure: fresh, so the next sweep leaves it
    await sweepStaleJobRows(db);
    expect(await status(0)).toBe("pending");
  });

  it("a waiting or suggested record is not job-owned: the sweep leaves it alone however old", async () => {
    const ref = { chamber: "senado" as const, date: "2026-09-02", sessionCode: null, url: "https://x" };
    const ids: string[] = [];
    for (const status of ["waiting", "suggested"]) {
      const s = await createSession(db, { ownerId: "owner", source: "upload", title: status });
      await linkRecord(db, s.id, ref);
      await db.execute(sql`update session_records set status = ${status}, updated_at = ${ago(600)}::timestamptz where session_id = ${s.id}`);
      ids.push(s.id);
    }
    expect(await sweepStaleJobRows(db)).toMatchObject({ records: 0 });
    expect([(await getSessionRecord(db, ids[0]!))?.status, (await getSessionRecord(db, ids[1]!))?.status]).toEqual(["waiting", "suggested"]);
  });

  it("sweep fails a stuck Ask answer (pending or running, 30 min, no live ask.run job nor ask.resume job for its actions)", async () => {
    const { addAskMessage, claimAskMessage, createToolApproval, getAskMessage } = await import("@digestor/core/server");
    const s = await createSession(db, { ownerId: "owner", source: "upload", title: "ask stuck" });
    await updateSession(db, s.id, { stage: "ready" });
    const add = () => addAskMessage(db, { sessionId: s.id, ownerId: "owner", role: "assistant", text: "", status: "pending" });
    const pending = await add();
    const running = await add();
    await claimAskMessage(db, running.id);
    const liveRun = await add();
    const resumed = await add(); // approved: ask.resume claimed it waiting → running
    const action = await createToolApproval(db, resumed.id, { step: 1, calls: [{ id: "c1", name: "propose_clip", args: {}, summary: "Make a clip" }] });
    await db.execute(sql`update ask_messages set status = 'running' where id = ${resumed.id}`);
    const fresh = await add();
    const done = await addAskMessage(db, { sessionId: s.id, ownerId: "owner", role: "assistant", text: "Old answer." });
    const old = [pending.id, running.id, liveRun.id, resumed.id, done.id];
    await db.execute(sql`update ask_messages set updated_at = ${ago(45)}::timestamptz where id in (${sql.join(old.map((id) => sql`${id}`), sql`, `)})`);
    await jobWith(QUEUES.ask, { messageId: liveRun.id }, "active");
    await jobWith(QUEUES.askResume, { actionId: action.id }, "retry");

    expect(await sweepStaleJobRows(db)).toMatchObject({ ask: 2 });
    const status = async (id: string) => (await getAskMessage(db, id))?.status;
    expect(await getAskMessage(db, pending.id)).toMatchObject({ status: "failed", text: STUCK_MESSAGE });
    expect(await status(running.id)).toBe("failed");
    expect(await status(liveRun.id)).toBe("pending");
    expect(await status(resumed.id)).toBe("running");
    expect(await status(fresh.id)).toBe("pending");
    expect(await getAskMessage(db, done.id)).toMatchObject({ status: "done", text: "Old answer." });
  });

  it("an Ask answer waiting for approval is not job-owned: the sweep leaves it and its action alone however old", async () => {
    const { addAskMessage, createToolApproval, getAskMessage, getAskAction } = await import("@digestor/core/server");
    const s = await createSession(db, { ownerId: "owner", source: "upload", title: "ask waiting" });
    await updateSession(db, s.id, { stage: "ready" });
    const msg = await addAskMessage(db, { sessionId: s.id, ownerId: "owner", role: "assistant", text: "", status: "running" });
    const action = await createToolApproval(db, msg.id, { step: 1, calls: [{ id: "c1", name: "propose_clip", args: {}, summary: "Make a clip" }] });
    await db.execute(sql`update ask_messages set created_at = ${ago(600)}::timestamptz, updated_at = ${ago(600)}::timestamptz where id = ${msg.id}`);
    expect(await sweepStaleSessions(db)).not.toContain(s.id);
    await sweepStaleJobRows(db);
    expect((await getAskMessage(db, msg.id))?.status).toBe("waiting");
    expect((await getAskAction(db, action.id))?.status).toBe("pending");
  });

  it("an accepted suggestion waiting at the context check stays pending; the same row on a ready session with no job fails", async () => {
    const ref = { chamber: "senado" as const, date: "2026-09-02", sessionCode: null, url: "https://x" };
    const mk = async (stage: "awaiting_context" | "ready") => {
      const s = await createSession(db, { ownerId: "owner", source: "upload", title: stage });
      await updateSession(db, s.id, { stage });
      await linkRecord(db, s.id, ref);
      await db.execute(sql`update session_records set updated_at = ${ago(45)}::timestamptz where session_id = ${s.id}`);
      return s.id;
    };
    const waiting = await mk("awaiting_context");
    const ready = await mk("ready");
    expect(await sweepStaleJobRows(db)).toMatchObject({ records: 1 });
    expect((await getSessionRecord(db, waiting))?.status).toBe("pending");
    expect(await getSessionRecord(db, ready)).toMatchObject({ status: "failed", error: STUCK_MESSAGE });
  });

  it("a stuck proxy row with no live job is failed and the session settled", async () => {
    const mk = async (patch: { stage: Stage; status: "pending" | "running"; ageMin: number }) => {
      const s = await createSession(db, { ownerId: "owner", source: "upload", title: "proxy" });
      await requestProxy(db, s.id);
      if (patch.status === "running") await claimProxy(db, s.id);
      await updateSession(db, s.id, { stage: patch.stage });
      await db.execute(sql`update sessions set updated_at = ${ago(patch.ageMin)}::timestamptz where id = ${s.id}`);
      return s.id;
    };
    const waiting = await mk({ stage: "preparing_preview", status: "running", ageMin: 45 });
    const early = await mk({ stage: "awaiting_context", status: "pending", ageMin: 45 });
    const live = await mk({ stage: "preparing_preview", status: "running", ageMin: 45 });
    const fresh = await mk({ stage: "preparing_preview", status: "running", ageMin: 5 });
    await jobWith(QUEUES.proxy, { sessionId: live }, "active");
    const earlyClock = (await getSession(db, early))!.updatedAt.getTime();
    expect(await sweepStaleJobRows(db)).toMatchObject({ proxies: 2 });
    expect(await getSession(db, waiting)).toMatchObject({ proxyStatus: "failed", stage: "failed", error: "The video preview couldn't be prepared. Please try again." });
    expect(await getSession(db, early)).toMatchObject({ proxyStatus: "failed", stage: "awaiting_context" }); // the analysis step fails it before paying
    // Failing the copy doesn't restart the session's own 120-minute clock.
    expect((await getSession(db, early))!.updatedAt.getTime()).toBe(earlyClock);
    expect(await getSession(db, live)).toMatchObject({ proxyStatus: "running", stage: "preparing_preview" });
    expect(await getSession(db, fresh)).toMatchObject({ proxyStatus: "running", stage: "preparing_preview" });
  });

  it("a stuck proxy row with a done copy is left alone", async () => {
    const s = await createSession(db, { ownerId: "owner", source: "upload", title: "proxy done" });
    await updateSession(db, s.id, { proxyStatus: "done", proxyKey: "k", stage: "ready" });
    await db.execute(sql`update sessions set updated_at = ${ago(500)}::timestamptz where id = ${s.id}`);
    await sweepStaleJobRows(db);
    expect(await getSession(db, s.id)).toMatchObject({ proxyStatus: "done", stage: "ready" });
  });

  it("a re-requested translation counts as fresh (its job is about to be sent)", async () => {
    const s = await createSession(db, { ownerId: "owner", source: "upload", title: "rows" });
    const v = await startAnalysisVersion(db, s.id, { profile: "general", reason: "initial", models: {}, promptVersions: {} });
    await requestTranslation(db, v.id, "pt", "briefing");
    await db.execute(sql`update translations set status = 'failed', updated_at = ${ago(300)}::timestamptz where analysis_id = ${v.id}`);
    await requestTranslation(db, v.id, "pt", "briefing");
    await sweepStaleJobRows(db);
    expect((await getTranslation(db, v.id, "pt", "briefing"))?.status).toBe("pending");
  });
});
