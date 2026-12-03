import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { findUserByEmail, setUserStatus, userForToken } from "@digestor/core/server";
import { createHarness, type Harness } from "@/test/harness";
import { getCurrentUser, requireAdmin, requireUser, setUserForTests, TEST_OWNER } from "@/lib/currentUser";
import { resetLoginThrottleForTests } from "@/lib/loginThrottle";
import { POST as login } from "./login/route";
import { POST as logout } from "./logout/route";
import { GET as me } from "./me/route";
import { POST as register } from "./register/route";

let h: Harness;
// The pool behind the drizzle handle: raw SQL for the checks the repo functions do not offer.
const sqlOf = (x: Harness) => (x.db as unknown as { $client: { query(q: string, v: unknown[]): Promise<{ rows: unknown[] }> } }).$client;
const RUN = Date.now();
const email = (n: string) => `auth-${n}-${RUN}@example.com`;

beforeAll(() => {
  h = createHarness();
});
afterAll(async () => {
  await sqlOf(h).query("delete from users where email like $1", [`auth-%-${RUN}@example.com`]); // this suite's accounts only
  await h.cleanup();
});
beforeEach(() => {
  resetLoginThrottleForTests();
  setUserForTests(undefined); // read cookies as in production
});

function post(handler: (r: Request) => Promise<Response>, path: string, body: unknown, headers: Record<string, string> = {}) {
  return handler(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
  );
}
const reg = (e: string, password = "correct horse", ip = "9.9.9.9") => post(register, "/api/register", { email: e, password }, { "x-forwarded-for": ip });
const log = (e: string, password = "correct horse", ip = "8.8.8.8") => post(login, "/api/login", { email: e, password }, { "x-forwarded-for": ip });
const tokenOf = (res: Response) => /digestor_session=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1];

describe("register and login", () => {
  it("registers a normalised email once, then signs in with the cookie", async () => {
    const e = email("ana");
    expect((await reg(` ${e.replace("auth-ana", "Auth-Ana").toUpperCase().replace("@EXAMPLE.COM", "@example.com")} `)).status).toBe(200);
    const again = await reg(e.toUpperCase());
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ ok: true });
    expect(again.headers.get("set-cookie")).toBeNull(); // register never signs in
    const { rows } = await sqlOf(h).query("select status from users where email = $1", [e]);
    expect(rows).toEqual([{ status: "pending" }]); // one row, whatever the case of the second attempt

    const res = await log(e);
    expect(res.status).toBe(200);
    const cookie = res.headers.get("set-cookie") ?? "";
    expect(cookie).toMatch(/^digestor_session=/);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=lax/i);
    expect(cookie).toMatch(/Max-Age=2592000/);
    expect(cookie).toMatch(/Path=\//);
    expect(cookie).not.toMatch(/Secure/i);
    expect((await userForToken(h.db, tokenOf(res)!))?.email).toBe(e); // a pending user can sign in
  });

  it("rejects an invalid email and a short password", async () => {
    const bad = await reg("nope");
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ error: "Enter a valid email address." });
    const short = await reg(email("short"), "123456789");
    expect(short.status).toBe(400);
    expect(await short.json()).toEqual({ error: "Use at least 10 characters." });
    expect(await findUserByEmail(h.db, email("short"))).toBeNull();
  });

  it("answers 401 on a wrong password and for an unknown email, with the same words", async () => {
    const e = email("bob");
    await reg(e);
    const wrong = await log(e, "wrong password!");
    expect(wrong.status).toBe(401);
    expect(await wrong.json()).toEqual({ error: "Wrong email or password." });
    expect(wrong.headers.get("set-cookie")).toBeNull();
    const unknown = await log(email("ghost"));
    expect(unknown.status).toBe(401);
    expect(await unknown.json()).toEqual({ error: "Wrong email or password." });
    expect((await log("not-an-email")).status).toBe(401);
  });

  it("does not sign in the seeded owner row (empty password hash)", async () => {
    expect((await log("owner@localhost", "")).status).toBe(401);
    expect((await log("owner@localhost", "anything at all")).status).toBe(401);
  });

  it("blocks the sixth attempt from the same address, even with the right password, and clears on success", async () => {
    const e = email("carl");
    await reg(e);
    for (let i = 0; i < 5; i++) expect((await log(e, "wrong password!", "7.7.7.7")).status).toBe(401);
    const blocked = await log(e, "correct horse", "7.7.7.7");
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toEqual({ error: "Too many attempts. Try again in a few minutes." });
    // from another address, the throttled email key refuses a wrong password but lets the right one through
    const wrongElsewhere = await log(e, "wrong password!", "6.6.6.6");
    expect(wrongElsewhere.status).toBe(429);
    expect(await wrongElsewhere.json()).toEqual({ error: "Too many attempts. Try again in a few minutes." });
    resetLoginThrottleForTests();
    for (let i = 0; i < 4; i++) await log(e, "wrong password!", "5.5.5.5");
    expect((await log(e, "correct horse", "5.5.5.5")).status).toBe(200);
    for (let i = 0; i < 4; i++) expect((await log(e, "wrong password!", "5.5.5.5")).status).toBe(401);
  });

  it("five wrong tries from other addresses never lock the account's owner out (admin included)", async () => {
    const e = email("ada");
    await reg(e);
    for (let i = 0; i < 5; i++) expect((await log(e, "wrong password!", `10.0.0.${i}`)).status).toBe(401);
    // the email key is now throttled: a wrong password from a fresh address is refused as throttled ...
    expect((await log(e, "wrong password!", "10.0.1.1")).status).toBe(429);
    // ... but the right password from the owner's own address signs in, and clears the email key
    const res = await log(e, "correct horse", "10.0.2.2");
    expect(res.status).toBe(200);
    expect(tokenOf(res)).toBeTruthy();
    expect((await log(e, "wrong password!", "10.0.3.3")).status).toBe(401);
  });

  it("limits registrations per address", async () => {
    for (let i = 0; i < 5; i++) expect((await reg(email(`r${i}`), "correct horse", "4.4.4.4")).status).toBe(200);
    expect((await reg(email("r6"), "correct horse", "4.4.4.4")).status).toBe(429);
    expect((await reg(email("r7"), "correct horse", "3.3.3.3")).status).toBe(200);
  });

  it("lets a suspended account sign in and look; getCurrentUser returns it as suspended", async () => {
    const e = email("dan");
    await reg(e);
    const row = await findUserByEmail(h.db, e);
    await setUserStatus(h.db, row!.id, "suspended", "owner");
    const res = await log(e);
    expect(res.status).toBe(200);
    const asked = new Request("http://localhost/x", { headers: { cookie: `digestor_session=${tokenOf(res)}` } });
    expect((await getCurrentUser(asked))?.status).toBe("suspended");
  });

  it("frees an address once the ten-minute window has passed", async () => {
    let now = 1_000_000;
    resetLoginThrottleForTests(() => now);
    const e = email("gus");
    await reg(e, "correct horse", "2.2.2.2");
    for (let i = 0; i < 5; i++) expect((await log(e, "wrong password!", "2.2.2.2")).status).toBe(401);
    expect((await log(e, "correct horse", "2.2.2.2")).status).toBe(429);
    now += 10 * 60_000 + 1;
    expect((await log(e, "correct horse", "2.2.2.2")).status).toBe(200);
  });

  it("refuses a cross-site origin and a non-JSON body on login, register and logout", async () => {
    const evil = { origin: "https://evil.example" };
    const body = { email: email("csrf"), password: "correct horse" };
    expect((await post(login, "/api/login", body, evil)).status).toBe(403);
    expect((await post(register, "/api/register", body, evil)).status).toBe(403);
    expect((await post(logout, "/api/logout", {}, evil)).status).toBe(403);
    const plain = (handler: (r: Request) => Promise<Response>, path: string) =>
      handler(new Request(`http://localhost${path}`, { method: "POST", headers: { "Content-Type": "text/plain" }, body: JSON.stringify(body) }));
    expect((await plain(login, "/api/login")).status).toBe(415);
    expect((await plain(register, "/api/register")).status).toBe(415);
    expect(await findUserByEmail(h.db, body.email)).toBeNull();
    // the site's own origin is fine
    expect((await post(register, "/api/register", body, { origin: "http://localhost" })).status).toBe(200);
  });
});

describe("logout and the current user", () => {
  it("deletes the auth session and clears the cookie", async () => {
    const e = email("eve");
    await reg(e);
    const token = tokenOf(await log(e))!;
    expect(await userForToken(h.db, token)).not.toBeNull();
    const res = await post(logout, "/api/logout", {}, { cookie: `digestor_session=${token}` });
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toMatch(/digestor_session=;|digestor_session=""/);
    expect(res.headers.get("set-cookie")).toMatch(/Max-Age=0/);
    expect(await userForToken(h.db, token)).toBeNull();
  });

  it("requireUser reads the cookie, answers 401 without one, and requireAdmin hides admin routes from users", async () => {
    const e = email("fay");
    await reg(e);
    const token = tokenOf(await log(e))!;
    const withCookie = new Request("http://localhost/x", { headers: { cookie: `a=b; digestor_session=${token}` } });
    const got = await requireUser(withCookie);
    expect("user" in got && got.user.email).toBe(e);
    const none = await requireUser(new Request("http://localhost/x"));
    expect("error" in none && none.error.status).toBe(401);
    expect("error" in none && (await none.error.json())).toEqual({ error: "Please sign in." });
    const notAdmin = await requireAdmin(withCookie);
    expect("error" in notAdmin && notAdmin.error.status).toBe(404);
    expect("error" in notAdmin && (await notAdmin.error.json())).toEqual({ error: "Not found." });
    const anon = await requireAdmin(new Request("http://localhost/x"));
    expect("error" in anon && anon.error.status).toBe(401);
    setUserForTests(TEST_OWNER);
    expect("user" in (await requireAdmin())).toBe(true);
  });

  it("logout works without a cookie and still clears it", async () => {
    const res = await post(logout, "/api/logout", {});
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toMatch(/Max-Age=0/);
  });

  it("/api/me gives the email and credit of a user, no credit for an admin, 401 when signed out", async () => {
    const e = email("hal");
    await reg(e);
    const token = tokenOf(await log(e))!;
    const res = await me(new Request("http://localhost/api/me", { headers: { cookie: `digestor_session=${token}` } }));
    expect(await res.json()).toEqual({ email: e, role: "user", creditUsd: 0 });
    expect((await me(new Request("http://localhost/api/me"))).status).toBe(401);
    setUserForTests(TEST_OWNER);
    expect(await (await me(new Request("http://localhost/api/me"))).json()).toEqual({ email: "owner@localhost", role: "admin", creditUsd: null, pendingUsers: expect.any(Number) });
  });
});
