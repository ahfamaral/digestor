import { cookies } from "next/headers";
import { connection } from "next/server";
import { userForToken, type User } from "@digestor/core/server";
import { SESSION_COOKIE, looksLikeToken, sessionCookieFrom } from "@/lib/auth";
import { errorResponse } from "@/lib/http";
import { getServer } from "@/lib/server";

export type CurrentUser = Pick<User, "id" | "email" | "role" | "status" | "maxVideoMinutes" | "maxUploadMb" | "maxConcurrent">;

export const TEST_OWNER: CurrentUser = {
  id: "owner",
  email: "owner@localhost",
  role: "admin",
  status: "approved",
  maxVideoMinutes: 600,
  maxUploadMb: 5120,
  maxConcurrent: 3,
};

let testUser: CurrentUser | null | undefined;

/** Test seam: a fixed user (or `null` for nobody); `undefined` reads the cookie as in production. */
export function setUserForTests(user: CurrentUser | null | undefined): void {
  testUser = user;
}

/**
 * The signed-in user: from the request's Cookie header when a request is given, else from `cookies()` (pages).
 * Pending and suspended accounts are returned too (they can look but not spend): the spending checks read `status`.
 */
export async function getCurrentUser(req?: Request): Promise<CurrentUser | null> {
  if (testUser !== undefined) return testUser;
  if (!req) await connection(); // pages: per request, never prerendered (`userForToken` reads the clock)
  const token = req ? sessionCookieFrom(req) : (await cookies()).get(SESSION_COOKIE)?.value;
  if (!looksLikeToken(token)) return null;
  const user = await userForToken(getServer().db, token!);
  if (!user) return null;
  const { id, email, role, status, maxVideoMinutes, maxUploadMb, maxConcurrent } = user;
  return { id, email, role, status, maxVideoMinutes, maxUploadMb, maxConcurrent };
}

export async function requireUser(req?: Request): Promise<{ user: CurrentUser } | { error: Response }> {
  const user = await getCurrentUser(req);
  return user ? { user } : { error: errorResponse(401, "Please sign in.") };
}

/** Admin-only routes answer 404 to a signed-in non-admin, so the page's existence isn't shown. */
export async function requireAdmin(req?: Request): Promise<{ user: CurrentUser } | { error: Response }> {
  const got = await requireUser(req);
  if ("error" in got) return got;
  return got.user.role === "admin" ? got : { error: errorResponse(404, "Not found.") };
}
