#!/usr/bin/env node
'use strict';
// GT-F.21: Nightly Website E2E honesty report & GT-0.2 PR-subset gate decision CLI.
// Imports src/core/e2e-matrix-honesty-gate.js read-only. Exit: 0 PASSED, 1 BLOCKED, 2 NOT CHECKED / usage.

const fs = require('node:fs');
const path = require('node:path');
const {
  classifyE2eMatrixResults,
  evaluatePrSubsetGateDecision,
  auditRepoE2eMatrix,
} = require('../../src/core/e2e-matrix-honesty-gate');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_PR_BUDGET_MS = 90_000;
const DEFAULT_CRITICAL_SPECS = Object.freeze(['landing.spec.ts', 'onboarding-landing.spec.ts']);

function parseArgs(argv) {
  const opts = {
    repo: REPO_ROOT, results: null, timings: null, prBudgetMs: DEFAULT_PR_BUDGET_MS,
    maxSubsetFiles: null, criticalSpecs: [...DEFAULT_CRITICAL_SPECS], auditOnly: false,
    json: false, markdown: false, help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(`Missing value for ${a}`); i += 1; return argv[i]; };
    if (a === '--json') opts.json = true;
    else if (a === '--markdown') opts.markdown = true;
    else if (a === '--audit-only') opts.auditOnly = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--repo') opts.repo = path.resolve(next());
    else if (a.startsWith('--repo=')) opts.repo = path.resolve(a.slice(7));
    else if (a === '--results') opts.results = path.resolve(next());
    else if (a.startsWith('--results=')) opts.results = path.resolve(a.slice(10));
    else if (a === '--timings') opts.timings = path.resolve(next());
    else if (a.startsWith('--timings=')) opts.timings = path.resolve(a.slice(10));
    else if (a === '--pr-budget-ms') opts.prBudgetMs = Number(next());
    else if (a.startsWith('--pr-budget-ms=')) opts.prBudgetMs = Number(a.slice(15));
    else if (a === '--max-subset-files') opts.maxSubsetFiles = Number(next());
    else if (a.startsWith('--max-subset-files=')) opts.maxSubsetFiles = Number(a.slice(19));
    else if (a === '--critical') opts.criticalSpecs = next().split(',').map((s) => s.trim()).filter(Boolean);
    else if (a.startsWith('--critical=')) opts.criticalSpecs = a.slice(11).split(',').map((s) => s.trim()).filter(Boolean);
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (!Number.isFinite(opts.prBudgetMs) || opts.prBudgetMs <= 0) throw new Error('Invalid --pr-budget-ms (expected positive number)');
  if (opts.maxSubsetFiles !== null && (!Number.isFinite(opts.maxSubsetFiles) || opts.maxSubsetFiles <= 0)) throw new Error('Invalid --max-subset-files (expected positive integer)');
  return opts;
}

function readJsonSafe(filePath) {
  try { return { ok: true, data: JSON.parse(fs.readFileSync(filePath, 'utf8')) }; }
  catch (err) { return { ok: false, error: err && err.message ? err.message : String(err) }; }
}

function emptyNotCheckedRun(reason) {
  return {
    status: 'NOT CHECKED', honestRed: true, durationMs: 0, realFailures: [], envGapFailures: [], envGaps: [], files: [],
    counts: { passed: 0, failed: 0, realFailed: 0, envGapFailed: 0, skipped: 0, notChecked: 0, flaky: 0, total: 0 },
    reasons: [reason],
  };
}

function buildE2eNightlyReport(opts) {
  const repoAudit = auditRepoE2eMatrix(opts.repo);
  let matrixRun;
  if (opts.results) {
    const loaded = readJsonSafe(opts.results);
    matrixRun = loaded.ok ? classifyE2eMatrixResults(loaded.data) : emptyNotCheckedRun(`Could not read --results (${opts.results}): ${loaded.error}`);
  } else {
    matrixRun = emptyNotCheckedRun('No Playwright results JSON supplied (--results).');
  }
  let fileDurationsMs = {};
  let timingsLoadError = null;
  if (opts.timings) {
    const loaded = readJsonSafe(opts.timings);
    if (loaded.ok) fileDurationsMs = loaded.data;
    else timingsLoadError = `Could not read --timings (${opts.timings}): ${loaded.error}`;
  }
  const prGateDecision = evaluatePrSubsetGateDecision({
    fileDurationsMs, prTimeBudgetMs: opts.prBudgetMs, maxSubsetFiles: opts.maxSubsetFiles, criticalSpecs: opts.criticalSpecs,
  });
  let status;
  if (opts.auditOnly) {
    status = repoAudit.status;
  } else if (repoAudit.status === 'BLOCKED' || matrixRun.status === 'BLOCKED') {
    status = 'BLOCKED';
  } else if (repoAudit.status === 'NOT CHECKED' || matrixRun.status === 'NOT CHECKED' || timingsLoadError) {
    status = 'NOT CHECKED';
  } else {
    status = 'PASSED';
  }
  return { status, auditOnly: Boolean(opts.auditOnly), repoAudit, matrixRun, prGateDecision, timingsLoadError };
}

const exitCodeFor = (status) => (status === 'PASSED' ? 0 : (status === 'BLOCKED' ? 1 : 2));

function formatMarkdown(report) {
  const { repoAudit: a, matrixRun: m, prGateDecision: d } = report;
  const lines = [
    '### Website E2E Nightly Honesty & PR-Subset Gate Report',
    `- Overall status: **${report.status}**`,
    `- Repo audit: **${a.status}** (${a.specCount} specs in \`${a.specDir || 'missing'}\`: ${a.matrixSpecCount} matrix, ${a.systemSpecCount} system; nightly honesty checks=${a.nightlyHonestyChecksExist})`,
    `- Matrix run: **${m.status}** (passed=${m.counts.passed}, realFailed=${m.counts.realFailed}, envGapFailed=${m.counts.envGapFailed}, skipped=${m.counts.skipped}, notChecked=${m.counts.notChecked})`,
    `- PR-subset gate decision: **${d.decision}** (prGateEnabled=${d.prGateEnabled}, coverage=${d.prCoverageStatus}, selected=${d.selectedFiles.length}, excluded=${d.excludedFiles.length}, budget=${d.prTimeBudgetMs}ms)`,
    `- Decision rationale: ${d.reason}`,
  ];
  if (report.timingsLoadError) lines.push(`- Timings error: ${report.timingsLoadError}`);
  for (const gap of m.envGaps || []) lines.push(`- Env gap [${gap.id}]: ${gap.count} failure(s) — ${gap.fix}`);
  return `${lines.join('\n')}\n`;
}

function formatText(report) {
  const { repoAudit: a, matrixRun: m, prGateDecision: d } = report;
  const lines = [
    `[${report.status}] e2e-nightly-report repoAudit=${a.status} matrixRun=${m.status} prGateDecision=${d.decision}`,
    `  specs: total=${a.specCount} matrix=${a.matrixSpecCount} system=${a.systemSpecCount} blocksPrMergeGate=${a.workflowChecks.blocksPrMergeGate}`,
    `  matrix: passed=${m.counts.passed} realFailed=${m.counts.realFailed} envGapFailed=${m.counts.envGapFailed} skipped=${m.counts.skipped} notChecked=${m.counts.notChecked}`,
    `  prGate: decision=${d.decision} coverage=${d.prCoverageStatus} selected=${d.selectedFiles.length} durationMs=${d.selectedDurationMs}/${d.prTimeBudgetMs}`,
    `  reason: ${d.reason}`,
  ];
  if (report.timingsLoadError) lines.push(`  timingsError: ${report.timingsLoadError}`);
  for (const r of [...a.reasons, ...m.reasons]) lines.push(`  - ${r}`);
  return `${lines.join('\n')}\n`;
}

function main(argv = process.argv.slice(2)) {
  let opts;
  try { opts = parseArgs(argv); } catch (err) {
    process.stderr.write(`e2e-nightly-report: ${err.message}\nUsage: node scripts/ops/e2e-nightly-report.js [--repo <dir>] [--results <json>] [--timings <json>] [--pr-budget-ms <ms>] [--max-subset-files <n>] [--critical <csv>] [--audit-only] [--json|--markdown]\n`);
    return 2;
  }
  if (opts.help) {
    process.stdout.write('Usage: node scripts/ops/e2e-nightly-report.js [--repo <dir>] [--results <json>] [--timings <json>] [--pr-budget-ms <ms>] [--max-subset-files <n>] [--critical <csv>] [--audit-only] [--json|--markdown]\n');
    return 0;
  }
  const report = buildE2eNightlyReport(opts);
  const out = opts.json ? `${JSON.stringify(report, null, 2)}\n` : (opts.markdown ? formatMarkdown(report) : formatText(report));
  process.stdout.write(out);
  return exitCodeFor(report.status);
}

if (require.main === module) process.exitCode = main();

module.exports = { DEFAULT_PR_BUDGET_MS, DEFAULT_CRITICAL_SPECS, parseArgs, buildE2eNightlyReport, exitCodeFor, formatMarkdown, formatText, main };
