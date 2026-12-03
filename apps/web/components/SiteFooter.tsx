import Link from "next/link";
import { t } from "@/lib/i18n";

const LINK = "rounded underline-offset-2 outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2";

/** Legal links on every page. */
export function SiteFooter() {
  return (
    <footer className="flex justify-center gap-4 border-t border-border px-4 py-3 text-xs text-muted-foreground">
      <nav aria-label={t("footer.label")} className="flex gap-4">
        <Link href="/impressum" className={LINK}>{t("footer.impressum")}</Link>
        <Link href="/privacy" className={LINK}>{t("footer.privacy")}</Link>
      </nav>
    </footer>
  );
}
