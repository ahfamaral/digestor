import type { Metadata } from "next";
import { Suspense } from "react";
import { pageTitle } from "@/lib/pageTitle";
import { t } from "@/lib/i18n";
import { AppBar } from "@/components/AppBar";
import { LoginForm } from "@/components/LoginForm";

export const metadata: Metadata = { title: pageTitle(t("login.title")) };

export default function LoginPage({ searchParams }: PageProps<"/login">) {
  return (
    <>
      <AppBar signedOut />
      <main id="content" tabIndex={-1} className="outline-none flex flex-1 items-start justify-center px-4 py-16">
        <Suspense fallback={<LoginForm />}>
          <Form searchParams={searchParams} />
        </Suspense>
      </main>
    </>
  );
}

async function Form({ searchParams }: { searchParams: PageProps<"/login">["searchParams"] }) {
  const { registered } = await searchParams;
  return <LoginForm registered={registered === "1"} />;
}
