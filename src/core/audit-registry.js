'use strict';

/**
 * The audit registry (ADR-035 stage 4, GT-F.npm-packs): the ONE home of which
 * offline auditor CLIs the front door `gatetest audit <kind>` can run and how
 * each one takes its arguments. The CLIs are not rewritten; each entry names a
 * `bin/` script and an argument STYLE, and `audit-front-door.js` turns the
 * normalised request (path, format, out) into that script's own flags.
 *
 * Styles (the argument shapes found in `bin/`):
 *   target  `--target <p> [--format F] [--out O]`           F from the entry's formats
 *   dir     `--dir <p> [--json | --sarif <O>] [--out <O>]`  json and sarif only
 *   dirjson `--dir <p> [--json] [--out <O>]`                json only
 *   spec    `--spec <file> [--json] [--out <O>]`            one OpenAPI file
 *   plugin  `--plugin-dir <p> --json`; its --out is a directory, so the front door writes stdout to --out
 *   file    `--file <f> [--json | --sarif <O>] [--out <O>]`  one input file
 *   soc2    `--dir <p> [--format F] [--out O] [--md-out ...] [--host-evidence ...] [--policy-manifest ...] [--scan-json ...] [--platform ...] [--sign-key ...] [--verify ...] [--pubkey ...] [--now ...]`
 *
 * A script in `bin/` that is not an entry is listed in EXCLUDED with the reason
 * (`tests/audit-registry.test.js` fails on a script that is neither). Packs are
 * not listed here: they are derived from `packs/<id>/pack.json` on disk.
 */

const T = 'target';
const D = 'dir';
const DJ = 'dirjson';
const TARGET_FORMATS = Object.freeze(['json', 'md', 'sarif']);

const entry = (script, kind, style, description, extra = {}) => Object.freeze({ script, kind, style, description, ...extra });

const AUDITORS = Object.freeze([
  entry('gatetest-api-audit', 'api', 'spec', 'OpenAPI spec security (auth, scopes, exposure); input is the spec file'),
  entry('gatetest-agent-policy', 'agent-policy', DJ, 'AI agent and MCP tool policy files'),
  entry('gatetest-boot-audit', 'boot', T, 'Boot and kernel integrity (Secure Boot, module signing, lockdown)'),
  entry('gatetest-broker-audit', 'broker', T, 'Message broker and cache posture (Kafka, Redis, RabbitMQ)'),
  entry('gatetest-cbom-audit', 'cbom', T, 'Cryptographic bill of materials and post-quantum readiness', { formatMap: { cyclonedx: 'cbom' } }),
  entry('gatetest-ci-audit', 'ci', D, 'CI pipeline and workflow hardening'),
  entry('gatetest-data-policy', 'data-policy', T, 'Data retention and deletion policy posture'),
  entry('gatetest-db-audit', 'db', D, 'Database governance (grants, encryption, exposure)'),
  entry('gatetest-dns-audit', 'dns', T, 'DNS and e-mail posture (SPF, DKIM, DMARC, zone files)'),
  entry('gatetest-dr-audit', 'dr', D, 'Disaster-recovery drills and backup evidence'),
  entry('gatetest-env-audit', 'env', DJ, 'Environment and secret-rotation hygiene'),
  entry('gatetest-faas-audit', 'faas', T, 'Serverless function configuration (Lambda, Functions, Workers)'),
  entry('gatetest-fw-audit', 'firewall', T, 'Firewall and network perimeter rules'),
  entry('gatetest-graphql-audit', 'graphql', D, 'GraphQL schema and server security'),
  entry('gatetest-grpc-audit', 'grpc', T, 'gRPC and protobuf service security'),
  entry('gatetest-helm-audit', 'helm', D, 'Helm charts and Kustomize overlays'),
  entry('gatetest-host-audit', 'host', D, 'Host and OS hardening configuration'),
  entry('gatetest-iac-audit', 'iac', DJ, 'Infrastructure as code (Terraform, CloudFormation, Kubernetes manifests)'),
  entry('gatetest-iam-audit', 'iam', T, 'Cloud IAM policy privilege and wildcards'),
  entry('gatetest-jwt-audit', 'jwt', T, 'JWT and session handling'),
  entry('gatetest-k8s-rbac', 'k8s-rbac', T, 'Kubernetes RBAC and NetworkPolicy'),
  entry('gatetest-kms-audit', 'kms', T, 'KMS and vault key policy'),
  entry('gatetest-log-audit', 'log', T, 'Observability and audit-log posture'),
  entry('gatetest-mesh-audit', 'mesh', T, 'Service mesh mTLS policy (Istio, Linkerd)'),
  entry('gatetest-mobile-audit', 'mobile', T, 'Mobile app manifests (Android, iOS)'),
  entry('gatetest-pki-audit', 'pki', D, 'Certificates and PKI (expiry, key size, chains)'),
  entry('gatetest-proxy-audit', 'proxy', D, 'Reverse proxy and ingress configuration'),
  entry('gatetest-registry-audit', 'package-registry', T, 'Package registry and install policy (.npmrc, pip.conf)'),
  entry('gatetest-repo-governance', 'repo-governance', D, 'Repository governance (branch protection, CODEOWNERS)'),
  entry('gatetest-runner-audit', 'runner', T, 'CI runner sandboxing'),
  entry('gatetest-runtime-audit', 'container-runtime', T, 'Container runtime hardening (Docker, containerd, Podman)'),
  entry('gatetest-sbom-validate', 'sbom', 'file', 'SBOM structural validation; input is the SBOM file'),
  entry('gatetest-signing-audit', 'signing', T, 'Artifact signing policy (cosign, Sigstore, GPG)'),
  entry('gatetest-soc2-audit', 'soc2', 'soc2', 'SOC 2 Type II TSC multi-platform evidence audit (CC1-CC9, A1, C1, P1)'),
  entry('gatetest-ssh-audit', 'ssh', T, 'SSH host and server configuration'),
  entry('gatetest-sso-audit', 'sso', T, 'SAML, SCIM and SSO configuration'),
  entry('gatetest-storage-audit', 'storage', T, 'Object storage posture (S3, GCS, Azure Blob)'),
  entry('gatetest-supply-chain', 'supply-chain', DJ, 'Lockfile integrity and dependency supply chain'),
  entry('gatetest-tfstate-audit', 'tfstate', T, 'Terraform state file secrets and exposure'),
  entry('gatetest-vpn-audit', 'vpn', T, 'VPN and bastion configuration'),
  entry('gatetest-webhook-audit', 'webhook', D, 'Webhook and OAuth handler security'),
  entry('gatetest-wp-certify', 'wp-certify', 'plugin', 'WordPress plugin release security certification (input is the plugin directory)'),
  entry('gatetest-wp-hardening', 'wp-hardening', T, 'WordPress wp-config.php hardening'),
]);

/** bin/gatetest-*.js scripts the front door deliberately does not run, each with the reason. */
const EXCLUDED = Object.freeze({
  'gatetest': 'the main CLI itself',
  'gatetest-ai-act-audit': 'quarantined: synthetic/bespoke-filename-only EU AI Act evidence scanner (returns NOT_CHECKED with zero findings on real repos)',
  'gatetest-audit': 'the pack runner; packs are reached as `gatetest audit <pack-id>`',
  'gatetest-appliance-verify': 'verifier of a built appliance bundle, not an audit of a codebase',
  'gatetest-baseline': 'own subcommand: `gatetest baseline`',
  'gatetest-blame': 'own subcommand: `gatetest blame`',
  'gatetest-board-brief': 'multi-repo report builder (needs --repos-dir and --out)',
  'gatetest-board-bundle': 'bundle builder over existing reports',
  'gatetest-compliance-matrix': 'consumes an evidence directory, not source',
  'gatetest-console': 'local web console, not a one-shot audit',
  'gatetest-cra-notify': 'notification workflow, not an audit',
  'gatetest-crosswalk': 'consumes an evidence directory of reports (--in-dir) or verifies DSSE envelopes, not source',
  'gatetest-dataroom': 'dataroom packager, not an audit',
  'gatetest-doctor': 'environment check, not an audit',
  'gatetest-dora-audit': 'quarantined: synthetic/bespoke-filename-only EU DORA ICT-risk evidence scanner (returns NOT_CHECKED with zero findings on real repos)',
  'gatetest-drift-tracker': 'compares two snapshots, not one input path',
  'gatetest-evidence-vault': 'evidence store tool',
  'gatetest-fleet-rollup': 'multi-repo roll-up of existing reports',
  'gatetest-forensic-bundle': 'incident bundle builder',
  'gatetest-hipaa-audit': 'quarantined: synthetic/bespoke-filename-only HIPAA Security Rule evidence scanner (returns NOT_CHECKED with zero findings on real repos)',
  'gatetest-iso27001-audit': 'quarantined: synthetic/bespoke-filename-only ISO/IEC 27001 evidence scanner (returns NOT_CHECKED with zero findings on real repos)',
  'gatetest-kev-triage': 'needs an SBOM plus a KEV catalogue (two inputs)',
  'gatetest-label-ingest': 'ADR-025 signed finding-label batch ingestor, not a codebase audit',
  'gatetest-lsp': 'language server, not an audit',
  'gatetest-mcp': 'MCP server, not an audit',
  'gatetest-model-verify': 'verifier that needs a manifest and a public key',
  'gatetest-nis2-audit': 'quarantined: synthetic/bespoke-filename-only EU NIS2 evidence scanner (returns NOT_CHECKED with zero findings on real repos)',
  'gatetest-notices': 'licence notice generator',
  'gatetest-oci-attest': 'attestation builder',
  'gatetest-overview': 'estate overview, not an audit',
  'gatetest-pci-v4-audit': 'quarantined: synthetic/bespoke-filename-only PCI DSS v4.0 evidence scanner (returns NOT_CHECKED with zero findings on real repos)',
  'gatetest-portal': 'multi-repo portal builder',
  'gatetest-promote': 'internal promotion tool',
  'gatetest-quorum-cosign': 'signing tool',
  'gatetest-ratchet': 'internal ratchet tool',
  'gatetest-redact': 'redaction tool, not an audit',
  'gatetest-release-gate': 'release gate over existing reports',
  'gatetest-reliability': 'own bin entry: `gatetest-reliability`',
  'gatetest-replay': 'own subcommand: `gatetest replay`',
  'gatetest-report-fp': 'own subcommand: `gatetest report-fp`',
  'gatetest-sarif-gate': 'gate over existing SARIF files (inputs are SARIF, not source)',
  'gatetest-sarif-policy': 'policy over a directory of existing reports',
  'gatetest-sbom-diff': 'compares two SBOMs (two inputs)',
  'gatetest-slsa-verify': 'verifier of a provenance file, not an audit of a codebase',
  'gatetest-sovereign': 'own bin entry: `gatetest-sovereign`',
  'gatetest-ssdf-audit': 'quarantined: synthetic/bespoke-filename-only NIST SSDF evidence scanner (returns NOT_CHECKED with zero findings on real repos)',
  'gatetest-sweep': 'own subcommand: `gatetest sweep`',
  'gatetest-trace': 'own subcommand: `gatetest trace`',
  'gatetest-train': 'own subcommand: `gatetest train`',
  'gatetest-trend': 'compares existing snapshots',
  'gatetest-usage': 'own subcommand: `gatetest usage`',
  'gatetest-verify-chain': 'verifier of signed envelopes',
});

const FORMATS = Object.freeze(['json', 'sarif', 'cyclonedx', 'md']);

/** The formats an entry can emit, in front-door names. */
function formatsFor(e) {
  if (e.style === T || e.style === 'soc2') return [...TARGET_FORMATS, ...Object.keys(e.formatMap || {})];
  return e.style === D || e.style === 'file' ? ['json', 'sarif'] : ['json'];
}

const entryForKind = (k) => AUDITORS.find((e) => e.kind === k) || null;

module.exports = { AUDITORS, EXCLUDED, FORMATS, formatsFor, entryForKind };
