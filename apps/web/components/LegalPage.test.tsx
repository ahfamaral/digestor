import { afterEach, describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { setUserForTests, TEST_OWNER } from "@/lib/currentUser";
import { LegalAppBar } from "./LegalPage";

afterEach(() => setUserForTests(undefined));

describe("the legal pages' app bar", () => {
  it("is the signed-in bar for a signed-in user: Sessions and Monitor links, none marked current", async () => {
    setUserForTests({ ...TEST_OWNER, role: "user" });
    const html = renderToStaticMarkup(await LegalAppBar());
    expect(html).toMatch(/href="\/"[^>]*>Sessions</);
    expect(html).toMatch(/href="\/monitor"[^>]*>Monitor</);
    expect(html).not.toContain('aria-current="page"');
  });
  it("is the signed-out bar (no Sessions or Monitor link) for a visitor", async () => {
    setUserForTests(null);
    const html = renderToStaticMarkup(await LegalAppBar());
    expect(html).not.toContain(">Sessions<");
    expect(html).not.toContain('href="/monitor"');
  });
});
