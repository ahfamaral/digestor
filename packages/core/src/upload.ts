/** Upload rules shared by the upload route and the UI copy, so they can't drift. */
export const VIDEO_EXTENSIONS = ["mp4", "mov", "mkv", "webm"] as const;
export const AUDIO_EXTENSIONS = ["mp3", "m4a", "wav"] as const;

export const UPLOAD_UNSUPPORTED = "Unsupported file type. Use MP4, MOV, MKV, WebM, MP3, M4A or WAV.";
export const AUDIO_ONLY_WARNING = "This file has no video. Clips will show a waveform instead of a picture.";
export const AUDIO_ONLY_CHECKBOX = "I understand clips from this file will have no video picture.";

export const isAudioExtension = (ext: string): boolean => (AUDIO_EXTENSIONS as readonly string[]).includes(ext);
export const isUploadExtension = (ext: string): boolean => isAudioExtension(ext) || (VIDEO_EXTENSIONS as readonly string[]).includes(ext);

/** A video longer than its owner's limit (`users.max_video_minutes`): the worker fails it and refunds its reservation. */
export const overLimitMessage = (minutes: number): string => `This video is longer than your limit of ${minutes} minutes.`;

/** `VIDEO_RETENTION_DAYS` when unset or invalid. */
export const DEFAULT_VIDEO_RETENTION_DAYS = 14;

/**
 * `VIDEO_RETENTION_DAYS` (default 14): invalid or non-positive values fall back to the default. The one parser for the
 * worker's clean-up and the web's copy, so the days a message names are the days the clean-up uses.
 */
export function retentionDaysFrom(raw: string | undefined): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_VIDEO_RETENTION_DAYS;
}

/**
 * Shown wherever a clip would need the source video after retention removed it (API 409s, disabled Play), naming the
 * configured `VIDEO_RETENTION_DAYS`.
 */
export const videoRemovedMessage = (days: number): string => `The video was removed after ${days} days. Re-upload it to make new clips.`;

/** Spoken-language overrides offered at upload (AssemblyAI `language_code`); empty = detect automatically. Labels live in the web catalogue. */
export const SPOKEN_LANGUAGE_CODES = ["pt", "en", "es", "fr", "de", "it"] as const;
export type SpokenLanguageCode = (typeof SPOKEN_LANGUAGE_CODES)[number];
export const isSpokenLanguageCode = (v: unknown): v is SpokenLanguageCode => (SPOKEN_LANGUAGE_CODES as readonly unknown[]).includes(v);
export const LANGUAGE_PICK_ERROR = "Pick a language from the list.";
