import { Suspense } from "react";
import { AppBar } from "@/components/AppBar";
import { getCurrentUser } from "@/lib/currentUser";
import { t } from "@/lib/i18n";

/**
 * Shared frame of the Impressum and privacy pages: the top bar, the draft notice and the text. Visible signed in or out.
 * The bar depends on the visitor (read per request), so it sits in its own Suspense and the page itself stays static:
 * the signed-out bar is the shell's fallback.
 */
export function LegalPage({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <>
      <Suspense fallback={<AppBar signedOut />}>
        <LegalAppBar />
      </Suspense>
      <main id="content" tabIndex={-1} className="mx-auto w-full max-w-3xl flex-1 px-4 py-8 outline-none sm:px-6">
        <h1 className="text-2xl font-bold tracking-tight">{title}</h1>
        <p className="mt-3 rounded-lg border border-border bg-white px-3 py-2 text-sm text-muted-foreground">{t("legal.draft")}</p>
        <div className="mt-6 space-y-6">{children}</div>
      </main>
    </>
  );
}

/** The signed-in app bar (Sessions, Monitor, account menu; no link marked current) for a signed-in visitor, else the signed-out one. */
export async function LegalAppBar() {
  return (await getCurrentUser()) ? <AppBar area={null} /> : <AppBar signedOut />;
}

export function LegalSection({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <h2 className="text-base font-semibold">{title}</h2>
      <div className="mt-1 space-y-2 text-sm leading-relaxed">{children}</div>
    </section>
  );
}

export function LegalList({ items }: { items: readonly string[] }) {
  return <ul className="list-disc space-y-1 pl-5">{items.map((i) => <li key={i}>{i}</li>)}</ul>;
}
