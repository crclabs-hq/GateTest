'use strict';
/**
 * The base a change is judged against — one definition (Doctrine §4).
 *
 * prSize, fakeFixDetector and the runner's `--diff` each resolved this on
 * their own, and each got a different answer on the same checkout: the runner
 * asked for a LOCAL `main` first (stale on most machines, absent on CI, where
 * a PR checkout has only `origin/main`), prSize walked to that stale `main`
 * whenever `origin/main` gave an empty diff, fakeFixDetector read `HEAD~1`
 * (the last commit of a multi-commit PR). None of them knew a merge queue:
 * a `merge_group` event names its base in the event payload, not in
 * GITHUB_BASE_REF (the Fifty, move 27).
 *
 * Order, first candidate that exists and shares history with HEAD wins:
 *   1. an explicit ref (config `baseBranch`, `against`)
 *   2. `--since` / `--pr` (incrementalSince)
 *   3. a merge-queue base: GITHUB_EVENT_NAME=merge_group → the payload's
 *      merge_group.base_sha (then origin/<base_ref>)
 *   4. GITHUB_BASE_REF → origin/<ref>
 *   5. the remote the checked-out branch TRACKS (`branch.<name>.remote`),
 *      when it is not `origin`: <remote>/HEAD, <remote>/main, <remote>/master.
 *      A checkout whose `origin` is a frozen mirror and whose branches push
 *      to a second remote judged every diff against a base 378 commits
 *      behind, silently (PR 6954's review, 2026-10-24): the fake-fix and
 *      size modules looked at the mirror's backlog and never saw the change.
 *   6. origin/HEAD, origin/main, origin/master
 *   7. a LOCAL main / master — only when no origin/* exists at all
 * An unfetched ref is skipped, never fatal. Nothing resolves → null, and the
 * caller decides what a change with no base means (usually: the working
 * tree, then the last commit).
 */

const fs = require('fs');
const { execFileSync } = require('child_process');

// A revision, as far as this engine will hand one to git. ONE definition
// (Doctrine #4). A ref reaches git as an argv element, which stops a shell
// parsing it but not git: `--output=/path/x` is read as an option and git
// writes the file. So a ref that came from data (a repo's .gatetest.json, a
// --since flag, a live site's /api/platform-status) must pass this first.
// `--end-of-options` is not used: customer CI may run git older than 2.24.
//
// Pure — no git spawn. Accepts branch, tag, remote-branch and full ref names,
// hex shas and the rev-parse suffixes (HEAD~2, HEAD^, v1^{commit}, @{u}).
// Rejects: not a string, empty, a leading `-`, `..` (callers build ranges
// themselves), and anything outside the name/suffix alphabet — which excludes
// whitespace, NUL/CR/LF, `$ ( ) ; & | < > ` and quotes.
const REVISION_RE = /^[\p{L}\p{N}_./@~^{}+-]+$/u;
const MAX_REVISION_LENGTH = 255;

function isSafeRevision(ref) {
  if (typeof ref !== 'string' || ref.length === 0 || ref.length > MAX_REVISION_LENGTH) return false;
  if (ref.startsWith('-') || ref.includes('..')) return false;
  return REVISION_RE.test(ref);
}

/** The refs among `refs` that are set but not safe — for "unsafe ref ignored" notes. */
function unsafeRevisions(...refs) {
  return refs.filter((r) => r !== undefined && r !== null && r !== '' && !isSafeRevision(r));
}

function git(projectRoot, args) {
  try {
    return execFileSync('git', args, { cwd: projectRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 }).trim();
  } catch { return null; } // error-ok — a missing ref or no repo is an answer, not a crash
}

/**
 * Env vars other CI hosts set to the pull/merge request's target branch,
 * with the `source` each resolution reports. Order is precedence.
 */
const PR_TARGET_ENV = Object.freeze([
  ['CI_MERGE_REQUEST_TARGET_BRANCH_NAME', 'gitlab-mr-target'],
  ['BITBUCKET_PR_DESTINATION_BRANCH', 'bitbucket-pr-destination'],
]);

function refExists(projectRoot, ref) {
  if (!isSafeRevision(ref)) return false; // an unsafe ref is "does not resolve"
  return git(projectRoot, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]) !== null;
}

/**
 * The remote the checked-out branch tracks (`branch.<name>.remote`), or null
 * on a detached HEAD, an untracked branch, or a remote name git itself would
 * not accept as a ref component. Read from config, not from `@{upstream}`,
 * so a tracked branch whose remote ref was never fetched still names its
 * remote.
 */
function trackedRemote(projectRoot) {
  const branch = git(projectRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (!branch) return null;
  const remote = git(projectRoot, ['config', '--get', `branch.${branch}.remote`]);
  if (!remote || remote === '.' || !isSafeRevision(remote)) return null;
  return remote;
}

/**
 * The merge-queue base from the Actions event payload, or null. Reads the
 * file GitHub writes (GITHUB_EVENT_PATH); never trusts a partially-shaped
 * payload.
 */
function mergeGroupBase(env = process.env) {
  if (env.GITHUB_EVENT_NAME !== 'merge_group' || !env.GITHUB_EVENT_PATH) return null;
  try {
    const payload = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
    const mg = payload && payload.merge_group;
    if (!mg) return null;
    const out = [];
    if (typeof mg.base_sha === 'string' && /^[0-9a-f]{7,40}$/i.test(mg.base_sha)) out.push(mg.base_sha);
    if (typeof mg.base_ref === 'string' && mg.base_ref) out.push(`origin/${mg.base_ref.replace(/^refs\/heads\//, '')}`);
    return out.length ? out : null;
  } catch { return null; } // error-ok — an unreadable payload means "not a merge group we can use"
}

/**
 * @param {object} opts
 * @param {string} opts.projectRoot
 * @param {string} [opts.explicit]           config baseBranch / against
 * @param {string} [opts.incrementalSince]   --since / --pr
 * @param {object} [opts.env]
 * @returns {{ref:string, mergeBase:string, source:string}|null}
 */
function resolveDiffBase({ projectRoot, explicit, incrementalSince, env = process.env } = {}) {
  const root = projectRoot || process.cwd();
  const candidates = [];
  if (explicit) candidates.push({ ref: explicit, source: 'explicit' });
  if (incrementalSince) candidates.push({ ref: incrementalSince, source: 'since' });
  for (const ref of mergeGroupBase(env) || []) candidates.push({ ref, source: 'merge-group' });
  if (env.GITHUB_BASE_REF) candidates.push({ ref: `origin/${env.GITHUB_BASE_REF}`, source: 'github-base-ref' });
  // The same fact under other hosts' names (2026-10-15, CI templates for
  // GitLab and Bitbucket, the Fifty move 9): without them a merge request
  // into `develop` was diffed against origin/main. Gluecron exports
  // GITHUB_BASE_REF itself.
  for (const [name, source] of PR_TARGET_ENV) {
    if (env[name]) candidates.push({ ref: `origin/${env[name]}`, source });
  }
  // The remote this branch actually tracks, when it is not `origin` (see the
  // header, step 5). Detached HEAD or an untracked branch has none.
  const tracked = trackedRemote(root);
  if (tracked && tracked !== 'origin') {
    for (const name of ['HEAD', 'main', 'master']) {
      candidates.push({ ref: `${tracked}/${name}`, source: 'upstream-remote' });
    }
  }
  // `origin/HEAD` first: it is the remote's DEFAULT branch, whatever it is
  // called. axios develops on `v1.x`; against `origin/main` a pinned v1.x
  // commit diffed as the entire branch (#418's corpus run, 2026-09-02).
  candidates.push({ ref: 'origin/HEAD', source: 'origin' }, { ref: 'origin/main', source: 'origin' }, { ref: 'origin/master', source: 'origin' });
  if (!refExists(root, 'origin/main') && !refExists(root, 'origin/master')) {
    candidates.push({ ref: 'main', source: 'local' }, { ref: 'master', source: 'local' });
  }
  for (const c of candidates) {
    if (!refExists(root, c.ref)) continue;
    const mergeBase = git(root, ['merge-base', 'HEAD', c.ref]);
    if (!mergeBase) continue;
    return { ref: c.ref, mergeBase, source: c.source };
  }
  return null;
}

module.exports = { resolveDiffBase, mergeGroupBase, trackedRemote, isSafeRevision, unsafeRevisions };
