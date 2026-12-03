"use client";

import { createContext, useContext } from "react";
import { NOT_READ_ONLY, type ReadOnlyState } from "@/lib/readOnly";

export type { ReadOnlyState };

/**
 * Whether the Briefing, Prepare and Export screens may change anything (`lib/readOnly.ts`). The server page provides it
 * from the user and their access; every editing, paid or download control reads it with `useReadOnly()`.
 */
const ReadOnlyContext = createContext<ReadOnlyState>(NOT_READ_ONLY);

export const ReadOnlyProvider = ReadOnlyContext.Provider;
export const useReadOnly = (): ReadOnlyState => useContext(ReadOnlyContext);

/** The id of the banner's sentence: blocked controls point at it with `aria-describedby`. */
export const READ_ONLY_NOTE_ID = "read-only-note";

/** The banner on top of a read-only screen: the demo sentence, or why the user's own account can't change things. */
export function ReadOnlyBanner({ className }: { className?: string }) {
  const { readOnly, note } = useReadOnly();
  if (!readOnly || !note) return null;
  return (
    <p id={READ_ONLY_NOTE_ID} role="note" className={className ?? "mb-3 rounded-xl border border-border bg-white px-3 py-2 text-sm text-foreground"}>
      {note}
    </p>
  );
}
