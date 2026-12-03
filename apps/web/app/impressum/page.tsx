import type { Metadata } from "next";
import { LegalPage, LegalSection } from "@/components/LegalPage";
import { pageTitle } from "@/lib/pageTitle";
import { t } from "@/lib/i18n";

export const metadata: Metadata = { title: pageTitle(t("legal.impressum.title")) };

export default function ImpressumPage() {
  return (
    <LegalPage title={t("legal.impressum.title")}>
      <LegalSection title={t("legal.impressum.operator")}><p>{t("legal.impressum.operatorBody")}</p></LegalSection>
      <LegalSection title={t("legal.impressum.contact")}><p>{t("legal.impressum.contactBody")}</p></LegalSection>
      <LegalSection title={t("legal.impressum.legalForm")}><p>{t("legal.impressum.legalFormBody")}</p></LegalSection>
      <LegalSection title={t("legal.impressum.responsible")}><p>{t("legal.impressum.responsibleBody")}</p></LegalSection>
    </LegalPage>
  );
}
