/**
 * The ONE product catalog (GT-C.3; Craig D-C1 2026-12-09, D-C4 2026-12-10): every SKU's price (whole US cents, ex tax),
 * interval, committer cap, inclusions, sale mode, Stripe lookup key and tax code. Zero-dependency. Drift: tests/product-catalog-sync.test.js.
 * Sale: "checkout" fulfils today (never while sales are paused, Boss Rule 1); "waitlist" has no entitlement path yet; "contact" is quoted.
 */
import noSlopProduct from "./no-slop-gate-product.js";

export type SkuKind = "org-subscription" | "audit" | "addon-subscription" | "pack-suite" | "ma-pack" | "ma-bundle" | "appliance";
export type SkuSale = "checkout" | "waitlist" | "contact";
export type SuiteId = "agency-wp" | "appsec-cloud" | "sovereign-compliance";

export interface Sku {
  id: string; name: string; kind: SkuKind;
  /** Whole US cents, ex tax. */
  priceCents: number;
  interval: "month" | "year" | null;
  from?: boolean; committerCap?: number; includesPlan?: string; includes: string[]; sale: SkuSale;
  checkoutTier?: string; suite?: SuiteId;
  /** Stripe price lookup_key; existing gatetest_* keys reused for the same product (GT-C.4 syncs them). */
  stripeLookupKey?: string;
  stripePriceIds?: { test?: string; live?: string }; // unset = "not set", never invented (stripePriceRef)
}
export const STRIPE_TAX_CODE = "txcd_10103001"; // the one tax code every catalog product carries

export const ORG_PLANS: Sku[] = [
  {
    id: "starter", name: "Starter", kind: "org-subscription", priceCents: 14900, interval: "month", committerCap: 10, sale: "checkout", checkoutTier: "starter", stripeLookupKey: "gatetest_org_starter",
    includes: ["The full gate on every push and PR", "PR comments", "Hosted history"],
  },
  {
    id: "growth", name: "Growth", kind: "org-subscription", priceCents: 39900, interval: "month", committerCap: 30, sale: "checkout", checkoutTier: "growth",
    includesPlan: "Starter", stripeLookupKey: "gatetest_org_growth", includes: ["Fix PRs with a monthly AI allowance", "The No-Slop gate", "SBOM"],
  },
  {
    id: "scale", name: "Scale", kind: "org-subscription", priceCents: 89900, interval: "month", committerCap: 60, sale: "checkout", checkoutTier: "scale",
    includesPlan: "Growth", stripeLookupKey: "gatetest_org_scale", includes: ["Forensic analysis", "The CISO report", "Live-site probes", "Single sign-on", "Audit logs"],
  },
  {
    id: "enterprise", name: "Enterprise", kind: "org-subscription", priceCents: 200000, interval: "month", from: true, committerCap: 100, sale: "contact",
    includesPlan: "Scale", stripeLookupKey: "gatetest_org_enterprise", includes: ["An MSA", "An SLA", "Custom rules", "Volume terms", "Quoted by size above 100 committers"],
  },
];

export const APPLIANCE: Sku = {
  id: "sovereign-appliance", name: "Sovereign Appliance", kind: "appliance", priceCents: 10000000, interval: "year", from: true, sale: "contact", includes: ["GateTest running entirely on your own infrastructure", "Zero egress", "Signed merge attestations", "Quoted per deployment"],
};

/** One-time audits. `checkoutTier` is the key in checkout-tiers.ts TIERS, which reads its amount from here. */
export const AUDITS: Sku[] = [
  { id: "web_scan", name: "Web audit", kind: "audit", priceCents: 3900, interval: null, sale: "checkout", checkoutTier: "web_scan", stripeLookupKey: "gatetest_web_report", includes: ["Full report for one live site URL"] },
  { id: "wp_health", name: "WordPress audit", kind: "audit", priceCents: 3900, interval: null, sale: "checkout", checkoutTier: "wp_health", stripeLookupKey: "gatetest_wp_health", includes: ["Full WordPress health report for one site URL"] },
  { id: "quick", name: "Quick Scan", kind: "audit", priceCents: 4900, interval: null, sale: "checkout", checkoutTier: "quick", stripeLookupKey: "gatetest_quick", includes: ["Syntax, dependencies, secrets and code quality"] },
  { id: "full", name: "Full Scan", kind: "audit", priceCents: 14900, interval: null, sale: "checkout", checkoutTier: "full", stripeLookupKey: "gatetest_full", includes: ["Every module that applies to a repository, scan-only"] },
  { id: "scan_fix", name: "Scan + Fix", kind: "audit", priceCents: 29900, interval: null, sale: "checkout", checkoutTier: "scan_fix", stripeLookupKey: "gatetest_scan_fix", includes: ["Everything in Full", "Auto-fix pull request", "Pair review", "Architecture report"] },
  { id: "nuclear", name: "Forensic Scan", kind: "audit", priceCents: 59900, interval: null, sale: "checkout", checkoutTier: "nuclear", stripeLookupKey: "gatetest_forensic", includes: ["Everything in Scan + Fix", "Per-finding diagnosis", "Attack-chain correlation", "CISO report", "Executive summary"] },
];

/** Subscriptions that exist today and are not part of the D-C1 ladder; their prices are unchanged. */
export const ADDONS: Sku[] = [
  { id: "continuous", name: "Continuous", kind: "addon-subscription", priceCents: 4900, interval: "month", sale: "checkout", checkoutTier: "continuous", stripeLookupKey: "gatetest_continuous", includes: ["Scan every push on every repo in the org"] },
  { id: "mcp", name: "GateTest MCP", kind: "addon-subscription", priceCents: 2900, interval: "month", sale: "checkout", checkoutTier: "mcp", stripeLookupKey: "gatetest_mcp", includes: ["Hosted MCP endpoint and scan history"] },
  { id: "no-slop-gate", name: "No-Slop Gate", kind: "addon-subscription", priceCents: noSlopProduct.NO_SLOP_GATE_USD_PER_MONTH * 100, interval: "month", sale: "checkout", stripeLookupKey: "gatetest_no_slop", includes: ["The No-Slop module and pre-merge gate, per org"] },
];

/** Monthly pack suites, fulfilled into account_entitlements (GT-C.6). */
export const PACK_SUITES: Sku[] = [
  { id: "agency-wp", name: "Agency / WP", kind: "pack-suite", priceCents: 9900, interval: "month", sale: "checkout", checkoutTier: "agency_wp", suite: "agency-wp", stripeLookupKey: "gatetest_suite_agency_wp", includes: ["Every pack in the suite"] },
  { id: "appsec-cloud", name: "AppSec & Cloud", kind: "pack-suite", priceCents: 19900, interval: "month", sale: "checkout", checkoutTier: "appsec_cloud", suite: "appsec-cloud", stripeLookupKey: "gatetest_suite_appsec_cloud", includes: ["Every pack in the suite"] },
  { id: "sovereign-compliance", name: "Sovereign & Compliance", kind: "pack-suite", priceCents: 29900, interval: "month", sale: "checkout", checkoutTier: "sovereign_compliance", suite: "sovereign-compliance", stripeLookupKey: "gatetest_suite_sovereign_compliance", includes: ["Every pack in the suite"] },
];

/** pack id (website/app/data/pack-catalog.json) -> suite, or "ma" for the episodic M&A packs. */
export const PACK_SUITE_OF: Record<string, SuiteId | "ma"> = {
  "wordpress-agency": "agency-wp", "wordpress-plugin-cert": "agency-wp", "ai-app-rescue": "agency-wp",
  "polyglot-appsec": "appsec-cloud", "cloud-iac-supply-chain": "appsec-cloud", "enterprise-supply-chain-posture": "appsec-cloud",
  "sovereign-ai-risk-dossier": "sovereign-compliance", "sovereign-oci-agent-zero-trust": "sovereign-compliance",
  "sovereign-release-attestation": "sovereign-compliance", "compliance-posture": "sovereign-compliance",
  "tech-dd-license": "ma", "mergers-dataroom": "ma",
};

/** Episodic M&A packs, sold per engagement (a quote, not a subscription). */
export const MA_PACKS: Sku[] = [
  { id: "tech-dd-license", name: "M&A Technical Due Diligence and License Review", kind: "ma-pack", priceCents: 490000, interval: null, sale: "contact", stripeLookupKey: "gatetest_pack_tech_dd_license", includes: ["One engagement"] },
  { id: "mergers-dataroom", name: "M&A Data Room and Board Brief", kind: "ma-pack", priceCents: 490000, interval: null, sale: "contact", stripeLookupKey: "gatetest_pack_mergers_dataroom", includes: ["One engagement"] },
  { id: "ma-bundle", name: "Both M&A packs", kind: "ma-bundle", priceCents: 790000, interval: null, sale: "contact", stripeLookupKey: "gatetest_pack_mergers_bundle", includes: ["Technical Due Diligence and License Review", "Data Room and Board Brief"] },
];

export const ALL_SKUS: Sku[] = [...ORG_PLANS, APPLIANCE, ...AUDITS, ...ADDONS, ...PACK_SUITES, ...MA_PACKS];

export function sku(id: string): Sku {
  const s = ALL_SKUS.find((x) => x.id === id);
  if (!s) throw new Error(`unknown SKU: ${id}`);
  return s;
}

/** Whole-cent amount as "$1,234" or "$49.50", by integer arithmetic only (moneyFloat gate). */
export function usd(cents: number): string {
  const whole = String(Math.trunc(cents)).padStart(3, "0");
  const rest = whole.slice(-2);
  return `$${whole.slice(0, -2).replace(/\B(?=(\d{3})+(?!\d))/g, ",")}${rest === "00" ? "" : `.${rest}`}`;
}

/** A SKU's price line: "$149/mo", "from $2,000/mo", "from $100,000/yr", "$599". */
export function priceLine(s: Sku): string {
  const unit = s.interval === "month" ? "/mo" : s.interval === "year" ? "/yr" : "";
  return `${s.from ? "from " : ""}${usd(s.priceCents)}${unit}`;
}

/** Display price of the SKU with this id. */
export const price = (id: string): string => priceLine(sku(id));

/** The suite a pack belongs to, as its SKU. Undefined for the M&A packs. */
export const suiteOfPack = (packId: string): Sku | undefined => PACK_SUITES.find((x) => x.suite === PACK_SUITE_OF[packId]);

/** The M&A SKU for a pack id, when it is one. */
export const maPack = (packId: string): Sku | undefined => MA_PACKS.find((x) => x.id === packId);
export const stripePriceRef = (s: Sku, mode: "test" | "live"): { id?: string; lookupKey?: string } => {
  const id = s.stripePriceIds?.[mode];
  if (id || (mode === "test" && s.stripeLookupKey)) return id ? { id } : { lookupKey: s.stripeLookupKey };
  throw new Error(`${s.id}: no ${mode} Stripe price id is set`);
};
