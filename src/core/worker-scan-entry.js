'use strict';

/**
 * `worker_threads` Scanner Worker Entrypoint (`worker-scan-entry.js`).
 *
 * Receives batches of `{ rel, absPath, kind, cacheKey }` jobs from `parentPort`,
 * reads each file atomically (`O_RDONLY | O_NOFOLLOW` + byte cap), runs
 * GateTest's deterministic AST/CFG provers (`cfg-taint`, `ast-php`,
 * `ast-python`, `ast-sql-ddl`, `ast-bash`, `sovereign-ci-templates`), and posts
 * findings, `notChecked` records, and per-file parse timing back to the parent.
 */

const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { parentPort } = require('node:worker_threads');

const { analyzeJsTaint } = require('./cfg-taint');
const { analyzePhpWordPress } = require('./ast-php');
const { analyzePythonSecurity } = require('./ast-python');
const { parseSqlDdlAst } = require('./ast-sql-ddl');
const { parseBashScript } = require('./ast-bash');
const { auditSovereignTemplateContent } = require('./sovereign-ci-templates');

const DEFAULT_MAX_BYTES = 1024 * 1024;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;

function isSovereignCiWorkflow(relPosix, source) {
  const base = path.basename(relPosix).toLowerCase();
  if (base.includes('gatetest') || base.includes('sovereign')) return true;
  return /\b(?:gatetest-sovereign|GATETEST_AIRGAP|GATETEST_ENFORCE_STANDING|GATETEST_FAIL_CLOSED|gatetest\s+--sovereign)\b/.test(source);
}

function detectUnsafeSqlDdl(sql) {
  const ast = parseSqlDdlAst(sql);
  const hits = [];
  for (const node of ast.nodes) {
    if (node.type === 'AddColumn' && node.missingDefault) {
      hits.push({ rule: 'sql:add-notnull-no-default', line: node.line });
    } else if (node.type === 'CreateIndex' && (!node.concurrently || node.inTransaction)) {
      hits.push({ rule: 'sql:index-lock', line: node.line });
    } else if (node.type === 'AddConstraint' && node.validatesExistingRows) {
      hits.push({ rule: 'sql:constraint-lock', line: node.line });
    } else if ((node.type === 'Delete' || node.type === 'Update') && !node.hasWhere) {
      hits.push({ rule: 'sql:unscoped-mutation', line: node.line });
    } else if (node.type === 'DropTable' && !ast.rebuiltTables.has(String(node.table || '').toLowerCase())) {
      hits.push({ rule: 'sql:drop-table', line: node.line });
    }
  }
  return hits;
}

function readSourceAtomic(absPath, rel, maxBytes) {
  let fd;
  try {
    fd = fs.openSync(absPath, fs.constants.O_RDONLY | O_NOFOLLOW);
  } catch (err) {
    const code = (err && err.code) || 'ERR_OPEN';
    const reason = code === 'ELOOP' ? 'symlink rejected (O_NOFOLLOW)' : `open failed: ${code}`;
    return { ok: false, notChecked: { path: rel, reason } };
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { ok: false, notChecked: { path: rel, reason: 'target is not a regular file' } };
    if (stat.size > maxBytes) {
      return { ok: false, notChecked: { path: rel, reason: `exceeds ${maxBytes} byte scan cap (${stat.size} bytes)` } };
    }
    return { ok: true, content: fs.readFileSync(fd, 'utf8') };
  } catch (err) {
    return { ok: false, notChecked: { path: rel, reason: `read failed: ${err.code || err.message}` } };
  } finally {
    try { fs.closeSync(fd); } catch (closeErr) { void closeErr; }
  }
}

function analyzeSourceByKind(rel, kind, source, notChecked) {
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
  return [];
}

function scanSingleJob(job, maxBytes = DEFAULT_MAX_BYTES) {
  const start = performance.now();
  const notChecked = [];
  const readRes = readSourceAtomic(job.absPath, job.rel, maxBytes);
  if (!readRes.ok) {
    return { rel: job.rel, cacheKey: job.cacheKey || null, findings: [], notChecked: [readRes.notChecked], parseMs: performance.now() - start };
  }
  let findings = [];
  try {
    findings = analyzeSourceByKind(job.rel, job.kind, readRes.content, notChecked);
  } catch (err) {
    notChecked.push({ path: job.rel, reason: `prover error: ${err.message}` });
  }
  return { rel: job.rel, cacheKey: job.cacheKey || null, findings, notChecked, parseMs: performance.now() - start };
}

if (parentPort) {
  parentPort.on('message', (msg) => {
    if (!msg || !Array.isArray(msg.jobs)) return;
    const maxBytes = Number.isFinite(msg.maxBytes) && msg.maxBytes > 0 ? msg.maxBytes : DEFAULT_MAX_BYTES;
    const results = msg.jobs.map((job) => scanSingleJob(job, maxBytes));
    parentPort.postMessage({ batchId: msg.batchId, results });
  });
}

module.exports = { analyzeSourceByKind, isSovereignCiWorkflow, readSourceAtomic, scanSingleJob };
