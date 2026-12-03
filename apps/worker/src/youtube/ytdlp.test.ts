import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

const runMock = vi.hoisted(() => vi.fn());
vi.mock("../media/ffmpeg.js", async (orig) => ({ ...(await orig<typeof import("../media/ffmpeg.js")>()), run: runMock }));

import { overLimitMessage } from "@digestor/core";
import { FfmpegError, FfmpegTimeoutError } from "../media/ffmpeg.js";
import { downloadYouTube, mapInfoJson, mapYtDlpError, sectionTimeoutMs, ytDlpArgs } from "./ytdlp.js";

const fixture = JSON.parse(readFileSync(new URL("../../test/fixtures/ytdlp-info.json", import.meta.url), "utf8"));
/**
 * Recorded 2026-12-02 in the worker container (yt-dlp 2026.10.26), the whole-video arguments plus
 * `--match-filters "duration<=?60"`, against a public ~10 min video (YouTube itself answered "not a bot" from this IP;
 * the filter text comes from yt-dlp's common code, not the extractor): exit 0, this on stdout, nothing on stderr, and
 * no file written (not even the info json).
 */
const durationFilterStdout = readFileSync(new URL("../../test/fixtures/ytdlp-duration-filter-stdout.txt", import.meta.url), "utf8");

describe("mapInfoJson", () => {
  it("maps fields and formats the date", () => {
    expect(mapInfoJson(fixture)).toEqual({
      title: "Building a Small Garden Shed: Time-lapse",
      description: fixture.description,
      channel: "Example Workshop",
      uploadDate: "2026-03-14",
      webpageUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      durationS: 187,
    });
  });
  it("truncates description to 4000 chars", () => {
    expect(mapInfoJson({ ...fixture, description: "x".repeat(5000) }).description).toHaveLength(4000);
  });
  it("tolerates missing fields", () => {
    const m = mapInfoJson({ title: "t" });
    expect(m).toMatchObject({ title: "t", description: "", channel: "", uploadDate: null, durationS: null });
  });
  it("falls back to uploader and null for bad dates", () => {
    const m = mapInfoJson({ title: "t", uploader: "U", upload_date: "garbage" });
    expect(m.channel).toBe("U");
    expect(m.uploadDate).toBeNull();
  });
});

describe("mapYtDlpError", () => {
  it.each([
    ["ERROR: [youtube] x: Sign in to confirm you're not a bot", /upload the file instead/],
    ["ERROR: Private video. Sign in if you've been granted access", /private/],
    ["ERROR: Sign in to confirm your age", /age-restricted/],
    ["This video is age-restricted", /age-restricted/],
    ["ERROR: Video unavailable", /unavailable or was removed/],
    ["[download] File is larger than max-filesize (6000000000 bytes > 5368709120 bytes). Aborting.", /larger than the upload limit/],
    ["[download] x does not pass filter (!is_live), skipping ..", /Live streams can't be processed\. Try again after the stream has ended\./],
    ["something weird", /^Couldn't download this video from YouTube\.$/],
  ])("%s", (stderr, re) => {
    expect(mapYtDlpError(stderr)).toMatch(re);
  });
});

// Texts below were observed from yt-dlp 2026.10.26 in the worker container (2026-10-30): the filter rejection with
// --break-match-filters (exit 101, stdout) and the over-size skip (exit 0, stdout). A real live-stream URL was not
// available, so the live case uses the same "does not pass filter" wording with a hand-written filter name.
describe("mapYtDlpError: a video over the owner's length limit", () => {
  it("the recorded duration-filter skip maps to the limit sentence with the owner's limit, not the live-stream one", () => {
    expect(mapYtDlpError(durationFilterStdout, { maxDurationS: 7200 })).toBe(overLimitMessage(120));
    expect(overLimitMessage(120)).toBe("This video is longer than your limit of 120 minutes.");
  });
  it("without the limit given, reads it from the filter yt-dlp names", () => {
    expect(mapYtDlpError(durationFilterStdout)).toBe(overLimitMessage(1));
    expect(mapYtDlpError(durationFilterStdout.replace("duration<=?60", "duration<=?7200"))).toBe(overLimitMessage(120));
  });
  it("the live filter still gives the live-stream sentence", () => {
    expect(mapYtDlpError("[download] x does not pass filter (!is_live), skipping ..", { maxDurationS: 7200 })).toMatch(/Live streams/);
  });
});

describe("downloadYouTube outcomes", () => {
  it("a video over the length filter (exit 0, no file) fails with the limit sentence, and the filter is passed", async () => {
    const base = path.join(os.tmpdir(), `ytdlp-test-${Math.random().toString(36).slice(2)}`);
    runMock.mockResolvedValueOnce({ stdout: durationFilterStdout, stderr: "" });
    await expect(downloadYouTube("https://youtu.be/x", base, {}, undefined, { maxDurationS: 7200 }))
      .rejects.toThrow(/^This video is longer than your limit of 120 minutes\.$/);
    const args: string[] = runMock.mock.lastCall![1];
    expect(args[args.indexOf("--match-filters") + 1]).toBe("duration<=?7200");
  });

  const out = () => path.join(os.tmpdir(), `ytdlp-test-${Math.random().toString(36).slice(2)}`);

  it("maps a filter rejection (exit 101, text on stdout only) to the live-stream sentence", async () => {
    runMock.mockRejectedValueOnce(new FfmpegError("yt-dlp", 101, "WARNING: no JS runtime"));
    await expect(downloadYouTube("https://youtu.be/x", out())).rejects.toThrow(/Live streams can't be processed/);
  });

  it("maps an over-size skip (exit 0, no video file) to the size sentence and removes the info json", async () => {
    const base = out();
    writeFileSync(`${base}.info.json`, "{}");
    runMock.mockResolvedValueOnce({
      stdout: "[download] File is larger than max-filesize (223779 bytes > 1024 bytes). Aborting.",
      stderr: "",
    });
    await expect(downloadYouTube("https://youtu.be/x", base)).rejects.toThrow(/larger than the upload limit/);
    expect(existsSync(`${base}.info.json`)).toBe(false);
  });

  it("passes the live cookie jar in the data folder, never the mounted file (yt-dlp writes cookies back)", async () => {
    const cookies = `${out()}-cookies.txt`;
    const dataDir = `${out()}-data`;
    writeFileSync(cookies, "# Netscape HTTP Cookie File\n");
    runMock.mockResolvedValueOnce({ stdout: "", stderr: "" });
    await expect(downloadYouTube("https://youtu.be/x", out(), { YTDLP_COOKIES_FILE: cookies, DATA_DIR: dataDir })).rejects.toThrow();
    const args: string[] = runMock.mock.lastCall![1];
    const used = args[args.indexOf("--cookies") + 1]!;
    expect(used).toBe(path.join(dataDir, ".youtube", "cookies.txt"));
    expect(existsSync(used)).toBe(true); // kept for the next run
    expect(readFileSync(cookies, "utf8")).toBe("# Netscape HTTP Cookie File\n");
  });

  it("downloads without cookies (and logs why) when the configured file is missing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    runMock.mockResolvedValueOnce({ stdout: "", stderr: "" });
    await expect(downloadYouTube("https://youtu.be/x", out(), { YTDLP_COOKIES_FILE: "/nope/cookies.txt" })).rejects.toThrow();
    expect(runMock.mock.lastCall![1]).not.toContain("--cookies");
    expect(warn.mock.calls[0]![0]).toMatch(/YTDLP_COOKIES_FILE/);
    warn.mockRestore();
  });

  it("gives the generic sentence, not a raw ENOENT, when yt-dlp produced nothing", async () => {
    runMock.mockResolvedValueOnce({ stdout: "", stderr: "" });
    await expect(downloadYouTube("https://youtu.be/x", out())).rejects.toThrow(/^Couldn't download this video from YouTube\.$/);
  });
});

describe("ytDlpArgs", () => {
  it("a length limit adds a duration match filter (unknown length passes: ingest checks), kept apart from the live filter", () => {
    const args = ytDlpArgs("u", "/o", {}, undefined, undefined, { maxDurationS: 7200 });
    expect(args[args.indexOf("--match-filters") + 1]).toBe("duration<=?7200");
    expect(args[args.indexOf("--break-match-filters") + 1]).toBe("!is_live");
    expect(args.indexOf("--match-filters")).toBeLessThan(args.indexOf("--"));
  });
  it("no limit, or a section (the filter would see the whole stream's length), adds no duration filter", () => {
    expect(ytDlpArgs("u", "/o", {})).not.toContain("--match-filters");
    expect(ytDlpArgs("u", "/o", {}, undefined, { startS: 0, endS: 60 }, { maxDurationS: 7200 })).not.toContain("--match-filters");
  });
  it("ytdlp args include size cap and live filter", () => {
    const args = ytDlpArgs("https://youtu.be/x", "/tmp/out", { MAX_UPLOAD_GB: "2" });
    expect(args).toContain("--no-playlist");
    expect(args[args.indexOf("--max-filesize") + 1]).toBe("2G");
    expect(args[args.indexOf("--break-match-filters") + 1]).toBe("!is_live");
    expect(args.slice(-2)).toEqual(["--", "https://youtu.be/x"]);
    expect(args).not.toContain("--cookies");
  });
  it("solves YouTube's JS challenges with the container's node (deno isn't installed)", () => {
    const args = ytDlpArgs("u", "/o", {});
    expect(args[args.indexOf("--js-runtimes") + 1]).toBe("node");
  });
  it("adds --cookies when given a cookies file", () => {
    const args = ytDlpArgs("u", "/o", {}, "/tmp/c.txt");
    expect(args[args.indexOf("--cookies") + 1]).toBe("/tmp/c.txt");
    expect(args.indexOf("--cookies")).toBeLessThan(args.indexOf("--"));
  });
  it("a section downloads only that range, keeps the cookies and the live filter, and drops the whole-video size cap", () => {
    const args = ytDlpArgs("u", "/o", {}, "/tmp/c.txt", { startS: 11879, endS: 12025 });
    expect(args[args.indexOf("--download-sections") + 1]).toBe("*11879-12025");
    expect(args.indexOf("--download-sections")).toBeLessThan(args.indexOf("--"));
    expect(args[args.indexOf("--cookies") + 1]).toBe("/tmp/c.txt");
    expect(args[args.indexOf("--break-match-filters") + 1]).toBe("!is_live");
    expect(args).not.toContain("--force-keyframes-at-cuts");
    expect(args).not.toContain("--max-filesize");
    // Verified 2026-11-13 (yt-dlp 2026.10.26, an 8 h plenary stream, a 137 s section): the https DASH files took
    // 2 min 49 s; the HLS format the plain selector picked (itag 616) wrote nothing in 25 min.
    // No protocol-less fallback: a video without https formats fails at once instead of stalling on HLS.
    expect(args[args.indexOf("-f") + 1]).toBe("bv*[height<=1080][protocol=https]+ba[protocol=https]/b[height<=1080][protocol=https]");
    expect(args.slice(-2)).toEqual(["--", "u"]);
  });
  it("no section: the whole video, byte for byte as before", () => {
    expect(ytDlpArgs("u", "/o", { MAX_UPLOAD_GB: "5" }, "/c.txt")).toEqual([
      "--js-runtimes", "node", "--cookies", "/c.txt", "-f", "bv*[height<=1080]+ba/b[height<=1080]", "--merge-output-format", "mp4",
      "--no-playlist", "--max-filesize", "5G", "--break-match-filters", "!is_live", "--write-info-json", "--no-progress",
      "-o", "/o.%(ext)s", "--", "u",
    ]);
  });
  it("a section run gets a time limit (4 × its length, at least 10 min) and kills yt-dlp's ffmpeg with it; a whole video 4 h", async () => {
    expect(sectionTimeoutMs({ startS: 0, endS: 137 })).toBe(600_000);
    expect(sectionTimeoutMs({ startS: 100, endS: 100 + 30 * 60 })).toBe(7_200_000);
    runMock.mockResolvedValueOnce({ stdout: "", stderr: "" });
    await downloadYouTube("https://youtu.be/x", path.join(os.tmpdir(), "ytdlp-t1"), {}, { startS: 0, endS: 137 }).catch(() => {});
    expect(runMock.mock.lastCall![2]).toEqual({ timeoutMs: 600_000, killGroup: true });
    runMock.mockResolvedValueOnce({ stdout: "", stderr: "" });
    await downloadYouTube("https://youtu.be/x", path.join(os.tmpdir(), "ytdlp-t2"), {}).catch(() => {});
    expect(runMock.mock.lastCall![2]).toEqual({ timeoutMs: 4 * 3_600_000, killGroup: true });
  });
  it("a whole video that runs out of time fails with the slow-video sentence", async () => {
    runMock.mockRejectedValueOnce(new FfmpegTimeoutError("yt-dlp", 4 * 3_600_000, "[download] ..."));
    await expect(downloadYouTube("https://youtu.be/x", path.join(os.tmpdir(), "ytdlp-t4"), {}))
      .rejects.toThrow(/^YouTube is sending this video too slowly\. Please try again later\.$/);
  });
  it("a failed download removes its partial files and keeps the folder's other files", async () => {
    const dir = path.join(os.tmpdir(), `ytdlp-left-${Math.random().toString(36).slice(2)}`);
    mkdirSync(dir);
    for (const f of ["original.mp4.part", "original.f137.mp4", "original.f140.m4a.part", "audio.mp3", "originalx.mp4"]) writeFileSync(path.join(dir, f), "x");
    runMock.mockRejectedValueOnce(new FfmpegError("yt-dlp", 1, "ERROR: unable to download video data: HTTP Error 403"));
    await expect(downloadYouTube("https://youtu.be/x", path.join(dir, "original"), {})).rejects.toThrow(/Couldn't download/);
    for (const f of ["original.mp4.part", "original.f137.mp4", "original.f140.m4a.part"]) expect(existsSync(path.join(dir, f))).toBe(false);
    expect(existsSync(path.join(dir, "audio.mp3"))).toBe(true);
    expect(existsSync(path.join(dir, "originalx.mp4"))).toBe(true);
  });
  it("a section that runs out of time fails with the slow-part sentence", async () => {
    runMock.mockRejectedValueOnce(new FfmpegTimeoutError("yt-dlp", 600_000, "[download] ..."));
    await expect(downloadYouTube("https://youtu.be/x", path.join(os.tmpdir(), "ytdlp-t3"), {}, { startS: 0, endS: 137 }))
      .rejects.toThrow(/^YouTube is sending this part too slowly\. Please try again later\.$/);
  });
  it("passes the section through downloadYouTube", async () => {
    runMock.mockResolvedValueOnce({ stdout: "", stderr: "" });
    await expect(downloadYouTube("https://youtu.be/x", path.join(os.tmpdir(), "ytdlp-section"), {}, { startS: 0, endS: 140 })).rejects.toThrow();
    const args: string[] = runMock.mock.lastCall![1];
    expect(args[args.indexOf("--download-sections") + 1]).toBe("*0-140");
  });
  it("defaults the cap to 5 GB and ignores bad values", () => {
    expect(ytDlpArgs("u", "/o", {})[ytDlpArgs("u", "/o", {}).indexOf("--max-filesize") + 1]).toBe("5G");
    const bad = ytDlpArgs("u", "/o", { MAX_UPLOAD_GB: "abc" });
    expect(bad[bad.indexOf("--max-filesize") + 1]).toBe("5G");
  });
});
