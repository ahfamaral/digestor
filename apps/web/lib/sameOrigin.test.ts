import { describe, expect, it } from "vitest";
import { checkPost } from "./sameOrigin";

const post = (url: string, headers: Record<string, string>) =>
  new Request(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: "{}" });

describe("checkPost", () => {
  it("accepts the site's own origin behind Caddy, where the server's URL is its listen address", () => {
    // Production: the standalone server builds req.url from HOSTNAME/PORT (https://0.0.0.0:3000); Caddy keeps the
    // browser's Host and adds X-Forwarded-Host.
    const behindCaddy = { origin: "https://digestor.example.com", host: "digestor.example.com", "x-forwarded-host": "digestor.example.com", "x-forwarded-proto": "https" };
    expect(checkPost(post("https://0.0.0.0:3000/api/login", behindCaddy), true)).toBeNull();
    const hostOnly = { origin: behindCaddy.origin, host: behindCaddy.host, "x-forwarded-proto": "https" };
    expect(checkPost(post("https://0.0.0.0:3000/api/login", hostOnly), true)).toBeNull();
  });
  it("accepts the dev server's own origin and a request without Origin", () => {
    expect(checkPost(post("http://localhost:3000/api/login", { origin: "http://localhost:3000", host: "localhost:3000" }), true)).toBeNull();
    expect(checkPost(post("http://localhost/api/login", { origin: "http://localhost" }), true)).toBeNull();
    expect(checkPost(post("http://localhost/api/login", {}), true)).toBeNull();
  });
  it("refuses another site, a different port, an opaque or broken Origin", async () => {
    for (const origin of ["https://evil.example", "https://digestor.example.com:8443", "null", "not a url"]) {
      const res = checkPost(post("https://0.0.0.0:3000/api/login", { origin, host: "digestor.example.com" }), true);
      expect(res?.status).toBe(403);
      expect(await res!.json()).toEqual({ error: "This request came from another site." });
    }
  });
  it("refuses a body that isn't JSON when JSON is needed", () => {
    expect(checkPost(post("http://localhost/api/login", { "content-type": "text/plain" }), true)?.status).toBe(415);
    expect(checkPost(post("http://localhost/api/logout", { "content-type": "text/plain" }), false)).toBeNull();
  });
});
