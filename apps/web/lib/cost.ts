// Cost labels for the journalist screens (client-safe): every rate and estimate lives in core `cost.ts`.

import { ASK_USD_PER_QUESTION, BRIEFING_TRANSLATION_USD, estimateTranslationUsd, reservationUsd, usdAmount, type Spending } from "@digestor/core";
import { draftRange } from "@/lib/askText";
import { t } from "@/lib/i18n";

/** An estimate: "about $0.42", or "under $0.01" (never "about under …"). */
export function aboutUsd(usd: number): string {
  const a = usdAmount(usd);
  return a.under ? t("cost.under") : t("cost.about", { amount: a.amount });
}

/** The upload confirm's line for a goal: "Ask will then start on your goal: about $0.01 more.", or null without one. */
export function uploadGoalCostText(goal: string): string | null {
  return goal.trim() ? t("cost.uploadGoal", { cost: aboutUsd(ASK_USD_PER_QUESTION) }) : null;
}

/**
 * The upload confirm's reservation line: "We hold up to $0.71 and give back what isn't used." when what a new video holds
 * (the user's longest video, `reservationUsd`) is above the estimate, or the estimate isn't known yet (`null`).
 */
export function reservationNote(maxVideoMinutes: number, o: { captions: boolean; goal: boolean }, estimateUsd: number | null): string | null {
  const held = reservationUsd(maxVideoMinutes, o);
  if (estimateUsd !== null && held <= Math.round(estimateUsd * 100) / 100) return null;
  return t("cost.reservation", { amount: held.toFixed(2) });
}

/** What a price line appends for a user with a credit balance: "· $1.23 left" (rounded down, never below $0.00). */
export function creditLeftText(balanceUsd: number): string {
  const cents = Math.floor(Math.round(Math.max(0, balanceUsd) * 1e6) / 1e4);
  return t("cost.left", { amount: (cents / 100).toFixed(2) });
}

/** A recorded figure: "$0.132" (three decimals under ten cents), or "under $0.01". */
export function recordedUsd(usd: number): string {
  const a = usdAmount(usd, { precise: true });
  return a.under ? t("cost.under") : t("cost.recorded", { amount: a.amount });
}

/** The Briefing's "Read in" price line: one translation per language (stored, so reading it again is free). */
export function readInCostText(): string {
  return t("cost.readIn", { cost: aboutUsd(BRIEFING_TRANSLATION_USD) });
}

/**
 * A clip package's paid part: translating the subtitle drafts of the ticked clips (their edited lengths). Rendering runs
 * on this server; drafts in the video's own language make no model call. An unknown video language counts as translated.
 */
export function packageCostUsd(
  clips: { on: boolean; start: string; end: string }[],
  offered: { startMs: number; endMs: number }[],
  subtitles: string | null,
  videoLanguage: string | null | undefined,
): number {
  if (subtitles === null) return 0;
  const ms = clips.reduce((n, c, i) => {
    if (!c.on || !offered[i]) return n;
    const r = draftRange(c, offered[i]);
    return n + (r.endMs - r.startMs);
  }, 0);
  return estimateTranslationUsd(ms, subtitles !== videoLanguage);
}

/** The Briefing page's "Spending" lines: the estimate against what was recorded, then what each figure covers. */
export function spendingLines(s: Spending): { summary: string; detail: string } {
  const runs = s.meteredAnalyses + s.unmeteredAnalyses;
  const summary = t("cost.spendingSummary", {
    estimated: aboutUsd(s.estimatedUsd),
    recorded: s.meteredAnalyses > 0 ? recordedUsd(s.recordedUsd) : t("cost.spendingNoneRecorded"),
  });
  const unpriced = s.unpricedCalls > 0 ? t("cost.spendingUnpriced", { n: s.unpricedCalls }) : "";
  const detail = t("cost.spendingDetail", { metered: s.meteredAnalyses, total: runs, transcription: aboutUsd(s.transcriptionUsd) }) + unpriced;
  return { summary, detail };
}

/** The Sessions page's line: everything spent so far (recorded where stored, estimated elsewhere). */
export function spentSoFarText(total: { bestUsd: number; recordedUsd: number }): { total: string; detail: string } {
  return {
    total: t("cost.spentSoFar", { total: aboutUsd(total.bestUsd) }),
    detail: t("cost.spentSoFarDetail", { recorded: recordedUsd(total.recordedUsd) }),
  };
}
