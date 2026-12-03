"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Busy } from "@/components/ui/spinner";
import { t } from "@/lib/i18n";
import { adminPatch } from "./adminApi";

export const DEFAULT_APPROVAL_CREDIT = 2;

/** Approves a waiting account and gives it credit (prefilled 2) in one request. */
export function ApproveDialog({ user, open, onOpenChange, onDone }: { user: { id: string; email: string }; open: boolean; onOpenChange: (o: boolean) => void; onDone: () => void }) {
  const [credit, setCredit] = useState(String(DEFAULT_APPROVAL_CREDIT));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const amount = Number(credit);
  const valid = credit.trim() !== "" && Number.isFinite(amount) && amount >= 0 && amount <= 100;

  async function approve() {
    setBusy(true);
    setError(null);
    try {
      await adminPatch(`/api/admin/users/${user.id}`, { status: "approved", ...(amount > 0 ? { grantUsd: amount } : {}) });
      onOpenChange(false);
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("admin.failed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => (busy ? undefined : onOpenChange(o))}>
      <DialogContent showCloseButton={false} overlayClassName="bg-black/50">
        <DialogHeader>
          <DialogTitle>{t("admin.approveTitle", { email: user.email })}</DialogTitle>
          <DialogDescription>{t("admin.approveDescription")}</DialogDescription>
        </DialogHeader>
        <label htmlFor={`approve-credit-${user.id}`} className="text-sm font-medium">{t("admin.creditField")}</label>
        <Input id={`approve-credit-${user.id}`} type="number" inputMode="decimal" min={0} max={100} step="0.5" value={credit} onChange={(e) => setCredit(e.target.value)} aria-invalid={!valid} />
        {error && <p role="alert" className="text-xs text-red-700">{error}</p>}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>{t("confirm.cancel")}</Button>
          <Button type="button" className="bg-brand text-brand-foreground hover:brightness-90 active:brightness-[0.82]" disabled={busy || !valid} onClick={() => void approve()}>
            <Busy busy={busy}>{t("admin.approve")}</Busy>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
