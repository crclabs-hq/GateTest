'use strict';

/**
 * Which migration files are NEW and which are APPLIED history, for `sqlMigrations` and `dataIntegrity`.
 *
 * A migration that has been applied cannot be changed, so a blocking finding on it asks for nothing doable
 * (measured on 20 unseen public repos: 215 blocking findings, every one in an applied file). A migration added or
 * changed keeps its severity. `migrationNewness` decides which, in this order:
 *   hosted    the hosted layer attributes each finding to the change itself (scan-executor.ts `inDiff`, enforced in
 *             gate-verdict.js): every finding is kept, with its file and line.
 *   diff      the engine's changed-file set (`--diff`; `--since`/`--pr`), plus files git has never seen (untracked
 *             files are changed too; the runner's own set is left exactly as it was). Files outside it are not read.
 *   git       a whole-repo run in a git work tree. APPLIED MUST BE PROVEN: a file is applied only when the
 *             superproject tracks it (`git ls-files`: not a submodule's content, a nested repository, an untracked
 *             directory; not assume-unchanged or skip-worktree), it is unmodified, and it is reachable from the
 *             REMOTE-TRACKING ref of the default branch (resolved by src/core/diff-base.js, `remoteOnly`: a local
 *             branch called main proves nothing). A base that is the branch under scan (its own upstream, a stale
 *             `origin/HEAD`, `GITHUB_BASE_REF` naming it, or a ref whose tip is HEAD) is not a base unless HEAD is a
 *             default branch by the shared name list sitting on its own remote-tracking tip.
 *             ONLY THE REMOTE NAMED `origin` PROVES HISTORY (the one remote, when there is no origin and exactly one;
 *             with several remotes and no origin, nothing proves). A second remote (a fork, `upstream`) never proves, even
 *             when its default branch is ahead. A repository whose `origin` is a personal fork therefore treats the fork's
 *             default branch as history; `--since <ref>` names the base explicitly.
 *   unproven  no git, or no such base (a shallow pull-request checkout, a detached HEAD): everything is new, so the
 *             findings block exactly as before this change, and one info note says how to make history advisory.
 */

const { repoRelative } = require('./repo-path');
const { isHosted } = require('./hosted-mode');
const { resolveDiffBase, isRemoteBase, isSafeRevision } = require('./diff-base');
const { safeGitSync } = require('./safe-git');

const NO_GIT = 'no git history available to tell new migrations from applied ones';

// Every git call here (and, through `hardened`, every one resolveDiffBase makes) runs without the scanned repository's
// own fsmonitor and hooks (src/core/safe-git.js).
function gitRunner(root) {
  return (args) => safeGitSync(args, root);
}

const nulLines = (out) => String(out).split('\0').filter(Boolean);

/**
 * The repo-relative set of files changed in this run, or null when nothing says which are new.
 * An empty diff (`--diff` with nothing changed) is a diff run: an EMPTY set, not a whole-repo scan.
 */
function changedScope(mod, config, projectRoot) {
  const ctx = mod && mod._incrementalContext;
  let raw = (ctx && ctx.changedFilesAbs instanceof Set && ctx.changedFilesAbs)
    || (config && config._incrementalFiles instanceof Set && config._incrementalFiles)
    || null;
  if (!raw && mod && mod._emptyDiffScope === true) raw = new Set();
  if (!raw) return null;
  const rel = (f) => (/^(?:[A-Za-z]:)?[\\/]/.test(f) ? repoRelative(projectRoot, f) : f.replace(/\\/g, '/'));
  return new Set(Array.from(raw, rel));
}

/** Files git has never seen (untracked, not ignored): changed, whatever the diff lists. */
function untrackedFiles(root) {
  try { return nulLines(gitRunner(root)(['ls-files', '-z', '--others', '--exclude-standard'])); } catch { return []; /* error-ok — not a git work tree */ }
}

function currentBranch(run) {
  try { return String(run(['symbolic-ref', '--short', '-q', 'HEAD'])).trim(); } catch { return ''; /* error-ok — detached HEAD has no branch */ }
}

/** The branch a ref names: `origin/main` -> `main`; a symbolic `origin/HEAD` is followed to what it points at. */
function branchOf(run, ref) {
  let r = ref;
  if (/(?:^|\/)HEAD$/.test(r)) {
    try { r = String(run(['symbolic-ref', '-q', r.startsWith('refs/') ? r : `refs/remotes/${r}`])).trim() || r; } catch { return ''; /* error-ok — an unresolvable origin/HEAD names nothing */ }
  }
  return r.replace(/^refs\/remotes\//, '').replace(/^[^/]+\//, '');
}

/** The one remote that may prove history: `origin`, else the only remote, else none. */
function proofRemote(run) {
  let names = [];
  try { names = String(run(['remote'])).split('\n').map((n) => n.trim()).filter(Boolean); } catch { return null; /* error-ok — no remotes listed */ }
  if (names.includes('origin')) return 'origin';
  return names.length === 1 ? names[0] : null;
}

const remoteOf = (ref) => ref.replace(/^refs\/remotes\//, '').split('/')[0];

/** The default-branch ref, or null when none can be PROVEN a default branch other than the one under scan. */
function proofBase(root, run, ro, current, head) {
  const { DEFAULT_BRANCH_NAMES } = require('./diff-scope');
  const remote = proofRemote(run);
  const accept = (b) => {
    if (b.source === 'since' || b.source === 'explicit') return true; // the caller named it
    if (!remote || !isSafeRevision(b.ref) || remoteOf(b.ref) !== remote || !isRemoteBase(root, b)) return false;
    let tip = '';
    try { tip = String(run(['rev-parse', '--verify', '--quiet', `${b.ref}^{commit}`])).trim(); } catch { return false; /* error-ok — not a commit */ }
    const sameBranch = Boolean(current) && branchOf(run, b.ref) === current;
    if (tip === head) return sameBranch && DEFAULT_BRANCH_NAMES.includes(current);
    return !(sameBranch && !DEFAULT_BRANCH_NAMES.includes(current));
  };
  try { return resolveDiffBase({ projectRoot: root, incrementalSince: ro.incrementalSince, remoteOnly: true, hardened: true, accept }); } catch { return null; /* error-ok — no base is reported */ }
}

/**
 * What git can PROVE about a whole-repo run: { proven, reason, isNew(rel) }. See the header for the rule.
 */
function gitProof(root, config) {
  const ro = (config && config._runnerOptions) || {};
  const run = gitRunner(root);
  try { run(['rev-parse', '--is-inside-work-tree']); } catch { return { proven: false, reason: NO_GIT }; }
  const tracked = new Map();
  try {
    for (const e of nulLines(run(['ls-files', '-z', '-v']))) tracked.set(e.slice(2), e[0]);
  } catch { return { proven: false, reason: 'git could not list the tracked files' }; }
  let head = '';
  try { head = String(run(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])).trim(); } catch { /* error-ok — an empty repository */ }
  const base = head ? proofBase(root, run, ro, currentBranch(run), head) : null;
  if (!base) {
    const why = ro.incrementalSince
      ? `the --pr/--since base "${String(ro.incrementalSince).slice(0, 60)}" could not be resolved`
      : 'no remote-tracking ref of the default branch of the `origin` remote could be resolved that is not the branch under scan (a shallow pull-request checkout, a detached HEAD, a local branch with no fetched origin, or several remotes and none called origin)';
    return { proven: false, reason: why };
  }
  const changed = new Set(untrackedFiles(root));
  const addAll = (args) => { try { for (const f of nulLines(run(args))) changed.add(f); } catch { /* error-ok — one git view failing leaves the others */ } };
  addAll(['diff', '-z', '--name-only', '--relative', 'HEAD']);
  addAll(['diff', '-z', '--name-only', '--relative', '--cached']);
  addAll(['diff', '-z', '--name-only', '--relative', base.mergeBase, 'HEAD']);
  return {
    proven: true,
    reason: `git judged them applied: committed on ${base.ref} (a remote-tracking ref of the default branch) and not changed since its merge-base`,
    // Applied only when the superproject itself tracks the file, normally (not assume-unchanged / skip-worktree), and nothing changed it.
    isNew: (rel) => tracked.get(rel) !== 'H' || changed.has(rel),
  };
}

/**
 * How to judge each migration file: { kind, isNew(rel), scope, reason, proven }.
 * `scope` is the set a diff run is limited to (null otherwise). When applied history cannot be PROVEN
 * (`kind: 'unproven'`) every file is judged new and one info note says how to make history advisory.
 */
function migrationNewness(mod, config, projectRoot) {
  if (isHosted(config) || isHosted(mod)) return { kind: 'hosted', isNew: () => true, scope: null, reason: '', proven: true };
  const changed = changedScope(mod, config, projectRoot);
  if (changed) {
    const scope = new Set([...changed, ...untrackedFiles(projectRoot)]);
    return { kind: 'diff', isNew: (r) => scope.has(r), scope, reason: '', proven: true };
  }
  const g = gitProof(projectRoot, config);
  if (g.proven) return { kind: 'git', isNew: g.isNew, scope: null, reason: g.reason, proven: true };
  return { kind: 'unproven', isNew: () => true, scope: null, reason: g.reason, proven: false };
}

module.exports = { NO_GIT, changedScope, gitProof, migrationNewness, untrackedFiles };
