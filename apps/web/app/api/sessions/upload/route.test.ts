import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AUDIO_ONLY_WARNING, JOB_OPTIONS, QUEUES, UPLOAD_UNSUPPORTED } from "@digestor/core";
import { createUser, creditBalance, getSession, grantCredit, sessions, setUserStatus } from "@digestor/core/server";
import { setUserForTests, type CurrentUser } from "@/lib/currentUser";
import { createHarness, TEST_UPLOADER, type Harness } from "@/test/harness";
import { t } from "@/lib/i18n";
import { PUT } from "./route";

let h: Harness;
const UPLOADER = TEST_UPLOADER;
const RUN = Date.now();
const sqlOf = (x: Harness) => (x.db as unknown as { $client: { query(q: string, v?: unknown[]): Promise<unknown> } }).$client;
beforeAll(() => {
  h = createHarness();
  setUserForTests(UPLOADER);
});
afterAll(async () => {
  await sqlOf(h).query("delete from sessions where owner_id in (select id from users where email like $1)", [`upload-%-${RUN}@example.com`]);
  await sqlOf(h).query("delete from credit_entries where user_id in (select id from users where email like $1)", [`upload-%-${RUN}@example.com`]);
  await sqlOf(h).query("delete from users where email like $1", [`upload-%-${RUN}@example.com`]);
  await h.cleanup();
});
afterEach(() => {
  h.send.mockClear();
  setUserForTests(UPLOADER);
  delete process.env.MAX_UPLOAD_GB;
});

function upload(query: string, body: BodyInit | null, headers: Record<string, string> = {}) {
  return PUT(
    new Request(`http://localhost/api/sessions/upload?${query}`, {
      method: "PUT",
      body,
      headers,
      ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
    } as RequestInit),
  );
}

const bytes = (n: number) => new Uint8Array(n).fill(7);
/** 4 KB streamed without a Content-Length. */
const tooBig = () =>
  new ReadableStream<Uint8Array>({
    start(c) {
      for (let i = 0; i < 4; i++) c.enqueue(bytes(1000));
      c.close();
    },
  });

describe("PUT /api/sessions/upload", () => {
  it("rejects unsupported upload type", async () => {
    const res = await upload("filename=x.exe", bytes(10));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: UPLOAD_UNSUPPORTED });
    expect(h.send).not.toHaveBeenCalled();
  });

  it("rejects a missing filename and a missing body", async () => {
    expect((await upload("", bytes(10))).status).toBe(400);
    const res = await upload("filename=a.mp4", null);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "No file was uploaded." });
  });

  it("upload stores original and enqueues start", async () => {
    const res = await upload(`filename=${encodeURIComponent("My Talk.final.MOV")}&hint=${encodeURIComponent("A panel on housing")}`, bytes(1234));
    expect(res.status).toBe(200);
    const { sessionId } = (await res.json()) as { sessionId: string };

    const file = path.join(h.root, sessionId, "original.mov");
    expect(readFileSync(file).length).toBe(1234);

    const s = await getSession(h.db, sessionId);
    expect(s).toMatchObject({
      title: "My Talk.final",
      source: "upload",
      stage: "uploaded",
      originalKey: `${sessionId}/original.mov`,
      hint: "A panel on housing",
    });
    expect(h.send).toHaveBeenCalledWith(QUEUES.start, { sessionId }, { ...JOB_OPTIONS, singletonKey: sessionId });
  });

  it("stores the goal apart from the hint", async () => {
    const res = await upload(`filename=a.mp4&goal=${encodeURIComponent("3 clips on housing")}&hint=${encodeURIComponent("A panel")}`, bytes(10));
    const s = await getSession(h.db, ((await res.json()) as { sessionId: string }).sessionId);
    expect(s).toMatchObject({ goal: "3 clips on housing", hint: "A panel" });
  });

  it("an empty goal stores null", async () => {
    const res = await upload("filename=a.mp4", bytes(10));
    expect((await getSession(h.db, ((await res.json()) as { sessionId: string }).sessionId))?.goal).toBeNull();
  });

  it("a goal over 500 characters is a friendly 400 and creates no session", async () => {
    const res = await upload(`filename=a.mp4&goal=${"x".repeat(501)}`, bytes(10));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: t("upload.goalTooLong") });
    expect(h.send).not.toHaveBeenCalled();
  });

  it("audio upload needs the acknowledgement", async () => {
    for (const ext of ["mp3", "m4a", "wav"]) {
      for (const query of [`filename=a.${ext}`, `filename=a.${ext}&audioOnlyAck=0`]) {
        const res = await upload(query, bytes(10));
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: "This file has no video. Clips will show a waveform instead of a picture." });
      }
    }
    expect(AUDIO_ONLY_WARNING).toBe("This file has no video. Clips will show a waveform instead of a picture.");
    expect(h.send).not.toHaveBeenCalled();

    const ok = await upload("filename=Radio.MP3&audioOnlyAck=1", bytes(50));
    expect(ok.status).toBe(200);
    const { sessionId } = (await ok.json()) as { sessionId: string };
    expect(readFileSync(path.join(h.root, sessionId, "original.mp3")).length).toBe(50);
    expect(await getSession(h.db, sessionId)).toMatchObject({ title: "Radio", audioOnlyAck: true, originalKey: `${sessionId}/original.mp3` });
    expect(h.send).toHaveBeenCalledWith(QUEUES.start, { sessionId }, { ...JOB_OPTIONS, singletonKey: sessionId });
  });

  it("a video upload leaves audioOnlyAck off, and the acknowledgement is not needed", async () => {
    const res = await upload("filename=a.mp4&audioOnlyAck=1", bytes(10));
    const { sessionId } = (await res.json()) as { sessionId: string };
    expect((await getSession(h.db, sessionId))?.audioOnlyAck).toBe(false);
  });

  it("rejects uploads over the user's size limit, named in the sentence", async () => {
    setUserForTests({ ...UPLOADER, maxUploadMb: 0.001 }); // ~1 KB
    const res = await upload("filename=a.mp4", bytes(10), { "Content-Length": "5000" });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "This file is larger than your 0.001 MB limit." });
    expect(h.send).not.toHaveBeenCalled();
  });

  it("the limit is the user's (2 GB by default), never above MAX_UPLOAD_GB", async () => {
    setUserForTests({ ...UPLOADER, maxUploadMb: 2048 });
    const big = { "Content-Length": String(3 * 1024 ** 3) };
    expect(await (await upload("filename=a.mp4", bytes(10), big)).json()).toEqual({ error: "This file is larger than your 2 GB limit." });
    process.env.MAX_UPLOAD_GB = "1";
    expect(await (await upload("filename=a.mp4", bytes(10), big)).json()).toEqual({ error: "This file is larger than your 1 GB limit." });
    expect(h.send).not.toHaveBeenCalled();
  });

  it("caps streamed bodies without a Content-Length and leaves nothing behind", async () => {
    setUserForTests({ ...UPLOADER, maxUploadMb: 0.001 });
    const before = readdirSync(h.root).length;
    const res = await upload("filename=a.webm", tooBig());
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "This file is larger than your 0.001 MB limit." });
    expect(readdirSync(h.root).length).toBe(before);
    expect(h.send).not.toHaveBeenCalled();
  });

  describe("the reservation", () => {
    /** An approved user with $2. */
    async function funded(name: string): Promise<CurrentUser> {
      const u = (await createUser(h.db, { email: `upload-${name}-${RUN}@example.com`, password: "correct horse battery" }))!;
      await setUserStatus(h.db, u.id, "approved", "owner");
      await grantCredit(h.db, { userId: u.id, usd: 2, by: "owner" });
      const user: CurrentUser = { id: u.id, email: u.email, role: "user", status: "approved", maxVideoMinutes: 120, maxUploadMb: 2048, maxConcurrent: 1 };
      setUserForTests(user);
      return user;
    }

    it("a started upload holds the user's longest video (120 min, no goal: $0.70)", async () => {
      const user = await funded("ok");
      const res = await upload("filename=a.mp4", bytes(10));
      expect(res.status).toBe(200);
      expect(await creditBalance(h.db, user.id)).toBeCloseTo(1.3, 6);
    });

    it("is given back when the stream is too large: balance back to $2, folder removed", async () => {
      const user = await funded("big");
      setUserForTests({ ...user, maxUploadMb: 0.001 });
      const before = readdirSync(h.root).length;
      const res = await upload("filename=a.mp4", tooBig());
      expect(res.status).toBe(413);
      expect(await creditBalance(h.db, user.id)).toBe(2);
      expect(readdirSync(h.root).length).toBe(before);
    });

    it("is given back when the start job can't be sent: balance back to $2, no row, no folder", async () => {
      const user = await funded("send");
      const before = readdirSync(h.root).length;
      h.send.mockRejectedValueOnce(new Error("pg-boss down"));
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const res = await upload("filename=a.mp4", bytes(10));
      log.mockRestore();
      expect(res.status).toBe(503);
      expect(await creditBalance(h.db, user.id)).toBe(2);
      expect(readdirSync(h.root).length).toBe(before);
      expect((await h.db.select().from(sessions)).filter((r) => r.ownerId === user.id)).toEqual([]);
    });

    it("two overlapping uploads at a limit of 1: the second is refused while the first still streams; one charge", async () => {
      const user = await funded("overlap");
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let streaming!: () => void;
      const started = new Promise<void>((r) => (streaming = r));
      const slow = new ReadableStream<Uint8Array>({
        async start(c) {
          c.enqueue(bytes(100));
          streaming();
          await gate;
          c.enqueue(bytes(100));
          c.close();
        },
      });
      const first = upload("filename=a.mp4", slow);
      await started; // charged, file being written, no session row yet
      const second = await upload("filename=b.mp4", bytes(10));
      expect(second.status).toBe(409);
      expect(await second.json()).toEqual({ error: "You already have a video processing. Start the next one when it's done." });
      release();
      expect((await first).status).toBe(200);
      const charges = (await sqlOf(h).query("select count(*)::int as n from credit_entries where user_id = $1 and kind = 'charge'", [user.id])) as { rows: { n: number }[] };
      expect(charges.rows[0]!.n).toBe(1);
      expect(h.send).toHaveBeenCalledTimes(1);
    });

    it("is given back for an empty file", async () => {
      const user = await funded("empty");
      expect((await upload("filename=a.mp4", bytes(0))).status).toBe(400);
      expect(await creditBalance(h.db, user.id)).toBe(2);
    });
  });

  // The middleware skips this route (it would buffer the whole body), so the route checks the sign-in itself.
  it("needs a signed-in user", async () => {
    setUserForTests(null);
    try {
      const denied = await upload("filename=a.mp4", bytes(10));
      expect(denied.status).toBe(401);
      expect(await denied.json()).toEqual({ error: "Please sign in." });
    } finally {
      setUserForTests(UPLOADER);
    }
    const ok = await upload("filename=a.mp4", bytes(10));
    expect(ok.status).toBe(200);
  });

  it("stores a language override and rejects one outside the list", async () => {
    const ok = await upload("filename=a.mp4&language=pt", bytes(10));
    const { sessionId } = (await ok.json()) as { sessionId: string };
    expect((await getSession(h.db, sessionId))?.languageOverride).toBe("pt");
    const none = await upload("filename=a.mp4", bytes(10));
    expect((await getSession(h.db, ((await none.json()) as { sessionId: string }).sessionId))?.languageOverride).toBeNull();
    const before = readdirSync(h.root).length;
    for (const bad of ["xx", "PT", "pt-BR", ""]) {
      const res = await upload(`filename=a.mp4&language=${bad}`, bytes(10));
      if (bad === "") expect(res.status).toBe(200); // empty = detect automatically
      else {
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: "Pick a language from the list." });
      }
    }
    expect(readdirSync(h.root).length).toBe(before + 1); // only the empty-value upload created a session
  });

  it("rejects an empty file and creates nothing", async () => {
    const before = readdirSync(h.root).length;
    const rows = (await h.db.select().from(sessions)).length;
    const res = await upload("filename=a.mp4", bytes(0));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "That file is empty." });
    expect(readdirSync(h.root).length).toBe(before);
    expect((await h.db.select().from(sessions)).length).toBe(rows);
    expect(h.send).not.toHaveBeenCalled();
  });

  it("leaves no row and no file when sending the start job fails", async () => {
    const before = readdirSync(h.root).length;
    const rows = (await h.db.select().from(sessions)).length;
    h.send.mockRejectedValueOnce(new Error("pg-boss down"));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await upload("filename=a.mp4", bytes(10));
    log.mockRestore();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "We couldn't start processing. Please try again." });
    expect(readdirSync(h.root).length).toBe(before);
    expect((await h.db.select().from(sessions)).length).toBe(rows);
  });
});
