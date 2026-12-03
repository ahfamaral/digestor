"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { t } from "@/lib/i18n";

/** Plain action: ends this browser's sign-in and goes to the sign-in page. Changes no data, so it asks nothing first. */
export function SignOutButton() {
  const router = useRouter();
  const [pending, setPending] = useState(false);

  async function signOut() {
    setPending(true);
    try {
      await fetch("/api/logout", { method: "POST" });
    } catch {
      // the cookie is cleared by the server when it answers; going to /login is harmless either way
    }
    router.replace("/login");
    router.refresh();
  }

  return (
    <button
      type="button"
      onClick={signOut}
      disabled={pending}
      className="inline-flex h-8 items-center rounded-lg px-2 text-sm font-medium text-muted-foreground outline-none hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
    >
      {pending ? t("account.signingOut") : t("account.signOut")}
    </button>
  );
}
