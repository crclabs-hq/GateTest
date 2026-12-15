import type { Metadata } from "next";
import Link from "next/link";
import { Hero, Section, Card, Pricing as V2Pricing } from "../components/v2";
import AfterFree from "../components/AfterFree";
import { OrgLadder, PackSuites } from "../components/v2/CatalogPricing";
import { TOTAL_MODULES } from "@/app/lib/module-count";
import { breadcrumbSchema, contentMetadata, jsonLd } from "../lib/seo/schema";
import { NonceScript } from "@/app/lib/seo/NonceScript";
import { PaidOnly } from "@/app/components/ScanCta";
import { readSalesState } from "@/app/lib/sales-state";

/**
 * /pricing, the canonical pricing URL. Every price is read from lib/product-catalog.ts
 * (OrgLadder, PackSuites) or lib/checkout-tiers.ts (V2Pricing): none is typed here, and
 * tests/product-catalog-sync.test.js fails on a figure the catalog does not hold. The
 * module count is TOTAL_MODULES. "Charged upfront at checkout" is the real Stripe behaviour
 * (Craig 2026-05-18); pricing-consistency.test.js guards that wording.
 */

export const metadata: Metadata = contentMetadata({
  title: "GateTest pricing — flat per organisation, or pay per audit",
  description:
    "Every GateTest plan in one place: flat organisation plans capped by active committers with no per-seat charge, one-time audits billed per run, monthly audit-pack suites, and quoted M&A and on-premises appliance terms. The engine is free if you run it yourself.",
  path: "/pricing",
  keywords: [
    "gatetest pricing",
    "code scanning pricing",
    "pay per scan",
    "static analysis pricing",
    "sonarqube pricing alternative",
    "snyk pricing alternative",
  ],
});

/** Pages a buyer actually wants before they reach for a card. All real routes. */
const NEXT_STEPS: { href: string; title: string; body: string }[] = [
  { href: "/modules", title: `Browse all ${TOTAL_MODULES} modules`, body: "Every check the engine runs, by category — with a page per module." },
  { href: "/compare", title: "How GateTest compares", body: "Side by side against SonarQube, Snyk, ESLint, Semgrep, CodeQL and more." },
  { href: "/how-it-works", title: "How a scan runs", body: "What happens between checkout and the report landing in your repo." },
  { href: "/trust", title: "What we do with your code", body: "Storage, retention and our security posture — including what we are not." },
  { href: "/enterprise", title: "Enterprise", body: "Enterprise terms, an MSA and the Sovereign Appliance for large organisations." },
  { href: "/legal/refunds", title: "Refund policy", body: "What happens when a scan fails or a run does not deliver." },
];

export default function PricingPage() {
  return (
    <div>
      <NonceScript
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: jsonLd(
            breadcrumbSchema([{ name: "GateTest", path: "/" }, { name: "Pricing" }]),
          ),
        }}
      />

      <main>
        <Section wrap={false}>
          <div className="v2-wrap">
            <Hero
              kicker="Pricing"
              title="GateTest pricing"
              lede={
                <>
                  Flat organisation plans with no per-seat charge, one-time audits billed
                  per run, monthly audit-pack suites, and quoted terms for{" "}
                  <Link href="/enterprise" className="text-accent hover:underline">Enterprise</Link>{" "}
                  and the Sovereign Appliance.
                  <PaidOnly>
                    {" "}Everything is charged upfront at checkout — no seats, no
                    minimum commitment, no sales call to see a price.
                  </PaidOnly>
                </>
              }
            />
          </div>
        </Section>

        <Section tight>
          <OrgLadder />
        </Section>

        <Section tight>
          <V2Pricing state={readSalesState()} />
        </Section>

        <Section tight>
          <PackSuites />
        </Section>

        <AfterFree />

        <Section tight>
          <h2 className="v2-h2 mb-8">Before you decide</h2>
          <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {NEXT_STEPS.map((s) => (
              <Link key={s.href} href={s.href}>
                <Card className="h-full">
                  <h3 className="font-semibold text-foreground text-sm mb-1.5">{s.title}</h3>
                  <p className="text-xs text-muted leading-relaxed">{s.body}</p>
                </Card>
              </Link>
            ))}
          </div>
          <p className="text-sm text-muted mt-8">
            Already subscribed?{" "}
            <Link href="/billing" className="text-accent hover:underline">Manage your subscription</Link>
            .
          </p>
        </Section>
      </main>
    </div>
  );
}
