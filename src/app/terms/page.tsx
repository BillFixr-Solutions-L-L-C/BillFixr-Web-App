import type { Metadata } from "next";
import LegalPage from "@/components/legal/LegalPage";
import { LegalSection, LegalList } from "@/components/legal/LegalSection";
import { getT } from "@/lib/i18n/server";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getT();
  return { title: `BillFixr - ${t("legal.terms.title")}` };
}

export default async function TermsPage() {
  const t = await getT();
  return (
    <LegalPage title={t("legal.terms.title")} updatedLabel={t("legal.lastUpdated")} updated={t("legal.terms.updatedDate")}>
      <LegalSection title={t("legal.terms.s1Title")}>
        <p>{t("legal.terms.s1Body")}</p>
      </LegalSection>

      <LegalSection title={t("legal.terms.s2Title")}>
        <p>{t("legal.terms.s2Body")}</p>
      </LegalSection>

      <LegalSection title={t("legal.terms.s3Title")}>
        <p>{t("legal.terms.s3Body")}</p>
        <p>{t("legal.terms.s3AllowIntro")}</p>
        <LegalList
          items={[
            t("legal.terms.s3Allow1"),
            t("legal.terms.s3Allow2"),
            t("legal.terms.s3Allow3"),
            t("legal.terms.s3Allow4"),
          ]}
        />
        <p>{t("legal.terms.s3LimitIntro")}</p>
        <LegalList
          items={[t("legal.terms.s3Limit1"), t("legal.terms.s3Limit2"), t("legal.terms.s3Limit3")]}
        />
        <p>{t("legal.terms.s3Revoke")}</p>
      </LegalSection>

      <LegalSection title={t("legal.terms.s4Title")}>
        <p>{t("legal.terms.s4Intro")}</p>
        <LegalList
          items={[t("legal.terms.s4Item1"), t("legal.terms.s4Item2"), t("legal.terms.s4Item3")]}
        />
      </LegalSection>

      <LegalSection title={t("legal.terms.s5Title")}>
        <p>{t("legal.terms.s5Body")}</p>
      </LegalSection>

      <LegalSection title={t("legal.terms.s6Title")}>
        <p>{t("legal.terms.s6Body")}</p>
      </LegalSection>

      <LegalSection title={t("legal.terms.s7Title")}>
        <p>{t("legal.terms.s7Body")}</p>
        <p>{t("legal.terms.s7DoIntro")}</p>
        <LegalList items={[t("legal.terms.s7Do1"), t("legal.terms.s7Do2"), t("legal.terms.s7Do3")]} />
        <p>{t("legal.terms.s7NotIntro")}</p>
        <LegalList items={[t("legal.terms.s7Not1"), t("legal.terms.s7Not2"), t("legal.terms.s7Not3")]} />
        <p>{t("legal.terms.s7Close")}</p>
      </LegalSection>

      <LegalSection title={t("legal.terms.s8Title")}>
        <p>{t("legal.terms.s8Body")}</p>
      </LegalSection>

      <LegalSection title={t("legal.terms.s9Title")}>
        <p>{t("legal.terms.s9Body")}</p>
      </LegalSection>

      <LegalSection title={t("legal.terms.s10Title")}>
        <p>{t("legal.terms.s10Body")}</p>
      </LegalSection>

      <LegalSection title={t("legal.terms.s11Title")}>
        <p>support@billfixr.com</p>
      </LegalSection>
    </LegalPage>
  );
}
