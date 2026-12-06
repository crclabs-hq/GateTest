#!/usr/bin/env node
'use strict';

/**
 * Unified CI Self-Scan + Full Scan Runner (GT-1.4).
 * Runs `scripts/lib/first-party-cli.js --suite full ...` ONCE and derives the
 * `quick` self-scan verdict via `src/core/unified-suite-derivation.js` at
 * `BLOCK_THRESHOLD = 0.7`, enforcing both gates with three-state honesty.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { BLOCK_THRESHOLD, isBlockingCheck } = require('../../src/core/confidence');
const { DEFAULT_CONFIG } = require('../../src/core/config');
const { REPORT_FILE_NAMES } = require('../../src/core/report-paths');
const { VERDICT, verifyQuickIsSubsetOfFull, deriveSuiteVerdictFromFull } = require('../../src/core/unified-suite-derivation');

const ROOT = path.resolve(__dirname, '..', '..');
const FIRST_PARTY_CLI = path.join(ROOT, 'scripts', 'lib', 'first-party-cli.js');
const CHECK_ERROR_SUMMARY_RE = /^\d+\s+error\(s\):/i;

// `src/core/secret-history.js` skips `secrets:history` under `--suite quick`.
function isFullOnlyCheckInQuickModule(moduleName, check) {
  if (moduleName !== 'secrets' || !check || typeof check.name !== 'string') return false;
  return check.name === 'secrets:history' || check.name.startsWith('secrets:history:');
}

function collectCrashedModules(report) {
  const crashed = new Set();
  for (const f of Array.isArray(report && report.failures) ? report.failures : []) {
    if (f && f.crashed === true && typeof f.module === 'string') crashed.add(f.module);
  }
  const nc = report && report.summary && Array.isArray(report.summary.notCheckedModules) ? report.summary.notCheckedModules : [];
  for (const m of nc) if (m && typeof m.module === 'string') crashed.add(m.module);
  return crashed;
}

/** Re-evaluate a raw module result at `threshold` via `isBlockingCheck`. */
function projectModuleResultAtThreshold(entry, opts = {}) {
  if (!entry || typeof entry !== 'object') return entry;
  const threshold = typeof opts.threshold === 'number' ? opts.threshold : BLOCK_THRESHOLD;
  const modelVerdictsBlock = opts.modelVerdictsBlock === true;
  const crashedModules = opts.crashedModules instanceof Set ? opts.crashedModules : new Set();
  const targetSuite = opts.targetSuite || 'quick';

  const rawChecks = Array.isArray(entry.checks) ? entry.checks : [];
  const checks = targetSuite === 'quick'
    ? rawChecks.filter((c) => !isFullOnlyCheckInQuickModule(entry.module, c))
    : rawChecks;
  const blockingChecks = checks.filter((c) => isBlockingCheck(c, threshold, modelVerdictsBlock));
  const warningCount = checks.filter((c) => c && !c.passed && !c.suppressed && c.severity === 'warning').length;
  const crashed = entry.crashed === true || (typeof entry.module === 'string' && crashedModules.has(entry.module));
  const nonCheckFailure = entry.status === 'failed' && Boolean(entry.error) && !CHECK_ERROR_SUMMARY_RE.test(String(entry.error));
  const isBlocked = crashed || blockingChecks.length > 0 || nonCheckFailure;

  const projected = { ...entry, checks, crashed, errors: blockingChecks.length, warnings: warningCount, blockingChecks };
  if (isBlocked) {
    projected.status = 'failed';
    projected.passed = false;
  } else if (entry.status === 'skipped') {
    projected.status = 'skipped';
    delete projected.passed;
  } else {
    projected.status = 'passed';
    projected.passed = true;
  }
  return projected;
}

/** Evaluate both the full-scan gate and derived `quick` gate from a report. */
function evaluateUnifiedReport(report, opts = {}) {
  const fullExitCode = Number.isInteger(opts.fullExitCode) ? opts.fullExitCode : 0;
  const targetSuite = opts.targetSuite || 'quick';
  const quickThreshold = typeof opts.quickThreshold === 'number' ? opts.quickThreshold : BLOCK_THRESHOLD;
  const suites = opts.suites || DEFAULT_CONFIG.suites;
  const fullGateStatus = (report && report.gatetest && report.gatetest.gateStatus)
    || (fullExitCode === 0 ? VERDICT.PASSED : VERDICT.BLOCKED);

  if (targetSuite === 'quick') {
    const subset = verifyQuickIsSubsetOfFull(suites);
    if (!subset.isSubset) {
      return {
        exitCode: fullExitCode !== 0 ? fullExitCode : 3,
        fullExitCode,
        fullGateStatus,
        quickThreshold,
        quickVerdict: {
          status: VERDICT.NOT_CHECKED, targetSuite, includedModules: [], missingModules: subset.missingFromFull || [],
          notCheckedModules: [], blockingModules: [], blockingCount: 0, warningCount: 0, derivedFrom: 'full',
        },
        blockingFindings: [],
        error: subset.error || `suites.quick is not a subset of suites.full (missing: ${(subset.missingFromFull || []).join(', ')})`,
      };
    }
  }

  if (!report || typeof report !== 'object' || !Array.isArray(report.results)) {
    return {
      exitCode: fullExitCode !== 0 ? fullExitCode : 3,
      fullExitCode,
      fullGateStatus,
      quickThreshold,
      quickVerdict: deriveSuiteVerdictFromFull(null, { targetSuite, suites }),
      blockingFindings: [],
      error: 'full scan report is missing or has no results array',
    };
  }

  const modelVerdictsBlock = Boolean(report.summary && report.summary.modelVerdictsBlock === true);
  const crashedModules = collectCrashedModules(report);
  const projected = report.results.map((entry) => projectModuleResultAtThreshold(entry, {
    threshold: quickThreshold, modelVerdictsBlock, crashedModules, targetSuite,
  }));
  const quickVerdict = deriveSuiteVerdictFromFull({ results: projected }, { targetSuite, suites });
  const targetSet = new Set(Array.isArray(suites[targetSuite]) ? suites[targetSuite] : []);
  const blockingFindings = [];
  for (const mod of projected) {
    if (!mod || !targetSet.has(mod.module)) continue;
    for (const c of mod.blockingChecks || []) {
      blockingFindings.push({
        module: mod.module, name: c.name || '(unnamed)', file: c.file || null, line: c.line || null,
        confidence: typeof c.confidence === 'number' ? c.confidence : 1, message: c.message || '',
      });
    }
  }

  const exitCode = fullExitCode !== 0 ? fullExitCode
    : quickVerdict.status === VERDICT.BLOCKED ? 1
    : quickVerdict.status !== VERDICT.PASSED ? 3 : 0;
  return { exitCode, fullExitCode, fullGateStatus, quickThreshold, quickVerdict, blockingFindings, error: null };
}

function formatSummary(ev) {
  const q = ev.quickVerdict;
  const lines = [
    '', '==========================================================',
    '  UNIFIED SELF-SCAN SUMMARY (GT-1.4: 1 full scan -> 2 gates)',
    '==========================================================',
    `  full-scan verdict : ${ev.fullGateStatus} (CLI exit ${ev.fullExitCode})`,
    `  quick self-scan   : ${q.status} (derived from full @ confidence >= ${ev.quickThreshold.toFixed(2)}, ${q.includedModules.length} modules, ${q.blockingCount} blocking, ${q.warningCount} warnings)`,
  ];
  if (ev.error) lines.push(`  error             : ${ev.error}`);
  if (q.blockingModules.length) lines.push(`  blocking modules  : ${q.blockingModules.join(', ')}`);
  if (q.notCheckedModules.length) lines.push(`  not-checked mods  : ${q.notCheckedModules.join(', ')}`);
  if (q.missingModules.length) lines.push(`  missing modules   : ${q.missingModules.join(', ')}`);
  for (const f of ev.blockingFindings.slice(0, 20)) {
    const loc = f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : '';
    lines.push(`    - [${f.module}] ${f.name}${loc ? ` (${loc})` : ''} (confidence ${f.confidence})`);
  }
  lines.push('==========================================================');
  return `${lines.join('\n')}\n`;
}

function runUnifiedSelfScan(cliArgs, opts = {}) {
  const args = Array.isArray(cliArgs) ? cliArgs : [];
  if (!args.includes('--suite')) throw new Error('unified-self-scan requires explicit --suite full arguments');
  const ownedDir = !opts.reportDir;
  const reportDir = opts.reportDir || fs.mkdtempSync(path.join(os.tmpdir(), 'gt-unified-scan-'));
  const out = typeof opts.out === 'function' ? opts.out : (s) => process.stdout.write(s);
  const errOut = typeof opts.err === 'function' ? opts.err : (s) => process.stderr.write(s);
  try {
    const r = spawnSync(process.execPath, [FIRST_PARTY_CLI, ...args], {
      cwd: opts.cwd || ROOT,
      env: { ...process.env, GATETEST_NO_TELEMETRY: '1', GATETEST_REPORT_DIR: reportDir },
      stdio: opts.stdio || 'inherit',
    });
    const fullExitCode = typeof r.status === 'number' ? r.status : 1;
    const latestPath = path.join(reportDir, REPORT_FILE_NAMES.latestJson);
    let report = null;
    if (fs.existsSync(latestPath)) {
      try { report = JSON.parse(fs.readFileSync(latestPath, 'utf8')); }
      catch (parseErr) { errOut(`unified-self-scan: failed to parse ${latestPath}: ${parseErr.message}\n`); }
    } else errOut(`unified-self-scan: report not written at ${latestPath}\n`);
    const ev = evaluateUnifiedReport(report, { fullExitCode });
    out(formatSummary(ev));
    return ev;
  } finally {
    if (ownedDir) {
      try { fs.rmSync(reportDir, { recursive: true, force: true }); } catch { /* error-ok — best-effort temp cleanup */ }
    }
  }
}

if (require.main === module) {
  try { process.exit(runUnifiedSelfScan(process.argv.slice(2)).exitCode); }
  catch (err) { process.stderr.write(`unified-self-scan: ${err.message}\n`); process.exit(2); }
}

module.exports = { projectModuleResultAtThreshold, evaluateUnifiedReport, formatSummary, runUnifiedSelfScan };
