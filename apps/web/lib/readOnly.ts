import type { Access } from "./access";
import type { CurrentUser } from "./currentUser";
import { t } from "./i18n";

/** Why the screens are read only: someone else's demo session, or the user's own account isn't approved (pending or paused). */
export type ReadOnlyReason = "demo" | "pending";

/** What Briefing, Prepare and Export need to know: whether nothing may change, why, and the sentence that says so. */
export interface ReadOnlyState {
  readOnly: boolean;
  reason: ReadOnlyReason | null;
  /** The visible reason beside blocked controls (null when nothing is blocked). */
  note: string | null;
}

export const NOT_READ_ONLY: ReadOnlyState = { readOnly: false, reason: null, note: null };

/**
 * A viewer (a public session of someone else) sees the demo banner; an owner whose account is pending or paused can look
 * at their sessions but not change or spend. The API refuses either way: this only keeps the screens honest.
 */
export function readOnlyFor(user: Pick<CurrentUser, "status">, access: Access): ReadOnlyState {
  if (access === "viewer") return { readOnly: true, reason: "demo", note: t("readOnly.demo") };
  if (user.status === "approved") return NOT_READ_ONLY;
  return { readOnly: true, reason: "pending", note: t(user.status === "pending" ? "readOnly.pending" : "readOnly.paused") };
}
