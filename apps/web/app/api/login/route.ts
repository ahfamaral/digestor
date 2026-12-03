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
const THROTTLED = "Too many attempts. Try again in a few minutes.";

export async function POST(req: Request): Promise<Response> {
  const refused = checkPost(req, true);
  if (refused) return refused;
  const parsed = LoginSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return errorResponse(400, "Enter your email and password.");
  const email = normaliseEmail(parsed.data.email);
  const ipKey = `ip:${clientIp(req)}`;
  const emailKey = `email:${email ?? parsed.data.email.trim().toLowerCase()}`;
  const keys = [ipKey, emailKey];
  // The address key throttles fully. The email key alone only refuses wrong passwords: anyone can fill it with five
  // wrong tries, and that must not lock the account's owner (or the admin) out for ten minutes.
  if (isThrottled(ipKey)) return errorResponse(429, THROTTLED);
  const emailThrottled = isThrottled(emailKey);

  const { db } = getServer();
  const user = email ? await findUserByEmail(db, email) : null;
  // An unknown email costs the same as a wrong password, so the response time doesn't show who has an account.
  const stored = user?.passwordHash || (await dummyHash());
  const ok = await verifyPassword(parsed.data.password, stored);
  if (!user || !user.passwordHash || !ok) {
    for (const k of keys) recordWrong(k);
    return emailThrottled ? errorResponse(429, THROTTLED) : errorResponse(401, WRONG);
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
