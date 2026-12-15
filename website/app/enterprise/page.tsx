import type { Metadata } from "next";
import Link from "next/link";
import "../home-flagship.css";
import { MarketingPage, Block } from "../components/marketing/MarketingPage";
import { HardwareLoop } from "../components/visual/HardwareLoop";
import { TOTAL_MODULES } from "@/app/lib/module-count";
import { contentMetadata } from "../lib/seo/schema";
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
    "offline air-gapped code verification",
    "signed security compliance pack",
    "org-flat continuous code gate",
  ],
});

const POSTURE = [
  {
    t: "Least-privilege by design",
    d: "Scoped App permissions, short-lived installation tokens minted per scan, no long-lived credentials stored.",
  },
  {
    t: "Fail-closed webhooks",
    d: "Every event is HMAC-verified. Missing secret rejects — never fails open.",
  },
  {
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
    <MarketingPage
      breadcrumbs={[{ name: "Home", path: "/" }, { name: "Enterprise" }]}
      hero={{
        badge: "Contact-based plans",
        title: "The same gate at org scale, with the paperwork.",
        lede: "Scoped App permissions, short-lived installation tokens, HMAC-verified webhooks and a timestamped report on every gate pass. Add custom scan volume, a raised AI-review budget, priority support and invoicing on your terms.",
        audience: "platform and security teams rolling GateTest out across a large organisation.",
        primary: { label: "Talk to us", href: CONTACT },
        secondary: { label: "Run the free scan", href: "/playground" },
        visual: (
          <div style={{ display: "grid", gap: 16 }}>
            <HardwareLoop
              src="/hero/sovereign-appliance-loop.mp4"
              poster="/hero/sovereign-appliance-poster.jpg"
              caption="Offline & org-scale enterprise verification"
              badge="--offline · verify-report"
              priority
            />
            <figure className="mk-visual" style={{ margin: 0 }}>
              <div className="mk-glass mk-feat" data-cols="2" style={{ gridTemplateColumns: "1fr" }}>
                <div>
                  <h3>Enterprise</h3>
                  <p>Running GateTest across a large organisation? We shape a plan around you.</p>
                  <ul className="mk-prose" style={{ paddingLeft: "1.2em", marginTop: 16 }}>
                    {COVERS.map((c) => <li key={c}>{c}</li>)}
                  </ul>
                </div>
              </div>
              <figcaption className="mk-cap">There is no fixed Enterprise price and no self-serve Enterprise tier. Terms are negotiated per deal.</figcaption>
            </figure>
          </div>
        ),
      }}
      proof={{ figures: [
        { value: TOTAL_MODULES, label: "modules: the same gate every plan runs" },
        { value: "HMAC", label: "every webhook verified, failing closed when the secret is missing" },
        { value: "3", label: "answers on every report: passed, found, not checked" },
      ] }}
      features={{
        title: "Built to be reviewed by your security team",
        items: POSTURE.map((p) => ({ title: p.t, body: p.d })),
      }}
      faq={[
        { q: "Is there an Enterprise price?", a: "No. There is no fixed Enterprise price and no self-serve Enterprise tier. Terms are negotiated per deal." },
        { q: "Do I need a contract to evaluate it?", a: "No. The engine runs on your own machine, and the free scan covers a public repository with no signup." },
        { q: "Where is the security posture written down?", a: "On the Trust and Security page." },
      ]}
      closing={{ title: "Evaluating GateTest for a team?", body: "You do not need a contract to start. Run the engine yourself, then talk to us about scale.", primary: { label: "Talk to us", href: CONTACT }, secondary: { label: "Trust and security", href: "/trust" }, buy: false }}
    >
      <Block title="One gate, at every scale">
        <p className="mk-prose">
          The same gate, and the same <Link href="/modules">{TOTAL_MODULES} modules</Link>, that every other plan runs. Read the full security posture on <Link href="/trust">Trust &amp; Security</Link>, or see where GateTest sits next to other tools on <Link href="/compare">Compare</Link>.
        </p>
      </Block>

      <Block title="For a network you do not trust, and auditors who do not take our word" lede="Available today. These run from the command line on your own machine or runner. Options and install steps are in the developer documentation.">
        <div className="mk-glass mk-feat" data-cols="3">
          {TODAY.map((x) => (
            <div key={x.t}>
              <h3>{x.t}</h3>
              <p>{x.d}</p>
            </div>
          ))}
        </div>
        <p className="mk-prose" style={{ marginTop: 16 }}>
          <Link href="/developers">Developer documentation</Link>{" · "}<Link href="/trust">Trust &amp; Security</Link>
        </p>
      </Block>
    </MarketingPage>
  );
}
