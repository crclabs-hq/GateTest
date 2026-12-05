import Link from "next/link";
import PageHero from "../components/site/PageHero";
import Section from "../components/site/Section";
import { SITE_URL, SUPPORT_EMAIL } from "@/app/lib/site-url";
import { NonceScript } from "@/app/lib/seo/NonceScript";
import { distribution, GITHUB_ACTION_MARKETPLACE_URL, NPM_CLI_URL, SOURCE_REPO_URL } from "@/app/lib/distribution";
import { ScanCta, PaidOnly } from "@/app/components/ScanCta";
import { offersWhenOpen, schemaPrice } from "@/app/lib/seo/offers";
import { CASCADE_RULES, LIMITATIONS, USE_CASES, STEPS, STAGES } from "./data";

/**
 * Public marketing page for the Pipeline Trace workflow.
 *
 * Mirrors the contract in `website/app/lib/pipeline-trace/correlator.js`
 * (10 cascade rules) and the admin UI at `/admin/pipeline-trace`.
 *
 * Honesty rules per CLAUDE.md Forbidden #1:
 * - "Reads GitHub APIs" is literally true — see correlator.js / route.
 * - This page makes no module-count claim; the count lives in site-stats.
 * - Pipeline Trace is an operator-console tool (admin cookie), not a
 *   self-serve purchase — the $29 Offer in the JSON-LD is the Quick scan.
 * - No claims about "tracking N teams" — we have no proof.
 *
 * Chrome: the site header and footer come from app/layout.tsx; this page
 * renders neither. Colours are tokens; the two diagram panels are the only
 * deliberately dark surfaces (bg-panel).
 */

const PANEL = "rounded-2xl border border-panel-border bg-panel text-panel-foreground";
const VERDICT = "rounded-lg border border-teal-400/30 bg-teal-500/10";
const EYEBROW =
  "inline-flex items-center gap-2 px-3 py-1 rounded-full border border-border bg-[var(--surface-solid)] text-2xs text-muted font-mono uppercase tracking-widest mb-4";

function LiveScanCounter() {
  // off-by-default: 2026-11-19 the counter has no stats endpoint behind it (class c); docs/ops/FEATURE-SWITCHES.md
  if (process.env.NEXT_PUBLIC_LIVE_COUNTER !== "1") return null;
  return (
    <div className="text-xs text-muted font-mono">
      Live scan counter — wiring in flight
    </div>
  );
}

export default function PipelineTracePage() {
  // off-by-default: 2026-11-19 launch badges are a public claim that is true only after a launch happens (class d); docs/ops/FEATURE-SWITCHES.md
  const showLaunchBadges = process.env.NEXT_PUBLIC_LAUNCH_HN === "1";

  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    name: "GateTest Pipeline Trace",
    applicationCategory: "DeveloperApplication",
    operatingSystem: "Web, Linux, macOS",
    description:
      "GateTest Pipeline Trace checks source HEAD, latest CI, latest deploy, and the live URL — then localises divergence to one stage via a 10-rule cascade.",
    offers: offersWhenOpen({
      "@type": "Offer",
      name: "Quick Scan",
      description: "Pipeline Trace itself runs from the operator console; the Quick scan is the self-serve entry point.",
      price: schemaPrice("quick"),
      priceCurrency: "USD",
      url: `${SITE_URL}/scan`,
    }),
    url: `${SITE_URL}/pipeline-trace`,
    publisher: {
      "@type": "Organization",
      name: "GateTest",
      url: SITE_URL,
    },
  };

  return (
    <div className="bg-background">
      <NonceScript
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
      />

      <main>
        {/* === Hero === */}
        <PageHero
          eyebrow="Deploy-chain divergence localisation"
          title={
            <>
              <span className="gradient-text">Pipeline Trace</span>
              <br />
              <span className="text-3xl sm:text-4xl lg:text-5xl">
                finds where the deploy is stuck.
              </span>
            </>
          }
          lede="Source HEAD, latest CI, latest deploy, live URL — four probes, one verdict. A 10-rule cascade names the stage holding your update."
          actions={
            <>
              <ScanCta href="/scan" className="btn-cta inline-flex items-center justify-center px-6 py-3 text-sm" label="Run a scan" />
              <a
                href="#how-it-works"
                className="btn-secondary inline-flex items-center justify-center px-6 py-3 text-sm"
              >
                See it in action
              </a>
              <p className="basis-full mt-3 text-xs text-muted leading-relaxed">
                Free local CLI · Deterministic 10-rule cascade — no model
                call in the verdict
              </p>
            </>
          }
        >
          {/* Hero diagram preview — a deliberately dark panel */}
          <div className={`${PANEL} p-5 sm:p-7`}>
            <div className="text-2xs uppercase tracking-widest text-panel-muted font-mono mb-4">
              Pipeline trace verdict
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mb-6">
              {STAGES.map((s, i) => (
                <div
                  key={s.name}
                  className={`rounded-lg border ${s.border} p-3 bg-gradient-to-b ${s.color}`}
                >
                  <div className={`text-2xs font-mono font-bold ${s.panelText}`}>
                    {i + 1}.{s.name}
                  </div>
                  <div className="text-panel-muted text-2xs mt-1.5 font-mono">
                    {i < 2 ? "a3f9c12" : "8c1bea0"}
                  </div>
                </div>
              ))}
            </div>
            <div className={`${VERDICT} p-4`}>
              <div className="text-2xs uppercase tracking-widest text-teal-300 font-mono mb-1">
                Verdict: DEPLOY · high confidence
              </div>
              <div className="text-sm font-medium leading-snug">
                Last deploy is behind CI
              </div>
              <div className="text-panel-muted text-xs mt-2 leading-relaxed">
                Rule 5 — CI succeeded on a3f9c12 (matches source HEAD),
                but the latest deploy is for an older commit 8c1bea0.
              </div>
            </div>
          </div>
        </PageHero>

        {/* === What it answers === */}
        <Section
          title="Where between the merged commit and what the user sees is the update stuck?"
          lede="Four stages, in order. Each stage compares against its predecessor. The first divergence is the answer."
        >
          <div className="grid sm:grid-cols-2 md:grid-cols-4 gap-4">
            {STAGES.map((s, i) => (
              <div
                key={s.name}
                className={`card border ${s.border} p-5 bg-gradient-to-b ${s.color}`}
              >
                <div className={`text-xs font-mono font-bold ${s.text} mb-2`}>
                  STAGE {i + 1} · {s.name}
                </div>
                <div className="text-foreground font-semibold text-sm mb-2">
                  {s.role}
                </div>
                <p className="text-muted text-xs leading-relaxed">
                  {s.detail}
                </p>
              </div>
            ))}
          </div>
        </Section>

        {/* === How it works === */}
        <Section id="how-it-works" alt eyebrow="How it works" title="Four probes. One verdict.">
          <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-12">
            {STEPS.map((step) => (
              <div key={step.n} className="card p-5">
                <div className="text-accent font-mono text-xs mb-3">{step.n}</div>
                <div className="text-foreground font-semibold text-sm mb-2">{step.t}</div>
                <p className="text-muted text-xs leading-relaxed">{step.d}</p>
              </div>
            ))}
          </div>

          {/* Visual flow — 4 stages horizontal on md+, vertical on mobile */}
          <div className={`${PANEL} p-6 sm:p-8`}>
            <div className="flex flex-col md:flex-row gap-3 items-stretch md:items-center mb-6">
              {STAGES.map((s, idx) => (
                <div key={s.name} className="flex-1 flex md:items-center gap-3">
                  <div className={`flex-1 rounded-lg border ${s.border} p-4 bg-gradient-to-b ${s.color}`}>
                    <div className={`text-2xs font-mono font-bold ${s.panelText} mb-1`}>
                      STAGE {idx + 1}
                    </div>
                    <div className="font-semibold text-sm">{s.name}</div>
                    <div className="text-panel-muted text-xs mt-1">{s.role}</div>
                  </div>
                  {idx < STAGES.length - 1 ? (
                    <div className="text-panel-muted font-mono text-lg hidden md:block" aria-hidden="true">→</div>
                  ) : null}
                </div>
              ))}
            </div>
            <div className="flex justify-center mb-4">
              <svg width="32" height="32" viewBox="0 0 32 32" className="text-teal-400" aria-hidden="true">
                <path d="M16 4 L16 24 M10 18 L16 24 L22 18" stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </div>
            <div className={`${VERDICT} p-5`}>
              <div className="text-2xs uppercase tracking-widest text-teal-300 font-mono mb-2">
                Cascade verdict
              </div>
              <div className="font-semibold mb-1">
                The divergence point is HERE.
              </div>
              <div className="text-panel-muted text-sm leading-relaxed">
                Stage · confidence · headline · rationale · recommended
                next action.
              </div>
            </div>
          </div>
        </Section>

        {/* === The 10-rule cascade === */}
        <Section
          eyebrow="The cascade in plain English"
          title="10 rules. No magic. Read them yourself."
          lede={
            <>
              Top-down. First match wins. Each rule maps a combination of
              stage states to one verdict. The full source is at{" "}
              <code className="text-accent text-sm">
                website/app/lib/pipeline-trace/correlator.js
              </code>
              .
            </>
          }
        >
          <ol className="space-y-3">
            {CASCADE_RULES.map((rule) => (
              <li key={rule.n} className="card p-5">
                <div className="flex items-start gap-4">
                  <div className="shrink-0 w-8 h-8 rounded-full bg-accent/10 border border-accent/30 text-accent font-mono text-xs font-bold flex items-center justify-center">
                    {rule.n}
                  </div>
                  <div className="flex-1">
                    <div className="text-foreground font-semibold text-sm mb-1.5">
                      {rule.label}
                    </div>
                    <div className="text-muted text-xs leading-relaxed mb-2">
                      If <span className="text-foreground-secondary">{rule.condition}</span>
                    </div>
                    <div className="inline-flex items-center gap-1.5 text-2xs font-mono">
                      <span className="text-muted">→</span>
                      <span className="text-accent">{rule.verdict}</span>
                    </div>
                  </div>
                </div>
              </li>
            ))}
          </ol>
        </Section>

        {/* === Honest limitations === */}
        <Section alt>
          <div className="max-w-2xl mb-10 sm:mb-14">
            <div className={`${EYEBROW} border-amber-500/30 text-amber-700`}>
              Honest limitations
            </div>
            <h2 className="font-display text-3xl sm:text-4xl font-bold tracking-tight text-foreground [text-wrap:balance]">
              What pipeline trace does NOT do.
            </h2>
            <p className="mt-4 text-base sm:text-lg text-foreground-secondary leading-relaxed">
              We do not ship claims we cannot defend. Here is what pipeline
              trace cannot tell you.
            </p>
          </div>
          <div className="grid sm:grid-cols-2 gap-4">
            {LIMITATIONS.map((l) => (
              <div key={l.title} className="card p-5">
                <div className="text-foreground font-semibold text-sm mb-2">
                  {l.title}
                </div>
                <p className="text-muted text-xs leading-relaxed">{l.body}</p>
              </div>
            ))}
          </div>
        </Section>

        {/* === When to use it === */}
        <Section title="When to reach for pipeline trace">
          <div className="grid sm:grid-cols-3 gap-4">
            {USE_CASES.map((u, i) => (
              <div key={u.title} className="card p-5">
                <div className="text-accent font-mono text-xs mb-3">
                  Case {i + 1}
                </div>
                <div className="text-foreground font-semibold text-sm mb-3 leading-snug">
                  {u.title}
                </div>
                <p className="text-muted text-xs leading-relaxed">{u.body}</p>
              </div>
            ))}
          </div>
        </Section>

        {/* === Pricing line + trust strip + final CTA === */}
        <Section alt>
          <div className="mx-auto max-w-3xl text-center">
            <p className="text-foreground-secondary text-sm leading-relaxed">
              Pipeline Trace is an operator-console tool today — GateTest
              staff run it from the admin console; it is not yet a self-serve
              purchase. E-mail {SUPPORT_EMAIL} if you want it run against
              your pipeline. The scan button below runs a standard repo scan.
            </p>
          </div>

          <div className="mt-10 flex flex-wrap items-center justify-center gap-4 sm:gap-6">
            {/* The Action and the source live in one repository: linked only once it is public. */}
            {distribution.actionPublic && (
              <a
                href={GITHUB_ACTION_MARKETPLACE_URL}
                className="rounded-lg border border-border bg-[var(--surface-solid)] px-4 py-2 text-xs text-muted hover:text-foreground hover:border-accent/50 transition-colors"
              >
                GitHub Action on the GitHub Marketplace
              </a>
            )}
            <a
              href={distribution.actionPublic ? SOURCE_REPO_URL : NPM_CLI_URL}
              className="rounded-lg border border-border bg-[var(--surface-solid)] px-4 py-2 text-xs text-muted hover:text-foreground hover:border-accent/50 transition-colors"
            >
              {distribution.actionPublic ? "Free local CLI — github.com/crclabs-hq/gatetest" : "Free local CLI — @gatetest/cli on npm"}
            </a>
            {showLaunchBadges ? (
              <div className="rounded-lg border border-border bg-[var(--surface-solid)] px-4 py-2 text-xs text-muted">
                Launching on Hacker News
              </div>
            ) : null}
            <LiveScanCounter />
          </div>

          <div className="mx-auto max-w-3xl mt-14">
            <div className={`${PANEL} p-8 sm:p-10 text-center`}>
              <h2 className="font-display text-2xl sm:text-3xl font-bold tracking-tight mb-3">
                Try it on your own repo.
              </h2>
              <p className="text-panel-muted mb-7 leading-relaxed">
                <PaidOnly>$29 Quick scan. No signup needed before checkout. No card
                stored after the scan completes.</PaidOnly>
              </p>
              <Link
                href="/scan"
                className="inline-flex items-center justify-center px-8 py-3.5 rounded-xl font-semibold bg-accent-light text-panel hover:bg-teal-300 transition-colors"
              >
                Run a scan
              </Link>
            </div>
          </div>
        </Section>
      </main>
    </div>
  );
}
