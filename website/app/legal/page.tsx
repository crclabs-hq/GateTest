import Link from "next/link";
import PageHero from "../components/site/PageHero";
import Section from "../components/site/Section";
import { breadcrumbSchema, contentMetadata, jsonLd } from "../lib/seo/schema";
import { NonceScript } from "@/app/lib/seo/NonceScript";
import { SUPPORT_EMAIL } from "@/app/lib/site-url";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { LEGAL_DOCUMENTS } = require("./_index") as {
  LEGAL_DOCUMENTS: Array<{ slug: string; title: string; summary: string }>;
};

export const metadata = contentMetadata({
  title: "Legal — GateTest terms and policies",
  description: "Every GateTest legal document in one place: terms, privacy, cookies, data processing, sub-processors, acceptable use and refunds.",
  path: "/legal",
});

export default function LegalIndexPage() {
  return (
    <main>
      <NonceScript
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: jsonLd(breadcrumbSchema([{ name: "GateTest", path: "/" }, { name: "Legal" }])) }} /* gluecron:allow-static-scan — ld+json built from constant literals; jsonLd() escapes < (website/app/lib/seo/schema.ts:240) */
      />
      <PageHero
        eyebrow="Legal"
        title="Terms and policies"
        lede="The documents that govern the service and your data. Each opens on its own page."
      />
      <Section>
        <ul className="divide-y divide-border rounded-xl border border-border bg-[var(--surface-solid)]">
          {LEGAL_DOCUMENTS.map((d) => (
            <li key={d.slug}>
              <Link
                href={`/legal/${d.slug}`}
                className="flex flex-col gap-1 px-5 py-4 min-h-11 hover:bg-surface-light transition-colors"
              >
                <span className="font-medium text-foreground">{d.title}</span>
                <span className="text-sm text-foreground-secondary leading-relaxed">{d.summary}</span>
              </Link>
            </li>
          ))}
        </ul>
        <p className="mt-6 text-sm text-muted">
          Questions about any of these: <a className="underline" href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>.
        </p>
      </Section>
    </main>
  );
}
