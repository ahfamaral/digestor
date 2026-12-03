import { errorMessage } from "@/lib/http";
import { t } from "@/lib/i18n";

/** PATCH an admin route; throws the route's friendly sentence when it refuses. */
export async function adminPatch(url: string, body: unknown): Promise<void> {
  const res = await fetch(url, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(await errorMessage(res, t("admin.failed")));
}
