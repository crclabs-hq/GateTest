import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import {
  REGULATIONS,
  getAllRegulationSlugs,
  getRegulationBySlug,
  moduleNameToSlug,
} from "../catalog";
import { contentMetadata } from "../../lib/seo/schema";
import { SITE_URL } from "../../lib/site-url";
import { NonceScript } from "@/app/lib/seo/NonceScript";
import { PaidOnly } from "@/app/components/ScanCta";
import { BuyLink } from "@/app/components/BuyLink";
import { tierPrice } from "@/app/lib/format-price";
import { offersWhenOpen, schemaPrice } from "@/app/lib/seo/offers";
import { TOTAL_MODULES, HOSTED_FULL_SCAN_MODULES } from "@/app/lib/module-count";
import { MarketingPage, Block } from "../../components/marketing/MarketingPage";

interface PageParams {
  params: Promise<{ slug: string }>;
}

export async function generateStaticParams(): Promise<{ slug: string }[]> {
  return getAllRegulationSlugs().map((slug) => ({ slug }));
}

export async function generateMetadata({ params }: PageParams): Promise<Metadata> {
  const { slug } = await params;
  const reg = getRegulationBySlug(slug);
  if (!reg) return { title: "Regulation not found — GateTest" };
  return contentMetadata({
    title: `${reg.name} compliance scanning for developers | GateTest`,
    description: `Catch the code-level findings ${reg.name} (${reg.longName}) auditors look for — secret hygiene, PII in logs, TLS misconfig — in one GateTest scan.`.slice(0, 180),
    path: `/regulation/${reg.slug}`,
    ogType: "article",
    keywords: [
      `${reg.name.toLowerCase()} compliance`,
      `${reg.name.toLowerCase()} code scanning`,
      `${reg.name.toLowerCase()} developer checklist`,
      "compliance scanner",
      "code audit",
    ],
  });
}

// off-by-default: 2026-11-19 launch badges are a public claim that is true only after a launch happens (class d); docs/ops/FEATURE-SWITCHES.md
const SHOW_HN_BADGE = process.env.NEXT_PUBLIC_LAUNCH_HN === "1";

export default async function RegulationPage({ params }: PageParams) {
  const { slug } = await params;
  const reg = getRegulationBySlug(slug);
  if (!reg) notFound();

  // Absolute, not relative: this feeds JSON-LD only (no `alternates` here),
  // and schema.org consumers do not resolve against metadataBase.
  const canonical = `${SITE_URL}/regulation/${reg.slug}`;

  const softwareJsonLd = {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    name: `GateTest — ${reg.name} compliance scanner`,
    applicationCategory: "DeveloperApplication",
    operatingSystem: "Cross-platform (Node.js 20+)",
    url: canonical,
    description: `GateTest catches the technical findings auditors look for under ${reg.name} (${reg.longName}). One scan, modules including ${reg.topThreeModules.join(", ")}.`,
    offers: offersWhenOpen({
      "@type": "Offer",
      price: schemaPrice("full"),
      priceCurrency: "USD",
      description: `Full Scan — ${HOSTED_FULL_SCAN_MODULES} of ${TOTAL_MODULES} GateTest modules including ${reg.topThreeModules.join(", ")}`,
    }),
  };

  const faq = [
    { q: `Does GateTest make me ${reg.name} compliant?`, a: `No. ${reg.name} compliance is a programme, not a tool. GateTest finds the code-level issues auditors sample; the out-of-scope list on this page names what still needs people and process.` },
    { q: `Which checks matter most for ${reg.name}?`, a: `The three that do the heaviest lifting are ${reg.topThreeModules.join(", ")}. Each links to its module page with the full finding list.` },
    { q: "What if a check could not run?", a: "The report says not checked, with the reason. It is never counted as a pass, so a gap in coverage cannot read as a clean result." },
  ];

  return (
    <>
      <NonceScript type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(softwareJsonLd) }} />
      <MarketingPage
        breadcrumbs={[{ name: "Home", path: "/" }, { name: "Regulations", path: "/regulation" }, { name: reg.name }]}
        hero={{
          scene: "estate",
          badge: `Maps to ${reg.name}`,
          title: "Find what auditors sample, before they do.",
          lede: `One scan runs ${TOTAL_MODULES} checks over your code, from secrets and weak TLS to personal data in logs, and says what it could not check. The ${reg.name} mapping is below the fold, with sources.`,
          audience: "engineering and security leads who answer compliance questions with evidence from the repository, not from memory.",
          secondary: { label: "See the mapping", href: "#mapping" },
        }}
        proof={{
          figures: [
            { value: reg.catchableTechnicalFindings.length, label: `code-level findings mapped to ${reg.name}` },
            { value: reg.topThreeModules.length, label: "modules do the heaviest lifting" },
            { value: TOTAL_MODULES, label: "modules in the whole gate" },
            { value: reg.outOfScopeForGateTest.length, label: "areas a code scanner cannot answer, listed openly" },
          ],
        }}
        features={{
          title: "What you get from the scan itself",
          items: [
            { title: "A report you can hand over", body: "Passed, found and not checked, per module, with file and line for each finding. JSON reports carry a signature you can verify with gatetest verify-report.", href: "/how-it-works", cta: "How a scan runs" },
            { title: "Fixes, not just flags", body: "On the fix tiers a model writes the patch, the gate re-runs on it and a regression test is added.", href: "/fixes", cta: "See fixes" },
            { title: "A gate that stays on", body: "Run it on every pull request so a regression is caught the day it is written.", href: "/use-cases/ci-cd-quality-gate", cta: "CI quality gate" },
          ],
        }}
        faq={faq}
        closing={{
          title: "See the findings on your own code.",
          body: `The free scan shows the ${reg.name}-relevant findings in your repository in minutes.`,
          secondary: { label: "See the modules", href: "/modules" },
        }}
      >
        <Block id="mapping" title={`Where ${reg.name} meets the code`} lede={`${reg.longName}. ${reg.whyDevsCareThisYear}`}>
          <div className="mk-glass mk-feat" data-cols="2" style={{ marginBottom: 32 }}>
            <div>
              <h3>The regime</h3>
              <p>{reg.jurisdiction}. Effective since {reg.effectiveSince}.</p>
              <p className="mk-src"><b>Maximum penalty:</b> {reg.fineRange}</p>
              <p className="mk-src">Source: <a href={reg.authoritativeUrl} target="_blank" rel="noopener noreferrer">{reg.authoritativeUrl}</a></p>
            </div>
            <div>
              <h3>The three modules that do the most</h3>
              <ul className="mk-chips" style={{ margin: "8px 0 0" }}>
                {reg.topThreeModules.map((mod) => (
                  <li key={mod}><Link href={`/modules/${moduleNameToSlug(mod)}`} className="mk-mono">{mod}</Link></li>
                ))}
              </ul>
            </div>
          </div>
          <div className="mk-glass mk-feat" data-cols="2">
            <div>
              <h3>Technical findings GateTest catches</h3>
              <ul className="mk-prose" style={{ paddingLeft: "1.2em", marginTop: 12 }}>
                {reg.catchableTechnicalFindings.map((f) => <li key={f}>{f}</li>)}
              </ul>
            </div>
            <div>
              <h3>Out of scope: where you still need people</h3>
              <ul className="mk-prose" style={{ paddingLeft: "1.2em", marginTop: 12 }}>
                {reg.outOfScopeForGateTest.map((f) => <li key={f}>{f}</li>)}
              </ul>
            </div>
          </div>
        </Block>

        {reg.countriesAffected.length > 0 && (
          <Block title="Where this regime applies" lede="Country guides:">
            <ul className="mk-chips">
              {reg.countriesAffected.map((country) => (
                <li key={country}><Link href={`/for/${country}`} style={{ textTransform: "capitalize" }}>{country.replace(/-/g, " ")}</Link></li>
              ))}
            </ul>
          </Block>
        )}

        <Block title="How GateTest fits a compliance programme">
          <p className="mk-prose">
            GateTest is a code-quality and security scanner. It belongs in your CI pipeline, not in your auditor&apos;s office. It catches the technical findings auditors look for and does not replace policy, training, contracts or physical controls.
          </p>
        </Block>

        <PaidOnly>
          <Block title="Pricing">
            <div className="mk-grid">
              {[
                { key: "quick", name: "Quick", price: tierPrice("quick"), blurb: "4 essential modules" },
                { key: "full", name: "Full", price: tierPrice("full"), blurb: `${HOSTED_FULL_SCAN_MODULES} of ${TOTAL_MODULES} modules, scan only` },
                { key: "scan_fix", name: "Scan + Fix", price: tierPrice("scan_fix"), blurb: "Full scan and an AI auto-fix PR" },
                { key: "nuclear", name: "Forensic", price: tierPrice("nuclear"), blurb: "Everything plus correlation and a report" },
              ].map((tier) => (
                <div key={tier.name} className="mk-glass mk-card">
                  <h3>{tier.name}</h3>
                  <p><b>{tier.price}</b> {tier.blurb}</p>
                  <p><BuyLink tier={tier.key} label={`Buy ${tier.name}`} price={false} className="mk-more" /></p>
                </div>
              ))}
            </div>
          </Block>
        </PaidOnly>

        <Block title="Trust">
          <ul className="mk-chips">
            <li><span style={{ display: "inline-flex", padding: "7px 14px" }}>The CLI is free to run locally</span></li>
            {SHOW_HN_BADGE && <li><span style={{ display: "inline-flex", padding: "7px 14px" }}>As featured on Hacker News &amp; Product Hunt</span></li>}
          </ul>
        </Block>

        <Block title="Other regulations">
          <div className="mk-grid">
            {REGULATIONS.filter((r) => r.slug !== reg.slug).slice(0, 5).map((r) => (
              <Link key={r.slug} href={`/regulation/${r.slug}`} className="mk-glass mk-card">
                <h3>{r.name}</h3>
                <p>{r.longName}</p>
              </Link>
            ))}
          </div>
        </Block>
      </MarketingPage>
    </>
  );
}
