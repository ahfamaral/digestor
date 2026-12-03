import { countPendingUsers, creditBalance } from "@digestor/core/server";
import { requireUser } from "@/lib/currentUser";
import { getServer } from "@/lib/server";

/** The signed-in user for the app bar's account menu: email, role and (not for admins) the credit left. */
export async function GET(req: Request): Promise<Response> {
  const got = await requireUser(req);
  if ("error" in got) return got.error;
  const { user } = got;
  const creditUsd = user.role === "admin" ? null : await creditBalance(getServer().db, user.id);
  const pendingUsers = user.role === "admin" ? await countPendingUsers(getServer().db) : undefined;
  return Response.json({ email: user.email, role: user.role, creditUsd, ...(pendingUsers === undefined ? {} : { pendingUsers }) }, { headers: { "Cache-Control": "no-store" } });
}
