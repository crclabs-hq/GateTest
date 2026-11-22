import type { Metadata } from "next";
import Link from "next/link";
import PageHero from "../../components/site/PageHero";
import Section from "../../components/site/Section";
import { SalesGate } from "@/app/components/SalesGate";
import { installedState, HEADLINES, stepsFor } from "./installed-state";
import { StateGlyph } from "@/app/components/StateGlyph";
import { siteUrl } from "@/app/lib/site-url";

export const metadata: Metadata = {
  alternates: { canonical: siteUrl("/github/installed") },
  title: "GateTest on GitHub — Installation",
  description: "What happens after the GateTest GitHub App is installed: the free deterministic gate runs on each push and PR to a connected repo.",
  robots: { index: false, follow: true },
};

export const dynamic = "force-dynamic";


export default async function Installed({
  searchParams,
}: {
  searchParams: Promise<{ setup_action?: string | string[] }>;
}) {
  const params = await searchParams;
  const raw = params.setup_action;
  const state = installedState(Array.isArray(raw) ? raw[0] : raw);
  const head = HEADLINES[state];
  return (
    <main>
      <PageHero
        align="center"
        eyebrow={head.eyebrow}
        title={<span className="gradient-text">{head.title}</span>}
        lede={head.lede}
      />

      <Section narrow>
        <div className="max-w-xl mx-auto text-center">
          {/* Success state */}
          <p className="flex justify-center mb-8 text-sm text-foreground" data-testid="installed-state" data-state={state}>
            <StateGlyph state={state === "pending" ? "queued" : "notChecked"} label={state === "pending" ? "Pending approval" : "Not verified from this page"} />
          </p>

          {/* What happens next — what the CI sees, so it stays a dark panel */}
          <div className="rounded-xl bg-panel text-panel-foreground border border-panel-border overflow-hidden max-w-md mx-auto mb-10">
            <div className="flex items-center gap-2 px-4 py-3 border-b border-panel-border bg-panel-alt">
              <div className="w-3 h-3 rounded-full bg-danger/80" />
              <div className="w-3 h-3 rounded-full bg-warning/80" />
              <div className="w-3 h-3 rounded-full bg-success/80" />
              <span className="ml-3 text-xs text-panel-muted">What happens next</span>
            </div>
            <div className="p-6 text-left text-sm space-y-3">
              {stepsFor(state).map((step, i) => (
                <div key={step} className="flex items-start gap-3">
                  <span className="text-panel-muted shrink-0 font-mono" aria-hidden="true">{i + 1}.</span>
                  <span className="text-panel-muted">{step}</span>
                </div>
              ))}
            </div>
          </div>

          {/* Upgrade CTA — a paid prompt, so only while sales are open. */}
          <SalesGate closed={null}>
          <div className="card p-6 max-w-md mx-auto mb-8">
            <h2 className="font-display font-bold text-foreground mb-2">Want auto-fixes too?</h2>
            <p className="text-sm text-muted mb-4">
              Upgrade to Scan + Fix and GateTest will automatically create PRs
              that fix the issues it finds. From $199 per scan.
            </p>
            <Link
              href="/#pricing"
              className="btn-cta inline-block px-6 py-3 text-sm font-semibold rounded-xl"
            >
              See Pricing
            </Link>
          </div>
          </SalesGate>

          <div className="mb-6">
            <Link href="/dashboard" className="btn-cta inline-block px-6 py-3 text-sm font-semibold rounded-xl">Open the dashboard</Link>
          </div>
          <Link
            href="/"
            className="inline-flex items-center min-h-6 text-sm text-muted hover:text-foreground transition-colors"
          >
            &larr; Back to GateTest
          </Link>
        </div>
      </Section>
    </main>
  );
}
