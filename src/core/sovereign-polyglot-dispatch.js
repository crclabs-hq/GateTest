'use strict';

/**
 * Sovereign 10-Language + IaC Polyglot Security Dispatcher.
 *
 * Deterministic, zero-egress dispatch layer delegating strictly to GateTest's
 * 10 canonical core AST/CFG/IaC provers, normalizing findings into a unified
 * canonical shape, enforcing O_NOFOLLOW + realpath root containment, and
 * upholding four-state honesty (`PASSED` | `BLOCKED` | `ADVISORY` | `NOT CHECKED`).
 */

const fs = require('node:fs');
const path = require('node:path');

const { isExcludedDirAt } = require('./walk-excludes');
const { analyzeJsTaint } = require('./cfg-taint');
const { analyzePhpWordPress } = require('./ast-php');
const { analyzePythonSecurity } = require('./ast-python');
const { analyzeGoSource } = require('./go-ast-prover');
const { scanRustSource } = require('./rust-ast-prover');
const { scanJavaSource } = require('./java-ast-prover');
const { scanCSharpSource } = require('./csharp-ast-prover');
const { scanTerraformSource, buildTerraformDirectoryContexts } = require('./terraform-iac-prover');
const { scanK8sManifest, scanDockerfile } = require('./k8s-iac-prover');
const { scanSqlSource } = require('./sql-migration-prover');

const DEFAULT_MAX_FILES = 2000;
const DEFAULT_MAX_FILE_BYTES = 1024 * 1024;
const DEFAULT_MAX_DEPTH = 25;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;

const SUPPORTED_LANGUAGES = Object.freeze([
  'javascript', 'php', 'python', 'go', 'rust', 'java', 'csharp',
  'terraform', 'k8s', 'dockerfile', 'sql',
]);

const LANGUAGE_ID_ALIASES = Object.freeze({
  javascript: 'javascript', typescript: 'javascript', javascriptreact: 'javascript',
  typescriptreact: 'javascript', js: 'javascript', ts: 'javascript',
  jsx: 'javascript', tsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
  php: 'php', wordpress: 'php',
  python: 'python', py: 'python',
  go: 'go', golang: 'go',
  rust: 'rust', rs: 'rust',
  java: 'java',
  csharp: 'csharp', 'c#': 'csharp', cs: 'csharp',
  terraform: 'terraform', hcl: 'terraform', tf: 'terraform',
  k8s: 'k8s', kubernetes: 'k8s', yaml: 'k8s', yml: 'k8s',
  dockercompose: 'k8s', 'docker-compose': 'k8s',
  dockerfile: 'dockerfile', docker: 'dockerfile',
  sql: 'sql', postgres: 'sql', postgresql: 'sql', mysql: 'sql', plsql: 'sql',
});

const EXT_TO_LANGUAGE = Object.freeze({
  '.js': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript', '.jsx': 'javascript',
  '.ts': 'javascript', '.tsx': 'javascript', '.mts': 'javascript', '.cts': 'javascript',
  '.php': 'php', '.phtml': 'php',
  '.py': 'python', '.pyw': 'python',
  '.go': 'go', '.rs': 'rust', '.java': 'java', '.cs': 'csharp',
  '.tf': 'terraform', '.tfvars': 'terraform', '.hcl': 'terraform', '.yaml': 'k8s', '.yml': 'k8s', '.sql': 'sql',
});

const PROVER_BY_LANGUAGE = Object.freeze({
  javascript: 'cfg-taint', php: 'ast-php', python: 'ast-python',
  go: 'go-ast-prover', rust: 'rust-ast-prover', java: 'java-ast-prover',
  csharp: 'csharp-ast-prover', terraform: 'terraform-iac-prover',
  k8s: 'k8s-iac-prover', dockerfile: 'k8s-iac-prover', sql: 'sql-migration-prover',
});

const DEFAULT_EXT_BY_LANG = Object.freeze({
  javascript: '.js', php: '.php', python: '.py', go: '.go', rust: '.rs',
  java: '.java', csharp: '.cs', terraform: '.tf', k8s: '.yaml', dockerfile: '', sql: '.sql',
});

const cmpCodepoint = (a, b) => {
  const sa = String(a || '');
  const sb = String(b || '');
  return sa < sb ? -1 : (sa > sb ? 1 : 0);
};

const toPosixPath = (p) => String(p || '').replace(/\\/g, '/');

function isDockerfileBaseName(lowerBase) {
  return lowerBase === 'dockerfile'
    || lowerBase.startsWith('dockerfile.')
    || lowerBase.endsWith('.dockerfile');
}

function detectPolyglotLanguage(filePath, languageId) {
  if (typeof languageId === 'string' && languageId.trim()) {
    const key = languageId.trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(LANGUAGE_ID_ALIASES, key)) return LANGUAGE_ID_ALIASES[key];
  }
  if (typeof filePath !== 'string' || !filePath.trim()) return null;
  const base = path.posix.basename(toPosixPath(filePath.trim())).toLowerCase();
  if (!base) return null;
  if (isDockerfileBaseName(base)) return 'dockerfile';
  if (base.endsWith('.tf.json')) return 'terraform';
  const ext = path.posix.extname(base);
  return Object.prototype.hasOwnProperty.call(EXT_TO_LANGUAGE, ext) ? EXT_TO_LANGUAGE[ext] : null;
}

function normalizeSeverity(rawSeverity, rawStanding) {
  const s = String(rawSeverity || '').trim().toLowerCase();
  if (s === 'error' || s === 'critical' || s === 'high') return 'error';
  if (s === 'warning' || s === 'warn' || s === 'medium') return 'warning';
  if (s === 'info' || s === 'low') return 'info';
  return String(rawStanding || '').toUpperCase() === 'ADVISORY' ? 'warning' : 'error';
}

function normalizeStanding(raw, severity) {
  const explicit = String(raw.standing || raw.verdict || raw.status || '').trim().toUpperCase();
  if (explicit === 'BLOCKED' || explicit === 'ADVISORY') return explicit;
  return severity === 'error' ? 'BLOCKED' : 'ADVISORY';
}

function normalizeFinding(raw, prover, language, file) {
  const ruleId = String(raw.ruleId || raw.rule || (raw.sink ? `taint:${raw.sink}` : `${prover}:finding`));
  const severity = normalizeSeverity(raw.severity, raw.standing || raw.verdict || raw.status);
  const standing = normalizeStanding(raw, severity);
  const line = Number.isInteger(raw.line) && raw.line > 0 ? raw.line : 1;
  const fallbackMsg = raw.sink
    ? `Untrusted input (${raw.source || 'untrusted source'}) flows to ${raw.sink} sink`
    : (raw.title || `Security finding reported by ${prover}`);
  const message = String(raw.message || fallbackMsg);
  const defaultHint = prover === 'cfg-taint'
    ? 'Sanitize, validate, or parameterize untrusted input before reaching sensitive sinks.'
    : '';
  const suggestion = String(raw.suggestion || raw.remediation || defaultHint);
  return { ruleId, prover, language, file, line, severity, standing, message, suggestion };
}

function sortFindings(findings) {
  return findings.sort((a, b) => cmpCodepoint(a.file, b.file)
    || (a.line - b.line)
    || cmpCodepoint(a.ruleId, b.ruleId)
    || cmpCodepoint(a.message, b.message));
}

function summarizeVerdict(findings) {
  let blocking = 0;
  let advisory = 0;
  for (const f of findings) {
    if (f.standing === 'BLOCKED') blocking += 1;
    else if (f.standing === 'ADVISORY') advisory += 1;
  }
  const verdict = blocking > 0 ? 'BLOCKED' : (advisory > 0 ? 'ADVISORY' : 'PASSED');
  return { verdict, blocking, advisory };
}

function makeNotCheckedSource(file, language, prover, reason) {
  return {
    verdict: 'NOT CHECKED', status: 'NOT CHECKED', ok: false,
    language, prover, file, findings: [],
    summary: { findingCount: 0, blocking: 0, advisory: 0 }, reason,
  };
}

function resolveEffectivePath(filePath, language, languageId) {
  const raw = typeof filePath === 'string' && filePath.trim() ? toPosixPath(filePath.trim()) : '';
  if (raw) {
    if (language === 'javascript' && !path.posix.extname(raw)) {
      const lid = String(languageId || '').trim().toLowerCase();
      if (lid === 'typescript' || lid === 'ts') return `${raw}.ts`;
      if (lid === 'typescriptreact' || lid === 'tsx') return `${raw}.tsx`;
      return `${raw}.js`;
    }
    return raw;
  }
  return language === 'dockerfile' ? 'Dockerfile' : `inline${DEFAULT_EXT_BY_LANG[language] || ''}`;
}

function runProverForLanguage(language, source, file, opts) {
  if (language === 'javascript') {
    const res = analyzeJsTaint(source, file, { parseIndex: opts.parseIndex, ts: opts.ts });
    if (res.status !== 'analyzed') {
      return { ok: false, reason: `JS/TS AST parse ${res.status}: ${res.error || 'unavailable'}` };
    }
    return { ok: true, findings: res.findings || [] };
  }
  if (language === 'php') return { ok: true, findings: analyzePhpWordPress(source, file).findings || [] };
  if (language === 'python') return { ok: true, findings: analyzePythonSecurity(source, file).findings || [] };
  if (language === 'go') {
    const res = analyzeGoSource(source, file);
    return { ok: true, findings: res.findings || [], notChecked: res.notChecked || [] };
  }
  if (language === 'rust') return { ok: true, findings: scanRustSource(source, file).findings || [] };
  if (language === 'java') return { ok: true, findings: scanJavaSource(source, file).findings || [] };
  if (language === 'csharp') return { ok: true, findings: scanCSharpSource(source, file).findings || [] };
  const standingOpts = opts && (opts.ledger || opts.ledgerPath) ? { ledger: opts.ledger, ledgerPath: opts.ledgerPath } : {};
  if (language === 'terraform') {
    return {
      ok: true,
      findings: scanTerraformSource(source, file, {
        ...standingOpts, ast: opts.terraformAst, directoryContext: opts.terraformDirectoryContext,
      }).findings || [],
    };
  }
  if (language === 'k8s') return { ok: true, findings: scanK8sManifest(source, file, standingOpts).findings || [] };
  if (language === 'dockerfile') return { ok: true, findings: scanDockerfile(source, file, standingOpts).findings || [] };
  if (language === 'sql') return { ok: true, findings: scanSqlSource(source, file).findings || [] };
  return { ok: false, reason: `No canonical prover registered for language "${language}"` };
}

function analyzePolyglotSource(source, filePath, opts = {}) {
  const safeFile = typeof filePath === 'string' && filePath.trim() ? toPosixPath(filePath.trim()) : '<inline>';
  if (typeof source !== 'string') return makeNotCheckedSource(safeFile, null, null, 'source must be a string');
  const language = detectPolyglotLanguage(filePath, opts.languageId);
  if (!language) return makeNotCheckedSource(safeFile, null, null, 'unsupported language or file extension');
  const prover = PROVER_BY_LANGUAGE[language];
  const effectivePath = resolveEffectivePath(filePath, language, opts.languageId);

  let rawResult;
  try {
    rawResult = runProverForLanguage(language, source, effectivePath, opts);
  } catch (err) {
    return makeNotCheckedSource(safeFile, language, prover, `prover error: ${(err && err.message) || String(err)}`);
  }
  if (!rawResult.ok) return makeNotCheckedSource(safeFile, language, prover, rawResult.reason);
  // A prover that cut part of the file and found nothing has not passed it.
  const notChecked = rawResult.notChecked || [];
  if (notChecked.length > 0 && rawResult.findings.length === 0) return { ...makeNotCheckedSource(safeFile, language, prover, notChecked.join('; ')), notChecked };

  const findings = sortFindings(rawResult.findings.map((f) => normalizeFinding(f, prover, language, safeFile)));
  const { verdict, blocking, advisory } = summarizeVerdict(findings);
  return {
    verdict, status: verdict, ok: verdict === 'PASSED',
    language, prover, file: safeFile, findings,
    summary: { findingCount: findings.length, blocking, advisory }, reason: null, notChecked,
  };
}

function isContainedPath(rootReal, candidateReal) {
  if (candidateReal === rootReal) return true;
  const rel = path.relative(rootReal, candidateReal);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function readRegularFileNoFollow(absPath, rootReal, maxFileBytes, relPath, notChecked) {
  let fd;
  try {
    fd = fs.openSync(absPath, fs.constants.O_RDONLY | O_NOFOLLOW);
  } catch (err) {
    const code = (err && err.code) || 'ERR_OPEN';
    return { ok: false, reason: code === 'ELOOP' ? 'symlink rejected (O_NOFOLLOW)' : `open failed: ${code}` };
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { ok: false, reason: 'target is not a regular file' };
    if (stat.size > maxFileBytes) return { ok: false, reason: `exceeds ${maxFileBytes} byte cap (${stat.size} bytes)` };
    if (!isContainedPath(rootReal, fs.realpathSync(absPath))) return { ok: false, reason: 'path escapes scan root' };
    return { ok: true, content: fs.readFileSync(fd, 'utf8') };
  } catch (err) {
    return { ok: false, reason: `read failed: ${(err && err.code) || 'ERR_READ'}` };
  } finally {
    try {
      fs.closeSync(fd);
    } catch (closeErr) {
      notChecked.push({ file: relPath, reason: `close failed: ${(closeErr && closeErr.code) || 'ERR_CLOSE'}` });
    }
  }
}

function initByLanguage() {
  const map = {};
  for (const lang of SUPPORTED_LANGUAGES) map[lang] = { filesScanned: 0, findings: 0, blocking: 0, advisory: 0 };
  return map;
}

function classifySymlinkReason(fullPath, rootReal) {
  try {
    return isContainedPath(rootReal, fs.realpathSync(fullPath))
      ? 'symlink rejected (O_NOFOLLOW)'
      : 'symlink escapes scan root';
  } catch (err) {
    return `symlink rejected (${(err && err.code) || 'ERR_SYMLINK'})`;
  }
}

function makeNotCheckedDirectory(rootDir, reason, notChecked, byLanguage) {
  return {
    verdict: 'NOT CHECKED', status: 'NOT CHECKED', ok: false,
    rootDir, scannedFiles: [], notChecked, findings: [], byLanguage,
    summary: { filesScanned: 0, filesSkipped: notChecked.length, findingCount: 0, blocking: 0, advisory: 0 },
    reason,
  };
}

function scanPolyglotDirectory(targetDir, opts = {}) {
  const maxFiles = Number.isInteger(opts.maxFiles) && opts.maxFiles > 0 ? opts.maxFiles : DEFAULT_MAX_FILES;
  const maxFileBytes = Number.isInteger(opts.maxFileBytes) && opts.maxFileBytes > 0 ? opts.maxFileBytes : DEFAULT_MAX_FILE_BYTES;
  const maxDepth = Number.isInteger(opts.maxDepth) && opts.maxDepth >= 0 ? opts.maxDepth : DEFAULT_MAX_DEPTH;
  const allowedLangs = Array.isArray(opts.languages) && opts.languages.length > 0
    ? new Set(opts.languages.map((l) => detectPolyglotLanguage('', l)).filter(Boolean))
    : null;
  const byLanguage = initByLanguage();

  if (typeof targetDir !== 'string' || !targetDir.trim()) {
    return makeNotCheckedDirectory(null, 'targetDir must be a non-empty string', [], byLanguage);
  }
  let canonicalRoot;
  try {
    canonicalRoot = fs.realpathSync(targetDir);
    if (!fs.statSync(canonicalRoot).isDirectory()) {
      return makeNotCheckedDirectory(canonicalRoot, 'targetDir is not a directory', [], byLanguage);
    }
  } catch (err) {
    return makeNotCheckedDirectory(null, `cannot resolve targetDir: ${(err && err.code) || 'ERR_ROOT'}`, [], byLanguage);
  }

  const scannedFiles = [];
  const notChecked = [];
  const findings = [];
  const visitedDirs = new Set([canonicalRoot]);
  const pendingFiles = [];

  const walk = (dirPath, ancestors, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch (err) {
      const relDir = toPosixPath(path.relative(canonicalRoot, dirPath)) || '.';
      notChecked.push({ file: relDir, reason: `readdir failed: ${(err && err.code) || 'ERR_READDIR'}` });
      return;
    }
    entries.sort((a, b) => cmpCodepoint(a.name, b.name));

    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);
      const relPath = toPosixPath(path.relative(canonicalRoot, fullPath));
      if (entry.isSymbolicLink()) {
        notChecked.push({ file: relPath, reason: classifySymlinkReason(fullPath, canonicalRoot) });
        continue;
      }
      if (entry.isDirectory()) {
        if (isExcludedDirAt(ancestors, entry.name)) continue;
        if (depth >= maxDepth) { notChecked.push({ file: relPath, reason: `exceeds maxDepth cap (${maxDepth})` }); continue; }
        let dirReal;
        try { dirReal = fs.realpathSync(fullPath); } catch (err) {
          notChecked.push({ file: relPath, reason: `realpath failed: ${(err && err.code) || 'ERR_REALPATH'}` }); continue;
        }
        if (!isContainedPath(canonicalRoot, dirReal)) {
          notChecked.push({ file: relPath, reason: 'directory escapes scan root' }); continue;
        }
        if (!visitedDirs.has(dirReal)) { visitedDirs.add(dirReal); walk(dirReal, [...ancestors, entry.name], depth + 1); }
        continue;
      }
      if (!entry.isFile()) continue;

      const lang = detectPolyglotLanguage(relPath);
      if (!lang || (allowedLangs && !allowedLangs.has(lang))) continue;
      if (pendingFiles.length >= maxFiles) { notChecked.push({ file: relPath, reason: `exceeds maxFiles cap (${maxFiles})` }); continue; }
      const readRes = readRegularFileNoFollow(fullPath, canonicalRoot, maxFileBytes, relPath, notChecked);
      if (!readRes.ok) { notChecked.push({ file: relPath, reason: readRes.reason }); continue; }
      pendingFiles.push({ relPath, lang, content: readRes.content });
    }
  };

  walk(canonicalRoot, [], 0);
  const tfPending = pendingFiles.filter((f) => f.lang === 'terraform');
  const tfCtx = tfPending.length > 0 ? buildTerraformDirectoryContexts(tfPending) : null;
  for (const item of pendingFiles) {
    const fileRes = analyzePolyglotSource(item.content, item.relPath, {
      languageId: item.lang, parseIndex: opts.parseIndex, ts: opts.ts,
      ledger: opts.ledger, ledgerPath: opts.ledgerPath,
      terraformAst: tfCtx ? tfCtx.parsedByPath.get(item.relPath) : undefined,
      terraformDirectoryContext: tfCtx ? tfCtx.contextsByDir.get(path.posix.dirname(item.relPath)) : undefined,
    });
    if (fileRes.verdict === 'NOT CHECKED') {
      notChecked.push({ file: item.relPath, reason: fileRes.reason || 'prover returned NOT CHECKED' }); continue;
    }
    for (const reason of fileRes.notChecked || []) notChecked.push({ file: item.relPath, reason });
    scannedFiles.push(item.relPath);
    const bucket = byLanguage[item.lang];
    bucket.filesScanned += 1;
    bucket.findings += fileRes.findings.length;
    bucket.blocking += fileRes.summary.blocking;
    bucket.advisory += fileRes.summary.advisory;
    findings.push(...fileRes.findings);
  }
  scannedFiles.sort(cmpCodepoint);
  notChecked.sort((a, b) => cmpCodepoint(a.file, b.file) || cmpCodepoint(a.reason, b.reason));
  sortFindings(findings);

  if (scannedFiles.length === 0) {
    const reason = notChecked.length > 0
      ? 'No readable supported files analyzed (all candidates skipped or refused)'
      : 'No supported polyglot files found';
    return makeNotCheckedDirectory(canonicalRoot, reason, notChecked, byLanguage);
  }
  const { verdict, blocking, advisory } = summarizeVerdict(findings);
  return {
    verdict, status: verdict, ok: verdict === 'PASSED', rootDir: canonicalRoot,
    scannedFiles, notChecked, findings, byLanguage,
    summary: { filesScanned: scannedFiles.length, filesSkipped: notChecked.length, findingCount: findings.length, blocking, advisory },
    reason: null,
  };
}

module.exports = {
  SUPPORTED_LANGUAGES,
  detectPolyglotLanguage,
  analyzePolyglotSource,
  scanPolyglotDirectory,
};
