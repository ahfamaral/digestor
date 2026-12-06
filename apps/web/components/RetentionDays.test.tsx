import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { videoRemovedMessage } from "@digestor/core";
import { t } from "@/lib/i18n";
import { RetentionDaysProvider, VideoRemovedText } from "./RetentionDays";

describe("the removed-video sentence on the client", () => {
  it("names the days the page provides (7), and 14 outside a provider", () => {
    expect(renderToStaticMarkup(<RetentionDaysProvider value={7}><VideoRemovedText /></RetentionDaysProvider>)).toBe(
      "The video was removed after 7 days. Re-upload it to make new clips.",
    );
    expect(renderToStaticMarkup(<VideoRemovedText />)).toBe("The video was removed after 14 days. Re-upload it to make new clips.");
  });
  it("the catalogue's sentence is core's (the API's 409) for any number of days", () => {
    for (const days of [7, 14, 30]) expect(t("preview.videoRemoved", { days })).toBe(videoRemovedMessage(days));
  });
});
