import type { Metadata } from "next";
import Link from "next/link";
import { REGULATIONS } from "./catalog";
import { SITE_URL } from "@/app/lib/site-url";
import { NonceScript } from "@/app/lib/seo/NonceScript";
import { withDefaultOgImage } from "@/app/lib/seo/schema";
import { TOTAL_MODULES } from "@/app/lib/module-count";
import { MarketingPage, Block } from "../components/marketing/MarketingPage";

export const metadata: Metadata = withDefaultOgImage({
  title: "Compliance regulations — what GateTest catches for GDPR, HIPAA, CCPA, PCI DSS, ISO 27001",
  description:
    "Browse the technical findings GateTest catches under the world's major compliance regimes. One scan covers code-level evidence auditors sample.",
  alternates: { canonical: "/regulation" },
  openGraph: {
    title: "Compliance regulations — what GateTest catches",
    description:
      "Technical findings GateTest catches under GDPR, HIPAA, CCPA, PCI DSS, and ISO 27001.",
    url: "/regulation",
    siteName: "GateTest",
    type: "website",
  },
});

export default function RegulationIndexPage() {
  const collectionJsonLd = {
    "@context": "https://schema.org",
    "@type": "CollectionPage",
    name: "Compliance regulations — GateTest coverage",
    url: `${SITE_URL}/regulation`,
    hasPart: REGULATIONS.map((r) => ({
      "@type": "WebPage",
      url: `${SITE_URL}/regulation/${r.slug}`,
      name: `${r.name} — ${r.longName}`,
      description: r.whyDevsCareThisYear,
    })),
  };

  return (
    <>
      <NonceScript type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(collectionJsonLd) }} />
      <MarketingPage
        breadcrumbs={[{ name: "Home", path: "/" }, { name: "Regulations" }]}
        hero={{
          scene: "security",
          badge: `Maps to ${REGULATIONS.length} compliance regimes`,
          title: "Evidence from your code, before the audit asks.",
          lede: `One scan runs ${TOTAL_MODULES} checks and reports what passed, what was found and what could not be checked. Each regime page below ties the findings to its clauses, with sources.`,
          audience: "engineering and security leads who answer compliance questions from the repository.",
          secondary: { label: "See the regimes", href: "#regimes" },
        }}
        features={{
          title: "Honest about the edges",
          items: [
            { title: "Code-level findings only", body: "Secrets in source, missing TLS, personal data in logs, unrotated keys: the things an auditor can sample in a repository." },
            { title: "Out of scope is published", body: "Every regime page lists what a code scanner cannot answer: physical security, contracts, training and governance." },
            { title: "Sources beside every claim", body: "Penalty figures and regime facts link to the authority that publishes them." },
          ],
        }}
        faq={[
          { q: "Does a clean scan mean I am compliant?", a: "No. Compliance is a programme made of people, process and code. GateTest covers the code-level evidence and lists what it does not cover on each regime's page." },
        ]}
        closing={{ title: "One scan, every regime's technical findings.", secondary: { label: "All modules", href: "/modules" } }}
      >
        <Block id="regimes" title="Pick a regime">
          <div className="mk-grid">
            {REGULATIONS.map((reg) => (
              <Link key={reg.slug} href={`/regulation/${reg.slug}`} className="mk-glass mk-card">
                <span className="mk-mono">{reg.effectiveSince}</span>
                <h3>{reg.name}</h3>
                <p style={{ color: "var(--ink)", marginBottom: 6 }}>{reg.longName}</p>
                <p>{reg.whyDevsCareThisYear.slice(0, 140)}{reg.whyDevsCareThisYear.length > 140 ? "…" : ""}</p>
              </Link>
            ))}
          </div>
        </Block>
      </MarketingPage>
    </>
  );
}
