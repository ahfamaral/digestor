import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { loadSessionFor, viewerMayRead } from "@/lib/access";
import { requireUser } from "@/lib/currentUser";
import { isUuid } from "@/lib/ids";
import { errorResponse } from "@/lib/http";
import { getServer } from "@/lib/server";
import { contentDisposition, safeBaseName, subtitleText } from "@/lib/subtitleFiles";
import { getClip, getMoment, listTracks, type Session } from "@digestor/core/server";

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const LANG = "[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*";
type Kind = "proxy" | "audio" | "frame" | "thumb" | "render" | "burned" | "subtitle";
/**
 * Allow-list of servable files. Groups, in order: clip id (if any; for `thumbs/` it is the moment id), track language (if
 * any), extension.
 */
const ALLOWED: { re: RegExp; kind: Kind }[] = [
  { re: /^proxy\.(mp4)$/, kind: "proxy" },
  { re: /^audio\.(mp3)$/, kind: "audio" },
  { re: /^names\/([A-Za-z0-9_-]{1,64})\.(jpg)$/, kind: "frame" },
  { re: new RegExp(`^thumbs/(${UUID})\\.(jpg)$`, "i"), kind: "thumb" },
  { re: new RegExp(`^clips/(${UUID})\\.(mp4|m4a)$`, "i"), kind: "render" },
  { re: new RegExp(`^clips/(${UUID})\\.(${LANG})\\.burned\\.(mp4)$`, "i"), kind: "burned" },
  { re: new RegExp(`^clips/(${UUID})\\.(${LANG})\\.(srt|vtt)$`, "i"), kind: "subtitle" },
];
const CONTENT_TYPES: Record<string, string> = {
  mp4: "video/mp4",
  m4a: "audio/mp4",
  mp3: "audio/mpeg",
  jpg: "image/jpeg",
  srt: "application/x-subrip; charset=utf-8",
  vtt: "text/vtt; charset=utf-8",
};

type Match = { file: string; kind: Kind; clipId: string | null; lang: string | null; ext: string };

/** Joins the raw (still-encoded) catch-all segments; the allow-list then validates the whole path. */
function matchFile(segments: string[]): Match | null {
  let file: string;
  try {
    file = segments.map(decodeURIComponent).join("/");
  } catch {
    return null;
  }
  for (const { re, kind } of ALLOWED) {
    const m = re.exec(file);
    if (!m) continue;
    const groups = m.slice(1) as string[];
    const ext = groups.pop()!.toLowerCase();
    const withClip = kind !== "proxy" && kind !== "audio" && kind !== "frame";
    return { file, kind, clipId: withClip ? groups[0]!.toLowerCase() : null, lang: kind === "burned" || kind === "subtitle" ? groups[1]! : null, ext };
  }
  return null;
}

/** Single-range parser: `bytes=a-b`, `bytes=a-`, `bytes=-n`. Returns null when invalid or unsatisfiable. */
function parseRange(header: string, size: number): { start: number; end: number } | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === "" && m[2] === "")) return null;
  if (m[1] === "") {
    const suffix = Number(m[2]);
    if (suffix === 0 || size === 0) return null;
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(m[1]);
  const end = m[2] === "" ? size - 1 : Number(m[2]);
  if (start > end || start >= size) return null;
  return { start, end: Math.min(end, size - 1) };
}

/** The clip's moment title (the download name), or "clip" when the clip, its moment or its title is gone. */
async function clipTitle(clipId: string): Promise<string> {
  const { db } = getServer();
  const clip = await getClip(db, clipId);
  const moment = clip?.momentId ? await getMoment(db, clip.momentId) : null;
  return moment?.title ?? "clip";
}

/**
 * SRT / VTT are rendered from the track's cues on every request, so they are always current (no file on disk). An
 * outdated track (built for an older cut, R27) has none: its times no longer match the clip.
 */
async function subtitleResponse(session: Session, match: Match, download: boolean): Promise<Response> {
  const { db } = getServer();
  const clip = await getClip(db, match.clipId!);
  if (!clip || clip.sessionId !== session.id || clip.ownerId !== session.ownerId) return errorResponse(404, "Not found.");
  const lang = match.lang!.toLowerCase();
  const track = (await listTracks(db, clip.id)).find((t) => t.language.toLowerCase() === lang);
  const text = track ? subtitleText(track, clip, match.ext as "srt" | "vtt") : null;
  if (!track || text === null) return errorResponse(404, "Not found.");
  const headers = new Headers({ "Content-Type": CONTENT_TYPES[match.ext]! });
  if (download) headers.set("Content-Disposition", contentDisposition(`${safeBaseName(await clipTitle(clip.id))}.${track.language}.${match.ext}`));
  return new Response(text, { status: 200, headers });
}

/**
 * Streams bytes [start, end] of a file. Unlike `Readable.toWeb`, a cancel (the client dropped the request)
 * destroys the fs stream, closing the file, and fs events arriving after that are ignored instead of
 * throwing "Controller is already closed".
 */
function fileStream(fullPath: string, range: { start: number; end: number }): ReadableStream<Uint8Array> {
  const file = createReadStream(fullPath, range);
  let done = false;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      file.on("data", (chunk) => {
        if (done) return;
        controller.enqueue(chunk as Buffer);
        if ((controller.desiredSize ?? 0) <= 0) file.pause(); // backpressure: wait for pull()
      });
      file.on("end", () => {
        if (done) return;
        done = true;
        controller.close();
      });
      file.on("error", (err) => {
        if (done) return;
        done = true;
        controller.error(err);
      });
    },
    pull() {
      file.resume();
    },
    cancel() {
      done = true;
      file.destroy();
    },
  });
}

/**
 * GET /api/files/<sessionId>/<path…>[?download=1] — streams session media with HTTP Range support. The session's owner
 * reaches every allowed file; on a public session anyone signed in reaches the preview, audio, thumbnails and frames,
 * never `clips/` (`viewerMayRead`) and never with `download=1`. Anything else is the same 404 as a missing file.
 */
export async function GET(req: Request, ctx: { params: Promise<{ id: string; file: string[] }> }): Promise<Response> {
  const who = await requireUser(req);
  if ("error" in who) return who.error;
  const { id, file: segments } = await ctx.params;
  const match = matchFile(segments);
  if (!isUuid(id) || !match) return errorResponse(404, "Not found.");
  const found = await loadSessionFor(getServer().db, who.user, id, "read");
  if ("error" in found || (found.access !== "owner" && !viewerMayRead(match.file))) return errorResponse(404, "Not found.");

  const download = new URL(req.url).searchParams.get("download") === "1";
  // Downloads are the owner's: a viewer may play the preview but never save it as an attachment.
  if (download && found.access !== "owner") return errorResponse(404, "Not found.");
  if (match.kind === "subtitle") return subtitleResponse(found.session, match, download);

  const { storage } = getServer();
  const fullPath = storage.pathOf(storage.key(id, match.file));
  let size: number;
  try {
    const st = await stat(fullPath);
    if (!st.isFile()) return errorResponse(404, "Not found.");
    size = st.size;
  } catch {
    return errorResponse(404, "Not found.");
  }

  const headers = new Headers({ "Content-Type": CONTENT_TYPES[match.ext]!, "Accept-Ranges": "bytes" });
  if (download) {
    const base = match.clipId ? safeBaseName(await clipTitle(match.clipId)) : "clip";
    headers.set("Content-Disposition", contentDisposition(`${match.lang ? `${base}.${match.lang}` : base}.${match.ext}`));
  }

  const rangeHeader = req.headers.get("range");
  let status = 200;
  let range = { start: 0, end: size - 1 };
  if (rangeHeader !== null) {
    const parsed = parseRange(rangeHeader, size);
    if (!parsed) return errorResponse(416, "Range not satisfiable.", { "Content-Range": `bytes */${size}` });
    range = parsed;
    status = 206;
    headers.set("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
  }
  headers.set("Content-Length", String(size === 0 ? 0 : range.end - range.start + 1));
  if (size === 0) return new Response(null, { status, headers });

  return new Response(fileStream(fullPath, range), { status, headers });
}
