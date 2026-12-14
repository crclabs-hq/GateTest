'use strict';

/**
 * Static lazy `() => require(...)` loader table for optional and sovereign
 * core engines (ADR-035 Stage 1 / GT-F.327).
 *
 * Replaces dynamic `require(path.join(__dirname, `${name}.js`))` inside
 * `pack-context.js`, `sovereign-cli-commands.js`, `sovereign-posture-cli.js`,
 * and `sovereign-compliance-cli.js` so esbuild bundles every engine cleanly
 * while keeping module loading strictly lazy at runtime.
 */

const STATIC_CORE_LOADERS = Object.freeze({
  'agent-policy-verifier': () => require('./agent-policy-verifier.js'),
  'ai-app-invariants': () => require('./ai-app-invariants.js'),
  'ai-inventory-ast': () => require('./ai-inventory-ast.js'),
  'appliance-license': () => require('./appliance-license.js'),
  'attestation-ledger': () => require('./attestation-ledger.js'),
  'audit-evidence-redactor': () => require('./audit-evidence-redactor.js'),
  'baseline-suppression': () => require('./baseline-suppression.js'),
  'board-audit-brief': () => require('./board-audit-brief.js'),
  'ci-workflow-posture': () => require('./ci-workflow-posture.js'),
  'compliance-correlator': () => require('./compliance-correlator.js'),
  'compliance-engagement': () => require('./compliance-engagement.js'),
  'compliance-trend-diff': () => require('./compliance-trend-diff.js'),
  'cra-annex-builder': () => require('./cra-annex-builder.js'),
  'cra-incident-dossier': () => require('./cra-incident-dossier.js'),
  'csharp-ast-prover': () => require('./csharp-ast-prover.js'),
  'data-room-dossier': () => require('./data-room-dossier.js'),
  'dataroom-packager': () => require('./dataroom-packager.js'),
  'db-governance-auditor': () => require('./db-governance-auditor.js'),
  'env-secrets-hygiene': () => require('./env-secrets-hygiene.js'),
  'eu-ai-act-conformity': () => require('./eu-ai-act-conformity.js'),
  'evidence-chain-verifier': () => require('./evidence-chain-verifier.js'),
  'executive-scorecard': () => require('./executive-scorecard.js'),
  'go-ast-prover': () => require('./go-ast-prover.js'),
  'iac-policy-suite': () => require('./iac-policy-suite.js'),
  'ide-extension-audit': () => require('./ide-extension-audit.js'),
  'java-ast-prover': () => require('./java-ast-prover.js'),
  'k8s-iac-prover': () => require('./k8s-iac-prover.js'),
  'license-graph': () => require('./license-graph.js'),
  'license-notice-generator': () => require('./license-notice-generator.js'),
  'mcp-schema-pin': () => require('./mcp-schema-pin.js'),
  'mcp-supply-chain-auditor': () => require('./mcp-supply-chain-auditor.js'),
  'model-artifact-verifier': () => require('./model-artifact-verifier.js'),
  'oci-hardening-attestor': () => require('./oci-hardening-attestor.js'),
  'openapi-security-auditor': () => require('./openapi-security-auditor.js'),
  'pkg-supply-chain-prover': () => require('./pkg-supply-chain-prover.js'),
  'pki-cert-auditor': () => require('./pki-cert-auditor.js'),
  'policy-engine': () => require('./policy-engine.js'),
  'pr-comment-renderer': () => require('./pr-comment-renderer.js'),
  'report-renderer': () => require('./report-renderer.js'),
  'rust-ast-prover': () => require('./rust-ast-prover.js'),
  'sarif-diff': () => require('./sarif-diff.js'),
  'sarif-policy-gate': () => require('./sarif-policy-gate.js'),
  'sbom-vex-diff': () => require('./sbom-vex-diff.js'),
  'security-baseline-ratchet': () => require('./security-baseline-ratchet.js'),
  'siem-exporter': () => require('./siem-exporter.js'),
  'sovereign-audit-bundle': () => require('./sovereign-audit-bundle.js'),
  'sql-migration-prover': () => require('./sql-migration-prover.js'),
  'staging-integrity-verifier': () => require('./staging-integrity-verifier.js'),
  'supply-chain-lock-audit': () => require('./supply-chain-lock-audit.js'),
  'terraform-iac-prover': () => require('./terraform-iac-prover.js'),
  'vex-reachability': () => require('./vex-reachability.js'),
  'web-posture-auditor': () => require('./web-posture-auditor.js'),
  'wp-diff-auditor': () => require('./wp-diff-auditor.js'),
  'wp-release-certifier': () => require('./wp-release-certifier.js'),
});

function hasStaticCoreLoader(name) {
  return typeof name === 'string' && Object.prototype.hasOwnProperty.call(STATIC_CORE_LOADERS, name);
}

function loadStaticCore(name) {
  if (!hasStaticCoreLoader(name)) return null;
  return STATIC_CORE_LOADERS[name]();
}

module.exports = {
  STATIC_CORE_LOADERS,
  hasStaticCoreLoader,
  loadStaticCore,
};
