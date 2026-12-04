'use strict';

/**
 * Sovereign Turnkey Zero-Egress Merge-Gate Runner (`sovereign-gate.js`).
 *
 * Walks a repository deterministically (skipping `WALK_EXCLUDES`, enforcing
 * `realpath` containment, recording unreadable/oversized/escaped files in
 * `notChecked`), runs offline AST/CFG provers + optional custom invariants,
 * evaluates every finding through `evaluateSovereignPolicyDecision()`, and
 * emits CycloneDX 1.6 AIBOM, SARIF 2.1.0, and Ed25519 DSSE merge attestations.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { isExcludedDir } = require('./walk-excludes');
const { findMigrationDirs, isUnderMigrationDir } = require('./migration-dirs');
const { analyzeJsTaint } = require('./cfg-taint');
const { analyzePhpWordPress } = require('./ast-php');
const { analyzePythonSecurity } = require('./ast-python');
const { parseBashScript } = require('./ast-bash');
const { auditSovereignTemplateContent } = require('./sovereign-ci-templates');
const { calibrateSovereignProvers, detectUnsafeSqlDdl } = require('./sovereign-calibration');
const { evaluateSovereignPolicyDecision } = require('./sovereign-policy');
const { verifyInvariantPack, evaluateInvariantPack } = require('./invariant-sdk');
const { generateAibom, summarizeAibom } = require('./aibom-cyclonedx');
const { buildMergeAttestation, signMergeAttestation } = require('./merge-attestation');
const { buildSovereignSarif } = require('./sovereign-sarif');
const { detectPolyglotLanguage, analyzePolyglotSource } = require('./sovereign-polyglot-dispatch');
const { buildTerraformDirectoryContexts } = require('./terraform-iac-prover');

const JS_TS_EXTS = new Set(['.js', '.cjs', '.mjs', '.ts', '.tsx', '.jsx']);
const BASH_EXTS = new Set(['.sh', '.bash']);
const POLYGLOT_GATE_LANGS = new Set(['go', 'rust', 'java', 'csharp', 'terraform', 'dockerfile', 'k8s']);
const DEFAULT_MAX_FILES = 2000;
const DEFAULT_MAX_BYTES = 1024 * 1024;

let cachedCalibration = null;
const getCachedCalibration = () => (cachedCalibration || (cachedCalibration = calibrateSovereignProvers()));

function writeFileAtomic(filePath, content, mode = 0o644) {
  const abs = path.resolve(filePath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', mode });
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, abs);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch (cleanupErr) { err.cleanupError = cleanupErr.message; }
    throw err;
  }
  return abs;
}

const writeJsonAtomic = (filePath, data) => writeFileAtomic(filePath, `${JSON.stringify(data, null, 2)}\n`, 0o644);

function isContainedPath(rootReal, candidateReal) {
  if (candidateReal === rootReal) return true;
  const prefix = rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`;
  return candidateReal.startsWith(prefix);
}

function classifySupportedFile(relPosix, baseName, fullPath, migrationDirs) {
  const ext = path.extname(baseName).toLowerCase();
  if (JS_TS_EXTS.has(ext)) return 'js';
  if (ext === '.php') return 'php';
  if (ext === '.py') return 'python';
  if (ext === '.sql') return isUnderMigrationDir(fullPath, migrationDirs) ? 'sql' : null;
  if (BASH_EXTS.has(ext)) return 'bash';
  if (baseName === '.gitlab-ci.yml') return 'ci-gitlab';
  if ((ext === '.yml' || ext === '.yaml')
    && (relPosix.startsWith('.github/workflows/') || relPosix.startsWith('.forgejo/workflows/'))) {
    return 'ci-actions';
  }
  const polyLang = detectPolyglotLanguage(relPosix);
  if (polyLang && POLYGLOT_GATE_LANGS.has(polyLang)) return `polyglot:${polyLang}`;
  return null;
}

function isSovereignCiWorkflow(relPosix, source) {
  const base = path.basename(relPosix).toLowerCase();
  if (base.includes('gatetest') || base.includes('sovereign')) return true;
  return /\b(?:gatetest-sovereign|GATETEST_AIRGAP|GATETEST_ENFORCE_STANDING|GATETEST_FAIL_CLOSED|gatetest\s+--sovereign)\b/.test(source);
}

function readBoundedFile(fullPath, relPosix, maxBytes, notChecked) {
  let fd;
  try { fd = fs.openSync(fullPath, 'r'); } catch (err) {
    notChecked.push({ path: relPosix, reason: `open failed: ${err.code || err.message}` });
    return null;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return null;
    if (stat.size > maxBytes) {
      notChecked.push({ path: relPosix, reason: `exceeds ${maxBytes} byte scan cap (${stat.size} bytes)` });
      return null;
    }
    return fs.readFileSync(fd, 'utf8');
  } catch (err) {
    notChecked.push({ path: relPosix, reason: `read failed: ${err.code || err.message}` });
    return null;
  } finally {
    try { fs.closeSync(fd); } catch (closeErr) {
      notChecked.push({ path: relPosix, reason: `close failed: ${closeErr.code || closeErr.message}` });
    }
  }
}

function walkRepoFiles(rootReal, maxFiles, notChecked) {
  const migrationDirs = findMigrationDirs(rootReal);
  const collected = [];
  const visitedDirs = new Set([rootReal]);
  const queue = [rootReal];
  let truncated = false;

  const pushFile = (full, rel, baseName) => {
    const kind = classifySupportedFile(rel, baseName, full, migrationDirs);
    if (!kind) return;
    if (collected.length >= maxFiles) { truncated = true; return; }
    collected.push({ full, rel, kind });
  };

  while (queue.length > 0) {
    const curDir = queue.shift();
    let entries;
    try { entries = fs.readdirSync(curDir, { withFileTypes: true }); } catch (err) {
      notChecked.push({ path: path.relative(rootReal, curDir).split(path.sep).join('/') || '.', reason: `readdir failed: ${err.code || err.message}` });
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const ent of entries) {
      const full = path.join(curDir, ent.name);
      const relPosix = path.relative(rootReal, full).split(path.sep).join('/');
      if (ent.isSymbolicLink()) {
        let targetReal;
        try { targetReal = fs.realpathSync(full); } catch (err) {
          notChecked.push({ path: relPosix, reason: `broken symlink: ${err.code || err.message}` });
          continue;
        }
        if (!isContainedPath(rootReal, targetReal)) {
          notChecked.push({ path: relPosix, reason: 'symlink escapes target directory root' });
          continue;
        }
        let targetStat;
        try { targetStat = fs.statSync(targetReal); } catch (err) {
          notChecked.push({ path: relPosix, reason: `symlink stat failed: ${err.code || err.message}` });
          continue;
        }
        if (targetStat.isDirectory() && !isExcludedDir(ent.name) && !visitedDirs.has(targetReal)) {
          visitedDirs.add(targetReal);
          queue.push(targetReal);
        } else if (targetStat.isFile()) {
          pushFile(targetReal, relPosix, ent.name);
        }
      } else if (ent.isDirectory()) {
        if (!isExcludedDir(ent.name)) { visitedDirs.add(full); queue.push(full); }
      } else if (ent.isFile()) {
        pushFile(full, relPosix, ent.name);
      }
    }
  }

  if (truncated) notChecked.push({ path: '.', reason: `file limit reached (${maxFiles} files scanned)` });
  return collected;
}

function analyzeSingleFile(entry, source, notChecked, tfCtx) {
  const { rel, kind } = entry;
  if (kind === 'js') {
    const res = analyzeJsTaint(source, rel);
    if (res.status !== 'analyzed') {
      notChecked.push({ path: rel, reason: `JS/TS AST parse ${res.status}: ${res.error || 'unavailable'}` });
      return [];
    }
    return res.findings.map((f) => ({
      ruleId: `taint:${f.sink}`, prover: 'cfg-taint', file: rel, line: f.line || 1,
      message: `Untrusted input (${f.source}) flows to ${f.sink} sink`,
      suggestion: 'Sanitize, validate, or parameterize untrusted input before reaching sensitive sinks.',
    }));
  }
  if (kind === 'php') {
    return analyzePhpWordPress(source, rel).findings.map((f) => ({
      ruleId: f.rule, prover: 'ast-php', file: rel, line: f.line || 1,
      message: f.message, suggestion: f.suggestion || null,
    }));
  }
  if (kind === 'python') {
    return analyzePythonSecurity(source, rel).findings.map((f) => ({
      ruleId: f.rule, prover: 'ast-python', file: rel, line: f.line || 1,
      message: f.message, suggestion: f.suggestion || null,
    }));
  }
  if (kind === 'sql') {
    return detectUnsafeSqlDdl(source).map((h) => ({
      ruleId: 'sql:unsafe-migration-lock', detailRule: h.rule, prover: 'ast-sql-ddl', file: rel, line: h.line || 1,
      message: `Unsafe SQL DDL/DML operation detected (${h.rule})`,
      suggestion: 'Use lock-safe migrations (CONCURRENTLY, NOT VALID, scoped WHERE, or explicit table rebuild).',
    }));
  }
  if (kind === 'bash') {
    const ast = parseBashScript(source);
    return [
      ...ast.pipeToShellSinks.map((s) => ({
        ruleId: 'bash-safety:pipe-to-shell', prover: 'ast-bash', file: rel, line: s.line || 1,
        message: `Remote fetch (${s.sourceCommand}) piped directly into shell (${s.sinkCommand})`,
        suggestion: 'Download to a file, verify its cryptographic checksum, and execute explicitly.',
      })),
      ...ast.unquotedExpansions.map((e) => ({
        ruleId: 'bash-safety:unquoted-dangerous-expansion', prover: 'ast-bash', file: rel, line: e.line || 1,
        message: `Unquoted shell variable expansion (${e.raw || e.variable}) in "${e.command}"`,
        suggestion: 'Double-quote shell variable expansions to prevent word splitting and glob injection.',
      })),
    ];
  }
  if (kind === 'ci-actions' || kind === 'ci-gitlab') {
    if (!isSovereignCiWorkflow(rel, source)) return [];
    const dialect = kind === 'ci-gitlab' ? 'gitlab' : 'actions';
    return auditSovereignTemplateContent(source, dialect).violations.map((v) => ({
      ruleId: 'sovereign-ci:hardening-violation', detailRule: v.rule, prover: 'sovereign-ci-templates',
      file: rel, line: v.line || 1, message: v.message,
      suggestion: 'Use SHA-pinned actions, least-privilege permissions, and fail-closed airgap env guards.',
    }));
  }
  if (kind.startsWith('polyglot:')) {
    const langId = kind.slice(9);
    const polyOpts = langId === 'terraform' && tfCtx
      ? {
        languageId: langId,
        terraformAst: tfCtx.parsedByPath.get(rel),
        terraformDirectoryContext: tfCtx.contextsByDir.get(path.posix.dirname(rel)),
      }
      : { languageId: langId };
    const res = analyzePolyglotSource(source, rel, polyOpts);
    if (res.verdict === 'NOT CHECKED') {
      notChecked.push({ path: rel, reason: res.reason || 'polyglot prover unavailable' });
      return [];
    }
    for (const reason of res.notChecked) notChecked.push({ path: rel, reason });
    return res.findings.map((f) => ({
      ruleId: f.ruleId, prover: f.prover, file: rel, line: f.line || 1,
      message: f.message, suggestion: f.suggestion || null,
    }));
  }
  return [];
}

function loadInvariantPack(invariantsPath, invariantsPack, notChecked) {
  if (invariantsPack && typeof invariantsPack === 'object') return invariantsPack;
  if (!invariantsPath) return null;
  try {
    const loaded = require(path.resolve(invariantsPath));
    if (!loaded || typeof loaded !== 'object' || !Array.isArray(loaded.rules)) {
      notChecked.push({ path: invariantsPath, reason: 'invariant pack must export an object with a rules array' });
      return null;
    }
    return loaded;
  } catch (err) {
    notChecked.push({ path: invariantsPath, reason: `failed to load invariant pack: ${err.message}` });
    return null;
  }
}

function buildAttestationResults(findings) {
  const grouped = new Map();
  for (const f of findings) {
    const mod = f.prover || 'sovereign-gate';
    if (!grouped.has(mod)) grouped.set(mod, []);
    grouped.get(mod).push({
      name: f.ruleId, passed: false,
      severity: f.decision.effect === 'block' ? 'error' : 'warning',
      file: f.file, line: f.line, message: f.message,
    });
  }
  return [...grouped.entries()].map(([mod, checks]) => ({ module: mod, name: mod, checks }));
}

function sortFindings(list) {
  return list.sort((a, b) => (
    String(a.file || '').localeCompare(String(b.file || ''))
    || (Number(a.line) || 0) - (Number(b.line) || 0)
    || String(a.ruleId || '').localeCompare(String(b.ruleId || ''))
    || String(a.message || '').localeCompare(String(b.message || ''))
  ));
}

function buildNotCheckedReport(dir, reason) {
  const notChecked = [{ path: String(dir || '.'), reason }];
  return {
    verdict: 'NOT_CHECKED',
    exitCode: 2,
    reason,
    summary: {
      dir: dir ? path.resolve(dir) : null, filesScanned: 0, totalFindings: 0,
      blockingCount: 0, advisoryCount: 0, notCheckedCount: 1, allowVerifiedProvers: false,
    },
    findings: [], blockingFindings: [], advisoryFindings: [],
    notChecked, aibomSummary: null, attestation: null, artifacts: {},
  };
}

/**
 * Execute the turnkey zero-egress Sovereign verification gate on a repository.
 * @param {object} options
 * @returns {object}
 */
function runSovereignGate(options = {}) {
  const {
    dir, invariantsPath, invariantsPack, allowVerifiedProvers = false, keyPem,
    repo, commitSha, branch, aibomOut, attestOut, sarifOut,
    maxFiles = DEFAULT_MAX_FILES, maxBytes = DEFAULT_MAX_BYTES, calibration: customCalibration, ledger,
  } = options;

  if (!dir || typeof dir !== 'string') return buildNotCheckedReport(dir, 'target --dir is required');

  let rootReal;
  try {
    rootReal = fs.realpathSync(path.resolve(dir));
    if (!fs.statSync(rootReal).isDirectory()) return buildNotCheckedReport(dir, `target "${dir}" is not a directory`);
  } catch (err) {
    return buildNotCheckedReport(dir, `cannot access target directory: ${err.code || err.message}`);
  }

  const notChecked = [];
  const rawFindings = [];
  const entries = walkRepoFiles(rootReal, maxFiles, notChecked);
  let filesScanned = 0;

  const loaded = [];
  for (const entry of entries) {
    const source = readBoundedFile(entry.full, entry.rel, maxBytes, notChecked);
    if (source !== null) loaded.push({ entry, source });
  }
  const tfInputs = loaded
    .filter(({ entry }) => entry.kind === 'polyglot:terraform')
    .map(({ entry, source }) => ({ relPath: entry.rel, content: source }));
  const tfCtx = tfInputs.length > 0 ? buildTerraformDirectoryContexts(tfInputs) : null;

  for (const { entry, source } of loaded) {
    // A file counts as scanned only if its prover actually ran on it: an
    // unparsed file adds a notChecked entry and is not "scanned" (Doctrine 1).
    const before = notChecked.length;
    try { rawFindings.push(...analyzeSingleFile(entry, source, notChecked, tfCtx)); } catch (err) {
      notChecked.push({ path: entry.rel, reason: `prover error: ${err.message}` });
    }
    if (notChecked.length === before) filesScanned += 1;
  }

  let customVerification = null;
  const pack = loadInvariantPack(invariantsPath, invariantsPack, notChecked);
  if (pack) {
    customVerification = verifyInvariantPack(pack);
    const invResult = evaluateInvariantPack(pack, rootReal, { maxFiles });
    for (const nc of invResult.notChecked || []) notChecked.push({ path: nc.file || nc.path || '.', reason: nc.reason });
    for (const f of invResult.findings || []) {
      rawFindings.push({
        ruleId: f.ruleId, prover: 'custom-invariants', file: f.file,
        line: f.line || 1, message: f.message, suggestion: f.suggestion || null,
      });
    }
  }

  const calibration = customCalibration || getCachedCalibration();
  const findings = [];
  const blockingFindings = [];
  const advisoryFindings = [];

  for (const raw of rawFindings) {
    const decision = evaluateSovereignPolicyDecision(
      { ruleId: raw.ruleId, module: raw.prover },
      { allowVerifiedProvers, calibration, ledger, customInvariants: customVerification },
    );
    const enriched = {
      ...raw,
      standing: decision.effect === 'block' ? 'blocking' : (decision.effect === 'warn' ? 'advisory' : 'not-checked'),
      severity: decision.effect === 'block' ? 'error' : (decision.effect === 'warn' ? 'warning' : 'note'),
      decision,
    };
    findings.push(enriched);
    if (decision.effect === 'block') blockingFindings.push(enriched);
    else advisoryFindings.push(enriched);
  }

  sortFindings(findings);
  sortFindings(blockingFindings);
  sortFindings(advisoryFindings);

  // Four states: 0 scanned files is never PASSED; unproven findings are ADVISORY (Doctrine 1, 16).
  if (filesScanned === 0 && notChecked.length === 0) {
    notChecked.push({ path: '.', reason: 'No supported source or IaC files scanned in target directory' });
  }
  const verdict = blockingFindings.length > 0
    ? 'BLOCKED'
    : (notChecked.length > 0 || filesScanned === 0 ? 'NOT_CHECKED' : (advisoryFindings.length > 0 ? 'ADVISORY' : 'PASSED'));
  const exitCode = verdict === 'BLOCKED' ? 1 : (verdict === 'NOT_CHECKED' ? 2 : 0);
  const reason = verdict === 'NOT_CHECKED' && notChecked[0] ? notChecked[0].reason : null;

  const aibom = generateAibom(rootReal);
  const aibomSummary = summarizeAibom(aibom);
  const artifacts = {};
  if (aibomOut) artifacts.aibom = writeJsonAtomic(aibomOut, aibom);

  const report = {
    verdict, exitCode, reason,
    summary: {
      dir: rootReal, filesScanned, totalFindings: findings.length,
      blockingCount: blockingFindings.length, advisoryCount: advisoryFindings.length,
      notCheckedCount: notChecked.length, allowVerifiedProvers: Boolean(allowVerifiedProvers),
    },
    findings, blockingFindings, advisoryFindings, notChecked, aibomSummary,
    attestation: null, artifacts,
  };

  const sarif = buildSovereignSarif(report);
  if (sarifOut) artifacts.sarif = writeJsonAtomic(sarifOut, sarif);

  if (keyPem) {
    const runnerSummary = {
      gateStatus: verdict, passed: verdict === 'PASSED', nothingChecked: verdict === 'NOT_CHECKED',
      blockingFailures: blockingFindings.length, standing: { enforced: true },
      results: buildAttestationResults(findings),
    };
    const unsigned = buildMergeAttestation(runnerSummary, {
      projectRoot: rootReal, repo: repo || path.basename(rootReal),
      commitSha: commitSha || undefined, branch: branch || undefined, airgap: true, aibom,
    });
    report.attestation = signMergeAttestation(unsigned, keyPem);
    if (attestOut) artifacts.attestation = writeJsonAtomic(attestOut, report.attestation);
  }

  return report;
}

module.exports = { runSovereignGate, writeFileAtomic };
