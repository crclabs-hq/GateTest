'use strict';

/**
 * The ONE display label for an engine module name ("aiGuardrails" ->
 * "AI Guardrails"). Used by /modules, /modules/[slug] and anything else that
 * shows a module to a customer; pages must not carry their own copy.
 *
 * Two jobs:
 *   1. Title case with the acronyms kept upper ("Ai Guardrails" was wrong).
 *   2. A vendor-neutral label for a module whose engine name contains a
 *      vendor (public copy never names a vendor, tests/public-copy-vendor-neutral
 *      .test.js). The engine name and the slug are NOT renamed; only the label.
 */

/** Tokens rendered fully upper-case. Extend this list, do not special-case a page. */
const ACRONYMS = new Set([
  'ai', 'api', 'ci', 'cd', 'sql', 'ssrf', 'xss', 'csrf', 'seo', 'sbom', 'wp', 'php', 'mcp',
  'pr', 'url', 'tls', 'jwt', 'cve', 'cwe', 'cors', 'csp', 'css', 'html', 'http', 'https',
  'json', 'yaml', 'iac', 'ui', 'ux', 'sca', 'sast', 'dast', 'dns', 'ssl', 'ssh', 'oauth',
  'npm', 'cli', 'dom', 'gdpr', 'hipaa', 'ccpa', 'pci', 'rbac', 'sso', 'xml', 'csv',
  'pdf', 'id', 'ip', 'os', 'e2e', 'ts', 'js', 'aws', 'gcp', 'sdk',
]);

/** Display words that differ from the plain rule (acronym spellings that are not all-caps). */
const WORD_OVERRIDES = { oauth: 'OAuth' };

/** Engine module names whose label must not carry a vendor name. */
const VENDOR_NEUTRAL_LABELS = {
  claudeCompliance: 'AI Output Compliance',
};

/**
 * Names for the modules a website scan shows, where the plain humaniser reads worse than the check does
 * ("Web Headers" -> "Security headers"). The only override table besides the vendor-neutral one above;
 * tests/module-label-one-home.test.js fails on a second table anywhere in website/app.
 */
const CUSTOMER_LABELS = {
  cookieSecurity: 'Cookies',
  // The wording /scan/status showed before it shared this table (main's four: syntax, lint, aiReview, performance).
  syntax: 'Syntax validation',
  lint: 'Linting checks',
  aiReview: 'AI code review',
  performance: 'Performance',
  liveCrawler: 'Live page crawl',
  runtimeErrors: 'Browser errors',
  explorer: 'Interaction exploration',
  designSystemCompliance: 'Design consistency',
  visualRegression: 'Visual regression',
  interactiveElements: 'Interactive elements',
  performanceBudget: 'Performance budget',
  mobileRendering: 'Mobile rendering',
  formTesting: 'Form testing',
  consoleErrors: 'Console errors',
  crossBrowser: 'Cross-browser',
  memory: 'Scan memory',
  csharp: 'C#',
  typescriptStrictness: 'TypeScript Strictness',
  nPlusOne: 'N+1 Queries',
  openapiDrift: 'OpenAPI Drift',
  redos: 'ReDoS',
  logPii: 'Log PII',
  liveIdor: 'Live IDOR',
  trpcContract: 'tRPC Contract',
  wpXmlrpcExposed: 'WP XML-RPC Exposed',
  wpPhpVersionEol: 'WP PHP Version EOL',
  crossFileTaint: 'Cross-File Taint',
  datetimeBug: 'Date/Time Bugs',
  zodSchemaPresence: 'Schema Validation Presence',
  apiHealth: 'API health',
};

function moduleLabel(name) {
  const n = String(name == null ? '' : name);
  if (Object.prototype.hasOwnProperty.call(VENDOR_NEUTRAL_LABELS, n)) return VENDOR_NEUTRAL_LABELS[n];
  if (Object.prototype.hasOwnProperty.call(CUSTOMER_LABELS, n)) return CUSTOMER_LABELS[n];
  const words = n
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[\s_-]+/)
    .filter(Boolean);
  return words
    .map((w) => {
      const lower = w.toLowerCase();
      if (Object.prototype.hasOwnProperty.call(WORD_OVERRIDES, lower)) return WORD_OVERRIDES[lower];
      if (ACRONYMS.has(lower)) return lower.toUpperCase();
      return w.charAt(0).toUpperCase() + w.slice(1);
    })
    .join(' ');
}

/** A module name as shown where the raw engine id would be (chips, lists): neutral where the id names a vendor. */
function publicModuleName(name) {
  return Object.prototype.hasOwnProperty.call(VENDOR_NEUTRAL_LABELS, name) ? VENDOR_NEUTRAL_LABELS[name] : name;
}

module.exports = { moduleLabel, publicModuleName, ACRONYMS, VENDOR_NEUTRAL_LABELS, CUSTOMER_LABELS };
