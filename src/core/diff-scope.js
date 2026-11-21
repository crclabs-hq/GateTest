'use strict';

/**
 * DIFF SCOPE — the one definition of "this hosted scan checks the change, not
 * the whole repository" (ADR-020).
 *
 * The engine already has a diff mode (`options.diffOnly` + `options.changedFiles`,
 * runner.js): `_collectFiles` narrows every module that walks through it, and
 * `_scopeResultToChangedFiles` holds the rest to their own promise afterwards.
 * This file adds the three decisions a HOSTED scan needs on top of it:
 *
 *   1. planDiffScope   - diff or full, and why (a fallback is always named)
 *   2. expandOneHop    - the files a change can break without touching them:
 *                        its direct importers and importees, from the ONE
 *                        import graph (import-graph.js, never re-derived)
 *   3. repoWideModules - the modules that cannot be narrowed by file and ran
 *                        on the whole tree, so the report can say so
 *
 * Nothing here reads a repository host: callers hand in the changed paths.
 */

const path = require('path');

/** The off switch. Unset or anything but 0/off/false means ON (built means on). */
const DIFF_SCOPE_ENV = 'GATETEST_HOSTED_DIFF_SCOPE';

/** A change this large is not worth narrowing: the full scan is the honest answer. */
const MAX_CHANGED_FILES = 150;
const MAX_CHANGED_FRACTION = 0.25;

/**
 * Branch names that are treated as a default branch when the event does not say which branch is the
 * default (neither the Merjax merge-gate body nor the GitHub push carries it, 2026-11-18: events-push.js
 * `normaliseLegacyPayload`). A push to one of these is NEVER diff-scoped, so the default branch stays
 * fully covered. The list errs toward full scans: a feature branch with one of these names just gets a
 * full scan. Replace it with the repository's recorded default when the event carries one.
 */
const DEFAULT_BRANCH_NAMES = Object.freeze(['main', 'master', 'trunk', 'develop', 'development', 'dev', 'production', 'prod', 'stable', 'release']);

/**
 * A branch name from an event's `defaultBranch` (Merjax) or `repository.default_branch` (GitHub), or null
 * when absent or not a plausible branch name. A leading `refs/heads/` is stripped.
 * @param {unknown} v
 * @returns {string|null}
 */
function defaultBranchName(v) {
  if (typeof v !== 'string') return null;
  const name = v.trim().replace(/^refs\/heads\//, '');
  return /^[A-Za-z0-9._/-]{1,200}$/.test(name) && !name.includes('..') ? name : null;
}

/**
 * Is this queue row the kind that may be diff-scoped, and which rule decided? A pull-request row, or a
 * row for a `refs/heads/<name>` head that is not the default branch. The repository's REAL default branch
 * decides whenever the event carried one (`defaultBranch`); only when it is unknown does the name list
 * above stand in. The merge gate's body has no PR number but carries `baseSha`, the merge-base with the
 * default branch. Tags and other refs: never. The base sha itself is checked by `planDiffScope`.
 *
 * @param {{ pullRequestNumber?: number|null, ref?: string|null, defaultBranch?: unknown }} row
 * @returns {{ eligible: boolean, decidedBy: 'pull-request'|'default-branch'|'name-list'|'not-a-branch' }}
 */
function diffScopeRowDecision(row) {
  const pr = Number(row && row.pullRequestNumber);
  if (Number.isInteger(pr) && pr > 0) return { eligible: true, decidedBy: 'pull-request' };
  const m = /^refs\/heads\/(.+)$/.exec(String((row && row.ref) || ''));
  if (!m) return { eligible: false, decidedBy: 'not-a-branch' };
  const known = defaultBranchName(row && row.defaultBranch);
  if (known) return { eligible: m[1] !== known, decidedBy: 'default-branch' };
  return { eligible: !DEFAULT_BRANCH_NAMES.includes(m[1].toLowerCase()), decidedBy: 'name-list' };
}

function isDiffScopeRow(row) {
  return diffScopeRowDecision(row).eligible;
}

/** The size above which a change (or its one-hop scan set) is not worth narrowing. */
function diffScopeLimit(filesInRepo) {
  return Math.min(MAX_CHANGED_FILES, Math.max(1, Math.floor(filesInRepo * MAX_CHANGED_FRACTION)));
}

function diffScopeEnabled(env = process.env) {
  const v = String((env && env[DIFF_SCOPE_ENV]) || '').trim().toLowerCase();
  return !(v === '0' || v === 'off' || v === 'false');
}

/**
 * @param {object} input
 * @param {boolean} input.eligible       the caller's row rules (PR row, free path); false = full
 * @param {string|null} input.base       the base commit sha, or null when unknown
 * @param {string[]|null} input.changed  repo-relative paths added or modified; null = could not be computed
 * @param {string[]} [input.deleted]     repo-relative paths present at base and absent at head
 * @param {number} input.filesInRepo
 * @param {boolean} [input.truncated]    the head read was capped
 * @param {boolean} [input.parentsUnknown] the head's parents could not be read (names itself in an over-limit fallback)
 * @param {object} [input.env]
 * @returns {{scope:'diff', base:string, changed:string[]} | {scope:'full', reason:string}}
 */
function planDiffScope({ eligible, base, changed, deleted = [], filesInRepo, truncated = false, parentsUnknown = false, env = process.env }) {
  if (!diffScopeEnabled(env)) return { scope: 'full', reason: `switched off (${DIFF_SCOPE_ENV}=0)` };
  if (!eligible) return { scope: 'full', reason: 'this scan is not a free pull-request or branch scan' };
  if (!base) return { scope: 'full', reason: 'no base commit' };
  if (!Array.isArray(changed)) return { scope: 'full', reason: 'the base tree could not be compared' };
  if (truncated) return { scope: 'full', reason: 'the repository is over the per-scan file cap' };
  if (changed.length === 0) return { scope: 'full', reason: 'no changed files found' };
  if (deleted.length > 0) return { scope: 'full', reason: 'the change deletes or renames files' };
  const limit = diffScopeLimit(filesInRepo);
  if (changed.length > limit) {
    // An over-limit change is the signature of a merge of the target branch into the PR branch whose
    // parents were not read: say so, so the full scan is not mistaken for a big PR.
    const why = parentsUnknown ? ` (the head commit's parents could not be read, so a merge of the target branch into this branch could not be ruled out)` : '';
    return { scope: 'full', reason: `${changed.length} changed files is over the diff-scope limit of ${limit}${why}` };
  }
  return { scope: 'diff', base, changed: [...changed] };
}

/**
 * The base a pull-request scan compares its head against, when the head is a MERGE commit.
 *
 * A push's `baseSha` is the branch's previous tip (post-receive's oldSha; GitHub `push.before`). When the
 * new head merges the target branch into the PR branch, the head's tree holds every file the target
 * branch moved, so `previous tip -> head` is the target branch's work plus the PR's: hundreds of files,
 * over the diff-scope limit, a whole-tree scan (Merjax PR 9810 head abf0d11b49: 67 of 83 modules, 5,600+
 * issues). The PR's own change is the head against the side that was merged IN: when the base is one of
 * the head's parents and the head has another, that other parent is the base. Any other base (a PR's
 * target tip from a `pull_request` event, a merge-base, an ordinary one-parent head) is returned as is.
 *
 * @param {{ base: string|null, parents: string[]|null }} input  parents = the head commit's parent shas
 * @returns {{ base: string|null, mergedIn: string|null, replaced: string|null }}
 */
function baseForMergeHead({ base, parents }) {
  const none = { base, mergedIn: null, replaced: null };
  if (!base || !Array.isArray(parents) || parents.length < 2) return none;
  const lower = parents.map((p) => String(p).toLowerCase());
  if (!lower.includes(String(base).toLowerCase())) return none;
  const other = lower.find((p) => p !== String(base).toLowerCase());
  return other ? { base: other, mergedIn: other, replaced: String(base).toLowerCase() } : none;
}

/**
 * The scan set: the changed files plus every source file that imports one or
 * is imported by one (one hop, every edge kind). Two hops are not followed:
 * the ADR names what that loses.
 *
 * @param {string} projectRoot
 * @param {string[]} changed repo-relative
 * @returns {{ scanSet: string[], changed: string[], neighbours: string[] }}
 */
function expandOneHop(projectRoot, changed) {
  const { buildImportGraph, reverseGraph } = require('./import-graph');
  const graph = buildImportGraph({ projectRoot });
  const importersOf = reverseGraph(graph.fullGraph);
  const own = new Set(changed);
  const neighbours = new Set();
  for (const rel of changed) {
    const abs = path.resolve(projectRoot, rel);
    for (const to of graph.fullGraph.get(abs) || []) neighbours.add(graph.rel(to));
    for (const from of importersOf.get(abs) || []) neighbours.add(graph.rel(from));
  }
  for (const f of own) neighbours.delete(f);
  const extra = [...neighbours].sort();
  return { scanSet: [...changed, ...extra], changed: [...changed], neighbours: extra };
}

/**
 * The modules that ran over the WHOLE tree and were held to the change
 * afterwards: those that opt out of the file narrowing (`_respectsIncremental
 * === false`) and the engine's own `incremental.skipList` (graph analyses).
 *
 * @param {string[]} ranNames
 * @param {(name:string)=>object|null} instanceOf
 * @param {string[]} skipList
 */
function repoWideModules(ranNames, instanceOf, skipList = []) {
  const skip = new Set(skipList);
  return ranNames.filter((name) => {
    if (skip.has(name)) return true;
    let mod = null;
    try { mod = instanceOf(name); } catch { mod = null; } // error-ok: an unloadable module is not claimed repo-wide
    return Boolean(mod) && mod._respectsIncremental === false;
  });
}

/**
 * The words every surface prints (one sentence, one home). It never uses the
 * git host's "could not be read" wording: diff scope is a scope, not a failed
 * read, and the host treats that wording as a could-not-judge verdict.
 *
 * @param {{changedFiles:number, neighbourFiles:number, filesNotChecked:number, repoWideChecks:{ranWholeTree:string[], notRun:string[]}}} d
 */
function diffScopeSentence(d) {
  const n = d.changedFiles;
  const near = d.neighbourFiles > 0 ? ` and ${d.neighbourFiles} importing or imported file${d.neighbourFiles === 1 ? '' : 's'}` : '';
  const ran = d.repoWideChecks.ranWholeTree.length;
  const notRun = d.repoWideChecks.notRun.length;
  const wide = `${ran} repo-wide check${ran === 1 ? '' : 's'} ran on the whole tree` + (notRun > 0 ? ` and ${notRun} ${notRun === 1 ? 'was' : 'were'} not run` : '');
  return `diff-scoped: ${n} changed file${n === 1 ? '' : 's'}${near} checked; ${wide}; the other ${d.filesNotChecked} file${d.filesNotChecked === 1 ? ' was' : 's were'} outside this scan`;
}

module.exports = { DEFAULT_BRANCH_NAMES, defaultBranchName, diffScopeRowDecision, diffScopeLimit, isDiffScopeRow, DIFF_SCOPE_ENV, MAX_CHANGED_FILES, MAX_CHANGED_FRACTION, diffScopeEnabled, planDiffScope, baseForMergeHead, expandOneHop, repoWideModules, diffScopeSentence };
