'use strict';
/**
 * The checks that read git HISTORY — one definition (Doctrine §4), imported
 * by the runner (which decides whether they can run), the console reporter
 * (which says why they did not) and the website (which tells a visitor what
 * the CLI door cannot see before they run it).
 *
 * Why this exists (docs/onboarding-audit/05-synthesis.md §7 PR 11, measured
 * in 01-measure.md §1.6): on a one-commit repository `--suite quick` took
 * 16.6 s cold, and 15.2 s of it was these three modules spawning git again
 * and again for a parent commit that does not exist — then reporting a
 * clean pass over a diff they never had. On this PC on 2026-10-15 the same
 * three took 29.0 s of a 32.7 s run (prSize 15.6 s, fakeFixDetector 8.7 s,
 * prQuality 4.7 s). Both halves are the "reports success while doing
 * nothing" shape (Doctrine #1). Pure data: no fs, no child_process, so the
 * Next app can import it.
 */

/**
 * `acceptsInjectedDiff`: the module reads `config.<module>.diff` /
 * `runnerOptions.diff` when one is supplied (tests, a caller that already
 * has the diff), and needs no history then. prQuality reads commit
 * subjects, which no injected diff carries.
 *
 * `readsUncommitted`: with no base ref the module falls back to the staged
 * diff, then the working-tree diff, before HEAD~1 (fake-fix-detector.js
 * `_getDiff`, pr-size.js `fallbackCommands`), so a staged or unstaged change
 * is a change to judge with no parent commit at all. Review of PR #6493: the
 * first gate skipped these two on every one-commit repository, and a staged
 * `try {...} catch {}` that main blocked passed. prQuality reads only
 * committed ranges.
 */
const HISTORY_CHECKS = Object.freeze([
  Object.freeze({ module: 'fakeFixDetector', label: 'fake-fix detection', acceptsInjectedDiff: true, readsUncommitted: true }),
  Object.freeze({ module: 'prSize', label: 'PR size', acceptsInjectedDiff: true, readsUncommitted: true }),
  Object.freeze({ module: 'prQuality', label: 'PR quality', acceptsInjectedDiff: false, readsUncommitted: false }),
]);

const HISTORY_MODULES = Object.freeze(HISTORY_CHECKS.map((c) => c.module));

/** The fewest commits reachable from HEAD for a history check to have a change to judge. */
const MIN_HISTORY_DEPTH = 2;

/** The `kind` a `summary.deferred` entry carries when a history check could not run. */
const NEEDS_HISTORY = 'needs-history';

/**
 * `summary.nothingCheckedWhy` when every module asked for was a history
 * check that could not run (src/core/runner.js): zero modules ran.
 */
const NO_MODULE_RAN = 'no module ran: each one asked for is listed under not checked, with the reason';

/** Where the skipped checks do run — the same words on every surface. */
const HISTORY_RUNS_IN = 'a checkout with at least two commits (CI: fetch-depth 2 or more; locally: git fetch --deepen=1)';

/** Where a check that also reads uncommitted changes runs. */
const HISTORY_OR_CHANGE_RUNS_IN = `${HISTORY_RUNS_IN}, or a staged or unstaged change`;

/**
 * "fake-fix detection, PR size and PR quality"; with a filter, the labels of
 * the checks it keeps ("fake-fix detection and PR size", "PR quality").
 *
 * @param {(check: { module: string, label: string, acceptsInjectedDiff: boolean, readsUncommitted: boolean }) => boolean} [keep]
 * @returns {string}
 */
function historyCheckList(keep = () => true) {
  const labels = HISTORY_CHECKS.filter(keep).map((c) => c.label);
  if (labels.length <= 1) return labels.join('');
  return `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`;
}

module.exports = {
  HISTORY_CHECKS,
  HISTORY_MODULES,
  MIN_HISTORY_DEPTH,
  NEEDS_HISTORY,
  HISTORY_RUNS_IN,
  HISTORY_OR_CHANGE_RUNS_IN,
  NO_MODULE_RAN,
  historyCheckList,
};
