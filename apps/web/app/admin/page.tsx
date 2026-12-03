import type { Metadata } from "next";
import { Suspense } from "react";
import { connection } from "next/server";
import { notFound } from "next/navigation";
import { sessionSpending, totalSpending } from "@digestor/core";
import { creditSummary, listOwnSessionsForAdmin, listSpendingRows, listUsers } from "@digestor/core/server";
import { AppBar } from "@/components/AppBar";
import { DemoSessions } from "@/components/Admin/DemoSessions";
import { UsersTable, type AdminUser } from "@/components/Admin/UsersTable";
import { getCurrentUser } from "@/lib/currentUser";
import { dataDir } from "@/lib/env";
import { freeDisk } from "@/lib/disk";
import { t } from "@/lib/i18n";
import { pageTitle } from "@/lib/pageTitle";
import { getServer } from "@/lib/server";

export const metadata: Metadata = { title: pageTitle(t("admin.title")) };

const gb = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

/** The owner's page: approve and pause accounts, credit, limits, password resets, demo videos, disk. Anyone else gets a 404. */
export default function AdminPage() {
  return (
    <>
      <AppBar />
      <main id="content" tabIndex={-1} className="mx-auto w-full max-w-5xl flex-1 px-4 py-6 outline-none sm:px-6">
        <h1 className="mb-4 text-xl font-bold tracking-tight">{t("admin.title")}</h1>
        <Suspense fallback={null}>
          <Body />
        </Suspense>
      </main>
    </>
  );
}

async function Body() {
  await connection();
  const user = await getCurrentUser();
  if (!user || user.role !== "admin") notFound();
  const { db } = getServer();
  const [users, credit, own, disk] = await Promise.all([
    listUsers(db),
    creditSummary(db),
    listOwnSessionsForAdmin(db, user.id),
    freeDisk(dataDir()).catch(() => null),
  ]);
  const rows: AdminUser[] = await Promise.all(
    users.map(async (u) => {
      const c = credit.get(u.id) ?? { grantedUsd: 0, chargedUsd: 0, balanceUsd: 0 };
      return {
        id: u.id, email: u.email, role: u.role, status: u.status, createdAt: u.createdAt.toISOString(),
        limits: { maxVideoMinutes: u.maxVideoMinutes, maxUploadMb: u.maxUploadMb, maxConcurrent: u.maxConcurrent },
        ...c,
        recordedAnalysisUsd: totalSpending((await listSpendingRows(db, u.id)).map(sessionSpending)).recordedUsd,
      };
    }),
  );
  return (
    <>
      <UsersTable users={rows} meId={user.id} />
      <section aria-labelledby="admin-demo" className="mb-8">
        <h2 id="admin-demo" className="text-base font-bold tracking-tight">{t("admin.demoTitle")}</h2>
        <p className="mb-2 text-sm text-muted-foreground">{t("admin.demoHint")}</p>
        <DemoSessions rows={own.map((s) => ({ id: s.id, title: s.title, isPublic: s.isPublic, videoRemoved: s.videoDeletedAt !== null }))} />
      </section>
      <section aria-labelledby="admin-server">
        <h2 id="admin-server" className="mb-2 text-base font-bold tracking-tight">{t("admin.serverTitle")}</h2>
        <p className="text-sm">{disk ? t("admin.disk", { free: gb(disk.freeBytes), total: gb(disk.totalBytes) }) : t("admin.diskUnknown")}</p>
      </section>
    </>
  );
}
