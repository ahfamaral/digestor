import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SiteFooter } from "./SiteFooter";

describe("SiteFooter", () => {
  it("links the Impressum and the privacy page", () => {
    const html = renderToStaticMarkup(<SiteFooter />);
    expect(html).toMatch(/href="\/impressum"[^>]*>Impressum</);
    expect(html).toMatch(/href="\/privacy"[^>]*>Privacy</);
  });
});
