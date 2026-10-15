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
 */

const { execFileSync } = require('child_process');
const {
  HISTORY_CHECKS,
  MIN_HISTORY_DEPTH,
  NEEDS_HISTORY,
  HISTORY_RUNS_IN,
} = require('./history-checks');

const PROBE_TIMEOUT_MS = 10000;

/**
 * How many commits are reachable from HEAD, capped at MIN_HISTORY_DEPTH.
 * A depth-1 clone answers 1 (its parent is cut off), so does a one-commit
 * repository; no repository or no commit yet answers 0.
 *
 * @param {string} projectRoot
 * @returns {number}
 */
function historyDepth(projectRoot) {
  try {
    const out = execFileSync('git', ['rev-list', `--max-count=${MIN_HISTORY_DEPTH}`, 'HEAD'], {
      cwd: projectRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: PROBE_TIMEOUT_MS,
    });
    return out.split(/\r?\n/).filter((l) => /^[0-9a-f]{7,64}$/i.test(l.trim())).length;
  } catch {
    return 0; // error-ok — no repository, an unborn HEAD or a missing git all mean "no history to read"
  }
}

/** The sentence a skipped history check carries, by what the probe saw. */
function historyReason(depth) {
  return depth === 0
    ? 'needs git history: no commit is reachable here (not a git repository, or nothing committed yet)'
    : 'needs git history: HEAD has no parent commit here (a one-commit repository or a depth-1 clone)';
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
 * @param {(root: string) => number} [opts.probe] — historyDepth, or a fake in tests
 * @returns {{ run: string[], notChecked: Array<{module:string, reason:string, runsIn:string, kind:string}>, depth: number|null }}
 */
function historyGate({ moduleNames, projectRoot, runnerOptions = {}, moduleConfigOf = () => ({}), probe = historyDepth }) {
  const names = Array.isArray(moduleNames) ? moduleNames : [];
  const gated = names.filter((n) => needsHistory(n, runnerOptions, moduleConfigOf(n) || {}));
  if (gated.length === 0) return { run: names, notChecked: [], depth: null };
  const depth = probe(projectRoot);
  if (depth >= MIN_HISTORY_DEPTH) return { run: names, notChecked: [], depth };
  const reason = historyReason(depth);
  return {
    run: names.filter((n) => !gated.includes(n)),
    notChecked: gated.map((module) => ({ module, reason, runsIn: HISTORY_RUNS_IN, kind: NEEDS_HISTORY })),
    depth,
  };
}

module.exports = { historyDepth, historyGate, historyReason, needsHistory };
