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
 *   5. the remote pool: the remote the checked-out branch TRACKS
 *      (`branch.<name>.remote`, when it is not `origin`) and `origin` each
 *      offer HEAD / main / master. Among the ones that resolve, the NEWEST
 *      merge-base with HEAD wins — the base this branch really grew from.
 *      A detached HEAD or an untracked branch tracks nothing, so the pool is
 *      then EVERY remote with fetched refs (`refs/remotes/<name>/…`) plus
 *      origin, under the same newest-merge-base rule: a detached worktree on
 *      the two-remote clone above judged against the frozen mirror again
 *      (PR 6961's local red-first, 2026-10-24) because only the tracked
 *      remote was ever consulted.
 *      A checkout whose `origin` is a frozen mirror and whose branches push
 *      to a second remote judged every diff against a base 377 commits
 *      behind, silently (PR 6954's review, 2026-10-24): the fake-fix and
 *      size modules looked at the mirror's backlog and never saw the change.
 *      The other direction is guarded too: a fork one commit behind origin
 *      (the triangular workflow) loses to origin (PR 6955's review). On an
 *      origin-only checkout the same rule orders origin/HEAD against
 *      origin/main by merge-base instead of origin/HEAD first; #418's axios
 *      case still holds (HEAD on v1.x: its merge-base with v1.x IS HEAD).
 *   6. a LOCAL main / master — only when no origin/* exists at all
 * An unfetched ref is skipped, never fatal. Nothing resolves → null, and the
 * caller decides what a change with no base means (usually: the working
 * tree, then the last commit).
 */

const fs = require('fs');
const { gitSync } = require('./hosted-mode');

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

// `hosted` is explicit (GT-3.11): hosted scans route every git call through the
// hosted guard (src/core/hosted-mode.js). A hosted refusal reads as "no answer"
// like a missing ref — right here, because the hosted workspace is a one-commit
// seeded repository with no remote, so the reads the allow-list refuses
// (`config --get`, `symbolic-ref`, `for-each-ref`) have no remote to report.
// Set for the duration of one `resolveDiffBase({ hardened: true })` call (synchronous, so never interleaved): every
// git call it makes then goes through src/core/safe-git.js, which switches off the repository's own fsmonitor and hooks.
let hardened = false;

function git(projectRoot, args, hosted = false) {
  try {
    if (hardened) return require('./safe-git').safeGitSync(args, projectRoot, { stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 }).trim();
    return gitSync(args, { hosted, cwd: projectRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 }).trim();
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

function refExists(projectRoot, ref, hosted = false) {
  if (!isSafeRevision(ref)) return false; // an unsafe ref is "does not resolve"
  return git(projectRoot, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], hosted) !== null;
}

/**
 * The remote the checked-out branch tracks (`branch.<name>.remote`), or null
 * on a detached HEAD, an untracked branch, or a remote name git itself would
 * not accept as a ref component. Read from config, not from `@{upstream}`,
 * so a tracked branch whose remote ref was never fetched still names its
 * remote.
 */
function trackedRemote(projectRoot, hosted = false) {
  const branch = git(projectRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD'], hosted);
  if (!branch) return null;
  const remote = git(projectRoot, ['config', '--get', `branch.${branch}.remote`], hosted);
  if (!remote || remote === '.' || !isSafeRevision(remote)) return null;
  return remote;
}

/**
 * Every remote that has at least one fetched ref (`refs/remotes/<name>/…`),
 * except `origin`, sorted. Read from refs rather than `git remote`: a clone
 * whose remote was added by hand but never fetched offers nothing to judge
 * against, and a ref that exists is the only thing step 5 can resolve. A
 * remote name git would not accept as a ref component is skipped. Used only
 * when the checkout tracks nothing (detached HEAD, untracked branch).
 */
function fetchedRemotes(projectRoot, hosted = false) {
  const out = git(projectRoot, ['for-each-ref', '--format=%(refname)', 'refs/remotes/'], hosted);
  if (!out) return [];
  const names = new Set();
  for (const line of out.split('\n')) {
    const m = /^refs\/remotes\/([^/]+)\//.exec(line);
    if (m && m[1] !== 'origin' && isSafeRevision(m[1])) names.add(m[1]);
  }
  return [...names].sort();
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
 * @param {boolean} [opts.hosted] a hosted scan: every git call goes through the hosted guard
 * @param {(base:{ref:string, mergeBase:string, source:string})=>boolean} [opts.accept] a resolved candidate that
 *   fails this test is skipped and the next one is tried (src/core/migration-git-proof.js refuses a base that is
 *   the branch under scan)
 * @param {boolean} [opts.hardened] run every git call through src/core/safe-git.js (a repository that is not trusted)
 * @param {boolean} [opts.remoteOnly] never fall back to a LOCAL main / master (step 6): a local branch of that name is
 *   not evidence of anything
 * @returns {{ref:string, mergeBase:string, source:string}|null}
 */
function resolveDiffBase(opts = {}) {
  const prior = hardened;
  hardened = opts.hardened === true;
  try { return resolveDiffBaseOnce(opts); } finally { hardened = prior; }
}

function resolveDiffBaseOnce({ projectRoot, explicit, incrementalSince, env = process.env, hosted = false, accept = null, remoteOnly = false } = {}) {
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
  // Steps 1–4: the first candidate that resolves wins.
  const named = resolveFirst(root, candidates, hosted, accept);
  if (named) return named;
  // Step 5, the remote pool: the tracked remote (when not origin) and origin.
  // A detached HEAD or an untracked branch tracks nothing: then every remote
  // with fetched refs joins the pool instead, and the newest merge-base rule
  // below still decides (a fork behind origin still loses to origin).
  const pool = [];
  const tracked = trackedRemote(root, hosted);
  const remotes = tracked ? (tracked === 'origin' ? [] : [tracked]) : fetchedRemotes(root, hosted);
  const source = tracked ? 'upstream-remote' : 'any-remote';
  for (const remote of remotes) {
    for (const name of ['HEAD', 'main', 'master']) {
      pool.push({ ref: `${remote}/${name}`, source });
    }
  }
  // `origin/HEAD` before `origin/main`: it is the remote's DEFAULT branch,
  // whatever it is called. axios develops on `v1.x`; against `origin/main` a
  // pinned v1.x commit diffed as the entire branch (#418's corpus run,
  // 2026-09-02).
  pool.push({ ref: 'origin/HEAD', source: 'origin' }, { ref: 'origin/main', source: 'origin' }, { ref: 'origin/master', source: 'origin' });
  const newest = resolveNewest(root, pool, hosted, accept);
  if (newest) return newest;
  // Step 6: a local main / master only when no origin/* exists at all.
  if (!remoteOnly && !refExists(root, 'origin/main', hosted) && !refExists(root, 'origin/master', hosted)) {
    return resolveFirst(root, [{ ref: 'main', source: 'local' }, { ref: 'master', source: 'local' }], hosted, accept);
  }
  return null;
}

/** The first candidate that exists and shares history with HEAD, or null. */
function resolveFirst(root, candidates, hosted = false, accept = null) {
  for (const c of candidates) {
    const r = resolveOne(root, c, hosted);
    if (r && (!accept || accept(r))) return r;
  }
  return null;
}

/**
 * Of the candidates that resolve, the one whose merge-base with HEAD is the
 * newest — i.e. no other candidate's merge-base descends from it. A tie (the
 * same merge-base) keeps the earlier candidate.
 */
function resolveNewest(root, candidates, hosted = false, accept = null) {
  let best = null;
  for (const c of candidates) {
    const r = resolveOne(root, c, hosted);
    if (!r || (accept && !accept(r))) continue;
    if (!best) { best = r; continue; }
    if (r.mergeBase !== best.mergeBase && isAncestor(root, best.mergeBase, r.mergeBase, hosted)) best = r;
  }
  return best;
}

function resolveOne(root, c, hosted = false) {
  if (!refExists(root, c.ref, hosted)) return null;
  const mergeBase = git(root, ['merge-base', 'HEAD', c.ref], hosted);
  if (!mergeBase) return null;
  return { ref: c.ref, mergeBase, source: c.source };
}

/** True when commit `a` is an ancestor of (or equal to) commit `b`. */
function isAncestor(root, a, b, hosted = false) {
  return git(root, ['merge-base', '--is-ancestor', a, b], hosted) !== null;
}

/**
 * Is a resolved base a REMOTE ref — proof that HEAD sitting exactly on it is
 * "nothing to size" rather than a developer's local main? ONE definition
 * (Doctrine #4): prSize used to test `ref.startsWith('origin/')`, which
 * missed every upstream-remote base (PR 6955's review) and would miss an
 * explicit `<remote>/<branch>` too.
 */
function isRemoteBase(projectRoot, base, hosted = false) {
  if (!base || !isSafeRevision(base.ref)) return false;
  if (base.source === 'origin' || base.source === 'upstream-remote' || base.source === 'any-remote') return true;
  if (base.ref.startsWith('refs/remotes/')) return refExists(projectRoot || process.cwd(), base.ref, hosted);
  return git(projectRoot || process.cwd(), ['rev-parse', '--verify', '--quiet', `refs/remotes/${base.ref}`], hosted) !== null;
}

module.exports = { resolveDiffBase, mergeGroupBase, trackedRemote, fetchedRemotes, isRemoteBase, isSafeRevision, unsafeRevisions };
