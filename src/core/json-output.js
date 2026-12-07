'use strict';

/**
 * `gatetest --format json` — the one JSON document a scan prints on stdout.
 *
 * WHY
 * ---
 * The VS Code extension has spawned `gatetest --suite <s> --format json
 * --project <root> [--file <f>]` and JSON.parsed stdout since it was
 * written. The CLI never had `--format`: the flag was reported as unknown,
 * the scan printed the human report, and the extension failed on every run
 * (verified 2026-09-15). This module is the contract the extension (and any
 * other editor or script) can rely on.
 *
 * WHAT
 * ----
 * The document is derived from the SAME summary the console/JSON/SARIF
 * reporters read — `summary.findings`, the ranked, cross-module-deduped
 * view from src/core/finding-registry.js — so it can never disagree with
 * what a human run shows. No second finding model, no second severity
 * scale: `severity` is the registry's 'error' | 'warning' | 'info'.
 *
 * Lines and columns are 1-based, as modules report them; `null` when the
 * module did not give one. Files are repo-relative, '/'-joined, on every OS.
 *
 * Cross-module duplicates (the same line flagged by two modules) are folded
 * into ONE issue, as the console does — an editor showing the same squiggle
 * twice is noise. The folded count is reported, not hidden.
 */

const path = require('path');
const { repoRelative, toPosix } = require('./repo-path');
const { hasFixer } = require('./fixable');
const { moduleNotCheckedFacts } = require('./not-checked');

const PKG_VERSION = require('../../package.json').version;
const { REPORT_SCHEMA_VERSION, gateExitCode } = require('./report-schema');
const { USAGE_EXIT_CODE } = require('./cli-args');
const { bandOf } = require('./severity-map');
const { interruptedTail } = require('./gate-status');

/** The severities an issue may carry — pinned so a consumer can switch on them. */
const SEVERITIES = ['error', 'warning', 'info'];

/**
 * The exit code a scan ends with — ONE definition shared by the human and
 * JSON paths so the two can never disagree (the whole point of the JSON
 * carrying `exitCode` is that an editor can trust it without re-deriving
 * the gate rule).
 *
 *   --baseline   capturing is setup, not a gate run: 0 unless the capture
 *                itself failed.
 *   --strict     a budget-limited run (PARTIAL or NOT_CHECKED) is a usage
 *                failure, USAGE_EXIT_CODE (2) — the operator asked for
 *                enforcement and the budget stopped it.
 *   otherwise    report-schema.js `gateExitCode`: 0 for PASSED, PARTIAL and
 *                REPORT_ONLY, 1 for BLOCKED, 3 for NOT_CHECKED (nothing ran).
 */
function scanExitCode(summary, { baseline = false, strict = false } = {}) {
  if (baseline) {
    const b = (summary && summary.baseline) || {};
    return b.error ? 1 : 0;
  }
  if (!summary || !summary.gateStatus) return 1;
  const budgetCut = summary.gateStatus === 'PARTIAL' || summary.gateStatus === 'NOT_CHECKED';
  if (strict && budgetCut) return USAGE_EXIT_CODE;
  return gateExitCode(summary.gateStatus);
}

function relFile(root, file) {
  if (!file) return null;
  const f = String(file);
  const rel = root && path.isAbsolute(f) ? repoRelative(root, f) : toPosix(f);
  return rel.replace(/^\.\//, '') || null;
}

function intOrNull(v) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Index the raw checks by the registry's finding id (`module:name`) so the
 * fields the registry does not carry (column, autoFix) can be read off the
 * original check without re-deriving anything.
 */
function indexChecks(results) {
  const byId = new Map();
  for (const r of results || []) {
    const mod = r.module || r.name || 'unknown';
    for (const c of r.checks || []) {
      if (!c || c.passed) continue;
      const id = `${mod}:${c.name}`;
      if (!byId.has(id)) byId.set(id, c);
    }
  }
  return byId;
}

function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/**
 * One line a status bar or output channel can show.
 * "quick scan BLOCKED — 2 errors, 3 warnings, 1 note across 12 modules (1.2s)"
 */
function summaryLine({ scope, gateStatus, counts, modules, duration, nothingChecked, nothingCheckedWhy, files, budget, interrupted, notChecked, skippedNotChecked }) {
  const parts = [plural(counts.errors, 'error'), plural(counts.warnings, 'warning'), plural(counts.notes, 'note')];
  const where = files && files.length ? ` in ${plural(files.length, 'file')}` : '';
  const secs = typeof duration === 'number' ? ` (${(duration / 1000).toFixed(1)}s)` : '';
  const empty = nothingChecked ? ` — ${nothingCheckedWhy || 'no source files found under the project root'}` : '';
  // A budget cut is said in the one line a status bar shows (move 4 gap).
  const cut = budget && budget.deferredCount > 0
    ? ` — ${budget.deferredCount} of ${plural(budget.intended, 'module')} never started (budget ${budget.seconds}s)`
    : '';
  const killed = interrupted ? interruptedTail({ interrupted }) : '';
  // A module that crashed is said in the headline beside the findings, never behind them.
  const list = Array.isArray(notChecked) ? notChecked : [];
  const loadFailed = list.filter((m) => m.loadFailed === true);
  const crashedOnly = list.filter((m) => m.loadFailed !== true);
  const crashed = (crashedOnly.length > 0
    ? ` — NOT CHECKED: ${crashedOnly.map((m) => m.module).join(', ')} crashed (findings from ${crashedOnly.length === 1 ? 'it are' : 'them are'} partial)`
    : '') + (loadFailed.length > 0
    ? ` — NOT CHECKED: ${loadFailed.map((m) => m.module).join(', ')} could not load, so ${loadFailed.length === 1 ? 'it' : 'they'} did not run`
    : '');
  // A module that could not look here (skipKind not_checked) is named too, beside the crashed ones.
  const skips = Array.isArray(skippedNotChecked) && skippedNotChecked.length > 0
    ? ` — NOT CHECKED: ${skippedNotChecked.map((m) => m.module).join(', ')} could not look here (see each reason)`
    : '';
  return `${scope} ${gateStatus} — ${parts.join(', ')}${where} across ${plural(modules.total, 'module')}${secs}${empty}${cut}${killed}${crashed}${skips}`;
}

/**
 * Build the stdout document for `--format json`.
 *
 * @param {object} summary   the runner summary (GateTest.runSuite / runModule)
 * @param {object} ctx
 * @param {string} ctx.projectRoot   absolute project root
 * @param {string} [ctx.suite]       suite name (null when --module was used)
 * @param {string} [ctx.module]      module name (null when a suite ran)
 * @param {string[]} [ctx.files]     repo-relative --file list, or null
 * @param {number} ctx.exitCode      the code the process is about to exit with
 * @param {string} [ctx.version]     tool version (defaults to package.json)
 * @param {string} [ctx.reportPath]  the on-disk JSON report, when written
 */
function buildJsonOutput(summary, ctx) {
  const root = path.resolve(ctx.projectRoot);
  const checks = indexChecks(summary.results);
  const issues = [];
  let duplicatesCollapsed = 0;
  // Modules that THREW (runner: result.crashed). Their status stays "failed" (they closed the gate and
  // count in modules.failed); `crashed` / `notChecked` say it was not a finding, and every finding they
  // recorded before the throw is `partial`: the module never finished its files.
  const notChecked = Array.isArray(summary.notCheckedModules) ? summary.notCheckedModules : [];
  const crashedByName = new Map(notChecked.map((m) => [m.module, m]));
  const crashedNames = new Set(crashedByName.keys());
  for (const f of Array.isArray(summary.findings) ? summary.findings : []) {
    if (f.duplicateOf) { duplicatesCollapsed++; continue; }
    const c = checks.get(f.id) || {};
    const severity = SEVERITIES.includes(f.severity) ? f.severity : 'info';
    const column = intOrNull(c.column !== undefined ? c.column : (c.col !== undefined ? c.col : (c.details && !Array.isArray(c.details) ? c.details.column : null)));
    issues.push({
      id: f.id,
      module: f.module,
      ruleId: f.rule || null,
      severity,
      message: f.message,
      file: relFile(root, f.file),
      line: intOrNull(f.line),
      column,
      blocking: f.blocking === true,
      // The severity map's one answer (src/core/severity-map.js): blocking,
      // held (an error the gate does not enforce), warning or info — the
      // same band the hosted free suite and the PR comment print.
      band: bandOf(f),
      // The accepted-risk record keeping this issue off the gate (its own
      // id, or the one covering its duplicate group), or null. An issue
      // with `overriddenBy` set never has `blocking: true`.
      overriddenBy: typeof f.overriddenBy === 'string' ? f.overriddenBy : null,
      confidence: typeof f.confidence === 'number' ? f.confidence : null,
      // A fixer of the finding's own module — what `gatetest --fix` applies
      // with no key. A model attempt is not one (src/core/fixable.js).
      fixable: hasFixer(c),
      suggestion: f.suggestion || null,
      ignoreLine: f.ignoreLine || null,
      partial: crashedNames.has(f.module),
      // A grouped note (sqlMigrations / dataIntegrity applied history) lists every file it covers.
      ...(Array.isArray(c.files) && c.files.length > 0 ? { files: c.files } : {}),
    });
  }
  const counts = {
    errors: issues.filter((i) => i.severity === 'error').length,
    warnings: issues.filter((i) => i.severity === 'warning').length,
    notes: issues.filter((i) => i.severity === 'info').length,
    blocking: issues.filter((i) => i.blocking).length,
    fixable: issues.filter((i) => i.fixable).length,
    overridden: issues.filter((i) => i.overriddenBy !== null).length,
    total: issues.length,
    duplicatesCollapsed,
  };
  const modules = summary.modules || { total: 0, passed: 0, failed: 0, skipped: 0 };
  // KI #112 G3 (issue #630/#633): `--json` had whole-run `duration` but no
  // per-module timing, so a customer profiling a slow scan on a large
  // monorepo could not tell which of the suite's modules to look at without
  // re-running under `--module`. The console reporter has had a per-module
  // elapsed line since #644 (src/reporters/console-reporter.js, from
  // TestResult.duration — one definition, not re-measured here);
  // `modules.list` is the same numbers, one entry per module that actually
  // ran, in run order. `durationMs` is `null` only when a module result
  // carries no numeric duration (defensive — never fabricated).
  const moduleTimings = Array.isArray(summary.results)
    ? summary.results.map((r) => ({
      module: r.module,
      status: r.status,
      crashed: crashedNames.has(r.module),
      durationMs: typeof r.duration === 'number' ? r.duration : null,
      // A module that did not check anything says why: one reading for a skip and a crash (src/core/not-checked.js).
      ...moduleNotCheckedFacts(r, crashedByName.get(r.module)),
    }))
    : [];
  const gateStatus = summary.gateStatus || 'BLOCKED';
  const files = Array.isArray(ctx.files) && ctx.files.length ? ctx.files.slice() : null;
  const scope = ctx.module ? `module ${ctx.module}` : `${ctx.suite || 'standard'} scan`;

  return {
    // Same version the on-disk report carries (docs/api/report-schema.md).
    schemaVersion: REPORT_SCHEMA_VERSION,
    version: ctx.version || PKG_VERSION,
    generatedAt: new Date().toISOString(),
    suite: ctx.module ? null : (ctx.suite || 'standard'),
    module: ctx.module || null,
    project: root,
    files,
    // `passed` is true only for a PASSED verdict. Under --report-only the
    // verdict is REPORT_ONLY (never made), so `passed` is false while
    // `exitCode` is 0 — read `exitCode` for the process result and
    // `gateStatus` for what the gate actually decided (#842 DR-a).
    passed: gateStatus === 'PASSED',
    gateStatus,
    // KI #107: whether GATETEST_ADMIN=1 softened a blocking result this run,
    // and what the verdict would have been without it. Never leave a
    // consumer reading "gateStatus: PASSED" with no trace that a blocking
    // result was overridden (Forbidden #16 — never silently pass).
    adminOverride: summary.adminOverride === true,
    rawGateStatus: summary.rawGateStatus || gateStatus,
    exitCode: ctx.exitCode,
    nothingChecked: summary.nothingChecked === true,
    summary: summaryLine({ scope, gateStatus, counts, modules, duration: summary.duration, nothingChecked: summary.nothingChecked === true, nothingCheckedWhy: summary.nothingCheckedWhy || null, files, budget: summary.budget || null, interrupted: summary.interrupted || null, notChecked, skippedNotChecked: Array.isArray(summary.skippedNotChecked) ? summary.skippedNotChecked : [] }),
    counts,
    modules: {
      total: modules.total || 0,
      passed: modules.passed || 0,
      failed: modules.failed || 0,
      skipped: modules.skipped || 0,
      // Modules whose file would not load: NOT CHECKED, counted in none of the four above.
      notLoaded: modules.notLoaded || 0,
      list: moduleTimings,
    },
    checks: summary.checks || null,
    duration: typeof summary.duration === 'number' ? summary.duration : null,
    deferred: Array.isArray(summary.deferred) ? summary.deferred : [],
    // Licensed modules in the chosen suite that did not run for lack of an entitlement, `{module, reason}`:
    // listed as not checked, they change neither gateStatus nor exitCode. Always an array.
    licensedNotRun: Array.isArray(summary.licensedNotRun) ? summary.licensedNotRun : [],
    // Launch move 5 — which of the project's test files a --diff scan ran, per
    // test-running module (selected / not run / why the full set ran). Null
    // when no module narrowed its tests; never omitted.
    testImpact: summary.testImpact || null,
    // Move 4 (time-to-verdict contract) — never let a --budget-limited
    // run's JSON read like a full one. See runner.js `_buildSummary`.
    budgetLimited: summary.budgetLimited === true,
    // `{ seconds, intended, ran, deferredCount, deferred: [module] }`, or
    // null when no --budget was set — which modules the budget cut, as
    // data (runner.js `_buildSummary`). Never omitted.
    budget: summary.budget || null,
    // A run a signal (SIGTERM / SIGINT) cut short: `{ signal, running: [module], notStarted: [module] }`,
    // or null. Never folded into `budgetLimited` / `budget`. Always present.
    interrupted: summary.interrupted || null,
    // Onboarding mode (move 15) — same fields as json-reporter.js's on-disk
    // `summary.enforcing` / `summary.reportOnlyUntil`: `enforcing: false`
    // is the flag an editor/script must check before treating
    // `gateStatus: "PASSED"` as "nothing would have blocked".
    enforcing: summary.reportOnly !== true,
    reportOnlyUntil: summary.reportOnlyUntil || null,
    slowestModules: Array.isArray(summary.slowestModules) ? summary.slowestModules : [],
    // KI #112 (issue #633): null when .gatetest.json has no unrecognised
    // root keys — never a placeholder object. See src/core/config.js
    // getUnknownKeysCheck() for the one definition of this shape.
    configCheck: summary.configCheck || null,
    // Doctrine #1: the keys this scan ignored, always an array (`[]` says
    // "none"); same list as configCheck.keys, one definition.
    config: { ignoredKeys: (summary.configCheck && summary.configCheck.keys) || [] },
    failedModules: Array.isArray(summary.failedModules) ? summary.failedModules : [],
    // Modules that threw: [{ module, error }]. Always an array; [] says none.
    notCheckedModules: notChecked,
    report: ctx.reportPath || null,
    issues,
    // Accepted-risk overrides that applied this run (move 3,
    // docs/LAUNCH_BOARD.md) — a recorded, expiring alternative to
    // .gatetestignore. Always an array, never omitted (Forbidden #16):
    // an empty run must say "no overrides", not leave the key absent.
    overrides: Array.isArray(summary.overrides) ? summary.overrides : [],
    // Measured-flaky tests that failed this run (launch move 6) and the flake
    // rate. Always present: `flaky: []` and `flake.measured: false` are
    // statements, an absent key is a silence (Forbidden #16).
    flaky: Array.isArray(summary.flaky) ? summary.flaky : [],
    flake: summary.flake || null,
    // Ignore lines that parsed to no valid pattern and suppress nothing
    // (`{file, line, text, reason}`). Always an array (Doctrine #1).
    ignoreWarnings: Array.isArray(summary.ignoreWarnings) ? summary.ignoreWarnings : [],
    // The ignore file as one object: lines, how many applied, every line that did nothing.
    ignoreNotJudged: Array.isArray(summary.ignoreNotJudged) ? summary.ignoreNotJudged : [],
    ignoreFile: summary.ignoreFile || null,
    // GT-F.93: whether committed softening was believed, and how much was
    // applied or not applied. Same record as the on-disk report's `summary.trust`.
    trust: withRefusedState(summary.trust, issues),
    // Files the size ceiling kept out of the scan, `{path, bytes, limitBytes,
    // message}` each — always an array, so an empty list says "none".
    notChecked: [...(Array.isArray(summary.notChecked) ? summary.notChecked : []), ...moduleNotChecked(moduleTimings, notChecked), ...partialNotChecked(summary)],
    fileSizeLimit: summary.fileSizeLimit || null,
    // GT-F.329: demote-only BYOK AI referee summary; omitted when off by default.
    ...(summary.aiReferee ? { aiReferee: summary.aiReferee } : {}),
  };
}

/**
 * Each refused suppression says whether its finding is in `issues` and whether it blocks, read from
 * the issue itself (never restated), so a refusal can never contradict the findings list.
 */
function withRefusedState(trust, issues) {
  if (!trust || typeof trust !== 'object') return trust || null;
  const byId = new Map((Array.isArray(issues) ? issues : []).map((i) => [i.id, i]));
  const list = (Array.isArray(trust.refusedSuppressions) ? trust.refusedSuppressions : []).map((e) => {
    const issue = byId.get(e.findingId);
    return { ...e, inIssues: Boolean(issue), blocking: issue ? issue.blocking === true : false };
  });
  return { ...trust, refusedSuppressions: list };
}

/** Modules that did not check anything (a skip that could not look, or a crash), with the reason. */
function moduleNotChecked(timings, crashes) {
  const why = new Map((Array.isArray(crashes) ? crashes : []).map((c) => [c.module, c.error]));
  return (Array.isArray(timings) ? timings : [])
    .filter((m) => m.notChecked === true && m.kind !== 'not_applicable')
    .map((m) => ({ module: m.module, reason: m.reason || why.get(m.module) || null, kind: m.kind || (m.crashed ? 'crashed' : 'not_checked') }));
}

/** Modules that ran but could not look at part of their job ({ module, reason, kind: 'partial' }); see runner.js. */
function partialNotChecked(summary) {
  return (Array.isArray(summary.skippedNotChecked) ? summary.skippedNotChecked : []).filter((e) => e && e.kind === 'partial');
}

module.exports = { buildJsonOutput, scanExitCode, summaryLine, SEVERITIES };
