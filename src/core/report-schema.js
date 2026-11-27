/**
 * The JSON report's schema version and stable-field contract (issue #803).
 *
 * Tallrig's admin tab, AlecRae and the hosted /web scan parse the report
 * GateTest writes to `.gatetest/reports/gatetest-report-<ts>.json`
 * (`summary.checks`, `findings[]`, `results[].checks[]`). Nothing pinned that
 * shape, so a rename here could silently break a sibling platform.
 *
 * ONE definition, imported everywhere: the JSON reporter, `--json` output,
 * the SARIF and JUnit envelopes, and `tests/report-schema-contract.test.js`
 * all read `REPORT_SCHEMA_VERSION` and `REPORT_CONTRACT` from here.
 *
 * The rule (docs/api/report-schema.md): adding a field never bumps the
 * version. Removing or renaming a pinned field is a breaking change — it needs
 * a `deprecated` entry in the report for one minor release first, then a
 * `schemaVersion` bump.
 */

const REPORT_SCHEMA_VERSION = 1;

/**
 * Every value `gatetest.gateStatus` can carry (docs/api/report-schema.md).
 *
 *   PASSED       the gate was applied and nothing blocked
 *   BLOCKED      the gate was applied and something blocked (or a module crashed)
 *   REPORT_ONLY  the gate was NOT applied — `--report-only` or an active
 *                `--report-only-until` window; findings are reported, the
 *                exit code is 0, and nothing here says "clean" (issue #842
 *                DR-a: DavenRoe's report read `gateStatus: "PASSED"` above
 *                1,974 errors). Present on a report-only run whether or not
 *                errors were found, because the verdict was never made.
 *
 * Added at schema version 1 as an additive enum member: no pinned field was
 * removed or renamed, so no version bump. A consumer that switches on
 * `=== 'PASSED'` reads REPORT_ONLY as "not passed", which is the honest
 * reading; one that switches on `=== 'BLOCKED'` reads it as "not blocked",
 * which matches the exit code. Neither crashes.
 *
 *   PARTIAL      a whole-run `--budget` stopped some modules from starting;
 *                the ones that ran blocked nothing. Not a pass. Exit 0
 *                (`--strict` makes it a usage failure, exit 2).
 *   NOT_CHECKED  the `--budget` ran out before ANY module started — nothing
 *                was inspected. Exit NOT_CHECKED_EXIT_CODE (3).
 *
 * Both added 2026-10-15 (move 4 gap: `--budget 0` over a blocking eval() gluecron:allow-static-scan — doc comment naming the fixture, not code
 * printed "GATE: PASSED" and exited 0) — additive members again, no version
 * bump. The decision lives in src/core/gate-status.js.
 */
const GATE_STATUSES = Object.freeze(['PASSED', 'BLOCKED', 'REPORT_ONLY', 'PARTIAL', 'NOT_CHECKED']);

/** The exit code of a run that checked nothing — distinct from pass (0), block (1) and usage (2). */
const NOT_CHECKED_EXIT_CODE = 3;

/** Does this verdict fail the process (exit 1)? Only BLOCKED does. */
function blocksGate(gateStatus) {
  return gateStatus === 'BLOCKED';
}

/**
 * The exit code a verdict ends the process with — ONE map. An unknown value
 * is treated as BLOCKED (never a fake pass).
 */
function gateExitCode(gateStatus) {
  switch (gateStatus) {
    case 'PASSED':
    case 'REPORT_ONLY':
    case 'PARTIAL':
      return 0;
    case 'NOT_CHECKED':
      return NOT_CHECKED_EXIT_CODE;
    default:
      return 1;
  }
}

// Entries the report currently marks deprecated: `{ field, since, removeIn }`.
// Empty on purpose — nothing is deprecated at schema version 1. A field that
// leaves REPORT_CONTRACT must first appear here for one minor release.
const REPORT_DEPRECATED = [];

// Keys present on EVERY report / object of that kind. The `(failed)` entry is
// checked only on failed checks (confidence is scored only for failing
// error/warning checks).
const REPORT_CONTRACT = {
  top: [
    'schemaVersion', 'gatetest', 'summary', 'results', 'failures', 'findings',
    'findingSummary', 'overrides', 'flaky', 'deprecated', 'provenance', 'signature',
  ],
  gatetest: ['version', 'timestamp', 'gateStatus'],
  summary: [
    'duration', 'modules', 'checks', 'modelVerdictsBlock', 'nothingChecked',
    'deferred', 'budgetLimited', 'budget', 'interrupted', 'rootCause', 'enforcing', 'reportOnlyUntil',
    'flake',
  ],
  'summary.modules': ['total', 'passed', 'failed', 'skipped'],
  'summary.checks': [
    'total', 'passed', 'failed', 'errors', 'blockingErrors',
    'blockingErrorsDeterministic', 'blockingErrorsModelJudged', 'softErrors',
    'modelJudged', 'modelJudgedWouldBlock', 'warnings', 'softWarnings',
    'flywheelSoftened', 'demoted', 'infoFindings', 'baselined',
    'ignoreSuppressed',
  ],
  findingSummary: [
    'total', 'blocking', 'softErrors', 'warnings', 'info',
    'duplicatesCollapsed', 'hiddenLowConfidence', 'modelJudged',
    'modelJudgedWouldBlock',
  ],
  'findings[]': [
    'id', 'module', 'rule', 'severity', 'confidence', 'verdictSource',
    'wouldBlock', 'blocking', 'file', 'line', 'message', 'suggestion',
    'evidence', 'class', 'duplicateOf', 'ignoreLine',
  ],
  'results[]': [
    'module', 'status', 'duration', 'totalChecks', 'passedChecks',
    'failedChecks', 'errors', 'blockingErrors', 'softErrors', 'warnings',
    'softWarnings', 'flywheelSoftened', 'modelJudged', 'infoFindings',
    'suppressedChecks', 'scopedOut', 'fixes', 'checks', 'appliedFixes', 'error',
  ],
  'results[].checks[]': ['name', 'passed', 'timestamp', 'severity', 'verdictSource'],
  'results[].checks[] (failed)': ['message', 'confidence', 'wouldBlock'],
};

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Check a parsed report against the contract. Extra keys are fine; a missing
 * pinned key is reported by its full path so the failure names what went.
 *
 * @param {object} report a parsed gatetest-report-*.json
 * @returns {{ ok: boolean, missing: string[] }}
 */
function checkReportContract(report) {
  const missing = [];
  const need = (obj, keys, where) => {
    if (!isObject(obj)) { missing.push(`${where} (not an object)`); return; }
    for (const k of keys) if (!(k in obj)) missing.push(`${where}.${k}`);
  };
  const C = REPORT_CONTRACT;

  need(report, C.top, '$');
  if (!isObject(report)) return { ok: false, missing };
  if (typeof report.schemaVersion !== 'number') missing.push('$.schemaVersion (not a number)');
  need(report.gatetest, C.gatetest, 'gatetest');
  need(report.summary, C.summary, 'summary');
  if (isObject(report.summary)) {
    need(report.summary.modules, C['summary.modules'], 'summary.modules');
    need(report.summary.checks, C['summary.checks'], 'summary.checks');
  }
  if (report.findingSummary !== null) need(report.findingSummary, C.findingSummary, 'findingSummary');

  for (const [key, list] of [['findings', C['findings[]']], ['results', C['results[]']]]) {
    if (!Array.isArray(report[key])) { if (key in report) missing.push(`${key} (not an array)`); continue; }
    report[key].forEach((item, i) => need(item, list, `${key}[${i}]`));
  }
  if (Array.isArray(report.results)) {
    report.results.forEach((r, i) => {
      if (!isObject(r) || !Array.isArray(r.checks)) return;
      r.checks.forEach((c, j) => {
        const where = `results[${i}].checks[${j}]`;
        need(c, C['results[].checks[]'], where);
        if (isObject(c) && c.passed === false) need(c, C['results[].checks[] (failed)'], where);
        if (isObject(c) && 'details' in c && !Array.isArray(c.details) && !isObject(c.details)) {
          missing.push(`${where}.details (not an array or object)`);
        }
      });
    });
  }
  return { ok: missing.length === 0, missing };
}

module.exports = {
  REPORT_SCHEMA_VERSION, REPORT_DEPRECATED, REPORT_CONTRACT, GATE_STATUSES,
  NOT_CHECKED_EXIT_CODE, blocksGate, gateExitCode, checkReportContract,
};
