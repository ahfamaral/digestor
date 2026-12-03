import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { unzipSync, strFromU8 } from "fflate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  approveTrack, burnSignature, createClip, createSession, createTrack, finishClipRender, finishTrackBurn, getClip, listTracks, setHumanAttribution, setTrackCues,
  updateClip, updateSession, type Db,
} from "@digestor/core/server";
import { OWNER_ID } from "@digestor/core";
import { createHarness, type Harness } from "@/test/harness";
import { seedReadySession } from "@/test/personalFixture";
import { GET } from "./route";

let h: Harness;
let sessionId: string;
let c1: string;
let c2: string;

/** Marks a clip's render done with its key, and optionally burns a track, through the same functions the worker uses. */
async function markRendered(db: Db, sessionId: string, clipId: string, burnedLanguages: string[] = []) {
  const clip = (await getClip(db, clipId))!;
  expect(await finishClipRender(db, clipId, clip, { renderKey: `${sessionId}/clips/${clipId}.mp4`, audioKey: `${sessionId}/clips/${clipId}.m4a` })).toBe("done");
  for (const tr of await listTracks(db, clipId))
    if (burnedLanguages.includes(tr.language))
      expect(await finishTrackBurn(db, tr.id, burnSignature(tr, clip), `${sessionId}/clips/${clipId}.${tr.language}.burned.mp4`)).toBe("done");
}

/** What lets a clip through the export checklist: warnings read, a credit line, its one voice marked "No name". */
async function clear(db: Db, sessionId: string, clipId: string) {
  await updateClip(db, clipId, { warningsAck: true, credit: "Parliament TV" }, "user");
  await setHumanAttribution(db, { sessionId, speakerId: "A", startMs: null, endMs: null, personId: null, ownerId: OWNER_ID });
}

const call = (id: string, choice?: string) =>
  GET(new Request(`http://localhost/api/sessions/${id}/download${choice ? `?choice=${choice}` : ""}`), { params: Promise.resolve({ id }) });
const unzip = async (res: Response) => unzipSync(new Uint8Array(await res.arrayBuffer()));

beforeAll(async () => {
  h = createHarness();
  const seeded = await seedReadySession(h.db, [[10_000, 30_000, "Straße über Käse"], [40_000, 50_000, "Привет"]]);
  sessionId = seeded.sessionId;
  const mk = async (i: number) => (await createClip(h.db, { sessionId, ownerId: "owner", momentId: seeded.moments[i]!.id, startMs: i * 40_000, endMs: i * 40_000 + 5000, actor: "user" })).id;
  c1 = await mk(0);
  c2 = await mk(1);
  const dir = path.join(h.root, sessionId, "clips");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${c1}.mp4`), "plain-1");
  writeFileSync(path.join(dir, `${c1}.m4a`), "audio-1");
  writeFileSync(path.join(dir, `${c1}.pt.burned.mp4`), "burned-1-pt");
  writeFileSync(path.join(dir, `${c1}.en.burned.mp4`), "burned-1-en");
  for (const lang of ["pt", "en"]) {
    const tr = (await createTrack(h.db, c1, lang))!;
    await setTrackCues(h.db, tr.id, [{ startMs: 0, endMs: 1500, original: "Hello", text: `Olá ${lang}`, missing: false }], "ready");
    expect(await approveTrack(h.db, tr.id)).toBe("ok");
  }
  await clear(h.db, sessionId, c1); // before the render: a credit change afterwards would make it stale
  await markRendered(h.db, sessionId, c1, ["pt", "en"]);
  // c2: nothing rendered
  const tr2 = (await createTrack(h.db, c2, "pt"))!;
  await setTrackCues(h.db, tr2.id, [{ startMs: 0, endMs: 1000, original: "a", text: "b", missing: false }], "ready");
});
afterAll(() => h.cleanup());

describe("GET /api/sessions/[id]/download", () => {
  it("plain: the made videos only, stored not compressed, RFC 5987 header", async () => {
    const res = await call(sessionId, "plain");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/zip");
    const cd = res.headers.get("Content-Disposition")!;
    expect(cd).toMatch(/^attachment; filename="[\x20-\x7e]+\.zip"; filename\*=UTF-8''/);
    const files = await unzip(res);
    expect(Object.keys(files)).toEqual(["01 Strasse uber Kase.mp4"]);
    expect(strFromU8(files["01 Strasse uber Kase.mp4"]!)).toBe("plain-1");
  });

  it("files: video plus SRT and VTT rendered from the cues", async () => {
    const files = await unzip(await call(sessionId, "files"));
    expect(Object.keys(files).sort()).toEqual([
      "01 Strasse uber Kase.en.srt", "01 Strasse uber Kase.en.vtt", "01 Strasse uber Kase.mp4", "01 Strasse uber Kase.pt.srt", "01 Strasse uber Kase.pt.vtt",
      "02 clip.pt.srt", "02 clip.pt.vtt",
    ]);
    expect(strFromU8(files["01 Strasse uber Kase.pt.srt"]!)).toBe("1\n00:00:00,000 --> 00:00:01,500\nOlá pt\n");
    expect(strFromU8(files["01 Strasse uber Kase.en.vtt"]!)).toContain("Olá en");
  });

  it("audio: each clip's .m4a only, in a zip named for audio", async () => {
    const res = await call(sessionId, "audio");
    expect(res.headers.get("Content-Disposition")).toContain("clips audio.zip");
    const files = await unzip(res);
    expect(Object.keys(files)).toEqual(["01 Strasse uber Kase.m4a"]);
    expect(strFromU8(files["01 Strasse uber Kase.m4a"]!)).toBe("audio-1");
  });

  it("burned: one file per language, named with the language", async () => {
    const files = await unzip(await call(sessionId, "burned"));
    expect(Object.keys(files).sort()).toEqual(["01 Strasse uber Kase.en.mp4", "01 Strasse uber Kase.pt.mp4"]);
    expect(strFromU8(files["01 Strasse uber Kase.pt.mp4"]!)).toBe("burned-1-pt");
  });

  it("a rendered clip that fails the export checklist (a clip package's render) is held back until it passes", async () => {
    const seeded = await seedReadySession(h.db, [[10_000, 30_000, "Package"]]);
    const sid = seeded.sessionId;
    const clip = await createClip(h.db, { sessionId: sid, ownerId: "owner", momentId: seeded.moments[0]!.id, startMs: 10_000, endMs: 30_000, actor: "ask" });
    await updateClip(h.db, clip.id, { credit: "Parliament TV" }, "ask"); // as the package sets it, before the render
    mkdirSync(path.join(h.root, sid, "clips"), { recursive: true });
    writeFileSync(path.join(h.root, sid, "clips", `${clip.id}.mp4`), "package-plain");
    await markRendered(h.db, sid, clip.id);
    const check = (choice: string) =>
      GET(new Request(`http://localhost/api/sessions/${sid}/download?choice=${choice}&check=1`), { params: Promise.resolve({ id: sid }) });
    // Checks never ran and the voice isn't confirmed: nothing to download.
    expect((await call(sid, "plain")).status).toBe(409);
    expect((await check("plain")).status).toBe(409);
    expect((await check("files")).status).toBe(409);
    await clear(h.db, sid, clip.id);
    expect(await (await check("plain")).json()).toEqual({ files: 1 });
    expect(Object.keys(await unzip(await call(sid, "plain")))).toEqual(["01 Package.mp4"]);
  });

  it("a clip whose only file is missing on disk gives 409, not a broken zip", async () => {
    const s = await createSession(h.db, { ownerId: "owner", title: "Gone", source: "upload" });
    await updateSession(h.db, s.id, { stage: "ready", language: "en", durationMs: 10_000 });
    const clip = await createClip(h.db, { sessionId: s.id, ownerId: "owner", startMs: 0, endMs: 5000, actor: "user" });
    await markRendered(h.db, s.id, clip.id);
    expect((await call(s.id, "plain")).status).toBe(409);
  });

  it("409 when the zip would be empty, 404 unknown session, 400 bad choice", async () => {
    const s = await createSession(h.db, { ownerId: "owner", title: "Empty", source: "upload" });
    const none = await call(s.id, "plain");
    expect(none.status).toBe(409);
    expect((await none.json()).error).toBe("Nothing to download yet.");
    expect((await call(sessionId, "burned")).status).toBe(200);
    expect((await call("22222222-2222-4222-8222-222222222222", "plain")).status).toBe(404);
    expect((await call("not-a-uuid", "plain")).status).toBe(404);
    expect((await call(sessionId, "nope")).status).toBe(400);
    expect((await call(sessionId)).status).toBe(400);
  });

  it("check=1 runs the same checks without streaming: file count, 409, 404, 400", async () => {
    const ok = await GET(new Request(`http://localhost/x?choice=files&check=1`), { params: Promise.resolve({ id: sessionId }) });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("Content-Type")).toContain("application/json");
    expect(await ok.json()).toEqual({ files: 7 });
    const s = await createSession(h.db, { ownerId: "owner", title: "Empty check", source: "upload" });
    const empty = await GET(new Request(`http://localhost/x?choice=plain&check=1`), { params: Promise.resolve({ id: s.id }) });
    expect(empty.status).toBe(409);
    expect((await empty.json()).error).toBe("Nothing to download yet.");
    const gone = await GET(new Request(`http://localhost/x?choice=plain&check=1`), { params: Promise.resolve({ id: "22222222-2222-4222-8222-222222222222" }) });
    expect(gone.status).toBe(404);
    const bad = await GET(new Request(`http://localhost/x?choice=nope&check=1`), { params: Promise.resolve({ id: sessionId }) });
    expect(bad.status).toBe(400);
  });

  it("still serves what is stored after the video was removed (R30)", async () => {
    const s = await createSession(h.db, { ownerId: "owner", title: "Old", source: "upload" });
    await updateSession(h.db, s.id, { stage: "ready", language: "en", durationMs: 10_000, videoDeletedAt: new Date() });
    const clip = await createClip(h.db, { sessionId: s.id, ownerId: "owner", startMs: 0, endMs: 5000, actor: "user" });
    mkdirSync(path.join(h.root, s.id, "clips"), { recursive: true });
    writeFileSync(path.join(h.root, s.id, "clips", `${clip.id}.mp4`), "kept");
    await clear(h.db, s.id, clip.id);
    await markRendered(h.db, s.id, clip.id);
    const files = await unzip(await call(s.id, "plain"));
    expect(strFromU8(Object.values(files)[0]!)).toBe("kept");
  });

  it("skips a track whose language code isn't a plain code instead of failing with a 500", async () => {
    const s = await createSession(h.db, { ownerId: "owner", title: "Odd language", source: "upload" });
    await updateSession(h.db, s.id, { stage: "ready", language: "en", durationMs: 10_000 });
    const clip = await createClip(h.db, { sessionId: s.id, ownerId: "owner", startMs: 0, endMs: 5000, actor: "user" });
    mkdirSync(path.join(h.root, s.id, "clips"), { recursive: true });
    writeFileSync(path.join(h.root, s.id, "clips", `${clip.id}.mp4`), "plain");
    const tr = (await createTrack(h.db, clip.id, "../x"))!;
    await setTrackCues(h.db, tr.id, [{ startMs: 0, endMs: 1000, original: "a", text: "b", missing: false }], "ready");
    expect(await approveTrack(h.db, tr.id)).toBe("ok");
    await clear(h.db, s.id, clip.id);
    await markRendered(h.db, s.id, clip.id, ["../x"]);
    const res = await call(s.id, "burned");
    expect(res.status).toBe(409);
    const files = await unzip(await call(s.id, "files"));
    expect(Object.keys(files)).toEqual([`01 clip.mp4`]);
  });
});
