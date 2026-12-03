"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { t } from "@/lib/i18n";
import { ApproveDialog } from "./ApproveDialog";
import { adminPatch } from "./adminApi";

export type AdminUser = {
  id: string;
  email: string;
  role: "admin" | "user";
  status: "pending" | "approved" | "suspended";
  createdAt: string;
  limits: { maxVideoMinutes: number; maxUploadMb: number; maxConcurrent: number };
  grantedUsd: number;
  chargedUsd: number;
  balanceUsd: number;
  recordedAnalysisUsd: number;
};

const usd = (n: number) => `$${n.toFixed(2)}`;
const STATE = { approved: "admin.stateApproved", pending: "admin.statePending", suspended: "admin.stateSuspended" } as const;
const OUTLINE = "outline-none focus-visible:ring-2 focus-visible:ring-ring";

/** "Waiting for approval" (Approve opens the credit dialog) and "Users" (one card each: state, credit, registered date, limits, actions). */
export function UsersTable({ users, meId }: { users: AdminUser[]; meId: string }) {
  const waiting = users.filter((u) => u.status === "pending");
  const others = users.filter((u) => u.status !== "pending");
  return (
    <>
      <section aria-labelledby="admin-waiting" className="mb-8">
        <h2 id="admin-waiting" className="text-base font-bold tracking-tight">{t("admin.waitingTitle")}</h2>
        <p className="mb-2 text-sm text-muted-foreground">{waiting.length ? t("admin.waitingHint") : t("admin.waitingNone")}</p>
        {waiting.length > 0 && (
          <ul className="divide-y divide-border rounded-xl border border-border bg-white">
            {waiting.map((u) => <WaitingRow key={u.id} user={u} />)}
          </ul>
        )}
      </section>
      <section aria-labelledby="admin-users" className="mb-8">
        <h2 id="admin-users" className="mb-2 text-base font-bold tracking-tight">{t("admin.usersTitle")}</h2>
        <ul className="flex flex-col gap-3">
          {others.map((u) => <UserCard key={u.id} user={u} isMe={u.id === meId} />)}
        </ul>
      </section>
    </>
  );
}

function WaitingRow({ user }: { user: AdminUser }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  return (
    <li className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-sm">
      <span className="min-w-0 break-all font-medium">{user.email}</span>
      <span className="text-muted-foreground">{t("admin.registered", { date: user.createdAt.slice(0, 10) })}</span>
      <Button type="button" className="bg-brand text-brand-foreground hover:brightness-90 active:brightness-[0.82]" onClick={() => setOpen(true)}>{t("admin.approve")}</Button>
      <ApproveDialog user={user} open={open} onOpenChange={setOpen} onDone={() => router.refresh()} />
    </li>
  );
}

function UserCard({ user, isMe }: { user: AdminUser; isMe: boolean }) {
  const router = useRouter();
  const [confirm, setConfirm] = useState<"suspend" | "reactivate" | "reset" | null>(null);
  const [limits, setLimits] = useState({ maxVideoMinutes: String(user.limits.maxVideoMinutes), maxUploadMb: String(user.limits.maxUploadMb), maxConcurrent: String(user.limits.maxConcurrent) });
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [password, setPassword] = useState("");
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  async function run(body: unknown, after?: () => void) {
    setMessage(null);
    try {
      await adminPatch(`/api/admin/users/${user.id}`, body);
      setMessage({ ok: true, text: t("admin.saved") });
      after?.();
      router.refresh();
    } catch (err) {
      setMessage({ ok: false, text: err instanceof Error ? err.message : t("admin.failed") });
    }
  }
  const field = (k: keyof typeof limits, label: string) => (
    <label className="flex flex-col gap-1 text-xs font-medium">
      {label}
      <Input type="number" inputMode="numeric" value={limits[k]} onChange={(e) => setLimits({ ...limits, [k]: e.target.value })} />
    </label>
  );
  const addAmount = Number(amount);
  const canAdd = amount.trim() !== "" && Number.isFinite(addAmount) && addAmount !== 0 && Math.abs(addAmount) <= 100 && note.trim() !== "";
  const id = user.id;
  const dialog = {
    suspend: { title: "admin.suspendTitle", description: "admin.suspendDescription", action: "admin.suspend", body: { status: "suspended" } },
    reactivate: { title: "admin.reactivateTitle", description: "admin.reactivateDescription", action: "admin.reactivate", body: { status: "approved" } },
    reset: { title: "admin.resetTitle", description: "admin.resetDescription", action: "admin.resetPassword", body: { password } },
  } as const;
  const d = confirm ? dialog[confirm] : null;

  return (
    <li className="rounded-xl border border-border bg-white p-4 text-sm">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <span className="min-w-0 break-all font-semibold">{user.email}</span>
        <span className="text-muted-foreground">
          {t(STATE[user.status])}{user.role === "admin" && ` · ${t("admin.roleAdmin")}`}
        </span>
      </div>
      <p className="mt-1 text-muted-foreground">
        {user.role === "admin" ? t("admin.creditLine", { granted: usd(user.grantedUsd), spent: usd(user.chargedUsd), left: "∞" }) : t("admin.creditLine", { granted: usd(user.grantedUsd), spent: usd(user.chargedUsd), left: usd(user.balanceUsd) })}
        {" · "}{t("admin.recorded", { amount: usd(user.recordedAnalysisUsd) })}
      </p>
      <p className="mt-0.5 text-muted-foreground">{t("admin.registered", { date: user.createdAt.slice(0, 10) })}</p>
      <details className="mt-3">
        <summary className={`inline-flex h-8 items-center rounded-lg px-2 font-medium hover:bg-hover ${OUTLINE}`}>{t("admin.manage")}</summary>
        <div className="mt-3 flex flex-col gap-5">
          <fieldset className="flex flex-col gap-2">
            <legend className="mb-1 font-medium">{t("admin.limitsTitle")}</legend>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              {field("maxVideoMinutes", t("admin.maxVideoMinutes"))}
              {field("maxUploadMb", t("admin.maxUploadMb"))}
              {field("maxConcurrent", t("admin.maxConcurrent"))}
            </div>
            <div>
              <Button type="button" variant="outline" onClick={() => void run({ limits: { maxVideoMinutes: Number(limits.maxVideoMinutes), maxUploadMb: Number(limits.maxUploadMb), maxConcurrent: Number(limits.maxConcurrent) } })}>{t("admin.saveLimits")}</Button>
            </div>
          </fieldset>
          <fieldset className="flex flex-col gap-2">
            <legend className="mb-1 font-medium">{t("admin.addCreditTitle")}</legend>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-[8rem_1fr]">
              <label className="flex flex-col gap-1 text-xs font-medium">{t("admin.addCreditAmount")}<Input type="number" inputMode="decimal" step="0.5" min={-100} max={100} value={amount} onChange={(e) => setAmount(e.target.value)} /></label>
              <label className="flex flex-col gap-1 text-xs font-medium">{t("admin.addCreditNote")}<Input type="text" maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} /></label>
            </div>
            <div>
              <Button type="button" variant="outline" disabled={!canAdd} onClick={() => void run({ adjustUsd: addAmount, note: note.trim() }, () => { setAmount(""); setNote(""); })}>{t("admin.addCredit")}</Button>
            </div>
          </fieldset>
          <fieldset className="flex flex-col gap-2">
            <legend className="mb-1 font-medium">{t("admin.passwordTitle")}</legend>
            <label className="flex flex-col gap-1 text-xs font-medium sm:max-w-sm">{t("admin.passwordField")}<Input type="text" autoComplete="off" value={password} onChange={(e) => setPassword(e.target.value)} /></label>
            <div>
              <Button type="button" variant="outline" disabled={password.length < 10} onClick={() => setConfirm("reset")}>{t("admin.resetPassword")}</Button>
            </div>
          </fieldset>
          {!isMe && user.status !== "pending" && (
            <div>
              {user.status === "approved"
                ? <Button type="button" variant="destructive" onClick={() => setConfirm("suspend")}>{t("admin.suspend")}</Button>
                : <Button type="button" variant="outline" onClick={() => setConfirm("reactivate")}>{t("admin.reactivate")}</Button>}
            </div>
          )}
        </div>
      </details>
      {message && <p role={message.ok ? "status" : "alert"} className={`mt-2 text-xs ${message.ok ? "text-muted-foreground" : "text-red-700"}`}>{message.text}</p>}
      {d && (
        <ConfirmDialog
          open
          onOpenChange={(o) => !o && setConfirm(null)}
          title={t(d.title, { email: user.email })}
          description={t(d.description)}
          actionLabel={t(d.action)}
          onConfirm={async () => {
            await adminPatch(`/api/admin/users/${id}`, d.body);
            setMessage({ ok: true, text: t("admin.saved") });
            if (confirm === "reset") setPassword("");
            router.refresh();
          }}
        />
      )}
    </li>
  );
}
