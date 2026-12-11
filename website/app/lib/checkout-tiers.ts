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
   *  and are fulfilled by full-report-auth on /web and /wp, not /api/scan/run. */
  target?: "url";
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
    name: "Website Scan — Full Report",
    priceInCents: cents("web_scan"),
    modules: "web-suite",
    description:
      "Unlocks every passive & checkable finding on the website scanner: full issue list, plain-English fix instructions, and the complete health-score breakdown for your site.",
    target: "url",
  },
  wp_health: {
    name: "WordPress Health Check — Full Report",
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
};

// The Quick tier's count follows its `modules` list (site-stats `hosted.quickTierSold` is generated from the same list).
TIERS.quick.description = `${TIERS.quick.modules.split(",").length} modules — syntax, dependencies, secrets, code quality`;

