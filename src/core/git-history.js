'use strict';
/**
 * Can the history checks run here? One git call answers it for all of them.
 *
 * Before this (onboarding PR 11), each of fakeFixDetector, prSize and
 * prQuality found out for itself, spawning git for origin/HEAD,
 * origin/main, origin/master, main, master, a merge-base, the staged diff,
 * the working-tree diff and HEAD~1 — about a dozen processes per module on
 * a one-commit repository, at roughly a second each on a loaded Windows
 * machine — and then passed with "no diff" or "no base ref". The runner now
 * asks once, before any module starts, and a history check that cannot have
 * a change to judge is reported as not checked with the reason, never run
 * and never passed (Doctrine #1, #6).
 *
 * "Cannot have a change to judge" is per check: fakeFixDetector and prSize
 * also read the staged and working-tree diffs, so with a short history a
 * second probe asks whether anything is staged or changed, and they run
 * when it is (review of PR #6493: skipping them let a staged empty catch
 * pass that main blocked).
 */

const { isHosted } = require('./hosted-mode');
const { safeGitSync } = require('./safe-git');
const {
  HISTORY_CHECKS,
  MIN_HISTORY_DEPTH,
  NEEDS_HISTORY,
  HISTORY_RUNS_IN,
  HISTORY_OR_CHANGE_RUNS_IN,
} = require('./history-checks');

const PROBE_TIMEOUT_MS = 10000;

/**
 * How many commits are reachable from HEAD, capped at MIN_HISTORY_DEPTH.
 * A depth-1 clone answers 1 (its parent is cut off), so does a one-commit
 * repository; no repository or no commit yet answers 0.
 *
 * @param {string} projectRoot
 * @param {{ hosted?: boolean }} [opts] hosted: every git call goes through the hosted guard (GT-3.11)
 * @returns {number}
 */
function historyDepth(projectRoot, opts = {}) {
  try {
    const out = safeGitSync(['rev-list', `--max-count=${MIN_HISTORY_DEPTH}`, 'HEAD'], projectRoot, {
      hosted: opts.hosted === true,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: PROBE_TIMEOUT_MS,
    });
    return out.split(/\r?\n/).filter((l) => /^[0-9a-f]{7,64}$/i.test(l.trim())).length;
  } catch {
    return 0; // error-ok — no repository, an unborn HEAD or a missing git all mean "no history to read"
  }
}

/**
 * Is anything staged or changed in tracked files? The same diffs the
 * uncommitted readers fall back to (`git diff --cached`, `git diff`), asked
 * once for the whole repository: a superset of the modules' own `-- .`
 * scope, so the probe can let a module run that then finds nothing (the old
 * behaviour), never skip one that had a change. No optional locks: a scan
 * never writes the index.
 *
 * @param {string} projectRoot
 * @param {{ hosted?: boolean }} [opts] hosted: every git call goes through the hosted guard (GT-3.11)
 * @returns {boolean}
 */
function hasUncommittedChange(projectRoot, opts = {}) {
  try {
    const out = safeGitSync(['--no-optional-locks', 'status', '--porcelain', '--untracked-files=no'], projectRoot, {
      hosted: opts.hosted === true,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: PROBE_TIMEOUT_MS,
    });
    return out.trim().length > 0;
  } catch {
    return false; // error-ok — no repository or no git: there is no change git can show the module either
  }
}

/** Where the probe found no history: the clause both reasons share. */
function noHistoryClause(depth) {
  return depth === 0
    ? 'no commit is reachable here (not a git repository, or nothing committed yet)'
    : 'HEAD has no parent commit here (a one-commit repository or a depth-1 clone)';
}

/**
 * The sentence a skipped history check carries, by what the probes saw and
 * what the check can read.
 *
 * @param {number} depth
 * @param {{ readsUncommitted?: boolean }} [check]
 */
function historyReason(depth, check = {}) {
  if (check.readsUncommitted) {
    return `needs git history or an uncommitted change: ${noHistoryClause(depth)}, and nothing is staged or changed`;
  }
  return `needs git history: ${noHistoryClause(depth)}; it reads commit subjects, which an uncommitted change does not have`;
}

/**
 * Does this module, in this run, need history? Not when it is not a history
 * check, and not when the caller handed it the diff it would otherwise read
 * from git.
 */
function needsHistory(name, runnerOptions, moduleConfig) {
  const check = HISTORY_CHECKS.find((c) => c.module === name);
  if (!check) return false;
  if (!check.acceptsInjectedDiff) return true;
  const injected = (runnerOptions && runnerOptions.diff != null) || (moduleConfig && moduleConfig.diff != null);
  return !injected;
}

/**
 * Split a run's modules into those that run and the history checks that
 * cannot. The probe runs only when a history check is in the run.
 *
 * @param {object} opts
 * @param {string[]} opts.moduleNames
 * @param {string} opts.projectRoot
 * @param {object} [opts.runnerOptions]
 * @param {(name: string) => object} [opts.moduleConfigOf]
 * @param {(root: string, o: { hosted: boolean }) => number} [opts.probe] — historyDepth, or a fake in tests
 * @param {(root: string, o: { hosted: boolean }) => boolean} [opts.changeProbe] — hasUncommittedChange, or a fake
 * @returns {{ run: string[], notChecked: Array<{module:string, reason:string, runsIn:string, kind:string}>, depth: number|null }}
 */
function historyGate({
  moduleNames,
  projectRoot,
  runnerOptions = {},
  moduleConfigOf = () => ({}),
  probe = historyDepth,
  changeProbe = hasUncommittedChange,
}) {
  const names = Array.isArray(moduleNames) ? moduleNames : [];
  const gated = names.filter((n) => needsHistory(n, runnerOptions, moduleConfigOf(n) || {}));
  if (gated.length === 0) return { run: names, notChecked: [], depth: null };
  const hosted = isHosted(runnerOptions);
  const depth = probe(projectRoot, { hosted });
  if (depth >= MIN_HISTORY_DEPTH) return { run: names, notChecked: [], depth };
  const checkOf = (n) => HISTORY_CHECKS.find((c) => c.module === n) || {};
  // The second probe only when a check that reads uncommitted changes is gated.
  const changed = gated.some((n) => checkOf(n).readsUncommitted) && changeProbe(projectRoot, { hosted }) === true;
  const skipped = gated.filter((n) => !(changed && checkOf(n).readsUncommitted));
  return {
    run: names.filter((n) => !skipped.includes(n)),
    notChecked: skipped.map((module) => ({
      module,
      reason: historyReason(depth, checkOf(module)),
      runsIn: checkOf(module).readsUncommitted ? HISTORY_OR_CHANGE_RUNS_IN : HISTORY_RUNS_IN,
      kind: NEEDS_HISTORY,
    })),
    depth,
  };
}

module.exports = { historyDepth, hasUncommittedChange, historyGate, historyReason, needsHistory };
