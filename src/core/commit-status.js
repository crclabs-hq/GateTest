'use strict';

/**
 * The commit status a git host shows for one finished scan: `{state, description}`.
 *
 * One mapping for code under src/ (the standalone App server, src/app-server.js)
 * that reads the engine's own JSON report. The verdict itself is not decided
 * here: it is gate-status.js (`cutStatusOf`, `budgetVerdictSentence`, `GATE_*`)
 * and the report's own `gatetest.gateStatus`; this only maps it to the host's
 * four states. The hosted path's twin is website/app/lib/gate-verdict.js
 * `commitStateOf` (it imports gate-status.js too, so both sit on the same
 * engine definition); tests/app-server-commit-parity.test.js feeds both the
 * same table. src/ cannot import website/ (the npm package ships src/ and bin/).
 *
 * The rule (Doctrine 1 and 6): `success` only for a full, judged, clean run.
 * A blocking finding is `failure`. A run that did not judge everything (budget
 * cut, module crashed or did not run, files over the size cap, empty tree, no
 * report at all) is `error`, with the words "not a pass". Pure, no I/O.
 */

const { cutStatusOf, budgetVerdictSentence, GATE_SHAPES } = require('./gate-status');

/** GitHub rejects a commit-status description longer than this. */
const DESCRIPTION_MAX = 140;

/** What the host is told when the scan itself threw or never produced a report. */
const SCAN_FAILED_DESCRIPTION = 'GateTest could not complete this scan, nothing was verified — this is not a pass.';

/** `long` when it fits the host's limit, else `short` (which always does): the "not a pass" never gets cut off. */
function fit(long, short) {
  return long.length <= DESCRIPTION_MAX ? long : short;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function names(list, max = 3) {
  const shown = list.slice(0, max).map((n) => `\`${n}\``).join(', ');
  return list.length > max ? `${shown}, +${list.length - max} more` : shown;
}

/** The error-state result, with the engine's shape glyph. */
function error(shape, long, short) {
  return { state: 'error', description: fit(`${GATE_SHAPES[shape]} ${long}`, `${GATE_SHAPES[shape]} ${short}`) };
}

function failuresOf(report) {
  return Array.isArray(report.failures) ? report.failures : [];
}

function summaryOf(report) {
  const s = report.summary || {};
  const checks = s.checks || {};
  const info = checks.infoFindings || 0;
  return {
    s,
    issues: Math.max(0, (checks.failed || 0) - info),
    passed: checks.passed || 0,
    total: Math.max(0, (checks.total || 0) - info),
    modulesTotal: (s.modules && s.modules.total) || 0,
    crashed: failuresOf(report).filter((f) => f && f.crashed === true).map((f) => String(f.module)),
  };
}

/** A blocked run whose only failures are modules that threw: GateTest failing, not a finding in the code. */
function isCrashOnly(report, m) {
  return m.crashed.length > 0 && m.crashed.length === failuresOf(report).length && m.issues === 0;
}

/** The budget-cut verdict as the engine words it, from the report's own numbers. */
function cutSentenceOf(report, m, status) {
  return budgetVerdictSentence({ gateStatus: status, budget: m.s.budget, modules: { total: m.modulesTotal } });
}

function blockedResult(report, m, cut) {
  if (cut) return { state: 'failure', description: fit(cutSentenceOf(report, m, 'BLOCKED'), `${GATE_SHAPES[cut]} Partial run, a finding blocks — this is not a pass.`) };
  const also = m.crashed.length > 0 ? `; ${plural(m.crashed.length, 'module')} did not complete` : '';
  return { state: 'failure', description: fit(`${plural(m.issues, 'issue')} found (${m.passed}/${m.total} checks passed)${also}`, `${plural(m.issues, 'issue')} found${also}`) };
}

/** The incomplete-run rows, most specific first; null when the run judged everything. */
function incompleteResult(report, m, status, cut) {
  if (cut && m.s.budget && m.s.budget.deferredCount > 0) return { state: 'error', description: fit(cutSentenceOf(report, m, status), `${GATE_SHAPES[cut]} ${cut === 'PARTIAL' ? 'Partial' : 'Not checked'}: the time budget cut this run — this is not a pass.`) };
  if (cut) return error(cut, `${cut === 'PARTIAL' ? 'Partial' : 'Not checked'}: not every module ran — this is not a pass.`, 'Not every module ran — not a pass.');
  if (isCrashOnly(report, m)) {
    const shape = m.crashed.length >= m.modulesTotal ? 'NOT_CHECKED' : 'PARTIAL';
    return error(shape, `${shape === 'PARTIAL' ? 'Partial' : 'Not checked'}: ${plural(m.crashed.length, 'module')} did not complete (${names(m.crashed)}) — this is not a pass.`, `${plural(m.crashed.length, 'module')} did not complete — not a pass.`);
  }
  const skipped = Array.isArray(m.s.skippedNotChecked) ? m.s.skippedNotChecked.map((e) => String(e && e.module)) : [];
  // In enforcing mode (`PASSED`), a not-checked module refuses a green "All clear" pass (Doctrine 1/6).
  // In explicit onboarding `REPORT_ONLY` mode ("gate not applied"), the status never claims a pass,
  // so a missing optional config (e.g. no ESLint config) does not override the report-only status.
  if (skipped.length > 0 && status !== 'REPORT_ONLY') return error('PARTIAL', `Not checked: ${names(skipped)} — the rest ran; this is not a full pass.`, `${plural(skipped.length, 'module')} not checked — not a full pass.`);
  const files = Array.isArray(m.s.notChecked) ? m.s.notChecked.length : 0;
  if (files > 0) return error('PARTIAL', `Partial: ${plural(files, 'file')} over the size limit not read — this is not a full pass.`, `${plural(files, 'file')} not read — not a full pass.`);
  if (m.s.nothingChecked === true) return error('NOT_CHECKED', 'Not checked: no source file was found to inspect — this is not a pass.', 'No source file found — not a pass.');
  return null;
}

const KNOWN_STATUSES = new Set(['PASSED', 'BLOCKED', 'REPORT_ONLY', 'PARTIAL', 'NOT_CHECKED']);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
/** A real, non-negative count: a number, not a numeric string. */
const isCount = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/**
 * Why a report cannot be trusted to mean what its label says, or null when it is
 * well-formed: every field the mapping reads has its real type (strict: a numeric
 * string, an object where a list belongs or `"true"` for a boolean is not read
 * leniently, because a hand-built or older report that gets a green tick is the
 * "reports success while doing nothing" defect).
 */
function malformed(report) {
  if (!KNOWN_STATUSES.has(report.gatetest.gateStatus)) return 'unknown verdict';
  const s = report.summary;
  if (!isObj(s)) return 'no summary';
  const c = s.checks;
  if (!isObj(c) || !isCount(c.passed) || !isCount(c.failed) || !isCount(c.total)) return 'checks are not counts';
  if (c.infoFindings !== undefined && !isCount(c.infoFindings)) return 'info count is not a count';
  if (!isObj(s.modules) || !isCount(s.modules.total) || !isCount(s.modules.passed)) return 'modules are not counts';
  if (!Array.isArray(report.failures)) return 'failures is not a list';
  if (report.failures.some((f) => !isObj(f) || (f.crashed !== undefined && typeof f.crashed !== 'boolean'))) return 'a failure entry is malformed';
  if (!Array.isArray(s.skippedNotChecked) || !Array.isArray(s.notChecked)) return 'not-checked lists missing';
  if (typeof s.nothingChecked !== 'boolean') return 'nothingChecked is not a boolean';
  if (s.budget !== null && s.budget !== undefined && (!isObj(s.budget) || !isCount(s.budget.deferredCount))) return 'budget is malformed';
  const judged = report.gatetest.gateStatus === 'PASSED' || report.gatetest.gateStatus === 'REPORT_ONLY';
  if (judged && s.modules.total === 0) return 'no modules ran';
  if (judged && c.total === 0) return 'no checks ran';
  // Every module is passed, skipped (with a stated reason) or failed: a gap is a report that does not add up.
  if (judged && s.nothingChecked !== true && s.modules.passed + (isCount(s.modules.skipped) ? s.modules.skipped : 0) < s.modules.total) return 'modules unaccounted for';
  if (report.gatetest.gateStatus === 'PASSED') {
    if (c.blockingErrors !== undefined && (!isCount(c.blockingErrors) || c.blockingErrors > 0)) return 'blocking errors behind a pass';
    if (report.failures.length > 0 && !report.failures.every((f) => f.crashed === true)) return 'failed modules behind a pass';
    if (c.passed + c.failed !== c.total) return 'check counts disagree';
  }
  if (judged && report.failures.some((f) => f.crashed === true)) return 'a module crashed but the verdict is a pass';
  return null;
}

/**
 * @param {object|null} report  the parsed JSON report (bin/gatetest.js --report-dir), or null when none was read
 * @param {string} [consoleOutput]  the scan child's stdout, used only when there is no report
 * @returns {{state: 'success'|'failure'|'error', description: string}}
 */
function commitStatusOf(report, consoleOutput = '') {
  if (!report || !report.gatetest) {
    // Without a report nothing was verified; only an explicit BLOCKED line in the console is a red.
    if (/GATE:[^\n]*BLOCKED/.test(String(consoleOutput))) return { state: 'failure', description: 'Blocked — the scan report was unreadable, see the console log.' };
    return { state: 'error', description: SCAN_FAILED_DESCRIPTION };
  }
  const bad = malformed(report);
  if (bad) return { state: 'error', description: fit(`The scan report could not be read (${bad}) — this is not a pass.`, 'The scan report could not be read — this is not a pass.') };
  const status = report.gatetest.gateStatus;
  const m = summaryOf(report);
  const cut = cutStatusOf({ gateStatus: status, budget: m.s.budget, modules: { total: m.modulesTotal } });
  if (status === 'BLOCKED' && !isCrashOnly(report, m)) return blockedResult(report, m, cut);
  if (status !== 'PASSED' && status !== 'REPORT_ONLY' && !cut && !isCrashOnly(report, m)) return error('NOT_CHECKED', 'Not checked: the engine reached no verdict — this is not a pass.', 'No verdict — not a pass.');
  const incomplete = incompleteResult(report, m, status, cut);
  if (incomplete) return incomplete;
  if (status === 'REPORT_ONLY') return { state: 'success', description: `Report only — ${plural(m.issues, 'issue')} found, gate not applied` };
  return { state: 'success', description: `All clear — ${m.passed} checks passed` };
}

module.exports = { commitStatusOf, SCAN_FAILED_DESCRIPTION, DESCRIPTION_MAX };
