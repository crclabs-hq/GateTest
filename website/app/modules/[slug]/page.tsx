import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import {
  getAllModuleSlugs,
  getModuleBySlug,
  getRelatedModules,
  getTotalModuleCount,
  type ResolvedModule,
} from "../../components/howitworks/module-slugs";
import { MarketingPage, Block } from "../../components/marketing/MarketingPage";
import { CommandVisual } from "../../components/marketing/visuals";
import { availabilityFor } from "./availability";
import { NonceScript } from "@/app/lib/seo/NonceScript";
import { readSalesState } from "@/app/lib/sales-state";
import { SALES_PAUSED_LINE, SALES_UNKNOWN_LINE } from "@/app/lib/sales-pause";
import { tierPrice } from "@/app/lib/format-price";
import { moduleLabel } from "@/app/lib/module-label";
import { withDefaultOgImage } from "@/app/lib/seo/schema";

interface PageParams {
  params: Promise<{ slug: string }>;
}

export async function generateStaticParams(): Promise<{ slug: string }[]> {
  return getAllModuleSlugs().map((slug) => ({ slug }));
}

export async function generateMetadata({ params }: PageParams): Promise<Metadata> {
  const { slug } = await params;
  const mod = getModuleBySlug(slug);
  if (!mod) {
    return { title: "Module not found — GateTest" };
  }
  const title = `${prettify(mod.name)} — GateTest module that catches it before you ship`;
  const description = `${mod.description} Runs as part of the GateTest scan suite — one config, ${getTotalModuleCount()} modules, AI auto-fix PR on the fix tiers.`;
  const canonical = `/modules/${mod.slug}`;
  return withDefaultOgImage({
    title,
    description,
    keywords: buildKeywords(mod),
    alternates: { canonical },
    openGraph: {
      title,
      description,
      url: canonical,
      siteName: "GateTest",
      type: "article",
    },
    twitter: {
      card: "summary_large_image",
      title,
      description,
    },
  });
}

const prettify = moduleLabel;

function buildKeywords(mod: { name: string }): string[] {
  const pretty = prettify(mod.name).toLowerCase();
  return [
    `${pretty} detection`,
    `${pretty} scanner`,
    `${pretty} bug`,
    `how to detect ${pretty}`,
    `how to fix ${pretty}`,
    `${pretty} static analysis`,
    `gatetest ${mod.name}`,
  ];
}

const COMPARISONS = ["snyk", "sonarqube", "semgrep", "codeql", "deepsource", "eslint", "github-code-scanning"];

export default async function ModulePage({ params }: PageParams) {
  const { slug } = await params;
  const mod: ResolvedModule | null = getModuleBySlug(slug);
  if (!mod) notFound();

  const related = getRelatedModules(slug, 6);
  const pretty = prettify(mod.name);
  const totalModules = getTotalModuleCount();
  const comingSoon = mod.category.comingSoon;
  // Which tiers really run this module — from the engine's suite table and
  // the Stripe tier table, so the page cannot promise a tier that skips it.
  const salesState = readSalesState();
  const open = salesState === "open";
  const avail = availabilityFor(mod.name, pretty, totalModules, open);
  // Paid-plan wording follows the server sales switch; prices come from the one tier table.
  const scanFixTier = open ? `Scan + Fix tier (${tierPrice("scan_fix")}) and Forensic Scan tier (${tierPrice("nuclear")})` : "Scan + Fix and Forensic Scan tiers";
  const notOnSale = open ? "" : ` ${salesState === "paused" ? SALES_PAUSED_LINE : SALES_UNKNOWN_LINE}`;
  const repoFix = avail.kind !== "live" && avail.kind !== "action";

  // FAQPage structured data — 4 questions per module
  const faqs = comingSoon
    ? [
        {
          q: `What does the ${pretty} module catch?`,
          a: mod.description,
        },
        {
          q: `Can I buy a scan that includes ${pretty} today?`,
          a: `No. ${comingSoon.reason} It's registered in the engine and documented here, but it isn't included in any purchasable tier.`,
        },
        {
          q: `Which tiers include the ${pretty} module?`,
          a: `None. ${comingSoon.reason}`,
        },
      ]
    : [
        {
          q: `What does the ${pretty} module catch?`,
          a: mod.description,
        },
        {
          q: `Does GateTest fix ${pretty} issues automatically?`,
          a: repoFix
            ? `Yes — on the ${scanFixTier}, the fix engine reads the finding, writes the fix, validates against the scanner, writes a regression test, and opens a pull request for your review.${notOnSale}`
            : avail.kind === "live"
              ? `Live-URL findings ship with plain-English fix instructions and, where the platform allows it, a generated config file. Auto-fix pull requests are written for repository findings on the ${open ? `Scan + Fix (${tierPrice("scan_fix")}) and Forensic (${tierPrice("nuclear")})` : "Scan + Fix and Forensic"} tiers.${notOnSale}`
              : `On the GitHub Action, with your own AI provider key, \`--auto-pr\` opens the fix PR from the same fix engine. The hosted ${open ? `Scan + Fix (${tierPrice("scan_fix")}) and Forensic (${tierPrice("nuclear")})` : "Scan + Fix and Forensic"} tiers auto-fix the repository findings they run.${notOnSale}`,
        },
        {
          q: `Which tiers include the ${pretty} module?`,
          a: avail.tiers,
        },
        {
          q: avail.kind === "licensed" ? `Can I run the ${pretty} module from the CLI?` : `Can I run the ${pretty} module from the CLI for free?`,
          a: avail.kind === "licensed"
            ? `Only with its entitlement. Install with \`npm i -g @gatetest/cli\` and run \`${avail.cli}\`. Without a key the module reports "not checked" rather than passing.`
            : `Yes — install with \`npm i -g @gatetest/cli\` and run \`${avail.cli}\`. The local CLI is free; paid tiers add AI auto-fix and the cross-finding correlation work.`,
        },
      ];


  const softwareJsonLd = {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    name: `GateTest — ${pretty}`,
    applicationCategory: "DeveloperApplication",
    operatingSystem: "Cross-platform (Node.js 20+)",
    ...(comingSoon || !avail.offer || readSalesState() !== "open"
      ? {}
      : {
          offers: {
            "@type": "Offer",
            price: avail.offer.price,
            priceCurrency: "USD",
            description: avail.offer.description,
          },
        }),
    aggregateRating: undefined, // not faked
  };


  const cliLine = `${avail.cli}`;
  const heroVisual = comingSoon ? undefined : (
    <CommandVisual
      title={`${mod.name} · run it locally`}
      lines={[
        { kind: "p", text: "npm i -g @gatetest/cli" },
        { kind: "p", text: cliLine },
        { kind: "d", text: avail.kind === "licensed" ? "Without a key this module reports: not checked." : avail.kind === "live" ? "Runs against a site you own." : "Runs against any local repository." },
      ]}
      caption={<>The command is the one this page&apos;s availability line is built from. Illustrative finding text is further down, labelled as such.</>}
    />
  );

  return (
    <>
      <NonceScript type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(softwareJsonLd) }} />
      <MarketingPage
        breadcrumbs={[
          { name: "Home", path: "/" },
          { name: "Modules", path: "/modules" },
          { name: mod.category.title, path: `/modules#${mod.category.id}` },
          { name: pretty },
        ]}
        hero={{
          scene: "security",
          badge: comingSoon ? "Not available" : mod.category.title,
          title: pretty,
          lede: mod.description,
          audience: comingSoon ? "teams following this module. It is registered in the engine but in no purchasable tier." : <>engineers who want {pretty.toLowerCase()} caught before code review, as one of {totalModules} checks in a single gate.</>,
          primary: comingSoon ? { label: "Email me if it launches", href: `mailto:support@gatetest.io?subject=${encodeURIComponent(`Notify me: ${pretty}`)}` } : undefined,
          secondary: { label: `See all ${totalModules} modules`, href: "/modules" },
          buy: comingSoon ? undefined : { tier: "full", label: "Buy a Full Scan" },
          visual: heroVisual,
        }}
        proof={{
          figures: [
            { value: totalModules, label: "modules in the gate this one belongs to" },
            { value: related.length, label: `related modules in ${mod.category.title}` },
            { value: "3", label: "answers on every report: passed, found, not checked" },
          ],
        }}
        faq={faqs}
        closing={{
          title: comingSoon ? `${pretty} is not available` : `Scan your repo for ${pretty.toLowerCase()}`,
          body: comingSoon ? `${comingSoon.reason} Want to hear if the penetration-testing product launches?` : "The free scan shows the headline findings. Every report says what passed, what was found and what could not be checked.",
          buy: comingSoon ? false : undefined,
        }}
      >
        <Block title="Why we catch it" lede={mod.category.blurb}>
          <p className="mk-prose">
            <b>{pretty}</b> sits in this category alongside {related.length} related modules. Checks fire in parallel and findings cluster by root cause; on the fix tiers the fix engine reads each finding, writes the fix, validates it against the scanner and opens a pull request.
          </p>
        </Block>

        <Block title={`How GateTest covers ${pretty.toLowerCase()}`}>
          {comingSoon ? (
            <div className="mk-prose">
              <p><strong>Not purchasable.</strong> {comingSoon.reason} It is registered in the engine, but no tier includes it.</p>
              <p><strong>Would require explicit authorization.</strong> If the product ships, live probes will only run against a target you have proven you own.</p>
            </div>
          ) : (
            <div className="mk-prose">
              <p><strong>{avail.lead}</strong> {avail.tiers}{avail.kind === "licensed" ? "" : " No additional configuration."}</p>
              <p><strong>{avail.kind === "licensed" ? "CLI with a key." : "Free CLI."}</strong> <code className="mk-mono">npm i -g @gatetest/cli &amp;&amp; {avail.cli}</code>{avail.kind === "live" ? " against a site you own." : " against any local repo."} {avail.kind === "licensed" ? "Without a key it reports \u201cnot checked\u201d." : "No paywall on the scanning itself."}</p>
              <p><strong>AI auto-fix PR.</strong> {repoFix
                ? "The Scan + Fix tier opens a pull request with the fix, a regression test and a pair-review by a second AI reviewer. The Forensic tier adds per-finding diagnosis and cross-finding correlation."
                : avail.kind === "live"
                  ? "Live-URL findings come with plain-English fix instructions. Auto-fix pull requests are for repository findings on the Scan + Fix and Forensic tiers."
                  : "On the GitHub Action, with your own AI provider key, --auto-pr opens the fix PR from the same fix engine that powers Scan + Fix and Forensic."}</p>
            </div>
          )}
        </Block>

        <Block title="What a finding looks like" lede="An illustrative example written for this page, not captured scan output. The real report for your code names the file and line.">
          <div className="mk-glass mk-term">
            <div className="mk-term-h"><span className="mk-mono">Illustrative example · {mod.name}</span></div>
            <pre tabIndex={0} aria-label="Illustrative example finding">{mod.example}</pre>
          </div>
        </Block>

        {related.length > 0 && (
          <Block title={`Related modules in ${mod.category.title}`}>
            <div className="mk-grid">
              {related.map((r) => (
                <Link key={r.slug} href={`/modules/${r.slug}`} className="mk-glass mk-card">
                  <h3>{prettify(r.name)}</h3>
                  <p>{r.description.slice(0, 120)}{r.description.length > 120 ? "\u2026" : ""}</p>
                </Link>
              ))}
            </div>
          </Block>
        )}

        <Block title="Comparing GateTest to another tool?">
          <ul className="mk-chips">
            {COMPARISONS.map((c) => (
              <li key={c}><Link href={`/compare/${c}`}>vs. {c.replace(/-/g, " ").replace(/\b\w/g, (ch) => ch.toUpperCase())}</Link></li>
            ))}
          </ul>
        </Block>
      </MarketingPage>
    </>
  );
}
