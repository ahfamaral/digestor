import type { Metadata } from "next";
import { LegalList, LegalPage, LegalSection } from "@/components/LegalPage";
import { pageTitle } from "@/lib/pageTitle";
import { t } from "@/lib/i18n";
import { en } from "@/messages/en";

export const metadata: Metadata = { title: pageTitle(t("legal.privacy.title")) };

export default function PrivacyPage() {
  const p = en.legal.privacy;
  return (
    <LegalPage title={t("legal.privacy.title")}>
      <p className="text-sm">{p.intro}</p>
      <LegalSection title={p.controller}><p>{p.controllerBody}</p></LegalSection>
      <LegalSection title={p.stored}><LegalList items={p.storedItems} /></LegalSection>
      <LegalSection title={p.processors}><LegalList items={p.processorsItems} /></LegalSection>
      <LegalSection title={p.retention}><p>{p.retentionBody}</p></LegalSection>
      <LegalSection title={p.rights}><p>{p.rightsBody}</p></LegalSection>
      <LegalSection title={p.deletion}><p>{p.deletionBody}</p></LegalSection>
    </LegalPage>
  );
}
