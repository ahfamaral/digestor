import { describe, expect, it } from "vitest";
import { DEFAULT_VIDEO_RETENTION_DAYS, retentionDaysFrom, videoRemovedMessage } from "./upload.ts";

describe("video retention days", () => {
  it("reads VIDEO_RETENTION_DAYS, with 14 for a missing, empty, invalid or non-positive value", () => {
    expect(retentionDaysFrom("7")).toBe(7);
    expect(retentionDaysFrom("30")).toBe(30);
    for (const raw of [undefined, "", " ", "abc", "0", "-3", "Infinity"]) expect(retentionDaysFrom(raw), String(raw)).toBe(DEFAULT_VIDEO_RETENTION_DAYS);
    expect(DEFAULT_VIDEO_RETENTION_DAYS).toBe(14);
  });
  it("the removed-video sentence names the configured days", () => {
    expect(videoRemovedMessage(7)).toBe("The video was removed after 7 days. Re-upload it to make new clips.");
    expect(videoRemovedMessage(14)).toBe("The video was removed after 14 days. Re-upload it to make new clips.");
  });
});
