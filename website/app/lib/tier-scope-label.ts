/**
 * The customer-facing label for a tier's `modules` scope key, in ONE place.
 *
 * `TIERS[x].modules` in checkout-tiers.ts is an internal identifier that the
 * checkout and the engine dispatch read ("all-applicable+forensic-stack",
 * "web-suite"). The pricing table used to print it as the "Scope" column.
 * Add a tier there and add its label here: tests/tier-scope-label.test.js
 * fails for a tier whose key has no label, and for a label that leaks a raw key.
 */

const LABELS: Record<string, string> = {
  "syntax, dependencies, secrets, codeQuality": "Syntax, dependencies, secrets and code quality",
  "all-applicable": "Every module that applies to a repository",
  "all-applicable+pair-review+architecture": "Every applicable module, plus pair review and an architecture report",
  "all-applicable+forensic-stack": "Every applicable module, plus forensic diagnosis, correlation and board reports",
  "web-suite": "Live-site checks on one URL",
  "wp-suite": "WordPress checks on one URL",
  "subscription-continuous": "Every push, on every repo in your organisation",
  "subscription-mcp": "Hosted MCP endpoint and scan history",
  "subscription-org-starter": "Full gate on every push and PR, up to 10 committers",
  "subscription-org-growth": "Starter plus fix PRs, No-Slop gate and SBOM, up to 30 committers",
  "subscription-org-scale": "Growth plus forensic analysis, CISO report, SSO and audit logs, up to 60 committers",
  "subscription-suite-agency-wp": "WordPress Agency, WordPress Plugin Cert and AI App Rescue audit packs",
  "subscription-suite-appsec-cloud": "Polyglot AppSec, Cloud IaC and Enterprise Supply-Chain audit packs",
  "subscription-suite-sovereign-compliance": "Sovereign AI Risk, OCI Agent Zero-Trust, Release Attestation and Compliance Posture packs",
};

/** Plain label for a scope key; an unknown key reads "See the description", never the raw key. */
export function scopeLabel(scopeKey: string): string {
  return LABELS[scopeKey] ?? "See the description";
}
