/**
 * The customer-facing label for a tier's `modules` scope key, in ONE place.
 *
 * `TIERS[x].modules` in checkout-tiers.ts is an internal identifier that the
 * checkout and the engine dispatch read ("all-applicable+forensic-stack",
 * "web-suite"). The pricing table used to print it as the "Scope" column.
 * Add a tier there and add its label here: tests/tier-scope-label.test.js
 * fails for a tier whose key has no label, and for a label that leaks a raw key.
 */
import { TIERS } from "./checkout-tiers";

const LABELS: Record<string, string> = {
  "syntax, dependencies, secrets, codeQuality": "Syntax, dependencies, secrets and code quality",
  "all-applicable": "Every module that applies to a repository",
  "all-applicable+pair-review+architecture": "Every applicable module, plus pair review and an architecture report",
  "all-applicable+forensic-stack": "Every applicable module, plus forensic diagnosis, correlation and board reports",
  "web-suite": "Live-site checks on one URL",
  "wp-suite": "WordPress checks on one URL",
  "subscription-continuous": "Every push, on every repo in your organisation",
  "subscription-mcp": "Hosted MCP endpoint and scan history",
};

/** Every scope key that has a label (the test walks TIERS against this). */
export const SCOPE_LABEL_KEYS: readonly string[] = Object.keys(LABELS);

/** Plain label for a scope key; an unknown key reads "See the description", never the raw key. */
export function scopeLabel(scopeKey: string): string {
  return LABELS[scopeKey] ?? "See the description";
}

/** Label for a tier id ("quick", "nuclear", ...). */
export function tierScopeLabel(tierId: string): string {
  const tier = TIERS[tierId];
  return tier ? scopeLabel(tier.modules) : "See the description";
}
