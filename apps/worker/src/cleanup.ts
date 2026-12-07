import type { ChromaClient } from "chromadb";
import { retentionDaysFrom } from "@digestor/core";
import { deleteSessionIndex } from "./search/index.js";
import { releaseReadyAudio, type AudioDeps } from "./pipeline/audio.js";
import { deleteAskThreads, deleteChunksOfRemovedVideos, deleteExpiredAuthSessions, deletePipelineRun, getRunningAnalysis, listSessionsWithExpiredVideo, updateSession, type Db, type LocalStorage, type Stage } from "@digestor/core/server";

/** pg-boss queue for the daily video retention clean-up (scheduled 03:00 UTC in main.ts). */
export const CLEANUP_QUEUE = "maintenance.cleanup";
export const CLEANUP_CRON = "0 3 * * *";

/** Stages where a job may still be reading or writing the session's files: never deleted. */
const PROCESSING_STAGES: ReadonlySet<Stage> = new Set<Stage>([
  "downloading",
  "preparing",
  "transcribing",
  "naming_speakers",
  "understanding",
  "indexing",
  "finding_topics",
  "finding_moments",
  "writing_briefing",
  "preparing_preview",
]);

export type CleanupDeps = {
  db: Db;
  storage: Pick<LocalStorage, "removeVideoFiles">;
  /** Transcript search index: the Postgres chunks always go with the video; Chroma's collection too when it is given. */
  chroma?: ChromaClient;
};

/**
 * Removes the source video (`original.*`, `audio.mp3`, `proxy.mp4`) of sessions older than `days`, then their pipeline
 * run row (it holds the journalist's context answers), their Ask threads (schema `ask_graph`) and search index, then
 * sets `videoDeletedAt`. Rows, thumbnails and rendered `clips/` stay. `videoDeletedAt` goes last, so a
 * failed step leaves the session a candidate for the next run.
 */
export async function runVideoRetention(deps: CleanupDeps, days: number): Promise<{ removed: number }> {
  const expired = await listSessionsWithExpiredVideo(deps.db, days);
  let removed = 0;
  for (const session of expired) {
    if (PROCESSING_STAGES.has(session.stage) || session.stage === "awaiting_context") continue;
    try {
      if (await getRunningAnalysis(deps.db, session.id)) continue; // a re-analysis is mid-run
      await deps.storage.removeVideoFiles(session.id);
      await deletePipelineRun(deps.db, session.id);
      // Ask's paused answers keep transcript text in their LangGraph checkpoints: they go with the index.
      await deleteAskThreads(deps.db, session.id);
      try {
        await deleteSessionIndex(deps, session.id);
      } catch (err) {
        // Either store's delete can fail (Postgres goes first, then Chroma): leave `videoDeletedAt` unset so the next run
        // deletes what is left of the index (the steps above are idempotent).
        console.error(`cleanup: could not delete the search index of session ${session.id}; the next run tries again`, err);
        continue;
      }
      await updateSession(deps.db, session.id, { videoDeletedAt: new Date() });
      removed++;
    } catch (err) {
      console.error(`cleanup: could not remove the video of session ${session.id}`, err);
    }
  }
  return { removed };
}

/** VIDEO_RETENTION_DAYS from the environment (default 14); invalid or non-positive values fall back to the default (core `retentionDaysFrom`, as the web reads it). */
export function videoRetentionDays(env: NodeJS.ProcessEnv = process.env): number {
  return retentionDaysFrom(env.VIDEO_RETENTION_DAYS);
}

export type DailyCleanupDeps = CleanupDeps & { storage: CleanupDeps["storage"] & AudioDeps["storage"] };

/**
 * The daily `maintenance.cleanup` job: releases leftover `audio.mp3` of ready sessions, then the video retention, then
 * deletes leftover transcript chunks of videos already removed, then purges expired sign-ins (`auth_sessions`). Each part runs even when another failed (a DB error in one never skips the
 * others); a failure is rethrown afterwards so the job shows as failed (every part is safe to repeat).
 */
export async function runDailyCleanup(
  deps: DailyCleanupDeps,
  days: number,
  parts: {
    releaseReadyAudio: typeof releaseReadyAudio;
    runVideoRetention: typeof runVideoRetention;
    deleteChunksOfRemovedVideos: (db: Db) => Promise<number>;
    deleteExpiredAuthSessions: (db: Db) => Promise<number>;
  } = { releaseReadyAudio, runVideoRetention, deleteChunksOfRemovedVideos, deleteExpiredAuthSessions },
): Promise<{ released: number; removed: number; chunksPurged: number; signInsPurged: number }> {
  const failures: unknown[] = [];
  let released = 0;
  let removed = 0;
  let chunksPurged = 0;
  let signInsPurged = 0;
  try {
    released = (await parts.releaseReadyAudio(deps)).released;
    if (released > 0) console.log(`cleanup: released audio.mp3 of ${released} ready session(s)`);
  } catch (err) {
    console.error("cleanup: could not release the audio of ready sessions", err);
    failures.push(err);
  }
  try {
    removed = (await parts.runVideoRetention(deps, days)).removed;
    console.log(`cleanup: removed the video of ${removed} session(s) older than ${days} day(s)`);
  } catch (err) {
    console.error("cleanup: the video retention failed", err);
    failures.push(err);
  }
  try {
    chunksPurged = await parts.deleteChunksOfRemovedVideos(deps.db);
    if (chunksPurged > 0) console.log(`cleanup: deleted ${chunksPurged} transcript chunk(s) of videos already removed`);
  } catch (err) {
    console.error("cleanup: could not delete the transcript chunks of removed videos", err);
    failures.push(err);
  }
  try {
    signInsPurged = await parts.deleteExpiredAuthSessions(deps.db);
    if (signInsPurged > 0) console.log(`cleanup: purged ${signInsPurged} expired sign-in(s)`);
  } catch (err) {
    console.error("cleanup: could not purge expired sign-ins", err);
    failures.push(err);
  }
  if (failures.length > 0) throw new AggregateError(failures, "maintenance.cleanup: a part failed (see the log)");
  return { released, removed, chunksPurged, signInsPurged };
}
