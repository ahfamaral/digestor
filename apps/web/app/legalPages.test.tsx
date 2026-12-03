import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import ImpressumPage from "./impressum/page";
import PrivacyPage from "./privacy/page";

describe("legal pages", () => {
  it("are marked as drafts and use placeholders", () => {
    for (const Page of [ImpressumPage, PrivacyPage]) {
      const html = renderToStaticMarkup(<Page />);
      expect(html).toContain("Draft: the owner replaces this text.");
      expect(html).toContain("[Your");
    }
  });
  it("privacy names the processors", () => {
    const html = renderToStaticMarkup(<PrivacyPage />);
    for (const w of ["AssemblyAI", "Anthropic", "OpenRouter", "Hetzner", "password"]) expect(html).toContain(w);
  });
});
