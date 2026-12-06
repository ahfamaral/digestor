"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { SignOutButton } from "@/components/SignOutButton";
import { readMe, watchCredit } from "@/lib/creditEvents";
import { t } from "@/lib/i18n";

type Me = { email: string; role: string; creditUsd: number | null; pendingUsers?: number };

/** The open phone menu closes on Escape (anywhere) and on a press outside it, like any other menu. */
export function closesMenu(e: { type: string; key?: string }, inside: boolean): boolean {
  if (e.type === "keydown") return e.key === "Escape";
  return e.type === "pointerdown" && !inside;
}

/**
 * The signed-in user's email, their credit (not for admins, who have no limit) and Sign out. A client component that asks
 * `/api/me` (again on every `creditChanged()`), so the app bar stays usable from client components; nothing shows when
 * signed out.
 */
export function AccountMenu() {
  const [me, setMe] = useState<Me | null>(null);
  const menuRef = useRef<HTMLDetailsElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  useEffect(() => {
    const menu = menuRef.current;
    if (!menuOpen || !menu) return;
    const onEvent = (e: KeyboardEvent | PointerEvent) => {
      if (!closesMenu({ type: e.type, key: "key" in e ? e.key : undefined }, menu.contains(e.target as Node | null))) return;
      menu.open = false;
      // Escape hands focus back to "Account"; a press elsewhere leaves it where it went.
      if (e.type === "keydown") menu.querySelector("summary")?.focus();
    };
    document.addEventListener("keydown", onEvent);
    document.addEventListener("pointerdown", onEvent);
    return () => {
      document.removeEventListener("keydown", onEvent);
      document.removeEventListener("pointerdown", onEvent);
    };
  }, [menuOpen]);
  // Read on mount and again after each paid action (`creditChanged()`), so the credit isn't stale until a reload. A
  // refusal on a later read keeps what is shown.
  useEffect(() => watchCredit(() => readMe<Me>(), (body) => {
    if (body) setMe(body);
  }), []);
  if (!me) return null;
  const credit = me.creditUsd !== null ? t("account.credit", { amount: `$${me.creditUsd.toFixed(2)}` }) : null;
  const admin = me.role === "admin" && (
    <Link href="/admin" className="inline-flex h-8 items-center gap-1 rounded px-1 text-sm font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2">
      {t("account.admin")}
      {(me.pendingUsers ?? 0) > 0 && <span className="rounded-full bg-brand px-2 text-xs font-semibold text-brand-foreground">{t("account.waiting", { n: me.pendingUsers ?? 0 })}</span>}
    </Link>
  );
  return (
    <>
      <div className="hidden items-center gap-1 text-sm sm:flex" role="group" aria-label={t("account.menu")}>
        {admin}
        <span className="max-w-48 truncate text-muted-foreground" title={me.email}>{me.email}</span>
        {credit && <span className="whitespace-nowrap font-medium">{credit}</span>}
        <SignOutButton />
      </div>
      {/* Below sm everything folds into one "Account" disclosure so the bar never overflows. */}
      <details ref={menuRef} onToggle={(e) => setMenuOpen(e.currentTarget.open)} className="relative sm:hidden">
        <summary className="inline-flex h-8 cursor-pointer list-none items-center rounded-lg px-2 text-sm font-medium text-muted-foreground outline-none hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 [&::-webkit-details-marker]:hidden">
          {t("account.menu")}
        </summary>
        <div className="absolute right-0 top-full z-40 mt-1 flex w-max max-w-[calc(100vw-2rem)] flex-col items-start gap-1 rounded-lg border border-border bg-white p-3 text-sm shadow-md">
          {admin}
          <span className="max-w-full break-all text-muted-foreground">{me.email}</span>
          {credit && <span className="font-medium">{credit}</span>}
          <SignOutButton />
        </div>
      </details>
    </>
  );
}
