"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { t } from "@/lib/i18n";
import { Busy } from "@/components/ui/spinner";

export function LoginForm({ registered = false }: { registered?: boolean }) {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setPending(true);
    setError(null);
    try {
      const res = await fetch("/api/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password }),
      });
      if (res.ok) {
        router.replace("/");
        router.refresh();
        return;
      }
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      setError(body.error ?? t("login.errorGeneric"));
    } catch {
      setError(t("login.errorNetwork"));
    }
    setPending(false);
  }

  return (
    <Card className="w-full max-w-sm">
      <CardHeader>
        <h1 data-slot="card-title" className="font-heading text-base leading-snug font-medium">{t("login.title")}</h1>
        <CardDescription>{t("login.description")}</CardDescription>
      </CardHeader>
      <CardContent>
        {registered && (
          <p role="status" className="mb-3 rounded-lg border border-border bg-background px-3 py-2 text-sm">
            {t("login.registered")}
          </p>
        )}
        <form onSubmit={submit} className="flex flex-col gap-3">
          <label htmlFor="login-email" className="-mb-1.5 text-sm font-medium">{t("login.email")}</label>
          <Input
            id="login-email"
            type="email"
            autoComplete="email"
            autoFocus
            required
            aria-invalid={error !== null}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
          <label htmlFor="login-password" className="-mb-1.5 text-sm font-medium">{t("login.password")}</label>
          <Input
            id="login-password"
            type="password"
            autoComplete="current-password"
            required
            aria-invalid={error !== null}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <Button type="submit" className="h-9 bg-brand text-brand-foreground hover:brightness-90 active:brightness-[0.82]" disabled={pending || !email || !password}>
            <Busy busy={pending}>{pending ? t("login.checking") : t("login.continue")}</Busy>
          </Button>
        </form>
        <p className="mt-4 text-sm text-muted-foreground">
          {t("login.noAccount")}{" "}
          <Link href="/register" className="rounded font-medium text-foreground underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring">
            {t("login.createAccount")}
          </Link>
        </p>
      </CardContent>
    </Card>
  );
}
