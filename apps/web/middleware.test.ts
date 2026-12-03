import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import { SESSION_COOKIE, looksLikeToken } from "@/lib/auth";
import { config, middleware } from "./middleware";

const TOKEN = "A".repeat(43);

function req(pathname: string, cookie?: string) {
  return new NextRequest(`http://localhost${pathname}`, {
    headers: cookie ? { cookie: `${SESSION_COOKIE}=${cookie}` } : {},
  });
}

const passedThrough = (res: Response) => res.headers.get("x-middleware-next") === "1";

describe("sign-in gate", () => {
  it("looksLikeToken accepts 43 base64url characters only", () => {
    expect(looksLikeToken(TOKEN)).toBe(true);
    expect(looksLikeToken("abc")).toBe(false);
    expect(looksLikeToken(`${"A".repeat(42)}=`)).toBe(false);
    expect(looksLikeToken(undefined)).toBe(false);
  });

  it("lets the open pages and the monitor through without a cookie", async () => {
    for (const p of ["/login", "/register", "/impressum", "/privacy", "/api/login", "/api/register", "/api/logout", "/monitor", "/monitor/deputados/1", "/api/monitor/deputies?q=fe"]) {
      expect(passedThrough(await middleware(req(p))), p).toBe(true);
    }
  });

  it("answers 401 to the monitor's clip route and every other API route without a cookie", async () => {
    for (const p of ["/api/monitor/clip", "/api/files/x/proxy.mp4", "/api/sessions/youtube"]) {
      const res = await middleware(req(p));
      expect(res.status, p).toBe(401);
      expect(await res.json()).toEqual({ error: "Unauthorized." });
    }
  });

  it("redirects pages to /login without a cookie or with a malformed one", async () => {
    for (const r of [req("/"), req("/s/abc"), req("/s/abc", "deadbeef")]) {
      const res = await middleware(r);
      expect(res.status).toBe(307);
      expect(res.headers.get("Location")).toBe("http://localhost/login");
    }
  });

  it("passes a well-formed cookie (the database decides later)", async () => {
    expect(passedThrough(await middleware(req("/s/x", TOKEN)))).toBe(true);
    expect(passedThrough(await middleware(req("/api/sessions/youtube", TOKEN)))).toBe(true);
  });

  it("matcher skips static assets and the streamed upload route", () => {
    const re = new RegExp(`^${config.matcher[0]}$`);
    expect(re.test("/")).toBe(true);
    expect(re.test("/api/files/x/proxy.mp4")).toBe(true);
    expect(re.test("/_next/static/chunk.js")).toBe(false);
    expect(re.test("/_next/image")).toBe(false);
    expect(re.test("/favicon.ico")).toBe(false);
    expect(re.test("/api/sessions/upload")).toBe(false);
    // Only the exact upload route is excluded: anything below or beside it is still gated.
    expect(re.test("/api/sessions/upload/x")).toBe(true);
    expect(re.test("/api/sessions/uploads")).toBe(true);
  });
});
