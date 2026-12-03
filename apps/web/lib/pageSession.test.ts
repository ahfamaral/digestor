import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSession, createUser, setStage, updateSession, type Session } from "@digestor/core/server";
import { setUserForTests, TEST_OWNER, type CurrentUser } from "@/lib/currentUser";
import { createHarness, type Harness } from "@/test/harness";
import { loadSessionForPage } from "./pageSession";

let h: Harness;
let ownerId: string;
let demo: Session;
const viewer: CurrentUser = { ...TEST_OWNER, id: "page-viewer", role: "user" };

beforeAll(async () => {
  h = createHarness();
  const u = await createUser(h.db, { email: `page-owner-${Date.now()}@example.com`, password: "correct horse battery" });
  ownerId = u!.id;
  demo = await createSession(h.db, { ownerId, title: "Demo", source: "upload" });
  await updateSession(h.db, demo.id, { isPublic: true });
});
afterAll(async () => {
  const sql = (h.db as unknown as { $client: { query(q: string, v: unknown[]): Promise<unknown> } }).$client;
  await sql.query("DELETE FROM sessions WHERE id = $1", [demo.id]);
  await sql.query("DELETE FROM users WHERE id = $1", [ownerId]);
  await h.cleanup();
});

describe("loadSessionForPage", () => {
  it("a viewer of a public session that isn't ready gets a 404 (processing and the context check are the owner's)", async () => {
    setUserForTests(viewer);
    await expect(loadSessionForPage(demo.id)).rejects.toThrow();
  });

  it("a ready public session reads for a viewer, read only with the demo copy", async () => {
    await setStage(h.db, demo.id, "ready", 100);
    setUserForTests(viewer);
    const got = await loadSessionForPage(demo.id);
    expect(got.access).toBe("viewer");
    expect(got.readOnly).toMatchObject({ readOnly: true, reason: "demo" });
  });

  it("the owner edits; an owner whose account is paused reads only", async () => {
    const owner: CurrentUser = { ...viewer, id: ownerId };
    setUserForTests(owner);
    expect((await loadSessionForPage(demo.id)).readOnly.readOnly).toBe(false);
    setUserForTests({ ...owner, status: "suspended" });
    expect((await loadSessionForPage(demo.id)).readOnly).toMatchObject({ readOnly: true, reason: "pending", note: "Your account is paused." });
  });
});
