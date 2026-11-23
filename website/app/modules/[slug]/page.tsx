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
import PageHero from "../../components/site/PageHero";
import { availabilityFor } from "./availability";
import { NonceScript } from "@/app/lib/seo/NonceScript";
import { ScanCta, PaidOnly } from "@/app/components/ScanCta";
import { readSalesState } from "@/app/lib/sales-state";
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
  const avail = availabilityFor(mod.name, pretty, totalModules);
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
            ? `Yes — on the Scan + Fix tier ($199) and Forensic Scan tier ($399), the fix engine reads the finding, writes the fix, validates against the scanner, writes a regression test, and opens a pull request for your review.`
            : avail.kind === "live"
              ? `Live-URL findings ship with plain-English fix instructions and, where the platform allows it, a generated config file. Auto-fix pull requests are written for repository findings on the Scan + Fix ($199) and Forensic ($399) tiers.`
              : `On the GitHub Action, with your own AI provider key, \`--auto-pr\` opens the fix PR from the same fix engine. The hosted Scan + Fix ($199) and Forensic ($399) tiers auto-fix the repository findings they run.`,
        },
        {
          q: `Which tiers include the ${pretty} module?`,
          a: avail.tiers,
        },
        {
<<<<<<< Updated upstream
          q: avail.kind === "licensed" ? `Can I run the ${pretty} module from the CLI?` : `Can I run the ${pretty} module from the CLI for free?`,
          a: avail.kind === "licensed"
            ? `Only with its entitlement. Install with \`npm i -g @gatetest/cli\` and run \`${avail.cli}\`. Without a key the module reports "not checked" rather than passing.`
=======
          q: avail.entitlement ? `Can I run the ${pretty} module from the CLI?` : `Can I run the ${pretty} module from the CLI for free?`,
          a: avail.entitlement
            ? `Only with a No-Slop Gate key. Install with \`npm i -g @gatetest/cli\`, set GATETEST_API_KEY and run \`${avail.cli}\`. Without a key the module reports not checked, never a pass. Hosted Full, Scan + Fix, Forensic and Continuous scans carry the entitlement themselves.`
>>>>>>> Stashed changes
            : `Yes — install with \`npm i -g @gatetest/cli\` and run \`${avail.cli}\`. The local CLI is free; paid tiers add AI auto-fix and the cross-finding correlation work.`,
        },
      ];

  const faqJsonLd = {
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: faqs.map((f) => ({
      "@type": "Question",
      name: f.q,
      acceptedAnswer: { "@type": "Answer", text: f.a },
    })),
  };

  // SoftwareApplication structured data — omit the Offer entirely when
  // nothing purchasable runs the module (Coming Soon, or CLI/Action-only);
  // a schema.org Offer implies it's for sale today, which would be false.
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

  const h2 = "v2-h2 !text-2xl sm:!text-3xl";

  return (
    <main>
      <NonceScript type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(faqJsonLd) }} />
      <NonceScript type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(softwareJsonLd) }} />

      <PageHero
        eyebrow={
          <>
            <Link href="/modules" className="hover:text-foreground transition-colors">Modules</Link>
            <span aria-hidden="true">/</span>
            <Link href={`/modules#${mod.category.id}`} className="hover:text-foreground transition-colors">{mod.category.title}</Link>
            {comingSoon && <span className="text-[var(--v2-warn)]">· Not available</span>}
          </>
        }
        title={pretty}
        lede={mod.description}
        actions={
          comingSoon ? (
            <p className="text-sm text-[var(--v2-muted)] leading-relaxed">Not included in any purchasable tier. {comingSoon.reason}</p>
          ) : (
            <p className="text-sm text-[var(--v2-muted)] leading-relaxed">
              One of {totalModules} modules in the GateTest scan suite. Catches the issue before it reaches code review, and on paid tiers opens a pull request with the fix already written.
            </p>
          )
        }
      >
        {/* Example finding — what CI sees, so it stays a dark panel */}
        <div className="rounded-2xl bg-panel border border-panel-border overflow-hidden">
          <div className="border-b border-panel-border px-4 py-2.5 flex items-center gap-2">
            <span className="w-3 h-3 rounded-full bg-danger/80" aria-hidden="true" />
            <span className="w-3 h-3 rounded-full bg-warning/80" aria-hidden="true" />
            <span className="w-3 h-3 rounded-full bg-success/80" aria-hidden="true" />
            <span className="ml-2 text-xs text-panel-muted font-mono">Illustrative example (not captured output) · {mod.name}</span>
          </div>
          <pre className="p-5 text-sm font-mono text-panel-foreground whitespace-pre-wrap leading-relaxed">{mod.example}</pre>
        </div>
      </PageHero>

      <div className="v2-wrap-narrow py-16 sm:py-20">
        {/* Category context */}
        <section className="mb-12">
          <h2 className={`${h2} mb-4`}>Why we catch it</h2>
          <p className="text-[var(--v2-muted)] leading-relaxed mb-3">{mod.category.blurb}</p>
          <p className="text-[var(--v2-muted)] leading-relaxed">
            The <span className="text-[var(--v2-accent)] font-medium">{pretty}</span> module sits in this category alongside {related.length} related modules. Together they form one of the layers of a GateTest scan — checks fire in parallel, findings cluster by root cause, and on paid tiers the AI auto-fix loop reads each finding, writes the fix, validates against the scanner, and opens a PR.
          </p>
        </section>

        {/* How GateTest covers this */}
        <section className="mb-12">
          <h2 className={`${h2} mb-4`}>How GateTest covers {pretty.toLowerCase()}</h2>
          {comingSoon ? (
            <ul className="space-y-3 text-[var(--v2-muted)] leading-relaxed">
              <li className="flex items-start gap-2">
                <span className="text-[var(--v2-warn)] mt-1" aria-hidden="true">&#9679;</span>
                <span><strong className="text-[var(--v2-fg)]">Not purchasable.</strong> {comingSoon.reason} It&apos;s registered in the engine, but no tier includes it.</span>
              </li>
              <li className="flex items-start gap-2">
                <span className="text-[var(--v2-warn)] mt-1" aria-hidden="true">&#9679;</span>
                <span><strong className="text-[var(--v2-fg)]">Would require explicit authorization.</strong> If the future product ships, live probes will only run against a target you&apos;ve proven you own.</span>
              </li>
            </ul>
          ) : (
            <ul className="space-y-3 text-[var(--v2-muted)] leading-relaxed">
              <li className="flex items-start gap-2">
                <span className="text-[var(--v2-accent)] mt-1" aria-hidden="true">&#10003;</span>
                <span><strong className="text-[var(--v2-fg)]">{avail.lead}</strong> {avail.tiers}{avail.kind === "licensed" ? "" : " No additional configuration."}</span>
              </li>
              <li className="flex items-start gap-2">
                <span className="text-[var(--v2-accent)] mt-1" aria-hidden="true">&#10003;</span>
<<<<<<< Updated upstream
                <span><strong className="text-[var(--v2-fg)]">{avail.kind === "licensed" ? "CLI with a key." : "Free CLI."}</strong> <code className="text-[var(--v2-fg)] text-sm bg-[var(--v2-bg-alt)] border border-[var(--v2-line-strong)] px-1.5 py-0.5 rounded">npm i -g @gatetest/cli && {avail.cli}</code>{avail.kind === "live" ? " against a site you own." : " against any local repo."} {avail.kind === "licensed" ? "Without a key it reports \u201cnot checked\u201d." : "No paywall on the scanning itself."}</span>
=======
                {avail.entitlement ? (
                  <span><strong className="text-[var(--v2-fg)]">Key-gated.</strong> This is a licensed module: it runs only with a No-Slop Gate key (<Link href="/no-slop" className="underline">/no-slop</Link>). <code className="text-[var(--v2-fg)] text-sm bg-[var(--v2-bg-alt)] border border-[var(--v2-line-strong)] px-1.5 py-0.5 rounded">npm i -g @gatetest/cli && GATETEST_API_KEY=&lt;your key&gt; {avail.cli}</code> Without a key it reports <strong>not checked</strong>, never a pass.</span>
                ) : (<span><strong className="text-[var(--v2-fg)]">Free CLI.</strong> <code className="text-[var(--v2-fg)] text-sm bg-[var(--v2-bg-alt)] border border-[var(--v2-line-strong)] px-1.5 py-0.5 rounded">npm i -g @gatetest/cli && {avail.cli}</code>{avail.kind === "live" ? " against a site you own." : " against any local repo."} No paywall on the scanning itself.</span>)}
>>>>>>> Stashed changes
              </li>
              <li className="flex items-start gap-2">
                <span className="text-[var(--v2-accent)] mt-1" aria-hidden="true">&#10003;</span>
                <span><strong className="text-[var(--v2-fg)]">AI auto-fix PR.</strong> {repoFix
                  ? "Scan + Fix tier opens a pull request with the fix, a regression test, and a pair-review by a second AI reviewer. Forensic Scan tier adds per-finding diagnosis and cross-finding attack-chain correlation."
                  : avail.kind === "live"
                    ? "Live-URL findings come with plain-English fix instructions. Auto-fix pull requests are for repository findings on the Scan + Fix and Forensic tiers."
                    : "On the GitHub Action, with your own AI provider key, --auto-pr opens the fix PR from the same fix engine that powers Scan + Fix and Forensic."}</span>
              </li>
              <li className="flex items-start gap-2">
                <span className="text-[var(--v2-accent)] mt-1" aria-hidden="true">&#10003;</span>
                <span><strong className="text-[var(--v2-fg)]">Honest confidence rating.</strong> Findings come with high / medium / low confidence so noisy patterns don&apos;t block the gate. The confidence-calibrator trainer reads customer suppressions and tightens rules over time.</span>
              </li>
            </ul>
          )}
        </section>

        {/* CTA */}
        {comingSoon ? (
          <section className="mb-12 v2-callout text-center py-8" data-tone="warn">
            <h2 className={`${h2} mb-3`}>{pretty} is not available</h2>
            <p className="text-[var(--v2-muted)] mb-6">{comingSoon.reason} Want to hear if the penetration-testing product launches?</p>
            <div className="flex flex-col sm:flex-row gap-3 justify-center">
              <a
                href={`mailto:support@gatetest.io?subject=${encodeURIComponent(`Notify me: ${pretty}`)}`}
                className="v2-btn v2-btn-primary"
              >
                Email me if it launches
              </a>
              <Link href="/modules" className="v2-btn">
                See all {totalModules} modules
              </Link>
            </div>
          </section>
        ) : (
          <section className="mb-12 v2-callout text-center py-8">
            <h2 className={`${h2} mb-3`}>Scan your repo for {pretty.toLowerCase()}</h2>
            <p className="text-[var(--v2-muted)] mb-6">Free preview of the headline findings.<PaidOnly> Pay per scan, not per seat — one-time scans never auto-renew.</PaidOnly></p>
            <div className="flex flex-col sm:flex-row gap-3 justify-center">
              <ScanCta href="/#pricing" className="v2-btn v2-btn-primary" label="Run a scan" />
              <Link href="/modules" className="v2-btn">
                See all {totalModules} modules
              </Link>
            </div>
          </section>
        )}

        {/* FAQ */}
        <section className="mb-12">
          <h2 className={`${h2} mb-6`}>Frequently asked questions</h2>
          <div className="space-y-4">
            {faqs.map((f) => (
              <div key={f.q} className="v2-card">
                <h3 className="text-[var(--v2-fg)] font-semibold mb-2 leading-snug">{f.q}</h3>
                <p className="text-[var(--v2-muted)] text-sm leading-relaxed">{f.a}</p>
              </div>
            ))}
          </div>
        </section>

        {/* Related modules — internal linking */}
        {related.length > 0 && (
          <section className="mb-12">
            <h2 className={`${h2} mb-6`}>Related modules in {mod.category.title}</h2>
            <div className="grid sm:grid-cols-2 gap-3">
              {related.map((r) => (
                <Link key={r.slug} href={`/modules/${r.slug}`} className="v2-card block">
                  <div className="text-[var(--v2-fg)] font-semibold mb-1">{prettify(r.name)}</div>
                  <div className="text-[var(--v2-muted)] text-sm leading-snug">{r.description.slice(0, 120)}{r.description.length > 120 ? "…" : ""}</div>
                </Link>
              ))}
            </div>
          </section>
        )}

        {/* Cross-links to comparisons */}
        <section className="v2-card">
          <h2 className="v2-kicker font-semibold mb-3">Comparing GateTest to another tool?</h2>
          <div className="flex flex-wrap gap-2">
            {COMPARISONS.map((c) => (
              <Link
                key={c}
                href={`/compare/${c}`}
                className="px-3 py-1.5 rounded-full bg-[var(--v2-bg)] border border-[var(--v2-line-strong)] text-sm text-[var(--v2-muted)] hover:text-[var(--v2-fg)] hover:border-[var(--v2-accent)] transition-colors"
              >
                vs. {c.replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())}
              </Link>
            ))}
          </div>
        </section>
      </div>
    </main>
  );
}
