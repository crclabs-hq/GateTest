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
 */
const HISTORY_CHECKS = Object.freeze([
  Object.freeze({ module: 'fakeFixDetector', label: 'fake-fix detection', acceptsInjectedDiff: true }),
  Object.freeze({ module: 'prSize', label: 'PR size', acceptsInjectedDiff: true }),
  Object.freeze({ module: 'prQuality', label: 'PR quality', acceptsInjectedDiff: false }),
]);

const HISTORY_MODULES = Object.freeze(HISTORY_CHECKS.map((c) => c.module));

/** The fewest commits reachable from HEAD for a history check to have a change to judge. */
const MIN_HISTORY_DEPTH = 2;

/** The `kind` a `summary.deferred` entry carries when a history check could not run. */
const NEEDS_HISTORY = 'needs-history';

/** Where the skipped checks do run — the same words on every surface. */
const HISTORY_RUNS_IN = 'a checkout with at least two commits (CI: fetch-depth 2 or more; locally: git fetch --deepen=1)';

/** "fake-fix detection, PR size and PR quality" */
function historyCheckList() {
  const labels = HISTORY_CHECKS.map((c) => c.label);
  return `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`;
}

module.exports = {
  HISTORY_CHECKS,
  HISTORY_MODULES,
  MIN_HISTORY_DEPTH,
  NEEDS_HISTORY,
  HISTORY_RUNS_IN,
  historyCheckList,
};
