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
 * The kebab-case spelling of the same module: rule ids and check names
 * ("claude-compliance:mock-data") are built from it, and /noise prints them.
 * Display only: the engine id stays, so a `.gatetestignore` line keeps matching.
 */
const VENDOR_NEUTRAL_IDS = {
  'claude-compliance': 'ai-output-compliance',
};

/** The only override table besides the vendor-neutral one (tests/module-label-one-home.test.js): the four /scan/status wordings and acronym casing the humaniser mangles. Any other wording is the owner's call. */
const CUSTOMER_LABELS = {
  syntax: 'Syntax validation',
  lint: 'Linting checks',
  aiReview: 'AI code review',
  performance: 'Performance',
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
  if (Object.prototype.hasOwnProperty.call(VENDOR_NEUTRAL_IDS, name)) return VENDOR_NEUTRAL_IDS[name];
  return Object.prototype.hasOwnProperty.call(VENDOR_NEUTRAL_LABELS, name) ? VENDOR_NEUTRAL_LABELS[name] : name;
}

/**
 * A rule id ("module:rule", or a bare module id) as shown to a customer: the
 * module head goes through publicModuleName, so a vendor-named module id never
 * reaches a table on /noise.
 */
function publicRuleId(id) {
  const s = String(id == null ? '' : id);
  const i = s.indexOf(':');
  return i < 0 ? publicModuleName(s) : `${publicModuleName(s.slice(0, i))}${s.slice(i)}`;
}

module.exports = { moduleLabel, publicModuleName, publicRuleId, ACRONYMS, VENDOR_NEUTRAL_LABELS, CUSTOMER_LABELS };
