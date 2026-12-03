import { existsSync } from "node:fs";
import { readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { overLimitMessage } from "@digestor/core";
import { FfmpegError, FfmpegTimeoutError, run } from "../media/ffmpeg.js";
import { withYouTubeCookies } from "./cookieJar.js";

export type YouTubeMetadata = {
  title: string;
  description: string;
  channel: string;
  uploadDate: string | null;
  webpageUrl: string;
  durationS: number | null;
};

export class YouTubeDownloadError extends Error {
  constructor(message: string, readonly stderr: string) {
    super(message);
    this.name = "YouTubeDownloadError";
  }
}

const str = (v: unknown) => (typeof v === "string" ? v : "");

export function mapInfoJson(info: unknown): YouTubeMetadata {
  const i = (info && typeof info === "object" ? info : {}) as Record<string, unknown>;
  const d = /^(\d{4})(\d{2})(\d{2})$/.exec(str(i.upload_date));
  return {
    title: str(i.title),
    description: str(i.description).slice(0, 4000),
    channel: str(i.channel) || str(i.uploader),
    uploadDate: d ? `${d[1]}-${d[2]}-${d[3]}` : null,
    webpageUrl: str(i.webpage_url),
    durationS: typeof i.duration === "number" && Number.isFinite(i.duration) ? i.duration : null,
  };
}

/** A section that runs past its time limit (`sectionTimeoutMs`). */
export const SLOW_SECTION_MESSAGE = "YouTube is sending this part too slowly. Please try again later.";

/** A section download may take 4 × its length (YouTube serves it at about playback speed), and at least 10 minutes. */
export function sectionTimeoutMs(section: VideoSection): number {
  return Math.max(10 * 60_000, 4 * (section.endS - section.startS) * 1000);
}

/**
 * A whole video may take 4 hours. The size cap bounds what is fetched, and YouTube usually serves a whole video faster
 * than playback; the limit only stops a run that stalls, since it holds the process's one YouTube slot meanwhile.
 */
export const WHOLE_VIDEO_TIMEOUT_MS = 4 * 60 * 60_000;

/** A whole video that runs past `WHOLE_VIDEO_TIMEOUT_MS`. */
export const SLOW_VIDEO_MESSAGE = "YouTube is sending this video too slowly. Please try again later.";

const LIVE_MESSAGE = "Live streams can't be processed. Try again after the stream has ended.";

/**
 * The fallback when yt-dlp's output names no known cause: maybe a network blip or a YouTube 5xx, so the pipeline retries
 * it (every other message here is YouTube's verdict, which a retry can't change).
 */
export const DOWNLOAD_FAILED_MESSAGE = "Couldn't download this video from YouTube.";

/** What a download may be limited to: the owner's longest video, in seconds (`users.max_video_minutes` × 60). */
export type DownloadLimits = { maxDurationS?: number };

/**
 * yt-dlp skipping a video over the duration match filter (`ytDlpArgs`). Recorded 2026-12-02 (yt-dlp 2026.10.26): exit 0,
 * "[download] <title> does not pass filter (duration<=?<seconds>), skipping .." on stdout, no file written.
 */
const DURATION_FILTER = /does not pass filter \(duration<=\?(\d+)\)/i;

export function mapYtDlpError(stderr: string, limits: DownloadLimits = {}): string {
  if (!/confirm your age/i.test(stderr) && /Sign in to confirm|not a bot/i.test(stderr))
    return "YouTube blocked this download from the server. Download the video yourself and upload the file instead.";
  if (/Private video/i.test(stderr)) return "This video is private.";
  if (/confirm your age|age-restricted/i.test(stderr)) return "This video is age-restricted and can't be downloaded.";
  if (/File is larger than max-filesize/i.test(stderr)) return "This video is larger than the upload limit.";
  // Before the live check: both are "does not pass filter", the duration one names its filter.
  const overLimit = DURATION_FILTER.exec(stderr);
  if (overLimit) return overLimitMessage(Math.round((limits.maxDurationS ?? Number(overLimit[1])) / 60));
  if (/does not pass filter|due to --break-match-filter/i.test(stderr))
    return LIVE_MESSAGE;
  if (/Video unavailable/i.test(stderr)) return "This video is unavailable or was removed.";
  return DOWNLOAD_FAILED_MESSAGE;
}

/** MAX_UPLOAD_GB (default 5) also caps what yt-dlp may download. */
function maxFilesizeGb(env: NodeJS.ProcessEnv): number {
  const n = Number(env.MAX_UPLOAD_GB);
  return Number.isFinite(n) && n > 0 ? n : 5;
}

/** Part of a video, whole seconds from its start (a speech clipped from the monitor). */
export type VideoSection = { startS: number; endS: number };

export function ytDlpArgs(
  url: string, outPathNoExt: string, env: NodeJS.ProcessEnv = process.env, cookiesPath?: string, section?: VideoSection,
  limits: DownloadLimits = {},
): string[] {
  // A video over the owner's limit is skipped before any byte is fetched. `?` lets an unknown length through (ingest
  // checks the probed length anyway: it is the authority). Not for a section: the filter would see the whole stream.
  const durationFilter = !section && limits.maxDurationS !== undefined ? ["--match-filters", `duration<=?${limits.maxDurationS}`] : [];
  return [
    // yt-dlp needs a JS runtime to solve YouTube's challenges; it only looks for deno unless told otherwise.
    "--js-runtimes", "node",
    ...(cookiesPath ? ["--cookies", cookiesPath] : []),
    // A section is read by ffmpeg straight from YouTube: from the plain https (DASH) files it seeks at once; from the
    // HLS playlist YouTube offers for long streams (itag 616) it crawled for 25 min without writing a byte (2026-11-13).
    // No protocol-less fallback for a section: without https formats yt-dlp fails at once (a friendly message) instead
    // of stalling on HLS while it holds the process's one YouTube slot (`withYouTubeCookies`).
    "-f", section ? "bv*[height<=1080][protocol=https]+ba[protocol=https]/b[height<=1080][protocol=https]" : "bv*[height<=1080]+ba/b[height<=1080]",
    "--merge-output-format", "mp4",
    "--no-playlist",
    // A section is cut by ffmpeg at the nearest keyframe (no --force-keyframes-at-cuts: re-encoding is slow, and the
    // transcript shows where the speech really starts). The size cap is for whole videos: a section is short by
    // construction, and the cap would compare against the whole stream's size.
    ...(section ? ["--download-sections", `*${section.startS}-${section.endS}`] : ["--max-filesize", `${maxFilesizeGb(env)}G`]),
    // A skip, not a stop: yt-dlp exits 0 with the filter on stdout (`mapYtDlpError`), unlike the live filter's exit 101.
    ...durationFilter,
    "--break-match-filters", "!is_live",
    "--write-info-json",
    "--no-progress",
    "-o", `${outPathNoExt}.%(ext)s`,
    "--",
    url,
  ];
}

/** Removes what a failed run left beside `outPathNoExt` (`original.mp4.part`, `original.f137.mp4`, ...), up to the size cap. */
async function removeLeftovers(outPathNoExt: string): Promise<void> {
  const dir = path.dirname(outPathNoExt);
  const prefix = `${path.basename(outPathNoExt)}.`;
  const names = await readdir(dir).catch(() => [] as string[]);
  await Promise.all(names.filter((n) => n.startsWith(prefix)).map((n) => rm(path.join(dir, n), { force: true, recursive: true }).catch(() => {})));
}

export async function downloadYouTube(
  url: string,
  outPathNoExt: string,
  env: NodeJS.ProcessEnv = process.env,
  section?: VideoSection,
  limits: DownloadLimits = {},
): Promise<{ videoPath: string; metadata: YouTubeMetadata }> {
  const infoPath = `${outPathNoExt}.info.json`;
  let output = "";
  try {
    // The live cookie jar (`cookieJar.ts`): yt-dlp keeps YouTube's refreshed cookies in it, one run at a time.
    await withYouTubeCookies(env, async (cookies) => {
      try {
        // Either run has a time limit that kills yt-dlp's process group (its ffmpeg child too): a stalled run must not
        // hold the slot forever. A section gets 4 × its length; a whole video a generous fixed limit.
        const { stdout, stderr } = await run(
          "yt-dlp", ytDlpArgs(url, outPathNoExt, env, cookies, section, limits),
          { timeoutMs: section ? sectionTimeoutMs(section) : WHOLE_VIDEO_TIMEOUT_MS, killGroup: true },
        );
        output = `${stdout}\n${stderr}`;
      } catch (err) {
        // Verified against yt-dlp 2026.10.26: --break-match-filters rejecting a live stream exits 101 with the
        // "does not pass filter" text on stdout (which run() does not keep in the error), so the exit code is the signal.
        if (err instanceof FfmpegTimeoutError) throw new YouTubeDownloadError(section ? SLOW_SECTION_MESSAGE : SLOW_VIDEO_MESSAGE, err.stderrTail);
        if (err instanceof FfmpegError && err.code === 101) throw new YouTubeDownloadError(LIVE_MESSAGE, err.stderrTail);
        const stderr = err instanceof FfmpegError ? err.stderrTail : String(err);
        if (cookies && /Sign in to confirm|not a bot/i.test(stderr)) {
          console.warn("[youtube] blocked even with YTDLP_COOKIES_FILE: the cookies may have expired; export fresh ones (docs/deploy.md).");
        }
        throw new YouTubeDownloadError(mapYtDlpError(stderr, limits), stderr);
      }
    });
    // An over-size file is a *skip*: yt-dlp exits 0, prints "File is larger than max-filesize" on stdout and writes
    // only the info json. So is a video over the duration filter (no info json either).
    if (!existsSync(`${outPathNoExt}.mp4`)) throw new YouTubeDownloadError(mapYtDlpError(output, limits), output.slice(-2000));
    const metadata = mapInfoJson(JSON.parse(await readFile(infoPath, "utf8")));
    return { videoPath: `${outPathNoExt}.mp4`, metadata };
  } catch (err) {
    // The session fails here (the step stops), or a retry downloads again from scratch: partial files would otherwise
    // wait for retention, 14 days.
    await removeLeftovers(outPathNoExt);
    throw err;
  } finally {
    await rm(infoPath, { force: true });
  }
}
