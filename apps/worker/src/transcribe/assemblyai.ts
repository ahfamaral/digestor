import { AssemblyAI } from "assemblyai";
import { TranscriptSchema, type Transcript, type Word } from "@digestor/core";

export interface Transcriber {
  /** `fallbackDurationMs` (the probed video duration) is used when the vendor doesn't report the audio duration. */
  transcribe(audioPath: string, fallbackDurationMs?: number, opts?: TranscribeOptions): Promise<Transcript>;
}

/** `languageCode`: the spoken language the user picked at upload; absent means detect it. */
export type TranscribeOptions = { languageCode?: string };

/**
 * A transcriber built on first use (so a missing API key fails the job, not the worker start) that forwards every
 * argument, the upload's language included.
 */
export function deferredTranscriber(get: () => Transcriber): Transcriber {
  return { transcribe: async (audioPath, fallbackDurationMs, opts) => get().transcribe(audioPath, fallbackDurationMs, opts) };
}

/** The vendor rejected the file. `message` is the vendor's text: for logs and routing only, never shown to the user. */
export class TranscriptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TranscriptionError";
  }
}

type RawWord = {
  text: string;
  start: number;
  end: number;
  confidence: number;
  speaker?: string | null;
};

export type RawTranscript = {
  status?: string;
  error?: string | null;
  language_code?: string | null;
  language_confidence?: number | null;
  audio_duration?: number | null;
  words?: RawWord[] | null;
};

export function throwIfError(raw: RawTranscript): void {
  if (raw.status === "error") {
    const vendor = raw.error ?? "no error text";
    console.error(`[assemblyai] transcription failed: ${vendor}`);
    throw new TranscriptionError(vendor);
  }
}

/**
 * AssemblyAI names regional variants (`en_us`, `en_uk`, `en_au`, `de_ch`) and answers `en_us` when asked for `en`. The app
 * knows base languages only: a stored `en_us` shows as a raw code and makes English subtitles of an English video a translation.
 */
const baseLanguage = (code: string): string => code.split("_")[0]!;

/** Words are clamped to the audio duration; without `audio_duration`, `fallbackDurationMs` is used (not 0, which would drop every word). */
export function mapAssemblyAI(raw: RawTranscript, fallbackDurationMs = 0): Transcript {
  const durationMs = raw.audio_duration != null ? Math.round(raw.audio_duration * 1000) : Math.round(fallbackDurationMs);
  const words: Word[] = [];
  for (const w of raw.words ?? []) {
    const startMs = Math.min(Math.max(Math.round(w.start), 0), durationMs);
    const endMs = Math.min(Math.max(Math.round(w.end), 0), durationMs);
    if (endMs <= startMs) continue;
    words.push({
      text: w.text,
      startMs,
      endMs,
      speaker: w.speaker ?? "?",
      confidence: w.confidence,
    });
  }
  words.sort((a, b) => a.startMs - b.startMs);
  return TranscriptSchema.parse({
    language: baseLanguage(raw.language_code ?? "und"),
    languageConfidence: raw.language_confidence ?? 1,
    durationMs,
    words,
  });
}

/** The request: language detection by default; with a picked language, `language_code` instead (never both). */
export function buildTranscribeParams(audio: string, opts: TranscribeOptions = {}) {
  return {
    audio,
    speaker_labels: true,
    ...(opts.languageCode ? { language_code: opts.languageCode } : { language_detection: true }),
    punctuate: true,
    format_text: true,
  };
}

/**
 * How long to wait for AssemblyAI to finish: 3 × the recording, at least an hour. The SDK otherwise polls forever, and a
 * transcript stuck `queued`/`processing` would hold the worker's one `session.start` slot (every later upload waits).
 * Past the limit the SDK throws "Polling timeout": a transient error, so the job retries and the last attempt fails the session.
 */
export function pollingTimeoutMs(durationMs?: number): number {
  return Math.max(60 * 60_000, 3 * (durationMs ?? 0));
}

export class AssemblyAITranscriber implements Transcriber {
  private client: AssemblyAI;

  constructor(apiKey: string) {
    this.client = new AssemblyAI({ apiKey });
  }

  async transcribe(audioPath: string, fallbackDurationMs?: number, opts?: TranscribeOptions): Promise<Transcript> {
    const raw = await this.client.transcripts.transcribe(buildTranscribeParams(audioPath, opts), {
      pollingTimeout: pollingTimeoutMs(fallbackDurationMs),
    });
    throwIfError(raw as RawTranscript);
    return mapAssemblyAI(raw as RawTranscript, fallbackDurationMs);
  }
}

export class FakeTranscriber implements Transcriber {
  /** What each call got, for assertions. */
  readonly calls: { audioPath: string; fallbackDurationMs?: number; opts?: TranscribeOptions }[] = [];

  constructor(private readonly transcript: Transcript) {}

  async transcribe(audioPath: string, fallbackDurationMs?: number, opts?: TranscribeOptions): Promise<Transcript> {
    this.calls.push({ audioPath, fallbackDurationMs, opts });
    return this.transcript;
  }
}
