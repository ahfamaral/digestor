import type { Metadata } from "next";
import { pageTitle } from "@/lib/pageTitle";
import { Suspense } from "react";
import { redirect } from "next/navigation";
import { AppBar } from "@/components/AppBar";
import { UploadForm } from "@/components/UploadForm";
import { getCurrentUser } from "@/lib/currentUser";
import { t } from "@/lib/i18n";

export const metadata: Metadata = { title: pageTitle(t("upload.title")) };

export default function NewVideoPage() {
  return (
    <>
      <AppBar current="Upload" />
      <main id="content" tabIndex={-1} className="outline-none mx-auto w-full max-w-5xl flex-1 px-4 py-6 sm:px-6">
        <h1 className="mb-1 text-xl font-bold tracking-tight">{t("upload.title")}</h1>
        <p className="mb-5 text-sm text-muted-foreground">
          {t("upload.intro")}
        </p>
        {/* The user is read per request (cookie), so the form sits inside Suspense. */}
        <Suspense fallback={null}>
          <Form />
        </Suspense>
      </main>
    </>
  );
}

async function Form() {
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  // Admins are never refused for credit, so only other users are told what a new video holds from it.
  const reserve = user.role === "admin" ? undefined : { maxVideoMinutes: user.maxVideoMinutes };
  if (user.status === "approved") return <UploadForm reserve={reserve} />;
  return (
    <>
      <p role="status" className="mb-5 rounded-xl border border-border bg-white p-4 text-sm">
        {t("upload.pendingNotice")}
      </p>
      {/* A disabled fieldset disables every control inside: nothing can be sent. */}
      <fieldset disabled className="min-w-0 opacity-60">
        <UploadForm />
      </fieldset>
    </>
  );
}
