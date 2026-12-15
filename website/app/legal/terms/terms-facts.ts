/**
 * Facts shared by the Terms of Service content modules.
 *
 * Nothing in the Terms types a domain, e-mail, vendor, price, retention
 * window or module name — every one is imported from `app/legal/_facts.js`
 * (verified against the code, drift-tested) or `app/lib/checkout-tiers.ts`
 * (the tier table Stripe checkout actually charges from).
 */
import * as F from "../_facts";
import { TIERS } from "../../lib/checkout-tiers";
import { NO_SLOP_GATE_NAME, NO_SLOP_GATE_USD_PER_MONTH } from "../../lib/no-slop-gate-product";

export { F };

export const HOST = F.siteHost();
export const SITE = F.siteUrl();
const EMAIL = F.SUPPORT_EMAIL;

/** "US$29" / "US$19.50" from a Stripe cent amount. */
export function usd(cents: number): string {
  return `US$${cents % 100 === 0 ? cents / 100 : (cents / 100).toFixed(2)}`;
}

/** The tiers the Terms talk about, by their checkout definitions. */
export const T = {
  quick: TIERS.quick,
  full: TIERS.full,
  fix: TIERS.scan_fix,
  forensic: TIERS.nuclear,
  web: TIERS.web_scan,
  wp: TIERS.wp_health,
  continuous: TIERS.continuous,
  mcp: TIERS.mcp,
  /** Not a checkout tier: its price lives in lib/no-slop-gate-product.js, the one place it is typed. */
  noSlop: { name: NO_SLOP_GATE_NAME, priceInCents: NO_SLOP_GATE_USD_PER_MONTH * 100 },
};

const ORG_FLAT = "Monthly subscription covering every repository under one Git Host owner or organisation; renews until cancelled";
const ACCOUNT_PLAN = "Monthly account subscription; renews until cancelled";

/** The price table, one row per thing we sell, every price read from the pricing data. */
export const PRICE_ROWS: string[][] = [
  ...[T.quick, T.full, T.fix, T.forensic, T.web, T.wp].map((t) => [`**${t.name}**`, usd(t.priceInCents), "One-time, charged in full at checkout"]),
  [`**${T.continuous.name}**`, `${usd(T.continuous.priceInCents)} per month`, ORG_FLAT],
  [`**${T.noSlop.name}**`, `${usd(T.noSlop.priceInCents)} per month`, ORG_FLAT],
  [`**${T.mcp.name}**`, `${usd(T.mcp.priceInCents)} per month`, "Monthly subscription; renews until cancelled"],
  ...[TIERS.starter, TIERS.growth, TIERS.scale, TIERS.agency_wp, TIERS.appsec_cloud, TIERS.sovereign_compliance]
    .filter(Boolean)
    .map((t) => [`**${t.name}**`, `${usd(t.priceInCents)} per month`, t.committerCap ? `Monthly organisation subscription (up to ${t.committerCap} active committers); renews until cancelled` : ACCOUNT_PLAN]),
];

/** "A, B and C" for the subscription Plans. */
export const SUBSCRIPTIONS = `${T.continuous.name}, ${T.noSlop.name} and ${T.mcp.name}`;

/** Look a sub-processor up by name; fail the build if the fact is gone. */
function vendor(name: string) {
  const v = F.SUB_PROCESSORS.find((s) => s.name === name);
  if (!v) throw new Error(`legal facts: sub-processor "${name}" is not declared in _facts.js`);
  return v;
}

export const AI = vendor("Anthropic");
export const AI_SECOND = vendor("OpenAI");
export const PAY = vendor("Stripe");
export const GH = vendor("GitHub");
export const GL = vendor("Merjax");

/** The modules the hosted engine refuses to run, as inline code spans. */
export const UNSAFE = F.HOSTED_UNSAFE_MODULES.map((m) => `\`${m}\``).join(", ");

/** A mailto link to the support mailbox, optionally with a subject line. */
export function mailto(subject?: string): string {
  const q = subject ? `?subject=${encodeURIComponent(subject)}` : "";
  return `[${EMAIL}](mailto:${EMAIL}${q})`;
}
