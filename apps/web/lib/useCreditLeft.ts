"use client";

import { useCallback, useEffect, useState } from "react";
import { creditChanged, readMe, watchCredit } from "./creditEvents";

/**
 * The signed-in user's credit left, for a paid control's muted price line ("· $1.23 left"): from `GET /api/me`, null for
 * an admin (no limit) or while unknown. Read each time `enabled` turns on (a drawer opening) and on every
 * `creditChanged()`; `refresh` announces one (after a question was sent), so the app bar's credit follows too.
 */
export function useCreditLeft(enabled = true): { creditUsd: number | null; refresh: () => void } {
  const [creditUsd, setCreditUsd] = useState<number | null>(null);
  useEffect(() => {
    if (!enabled) return;
    return watchCredit(
      () => readMe<{ creditUsd?: unknown }>(),
      (body) => setCreditUsd(typeof body?.creditUsd === "number" ? body.creditUsd : null),
    );
  }, [enabled]);
  const refresh = useCallback(() => creditChanged(), []);
  return { creditUsd, refresh };
}
