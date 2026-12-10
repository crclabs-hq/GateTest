'use strict';

/**
 * GT-C.14: the PR base a CLI run is judged against, so diff-only blocking is the default on pull requests.
 *
 * One definition of "which base" stays in diff-base.js (merge-queue payload, GITHUB_BASE_REF, other hosts'
 * target-branch variables). This module only decides WHEN a run is a PR run and hands the answer to the
 * GATETEST_PR_BASE contract that baseline.js already reads. Outside a PR run nothing is set, so a plain
 * local or push run still blocks on every finding. GATETEST_BLOCK_ON_ALL=1 opts out everywhere.
 */

const { resolveDiffBase } = require('./diff-base');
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
  if (explicit) return { ref: explicit, source: 'GATETEST_PR_BASE' };
  if (!diffOnlyBlockingEnabled({ env })) return null;
  if (!force && !isPullRequestRun(env)) return null;
  const base = resolveDiffBase({ projectRoot, env });
  return base && base.ref ? { ref: base.ref, source: base.source } : null;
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
