'use strict';

/**
 * The gate verdict — ONE decision, imported by the runner, and the words
 * every surface uses for the two budget states.
 *
 * WHY (move 4 gap, audited on main 9b42cb60, 2026-10-15)
 * -----------------------------------------------------
 * `gatetest --suite quick --budget 0` on a repo whose only file is a
 * blocking `eval(userInput)` printed:
 *
 *     GATE: PASSED (budget-limited: 47 modules deferred)
 *     Modules:  0/0 passed
 *     ✓ You're good. Nothing is blocking this commit.
 *
 * and exited 0. Zero modules ran. The budget had cut every check, and the
 * verdict still said "passed" — Doctrine §1's bug shape, on the very flag
 * that exists to make a slow scan honest. Only `--strict` turned it into a
 * failure. A budget-limited run is therefore never PASSED:
 *
 *   NOT_CHECKED  the budget ran out before ANY module started. Nothing was
 *                inspected, so there is no verdict to give. Distinct exit
 *                code (NOT_CHECKED_EXIT_CODE, src/core/report-schema.js) so
 *                a script can tell "checked nothing" from "checked, clean"
 *                (`--strict` makes it a usage failure, exit 2, like PARTIAL).
 *   PARTIAL      some modules ran and none of them blocked; the rest never
 *                started. Exit 0 — the documented time-to-verdict contract
 *                ("the exit code reflects only the modules that ran") and
 *                `--strict` still escalates it to a usage failure — but the
 *                verdict says PARTIAL, never PASSED.
 *
 * A blocking finding in a module that DID run is still BLOCKED: a real
 * finding never waits for the modules that did not run.
 */

/**
 * Decide the raw verdict (before any GATETEST_ADMIN softening, which only
 * ever applies to BLOCKED — src/core/admin-override.js).
 *
 * Precedence: BLOCKED (something that ran blocked, or a module crashed, or
 * --strict on an empty tree) > REPORT_ONLY (the operator asked for no
 * verdict) > NOT_CHECKED > PARTIAL > PASSED.
 *
 * @param {object} p
 * @param {boolean} p.gateOpen        nothing that ran blocked or crashed
 * @param {boolean} p.reportOnly      --report-only / an active --report-only-until
 * @param {number}  p.modulesRan      modules that produced a result this run
 * @param {number}  p.budgetDeferred  modules the whole-run --budget never started
 * @returns {'PASSED'|'BLOCKED'|'REPORT_ONLY'|'PARTIAL'|'NOT_CHECKED'}
 */
function resolveGateStatus({ gateOpen, reportOnly, modulesRan, budgetDeferred }) {
  if (!gateOpen) return 'BLOCKED';
  if (reportOnly) return 'REPORT_ONLY';
  if (budgetDeferred > 0) return modulesRan > 0 ? 'PARTIAL' : 'NOT_CHECKED';
  return 'PASSED';
}

/** The words a person reads for each verdict — console banner, MCP, HTML badge. */
const GATE_LABELS = Object.freeze({
  PASSED: 'PASSED',
  BLOCKED: 'BLOCKED',
  REPORT_ONLY: 'REPORT ONLY',
  PARTIAL: 'PARTIAL',
  NOT_CHECKED: 'NOT CHECKED',
});

/** Severity by shape, never by colour: ◐ partial, ◌ not checked. */
const GATE_SHAPES = Object.freeze({ PARTIAL: '◐', NOT_CHECKED: '◌' });

function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/**
 * One sentence for a budget-limited verdict, or null for any other verdict.
 * Reads only the summary the runner built (`budget`, `modules.total`), so
 * every surface prints the same numbers.
 *
 * @param {object} summary  runner summary or the on-disk report's summary
 *                          merged with its gateStatus
 * @returns {string|null}
 */
function budgetVerdictSentence(summary) {
  if (!summary) return null;
  const status = summary.gateStatus;
  if (status !== 'PARTIAL' && status !== 'NOT_CHECKED') return null;
  const b = summary.budget || {};
  const deferred = typeof b.deferredCount === 'number' ? b.deferredCount : (summary.budgetDeferredCount || 0);
  const ran = typeof b.ran === 'number' ? b.ran : ((summary.modules && summary.modules.total) || 0);
  const intended = typeof b.intended === 'number' ? b.intended : ran + deferred;
  const budget = typeof b.seconds === 'number' ? `the ${b.seconds}s budget` : 'the budget';
  if (status === 'NOT_CHECKED') {
    return `${GATE_SHAPES.NOT_CHECKED} Not checked: ${budget} ran out before any of ${plural(intended, 'module')} started — nothing was inspected, this is not a pass.`;
  }
  return `${GATE_SHAPES.PARTIAL} Partial: ${ran} of ${plural(intended, 'module')} ran and none blocked; ${deferred} never started before ${budget} ran out — this is not a pass.`;
}

module.exports = { resolveGateStatus, budgetVerdictSentence, GATE_LABELS, GATE_SHAPES };
