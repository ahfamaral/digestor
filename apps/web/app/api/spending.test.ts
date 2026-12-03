import { readdirSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ASK_USD_PER_QUESTION, BRIEFING_TRANSLATION_USD, FIND_MORE_USD, LIBRARY_ASK_USD_PER_QUESTION, QUEUES, estimateReanalysisUsd, estimateTranslationUsd,
  reservationUsd, sessionEstimateUsd,
} from "@digestor/core";
import {
  addAskMessage, createClip, createCustomPerson, createSession, createToolApproval, createTrack, createUser, getClip, creditBalance, grantCredit, replaceSessionSpeechVideos,
  replaceSpeechWindow, setHumanAttribution, setUserLimits, setUserStatus, speechesInRange, updateSession, upsertMembers, upsertSessions, type User,
} from "@digestor/core/server";
import { setUserForTests, TEST_OWNER, type CurrentUser } from "@/lib/currentUser";
import { withCharge } from "@/lib/spend";
import { createHarness, type Harness } from "@/test/harness";
import { seedReadySession } from "@/test/personalFixture";
import { POST as postTranslation } from "./analyses/[id]/translations/route";
import { POST as postAskAction } from "./ask-actions/[id]/route";
import { POST as postTracks } from "./clips/[id]/tracks/route";
import { POST as postLibrary } from "./library-ask/route";
import { POST as postMonitorClip } from "./monitor/clip/route";
import { POST as postAsk } from "./sessions/[id]/ask/route";
import { POST as postFindMore } from "./sessions/[id]/find-more/route";
import { POST as postReanalyze } from "./sessions/[id]/reanalyze/route";
import { PUT as putUpload } from "./sessions/upload/route";
import { POST as postYoutube } from "./sessions/youtube/route";

/**
 * The spending matrix: every paid route charges before it sends a job. Pending and suspended users are refused (403),
 * an approved user without enough credit gets 409 with the price, and none of them sends a job or leaves a ledger
 * entry. An approved user with $2 pays the route's estimate; an admin with no credit is never refused (but recorded).
 */

let h: Harness;
const RUN = Date.now();
const sqlOf = (x: Harness) => (x.db as unknown as { $client: { query(q: string, v?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> } }).$client;
const asCurrent = (u: User): CurrentUser => ({
  id: u.id, email: u.email, role: u.role, status: u.status, maxVideoMinutes: u.maxVideoMinutes, maxUploadMb: u.maxUploadMb, maxConcurrent: u.maxConcurrent,
});

type Who = "pending" | "suspended" | "broke" | "funded" | "admin";
const WHO: Who[] = ["pending", "suspended", "broke", "funded", "admin"];
const users = {} as Record<Who, CurrentUser>;

/** Per user, what the session routes act on: a ready session with a clip, a named person and an Ask card that queues a German draft. */
type Seed = { sessionId: string; analysisId: string; clipId: string; personId: string; actionId: string };
const seeds = {} as Record<Who, Seed>;

async function makeUser(who: Who): Promise<CurrentUser> {
  const u = (await createUser(h.db, { email: `spend-${who}-${RUN}@example.com`, password: "correct horse battery" }))!;
  // Several new videos per user in the matrix: the processing limit is tested on its own below.
  await setUserLimits(h.db, u.id, { maxVideoMinutes: 120, maxUploadMb: 2048, maxConcurrent: 50 });
  if (who === "suspended") await setUserStatus(h.db, u.id, "suspended", "owner");
  if (who === "broke" || who === "funded") await setUserStatus(h.db, u.id, "approved", "owner");
  if (who === "admin") await sqlOf(h).query("update users set role = 'admin', status = 'approved' where id = $1", [u.id]);
  const status = who === "pending" ? "pending" : who === "suspended" ? "suspended" : "approved";
  return asCurrent({ ...u, status, role: who === "admin" ? "admin" : "user", maxConcurrent: 50 });
}

async function seedFor(user: CurrentUser): Promise<Seed> {
  const s = await seedReadySession(h.db, [[10_000, 30_000]], "interview", user.id);
  const clip = await createClip(h.db, { sessionId: s.sessionId, ownerId: user.id, momentId: s.moments[0]!.id, startMs: 10_000, endMs: 30_000, actor: "user" });
  const person = await createCustomPerson(h.db, { displayName: `Tralli ${user.email}`, createdBy: user.id });
  await setHumanAttribution(h.db, { sessionId: s.sessionId, speakerId: "A", startMs: null, endMs: null, personId: person.id, ownerId: user.id });
  const msg = await addAskMessage(h.db, { sessionId: s.sessionId, ownerId: user.id, role: "assistant", text: "", status: "running" });
  const action = await createToolApproval(h.db, msg.id, {
    step: 1,
    calls: [{
      id: "c1", name: "make_clip_package", args: {}, summary: "Make 1 clip with German subtitles",
      package: { clips: [{ startMs: 10_000, endMs: 30_000, title: "Rent caps" }], format: "9:16", subtitles: "de" },
    }],
  });
  return { sessionId: s.sessionId, analysisId: s.analysisId, clipId: clip.id, personId: person.id, actionId: action.id };
}

/** One plenary with one speech placed at 6:47:16–6:48:53 in its video (as in monitor/clip/route.test.ts). */
let speechKey = "";
async function seedSpeech(): Promise<string> {
  await h.db.execute("TRUNCATE parl_speech_videos, parl_session_videos, parl_sessions, parl_speeches, parl_members RESTART IDENTITY CASCADE");
  await upsertSessions(h.db, [{ id: 81344, startsAt: "2026-03-18T13:55", description: "Sessão Deliberativa Extraordinária", status: "Encerrada" }]);
  const ids = await upsertMembers(h.db, [{ house: "camara", externalId: 74171, name: "Chico Alencar", party: "PSOL", uf: "RJ", photoUrl: null }]);
  await replaceSpeechWindow(h.db, ids.get(74171)!, "2026-03-18", "2026-03-18", [
    { startsAt: "2026-03-18T21:04", phase: "Breves Comunicações", kind: "Discurso", summary: "", text: "O SR. CHICO ALENCAR - Sr. Presidente…", keywords: "" },
  ]);
  const [speech] = await speechesInRange(h.db, "2026-03-18 00:00:00", "2026-03-18 23:59:59");
  await h.db.execute("INSERT INTO parl_session_videos (session_id, video_id, status, duration_s) VALUES (81344, 'rWBN3MSNGXk', 'done', 30060)");
  await replaceSessionSpeechVideos(h.db, 81344, "rWBN3MSNGXk", [{ speechKey: speech!.speechKey, startS: 24436, endS: 24533, score: 0.99 }]);
  return speech!.speechKey;
}
/** The speech ± 20 s. */
const SPEECH_PART_MS = (24533 + 20 - (24436 - 20)) * 1000;

beforeAll(async () => {
  h = createHarness();
  for (const who of WHO) users[who] = await makeUser(who);
  for (const who of WHO) seeds[who] = await seedFor(users[who]);
  speechKey = await seedSpeech();
});

afterAll(async () => {
  setUserForTests(TEST_OWNER);
  const ids = WHO.map((w) => users[w].id);
  await sqlOf(h).query("delete from library_ask_messages where owner_id = any($1)", [ids]);
  await sqlOf(h).query("delete from sessions where owner_id = any($1)", [ids]);
  await sqlOf(h).query("delete from persons where created_by = any($1)", [ids]);
  await sqlOf(h).query("delete from credit_entries where user_id = any($1)", [ids]);
  await sqlOf(h).query("delete from users where email like $1", [`spend-%-${RUN}@example.com`]);
  await h.cleanup();
});

beforeEach(() => {
  h.send.mockReset().mockResolvedValue("job-id");
  vi.stubEnv("MONITOR_CLIP_ENABLED", "true");
});
afterEach(() => {
  vi.unstubAllEnvs();
  setUserForTests(TEST_OWNER);
});

/** The user's ledger set to exactly `usd` granted. */
async function setCredit(user: CurrentUser, usd: number): Promise<void> {
  await sqlOf(h).query("delete from credit_entries where user_id = $1", [user.id]);
  if (usd !== 0) await grantCredit(h.db, { userId: user.id, usd, by: "owner" });
}
const chargeCount = async (user: CurrentUser) =>
  Number((await sqlOf(h).query("select count(*)::int as n from credit_entries where user_id = $1 and kind = 'charge'", [user.id])).rows[0]!.n);

const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const json = (body: unknown, method = "POST") =>
  new Request("http://localhost/x", { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const upload = (query: string, body: BodyInit, headers: Record<string, string> = {}) =>
  putUpload(new Request(`http://localhost/api/sessions/upload?${query}`, {
    method: "PUT", body, headers, ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
  } as RequestInit));
const bytes = (n: number) => new Uint8Array(n).fill(7);

/** One row per paid route: a valid request, what it costs and its success status. */
type Row = { name: string; queue: string; ok: number; usd: () => number; run: (s: Seed) => Promise<Response> };
const ROWS: Row[] = [
  {
    name: "upload (goal set)", queue: QUEUES.start, ok: 200,
    usd: () => reservationUsd(120, { captions: true, goal: true }),
    run: () => upload(`filename=a.mp4&goal=${encodeURIComponent("3 clips on housing")}`, bytes(10)),
  },
  {
    name: "YouTube link", queue: QUEUES.start, ok: 200,
    usd: () => reservationUsd(120, { captions: true, goal: false }),
    run: () => postYoutube(json({ url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" })),
  },
  {
    name: "monitor speech clip", queue: QUEUES.start, ok: 200,
    usd: () => sessionEstimateUsd(SPEECH_PART_MS, { captions: true, goal: false }),
    run: () => postMonitorClip(new Request("http://localhost/api/monitor/clip", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ speechKey }) })),
  },
  { name: "re-analysis", queue: QUEUES.reanalyze, ok: 202, usd: () => estimateReanalysisUsd(100_000), run: (s) => postReanalyze(json({ profile: "interview" }), ctx(s.sessionId)) },
  { name: "Ask", queue: QUEUES.ask, ok: 202, usd: () => ASK_USD_PER_QUESTION, run: (s) => postAsk(json({ question: "Who spoke first?" }), ctx(s.sessionId)) },
  { name: "Ask across videos", queue: QUEUES.askLibrary, ok: 202, usd: () => LIBRARY_ASK_USD_PER_QUESTION, run: () => postLibrary(json({ question: "Who spoke about rent?" })) },
  { name: "subtitle translation", queue: QUEUES.prepareTrack, ok: 201, usd: () => estimateTranslationUsd(20_000, true), run: (s) => postTracks(json({ language: "de" }), ctx(s.clipId)) },
  { name: "briefing Read in", queue: QUEUES.translateBriefing, ok: 202, usd: () => BRIEFING_TRANSLATION_USD, run: (s) => postTranslation(json({ language: "de" }), ctx(s.analysisId)) },
  { name: "Find more", queue: QUEUES.findMore, ok: 202, usd: () => FIND_MORE_USD, run: (s) => postFindMore(json({ personId: s.personId }), ctx(s.sessionId)) },
  { name: "Ask card Approve (German drafts)", queue: QUEUES.askResume, ok: 200, usd: () => estimateTranslationUsd(20_000, true), run: (s) => postAskAction(json({ decision: "approve" }), ctx(s.actionId)) },
];

describe("spending matrix", () => {
  for (const row of ROWS) {
    describe(row.name, () => {
      it("pending: 403 'Your account is waiting for approval.', no job, no ledger entry", async () => {
        setUserForTests(users.pending);
        await setCredit(users.pending, 5);
        const res = await row.run(seeds.pending);
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error: "Your account is waiting for approval." });
        expect(h.send).not.toHaveBeenCalled();
        expect(await chargeCount(users.pending)).toBe(0);
        expect(await creditBalance(h.db, users.pending.id)).toBe(5);
      });

      it("suspended: 403 'Your account is paused.', no job, no ledger entry", async () => {
        setUserForTests(users.suspended);
        await setCredit(users.suspended, 5);
        const res = await row.run(seeds.suspended);
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual({ error: "Your account is paused." });
        expect(h.send).not.toHaveBeenCalled();
        expect(await chargeCount(users.suspended)).toBe(0);
      });

      it("approved with $0.00: 409 with the price, no job, no ledger entry", async () => {
        setUserForTests(users.broke);
        await setCredit(users.broke, 0);
        const res = await row.run(seeds.broke);
        expect(res.status).toBe(409);
        const cents = (Math.ceil(Math.round(row.usd() * 1e6) / 1e4) / 100).toFixed(2);
        expect(await res.json()).toEqual({ error: `Not enough credit: this costs about $${cents} and you have $0.00 left.` });
        expect(h.send).not.toHaveBeenCalled();
        expect(await chargeCount(users.broke)).toBe(0);
      });

      it("approved with $2: succeeds, sends the job and pays the estimate", async () => {
        setUserForTests(users.funded);
        await setCredit(users.funded, 2);
        const res = await row.run(seeds.funded);
        expect(res.status).toBe(row.ok);
        expect(h.send).toHaveBeenCalledTimes(1);
        expect(h.send.mock.calls[0]![0]).toBe(row.queue);
        expect(await chargeCount(users.funded)).toBe(1);
        expect(await creditBalance(h.db, users.funded.id)).toBeCloseTo(2 - row.usd(), 6);
      });

      it("admin with no credit: never refused, the charge is recorded", async () => {
        setUserForTests(users.admin);
        await setCredit(users.admin, 0);
        const res = await row.run(seeds.admin);
        expect(res.status).toBe(row.ok);
        expect(h.send).toHaveBeenCalledTimes(1);
        expect(await creditBalance(h.db, users.admin.id)).toBeCloseTo(-row.usd(), 6);
      });
    });
  }

  it("signed out: every paid route answers 401 'Please sign in.' itself (the monitor clip and upload skip middleware)", async () => {
    setUserForTests(null);
    for (const row of ROWS) {
      const res = await row.run(seeds.funded);
      expect(res.status, row.name).toBe(401);
      expect(await res.json()).toEqual({ error: "Please sign in." });
    }
    expect(h.send).not.toHaveBeenCalled();
  });

  it("the upload refusal reads exactly as the spec says (120 min, goal set)", async () => {
    setUserForTests(users.broke);
    await setCredit(users.broke, 0);
    const res = await ROWS[0]!.run(seeds.broke);
    expect(await res.json()).toEqual({ error: "Not enough credit: this costs about $0.71 and you have $0.00 left." });
  });
});

describe("free actions never touch the ledger", () => {
  it("subtitles in the video's own language: 201, no entry, even for a user with no credit", async () => {
    setUserForTests(users.broke);
    await setCredit(users.broke, 0);
    const res = await postTracks(json({ language: "en" }), ctx(seeds.broke.clipId));
    expect(res.status).toBe(201);
    expect(h.send).toHaveBeenCalledWith(QUEUES.prepareTrack, expect.anything(), expect.anything());
    expect(await chargeCount(users.broke)).toBe(0);
  });

  it("an Ask card that queues no draft (a clip proposal) and a Reject cost nothing", async () => {
    setUserForTests(users.broke);
    await setCredit(users.broke, 0);
    const { sessionId } = await seedReadySession(h.db, [[10_000, 30_000]], "interview", users.broke.id);
    for (const decision of ["approve", "reject"]) {
      const msg = await addAskMessage(h.db, { sessionId, ownerId: users.broke.id, role: "assistant", text: "", status: "running" });
      const action = await createToolApproval(h.db, msg.id, {
        step: 1,
        calls: [{ id: "c1", name: "propose_clip", args: { start: "00:00:10", end: "00:00:30", title: "Rent caps" }, summary: "Make a clip" }],
      });
      expect((await postAskAction(json({ decision }), ctx(action.id))).status).toBe(200);
    }
    expect(await chargeCount(users.broke)).toBe(0);
  });

  it("an edited package with no subtitles costs nothing; with another language it costs that language", async () => {
    setUserForTests(users.broke);
    await setCredit(users.broke, 0);
    const { sessionId } = await seedReadySession(h.db, [[10_000, 30_000]], "interview", users.broke.id);
    const card = async () => {
      const msg = await addAskMessage(h.db, { sessionId, ownerId: users.broke.id, role: "assistant", text: "", status: "running" });
      return createToolApproval(h.db, msg.id, {
        step: 1,
        calls: [{
          id: "c1", name: "make_clip_package", args: { clips: [{ start: "00:00:10", end: "00:00:30", title: "Rent" }], format: "9:16", subtitles: "de" },
          summary: "Make 1 clip", package: { clips: [{ startMs: 10_000, endMs: 30_000, title: "Rent" }], format: "9:16", subtitles: "de" },
        }],
      });
    };
    const edit = (subtitles: string | null) => ({ decision: "edit", edits: [{ id: "c1", args: { clips: [{ start: "00:00:10", end: "00:01:10", title: "Rent" }], format: "9:16", subtitles } }] });
    const free = await postAskAction(json(edit(null)), ctx((await card()).id));
    expect(free.status).toBe(200);
    const paid = await postAskAction(json(edit("fr")), ctx((await card()).id));
    expect(paid.status).toBe(409);
    expect(await paid.json()).toEqual({ error: "Not enough credit: this costs about $0.01 and you have $0.00 left." });
    expect(await chargeCount(users.broke)).toBe(0);

    await setCredit(users.broke, 1);
    expect((await postAskAction(json(edit("fr")), ctx((await card()).id))).status).toBe(200);
    expect(await creditBalance(h.db, users.broke.id)).toBeCloseTo(1 - estimateTranslationUsd(60_000, true), 6); // the edited 60 s clip
  });
});

describe("replace_clip cards are priced", () => {
  it("an out-of-credit Approve of a replace with a German draft: 409 with the price, no resume sent, no entry", async () => {
    setUserForTests(users.broke);
    await setCredit(users.broke, 0);
    const { sessionId } = await seedReadySession(h.db, [[10_000, 30_000]], "interview", users.broke.id);
    const clip = await createClip(h.db, { sessionId, ownerId: users.broke.id, startMs: 10_000, endMs: 30_000, actor: "user" });
    await createTrack(h.db, clip.id, "de");
    await createTrack(h.db, clip.id, "en"); // the video's own language: free
    const version = (await getClip(h.db, clip.id))!.editVersion; // adding languages bumps it
    const msg = await addAskMessage(h.db, { sessionId, ownerId: users.broke.id, role: "assistant", text: "", status: "running" });
    const action = await createToolApproval(h.db, msg.id, {
      step: 1,
      calls: [{
        id: "c1", name: "replace_clip", args: { clipId: clip.id, start: "00:00:40", end: "00:01:40", title: "Other" }, summary: "Replace clip 1",
        range: { startMs: 40_000, endMs: 100_000 }, clips: [{ id: clip.id, n: 1, version }],
      }],
    });
    const res = await postAskAction(json({ decision: "approve" }), ctx(action.id));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "Not enough credit: this costs about $0.01 and you have $0.00 left." });
    expect(h.send).not.toHaveBeenCalled();
    expect(await chargeCount(users.broke)).toBe(0);

    await setCredit(users.broke, 1);
    expect((await postAskAction(json({ decision: "approve" }), ctx(action.id))).status).toBe(200);
    // the new moment's 60 s, German only
    expect(await creditBalance(h.db, users.broke.id)).toBeCloseTo(1 - estimateTranslationUsd(60_000, true), 6);
  });
});

describe("refunds", () => {
  it("a failed send gives the charge back (Ask, Approve)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    setUserForTests(users.funded);
    await setCredit(users.funded, 2);
    h.send.mockRejectedValue(new Error("pg down"));
    expect((await postAsk(json({ question: "Who?" }), ctx(seeds.funded.sessionId))).status).toBe(503);
    expect((await postLibrary(json({ question: "Who?" }))).status).toBe(503);
    expect(await creditBalance(h.db, users.funded.id)).toBe(2);
    vi.mocked(console.error).mockRestore();
  });

  it("a request that starts nothing new (a second Find more while one runs, a translation already pending) gives it back", async () => {
    setUserForTests(users.funded);
    await setCredit(users.funded, 2);
    const s = await seedFor(users.funded);
    expect((await postFindMore(json({ personId: s.personId }), ctx(s.sessionId))).status).toBe(202);
    expect((await postFindMore(json({ personId: s.personId }), ctx(s.sessionId))).status).toBe(409);
    expect((await postTranslation(json({ language: "fr" }), ctx(s.analysisId))).status).toBe(202);
    expect((await postTranslation(json({ language: "fr" }), ctx(s.analysisId))).status).toBe(202); // pending: nothing sent
    expect(h.send).toHaveBeenCalledTimes(2);
    expect(await creditBalance(h.db, users.funded.id)).toBeCloseTo(2 - FIND_MORE_USD - BRIEFING_TRANSLATION_USD, 6);
  });

  it("a $0 charge that fails afterwards has nothing to give back (no refund attempted, nothing logged)", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await setCredit(users.funded, 2);
    const res = await withCharge(h.db, users.funded, { action: "reanalyze", usd: 0 }, async () => new Response(null, { status: 409 }));
    expect(res.status).toBe(409);
    expect(log).not.toHaveBeenCalled();
    expect(await creditBalance(h.db, users.funded.id)).toBe(2);
    log.mockRestore();
  });

  it("withCharge gives the charge back when the work throws, and rethrows", async () => {
    await setCredit(users.funded, 2);
    await expect(withCharge(h.db, users.funded, { action: "ask", usd: 0.5 }, async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(await creditBalance(h.db, users.funded.id)).toBe(2);
    expect(await chargeCount(users.funded)).toBe(1); // recorded, then refunded
  });
});

describe("new videos: limits and the disk guard", () => {
  it("at the processing limit: 409 for upload, YouTube and a monitor clip, no job, no entry", async () => {
    const one = { ...users.funded, maxConcurrent: 1 };
    setUserForTests(one);
    await setCredit(one, 2);
    const settle = () => sqlOf(h).query("update sessions set stage = 'failed' where owner_id = $1 and stage not in ('ready', 'failed')", [one.id]);
    await settle(); // the matrix's own new videos
    const busy = await createSession(h.db, { ownerId: one.id, title: "busy", source: "upload" });
    await updateSession(h.db, busy.id, { stage: "transcribing" });
    try {
      for (const row of ROWS.slice(0, 3)) {
        const res = await row.run(seeds.funded);
        expect(res.status).toBe(409);
        expect(await res.json()).toEqual({ error: "You already have a video processing. Start the next one when it's done." });
      }
      expect(h.send).not.toHaveBeenCalled();
      expect(await chargeCount(one)).toBe(0);
      // waiting for the journalist doesn't count
      await updateSession(h.db, busy.id, { stage: "awaiting_context" });
      expect((await ROWS[1]!.run(seeds.funded)).status).toBe(200);
    } finally {
      await settle();
    }
  });

  it("status comes first: a suspended user at the limit on a full disk is told the account is paused", async () => {
    setUserForTests({ ...users.suspended, maxConcurrent: 0 });
    vi.stubEnv("MIN_FREE_DISK_GB", "1000000000");
    for (const row of ROWS.slice(0, 3)) {
      const res = await row.run(seeds.suspended);
      expect(res.status, row.name).toBe(403);
      expect(await res.json()).toEqual({ error: "Your account is paused." });
    }
    expect(h.send).not.toHaveBeenCalled();
  });

  it("disk too full: 503 for upload, YouTube and a monitor clip, no job, no entry, nothing saved", async () => {
    setUserForTests(users.funded);
    await setCredit(users.funded, 2);
    vi.stubEnv("MIN_FREE_DISK_GB", "1000000000");
    const before = readdirSync(h.root).length;
    for (const row of ROWS.slice(0, 3)) {
      const res = await row.run(seeds.funded);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: "The server is full right now. Please try again later." });
    }
    expect(readdirSync(h.root).length).toBe(before);
    expect(h.send).not.toHaveBeenCalled();
    expect(await chargeCount(users.funded)).toBe(0);
  });
});
