import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  addAskMessage, addLibraryQuestion, addProblemReport, createAskAction, createClip, createCustomPerson, createTrack, createUser, setSelection,
  setTrackCues, setUserStatus, updateSession, type User,
} from "@digestor/core/server";
import { setUserForTests, TEST_OWNER, type CurrentUser } from "@/lib/currentUser";
import { createHarness, type Harness } from "@/test/harness";
import { seedReadySession } from "@/test/personalFixture";
import { GET as getTranslation, POST as postTranslation } from "./analyses/[id]/translations/route";
import { POST as postAskAction } from "./ask-actions/[id]/route";
import { GET as getChecks, POST as postChecks } from "./clips/[id]/checks/route";
import { PATCH as patchClip } from "./clips/[id]/route";
import { GET as getTracks, POST as postTracks } from "./clips/[id]/tracks/route";
import { POST as postUndo } from "./clips/[id]/undo/route";
import { POST as postMerge } from "./clips/merge/route";
import { GET as getFile } from "./files/[id]/[...file]/route";
import { GET as getLibrary } from "./library-ask/route";
import { PUT as putSelection } from "./moments/[id]/selection/route";
import { GET as getPersons } from "./persons/route";
import { GET as getReports, POST as postReport } from "./reports/route";
import { POST as postArchive } from "./sessions/[id]/ask/archive/route";
import { GET as getAsk, POST as postAsk } from "./sessions/[id]/ask/route";
import { POST as postConfirm } from "./sessions/[id]/clips/route";
import { POST as postContext } from "./sessions/[id]/context/route";
import { GET as getDownload } from "./sessions/[id]/download/route";
import { GET as getEvents } from "./sessions/[id]/events/route";
import { POST as postExport } from "./sessions/[id]/export/route";
import { GET as getFindMore, POST as postFindMore } from "./sessions/[id]/find-more/route";
import { POST as postNames } from "./sessions/[id]/names/route";
import { POST as postReanalyze } from "./sessions/[id]/reanalyze/route";
import { GET as getRecord, POST as postRecord } from "./sessions/[id]/record/route";
import { GET as getSelections } from "./sessions/[id]/selections/route";
import { DELETE as deleteTrack, PATCH as patchTrack } from "./tracks/[id]/route";

/**
 * The isolation matrix: user B (approved) reaches none of user A's data by id. Private: every read and every write
 * answers 404 and sends no job. Public (a demo session): B reads the session, its events and the preview copy, never
 * writes, never downloads clip files, the zip or SRT/VTT. Signed out: 401 everywhere. A reaches all of it, with the
 * exact status each route gives the owner.
 */

let h: Harness;
const RUN = Date.now();
const sqlOf = (x: Harness) => (x.db as unknown as { $client: { query(q: string, v: unknown[]): Promise<{ rows: unknown[] }> } }).$client;
const asCurrent = (u: User): CurrentUser => ({
  id: u.id, email: u.email, role: u.role, status: u.status, maxVideoMinutes: u.maxVideoMinutes, maxUploadMb: u.maxUploadMb, maxConcurrent: u.maxConcurrent,
});

let A: CurrentUser;
let B: CurrentUser;
const seed = {} as {
  sessionId: string; analysisId: string; momentId: string; clipId: string; clip2Id: string; trackId: string; actionId: string;
  libraryText: string; personName: string; personId: string; reportNote: string; bSessionId: string;
};

async function makeUser(name: string): Promise<CurrentUser> {
  const u = await createUser(h.db, { email: `iso-${name}-${RUN}@example.com`, password: "correct horse battery" });
  await setUserStatus(h.db, u!.id, "approved", "owner");
  return asCurrent({ ...u!, status: "approved" });
}

beforeAll(async () => {
  h = createHarness();
  A = await makeUser("a");
  B = await makeUser("b");

  const s = await seedReadySession(h.db, [[10_000, 30_000], [30_000, 50_000]], "interview", A.id);
  const [m1, m2] = s.moments;
  const clip = await createClip(h.db, { sessionId: s.sessionId, ownerId: A.id, momentId: m1!.id, startMs: m1!.startMs, endMs: m1!.endMs, actor: "user" });
  const clip2 = await createClip(h.db, { sessionId: s.sessionId, ownerId: A.id, momentId: m2!.id, startMs: m2!.startMs, endMs: m2!.endMs, actor: "user" });
  const track = await createTrack(h.db, clip.id, "en");
  await setTrackCues(h.db, track!.id, [{ startMs: 0, endMs: 1500, original: "Hello", text: "Hello", missing: false }], "ready", { startMs: clip.startMs, endMs: clip.endMs });
  await setSelection(h.db, A.id, m1!.id, "approved");
  const answer = await addAskMessage(h.db, { sessionId: s.sessionId, ownerId: A.id, role: "assistant", text: "Approve these?" });
  const action = await createAskAction(h.db, { messageId: answer.id, kind: "bulk_selection", payload: { momentIds: [m2!.id], status: "approved" } });
  const libraryText = `What did A ask ${RUN}?`;
  await addLibraryQuestion(h.db, A.id, libraryText);
  const personName = `Zelda Isolada ${RUN}`;
  const person = await createCustomPerson(h.db, { displayName: personName, createdBy: A.id });
  const reportNote = `A's report ${RUN}`;
  await addProblemReport(h.db, { ownerId: A.id, sessionId: s.sessionId, targetKind: "moment", targetId: m1!.id, note: reportNote });

  const dir = path.join(h.root, s.sessionId);
  mkdirSync(path.join(dir, "clips"), { recursive: true });
  mkdirSync(path.join(dir, "thumbs"), { recursive: true });
  writeFileSync(path.join(dir, "proxy.mp4"), "proxy");
  writeFileSync(path.join(dir, "thumbs", `${m1!.id}.jpg`), "jpg");
  writeFileSync(path.join(dir, "clips", `${clip.id}.mp4`), "mp4");
  await updateSession(h.db, s.sessionId, { proxyKey: `${s.sessionId}/proxy.mp4` });

  const bSession = await seedReadySession(h.db, undefined, "interview", B.id);
  Object.assign(seed, {
    sessionId: s.sessionId, analysisId: s.analysisId, momentId: m1!.id, clipId: clip.id, clip2Id: clip2.id, trackId: track!.id, actionId: action.id,
    libraryText, personName, personId: person.id, reportNote, bSessionId: bSession.sessionId,
  });
});

afterAll(async () => {
  setUserForTests(TEST_OWNER);
  await sqlOf(h).query("delete from library_ask_messages where owner_id = any($1)", [[A.id, B.id]]);
  await sqlOf(h).query("delete from sessions where owner_id = any($1)", [[A.id, B.id]]); // their attributions and reports go too
  await sqlOf(h).query("delete from persons where created_by = any($1)", [[A.id, B.id]]);
  await sqlOf(h).query("delete from users where email like $1", [`iso-%-${RUN}@example.com`]);
  await h.cleanup();
});

beforeEach(() => {
  h.send.mockReset().mockResolvedValue("job-id");
});

const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const get = (url = "http://localhost/x") => new Request(url);
const send = (method: string, body?: unknown) =>
  new Request("http://localhost/x", { method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
/** `rel` may end in a query (`proxy.mp4?download=1`); the catch-all segments never carry it. */
const file = (sessionId: string, rel: string) =>
  getFile(new Request(`http://localhost/api/files/${sessionId}/${rel}`), {
    params: Promise.resolve({ id: sessionId, file: rel.split("?")[0]!.split("/") }),
  });

type Call = { name: string; run: () => Promise<Response> };

/**
 * Every read of A's data by id. `publicRead`: B may read it once the session is public. `own`: the exact status A gets
 * (translations: none made yet, answered with its own 404 copy, never "not found").
 */
const reads = (): (Call & { publicRead: boolean; own: number })[] => [
  { name: "GET translations", publicRead: true, own: 404, run: () => getTranslation(get("http://localhost/x?language=pt"), ctx(seed.analysisId)) },
  { name: "GET clip checks", publicRead: true, own: 200, run: () => getChecks(get(), ctx(seed.clipId)) },
  { name: "GET clip tracks", publicRead: true, own: 200, run: () => getTracks(get(), ctx(seed.clipId)) },
  { name: "GET proxy file", publicRead: true, own: 200, run: () => file(seed.sessionId, "proxy.mp4") },
  { name: "GET proxy file as a download", publicRead: false, own: 200, run: () => file(seed.sessionId, "proxy.mp4?download=1") },
  { name: "GET thumb file", publicRead: true, own: 200, run: () => file(seed.sessionId, `thumbs/${seed.momentId}.jpg`) },
  { name: "GET clip file", publicRead: false, own: 200, run: () => file(seed.sessionId, `clips/${seed.clipId}.mp4`) },
  { name: "GET track SRT", publicRead: false, own: 200, run: () => file(seed.sessionId, `clips/${seed.clipId}.en.srt`) },
  { name: "GET Ask conversation", publicRead: false, own: 200, run: () => getAsk(get(), ctx(seed.sessionId)) },
  { name: "GET download", publicRead: false, own: 200, run: () => getDownload(get("http://localhost/x?choice=files&check=1"), ctx(seed.sessionId)) },
  { name: "GET events", publicRead: true, own: 200, run: () => getEvents(get(), ctx(seed.sessionId)) },
  { name: "GET find-more", publicRead: true, own: 200, run: () => getFindMore(get(`http://localhost/x?personId=${seed.personId}`), ctx(seed.sessionId)) },
  { name: "GET record", publicRead: true, own: 200, run: () => getRecord(get(), ctx(seed.sessionId)) },
  { name: "GET selections", publicRead: true, own: 200, run: () => getSelections(get(), ctx(seed.sessionId)) },
];

/**
 * Every write to A's data by id (bodies are valid, so only ownership can refuse them). `own`: the exact status A gets,
 * in this order (A has no credit, so paid actions answer 409; the track is deleted last).
 */
const writes = (): (Call & { own: number })[] => [
  { name: "POST translations", own: 409, run: () => postTranslation(send("POST", { language: "pt" }), ctx(seed.analysisId)) },
  { name: "POST ask-actions", own: 200, run: () => postAskAction(send("POST", { decision: "confirm" }), ctx(seed.actionId)) },
  { name: "PATCH clip", own: 200, run: () => patchClip(send("PATCH", { format: "9:16" }), ctx(seed.clipId)) },
  { name: "POST clip checks", own: 200, run: () => postChecks(send("POST"), ctx(seed.clipId)) },
  { name: "POST clip tracks", own: 409, run: () => postTracks(send("POST", { language: "de" }), ctx(seed.clipId)) },
  { name: "POST clip undo", own: 200, run: () => postUndo(send("POST"), ctx(seed.clipId)) },
  { name: "POST clips merge", own: 200, run: () => postMerge(send("POST", { clipIds: [seed.clipId, seed.clip2Id] })) },
  { name: "PUT moment selection", own: 200, run: () => putSelection(send("PUT", { status: "rejected" }), ctx(seed.momentId)) },
  { name: "POST report", own: 201, run: () => postReport(send("POST", { sessionId: seed.sessionId, targetKind: "moment", targetId: seed.momentId })) },
  { name: "POST Ask question", own: 409, run: () => postAsk(send("POST", { question: "What happened?" }), ctx(seed.sessionId)) },
  { name: "POST Ask archive", own: 200, run: () => postArchive(send("POST"), ctx(seed.sessionId)) },
  { name: "POST confirm clips", own: 200, run: () => postConfirm(send("POST", { momentIds: [seed.momentId] }), ctx(seed.sessionId)) },
  { name: "POST context", own: 409, run: () => postContext(send("POST", { action: "skip" }), ctx(seed.sessionId)) },
  { name: "POST export", own: 400, run: () => postExport(send("POST", { clipIds: [seed.clipId] }), ctx(seed.sessionId)) },
  // The person is A's but isn't named in this video: the route's own 404 copy, not "not found".
  { name: "POST find-more", own: 404, run: () => postFindMore(send("POST", { personId: seed.personId }), ctx(seed.sessionId)) },
  { name: "POST names", own: 200, run: () => postNames(send("POST", { action: "anonymous", speakerId: "A" }), ctx(seed.sessionId)) },
  { name: "POST reanalyze", own: 409, run: () => postReanalyze(send("POST", { profile: "interview" }), ctx(seed.sessionId)) },
  { name: "POST record", own: 202, run: () => postRecord(send("POST", { ref: "2026-10-21" }), ctx(seed.sessionId)) },
  { name: "PATCH track", own: 409, run: () => patchTrack(send("PATCH", { approve: true }), ctx(seed.trackId)) },
  { name: "DELETE track", own: 204, run: () => deleteTrack(send("DELETE"), ctx(seed.trackId)) },
];

async function statusOf(res: Response): Promise<{ status: number; error: string | null }> {
  const type = res.headers.get("content-type") ?? "";
  if (type.includes("application/json")) {
    const body = (await res.json()) as { error?: string } | null;
    return { status: res.status, error: body?.error ?? null };
  }
  await res.body?.cancel();
  return { status: res.status, error: null };
}

/** The route's own "… not found." (or the files route's "Not found.") copy, never a different refusal. */
const NOT_FOUND = /not found\.$/i;

async function setPublic(isPublic: boolean) {
  await updateSession(h.db, seed.sessionId, { isPublic });
}

describe("user B on user A's private session", () => {
  beforeAll(async () => {
    await setPublic(false);
    setUserForTests(B);
  });

  it("every read answers 404", async () => {
    for (const c of reads()) {
      const r = await statusOf(await c.run());
      expect({ name: c.name, ...r }).toEqual({ name: c.name, status: 404, error: expect.stringMatching(NOT_FOUND) });
    }
  });

  it("every write answers 404 and sends no job", async () => {
    for (const c of writes()) {
      const r = await statusOf(await c.run());
      expect({ name: c.name, ...r }).toEqual({ name: c.name, status: 404, error: expect.stringMatching(NOT_FOUND) });
    }
    expect(h.send).not.toHaveBeenCalled();
  });

  it("lists none of A's library answers, custom persons or reports", async () => {
    const library = (await (await getLibrary(get())).json()) as { messages: { text: string }[] };
    expect(library.messages.map((m) => m.text)).not.toContain(seed.libraryText);
    const persons = (await (await getPersons(get(`http://localhost/api/persons?q=${encodeURIComponent(seed.personName)}`))).json()) as { persons: unknown[] };
    expect(persons.persons).toEqual([]);
    const reports = (await (await getReports(get())).json()) as { reports: { note: string }[] };
    expect(reports.reports.map((r) => r.note)).not.toContain(seed.reportNote);
  });

  it("can't name a voice in their own video with A's custom person", async () => {
    const res = await postNames(send("POST", { action: "assign", speakerId: "A", personId: seed.personId }), ctx(seed.bSessionId));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Person not found." });
  });
});

describe("user B on user A's public (demo) session", () => {
  beforeAll(async () => {
    await setPublic(true);
    setUserForTests(B);
  });
  afterAll(() => setPublic(false));

  it("reads the session, its events and the preview copy, but never A's downloads or Ask thread", async () => {
    for (const c of reads()) {
      const r = await statusOf(await c.run());
      // A public read answers exactly as it does for A (translations: none made yet, its own 404 copy).
      if (c.publicRead) {
        expect({ name: c.name, status: r.status }).toEqual({ name: c.name, status: c.own });
        expect({ name: c.name, error: r.error }).not.toEqual({ name: c.name, error: expect.stringMatching(NOT_FOUND) });
      } else expect({ name: c.name, ...r }).toEqual({ name: c.name, status: 404, error: expect.stringMatching(NOT_FOUND) });
    }
    // The demo shows the owner's layer: A's selections, read only.
    expect(await (await getSelections(get(), ctx(seed.sessionId))).json()).toEqual({ selections: { [seed.momentId]: "approved" } });
    expect(h.send).not.toHaveBeenCalled(); // reading the checks never queues one for a viewer
  });

  it("every write still answers 404 and sends no job", async () => {
    for (const c of writes()) {
      const r = await statusOf(await c.run());
      expect({ name: c.name, ...r }).toEqual({ name: c.name, status: 404, error: expect.stringMatching(NOT_FOUND) });
    }
    expect(h.send).not.toHaveBeenCalled();
  });
});

describe("signed out", () => {
  beforeAll(async () => {
    await setPublic(true); // even a demo session needs an account
    setUserForTests(null);
  });
  afterAll(() => setPublic(false));

  it("every read, write and list answers 401 \"Please sign in.\" and sends no job", async () => {
    const lists: Call[] = [
      { name: "GET library-ask", run: () => getLibrary(get()) },
      { name: "GET persons", run: () => getPersons(get("http://localhost/api/persons?q=Zelda")) },
      { name: "GET reports", run: () => getReports(get()) },
    ];
    for (const c of [...reads(), ...writes(), ...lists]) {
      const r = await statusOf(await c.run());
      expect({ name: c.name, ...r }).toEqual({ name: c.name, status: 401, error: "Please sign in." });
    }
    expect(h.send).not.toHaveBeenCalled();
  });
});

describe("user A on their own session", () => {
  beforeAll(async () => {
    await setPublic(false);
    setUserForTests(A);
  });

  it("reaches every read", async () => {
    for (const c of reads()) {
      const r = await statusOf(await c.run());
      expect({ name: c.name, status: r.status }).toEqual({ name: c.name, status: c.own });
      expect({ name: c.name, error: r.error }).not.toEqual({ name: c.name, error: expect.stringMatching(NOT_FOUND) });
    }
    expect((await statusOf(await file(seed.sessionId, `clips/${seed.clipId}.mp4`))).status).toBe(200);
    expect((await statusOf(await file(seed.sessionId, `clips/${seed.clipId}.en.srt`))).status).toBe(200);
  });

  it("lists their own library answers, custom persons and reports", async () => {
    const library = (await (await getLibrary(get())).json()) as { messages: { text: string }[] };
    expect(library.messages.map((m) => m.text)).toContain(seed.libraryText);
    const persons = (await (await getPersons(get(`http://localhost/api/persons?q=${encodeURIComponent(seed.personName)}`))).json()) as { persons: { id: string }[] };
    expect(persons.persons.map((p) => p.id)).toEqual([seed.personId]);
    const reports = (await (await getReports(get())).json()) as { reports: { note: string }[] };
    expect(reports.reports.map((r) => r.note)).toEqual([seed.reportNote]);
  });

  it("reaches every write (none answers not found)", async () => {
    for (const c of writes()) {
      const r = await statusOf(await c.run());
      expect({ name: c.name, status: r.status }).toEqual({ name: c.name, status: c.own });
      expect({ name: c.name, error: r.error }).not.toEqual({ name: c.name, error: expect.stringMatching(NOT_FOUND) });
    }
  });

  it("names a voice with their own custom person", async () => {
    const res = await postNames(send("POST", { action: "assign", speakerId: "B", personId: seed.personId }), ctx(seed.sessionId));
    expect(res.status).toBe(200);
  });
});

describe("the admin", () => {
  it("gets no extra access to A's private session, but sees every report", async () => {
    setUserForTests(TEST_OWNER);
    await setPublic(false);
    expect((await getSelections(get(), ctx(seed.sessionId))).status).toBe(404);
    const reports = (await (await getReports(get())).json()) as { reports: { note: string }[] };
    expect(reports.reports.map((r) => r.note)).toContain(seed.reportNote);
  });
});
