'use strict';

/**
 * The gate verdict — ONE decision, imported by the runner, and the words
 * every surface uses for the two budget states.
 *
 * WHY (move 4 gap, audited on main 9b42cb60, 2026-10-15)
 * -----------------------------------------------------
 * `gatetest --suite quick --budget 0` on a repo whose only file is a
 * blocking `eval(userInput)` printed: gluecron:allow-static-scan - doc comment quoting the audited eval call, not executable code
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
 * That is the ENGINE's verdict and its exit-code contract (report-only never
 * fails a build). It is not what a person is shown: a report-only run that
 * the budget also cut is rendered as the cut, never as report-only — see
 * `presentedGateStatus`, which every surface reads (GT-F.15).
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
 * The reason an in-memory scan module carries when the time budget ran out
 * before it started (website/app/lib/scan-modules/index.ts writes it). It is
 * the one mark of a cut that survives in a STORED scan row: `scans.results`
 * keeps each module's envelope, not the engine's verdict, so a row stored
 * before GT-F.15 withheld the score at write is told apart by this reason
 * (gate-verdict.js `storedGradeWithheldOf`). One definition, imported.
 */
const BUDGET_SKIP_REASON = 'scan time budget exceeded';

/**
 * Did the --budget cut this run, and how far? `'PARTIAL'` (some modules never
 * started), `'NOT_CHECKED'` (none did) or null — from the budget numbers, so
 * it holds whatever verdict the engine reached. A summary with no budget
 * numbers falls back to its own PARTIAL / NOT_CHECKED verdict.
 */
function cutFromNumbers(summary) {
  const i = summary && summary.interrupted;
  if (i && ((i.running || []).length + (i.notStarted || []).length) > 0) {
    return (summary.modules && summary.modules.total) > 0 ? 'PARTIAL' : 'NOT_CHECKED';
  }
  const b = (summary && summary.budget) || {};
  const deferred = typeof b.deferredCount === 'number' ? b.deferredCount : ((summary && summary.budgetDeferredCount) || 0);
  if (deferred > 0) {
    const ran = typeof b.ran === 'number' ? b.ran : ((summary.modules && summary.modules.total) || 0);
    return ran > 0 ? 'PARTIAL' : 'NOT_CHECKED';
  }
  const status = summary && summary.gateStatus;
  return status === 'PARTIAL' || status === 'NOT_CHECKED' ? status : null;
}

/**
 * The budget-cut verdict a surface renders, or null. Ranking (GT-F.15): a
 * cut run is rendered as the cut even when the engine's verdict is
 * REPORT_ONLY — "report only" said nothing about how little was inspected,
 * and it ranked above PARTIAL / NOT_CHECKED in every headline. BLOCKED keeps
 * its place: a blocking finding in a module that ran is real.
 *
 * @param {object} summary  runner summary, or an on-disk report's summary
 *                          merged with its gateStatus
 * @returns {'PARTIAL'|'NOT_CHECKED'|null}
 */
function cutStatusOf(summary) {
  if (!summary) return null;
  // Whatever verdict the engine reached (PASSED, BLOCKED, REPORT_ONLY), budget
  // numbers that show deferred modules are a cut: a cut run is never a pass
  // (2026-11-19: 311 of 514 merjax.com scans were sent to the host as passed).
  // A caller that must keep a blocker visible reads BLOCKED itself first.
  return cutFromNumbers(summary);
}

/** The verdict every surface renders: the budget cut if there is one, else the engine's. */
function presentedGateStatus(summary) {
  // A blocking finding in a module that ran is real and outranks the cut; the
  // cut is still stated beside it (budgetVerdictSentence, modulesLine).
  if (summary && summary.gateStatus === 'BLOCKED') return 'BLOCKED';
  return cutStatusOf(summary) || (summary && summary.gateStatus);
}

/**
 * Why this run may not wear a letter grade, or null when it may: a run the
 * budget cut (`'PARTIAL'` / `'NOT_CHECKED'`, even one that also blocked — the
 * grade would score a subset) or one that did not enforce (`'REPORT_ONLY'`).
 * A grade is a health score over a full, enforced scan and over nothing else;
 * a cut run outranks report-only, exactly as in `presentedGateStatus`.
 *
 * @param {object} summary  gateStatus, enforcing, budget / budgetLimited
 * @returns {'PARTIAL'|'NOT_CHECKED'|'REPORT_ONLY'|null}
 */
function gradeWithheldReason(summary) {
  if (!summary) return null;
  const cut = cutFromNumbers(summary);
  if (cut) return cut;
  if (summary.budgetLimited === true) return 'PARTIAL';
  return summary.gateStatus === 'REPORT_ONLY' || summary.enforcing === false ? 'REPORT_ONLY' : null;
}

/** `3 interrupted, 12 never started` for a killed run, from `summary.interrupted` alone. */
function interruptedCounts(i) {
  const running = (i.running || []).length;
  const notStarted = (i.notStarted || []).length;
  return { running, notStarted, text: `${running} interrupted while running, ${notStarted} never started` };
}

/** The verdict sentence for a run a signal cut short (never a pass). */
function interruptedSentence(summary, status) {
  const i = summary.interrupted;
  const c = interruptedCounts(i);
  const ran = (summary.modules && summary.modules.total) || 0;
  if (status === 'NOT_CHECKED') {
    return `${GATE_SHAPES.NOT_CHECKED} Not checked: interrupted by ${i.signal} before any module finished (${c.text}) — nothing was inspected, this is not a pass.`;
  }
  const blocked = summary.gateStatus === 'BLOCKED';
  return `${GATE_SHAPES.PARTIAL} Partial: interrupted by ${i.signal} after ${plural(ran, 'module')} ran${blocked ? ', and a finding in them blocks' : ' and none blocked'}; ${c.text} — this is not a pass.`;
}

/** The ` — interrupted by SIGTERM: ...` tail for one-line summaries, or ''. */
function interruptedTail(summary) {
  const i = summary && summary.interrupted;
  return i ? ` — interrupted by ${i.signal}: ${interruptedCounts(i).text}` : '';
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
  const status = cutStatusOf(summary);
  if (!status) return null;
  if (summary.interrupted) return interruptedSentence(summary, status);
  const b = summary.budget || {};
  const deferred = typeof b.deferredCount === 'number' ? b.deferredCount : (summary.budgetDeferredCount || 0);
  const ran = typeof b.ran === 'number' ? b.ran : ((summary.modules && summary.modules.total) || 0);
  const intended = typeof b.intended === 'number' ? b.intended : ran + deferred;
  const budget = typeof b.seconds === 'number' ? `the ${b.seconds}s budget` : 'the budget';
  const lic = Array.isArray(summary.licenseNotChecked) ? summary.licenseNotChecked : [];
  if (status === 'NOT_CHECKED' && lic.length > 0) {
    return `${GATE_SHAPES.NOT_CHECKED} Not checked: ${lic.map((l) => `${l.module} (${l.reason})`).join('; ')} — the module you asked for did not run, this is not a pass.`;
  }
  if (status === 'NOT_CHECKED' && summary.standingLedgerNotChecked) {
    return `${GATE_SHAPES.NOT_CHECKED} Not checked: ${summary.standingLedgerNotChecked} — rule standing could not be verified, this is not a pass.`;
  }
  if (status === 'NOT_CHECKED') {
    return `${GATE_SHAPES.NOT_CHECKED} Not checked: ${budget} ran out before any of ${plural(intended, 'module')} started — nothing was inspected, this is not a pass.`;
  }
  const blocked = summary.gateStatus === 'BLOCKED';
  return `${GATE_SHAPES.PARTIAL} Partial: ${ran} of ${plural(intended, 'module')} ran${blocked ? ', and a finding in them blocks' : ' and none blocked'}; ${deferred} never started before ${budget} ran out — this is not a pass.`;
}

/**
 * The console headline for a budget-cut verdict — `[banner, sentence]`, or
 * null for any other verdict. No pass colour: the shape carries the state.
 */
function budgetBannerLines(summary) {
  if (summary && summary.gateStatus === 'BLOCKED') return null;
  const status = cutStatusOf(summary);
  if (!status) return null;
  return [`GATE: ${GATE_SHAPES[status]} ${GATE_LABELS[status]}`, budgetVerdictSentence(summary)];
}

/**
 * The "Modules:" line. "0/0 passed" over a budget that started nothing read
 * as a clean run, so the cut is stated on the same line (move 4 gap).
 */
function modulesLine(summary) {
  const m = summary.modules || {};
  const b = summary.budget;
  const cut = b && b.deferredCount > 0
    ? ` — ${b.deferredCount} of ${b.intended} never started (budget ${b.seconds}s)`
    : '';
  return `Modules:  ${m.passed}/${m.total} passed${cut}${interruptedTail(summary)}`;
}

/**
 * Was this BLOCKED verdict caused by `--strict` on an empty tree, and by
 * nothing else? The runner records it as `emptyScanStrict`; a summary
 * without the field (an older on-disk report) falls back to the only shape
 * that could mean it: BLOCKED with zero blocking findings and zero crashed
 * modules.
 */
function blockedByStrictEmpty(summary) {
  if (summary.gateStatus !== 'BLOCKED') return false;
  if (typeof summary.emptyScanStrict === 'boolean') return summary.emptyScanStrict;
  const blocking = (summary.checks && summary.checks.blockingErrors) || 0;
  const crashed = (summary.modules && summary.modules.failed) || 0;
  return blocking === 0 && crashed === 0;
}

/**
 * The one line every surface prints under "no source files found" — it
 * says WHY the verdict is what it is, switched on each verdict explicitly.
 *
 * WHY (review of PR #6491, head 386c90ea): both surfaces read "not PASSED"
 * as "BLOCKED under --strict". Before move 4 that was true; afterwards an
 * empty tree under `--budget 0` without --strict printed "The gate is
 * BLOCKED because --strict was set" beside a NOT CHECKED banner and exit 3.
 * An unknown verdict gets a "cannot tell" line, never a pass or a cause it
 * did not have.
 *
 * @param {object} summary  runner summary (gateStatus, nothingChecked, ...)
 * @returns {string|null}   null when the scan was not empty
 */
function emptyScanVerdictLine(summary) {
  if (!summary || summary.nothingChecked !== true) return null;
  const status = presentedGateStatus(summary);
  // A PASSED that GATETEST_ADMIN=1 softened from BLOCKED is not "passed by
  // default" — it may have been --strict that blocked (review of PR #6491,
  // head 37be6efe: "pass --strict to make an empty scan fail" printed while
  // --strict was set).
  if (status === 'PASSED' && summary.adminOverride === true) {
    return 'GATETEST_ADMIN=1 softened a BLOCKED verdict to PASSED, and no source file was inspected. Unset GATETEST_ADMIN to enforce, and check the --project path.';
  }
  if (status === 'PASSED') {
    return 'Every module passed by default, not by inspection. Check the --project path, or pass --strict to make an empty scan fail.';
  }
  if (status === 'BLOCKED') {
    return blockedByStrictEmpty(summary)
      ? 'The gate is BLOCKED because --strict was set: an empty scan enforces nothing. Check the --project path.'
      : 'The gate is BLOCKED by a module result above, not by the empty tree (--strict did not decide it). Check the --project path.';
  }
  if (status === 'REPORT_ONLY') {
    return 'Report only: the gate was not applied, and no source file was inspected. Check the --project path.';
  }
  if (status === 'PARTIAL' || status === 'NOT_CHECKED') {
    return `${GATE_SHAPES[status]} ${GATE_LABELS[status]}, not blocked: --budget cut the run before a verdict, and there was no source file to read either. Check the --project path, then rerun without --budget.`;
  }
  return `Cannot tell: verdict ${String(status)} is not one this line knows, and no source file was inspected. Check the --project path.`;
}

/**
 * The one sentence for licensed modules that did not run for lack of an entitlement, or null.
 * They are listed as not checked and change neither the verdict nor the exit code.
 * @param {object} summary
 * @returns {string|null}
 */
function licensedNotRunSentence(summary) {
  const lic = summary && Array.isArray(summary.licensedNotRun) ? summary.licensedNotRun : [];
  if (lic.length === 0) return null;
  return `Not checked: ${lic.length} licensed module${lic.length === 1 ? '' : 's'} not run: ${lic.map((l) => `${l.module} (${l.reason})`).join('; ')}. The verdict and exit code are unaffected. Set GATETEST_API_KEY to run ${lic.length === 1 ? 'it' : 'them'}, or exclude ${lic.length === 1 ? 'it' : 'them'} with ${lic.map((l) => `--skip-module ${l.module}`).join(' ')}.`;
}

/**
 * Every licensed module that did not run for lack of an entitlement, as
 * {module, reason, requested}: the ones the caller asked for (they made the
 * verdict NOT CHECKED) and the ones that merely sat in a broad suite. The one
 * list every machine-facing reporter (MCP full + compact) renders, so a
 * module that did not run is never shown as clean (#19550, Doctrine 1/4).
 */
function licenseNotCheckedEntries(summary) {
  const asked = summary && Array.isArray(summary.licenseNotChecked) ? summary.licenseNotChecked : [];
  const other = summary && Array.isArray(summary.licensedNotRun) ? summary.licensedNotRun : [];
  return [
    ...asked.map((l) => ({ module: l.module, reason: l.reason, requested: true })),
    ...other.map((l) => ({ module: l.module, reason: l.reason, requested: false })),
  ];
}

module.exports = {
  licenseNotCheckedEntries,
  licensedNotRunSentence,
  resolveGateStatus, cutStatusOf, presentedGateStatus, gradeWithheldReason, BUDGET_SKIP_REASON,
  budgetVerdictSentence, budgetBannerLines, modulesLine, interruptedTail, emptyScanVerdictLine, GATE_LABELS, GATE_SHAPES,
};
