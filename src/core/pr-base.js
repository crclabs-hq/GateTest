'use strict';

/**
 * GT-C.14: the PR base a CLI run is judged against, so diff-only blocking is the default on pull requests.
 *
 * One definition of "which base" stays in diff-base.js (merge-queue payload, GITHUB_BASE_REF, other hosts'
 * target-branch variables). This module only decides WHEN a run is a PR run and hands the answer to the
 * GATETEST_PR_BASE contract that baseline.js already reads. Outside a PR run nothing is set, so a plain
 * local or push run still blocks on every finding. GATETEST_BLOCK_ON_ALL=1 opts out everywhere.
 */

const { resolveDiffBase, isSafeRevision } = require('./diff-base');
const { diffOnlyBlockingEnabled } = require('./pr-diff-scope');

const PR_ENV_NAMES = ['GITHUB_BASE_REF', 'CI_MERGE_REQUEST_TARGET_BRANCH_NAME', 'BITBUCKET_PR_DESTINATION_BRANCH'];

function isPullRequestRun(env) {
  const ev = String((env && env.GITHUB_EVENT_NAME) || '');
  if (ev === 'pull_request' || ev === 'pull_request_target' || ev === 'merge_group') return true;
  return PR_ENV_NAMES.some((n) => env && env[n]);
}

/**
 * @param {{projectRoot:string, env?:object, force?:boolean}} opts force: the caller asked for the backlog view,
 *   so a non-PR run still resolves a base (origin/main and friends) instead of staying silent.
 * @returns {{ref:string, source:string}|null} null when diff-only does not apply (not a PR run, opt-out, no base)
 */
function resolvePrBase({ projectRoot, env = process.env, force = false } = {}) {
  const explicit = String((env && env.GATETEST_PR_BASE) || '').trim();
  // A ref from env that starts with `-` would be read by git as an option: refuse it, no git call (full blocking).
  if (explicit) return isSafeRevision(explicit) ? { ref: explicit, source: 'GATETEST_PR_BASE' } : null;
  if (!diffOnlyBlockingEnabled({ env })) return null;
  if (!force && !isPullRequestRun(env)) return null;
  const base = resolveDiffBase({ projectRoot, env });
  if (!base || !base.ref) return null;
  if (!projectIsRepoRoot(projectRoot) || baseIsHead(projectRoot, base.ref)) return null;
  return { ref: base.ref, source: base.source };
}

/**
 * The diff names repo-relative paths; a finding names project-relative ones. They only agree when the scanned
 * project is the repository root, so a run pointed at a subdirectory (`--project demos/x`) cannot be scoped by
 * the PR diff: every finding would read as "not in the diff" and be carried as backlog. Such a run keeps full
 * blocking; an explicit GATETEST_PR_BASE is still honoured above.
 */
function projectIsRepoRoot(projectRoot) {
  const fs = require('fs');
  const { gitSync } = require('./hosted-mode');
  try {
    const top = String(gitSync(['rev-parse', '--show-toplevel'], { hosted: false, cwd: projectRoot, encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'] })).trim();
    return top !== '' && fs.realpathSync(top) === fs.realpathSync(projectRoot);
  } catch { return false; }
}

/**
 * A base that IS the checked-out commit judges nothing: the diff is empty, so every committed finding would be
 * carried as legacy backlog and the gate would pass having checked no change (Doctrine #1). That is what a CI
 * env (GITHUB_EVENT_NAME=pull_request, GITHUB_BASE_REF=main) does to a repo whose HEAD already sits on origin/main.
 * No distinct base means no diff scope: full blocking, as outside a PR run.
 */
function baseIsHead(projectRoot, ref) {
  const { gitSync } = require('./hosted-mode');
  const rev = (r) => {
    if (!isSafeRevision(r)) return '';
    try {
      return String(gitSync(['rev-parse', '--verify', '--quiet', `${r}^{commit}`], { hosted: false, cwd: projectRoot, encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'] })).trim();
    } catch { return ''; }
  };
  const b = rev(ref);
  return b !== '' && b === rev('HEAD');
}

/** Export the resolved base into `env` (never overwriting an explicit one). Returns what was set, or null. */
function applyPrBase(opts = {}) {
  const env = opts.env || process.env;
  const base = resolvePrBase({ ...opts, env });
  if (base && !String(env.GATETEST_PR_BASE || '').trim()) env.GATETEST_PR_BASE = base.ref;
  return base;
}

/** `--backlog` is consumed here (like --accept-risk) so the table-driven parser never sees it. Splices argv in place. */
function takeBacklogFlag(argv) {
  let seen = false;
  for (let i = argv.length - 1; i >= 0; i--) if (argv[i] === '--backlog') { argv.splice(i, 1); seen = true; }
  return seen;
}

module.exports = { isPullRequestRun, resolvePrBase, applyPrBase, takeBacklogFlag };
