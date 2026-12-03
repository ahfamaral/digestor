"use client";

import { useCallback, useEffect, useState } from "react";

/**
 * The signed-in user's credit left, for a paid control's muted price line ("· $1.23 left"): from `GET /api/me`, null for
 * an admin (no limit) or while unknown. Read each time `enabled` turns on (a drawer opening); `refresh` reads it again
 * (after a question was sent).
 */
export function useCreditLeft(enabled = true): { creditUsd: number | null; refresh: () => void } {
  const [creditUsd, setCreditUsd] = useState<number | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    fetch("/api/me", { cache: "no-store" })
      .then((res) => (res.ok ? (res.json() as Promise<{ creditUsd?: unknown }>) : null))
      .then((body) => {
        if (live) setCreditUsd(typeof body?.creditUsd === "number" ? body.creditUsd : null);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [enabled, tick]);
  const refresh = useCallback(() => setTick((n) => n + 1), []);
  return { creditUsd, refresh };
}
