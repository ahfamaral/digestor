import type { Session } from "@digestor/core/server";
import { sessionAccess } from "./access";
import type { CurrentUser } from "./currentUser";

/**
 * The Reports page's session line for each report: its title, and whether the user can open it. The admin reads every
 * user's reports but can open only their own sessions and public ones, so another user's private session is shown by
 * title without a link (it would answer "not found").
 */
export function reportSessions(
  sessions: (Pick<Session, "id" | "title" | "ownerId" | "isPublic"> | null | undefined)[],
  user: CurrentUser,
): Map<string, { title: string; linked: boolean }> {
  return new Map(
    sessions.flatMap((s) => (s ? [[s.id, { title: s.title, linked: sessionAccess(s, user) !== null }] as const] : [])),
  );
}
