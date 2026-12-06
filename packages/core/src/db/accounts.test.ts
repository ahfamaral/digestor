import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import pg from "pg";
import { eq } from "drizzle-orm";
import { createDb, type Db } from "./client.ts";
import {
  createAuthSession, createUser, deleteAuthSession, deleteExpiredAuthSessions, deleteUserSessions, findUserByEmail, getUser, setPassword,
  setUserLimits, setUserLogin, setUserStatus, userForToken,
} from "./accounts.ts";
import { authSessions, users } from "./schema.ts";
import { MIN_PASSWORD_CHARS, normaliseEmail } from "../accountsText.ts";
import { verifyPassword } from "../password.ts";

let db: Db;
let close: () => Promise<void>;

beforeAll(() => {
  ({ db, close } = createDb(process.env.TEST_DATABASE_URL!));
});
afterAll(() => close());
// Never remove the migration's `owner` row.
beforeEach(async () => {
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  await pool.query("DELETE FROM auth_sessions");
  await pool.query("DELETE FROM credit_entries");
  await pool.query("DELETE FROM users WHERE id <> 'owner'");
  await pool.end();
});

describe("normaliseEmail", () => {
  it("trims and lower-cases, rejects what is not an address", () => {
    expect(normaliseEmail(" Ana@X.com ")).toBe("ana@x.com");
    expect(normaliseEmail("nope")).toBeNull();
    expect(normaliseEmail("a@b")).toBeNull();
    expect(normaliseEmail("a@@b.com")).toBeNull();
    expect(normaliseEmail(`${"a".repeat(250)}@b.com`)).toBeNull();
  });
});

describe("users", () => {
  it("the migration created the owner admin", async () => {
    expect(await getUser(db, "owner")).toMatchObject({
      role: "admin", status: "approved", maxVideoMinutes: 600, maxUploadMb: 5120, maxConcurrent: 3,
    });
  });
  it("createUser is pending with default limits, and null for a duplicate or invalid email", async () => {
    const u = await createUser(db, { email: "ana@x.com", password: "secret-pass" });
    expect(u).toMatchObject({ email: "ana@x.com", role: "user", status: "pending", maxVideoMinutes: 120, maxUploadMb: 2048, maxConcurrent: 1 });
    expect(u!.passwordHash).not.toContain("secret-pass");
    expect(await createUser(db, { email: "ANA@x.com", password: "other" })).toBeNull();
    expect(await createUser(db, { email: "nope", password: "other" })).toBeNull();
    expect((await findUserByEmail(db, " Ana@X.com "))!.id).toBe(u!.id);
    expect(await findUserByEmail(db, "none@x.com")).toBeNull();
  });
  it("sets status, limits and password", async () => {
    const u = (await createUser(db, { email: "b@x.com", password: "one" }))!;
    await setUserStatus(db, u.id, "approved", "owner");
    expect(await getUser(db, u.id)).toMatchObject({ status: "approved", approvedBy: "owner" });
    expect((await getUser(db, u.id))!.approvedAt).toBeInstanceOf(Date);
    await setUserStatus(db, u.id, "suspended", "owner");
    expect((await getUser(db, u.id))!.status).toBe("suspended");
    await setUserLimits(db, u.id, { maxVideoMinutes: 30, maxUploadMb: 100, maxConcurrent: 2 });
    expect(await getUser(db, u.id)).toMatchObject({ maxVideoMinutes: 30, maxUploadMb: 100, maxConcurrent: 2 });
    await setPassword(db, u.id, "two");
    expect(await verifyPassword("two", (await getUser(db, u.id))!.passwordHash)).toBe(true);
  });
});

describe("setUserStatus", () => {
  it("approve, suspend, reactivate: the first approval's time and admin stay", async () => {
    const u = (await createUser(db, { email: "c@x.com", password: "one" }))!;
    const other = (await createUser(db, { email: "admin2@x.com", password: "two" }))!;
    await setUserStatus(db, u.id, "approved", "owner");
    const first = (await getUser(db, u.id))!;
    expect(first).toMatchObject({ status: "approved", approvedBy: "owner" });
    expect(first.approvedAt).toBeInstanceOf(Date);
    await new Promise((r) => setTimeout(r, 20));
    await setUserStatus(db, u.id, "suspended", other.id);
    expect(await getUser(db, u.id)).toMatchObject({ status: "suspended", approvedBy: "owner", approvedAt: first.approvedAt });
    await setUserStatus(db, u.id, "approved", other.id);
    expect(await getUser(db, u.id)).toMatchObject({ status: "approved", approvedBy: "owner", approvedAt: first.approvedAt });
  });
});

describe("auth sessions", () => {
  it("a fresh token finds the user; the token itself is not stored", async () => {
    const u = (await createUser(db, { email: "c@x.com", password: "pw" }))!;
    const { token, expiresAt } = await createAuthSession(db, u.id);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(expiresAt.getTime()).toBeGreaterThan(Date.now() + 29 * 86_400_000);
    expect((await userForToken(db, token))!.id).toBe(u.id);
    const rows = await db.select().from(authSessions);
    expect(rows.some((r) => r.tokenHash === token)).toBe(false);
  });
  it("is null for an expired, unknown, malformed or deleted token", async () => {
    const u = (await createUser(db, { email: "d@x.com", password: "pw" }))!;
    const { token } = await createAuthSession(db, u.id);
    expect(await userForToken(db, "short")).toBeNull();
    expect(await userForToken(db, "A".repeat(43))).toBeNull();
    await db.update(authSessions).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(authSessions.userId, u.id));
    expect(await userForToken(db, token)).toBeNull();
    const t2 = (await createAuthSession(db, u.id)).token;
    await deleteAuthSession(db, t2);
    expect(await userForToken(db, t2)).toBeNull();
  });
  it("touches lastSeenAt at most once an hour", async () => {
    const u = (await createUser(db, { email: "e@x.com", password: "pw" }))!;
    const { token } = await createAuthSession(db, u.id);
    const old = new Date(Date.now() - 2 * 3_600_000);
    await db.update(authSessions).set({ lastSeenAt: old }).where(eq(authSessions.userId, u.id));
    await userForToken(db, token);
    const [a] = await db.select().from(authSessions).where(eq(authSessions.userId, u.id));
    expect(a!.lastSeenAt.getTime()).toBeGreaterThan(old.getTime() + 3_600_000);
    const seen = a!.lastSeenAt;
    await userForToken(db, token);
    const [b] = await db.select().from(authSessions).where(eq(authSessions.userId, u.id));
    expect(b!.lastSeenAt.getTime()).toBe(seen.getTime());
  });
  it("deleteExpiredAuthSessions removes only expired tokens", async () => {
    const u = (await createUser(db, { email: "g@x.com", password: "pw" }))!;
    const live = (await createAuthSession(db, u.id)).token;
    await createAuthSession(db, u.id);
    const [, old] = await db.select().from(authSessions).where(eq(authSessions.userId, u.id));
    await db.update(authSessions).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(authSessions.tokenHash, old!.tokenHash));
    expect(await deleteExpiredAuthSessions(db)).toBe(1);
    expect(await db.select().from(authSessions).where(eq(authSessions.userId, u.id))).toHaveLength(1);
    expect((await userForToken(db, live))!.id).toBe(u.id);
    expect(await deleteExpiredAuthSessions(db)).toBe(0);
  });
  it("setPassword and deleteUserSessions delete the user's tokens", async () => {
    const u = (await createUser(db, { email: "f@x.com", password: "pw" }))!;
    const t1 = (await createAuthSession(db, u.id)).token;
    await setPassword(db, u.id, "new");
    expect(await userForToken(db, t1)).toBeNull();
    const t2 = (await createAuthSession(db, u.id)).token;
    await deleteUserSessions(db, u.id);
    expect(await userForToken(db, t2)).toBeNull();
  });
});

describe("setUserLogin (scripts/create-admin.ts)", () => {
  // The owner row is shared by every test file: put back what the migration wrote.
  afterEach(async () => {
    await db.update(users).set({ email: "owner@localhost", passwordHash: "" }).where(eq(users.id, "owner"));
  });

  it("gives the migration's owner row a normalised email and a hashed password, and signs it out everywhere", async () => {
    const old = (await createAuthSession(db, "owner")).token;
    expect(await setUserLogin(db, "owner", { email: " Boss@Example.COM ", password: "long enough pw" })).toBe("ok");
    const owner = (await getUser(db, "owner"))!;
    expect(owner).toMatchObject({ email: "boss@example.com", role: "admin", status: "approved", maxVideoMinutes: 600 });
    expect(owner.passwordHash).not.toContain("long enough pw");
    expect(await verifyPassword("long enough pw", owner.passwordHash)).toBe(true);
    expect(await userForToken(db, old)).toBeNull();
    expect((await findUserByEmail(db, "boss@example.com"))!.id).toBe("owner");
  });
  it("runs again with a new password (same email)", async () => {
    await setUserLogin(db, "owner", { email: "boss@example.com", password: "first password" });
    expect(await setUserLogin(db, "owner", { email: "boss@example.com", password: "second password" })).toBe("ok");
    expect(await verifyPassword("second password", (await getUser(db, "owner"))!.passwordHash)).toBe(true);
  });
  it("refuses an invalid email, a short password, an email another account has, and an unknown user; nothing changes", async () => {
    expect(MIN_PASSWORD_CHARS).toBe(10);
    await createUser(db, { email: "taken@example.com", password: "whatever pw" });
    expect(await setUserLogin(db, "owner", { email: "not-an-email", password: "long enough pw" })).toBe("invalid_email");
    expect(await setUserLogin(db, "owner", { email: "boss@example.com", password: "9 chars!!" })).toBe("short_password");
    expect(await setUserLogin(db, "owner", { email: "TAKEN@example.com", password: "long enough pw" })).toBe("email_taken");
    expect(await setUserLogin(db, "nobody", { email: "boss@example.com", password: "long enough pw" })).toBe("no_user");
    expect(await getUser(db, "owner")).toMatchObject({ email: "owner@localhost", passwordHash: "" });
  });
});
