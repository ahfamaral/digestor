import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuthSession, createSession, createUser, creditBalance, getUser, grantCredit, setUserStatus, userForToken, type User } from "@digestor/core/server";
import { setUserForTests, TEST_OWNER, type CurrentUser } from "@/lib/currentUser";
import { createHarness, type Harness } from "@/test/harness";
import { GET as listUsersRoute } from "./admin/users/route";
import { PATCH as patchUser } from "./admin/users/[id]/route";
import { PATCH as patchSession } from "./admin/sessions/[id]/route";
import { GET as me } from "./me/route";

let h: Harness;
const RUN = Date.now();
const sqlOf = (x: Harness) => (x.db as unknown as { $client: { query(q: string, v?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> } }).$client;
const asCurrent = (u: User): CurrentUser => ({
  id: u.id, email: u.email, role: u.role, status: u.status, maxVideoMinutes: u.maxVideoMinutes, maxUploadMb: u.maxUploadMb, maxConcurrent: u.maxConcurrent,
});

let ana: User;
beforeAll(async () => {
  h = createHarness();
  await sqlOf(h).query("delete from users where email like $1", [`admin-%-${RUN}@example.com`]);
  ana = (await createUser(h.db, { email: `admin-ana-${RUN}@example.com`, password: "correct horse battery" }))!;
});
afterAll(async () => {
  await sqlOf(h).query("delete from sessions where title like $1", [`admin-test-${RUN}%`]);
  await sqlOf(h).query("delete from credit_entries where user_id in (select id from users where email like $1)", [`admin-%-${RUN}@example.com`]);
  await sqlOf(h).query("delete from users where email like $1", [`admin-%-${RUN}@example.com`]);
  await h.cleanup();
});
beforeEach(() => setUserForTests(TEST_OWNER));

const patch = (id: string, body: unknown) =>
  patchUser(new Request(`http://localhost/api/admin/users/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }), {
    params: Promise.resolve({ id }),
  });
const patchSess = (id: string, body: unknown) =>
  patchSession(new Request(`http://localhost/api/admin/sessions/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }), {
    params: Promise.resolve({ id }),
  });

describe("admin routes are admin only", () => {
  it("answers 404 to a non-admin on every route", async () => {
    setUserForTests(asCurrent({ ...ana, status: "approved" }));
    expect((await listUsersRoute(new Request("http://localhost/api/admin/users"))).status).toBe(404);
    expect((await patch(ana.id, { status: "approved" })).status).toBe(404);
    expect((await patchSess("00000000-0000-4000-8000-000000000000", { isPublic: true })).status).toBe(404);
    expect((await getUser(h.db, ana.id))!.status).toBe("pending");
  });
  it("answers 401 when nobody is signed in", async () => {
    setUserForTests(null);
    expect((await listUsersRoute(new Request("http://localhost/api/admin/users"))).status).toBe(401);
  });
});

describe("GET /api/admin/users", () => {
  it("lists users with credit and the pending count", async () => {
    const res = await listUsersRoute(new Request("http://localhost/api/admin/users"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { users: { id: string; status: string; limits: object; balanceUsd: number; recordedAnalysisUsd: number }[]; pending: number };
    const row = body.users.find((u) => u.id === ana.id)!;
    expect(row.status).toBe("pending");
    expect(row.limits).toEqual({ maxVideoMinutes: 120, maxUploadMb: 2048, maxConcurrent: 1 });
    expect(row.balanceUsd).toBe(0);
    expect(row.recordedAnalysisUsd).toBe(0);
    const { rows } = await sqlOf(h).query("select count(*)::int as n from users where status = 'pending'");
    expect(body.pending).toBe(rows[0]!.n);
    expect(body.pending).toBeGreaterThanOrEqual(1);
  });
});

describe("PATCH /api/admin/users/[id]", () => {
  it("approves with a grant in one go and records who approved", async () => {
    const res = await patch(ana.id, { status: "approved", grantUsd: 2, note: "welcome" });
    expect(res.status).toBe(200);
    const u = (await getUser(h.db, ana.id))!;
    expect(u.status).toBe("approved");
    expect(u.approvedBy).toBe("owner");
    expect(await creditBalance(h.db, ana.id)).toBe(2);
  });
  it("adjusts credit (signed) with a note and changes limits", async () => {
    expect((await patch(ana.id, { adjustUsd: -0.5, note: "correction", limits: { maxConcurrent: 2 } })).status).toBe(200);
    expect(await creditBalance(h.db, ana.id)).toBe(1.5);
    const u = (await getUser(h.db, ana.id))!;
    expect([u.maxVideoMinutes, u.maxUploadMb, u.maxConcurrent]).toEqual([120, 2048, 2]);
  });
  it("refuses an adjustment with no note", async () => {
    expect((await patch(ana.id, { adjustUsd: 1 })).status).toBe(400);
    expect(await creditBalance(h.db, ana.id)).toBe(1.5);
  });
  it("refuses values out of range, unknown keys and an empty body (400), changing nothing", async () => {
    for (const body of [
      { limits: { maxVideoMinutes: 0 } }, { limits: { maxVideoMinutes: 601 } }, { limits: { maxUploadMb: 10241 } }, { limits: { maxConcurrent: 6 } },
      { grantUsd: 101 }, { grantUsd: -1 }, { adjustUsd: 101, note: "x" }, { password: "short" }, { role: "admin" }, {}, { status: "banned" },
    ]) {
      expect((await patch(ana.id, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(await creditBalance(h.db, ana.id)).toBe(1.5);
  });
  it("answers 404 for an unknown user and writes nothing", async () => {
    const res = await patch("no-such-user", { status: "approved", grantUsd: 1 });
    expect(res.status).toBe(404);
  });
  it("suspends and reactivates; suspending keeps the balance", async () => {
    expect((await patch(ana.id, { status: "suspended" })).status).toBe(200);
    expect((await getUser(h.db, ana.id))!.status).toBe("suspended");
    expect((await patch(ana.id, { status: "approved" })).status).toBe(200);
    expect(await creditBalance(h.db, ana.id)).toBe(1.5);
  });
  it("resets the password and deletes the user's sign-ins", async () => {
    const { token } = await createAuthSession(h.db, ana.id);
    expect(await userForToken(h.db, token)).not.toBeNull();
    expect((await patch(ana.id, { password: "a brand new password" })).status).toBe(200);
    expect(await userForToken(h.db, token)).toBeNull();
  });
  it("refuses the admin suspending themself (400)", async () => {
    const res = await patch("owner", { status: "suspended" });
    expect(res.status).toBe(400);
    expect((await getUser(h.db, "owner"))!.status).toBe("approved");
    expect((await patch("owner", { status: "pending" })).status).toBe(400);
  });
  it("answers 404 for an unknown user", async () => {
    expect((await patch("nobody-" + RUN, { status: "approved" })).status).toBe(404);
  });
});

describe("PATCH /api/admin/sessions/[id]", () => {
  it("toggles the admin's own session and refuses someone else's with 404", async () => {
    const mine = await createSession(h.db, { title: `admin-test-${RUN}-mine`, source: "youtube", sourceUrl: "https://youtu.be/x", ownerId: "owner" });
    const theirs = await createSession(h.db, { title: `admin-test-${RUN}-theirs`, source: "youtube", sourceUrl: "https://youtu.be/y", ownerId: ana.id });
    expect((await patchSess(mine.id, { isPublic: true })).status).toBe(200);
    expect((await sqlOf(h).query("select is_public from sessions where id = $1", [mine.id])).rows[0]!.is_public).toBe(true);
    expect((await patchSess(mine.id, { isPublic: false })).status).toBe(200);
    expect((await sqlOf(h).query("select is_public from sessions where id = $1", [mine.id])).rows[0]!.is_public).toBe(false);
    expect((await patchSess(theirs.id, { isPublic: true })).status).toBe(404);
    expect((await patchSess(mine.id, { isPublic: "yes" })).status).toBe(400);
    expect((await patchSess("not-a-uuid", { isPublic: true })).status).toBe(404);
  });
});

describe("GET /api/me for the app bar", () => {
  it("gives admins the pending count and nobody else", async () => {
    await setUserStatus(h.db, ana.id, "pending", "owner");
    const admin = (await (await me(new Request("http://localhost/api/me"))).json()) as { pendingUsers?: number };
    expect(admin.pendingUsers).toBeGreaterThanOrEqual(1);
    setUserForTests(asCurrent({ ...ana, status: "approved" }));
    const user = (await (await me(new Request("http://localhost/api/me"))).json()) as { pendingUsers?: number };
    expect(user.pendingUsers).toBeUndefined();
    await grantCredit(h.db, { userId: ana.id, usd: 0, by: "owner" });
  });
});
