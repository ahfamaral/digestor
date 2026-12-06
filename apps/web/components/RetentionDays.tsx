"use client";

import { createContext, useContext } from "react";
import { DEFAULT_VIDEO_RETENTION_DAYS } from "@digestor/core";
import { t } from "@/lib/i18n";

/**
 * `VIDEO_RETENTION_DAYS` for client copy: the Briefing, Prepare and Export pages provide it from the server
 * (`retentionDays()` in `lib/env.ts`, read per request); outside a provider it is the default, 14.
 */
const RetentionDaysContext = createContext<number>(DEFAULT_VIDEO_RETENTION_DAYS);

export const RetentionDaysProvider = RetentionDaysContext.Provider;

/** "The video was removed after N days. Re-upload it to make new clips.", with the configured N. */
export function VideoRemovedText() {
  return <>{t("preview.videoRemoved", { days: useContext(RetentionDaysContext) })}</>;
}
