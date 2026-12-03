import type { Metadata } from "next";
import { pageTitle } from "@/lib/pageTitle";
import { Suspense } from "react";
import Link from "next/link";
import { connection } from "next/server";
import { redirect } from "next/navigation";
import { getSession, listAllProblemReports, listProblemReports } from "@digestor/core/server";
import { AppBar } from "@/components/AppBar";
import { BackLink } from "@/components/BackLink";
import { getCurrentUser } from "@/lib/currentUser";
import { reportSessions } from "@/lib/reportSessions";
import { getServer } from "@/lib/server";
import { formatDateTime, t } from "@/lib/i18n";

/** The user's "Report a problem" submissions, newest first. Reads the DB per request (inside Suspense). */
export const metadata: Metadata = { title: pageTitle(t("reports.title")) };

export default function ReportsPage() {
  return (
    <>
      <AppBar />
      <main id="content" tabIndex={-1} className="outline-none mx-auto w-full max-w-5xl flex-1 px-4 py-6 sm:px-6">
        <BackLink href="/" label={t("common.backToSessions")} />
        <h1 className="mt-1 mb-4 text-xl font-bold tracking-tight">{t("reports.title")}</h1>
        <Suspense fallback={null}>
          <ReportList />
        </Suspense>
      </main>
    </>
  );
}

async function ReportList() {
  await connection(); // per request: the production image is built without a database, so this must not be prerendered
  const { db } = getServer();
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  // Own reports; the admin reads everyone's (as GET /api/reports).
  const reports = user.role === "admin" ? await listAllProblemReports(db) : await listProblemReports(db, user.id);
  if (reports.length === 0) return <p className="text-sm text-muted-foreground">{t("reports.empty")}</p>;
  const ids = [...new Set(reports.map((r) => r.sessionId))];
  // Another user's private session (the admin reads every report) is named but not linked: it would answer "not found".
  const titles = reportSessions(await Promise.all(ids.map((id) => getSession(db, id))), user);
  return (
    <ul className="divide-y divide-border rounded-xl border border-border bg-white">
      {reports.map((r) => (
        <li key={r.id} className="grid gap-1 px-4 py-3 text-sm">
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className="rounded-full bg-stone-200 px-2 py-0.5 text-[11px] font-semibold text-stone-800">{t(`reports.kind.${r.targetKind}`)}</span>
            {titles.get(r.sessionId)?.linked ? (
              <Link href={`/s/${r.sessionId}`} dir="auto" className="min-w-0 font-medium break-words underline-offset-2 hover:underline">
                {titles.get(r.sessionId)!.title}
              </Link>
            ) : titles.has(r.sessionId) ? (
              <span dir="auto" className="min-w-0 font-medium break-words">
                {titles.get(r.sessionId)!.title}
              </span>
            ) : (
              <span className="text-muted-foreground">{t("reports.unknownSession")}</span>
            )}
            <time dateTime={new Date(r.createdAt).toISOString()} className="ml-auto font-mono text-xs text-muted-foreground">
              {formatDateTime(r.createdAt)}
            </time>
          </div>
          <p dir="auto" className={r.note ? "break-words" : "text-muted-foreground"}>
            {r.note || t("reports.noNote")}
          </p>
        </li>
      ))}
    </ul>
  );
}
