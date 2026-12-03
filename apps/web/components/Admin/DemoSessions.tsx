"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { t } from "@/lib/i18n";
import { displayTitle } from "@/lib/sessionTitle";
import { adminPatch } from "./adminApi";

export type DemoRow = { id: string; title: string; isPublic: boolean; videoRemoved: boolean };

/** The admin's own videos with a Public switch: a public one shows to every signed-in user, read only. */
export function DemoSessions({ rows }: { rows: DemoRow[] }) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  async function toggle(id: string, isPublic: boolean) {
    setPending(id);
    setError(null);
    try {
      await adminPatch(`/api/admin/sessions/${id}`, { isPublic });
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("admin.failed"));
    } finally {
      setPending(null);
    }
  }
  if (rows.length === 0) return <p className="text-sm text-muted-foreground">{t("admin.demoNone")}</p>;
  return (
    <>
      <ul className="divide-y divide-border rounded-xl border border-border bg-white">
        {rows.map((r) => (
          <li key={r.id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-4 py-3 text-sm">
            <Link href={`/s/${r.id}`} dir="auto" className="min-w-0 break-words font-medium underline-offset-2 hover:underline">{displayTitle(r.title, null)}</Link>
            <span className="flex items-center gap-3">
              {r.videoRemoved && <span className="text-muted-foreground">{t("admin.videoRemoved")}</span>}
              <label className="inline-flex min-h-6 items-center gap-2">
                <input type="checkbox" role="switch" className="size-4" checked={r.isPublic} disabled={pending === r.id} onChange={(e) => void toggle(r.id, e.target.checked)} />
                {t("admin.demoPublic")}
              </label>
            </span>
          </li>
        ))}
      </ul>
      {error && <p role="alert" className="mt-2 text-xs text-red-700">{error}</p>}
    </>
  );
}
