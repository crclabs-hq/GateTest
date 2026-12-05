import type { Metadata } from "next";
import Link from "next/link";
import PageHero from "../components/site/PageHero";
import Section from "../components/site/Section";
import { IconEye, IconLock, IconShield } from "../components/v2/Icons";
import { TOTAL_MODULES } from "@/app/lib/module-count";
import { breadcrumbSchema, contentMetadata, jsonLd } from "../lib/seo/schema";
import { NonceScript } from "@/app/lib/seo/NonceScript";
import { SUPPORT_EMAIL } from "@/app/lib/site-url";

/**
 * /enterprise — the contact-based Enterprise plan, as its own route.
 *
 * PROVENANCE OF EVERY CLAIM ON THIS PAGE. Nothing here is new positioning;
 * it is existing repo copy rendered at a URL that did not exist:
 *
 *   - Heading, kicker, lede, and the three posture cards are lifted from
 *     `app/preview/_components/Enterprise.tsx`, which was written but only
 *     ever rendered on `/preview` (a `robots: noindex` prototype shell).
 *   - The plan description ("custom scan volume, a raised AI-review budget,
 *     priority support, and invoicing on your terms") and the
 *     `mailto:support@gatetest.io?subject=GateTest%20Enterprise` CTA are copied
 *     verbatim from the Enterprise card in `app/components/Pricing.tsx`.
 *   - "No fixed price, no Stripe tier, negotiated per deal" is CLAUDE.md's
 *     PRICING table (Craig, 2026-07-23).
 *   - The three posture statements are each backed by a Bible rule:
 *     fail-closed HMAC webhook verification (Quality Bar §5), timestamped
 *     evidence on every gate pass (Gate Rule #4), and the least-privilege
 *     access model documented on /trust.
 *   - The module count is TOTAL_MODULES, derived from the catalogue.
 *
 * DELIBERATELY NOT CARRIED OVER from the preview component's STATS grid:
 * "100× margin vs. manual review" (no measurement anywhere in this repo),
 * "10+ fragmented tools replaced" (a positioning claim, Boss Rule #8), and
 * "120+ checks per unified scan" (stale, and "checks" is a different unit
 * from "modules"). Putting an unbacked number on an indexable page is a
 * different act from leaving it on a noindex prototype.
 *
 * The e-mail address is SUPPORT_EMAIL (support@gatetest.io) — see CLAUDE.md
 * THE DOMAIN: mail moved to gatetest.io on 2026-09-11; gatetest.ai is NXDOMAIN
 * and any address there bounces.
 */

export const metadata: Metadata = contentMetadata({
  title: "GateTest for Enterprise — contact-based plans",
  description:
    "Running GateTest across a large organisation? Enterprise plans are negotiated per deal: custom scan volume, a raised AI-review budget, priority support, and invoicing on your terms. No fixed price, no self-serve tier.",
  path: "/enterprise",
  keywords: [
    "enterprise code scanning",
    "enterprise static analysis",
    "code quality platform for enterprise",
    "sonarqube enterprise alternative",
    "snyk enterprise alternative",
  ],
});

/** Verbatim from app/preview/_components/Enterprise.tsx. */
const POSTURE = [
  {
    icon: IconLock,
    t: "Least-privilege by design",
    d: "Scoped App permissions, short-lived installation tokens minted per scan, no long-lived credentials stored.",
  },
  {
    icon: IconShield,
    t: "Fail-closed webhooks",
    d: "Every event is HMAC-verified. Missing secret rejects — never fails open.",
  },
  {
    icon: IconEye,
    t: "Evidence on every gate",
    d: "Each pass produces a timestamped report. Audit-ready by construction.",
  },
];

/** Verbatim from the Enterprise card in app/components/Pricing.tsx. */
const COVERS = [
  "Custom scan volume",
  "A raised AI-review budget",
  "Priority support",
  "Invoicing on your terms",
];

const CONTACT = `mailto:${SUPPORT_EMAIL}?subject=GateTest%20Enterprise`;

/**
 * What the engine does today for a locked-down environment. Each entry was
 * checked against the code on 2026-11-21: `--offline` (bin/gatetest.js help,
 * src/core/offline.js), GATETEST_REPORT_SIGNING_KEY and `verify-report`
 * (src/core/report-provenance.js, bin/gatetest.js), `--compliance` (help text).
 * Nothing here is a roadmap item; do not add one.
 */
const TODAY = [
  {
    t: "Runs with no network",
    d: "gatetest --offline (or GATETEST_OFFLINE=1) sends nothing off the machine: no telemetry upload, no AI calls, no live API ping. Fix and auto-PR are refused with a message, not skipped silently. A check that needs the network says it was not checked. The mode is recorded in the summary and in the signed report.",
  },
  {
    t: "Reports signed with a key only you hold",
    d: "Set GATETEST_REPORT_SIGNING_KEY (at least 16 characters) and every JSON report carries an HMAC-SHA256 signature over its provenance and findings digest. gatetest verify-report <file> checks both, and a report made without the key says it is unsigned.",
  },
  {
    t: "Compliance evidence pack",
    d: "gatetest --compliance writes the findings filed under OWASP Top 10 2021 and CIS Controls v8, control by control, with the raw results and the signed provenance.",
  },
];

export default function EnterprisePage() {
  return (
    <div className="bg-background">
      <NonceScript
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: jsonLd(
            breadcrumbSchema([
              { name: "GateTest", path: "/" },
              { name: "Pricing", path: "/pricing" },
              { name: "Enterprise" },
            ]),
          ),
        }}
      />

      <main>
        {/* === Hero + the offer === */}
        <PageHero
          eyebrow="For platform and security teams"
          title="The same gate at org scale, with the paperwork"
          lede="Scoped App permissions, short-lived installation tokens, HMAC-verified webhooks, and a timestamped report on every gate pass. Add custom scan volume, a raised AI-review budget, priority support and invoicing on your terms."
        >
          <div className="card p-6 sm:p-8">
            <h2 className="font-display text-xl font-bold text-foreground">Enterprise</h2>
            <p className="mt-1 text-sm text-muted leading-relaxed">
              Running GateTest across a large organisation? We&apos;ll shape a
              plan around you: custom scan volume, a raised AI-review budget,
              priority support, and invoicing on your terms.
            </p>

            <ul className="mt-6 space-y-2.5 text-sm text-foreground-secondary">
              {COVERS.map((c) => (
                <li key={c} className="flex items-start gap-2">
                  <span className="text-accent mt-0.5 flex-shrink-0" aria-hidden>
                    ✓
                  </span>
                  <span>{c}</span>
                </li>
              ))}
            </ul>

            <a
              href={CONTACT}
              className="btn-cta mt-7 w-full inline-flex items-center justify-center px-6 py-3 text-sm"
            >
              Talk to us
            </a>

            {/* Honesty: there is no number to publish, and saying so is
                better than a "Contact sales" wall that implies there is. */}
            <p className="mt-4 text-xs text-muted leading-relaxed">
              There is no fixed Enterprise price and no self-serve Enterprise
              tier — terms are negotiated per deal. If you want a price you
              can read without talking to anyone, every other tier is listed
              on the{" "}
              <Link href="/pricing" className="text-accent hover:underline">
                pricing page
              </Link>
              .
            </p>
          </div>
        </PageHero>

        {/* === Posture === */}
        <Section>
          <div className="grid gap-4 sm:grid-cols-3">
            {POSTURE.map((p) => (
              <div key={p.t} className="card flex items-start gap-3 p-5">
                <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg border border-border bg-[var(--background-alt)] text-accent">
                  <p.icon className="h-5 w-5" />
                </span>
                <div>
                  <h2 className="text-sm font-semibold text-foreground">
                    {p.t}
                  </h2>
                  <p className="mt-0.5 text-sm text-muted">{p.d}</p>
                </div>
              </div>
            ))}
          </div>

          <p className="mt-8 text-sm text-muted leading-relaxed">
            The same gate, and the same{" "}
            <Link href="/modules" className="text-accent hover:underline">
              {TOTAL_MODULES} modules
            </Link>
            , that every other tier runs. Read the full security posture on{" "}
            <Link href="/trust" className="text-accent hover:underline">
              Trust &amp; Security
            </Link>
            .
          </p>
        </Section>

        {/* === What runs today === */}
        <Section
          alt
          eyebrow="Available today"
          title="For a network you do not trust, and auditors who do not take our word"
          lede="These run from the command line on your own machine or runner. Options and install steps are in the developer documentation."
        >
          <div className="grid gap-4 md:grid-cols-3">
            {TODAY.map((x) => (
              <div key={x.t} className="card p-5">
                <h3 className="text-sm font-semibold text-foreground">{x.t}</h3>
                <p className="mt-2 text-sm text-muted leading-relaxed">{x.d}</p>
              </div>
            ))}
          </div>
          <p className="mt-6 text-sm text-muted">
            <Link href="/developers" className="text-accent hover:underline">Developer documentation</Link>
            {" · "}
            <Link href="/trust" className="text-accent hover:underline">Trust &amp; Security</Link>
          </p>
        </Section>

        {/* === Evaluating? === */}
        <Section>
          <div className="mx-auto max-w-4xl text-center">
            <h2 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-foreground mb-3">
              Evaluating GateTest for a team?
            </h2>
            <p className="text-base text-foreground-secondary leading-relaxed max-w-2xl mx-auto">
              You do not need a contract to start. The engine runs on
              your own machine, and every self-serve tier is priced in
              public.
            </p>
            <div className="mt-7 flex flex-wrap items-center justify-center gap-3">
              <Link
                href="/pricing"
                className="btn-cta inline-flex items-center justify-center px-6 py-3 text-sm"
              >
                See pricing
              </Link>
              <Link
                href="/trust"
                className="btn-secondary inline-flex items-center justify-center px-6 py-3 text-sm"
              >
                Trust &amp; Security
              </Link>
              <Link
                href="/compare"
                className="btn-secondary inline-flex items-center justify-center px-6 py-3 text-sm"
              >
                Compare the alternatives
              </Link>
            </div>
          </div>
        </Section>
      </main>
    </div>
  );
}
