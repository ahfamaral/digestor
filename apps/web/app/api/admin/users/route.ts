import { sessionSpending, totalSpending } from "@digestor/core";
import { countPendingUsers, creditSummary, listSpendingRows, listUsers } from "@digestor/core/server";
import { requireAdmin } from "@/lib/currentUser";
import { getServer } from "@/lib/server";

/** GET /api/admin/users: every account with its limits, credit and recorded analysis cost; and how many wait for approval. Admin only. */
export async function GET(req: Request): Promise<Response> {
  const got = await requireAdmin(req);
  if ("error" in got) return got.error;
  const { db } = getServer();
  const [users, credit, pending] = await Promise.all([listUsers(db), creditSummary(db), countPendingUsers(db)]);
  const rows = await Promise.all(
    users.map(async (u) => {
      const c = credit.get(u.id) ?? { grantedUsd: 0, chargedUsd: 0, balanceUsd: 0 };
      const recorded = totalSpending((await listSpendingRows(db, u.id)).map(sessionSpending)).recordedUsd;
      return {
        id: u.id,
        email: u.email,
        role: u.role,
        status: u.status,
        createdAt: u.createdAt.toISOString(),
        limits: { maxVideoMinutes: u.maxVideoMinutes, maxUploadMb: u.maxUploadMb, maxConcurrent: u.maxConcurrent },
        grantedUsd: c.grantedUsd,
        chargedUsd: c.chargedUsd,
        balanceUsd: c.balanceUsd,
        recordedAnalysisUsd: recorded,
      };
    }),
  );
  return Response.json({ users: rows, pending }, { headers: { "Cache-Control": "no-store" } });
}
