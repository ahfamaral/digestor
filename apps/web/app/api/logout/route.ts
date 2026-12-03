import { NextResponse } from "next/server";
import { deleteAuthSession } from "@digestor/core/server";
import { SESSION_COOKIE, looksLikeToken, sessionCookieFrom } from "@/lib/auth";
import { checkPost } from "@/lib/sameOrigin";
import { getServer } from "@/lib/server";

export async function POST(req: Request): Promise<Response> {
  const refused = checkPost(req, false);
  if (refused) return refused;
  const token = sessionCookieFrom(req);
  if (looksLikeToken(token)) await deleteAuthSession(getServer().db, token!);
  const res = NextResponse.json({ ok: true });
  res.cookies.set(SESSION_COOKIE, "", {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: 0,
    path: "/",
  });
  return res;
}
