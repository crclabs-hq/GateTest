/**
 * Single source of truth for GateTest's pricing tiers.
 *
 * Deliberately zero-dependency (no `next/server`, no other app imports) so
 * it can be `require()`-d directly by plain CJS files via Node's
 * transparent TypeScript loader — same pattern as
 * `website/app/lib/scan-modules/types.ts`. This is what lets
 * `website/app/lib/stripe-checkout.js` (loaded by `tests/stripe-checkout.test.js`
 * outside the Next.js build) import the real tier table instead of
 * maintaining a second hand-written copy that can drift (previously:
 * missing scan_fix/nuclear/continuous/mcp, stale "all-84" module count).
 *
 * `website/app/api/checkout/route.ts` imports this too — it is the
 * authoritative definition either way.
 */

import { sku } from "./product-catalog.ts";

/** A tier's amount in cents, from the one product catalog (lib/product-catalog.ts). */
const cents = (id: string): number => sku(id).priceCents;

interface ScanTier {
  name: string;
  priceInCents: number;
  modules: string;
  description: string;
  /** Stripe Checkout mode — monthly subscription instead of one-time payment. */
  recurring?: boolean;
  /** What the customer points the scan at. Default is a git repo URL;
   *  "url" tiers (website / WordPress full reports) take a live site URL
   *  and are fulfilled by full-report-auth on /web and /wp, not /api/scan/run;
   *  "account" tiers (org plans, pack suites) bind to the signed-in account. */
  target?: "url" | "account";
  /** Catalog SKU id for account-scoped tiers. */
  skuId?: string;
  /** Active committer cap for organisation plans. */
  committerCap?: number;
}

export const TIERS: Record<string, ScanTier> = {
  quick: {
    name: "Quick Scan",
    priceInCents: cents("quick"),
    modules: "syntax, dependencies, secrets, codeQuality",
    description: "", // set below from `modules`, the one definition of the Quick tier's count
  },
  full: {
    name: "Full Scan",
    priceInCents: cents("full"),
    modules: "all-applicable",
    description:
      "The full engine — every module that applies to a repository: security, supply chain, auth, CI hardening, structure, AI review, and more. (Live-URL and WordPress modules need a deployed site; mutation + chaos ship via the GitHub Action.) Scan-only (no auto-fix — that ships at Scan + Fix and above).",
  },
  scan_fix: {
    name: "Scan + Fix",
    priceInCents: cents("scan_fix"),
    modules: "all-applicable+pair-review+architecture",
    description:
      "Everything in Full Scan, plus a second-agent pair-review critique on every fix (correctness/completeness/readability/test-coverage rubric) and a separate architecture-annotator report on codebase-shape design observations. Same PR, deeper deliverable.",
  },
  nuclear: {
    name: "Forensic Scan",
    priceInCents: cents("nuclear"),
    modules: "all-applicable+forensic-stack",
    description:
      "Everything in Scan + Fix, PLUS: real AI diagnosis on every finding (no templated snippets), cross-finding attack-chain correlation (textbook session-forgery / supply-chain vectors no per-finding scanner can see), board-ready CISO report (findings mapped to OWASP Top 10 and CIS Controls v8, with a 30/60/90-day remediation plan), and a CTO-readable executive summary report. Mutation testing and chaos / fuzz pass are also available via the GitHub Action (mutation: true / chaos: true) — they need a CI runner so they ship wherever your CI runs.",
  },
  // URL-scan full-report tiers — the /web and /wp scanners' paywall unlock.
  // Prices come from the product catalog;
  // wired end-to-end 2026-07-23 (Craig's overnight full-authority directive)
  // — before that the Unlock buttons pointed at a GET JSON endpoint and the
  // wp tier didn't exist at all (KI #60). Fulfilled by full-report-auth
  // (Stripe session verified server-side as paid), NOT by /api/scan/run.
  web_scan: {
    name: sku("web_scan").name,
    priceInCents: cents("web_scan"),
    modules: "web-suite",
    description:
      "Unlocks every passive & checkable finding on the website scanner: full issue list, plain-English fix instructions, and the complete health-score breakdown for your site.",
    target: "url",
  },
  wp_health: {
    name: sku("wp_health").name,
    priceInCents: cents("wp_health"),
    modules: "wp-suite",
    description:
      "Unlocks the full WordPress health report: every passive & checkable finding, plugin/theme risk detail, and plain-English fix instructions for your site.",
    target: "url",
  },
  // Continuous subscription — Craig green-light 2026-06-12. Unlimited
  // deterministic scans on every push (near-zero marginal cost); AI reviews
  // metered by the continuous_ai_ledger monthly allowance (default $10/mo,
  // env CONTINUOUS_AI_BUDGET_USD). Fix PRs are NOT included — they remain
  // the per-scan upsell.
  continuous: {
    name: "Continuous",
    priceInCents: cents("continuous"),
    modules: "subscription-continuous",
    description:
      "Scan every push across EVERY repo in your org — one flat monthly price, no per-seat, no per-repo (org-flat since 2026-07-23). Unlimited deterministic push scans, plus a monthly AI-review allowance shared across the org that escalates pushes to the deeper full-suite scan while budget remains. Fix PRs are a per-scan upsell. Cancel anytime.",
    recurring: true,
  },
  // MCP subscription — $29/mo. Key-based (no repo URL). Unlocks premium
  // the hosted MCP integration's premium tools. Key delivered by
  // email immediately after checkout. Craig-authorized 2026-07-04.
  mcp: {
    name: "GateTest MCP",
    priceInCents: cents("mcp"),
    modules: "subscription-mcp",
    description:
      "Hosted MCP access — use GateTest from web and mobile AI clients and locked-down machines with no local install, plus hosted scan history. The LOCAL MCP server is free with every tool ungated (2026-07-23) — this tier is for when you can't run npx. API key delivered by email when checkout completes. Cancel anytime.",
    recurring: true,
  },
  // Organisation plans (GT-C.6): flat monthly subscription bound to the signed-in account, capped by active committers.
  starter: {
    name: sku("starter").name,
    priceInCents: cents("starter"),
    modules: "subscription-org-starter",
    description:
      "Organisation plan for up to 10 active committers — the full gate on every push and PR, PR comments, and hosted history. Cancel anytime.",
    recurring: true,
    target: "account",
    skuId: "starter",
    committerCap: sku("starter").committerCap,
  },
  growth: {
    name: sku("growth").name,
    priceInCents: cents("growth"),
    modules: "subscription-org-growth",
    description:
      "Organisation plan for up to 30 active committers — everything in Starter, plus fix PRs with a monthly AI allowance, the No-Slop gate, and SBOM. Cancel anytime.",
    recurring: true,
    target: "account",
    skuId: "growth",
    committerCap: sku("growth").committerCap,
  },
  scale: {
    name: sku("scale").name,
    priceInCents: cents("scale"),
    modules: "subscription-org-scale",
    description:
      "Organisation plan for up to 60 active committers — everything in Growth, plus forensic analysis, the CISO report, live-site probes, single sign-on, and audit logs. Cancel anytime.",
    recurring: true,
    target: "account",
    skuId: "scale",
    committerCap: sku("scale").committerCap,
  },
  // Monthly audit pack suites (GT-C.6): unlock every pack in the suite for the signed-in account.
  agency_wp: {
    name: sku("agency-wp").name,
    priceInCents: cents("agency-wp"),
    modules: "subscription-suite-agency-wp",
    description:
      "Monthly audit pack suite covering WordPress Agency, WordPress Plugin Cert, and AI App Rescue packs. Runs offline inside your own infrastructure. Cancel anytime.",
    recurring: true,
    target: "account",
    skuId: "agency-wp",
  },
  appsec_cloud: {
    name: sku("appsec-cloud").name,
    priceInCents: cents("appsec-cloud"),
    modules: "subscription-suite-appsec-cloud",
    description:
      "Monthly audit pack suite covering Polyglot AppSec, Cloud IaC & Supply Chain, and Enterprise Supply-Chain Posture packs. Runs offline inside your own infrastructure. Cancel anytime.",
    recurring: true,
    target: "account",
    skuId: "appsec-cloud",
  },
  sovereign_compliance: {
    name: sku("sovereign-compliance").name,
    priceInCents: cents("sovereign-compliance"),
    modules: "subscription-suite-sovereign-compliance",
    description:
      "Monthly audit pack suite covering Sovereign AI Risk Dossier, Sovereign OCI Agent Zero-Trust, Sovereign Release Attestation, and Compliance Posture packs. Runs offline inside your own infrastructure. Cancel anytime.",
    recurring: true,
    target: "account",
    skuId: "sovereign-compliance",
  },
};

// The Quick tier's count follows its `modules` list (site-stats `hosted.quickTierSold` is generated from the same list).
TIERS.quick.description = `${TIERS.quick.modules.split(",").length} modules — syntax, dependencies, secrets, code quality`;

