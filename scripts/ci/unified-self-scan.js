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
const MODULE_MANIFEST = require('../../src/core/module-manifest');
const { REPORT_FILE_NAMES } = require('../../src/core/report-paths');
const { VERDICT, verifyQuickIsSubsetOfFull, deriveSuiteVerdictFromFull } = require('../../src/core/unified-suite-derivation');

const ROOT = path.resolve(__dirname, '..', '..');
const FIRST_PARTY_CLI = path.join(ROOT, 'scripts', 'lib', 'first-party-cli.js');
const CHECK_ERROR_SUMMARY_RE = /^\d+\s+error\(s\):/i;
const PRE_GATE_SKIP_ALLOWLIST = new Set(['lint']);
const KNOWN_MODULES = new Set([...Object.keys(MODULE_MANIFEST), ...Object.values(DEFAULT_CONFIG.suites).flat()]);

function isFullOnlyCheckInQuickModule(moduleName, check) {
  if (moduleName !== 'secrets' || !check || typeof check.name !== 'string') return false;
  return check.name === 'secrets:history' || check.name.startsWith('secrets:history:');
}

// `src/modules/secrets.js` defers `(file, line)` matches to `security:secret:*` under `--suite full`.
function deferredSecuritySecretChecks(results) {
  const out = [];
  for (const r of Array.isArray(results) ? results : []) {
    if (!r || r.module !== 'security' || !Array.isArray(r.checks)) continue;
    for (const c of r.checks) if (c && typeof c.name === 'string' && c.name.startsWith('security:secret:')) out.push(c);
  }
  return out;
}

function collectCrashedModules(report) {
  const crashed = new Set();
  for (const f of Array.isArray(report && report.failures) ? report.failures : []) {
    if (f && f.crashed === true && typeof f.module === 'string') crashed.add(f.module);
  }
  const summary = (report && report.summary) || {};
  for (const list of [summary.notChecked, summary.skippedNotChecked]) {
    for (const m of Array.isArray(list) ? list : []) {
      if (m && typeof m.module === 'string' && (m.crashed === true || m.loadFailed === true || m.kind === 'crashed')) crashed.add(m.module);
    }
  }
  return crashed;
}

/** Re-evaluate a raw module result at `threshold` via `isBlockingCheck`. */
function projectModuleResultAtThreshold(entry, opts = {}) {
  if (!entry || typeof entry !== 'object') return entry;
  const threshold = typeof opts.threshold === 'number' ? opts.threshold : BLOCK_THRESHOLD;
  const modelVerdictsBlock = opts.modelVerdictsBlock === true;
  const crashedModules = opts.crashedModules instanceof Set ? opts.crashedModules : new Set();
  const targetSuite = opts.targetSuite || 'quick';
  const extraChecks = Array.isArray(opts.extraChecks) ? opts.extraChecks : [];
  const rawChecks = Array.isArray(entry.checks) ? entry.checks : [];
  const filtered = targetSuite === 'quick' ? rawChecks.filter((c) => !isFullOnlyCheckInQuickModule(entry.module, c)) : rawChecks;
  const checks = extraChecks.length > 0 ? [...filtered, ...extraChecks] : filtered;
  const blockingChecks = checks.filter((c) => isBlockingCheck(c, threshold, modelVerdictsBlock));
  const warningCount = checks.filter((c) => c && !c.passed && !c.suppressed && c.severity === 'warning').length;
  const crashed = entry.crashed === true || (typeof entry.module === 'string' && crashedModules.has(entry.module));
  const nonCheckFailure = entry.status === 'failed' && Boolean(entry.error) && !CHECK_ERROR_SUMMARY_RE.test(String(entry.error));
  const isBlocked = crashed || blockingChecks.length > 0 || nonCheckFailure;

  const projected = { ...entry, checks, crashed, errors: blockingChecks.length, warnings: warningCount, blockingChecks };
  if (isBlocked) { projected.status = 'failed'; projected.passed = false; }
  else if (entry.status === 'skipped') { projected.status = 'skipped'; delete projected.passed; }
  else { projected.status = 'passed'; projected.passed = true; }
  return projected;
}

function parseSkippedModules(cliArgs, knownModules = KNOWN_MODULES) {
  const args = Array.isArray(cliArgs) ? cliArgs : [];
  const skipped = [];
  const accept = (raw) => {
    const text = String(raw || '');
    if (!text.trim()) throw new Error('--skip-module requires a non-empty module name');
    if (text.startsWith('-')) throw new Error(`--skip-module expected a module name, got flag "${text}"`);
    if (text.includes(',')) throw new Error(`--skip-module does not accept comma-separated values ("${text}"); pass --skip-module once per module`);
    const name = text.trim();
    if (knownModules && !knownModules.has(name)) throw new Error(`--skip-module unknown module "${name}"`);
    if (!skipped.includes(name)) skipped.push(name);
  };
  for (let i = 0; i < args.length; i += 1) {
    const a = String(args[i] || '');
    if (a === '--skip-module') {
      if (i + 1 >= args.length) throw new Error('--skip-module requires a module name');
      accept(args[++i]);
    } else if (a.startsWith('--skip-module=')) {
      accept(a.slice('--skip-module='.length));
    }
  }
  return skipped;
}

/** Evaluate both the full-scan gate and derived `quick` gate from a report. */
function evaluateUnifiedReport(report, opts = {}) {
  const fullExitCode = Number.isInteger(opts.fullExitCode) ? opts.fullExitCode : 0;
  const targetSuite = opts.targetSuite || 'quick';
  const quickThreshold = typeof opts.quickThreshold === 'number' ? opts.quickThreshold : BLOCK_THRESHOLD;
  const baseSuites = opts.suites || DEFAULT_CONFIG.suites;
  const allowlist = opts.preGateAllowlist instanceof Set ? opts.preGateAllowlist : PRE_GATE_SKIP_ALLOWLIST;
  const skipSet = new Set(Array.isArray(opts.skippedModules) ? opts.skippedModules.map((m) => String(m || '').trim()).filter(Boolean) : []);
  const rawTargetList = baseSuites && Array.isArray(baseSuites[targetSuite]) ? baseSuites[targetSuite] : [];
  const disallowedQuickSkips = skipSet.size > 0 ? rawTargetList.filter((m) => skipSet.has(m) && !allowlist.has(m)) : [];
  const skippedQuickModules = skipSet.size > 0 ? rawTargetList.filter((m) => skipSet.has(m) && allowlist.has(m)) : [];
  const fullGateStatus = (report && report.gatetest && report.gatetest.gateStatus) || (fullExitCode === 0 ? VERDICT.PASSED : VERDICT.BLOCKED);
  if (disallowedQuickSkips.length > 0) {
    return {
      exitCode: fullExitCode !== 0 ? fullExitCode : 3, fullExitCode, fullGateStatus, quickThreshold, skippedQuickModules, blockingFindings: [],
      quickVerdict: { status: VERDICT.NOT_CHECKED, targetSuite, includedModules: [], missingModules: disallowedQuickSkips, notCheckedModules: [], blockingModules: [], blockingCount: 0, warningCount: 0, derivedFrom: 'full' },
      error: `disallowed quick-suite --skip-module: ${disallowedQuickSkips.join(', ')} (only pre-gate verified [${[...allowlist].join(', ')}] may be skipped)`,
    };
  }
  const allowedSkipSet = new Set([...skipSet].filter((m) => !rawTargetList.includes(m) || allowlist.has(m)));
  const suites = allowedSkipSet.size > 0 && baseSuites && typeof baseSuites === 'object'
    ? {
        ...baseSuites,
        [targetSuite]: rawTargetList.filter((m) => !allowedSkipSet.has(m)),
        ...(Array.isArray(baseSuites.full) ? { full: baseSuites.full.filter((m) => !allowedSkipSet.has(m)) } : {}),
      }
    : baseSuites;

  if (targetSuite === 'quick') {
    const subset = verifyQuickIsSubsetOfFull(suites);
    if (!subset.isSubset) {
      return {
        exitCode: fullExitCode !== 0 ? fullExitCode : 3, fullExitCode, fullGateStatus, quickThreshold, skippedQuickModules, blockingFindings: [],
        quickVerdict: { status: VERDICT.NOT_CHECKED, targetSuite, includedModules: [], missingModules: subset.missingFromFull || [], notCheckedModules: [], blockingModules: [], blockingCount: 0, warningCount: 0, derivedFrom: 'full' },
        error: subset.error || `suites.quick is not a subset of suites.full (missing: ${(subset.missingFromFull || []).join(', ')})`,
      };
    }
  }
  if (!report || typeof report !== 'object' || !Array.isArray(report.results)) {
    return {
      exitCode: fullExitCode !== 0 ? fullExitCode : 3, fullExitCode, fullGateStatus, quickThreshold, skippedQuickModules, blockingFindings: [],
      quickVerdict: deriveSuiteVerdictFromFull(null, { targetSuite, suites }),
      error: 'full scan report is missing or has no results array',
    };
  }

  const modelVerdictsBlock = Boolean(report.summary && report.summary.modelVerdictsBlock === true);
  const crashedModules = collectCrashedModules(report);
  const deferredSecrets = targetSuite === 'quick' ? deferredSecuritySecretChecks(report.results) : [];
  const projected = report.results.map((entry) => projectModuleResultAtThreshold(entry, {
    threshold: quickThreshold, modelVerdictsBlock, crashedModules, targetSuite,
    extraChecks: entry && entry.module === 'secrets' ? deferredSecrets : [],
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
  const exitCode = fullExitCode !== 0 ? fullExitCode : quickVerdict.status === VERDICT.BLOCKED ? 1 : quickVerdict.status !== VERDICT.PASSED ? 3 : 0;
  return { exitCode, fullExitCode, fullGateStatus, quickThreshold, skippedQuickModules, quickVerdict, blockingFindings, error: null };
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
  if (Array.isArray(ev.skippedQuickModules) && ev.skippedQuickModules.length) lines.push(`  skipped (pre-gate): ${ev.skippedQuickModules.join(', ')}`);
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

function validateExtraArgs(cliArgs) {
  const args = Array.isArray(cliArgs) ? cliArgs : [];
  for (const a of args) {
    if (a === '--suite' || String(a).startsWith('--suite=')) throw new Error(`unified-self-scan always runs --suite full; do not pass ${a}`);
  }
  parseSkippedModules(args);
  return args;
}

/** Include first-party `website/node_modules` (e.g. `typescript`) in child NODE_PATH when present. */
function buildChildEnv(baseEnv, reportDir, rootDir = ROOT) {
  const websiteNm = path.join(rootDir, 'website', 'node_modules');
  const existing = String((baseEnv && baseEnv.NODE_PATH) || '').split(path.delimiter).filter(Boolean);
  const nodePath = fs.existsSync(websiteNm) && !existing.includes(websiteNm) ? [...existing, websiteNm] : existing;
  return { ...baseEnv, ...(nodePath.length ? { NODE_PATH: nodePath.join(path.delimiter) } : {}), GATETEST_NO_TELEMETRY: '1', GATETEST_REPORT_DIR: reportDir };
}

function runUnifiedSelfScan(cliArgs, opts = {}) {
  const extraArgs = validateExtraArgs(cliArgs);
  const skippedModules = parseSkippedModules(extraArgs);
  const ownedDir = !opts.reportDir;
  const reportDir = opts.reportDir || fs.mkdtempSync(path.join(os.tmpdir(), 'gt-unified-scan-'));
  const out = typeof opts.out === 'function' ? opts.out : (s) => process.stdout.write(s);
  const errOut = typeof opts.err === 'function' ? opts.err : (s) => process.stderr.write(s);
  const cwd = opts.cwd || ROOT;
  try {
    const r = spawnSync(process.execPath, [FIRST_PARTY_CLI, '--suite', 'full', ...extraArgs], {
      cwd,
      env: buildChildEnv(process.env, reportDir, cwd),
      stdio: opts.stdio || 'inherit',
    });
    const fullExitCode = typeof r.status === 'number' ? r.status : 1;
    const latestPath = path.join(reportDir, REPORT_FILE_NAMES.latestJson);
    let report = null;
    if (fs.existsSync(latestPath)) {
      try { report = JSON.parse(fs.readFileSync(latestPath, 'utf8')); }
      catch (parseErr) { errOut(`unified-self-scan: failed to parse ${latestPath}: ${parseErr.message}\n`); }
    } else errOut(`unified-self-scan: report not written at ${latestPath}\n`);
    const ev = evaluateUnifiedReport(report, { fullExitCode, skippedModules });
    out(formatSummary(ev));
    return ev;
  } finally {
    if (ownedDir) { try { fs.rmSync(reportDir, { recursive: true, force: true }); } catch { /* error-ok — best-effort temp cleanup */ } }
  }
}

if (require.main === module) {
  try { process.exit(runUnifiedSelfScan(process.argv.slice(2)).exitCode); }
  catch (err) { process.stderr.write(`unified-self-scan: ${err.message}\n`); process.exit(2); }
}

module.exports = { PRE_GATE_SKIP_ALLOWLIST, KNOWN_MODULES, buildChildEnv, collectCrashedModules, deferredSecuritySecretChecks, projectModuleResultAtThreshold, parseSkippedModules, evaluateUnifiedReport, formatSummary, validateExtraArgs, runUnifiedSelfScan };
