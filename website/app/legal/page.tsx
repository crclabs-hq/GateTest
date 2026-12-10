import Link from "next/link";
import PageHero from "../components/site/PageHero";
import Section from "../components/site/Section";
import { breadcrumbSchema, contentMetadata, jsonLd } from "../lib/seo/schema";
import { NonceScript } from "@/app/lib/seo/NonceScript";
import { SUPPORT_EMAIL } from "@/app/lib/site-url";
import { LEGAL_GROUPS, publishedLegalPages } from "./_pages";

export const metadata = contentMetadata({
  title: "Legal — GateTest terms, policies and enterprise MSA",
  description: "Every published GateTest legal policy, plus the complete word-for-word Legal Compendium and Enterprise MSA for customers, procurement, and legal counsel.",
  path: "/legal",
});

export default function LegalIndexPage() {
  const pages = publishedLegalPages();
  return (
    <main>
      <NonceScript
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: jsonLd(breadcrumbSchema([{ name: "GateTest", path: "/" }, { name: "Legal" }])) }} /* gluecron:allow-static-scan — ld+json built from constant literals; jsonLd() escapes < (website/app/lib/seo/schema.ts:240) */
      />
      <PageHero
        eyebrow="Legal"
        title="Terms, policies and enterprise legal suite"
        lede="Every published policy governing GateTest and your data, plus a single word-for-word printable compendium for enterprise procurement and legal counsel."
      />
      <Section>
        <div className="mb-8 rounded-xl border border-border bg-[var(--surface-solid)] p-5 sm:p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <p className="text-xs font-semibold uppercase tracking-wide text-muted mb-1">
              For Customers, Enterprise Procurement &amp; Legal Counsel
            </p>
            <h2 className="text-lg font-semibold text-foreground">
              Complete Word-for-Word Legal Compendium &amp; Enterprise MSA
            </h2>
            <p className="text-sm text-foreground-secondary mt-1 max-w-2xl leading-relaxed">
              Read or print every published policy, the Enterprise Master Subscription Agreement, and our server-side refund evidence &amp; zero-keylogging disclosure verbatim on one page.
            </p>
          </div>
          <Link
            href="/legal-compendium"
            className="btn-cta inline-flex items-center justify-center whitespace-nowrap rounded-full px-5 py-2.5 text-sm font-semibold min-h-11"
          >
            Open Word-for-Word Compendium →
          </Link>
        </div>

        <div className="grid md:grid-cols-3 gap-6">
          {LEGAL_GROUPS.map((group) => (
            <div key={group} className="rounded-xl border border-border bg-[var(--surface-solid)] p-5">
              <h2 className="text-sm font-semibold uppercase tracking-wide text-muted mb-3">{group}</h2>
              <ul className="divide-y divide-border">
                {pages.filter((p) => p.group === group).map((p) => (
                  <li key={p.slug}>
                    <Link
                      href={p.href}
                      className="flex items-center justify-between py-3 min-h-11 text-sm font-medium text-foreground hover:text-[var(--v2-accent)] transition-colors"
                    >
                      <span>{p.label}</span>
                      <span aria-hidden="true" className="text-muted">→</span>
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>

        <p className="mt-6 text-sm text-muted">
          Questions about any of these documents or Enterprise MSA requests: <a className="underline" href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>.
        </p>
      </Section>
    </main>
  );
}
