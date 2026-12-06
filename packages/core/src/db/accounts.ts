import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, asc, count, desc, eq, gt, lt, sql } from "drizzle-orm";
import type { Db } from "./client.ts";
import { authSessions, sessions, users } from "./schema.ts";
import { hashPassword } from "../password.ts";
import { MIN_PASSWORD_CHARS, normaliseEmail } from "../accountsText.ts";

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

/**
 * Moves a user to `status`. The first move to `approved` records when and by whom (`approvedAt`, `approvedBy`); a later
 * one (reactivating a suspended account) keeps that original approval.
 */
export async function setUserStatus(db: Pick<Db, "update">, id: string, status: User["status"], byId: string): Promise<void> {
  const firstApproval = sql`${users.approvedAt} IS NULL`;
  await db
    .update(users)
    .set(
      status === "approved"
        ? {
            status,
            approvedAt: sql`CASE WHEN ${firstApproval} THEN now() ELSE ${users.approvedAt} END`,
            approvedBy: sql`CASE WHEN ${firstApproval} THEN ${byId} ELSE ${users.approvedBy} END`,
          }
        : { status },
    )
    .where(eq(users.id, id));
}

export async function setUserLimits(db: Pick<Db, "update">, id: string, limits: UserLimits): Promise<void> {
  await db
    .update(users)
    .set({ maxVideoMinutes: limits.maxVideoMinutes, maxUploadMb: limits.maxUploadMb, maxConcurrent: limits.maxConcurrent })
    .where(eq(users.id, id));
}

/** Replaces the password and signs the user out everywhere. */
export async function setPassword(db: Pick<Db, "transaction">, id: string, password: string): Promise<void> {
  const passwordHash = await hashPassword(password);
  await db.transaction(async (tx) => {
    await tx.update(users).set({ passwordHash }).where(eq(users.id, id));
    await tx.delete(authSessions).where(eq(authSessions.userId, id));
  });
}

export type SetLoginResult = "ok" | "invalid_email" | "short_password" | "email_taken" | "no_user";

/**
 * Gives an existing account (the migration's `owner` row, from `scripts/create-admin.ts`) an email and a password, and
 * signs it out everywhere. Refuses an invalid email, a password under `MIN_PASSWORD_CHARS`, or an email another account
 * has; nothing changes then. Role, status and limits are left as they are.
 */
export async function setUserLogin(db: Pick<Db, "transaction">, id: string, a: { email: string; password: string }): Promise<SetLoginResult> {
  const email = normaliseEmail(a.email);
  if (!email) return "invalid_email";
  if (a.password.length < MIN_PASSWORD_CHARS) return "short_password";
  const passwordHash = await hashPassword(a.password);
  return db.transaction(async (tx) => {
    const [other] = await tx.select({ id: users.id }).from(users).where(eq(users.email, email));
    if (other && other.id !== id) return "email_taken";
    const updated = await tx.update(users).set({ email, passwordHash }).where(eq(users.id, id)).returning({ id: users.id });
    if (updated.length === 0) return "no_user";
    await tx.delete(authSessions).where(eq(authSessions.userId, id));
    return "ok";
  });
}

/** Every account, oldest first (the admin page). */
export async function listUsers(db: Pick<Db, "select">): Promise<User[]> {
  return db.select().from(users).orderBy(asc(users.createdAt), asc(users.email));
}

/** Accounts waiting for approval. */
export async function countPendingUsers(db: Pick<Db, "select">): Promise<number> {
  const [row] = await db.select({ n: count() }).from(users).where(eq(users.status, "pending"));
  return Number(row?.n ?? 0);
}

export type AdminSessionRow = { id: string; title: string; stage: string; isPublic: boolean; videoDeletedAt: Date | null; createdAt: Date };

/** The user's own sessions, newest first, with the public flag (the admin's demo-video switches). */
export async function listOwnSessionsForAdmin(db: Pick<Db, "select">, ownerId: string, limit = 200): Promise<AdminSessionRow[]> {
  return db
    .select({ id: sessions.id, title: sessions.title, stage: sessions.stage, isPublic: sessions.isPublic, videoDeletedAt: sessions.videoDeletedAt, createdAt: sessions.createdAt })
    .from(sessions)
    .where(eq(sessions.ownerId, ownerId))
    .orderBy(desc(sessions.createdAt))
    .limit(limit);
}

/** Marks one of the owner's sessions public or private; false when the owner has no such session. */
export async function setSessionPublic(db: Pick<Db, "update">, id: string, ownerId: string, isPublic: boolean): Promise<boolean> {
  const rows = await db
    .update(sessions)
    .set({ isPublic })
    .where(and(eq(sessions.id, id), eq(sessions.ownerId, ownerId)))
    .returning({ id: sessions.id });
  return rows.length > 0;
}
