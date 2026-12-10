'use strict';

/**
 * Extended Offline, Zero-Egress Sovereign Enterprise MCP Tool Suite (Wave 22D).
 *
 * Exposes Wave 16-20 deterministic verification engines through the standard MCP
 * tool response contract (`{ content: [{ type: 'text', text }], isError? }`)
 * with zero network egress, zero checkout mutations, zero external npm
 * dependencies, and fail-closed `O_NOFOLLOW` + `fstatSync` bounded file I/O.
 */

const fs = require('node:fs');
const path = require('node:path');
const { auditMcpAndIdeSupplyChain, renderMcpSupplyChainMarkdown } = require('./mcp-supply-chain-auditor');
const { buildCraTechnicalAnnex, verifyCraAnnex, renderCraAnnexMarkdown } = require('./cra-annex-builder');
const { VALID_RISK_TIERS, evaluateAiActReadiness, verifyAiActDossier, renderAiActMarkdown } = require('./eu-ai-act-conformity');
const { scanPackageManifest, scanPackageLock, scanSupplyChainDirectory } = require('./pkg-supply-chain-prover');
const { scanSqlSource, scanSqlDirectory } = require('./sql-migration-prover');
const { diffSarifReports, renderSarifDiffMarkdown } = require('./sarif-diff');
const { buildFleetScorecard, renderScorecardMarkdown, renderScorecardHtml } = require('./executive-scorecard');
const { certifyWordPressPlugin, verifyWordPressCertification } = require('./wp-release-certifier');
const { auditAgentPolicyDir, verifyAgentPolicyAttestation } = require('./agent-policy-verifier');
const { auditOciBuildDir, verifyOciAttestation } = require('./oci-hardening-attestor');
const { generateThirdPartyNotices, generateNoticesFromSbomFile, verifyThirdPartyNoticesDsse } = require('./license-notice-generator');
const { compareComplianceSnapshots, compareSnapshotFiles, verifyComplianceTrendDsse } = require('./compliance-trend-diff');
const { readRegularFileNoFollow } = require('./safe-fs');

const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const PKG_KINDS = ['package.json', 'package-lock.json', 'composer.json', 'requirements.txt', 'pyproject.toml'];
const EXTENDED_SOVEREIGN_TOOL_NAMES = Object.freeze([
  'sovereign_mcp_supply_chain', 'sovereign_cra_annex', 'sovereign_eu_ai_act',
  'sovereign_pkg_supply_chain', 'sovereign_sql_migration', 'sovereign_sarif_diff',
  'sovereign_executive_scorecard',
]);

const str = (description, extra) => ({ type: 'string', description, ...(extra || {}) });
const bool = (description) => ({ type: 'boolean', description });
const int = (description) => ({ type: 'integer', description });
const obj = (description) => ({ type: 'object', description });
const arr = (items, description) => ({ type: 'array', items, description });
const defTool = (name, description, properties, required) => Object.freeze({
  name, description, inputSchema: { type: 'object', properties, ...(required ? { required } : {}) },
});

const EXTENDED_SOVEREIGN_TOOL_DEFS = Object.freeze([
  defTool('sovereign_mcp_supply_chain', 'Audit a local directory offline for MCP server security posture (lockfile SHA-256 pinning, OAuth/PKCE, over-broad permissions) and IDE extension or VSIX supply-chain risks. Zero network egress, read-only.', {
    dir: str('Local directory path to audit for MCP configs, lockfiles, and IDE extensions'),
    allowedPublishers: arr({ type: 'string' }, 'Optional allowlist of trusted IDE extension publishers'),
    scanAllJsSources: bool('Scan all JS/TS source files for MCP server definitions'),
    liveTools: arr({ type: 'object' }, 'Optional live MCP tool manifests to verify against lockfiles'),
    maxFiles: int('Maximum files to walk (1 to 5000)'), maxDepth: int('Maximum recursion depth (1 to 32)'),
    includeMarkdown: bool('Include rendered executive Markdown report'),
  }, ['dir']),
  defTool('sovereign_cra_annex', 'Build a deterministic EU Cyber Resilience Act (Regulation (EU) 2024/2847) Annex I and VII technical dossier with four-state honesty, or verify a signed DSSE v1 Ed25519 CRA annex offline.', {
    evidence: obj('CRA compliance evidence object (SBOM, VEX, SCA, static gate, attestations, secrets)'),
    evidencePath: str('Path to a local JSON file containing CRA compliance evidence'),
    sbomPath: str('Optional path to CycloneDX 1.6 SBOM JSON'), vexPath: str('Optional path to CycloneDX VEX JSON'),
    scaPath: str('Optional path to SCA JSON artifact'), productName: str('Product name for Annex VII metadata'),
    productVersion: str('Product version for Annex VII metadata'), repo: str('Repository identifier'),
    commitSha: str('Commit SHA'), releaseTag: str('Release tag'), generatedAt: str('Optional ISO-8601 timestamp'),
    envelope: obj('Signed DSSE v1 Ed25519 CRA annex envelope to verify offline'),
    envelopePath: str('Path to a local signed DSSE v1 CRA annex envelope JSON file'),
    publicKeyPem: str('Trusted Ed25519 public key PEM'), publicKeyPath: str('Path to Ed25519 public key PEM file'),
    requireVerdict: str('Optional required verdict during verification'),
    sbomSha256: str('Optional expected SBOM SHA-256 digest during verification'),
    includeMarkdown: bool('Include conformity-assessor Markdown output'),
  }),
  defTool('sovereign_eu_ai_act', 'Evaluate EU AI Act (Regulation (EU) 2024/1689) conformity readiness across Articles 11, 12, 14, 15, and 53 with strict four-state honesty, or verify a signed DSSE v1 Ed25519 dossier offline.', {
    inputs: obj('EU AI Act conformity inputs (aibom, inventory, attestations, oversightReviews, securitySummary)'),
    inputsPath: str('Path to a local JSON file containing EU AI Act conformity inputs'),
    aibomPath: str('Optional path to a CycloneDX 1.6 AIBOM JSON file'),
    riskTier: str('EU AI Act risk tier classification', { enum: [...VALID_RISK_TIERS] }),
    repo: str('Repository or system identifier'), commitSha: str('Commit SHA binding'),
    evaluatedAt: str('Optional deterministic ISO-8601 evaluation timestamp'),
    envelope: obj('Signed DSSE v1 Ed25519 conformity dossier envelope to verify offline'),
    envelopePath: str('Path to a local signed DSSE v1 conformity dossier JSON file'),
    publicKeyPem: str('Trusted Ed25519 public key PEM'), publicKeyPath: str('Path to Ed25519 public key PEM file'),
    requireVerdict: str('Optional required verdict during verification'),
    includeMarkdown: bool('Include compliance Markdown dossier output'),
  }),
  defTool('sovereign_pkg_supply_chain', 'Statically audit package manifests and lockfiles (npm, Python, PHP Composer) offline for suspicious install lifecycle scripts, typosquatting candidates, unpinned VCS or HTTP dependencies, and lockfile integrity tampering.', {
    dir: str('Local directory to recursively audit for package manifests and lockfiles'),
    filePath: str('Path to a single package manifest or lockfile to audit'),
    content: { description: 'Inline manifest or lockfile text (string) or parsed JSON object' },
    kind: str('Optional explicit manifest type', { enum: PKG_KINDS }),
    maxFiles: int('Maximum files to audit in directory mode (1 to 5000)'),
    maxDepth: int('Maximum recursion depth in directory mode (1 to 32)'),
  }),
  defTool('sovereign_sql_migration', 'Audit SQL database migration source, a single SQL file, or a local migrations directory offline for row-level security disablement, permissive write policies, unsafe privileged function definitions, broad public grants, and blocking index operations.', {
    dir: str('Local directory of .sql migration files to scan recursively'),
    filePath: str('Path to a single local .sql migration file to scan'),
    source: str('Inline SQL migration source text to scan directly'),
    maxFiles: int('Maximum .sql files to scan in directory mode (1 to 5000)'),
  }),
  defTool('sovereign_sarif_diff', 'Compute a deterministic, line-shift-resistant SARIF 2.1.0 differential regression ratchet between baseline and current SARIF reports (inline JSON or local files) offline.', {
    baseline: obj('Baseline SARIF 2.1.0 JSON object'), baselinePath: str('Path to local baseline SARIF 2.1.0 JSON'),
    current: obj('Current SARIF 2.1.0 JSON object'), currentPath: str('Path to local current SARIF 2.1.0 JSON'),
    failOnWarning: bool('Treat new warning-level findings as blocking regressions'),
    includeMarkdown: bool('Include rendered Markdown differential ratchet summary'),
  }),
  defTool('sovereign_executive_scorecard', 'Aggregate multi-repository verification results into a deterministic, four-state-honest executive fleet risk scorecard with canonical SHA-256 digest and optional Markdown/HTML rendering (read-only, zero disk writes).', {
    repos: arr({ type: 'object' }, 'Array of repository verification summary objects'),
    reposPath: str('Path to local JSON file containing an array of repository entries or { repos: [...] }'),
    fleetName: str('Display name for the portfolio or fleet'), organization: str('Optional organization label'),
    generatedAt: str('Optional deterministic ISO-8601 timestamp'), message: str('Optional executive summary note'),
    includeMarkdown: bool('Include rendered Markdown scorecard'),
    includeHtml: bool('Include strict-CSP self-contained HTML boardroom scorecard'),
  }),
]);

const isPlainObject = (val) => Boolean(val && typeof val === 'object' && !Array.isArray(val));
const jsonResult = (payload) => ({ content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] });
const errorResult = (message) => ({ content: [{ type: 'text', text: `Error: ${message}` }], isError: true });
const hasText = (val) => typeof val === 'string' && val.trim().length > 0;
const isNonEmptyArg = (val) => val !== undefined && val !== null && val !== '';

function validateRawPath(rawPath, label) {
  if (!hasText(rawPath)) return { error: `${label} must be a non-empty path` };
  const trimmed = rawPath.trim();
  if (trimmed.includes('\0')) return { error: `${label} contains an illegal NUL byte` };
  if (trimmed.split(/[\\/]/).includes('..')) return { error: `${label} path traversal ("..") is refused` };
  return { abs: path.resolve(trimmed), trimmed };
}

function formatOpenError(err, label, abs, verb) {
  if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) return `${label} symlink refused (O_NOFOLLOW): "${abs}"`;
  return `${verb} ${label} "${abs}": ${(err && (err.code || err.message)) || 'io_error'}`;
}

function resolveSafeDir(rawDir, label) {
  const checked = validateRawPath(rawDir, label);
  if (checked.error) return checked;
  let fd;
  try {
    fd = fs.openSync(checked.abs, fs.constants.O_RDONLY | O_NOFOLLOW);
    if (!fs.fstatSync(fd).isDirectory()) return { error: `${label} "${checked.abs}" is not a directory` };
    return { dir: checked.abs };
  } catch (err) {
    return { error: formatOpenError(err, label, checked.abs, 'Cannot access') };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function readCheckedNoFollow(target, displayAbs, label, maxBytes = MAX_FILE_BYTES, rootPrefix = null) {
  const res = readRegularFileNoFollow(target, maxBytes, rootPrefix);
  if (!res.ok) {
    if (res.reason === 'path-escape-refused') return { error: `${label} "${displayAbs}" escapes allowed workspace root` };
    if (res.reason === 'symlink-refused') return { error: `${label} symlink refused (O_NOFOLLOW): "${displayAbs}"` };
    if (res.reason === 'not-regular-file') return { error: `${label} "${displayAbs}" is not a regular file` };
    if (res.reason === 'file-too-large') return { error: `${label} "${displayAbs}" exceeds ${maxBytes} byte cap` };
    return { error: `Failed to read ${label} "${displayAbs}": ${res.code || res.reason || 'io_error'}` };
  }
  return { text: res.content, path: target };
}

function readFileNoFollow(rawPath, label, maxBytes = MAX_FILE_BYTES) {
  const checked = validateRawPath(rawPath, label);
  return checked.error ? checked : readCheckedNoFollow(checked.abs, checked.abs, label, maxBytes, null);
}

function readJsonFileNoFollow(rawPath, label, allowArray = false) {
  const fileRes = readFileNoFollow(rawPath, label);
  if (fileRes.error) return fileRes;
  let parsed;
  try { parsed = JSON.parse(fileRes.text); } catch (err) {
    return { error: `Invalid JSON in ${label} "${fileRes.path}": ${err.message}` };
  }
  const ok = allowArray ? (Array.isArray(parsed) || isPlainObject(parsed)) : isPlainObject(parsed);
  return ok ? { value: parsed, path: fileRes.path } : { error: `${label} "${fileRes.path}" must contain a JSON ${allowArray ? 'array or object' : 'object'}` };
}

function loadJsonArg(objVal, pathVal, label, allowArray = false) {
  if (objVal !== undefined) {
    const ok = allowArray ? (Array.isArray(objVal) || isPlainObject(objVal)) : isPlainObject(objVal);
    return ok ? { value: objVal } : { error: `${label} must be a JSON ${allowArray ? 'array or object' : 'object'}` };
  }
  return isNonEmptyArg(pathVal) ? readJsonFileNoFollow(pathVal, `${label}Path`, allowArray) : { error: `Provide either "${label}" or "${label}Path"` };
}

function readWalkOpts(input, allowDepth) {
  const opts = {};
  for (const [k, max] of allowDepth ? [['maxFiles', 5000], ['maxDepth', 32]] : [['maxFiles', 5000]]) {
    if (input[k] !== undefined) {
      if (typeof input[k] !== 'number' || !Number.isInteger(input[k]) || input[k] < 1 || input[k] > max) {
        return { error: `${k} must be an integer between 1 and ${max}` };
      }
      opts[k] = input[k];
    }
  }
  return { value: opts };
}

function pickStringOpts(input, keys) {
  const opts = {};
  for (const key of keys) {
    if (input[key] !== undefined) {
      if (!hasText(input[key])) return { error: `${key} must be a non-empty string when provided` };
      opts[key] = input[key].trim();
    }
  }
  return { value: opts };
}

function verifyDsseEnvelope(input, verifyFn, expectedKeys) {
  const envRes = loadJsonArg(input.envelope, input.envelopePath, 'envelope');
  if (envRes.error) return errorResult(envRes.error);
  let pubPem = hasText(input.publicKeyPem) ? input.publicKeyPem : '';
  if (!pubPem) {
    if (!isNonEmptyArg(input.publicKeyPath)) return errorResult('Provide either "publicKeyPem" or "publicKeyPath"');
    const keyRes = readFileNoFollow(input.publicKeyPath, 'publicKeyPath');
    if (keyRes.error) return errorResult(keyRes.error);
    pubPem = keyRes.text;
  }
  const expRes = pickStringOpts(input, expectedKeys);
  return expRes.error ? errorResult(expRes.error) : jsonResult({ mode: 'verify', ...verifyFn(envRes.value, pubPem, expRes.value) });
}

function handleSovereignMcpSupplyChain(args = {}) {
  const input = isPlainObject(args) ? args : {};
  const checked = resolveSafeDir(input.dir, 'dir');
  if (checked.error) return errorResult(checked.error);
  const walkRes = readWalkOpts(input, true);
  if (walkRes.error) return errorResult(walkRes.error);
  const opts = { ...walkRes.value, scanAllJsSources: input.scanAllJsSources === true };
  if (input.allowedPublishers !== undefined) {
    if (!Array.isArray(input.allowedPublishers) || input.allowedPublishers.some((p) => !hasText(p))) {
      return errorResult('allowedPublishers must be an array of non-empty strings');
    }
    opts.allowedPublishers = input.allowedPublishers.map((p) => p.trim().toLowerCase());
  }
  if (input.liveTools !== undefined) {
    if (!Array.isArray(input.liveTools)) return errorResult('liveTools must be an array of tool objects');
    opts.liveTools = input.liveTools;
  }
  const report = auditMcpAndIdeSupplyChain(checked.dir, opts);
  return jsonResult(input.includeMarkdown === true ? { ...report, markdown: renderMcpSupplyChainMarkdown(report) } : report);
}

function handleSovereignCraAnnex(args = {}) {
  const input = isPlainObject(args) ? args : {};
  if (input.envelope !== undefined || hasText(input.envelopePath)) return verifyDsseEnvelope(input, verifyCraAnnex, ['requireVerdict', 'sbomSha256']);
  const evRes = loadJsonArg(input.evidence, input.evidencePath, 'evidence');
  if (evRes.error) return errorResult(evRes.error);
  const evidence = { ...evRes.value };
  for (const [pathKey, field] of [['sbomPath', 'sbom'], ['vexPath', 'vex'], ['scaPath', 'sca']]) {
    if (isNonEmptyArg(input[pathKey])) {
      const loaded = readJsonFileNoFollow(input[pathKey], pathKey);
      if (loaded.error) return errorResult(loaded.error);
      evidence[field] = loaded.value;
    }
  }
  const optsRes = pickStringOpts(input, ['productName', 'productVersion', 'repo', 'commitSha', 'releaseTag', 'generatedAt']);
  if (optsRes.error) return errorResult(optsRes.error);
  const annex = buildCraTechnicalAnnex(evidence, optsRes.value);
  return jsonResult(input.includeMarkdown === true ? { ...annex, markdown: renderCraAnnexMarkdown(annex) } : annex);
}

function handleSovereignEuAiAct(args = {}) {
  const input = isPlainObject(args) ? args : {};
  if (input.envelope !== undefined || hasText(input.envelopePath)) return verifyDsseEnvelope(input, verifyAiActDossier, ['requireVerdict', 'commitSha']);
  const inRes = loadJsonArg(input.inputs, input.inputsPath, 'inputs');
  if (inRes.error) return errorResult(inRes.error);
  const merged = { ...inRes.value };
  if (isNonEmptyArg(input.aibomPath)) {
    const bom = readJsonFileNoFollow(input.aibomPath, 'aibomPath');
    if (bom.error) return errorResult(bom.error);
    merged.aibom = bom.value;
  }
  if (isNonEmptyArg(input.publicKeyPath)) {
    const key = readFileNoFollow(input.publicKeyPath, 'publicKeyPath');
    if (key.error) return errorResult(key.error);
    merged.publicKeyPem = key.text;
  }
  const optsRes = pickStringOpts(input, ['riskTier', 'repo', 'commitSha', 'evaluatedAt', 'publicKeyPem']);
  if (optsRes.error) return errorResult(optsRes.error);
  const tier = String(optsRes.value.riskTier || merged.riskTier || 'high-risk').toLowerCase().trim();
  if (!VALID_RISK_TIERS.includes(tier)) return errorResult(`Invalid riskTier "${tier}"; expected one of: ${VALID_RISK_TIERS.join(', ')}`);
  const dossier = evaluateAiActReadiness(merged, optsRes.value);
  return jsonResult(input.includeMarkdown === true ? { ...dossier, markdown: renderAiActMarkdown(dossier) } : dossier);
}

function handleSovereignPkgSupplyChain(args = {}) {
  const input = isPlainObject(args) ? args : {};
  const [hasDir, hasFile, hasContent] = [isNonEmptyArg(input.dir), isNonEmptyArg(input.filePath), input.content !== undefined];
  if (!hasDir && !hasFile && !hasContent) return errorResult('Provide "dir", "filePath", or "content" to audit package supply chain');
  if (hasDir && (hasFile || hasContent)) return errorResult('Provide either "dir" or a single manifest ("filePath"/"content"), not both');
  if (hasDir) {
    const checked = resolveSafeDir(input.dir, 'dir');
    if (checked.error) return errorResult(checked.error);
    const walkRes = readWalkOpts(input, true);
    return walkRes.error ? errorResult(walkRes.error) : jsonResult(scanSupplyChainDirectory(checked.dir, walkRes.value));
  }
  const kind = hasText(input.kind) ? input.kind.trim() : undefined;
  const runSingle = (payload, label) => {
    const isLock = kind === 'package-lock.json' || path.basename(label).toLowerCase() === 'package-lock.json';
    return jsonResult(isLock ? scanPackageLock(payload, { filePath: label }) : scanPackageManifest(payload, { filePath: label, kind }));
  };
  if (hasContent) {
    if (typeof input.content !== 'string' && !isPlainObject(input.content)) return errorResult('content must be a string or JSON object');
    return runSingle(input.content, hasText(input.filePath) ? input.filePath.trim() : (kind || 'package.json'));
  }
  const fileRes = readFileNoFollow(input.filePath, 'filePath');
  return fileRes.error ? errorResult(fileRes.error) : runSingle(fileRes.text, input.filePath.trim());
}

function handleSovereignSqlMigration(args = {}) {
  const input = isPlainObject(args) ? args : {};
  const [hasDir, hasFile, hasSource] = [isNonEmptyArg(input.dir), isNonEmptyArg(input.filePath), input.source !== undefined];
  if (!hasDir && !hasFile && !hasSource) return errorResult('Provide "dir", "filePath", or "source" to audit SQL migrations');
  if (hasDir && (hasFile || hasSource)) return errorResult('Provide either "dir" or a single SQL target ("filePath"/"source"), not both');
  if (hasDir) {
    const checked = resolveSafeDir(input.dir, 'dir');
    if (checked.error) return errorResult(checked.error);
    const walkRes = readWalkOpts(input, false);
    return walkRes.error ? errorResult(walkRes.error) : jsonResult(scanSqlDirectory(checked.dir, walkRes.value));
  }
  if (hasSource) {
    if (typeof input.source !== 'string') return errorResult('source must be a SQL string');
    return jsonResult(scanSqlSource(input.source, hasText(input.filePath) ? input.filePath.trim() : '<inline.sql>'));
  }
  const fileRes = readFileNoFollow(input.filePath, 'filePath');
  return fileRes.error ? errorResult(fileRes.error) : jsonResult(scanSqlSource(fileRes.text, input.filePath.trim()));
}

function handleSovereignSarifDiff(args = {}) {
  const input = isPlainObject(args) ? args : {};
  const baseRes = loadJsonArg(input.baseline, input.baselinePath, 'baseline');
  if (baseRes.error) return errorResult(baseRes.error);
  const currRes = loadJsonArg(input.current, input.currentPath, 'current');
  if (currRes.error) return errorResult(currRes.error);
  const diff = diffSarifReports(baseRes.value, currRes.value, { failOnWarning: input.failOnWarning === true });
  return jsonResult(input.includeMarkdown === true ? { ...diff, markdown: renderSarifDiffMarkdown(diff) } : diff);
}

function handleSovereignExecutiveScorecard(args = {}) {
  const input = isPlainObject(args) ? args : {};
  const reposRes = loadJsonArg(input.repos, input.reposPath, 'repos', true);
  if (reposRes.error) return errorResult(reposRes.error);
  const repoList = Array.isArray(reposRes.value)
    ? reposRes.value
    : (isPlainObject(reposRes.value) && Array.isArray(reposRes.value.repos) ? reposRes.value.repos : null);
  if (!repoList) return errorResult('repos must be an array of repository entries or an object with a "repos" array');
  const optsRes = pickStringOpts(input, ['fleetName', 'organization', 'generatedAt', 'message']);
  if (optsRes.error) return errorResult(optsRes.error);
  const scorecard = buildFleetScorecard(repoList, optsRes.value);
  const payload = { ...scorecard };
  if (input.includeMarkdown === true) payload.markdown = renderScorecardMarkdown(scorecard);
  if (input.includeHtml === true) payload.html = renderScorecardHtml(scorecard);
  return jsonResult(payload);
}

const ENTERPRISE_SOVEREIGN_TOOL_NAMES = Object.freeze([
  'sovereign_wp_certify', 'sovereign_agent_policy', 'sovereign_oci_attest', 'sovereign_license_notices', 'sovereign_compliance_trend',
]);
const DSSE_VERIFY_PROPS = {
  workspaceRoot: str('Optional allowed workspace root boundary'), envelope: obj('Signed DSSE envelope to verify'),
  envelopePath: str('Local signed DSSE JSON path'), publicKeyPem: str('Trusted Ed25519 public key PEM'), publicKeyPath: str('Local Ed25519 public key PEM path'),
};
const ENTERPRISE_SOVEREIGN_TOOL_DEFS = Object.freeze([
  defTool('sovereign_wp_certify', 'Certify a local WordPress plugin offline using AST/GPL/hygiene checks with four-state honesty, or verify a signed DSSE envelope.', {
    dir: str('Local WordPress plugin directory'), previousDir: str('Optional previous release directory for N-1 diff'), issuedAt: str('Optional ISO-8601 timestamp'), ...DSSE_VERIFY_PROPS,
  }),
  defTool('sovereign_agent_policy', 'Audit local workspace coding-agent policy and MCP permissions offline for unsafe flags or secret leaks, or verify a signed DSSE envelope.', {
    dir: str('Local repository directory'), files: arr({ type: 'string' }, 'Optional explicit policy files'), issuedAt: str('Optional ISO-8601 timestamp'), ...DSSE_VERIFY_PROPS,
  }),
  defTool('sovereign_oci_attest', 'Audit local Dockerfiles and Compose manifests offline for container hardening regressions, or verify a signed Ed25519 DSSE envelope.', {
    dir: str('Local container build directory'), subjectName: str('Optional subject label'), issuedAt: str('Optional ISO-8601 timestamp'), ...DSSE_VERIFY_PROPS,
  }),
  defTool('sovereign_license_notices', 'Generate deterministic offline THIRD-PARTY-NOTICES Markdown and SPDX attribution registers from a CycloneDX 1.6 SBOM, or verify DSSE.', {
    sbom: obj('Inline CycloneDX 1.6 SBOM JSON'), sbomPath: str('Local CycloneDX 1.6 SBOM path'), product: str('Product name'), release: str('Release version'), failOnStrongCopyleft: bool('Block on strong-copyleft licenses'), ...DSSE_VERIFY_PROPS,
  }),
  defTool('sovereign_compliance_trend', 'Compare two or more compliance snapshots offline to compute blocking/advisory/coverage deltas and regression verdicts, or verify DSSE.', {
    snapshots: arr({ type: 'object' }, 'Ordered array of 2+ inline snapshot objects'), snapshotPaths: arr({ type: 'string' }, 'Ordered array of 2+ local snapshot JSON paths'),
    subjectName: str('Optional subject label'), generatedAt: str('Optional ISO-8601 timestamp'), ...DSSE_VERIFY_PROPS,
  }),
]);

const isContained = (root, target) => {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};
function normalizeForRoot(abs, rootReal, rawRoot) {
  if (!rootReal || isContained(rootReal, abs)) return abs;
  if (rawRoot && isContained(rawRoot, abs)) return path.join(rootReal, path.relative(rawRoot, abs));
  const parts = process.platform === 'darwin' ? rootReal.split(path.sep) : [];
  if (parts[0] === '' && parts[1] === 'private' && parts.length > 2) {
    const aliasRoot = path.sep + parts.slice(2).join(path.sep);
    if (isContained(aliasRoot, abs)) return path.join(rootReal, path.relative(aliasRoot, abs));
  }
  return abs;
}
function openContainedPath(rawPath, label, root, expectDir) {
  const checked = validateRawPath(rawPath, label);
  if (checked.error) return checked;
  const rootReal = root && typeof root === 'object' ? root.dir : root;
  const rawRoot = root && typeof root === 'object' ? root.raw : null;
  const abs = rootReal && !path.isAbsolute(checked.trimmed) ? path.resolve(rootReal, checked.trimmed) : checked.abs;
  if (!expectDir) {
    const target = normalizeForRoot(abs, rootReal, rawRoot);
    const res = readCheckedNoFollow(target, abs, label, MAX_FILE_BYTES, rootReal || null);
    if (res.error) return res;
    if (rootReal) return res;
    try { return { path: fs.realpathSync(target), text: res.text }; } catch (err) { return { error: formatOpenError(err, label, abs, 'Failed to read') }; }
  }
  let fd;
  try {
    fd = fs.openSync(abs, fs.constants.O_RDONLY | O_NOFOLLOW);
    if (!fs.fstatSync(fd).isDirectory()) return { error: `${label} "${abs}" is not a directory` };
    const real = fs.realpathSync(abs);
    if (rootReal && !isContained(rootReal, real)) return { error: `${label} "${abs}" escapes allowed workspace root` };
    return { dir: real, raw: abs };
  } catch (err) { return { error: formatOpenError(err, label, abs, 'Cannot access') }; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}
function runWithWorkspace(args, opts, verifyFn, handlerFn) {
  const input = isPlainObject(args) ? args : {};
  const rawWs = (opts && (opts.workspaceRoot || opts.allowedRoot)) || input.workspaceRoot;
  const ws = isNonEmptyArg(rawWs) ? openContainedPath(rawWs, 'workspaceRoot', null, true) : { dir: null, raw: null };
  if (ws.error) return errorResult(ws.error);
  if (input.envelope !== undefined || hasText(input.envelopePath)) {
    const envRes = input.envelope !== undefined
      ? (isPlainObject(input.envelope) ? { value: input.envelope } : { error: 'envelope must be a JSON object' })
      : (() => {
        const f = openContainedPath(input.envelopePath, 'envelopePath', ws, false);
        if (f.error) return f;
        try { const p = JSON.parse(f.text); return isPlainObject(p) ? { value: p } : { error: 'envelopePath must contain a JSON object' }; }
        catch (e) { return { error: `Invalid JSON in envelopePath: ${e.message}` }; }
      })();
    if (envRes.error) return errorResult(envRes.error);
    const keyRes = hasText(input.publicKeyPem) ? { text: input.publicKeyPem } : openContainedPath(input.publicKeyPath, 'publicKeyPath', ws, false);
    return keyRes.error ? errorResult(keyRes.error) : jsonResult({ mode: 'verify', ...verifyFn(envRes.value, keyRes.text) });
  }
  return handlerFn(input, ws);
}

const handleSovereignWpCertify = (args = {}, opts = {}) => runWithWorkspace(args, opts, verifyWordPressCertification, (input, root) => {
  const d = openContainedPath(input.dir, 'dir', root, true);
  if (d.error) return errorResult(d.error);
  const p = isNonEmptyArg(input.previousDir) ? openContainedPath(input.previousDir, 'previousDir', root, true) : { dir: undefined };
  return p.error ? errorResult(p.error) : jsonResult(certifyWordPressPlugin(d.dir, { previousDir: p.dir, issuedAt: hasText(input.issuedAt) ? input.issuedAt.trim() : undefined }));
});
const handleSovereignAgentPolicy = (args = {}, opts = {}) => runWithWorkspace(args, opts, verifyAgentPolicyAttestation, (input, root) => {
  const d = openContainedPath(input.dir, 'dir', root, true);
  return d.error ? errorResult(d.error) : jsonResult(auditAgentPolicyDir(d.dir, { files: Array.isArray(input.files) ? input.files : undefined, issuedAt: hasText(input.issuedAt) ? input.issuedAt.trim() : undefined }));
});
const handleSovereignOciAttest = (args = {}, opts = {}) => runWithWorkspace(args, opts, verifyOciAttestation, (input, root) => {
  const d = openContainedPath(input.dir, 'dir', root, true);
  return d.error ? errorResult(d.error) : jsonResult(auditOciBuildDir(d.dir, { subjectName: hasText(input.subjectName) ? input.subjectName.trim() : undefined, issuedAt: hasText(input.issuedAt) ? input.issuedAt.trim() : undefined }));
});
const handleSovereignLicenseNotices = (args = {}, opts = {}) => runWithWorkspace(args, opts, verifyThirdPartyNoticesDsse, (input, root) => {
  const nOpts = { product: hasText(input.product) ? input.product.trim() : undefined, release: hasText(input.release) ? input.release.trim() : undefined, failOnStrongCopyleft: input.failOnStrongCopyleft === true };
  if (input.sbom !== undefined) return isPlainObject(input.sbom) ? jsonResult(generateThirdPartyNotices(input.sbom, nOpts)) : errorResult('sbom must be a JSON object');
  if (!hasText(input.sbomPath)) return errorResult('Provide either "sbom" or "sbomPath"');
  const f = openContainedPath(input.sbomPath, 'sbomPath', root, false);
  return f.error ? errorResult(f.error) : jsonResult(generateNoticesFromSbomFile(f.path, nOpts));
});
const handleSovereignComplianceTrend = (args = {}, opts = {}) => runWithWorkspace(args, opts, verifyComplianceTrendDsse, (input, root) => {
  const tOpts = { subjectName: hasText(input.subjectName) ? input.subjectName.trim() : undefined, generatedAt: hasText(input.generatedAt) ? input.generatedAt.trim() : undefined };
  if (Array.isArray(input.snapshots)) return jsonResult(compareComplianceSnapshots(input.snapshots, tOpts));
  if (!Array.isArray(input.snapshotPaths) || !input.snapshotPaths.length) return errorResult('Provide either "snapshots" or "snapshotPaths"');
  const paths = [];
  for (const raw of input.snapshotPaths) { const f = openContainedPath(raw, 'snapshotPaths', root, false); if (f.error) return errorResult(f.error); paths.push(f.path); }
  return jsonResult(compareSnapshotFiles(paths, tOpts));
});

const HANDLERS = {
  sovereign_mcp_supply_chain: handleSovereignMcpSupplyChain, sovereign_cra_annex: handleSovereignCraAnnex,
  sovereign_eu_ai_act: handleSovereignEuAiAct, sovereign_pkg_supply_chain: handleSovereignPkgSupplyChain,
  sovereign_sql_migration: handleSovereignSqlMigration, sovereign_sarif_diff: handleSovereignSarifDiff,
  sovereign_executive_scorecard: handleSovereignExecutiveScorecard,
};
const ENTERPRISE_HANDLERS = {
  sovereign_wp_certify: handleSovereignWpCertify, sovereign_agent_policy: handleSovereignAgentPolicy,
  sovereign_oci_attest: handleSovereignOciAttest, sovereign_license_notices: handleSovereignLicenseNotices,
  sovereign_compliance_trend: handleSovereignComplianceTrend,
};
const dispatchEnterpriseSovereignTool = (toolName, args = {}, opts = {}) => (
  Object.prototype.hasOwnProperty.call(ENTERPRISE_HANDLERS, toolName) ? ENTERPRISE_HANDLERS[toolName](args, opts) : null
);
const dispatchExtendedSovereignTool = (toolName, args = {}, opts = {}) => (
  Object.prototype.hasOwnProperty.call(HANDLERS, toolName) ? HANDLERS[toolName](args, opts) : dispatchEnterpriseSovereignTool(toolName, args, opts)
);

module.exports = {
  EXTENDED_SOVEREIGN_TOOL_NAMES, EXTENDED_SOVEREIGN_TOOL_DEFS, dispatchExtendedSovereignTool,
  ENTERPRISE_SOVEREIGN_TOOL_NAMES, ENTERPRISE_SOVEREIGN_TOOL_DEFS, dispatchEnterpriseSovereignTool,
  handleSovereignMcpSupplyChain, handleSovereignCraAnnex, handleSovereignEuAiAct,
  handleSovereignPkgSupplyChain, handleSovereignSqlMigration, handleSovereignSarifDiff,
  handleSovereignExecutiveScorecard, handleSovereignWpCertify, handleSovereignAgentPolicy,
  handleSovereignOciAttest, handleSovereignLicenseNotices, handleSovereignComplianceTrend,
};
