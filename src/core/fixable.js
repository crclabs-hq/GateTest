'use strict';
/**
 * Which findings can GateTest fix itself — one definition (Doctrine §4).
 *
 * A finding is fixable when the module that raised it attached a fixer
 * (`autoFix`), the deterministic edit `gatetest --fix` applies with no key:
 * delete a lone console.log line, append a .gitignore pattern. It is NOT
 * fixable merely because it has a file and a model could be asked to try:
 * the AI fix engine (src/core/ai-fix-engine.js `injectAutoFixes`) attaches a
 * closure to every finding with a file when a provider key is set, and is
 * tagged so it never counts here.
 *
 * Why (docs/onboarding-audit/01-measure.md §1.6, 05-synthesis.md §7 PR 11):
 * a run with 2 errors and 6 warnings printed "8 fixable issues" — every
 * warning was counted as fixable. The MCP scan_local recap still counted
 * errors + warnings until this file.
 */

/** The `autoFixSource` the AI fix engine stamps on the closures it injects. */
const MODEL_FIXER = 'model';

/** Does this check carry a fixer of its own module's (not the model's)? */
function hasFixer(check) {
  return Boolean(check)
    && typeof check.autoFix === 'function'
    && check.autoFixSource !== MODEL_FIXER;
}

/**
 * Open findings with a fixer, across a run's results. A passed check (fixed,
 * or never failed) and a .gatetestignore-suppressed one are not findings.
 *
 * @param {Array<{checks?: object[]}>} results — TestResult objects or their toJSON()
 * @returns {number}
 */
function countFixable(results) {
  let n = 0;
  for (const r of Array.isArray(results) ? results : []) {
    for (const c of (r && Array.isArray(r.checks)) ? r.checks : []) {
      if (!c.passed && !c.suppressed && hasFixer(c)) n += 1;
    }
  }
  return n;
}

module.exports = { MODEL_FIXER, hasFixer, countFixable };
