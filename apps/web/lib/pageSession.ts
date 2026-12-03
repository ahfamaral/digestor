import { notFound, redirect } from "next/navigation";
import type { Session } from "@digestor/core/server";
import { loadSessionFor, type Access } from "@/lib/access";
import { getCurrentUser, type CurrentUser } from "@/lib/currentUser";
import { getServer } from "@/lib/server";

/**
 * The signed-in user and a session they may read, for a server page: no user goes to the sign-in page (the middleware
 * already does; this is the backstop), a missing or private-of-someone-else session is a 404.
 */
export async function loadSessionForPage(id: string): Promise<{ user: CurrentUser; session: Session; access: Access }> {
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  const got = await loadSessionFor(getServer().db, user, id, "read");
  if ("error" in got) notFound();
  return { user, ...got };
}
