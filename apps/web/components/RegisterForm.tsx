"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { t } from "@/lib/i18n";
import { Busy } from "@/components/ui/spinner";

const LINK = "rounded font-medium text-foreground underline underline-offset-2 outline-none focus-visible:ring-2 focus-visible:ring-ring";

export function RegisterForm() {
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
      const res = await fetch("/api/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password }),
      });
      if (res.ok) {
        router.replace("/login?registered=1");
        return;
      }
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      setError(body.error ?? t("register.errorGeneric"));
    } catch {
      setError(t("register.errorNetwork"));
    }
    setPending(false);
  }

  return (
    <Card className="w-full max-w-sm">
      <CardHeader>
        <h1 data-slot="card-title" className="font-heading text-base leading-snug font-medium">{t("register.title")}</h1>
        <CardDescription>{t("register.description")}</CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={submit} className="flex flex-col gap-3">
          <label htmlFor="register-email" className="-mb-1.5 text-sm font-medium">{t("register.email")}</label>
          <Input
            id="register-email"
            type="email"
            autoComplete="email"
            autoFocus
            required
            aria-invalid={error !== null}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
          <label htmlFor="register-password" className="-mb-1.5 text-sm font-medium">{t("register.password")}</label>
          <Input
            id="register-password"
            type="password"
            autoComplete="new-password"
            required
            minLength={10}
            aria-describedby="register-password-hint"
            aria-invalid={error !== null}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          <p id="register-password-hint" className="-mt-1.5 text-xs text-muted-foreground">{t("register.passwordHint")}</p>
          <p className="text-xs text-muted-foreground">
            {t("register.privacyBefore")}{" "}
            <Link href="/privacy" className={LINK}>{t("register.privacyLink")}</Link>.
          </p>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <Button type="submit" className="h-9 bg-brand text-brand-foreground hover:brightness-90 active:brightness-[0.82]" disabled={pending || !email || !password}>
            <Busy busy={pending}>{pending ? t("register.creating") : t("register.submit")}</Busy>
          </Button>
        </form>
        <p className="mt-4 text-sm text-muted-foreground">
          {t("register.haveAccount")}{" "}
          <Link href="/login" className={LINK}>{t("register.signIn")}</Link>
        </p>
      </CardContent>
    </Card>
  );
}
