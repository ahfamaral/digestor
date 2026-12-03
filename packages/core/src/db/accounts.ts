import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, eq, gt, lt } from "drizzle-orm";
import type { Db } from "./client.ts";
import { authSessions, users } from "./schema.ts";
import { hashPassword } from "../password.ts";
import { normaliseEmail } from "../accountsText.ts";

export type { UserRole, UserStatus } from "./schema.ts";
export type User = typeof users.$inferSelect;
export type UserLimits = { maxVideoMinutes: number; maxUploadMb: number; maxConcurrent: number };

export const AUTH_SESSION_DAYS = 30;
const TOUCH_MS = 3_600_000;
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

/** A new pending user with the default limits; null when the email is invalid or already has an account. */
export async function createUser(db: Db, a: { email: string; password: string }): Promise<User | null> {
  const email = normaliseEmail(a.email);
  if (!email) return null;
  const passwordHash = await hashPassword(a.password);
  const [row] = await db
    .insert(users)
    .values({ id: randomUUID(), email, passwordHash })
    .onConflictDoNothing()
    .returning();
  return row ?? null;
}

export async function findUserByEmail(db: Db, email: string): Promise<User | null> {
  const e = normaliseEmail(email);
  if (!e) return null;
  const [row] = await db.select().from(users).where(eq(users.email, e));
  return row ?? null;
}

export async function getUser(db: Db, id: string): Promise<User | null> {
  const [row] = await db.select().from(users).where(eq(users.id, id));
  return row ?? null;
}

/** The cookie token (32 random bytes, base64url); only its sha256 is stored. */
export async function createAuthSession(db: Db, userId: string): Promise<{ token: string; expiresAt: Date }> {
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + AUTH_SESSION_DAYS * 86_400_000);
  await db.insert(authSessions).values({ tokenHash: hashToken(token), userId, expiresAt });
  return { token, expiresAt };
}

/** The user a live token belongs to; touches `lastSeenAt` at most once an hour. */
export async function userForToken(db: Db, token: string): Promise<User | null> {
  if (!TOKEN_SHAPE.test(token)) return null;
  const tokenHash = hashToken(token);
  const [row] = await db
    .select({ user: users })
    .from(authSessions)
    .innerJoin(users, eq(users.id, authSessions.userId))
    .where(and(eq(authSessions.tokenHash, tokenHash), gt(authSessions.expiresAt, new Date())));
  if (!row) return null;
  await db
    .update(authSessions)
    .set({ lastSeenAt: new Date() })
    .where(and(eq(authSessions.tokenHash, tokenHash), lt(authSessions.lastSeenAt, new Date(Date.now() - TOUCH_MS))));
  return row.user;
}

export async function deleteAuthSession(db: Db, token: string): Promise<void> {
  await db.delete(authSessions).where(eq(authSessions.tokenHash, hashToken(token)));
}

/** Removes sign-ins past their expiry (the daily `maintenance.cleanup`); returns how many. */
export async function deleteExpiredAuthSessions(db: Db): Promise<number> {
  const gone = await db.delete(authSessions).where(lt(authSessions.expiresAt, new Date())).returning({ tokenHash: authSessions.tokenHash });
  return gone.length;
}

export async function deleteUserSessions(db: Db, userId: string): Promise<void> {
  await db.delete(authSessions).where(eq(authSessions.userId, userId));
}

export async function setUserStatus(db: Db, id: string, status: User["status"], byId: string): Promise<void> {
  await db
    .update(users)
    .set(status === "approved" ? { status, approvedAt: new Date(), approvedBy: byId } : { status })
    .where(eq(users.id, id));
}

export async function setUserLimits(db: Db, id: string, limits: UserLimits): Promise<void> {
  await db
    .update(users)
    .set({ maxVideoMinutes: limits.maxVideoMinutes, maxUploadMb: limits.maxUploadMb, maxConcurrent: limits.maxConcurrent })
    .where(eq(users.id, id));
}

/** Replaces the password and signs the user out everywhere. */
export async function setPassword(db: Db, id: string, password: string): Promise<void> {
  const passwordHash = await hashPassword(password);
  await db.transaction(async (tx) => {
    await tx.update(users).set({ passwordHash }).where(eq(users.id, id));
    await tx.delete(authSessions).where(eq(authSessions.userId, id));
  });
}
