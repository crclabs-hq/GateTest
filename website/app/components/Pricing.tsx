"use client";

// Pricing tiers mirror the checkout backend exactly — website/app/api/checkout/route.ts TIERS.
// Source of truth for prices: that TIERS map. Keep these in sync (Bible Forbidden #17).
//   quick $29 · full $99 · scan_fix $199 · nuclear/Forensic $399 (one-time) · continuous $49/mo · mcp $29/mo
//   The No-Slop Gate's price is NO_SLOP_GATE_USD_PER_MONTH (lib/no-slop-gate-product.js), never typed here.
import { useSalesStatus } from "./useSalesStatus";
import { useState } from "react";
// Wire the count to the catalogue rather than typing it — these cards said
// "88 modules" for the $99 tier while the engine shipped 121, understating
// what the customer gets. module-count-sync.test.js only guards three-digit
// claims, so a two-digit stale number slipped through it (2026-08-04).
import { TOTAL_MODULES, HOSTED_FULL_SCAN_MODULES } from "@/app/lib/module-count";
import { QUICK_TIER_MODULES } from "@/app/lib/public-facts";
import { refHeaders } from "@/app/lib/adoption-client";
import ConsentClickwrap from "@/app/components/checkout/ConsentClickwrap";
import { NO_SLOP_GATE_USD_PER_MONTH, NO_SLOP_GATE_NAME, NO_SLOP_GATE_CHECKS } from "@/app/lib/no-slop-gate-product";

export const pricingScans = [
  {
    name: "Quick Scan",
    price: "$29",
    period: "per run",
    description: `${QUICK_TIER_MODULES}-module rapid scan: syntax errors, dependency risks, exposed secrets, and code quality. Results in seconds.`,
    features: [
      "Syntax Error Detection",
      "Dependency & Vulnerability Audit",
      "Secret & API Key Exposure",
      "Code Quality Baseline",
      "JSON / SARIF / JUnit / compliance evidence output via the CLI & GitHub Action",
      "Scan-only (no auto-fix)"
    ],
    cta: "Run Quick Scan",
    popular: false,
    tier: "quick"
  },
  {
    name: "Full Scan",
    price: "$99",
    period: "per run",
    description: `Every module that applies to a repository — ${HOSTED_FULL_SCAN_MODULES} of the ${TOTAL_MODULES}: security, supply chain, auth hardening, CI security, AI safety, and more. (Live-site and WordPress modules need a deployed site; mutation + chaos ship via the GitHub Action.)`,
    features: [
      `${HOSTED_FULL_SCAN_MODULES}-Module Repository Suite`,
      "Security & Auth Hardening",
      "Supply Chain & Dependency Audit",
      "CI/CD & Container Security",
      "AI Safety & Prompt Protection",
      "Scan-only (no auto-fix)"
    ],
    cta: "Run Full Scan",
    popular: false,
    tier: "full"
  },
  {
    name: "Scan + Fix",
    price: "$199",
    period: "per run",
    description: "Full-suite deep scan with iterative auto-fix PR, pair-review agent, and architecture annotations.",
    features: [
      `${HOSTED_FULL_SCAN_MODULES}-Module Repository Suite`,
      "Iterative Fix Loop (up to 3 attempts per finding)",
      "Cross-Fix Syntax + Scanner Gate",
      "Regression Test Generated per Fix",
      "Pair-Review Agent (4-axis critique)",
      "Architecture Annotator Report",
      "Automated PR with Before/After Table"
    ],
    cta: "Run Scan + Fix",
    popular: true,
    tier: "scan_fix"
  },
  {
    name: "Forensic Scan",
    price: "$399",
    period: "per run",
    description: "Everything in Scan+Fix plus AI-driven per-finding diagnosis, attack-chain correlation, and executive summary.",
    features: [
      "Everything in Scan + Fix",
      "Per-Finding AI Diagnosis",
      "Cross-Finding Correlation (attack chains)",
      "Executive Summary (CTO-ready)",
      "Board-Ready CISO Report",
      "Mutation Testing via GitHub Action",
      "Chaos/Fuzz Pass via GitHub Action"
    ],
    cta: "Run Forensic Scan",
    popular: false,
    tier: "nuclear"
  }
];

export const continuousPlan = {
  name: "Continuous",
  price: "$49",
  frequency: "per month",
  description: "Every repo in your org — one flat price, no seats, no per-repo billing. Unlimited deterministic scans on every push; AI reviews metered by a shared monthly allowance.",
  features: [
    "All Repos In Your Org — One Flat Price",
    "Unlimited Deterministic Push Scans",
    "AI Review Allowance ($10/mo, shared org-wide)",
    "Continuous AI Ledger Protection",
    "Real-Time Pipeline Trace Feed"
  ],
  cta: "Activate Continuous",
  tier: "continuous"
};

export const mcpPlan = {
  name: "MCP Integration",
  price: "$29",
  frequency: "per month",
  description: "The hosted GateTest MCP endpoint: use GateTest from your AI client on web and mobile — no terminal, no npm, nothing installed. The full local MCP server stays 100% free on your own machine.",
  features: [
    "Works from web + mobile AI clients (and locked-down machines)",
    "Hosted scans — runs on our infrastructure, not yours",
    "AI fix + diagnose, hosted (fix_issue, explain_finding)",
    "Hosted scan history (get_report)",
    "Free local server: npx @gatetest/mcp-server — every tool, your keys",
    "API key emailed when checkout completes"
  ],
  cta: "Get MCP Access",
  tier: "mcp"
};

export const noSlopGatePlan = {
  name: NO_SLOP_GATE_NAME.replace(/^GateTest /, ""),
  price: `$${NO_SLOP_GATE_USD_PER_MONTH}`,
  frequency: "month, per org",
  description: "One key for every repo in your org: the No-Slop module and the pre-merge banned-line gate, wherever GateTest runs. Included in Full, Scan + Fix, Forensic and Continuous.",
  features: [
    ...NO_SLOP_GATE_CHECKS,
    "Pre-merge gate in CI: gatetest --suite no-slop --diff",
    "API key emailed when checkout completes"
  ],
  cta: "Get the No-Slop Gate",
  tier: "no-slop-gate"
};

async function startNoSlopCheckout(repoUrl: string | undefined, consentReceiptId: string): Promise<string> {
  try {
    const res = await fetch("/api/no-slop-gate/checkout", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...refHeaders() },
      body: JSON.stringify({ repoUrl, consentReceiptId }),
    });
    const data = (await res.json()) as { checkoutUrl?: string; error?: string };
    if (data.checkoutUrl) {
      window.location.href = data.checkoutUrl;
      return ""; // redirecting
    }
    return data.error || "Could not start checkout. Please try again.";
  } catch {
    return "Network error. Please try again.";
  }
}

// ---------------------------------------------------------------------------
// Checkout: POST /api/checkout { tier, repoUrl } → { checkoutUrl } → redirect.
// Scan + continuous tiers need a repo URL; MCP is key-based (no repo).
// Returns an error string, or redirects (and never resolves) on success.
// ---------------------------------------------------------------------------
async function startCheckout(tier: string, repoUrl: string | undefined, consentReceiptId: string): Promise<string> {
  // The No-Slop Gate is per org: its own session builder reads the owner from the repo URL.
  if (tier === noSlopGatePlan.tier) return startNoSlopCheckout(repoUrl, consentReceiptId);
  try {
    const res = await fetch("/api/checkout", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...refHeaders() },
      body: JSON.stringify(repoUrl ? { tier, repoUrl, consentReceiptId } : { tier, consentReceiptId }),
    });
    const data = (await res.json()) as { checkoutUrl?: string; error?: string };
    if (data.checkoutUrl) {
      window.location.href = data.checkoutUrl;
      return ""; // redirecting
    }
    return data.error || "Could not start checkout. Please try again.";
  } catch {
    return "Network error. Please try again.";
  }
}

function TierCard({
  name,
  price,
  period,
  description,
  features,
  cta,
  tier,
  popular = false,
  badge,
  needsRepo,
  paused = false,
}: {
  name: string;
  price: string;
  period: string;
  description: string;
  features: string[];
  cta: string;
  tier: string;
  popular?: boolean;
  badge?: string;
  needsRepo: boolean;
  /** Sales paused (lib/sales-pause.js): no buy button, say so instead. */
  paused?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const [repo, setRepo] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // GT-C.7: the clickwrap comes before any session; `consent` holds the target it covers.
  const [consent, setConsent] = useState<{ repoUrl?: string } | null>(null);

  async function proceed(consentReceiptId: string) {
    const target = consent?.repoUrl;
    setConsent(null);
    setBusy(true);
    const err = await startCheckout(tier, target, consentReceiptId);
    if (err) { setError(err); setBusy(false); }
  }

  async function go() {
    setError(null);
    // MCP → clickwrap, then key checkout. No repo needed.
    if (!needsRepo) {
      setConsent({});
      return;
    }
    // Scan/continuous → reveal the repo input first, then check out.
    if (!expanded) { setExpanded(true); return; }
    const url = repo.trim();
    if (!(url.includes("github.com") || url.includes("merjax.com") || url.includes("gluecron.com"))) { // retired-ok: old host URLs still pasted
      setError("Enter a public Merjax or GitHub repo URL.");
      return;
    }
    setConsent({ repoUrl: url });
  }

  return (
    <div
      className={`flex flex-col p-6 rounded-2xl border bg-[var(--surface-solid)] transition-all duration-300 relative ${
        popular
          ? "border-[var(--accent)] shadow-lg shadow-[var(--accent)]/10 ring-1 ring-[var(--accent)]/20"
          : "border-[var(--border)] hover:border-[var(--border-strong)] hover:shadow-md"
      }`}
    >
      {(popular || badge) && (
        <span className="absolute -top-3 left-1/2 -translate-x-1/2 bg-[var(--accent)] text-white text-2xs font-bold px-3 py-1 rounded-full uppercase tracking-wider whitespace-nowrap">
          {badge || "Recommended"}
        </span>
      )}
      <div className="mb-5">
        <h3 className="text-lg font-bold text-[var(--foreground)]">{name}</h3>
        <p className="text-xs text-[var(--muted)] mt-1.5 min-h-12 leading-relaxed">{description}</p>
      </div>
      <div className="flex items-baseline mb-5">
        <span className="text-4xl font-semibold text-[var(--accent)] tracking-tight">{price}</span>
        <span className="text-[var(--muted)] text-xs ml-2">/ {period}</span>
      </div>
      <ul className="space-y-2.5 text-sm text-[var(--foreground-secondary)] mb-6 flex-grow">
        {features.map((feature, i) => (
          <li key={i} className="flex items-start gap-2">
            <span className="text-[var(--accent)] mt-0.5 flex-shrink-0" aria-hidden>✓</span>
            <span>{feature}</span>
          </li>
        ))}
      </ul>

      {expanded && needsRepo && (
        <input
          type="url"
          value={repo}
          onChange={(e) => setRepo(e.target.value)}
          placeholder="https://github.com/owner/repo"
          aria-label="Repository URL"
          className="w-full mb-2 px-3 py-2.5 rounded-lg border border-[var(--border-strong)] text-sm bg-surface-solid text-[var(--foreground)] placeholder:text-muted focus:outline-none focus:ring-2 focus:ring-[var(--accent)]/40 focus:border-[var(--accent)]"
        />
      )}
      {consent && (
        <ConsentClickwrap
          target={{ tier: tier === noSlopGatePlan.tier ? "no_slop_gate" : tier, ...(consent.repoUrl ? { repoUrl: consent.repoUrl } : {}) }}
          onConsent={proceed}
        />
      )}
      {error && <p className="text-[var(--danger)] text-xs mb-2">{error}</p>}

      {paused ? (
        <p className="w-full py-3 rounded-xl text-center font-semibold text-sm bg-[var(--background-alt)] text-[var(--foreground-secondary)] border border-[var(--border)]">
          Not on sale yet
        </p>
      ) : (
      <button
        onClick={go}
        disabled={busy || consent !== null}
        className={`w-full py-3 rounded-xl font-semibold text-sm transition-all duration-200 disabled:opacity-60 disabled:cursor-not-allowed ${
          popular
            ? "bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-white shadow-md shadow-[var(--accent)]/20"
            : "bg-[var(--background-alt)] hover:bg-[var(--border)] text-[var(--foreground)] border border-[var(--border)]"
        }`}
      >
        {busy ? "Starting…" : expanded && needsRepo ? "Continue to checkout" : cta}
      </button>
      )}
    </div>
  );
}

export default function Pricing() {
  const sales = useSalesStatus();
  const paused = Boolean(sales && sales.paused);
  return (
    <section id="pricing" className="max-w-7xl mx-auto my-16 px-4">
      <h2 className="text-3xl md:text-4xl font-semibold mb-2 text-center text-[var(--foreground)] tracking-tight">
        Pay per scan, not per seat
      </h2>
      <p className="text-[var(--muted)] text-center mb-10 max-w-2xl mx-auto text-sm leading-relaxed">
        The engine is free if you run it yourself —{" "}
        <code className="bg-[var(--background-alt)] text-[var(--accent)] px-1.5 py-0.5 rounded text-xs font-mono border border-[var(--border)]">
          npx -p @gatetest/cli gatetest --suite full
        </code>
        . Quick and Full below run the same scan on our infra: zero setup, a shareable hosted report, nothing to install. Pay per run for auto-fix and deeper AI analysis, or subscribe for continuous protection.
      </p>

      {paused && (
        <div role="status" className="max-w-3xl mx-auto mb-8 rounded-xl border border-[var(--border-strong)] bg-[var(--background-alt)] px-5 py-4 text-sm text-[var(--foreground)] text-center leading-relaxed">
          {sales?.message}
        </div>
      )}

      {/* One-time scan tiers */}
      <div className="grid md:grid-cols-2 lg:grid-cols-4 gap-5 items-stretch">
        {pricingScans.map((plan) => (
          <TierCard key={plan.tier} {...plan} needsRepo paused={paused} />
        ))}
      </div>

      {/* Subscriptions */}
      <p className="text-center text-xs uppercase tracking-wider text-[var(--muted)] mt-12 mb-5 font-semibold">
        Subscriptions
      </p>
      <div className="grid md:grid-cols-3 gap-5 items-stretch max-w-6xl mx-auto">
        <TierCard
          {...noSlopGatePlan}
          period={noSlopGatePlan.frequency}
          needsRepo
          paused={paused}
        />
        <TierCard
          {...mcpPlan}
          period={mcpPlan.frequency}
          badge="MCP Integration"
          needsRepo={false}
          paused={paused}
        />
        <TierCard
          {...continuousPlan}
          period={continuousPlan.frequency}
          needsRepo
          paused={paused}
        />
      </div>

      {/* Enterprise — contact-based, no fixed price (Craig 2026-07-23).
          Deliberately NOT a Stripe tier: enterprise terms (scan volume,
          AI-review budget, invoicing, support) are negotiated per deal. */}
      <div className="mx-auto max-w-5xl mt-8">
        <div className="rounded-2xl border border-border bg-surface-solid p-6 sm:p-8 flex flex-col sm:flex-row items-start sm:items-center gap-6">
          <div className="flex-1">
            <h3 className="text-xl font-bold mb-1">Enterprise</h3>
            <p className="text-muted text-sm leading-relaxed">
              Running GateTest across a large organisation? We&apos;ll shape a plan
              around you: custom scan volume, a raised AI-review budget,
              priority support, and invoicing on your terms.
            </p>
          </div>
          <a
            href="mailto:support@gatetest.io?subject=GateTest%20Enterprise"
            className="shrink-0 inline-flex items-center justify-center px-6 py-3 rounded-xl border border-border font-semibold text-sm hover:border-accent hover:text-accent transition-colors"
          >
            Talk to us
          </a>
        </div>
      </div>
    </section>
  );
}
