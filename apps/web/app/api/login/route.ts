import { NextResponse } from "next/server";
import { z } from "zod";
import { normaliseEmail } from "@digestor/core";
import { createAuthSession, findUserByEmail, verifyPassword } from "@digestor/core/server";
import { AUTH_MAX_AGE_SECONDS, SESSION_COOKIE } from "@/lib/auth";
import { dummyHash } from "@/lib/authDummy";
import { checkPost } from "@/lib/sameOrigin";
import { errorResponse } from "@/lib/http";
import { clearWrong, clientIp, isThrottled, recordWrong } from "@/lib/loginThrottle";
import { getServer } from "@/lib/server";

const LoginSchema = z.object({ email: z.string().max(300), password: z.string().max(1000) });
const WRONG = "Wrong email or password.";

export async function POST(req: Request): Promise<Response> {
  const refused = checkPost(req, true);
  if (refused) return refused;
  const parsed = LoginSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return errorResponse(400, "Enter your email and password.");
  const email = normaliseEmail(parsed.data.email);
  const keys = [`ip:${clientIp(req)}`, `email:${email ?? parsed.data.email.trim().toLowerCase()}`];
  if (keys.some(isThrottled)) return errorResponse(429, "Too many attempts. Try again in a few minutes.");

  const { db } = getServer();
  const user = email ? await findUserByEmail(db, email) : null;
  // An unknown email costs the same as a wrong password, so the response time doesn't show who has an account.
  const stored = user?.passwordHash || (await dummyHash());
  const ok = await verifyPassword(parsed.data.password, stored);
  if (!user || !user.passwordHash || !ok) {
    for (const k of keys) recordWrong(k);
    return errorResponse(401, WRONG);
  }
  for (const k of keys) clearWrong(k);
  const { token } = await createAuthSession(db, user.id);
  const res = NextResponse.json({ ok: true });
  res.cookies.set(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: AUTH_MAX_AGE_SECONDS,
    path: "/",
  });
  return res;
}
