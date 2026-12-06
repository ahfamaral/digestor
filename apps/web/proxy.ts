import { NextResponse, type NextRequest } from "next/server";
import { SESSION_COOKIE, looksLikeToken } from "@/lib/auth";

const OPEN_PAGES = ["/login", "/register", "/impressum", "/privacy", "/api/login", "/api/register", "/api/logout"];

function isOpen(pathname: string): boolean {
  if (OPEN_PAGES.includes(pathname)) return true;
  if (pathname === "/monitor" || pathname.startsWith("/monitor/")) return true;
  if (pathname === "/api/monitor/clip") return false; // opens a session: needs an account
  return pathname.startsWith("/api/monitor/");
}

/**
 * Sign-in gate (Next 16's `proxy`, formerly `middleware`): it only checks that the cookie looks like a token; the database
 * (`getCurrentUser`) decides in the pages and routes. Pages redirect to /login, API routes answer 401.
 */
export async function proxy(req: NextRequest): Promise<NextResponse> {
  const { pathname } = req.nextUrl;
  if (isOpen(pathname)) return NextResponse.next();
  if (looksLikeToken(req.cookies.get(SESSION_COOKIE)?.value)) return NextResponse.next();
  if (pathname.startsWith("/api/")) return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  return NextResponse.redirect(new URL("/login", req.url));
}

export const config = {
  // Exactly `api/sessions/upload` (anchored with `$`) is excluded on purpose: when the proxy runs, Next buffers the request body in memory
  // (and truncates it past 10 MB, `proxyClientMaxBodySize`), which would break streamed multi-GB uploads. That route calls `requireUser` itself.
  matcher: ["/((?!_next/static|_next/image|favicon.ico|api/sessions/upload$).*)"],
};
