'use strict';

/**
 * Unified Sovereign Pack Core Context (`pack-context.js`).
 *
 * Exposes GateTest's deterministic AST/CFG provers, CycloneDX 1.6 AIBOM,
 * custom invariants, report renderer, SARIF 2.1.0 validator, and Ed25519
 * DSSE attestation primitives to plugin packs with zero `src/` -> `packs/`
 * imports and zero TOCTOU file walking.
 */

const fs = require('node:fs');
const path = require('node:path');

const { isExcludedDirAt } = require('./walk-excludes');
const { isIllustrationPath } = require('./scan-scope');
const { runSovereignGate: executeSovereignGate } = require('./sovereign-gate');
const { analyzePhpWordPress } = require('./ast-php');
const { collectPluginAuthContext } = require('./ast-php-wp-authz');
const { createShipScopeForDir } = require('./wp-ship-scope');
const { analyzePythonSecurity } = require('./ast-python');
const { analyzeJsTaint } = require('./cfg-taint');
const { generateAibom: buildAibom } = require('./aibom-cyclonedx');
const { evaluateInvariantPack } = require('./invariant-sdk');
const { renderReport: renderSingleReport, buildRollup, excludeSoc2 } = require('./report-renderer');
const { validateSarif210 } = require('./sarif-validator');
const { buildMergeAttestation, createMergeAttestation, verifyMergeAttestation } = require('./merge-attestation');
const { hasStaticCoreLoader, loadStaticCore } = require('./sovereign-engine-loaders');
const { isBundledDist } = require('./package-root');

const DEFAULT_MAX_FILES = 2000;
const DEFAULT_MAX_BYTES = 1024 * 1024;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;

const SUPPORTED_FORMATS = Object.freeze(new Set(['md', 'html', 'json', 'sarif']));
const AUDIENCE_MAP = Object.freeze({
  plain: 'plain-english',
  'plain-english': 'plain-english',
  auditor: 'auditor',
  both: 'dual',
  dual: 'dual',
});
const OPTIONAL_CORE_MODULES = Object.freeze(new Set([
  'wp-diff-auditor',
  'license-graph',
  'ai-app-invariants',
  'data-room-dossier',
  'ai-inventory-ast',
  'vex-reachability',
  'mcp-schema-pin',
  'cra-annex-builder',
  'eu-ai-act-conformity',
  'mcp-supply-chain-auditor',
  'ide-extension-audit',
  'go-ast-prover',
  'rust-ast-prover',
  'java-ast-prover',
  'csharp-ast-prover',
  'k8s-iac-prover',
  'terraform-iac-prover',
  'pkg-supply-chain-prover',
  'sql-migration-prover',
  'attestation-ledger',
  'executive-scorecard',
  'sarif-diff',
  'siem-exporter',
  'pr-comment-renderer',
  'appliance-license',
  'web-posture-auditor',
  'staging-integrity-verifier',
  'compliance-engagement',
  'compliance-correlator',
  'wp-release-certifier',
  'dataroom-packager',
  'board-audit-brief',
  'cra-incident-dossier',
  'agent-policy-verifier',
  'compliance-trend-diff',
  'oci-hardening-attestor',
  'license-notice-generator',
  'sbom-vex-diff',
  'sarif-policy-gate',
  'iac-policy-suite',
  'supply-chain-lock-audit',
  'env-secrets-hygiene',
  'openapi-security-auditor',
  'evidence-chain-verifier',
  'ci-workflow-posture',
  'pki-cert-auditor',
  'security-baseline-ratchet',
  'audit-evidence-redactor',
  'model-artifact-verifier',
  'db-governance-auditor',
]));

function isContainedPath(rootReal, candidateReal) {
  if (candidateReal === rootReal) return true;
  const prefix = rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`;
  return candidateReal.startsWith(prefix);
}

function normalizeExtensions(extensions) {
  if (!extensions) return null;
  const out = new Set();
  for (const raw of Array.isArray(extensions) ? extensions : [...extensions]) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const clean = raw.trim().toLowerCase();
    out.add(clean.startsWith('.') ? clean : `.${clean}`);
  }
  return out.size > 0 ? out : null;
}

function normalizeAudience(audience) {
  if (audience === undefined || audience === null || audience === '') return 'dual';
  const mapped = AUDIENCE_MAP[String(audience).trim().toLowerCase()];
  if (!mapped) throw new RangeError(`Unsupported audience "${audience}" (expected plain|auditor|both)`);
  return mapped;
}

function normalizeFormatList(formats) {
  const rawList = Array.isArray(formats)
    ? formats
    : (typeof formats === 'string' ? formats.split(',') : ['json']);
  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    const fmt = String(item || '').trim().toLowerCase();
    if (!fmt) continue;
    if (!SUPPORTED_FORMATS.has(fmt)) {
      throw new RangeError(`Unsupported report format "${fmt}" (expected md|html|json|sarif)`);
    }
    if (!seen.has(fmt)) { seen.add(fmt); out.push(fmt); }
  }
  if (out.length === 0) throw new RangeError('At least one report format is required (md|html|json|sarif)');
  return out;
}

function readRegularFileBounded(fullPath, relPath, rootReal, maxBytes, notChecked) {
  let fd;
  try {
    fd = fs.openSync(fullPath, fs.constants.O_RDONLY | O_NOFOLLOW);
  } catch (err) {
    if (notChecked) {
      const reason = err && (err.code === 'ELOOP' || err.code === 'EMLINK')
        ? 'symlink refused'
        : `open failed: ${(err && (err.code || err.message)) || 'unknown'}`;
      notChecked.push({ path: relPath, reason });
    }
    return null;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return null;
    if (st.size > maxBytes) {
      if (notChecked) notChecked.push({ path: relPath, reason: `exceeds ${maxBytes} byte cap (${st.size} bytes)` });
      return null;
    }
    const resolvedFile = fs.realpathSync(fullPath);
    if (!isContainedPath(rootReal, resolvedFile)) {
      if (notChecked) notChecked.push({ path: relPath, reason: 'path escapes target directory root' });
      return null;
    }
    return fs.readFileSync(fd, 'utf8');
  } catch (err) {
    if (notChecked) notChecked.push({ path: relPath, reason: `read failed: ${err.code || err.message}` });
    return null;
  } finally {
    try { fs.closeSync(fd); } catch (closeErr) {
      if (notChecked) notChecked.push({ path: relPath, reason: `close failed: ${closeErr.code || closeErr.message}` });
    }
  }
}

/**
 * Safely walk a repository directory with realpath containment, `WALK_EXCLUDES`,
 * symlink refusal, and `O_NOFOLLOW` bounded reads.
 */
function collectRepoFiles(targetDir, opts = {}) {
  if (typeof targetDir !== 'string' || !targetDir.trim()) {
    throw new TypeError('collectRepoFiles requires a non-empty targetDir string');
  }
  const notChecked = Array.isArray(opts.notChecked) ? opts.notChecked : null;
  const extFilter = normalizeExtensions(opts.extensions);
  const maxFiles = Number.isInteger(opts.maxFiles) && opts.maxFiles > 0 ? opts.maxFiles : DEFAULT_MAX_FILES;
  const maxBytes = Number.isInteger(opts.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : DEFAULT_MAX_BYTES;

  const rootReal = fs.realpathSync(path.resolve(targetDir));
  if (!fs.statSync(rootReal).isDirectory()) throw new Error(`Target path is not a directory: ${targetDir}`);

  const files = [];
  const queue = [{ dir: rootReal, ancestors: [] }];
  let truncated = false;
  let notRead = 0; // matching files seen after the cap or the deadline: counted, never read
  const deadline = Number.isFinite(opts.deadlineMs) ? opts.deadlineMs : null;
  let timedOut = false;

  while (queue.length > 0) {
    if (!timedOut && deadline !== null && Date.now() > deadline) { timedOut = true; truncated = true; }
    if (timedOut) break;
    const { dir, ancestors } = queue.shift();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      if (notChecked) notChecked.push({ path: ancestors.join('/') || '.', reason: `readdir failed: ${err.code || err.message}` });
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      const relPath = ancestors.length > 0 ? `${ancestors.join('/')}/${ent.name}` : ent.name;
      if (ent.isSymbolicLink()) {
        if (notChecked) notChecked.push({ path: relPath, reason: 'symlink refused' });
        continue;
      }
      if (ent.isDirectory()) {
        if (!isExcludedDirAt(ancestors, ent.name)) queue.push({ dir: full, ancestors: [...ancestors, ent.name] });
        continue;
      }
      if (!ent.isFile()) continue;
      const ext = path.extname(ent.name).toLowerCase();
      if (extFilter && !extFilter.has(ext)) continue;
      if (truncated || files.length >= maxFiles) { truncated = true; notRead += 1; continue; }
      const content = readRegularFileBounded(full, relPath, rootReal, maxBytes, notChecked);
      if (content === null) continue;
      const entry = { relPath, ext, illustration: isIllustrationPath(relPath) };
      // lazy: the walk validated the file (size, containment) and dropped the text; `content` re-reads it on access
      // with the same checks, so a caller holds one file at a time. Unreadable on re-read is null.
      if (opts.lazy === true) files.push(Object.defineProperty(entry, 'content', { enumerable: true, get: () => readRegularFileBounded(full, relPath, rootReal, maxBytes, null) }));
      else files.push({ ...entry, content });
    }
  }

  if (opts.stats && typeof opts.stats === 'object') Object.assign(opts.stats, { read: files.length, notRead, truncated, timedOut });
  if (truncated && notChecked) {
    const why = timedOut ? `time budget exhausted after ${files.length} files read; the rest of the tree was not walked` : `file limit reached (${maxFiles} files read, ${notRead} more matching files not read)`;
    notChecked.push({ path: '.', reason: why });
  }
  return files;
}

function validateSarifReport(sarifDoc) {
  const parsed = typeof sarifDoc === 'string' ? JSON.parse(sarifDoc) : sarifDoc;
  const res = validateSarif210(parsed);
  return { ok: res.ok, valid: res.ok, errors: res.errors };
}

function renderReports(canonicalReport, formats = ['json'], options = {}) {
  const isBag = formats && typeof formats === 'object' && !Array.isArray(formats);
  const effectiveFormats = normalizeFormatList(isBag ? (formats.formats || formats.format) : formats);
  const audience = normalizeAudience(isBag ? formats.audience : options.audience);
  const rendered = {};
  for (const fmt of effectiveFormats) {
    const out = renderSingleReport(canonicalReport, { format: fmt, audience });
    if (fmt === 'sarif') {
      const check = validateSarifReport(out);
      if (!check.valid) throw new Error(`Rendered SARIF 2.1.0 failed schema validation: ${check.errors.join('; ')}`);
    }
    rendered[fmt] = out;
  }
  return rendered;
}

function toAttestationSummary(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new TypeError('Attestation payload must be a report or statement object');
  }
  if ('_type' in payload || Array.isArray(payload.results)) return payload;

  const rawVerdict = String(payload.verdict || 'NOT CHECKED').toUpperCase().trim();
  const findings = Array.isArray(payload.findings) ? payload.findings : [];
  // Canonical reports carry the ledger-decided effect (bin/gatetest-audit.js, sovereign gate); a bare
  // severity or standing label on a raw payload is not a blocking decision.
  const isBlock = (f) => Boolean(f && f.decision && f.decision.effect === 'block');
  const blockingCount = findings.filter(isBlock).length;
  const normalizedVerdict = rawVerdict === 'BLOCKED' || blockingCount > 0
    ? 'BLOCKED'
    : (rawVerdict === 'NOT CHECKED' || rawVerdict === 'NOT_CHECKED'
      ? 'NOT_CHECKED'
      : (rawVerdict === 'PASSED' || rawVerdict === 'ADVISORY' ? 'PASSED' : 'NOT_CHECKED'));

  const grouped = new Map();
  for (const f of findings) {
    if (!f || typeof f !== 'object') continue;
    const mod = String(f.prover || payload.packId || 'pack-audit');
    if (!grouped.has(mod)) grouped.set(mod, []);
    grouped.get(mod).push({
      name: String(f.ruleId || f.rule || 'policy-check'),
      passed: false,
      severity: isBlock(f) ? 'error' : 'warning',
      file: String(f.file || 'unknown'),
      line: Number(f.line) || 1,
      message: String(f.message || ''),
    });
  }
  return {
    gateStatus: normalizedVerdict,
    passed: normalizedVerdict === 'PASSED',
    nothingChecked: normalizedVerdict === 'NOT_CHECKED',
    blockingFailures: blockingCount,
    standing: { enforced: true },
    results: [...grouped.entries()].map(([mod, checks]) => ({ module: mod, name: mod, checks })),
  };
}

function createAttestation(payload, privateKeyPem, opts = {}) {
  const input = toAttestationSummary(payload);
  const statement = '_type' in input
    ? input
    : buildMergeAttestation(input, {
      projectRoot: opts.projectRoot || (payload && payload.summary && payload.summary.dir) || undefined,
      repo: opts.repo || (payload && payload.packId) || undefined,
      commitSha: opts.commitSha || undefined,
      branch: opts.branch || undefined,
      airgap: true,
      aibom: opts.aibom || undefined,
      sbom: opts.sbom || undefined,
    });
  return createMergeAttestation(statement, privateKeyPem);
}

function loadOptionalCoreDetailed(name) {
  const engine = typeof name === 'string' ? name : String(name);
  if (typeof name !== 'string' || !OPTIONAL_CORE_MODULES.has(name)) {
    return { status: 'REFUSED', module: null, engine, reason: 'engine is not in the optional-core allow-list' };
  }
  if (isBundledDist(__dirname) && hasStaticCoreLoader(name)) {
    try {
      return { status: 'LOADED', module: loadStaticCore(name), engine, reason: null };
    } catch (err) {
      return {
        status: 'NOT CHECKED',
        module: null,
        engine,
        reason: `engine failed to load: ${err && err.message ? err.message : String(err)}`,
      };
    }
  }
  let resolved;
  try {
    resolved = require.resolve(path.join(__dirname, `${name}.js`));
  } catch (err) {
    const reason = err && err.code === 'MODULE_NOT_FOUND'
      ? 'engine file is missing from this build'
      : `engine could not be resolved: ${err && err.message ? err.message : String(err)}`;
    return { status: 'NOT CHECKED', module: null, engine, reason };
  }
  try {
    return { status: 'LOADED', module: require(resolved), engine, reason: null };
  } catch (err) {
    return {
      status: 'NOT CHECKED',
      module: null,
      engine,
      reason: `engine failed to load: ${err && err.message ? err.message : String(err)}`,
    };
  }
}

// Every caller (packs, sovereign-extended-cli) treats null as "engine unavailable" and reports
// NOT CHECKED; a throwing engine therefore degrades to the same result instead of crashing the
// pack run. Callers wanting the reason use loadOptionalCoreDetailed.
function loadOptionalCore(name) {
  return loadOptionalCoreDetailed(name).module;
}

function createCoreContext(options = {}) {
  const d = options && typeof options === 'object' ? options : {};
  const maxFiles = Number.isInteger(d.maxFiles) && d.maxFiles > 0 ? d.maxFiles : DEFAULT_MAX_FILES;
  const maxBytes = Number.isInteger(d.maxBytes) && d.maxBytes > 0 ? d.maxBytes : DEFAULT_MAX_BYTES;
  return Object.freeze({
    collectRepoFiles: (targetDir, opts = {}) => collectRepoFiles(targetDir, { maxFiles, maxBytes, ...opts }),
    runSovereignGate: (targetDir, opts = {}) => (targetDir && typeof targetDir === 'object'
      ? executeSovereignGate(targetDir)
      : executeSovereignGate({ ...opts, dir: targetDir })),
    analyzePhpSource: (source, filePath = 'input.php', astCtx = {}) => analyzePhpWordPress(source, filePath, astCtx),
    // Plugin-wide authorization facts for the PHP prover: nonce flags set in one file and read via `global` in
    // another, capability-checking permission callbacks defined in a base class, and per-file ship scope.
    // Returns (relPath) => options for analyzePhpSource.
    phpAstContext: (dir, files) => {
      const auth = collectPluginAuthContext((function* sources() { for (const f of files) yield f.content; }()));
      const scope = typeof dir === 'string' && dir ? createShipScopeForDir(dir) : null;
      return (relPath) => ({ ...auth, notShipped: Boolean(scope && scope.isNotShipped(relPath)) });
    },
    analyzePythonSource: (source, filePath = 'input.py') => analyzePythonSecurity(source, filePath),
    analyzeJsCfgTaint: (source, filePath = 'input.js') => analyzeJsTaint(source, filePath),
    generateAibom: (targetDir, opts = {}) => buildAibom(targetDir, opts),
    evaluateInvariants: (targetDir, policy, opts = {}) => evaluateInvariantPack(policy, targetDir, opts),
    renderReport: (canonicalReport, formats = ['json'], opts = {}) => renderReports(canonicalReport, formats, opts),
    buildRollup,
    excludeSoc2,
    validateSarifReport,
    createAttestation: (payload, privateKeyPem, opts = {}) => createAttestation(payload, privateKeyPem, {
      projectRoot: d.projectRoot, repo: d.repo, commitSha: d.commitSha, branch: d.branch, ...opts,
    }),
    verifyAttestation: (envelope, publicKeyPem, expected = {}) => verifyMergeAttestation(envelope, publicKeyPem, expected),
    loadOptionalCore,
    loadOptionalCoreDetailed,
  });
}

module.exports = {
  OPTIONAL_CORE_MODULES,
  SUPPORTED_FORMATS,
  createCoreContext,
  collectRepoFiles,
  validateSarifReport,
  normalizeAudience,
  normalizeFormatList,
  loadOptionalCore,
  loadOptionalCoreDetailed,
};
