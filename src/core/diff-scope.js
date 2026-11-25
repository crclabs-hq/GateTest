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
 * A change over the limit above, or one that deletes a file, stays DIFF-scoped (every changed file is
 * scanned; neighbours only while they fit). A whole-tree run is the fallback ONLY for a repository small
 * enough to finish inside the hosted budget. Measured 2026-11-24 on the 2 vCPU box: merjax.com at ~3600
 * files finished a whole-tree scan in 196-221 s of a ~230 s budget, and at ~3846 files whole-tree scans
 * averaged 244 s (74 fallbacks in 3 days) and ran out of budget, while diff-scoped scans averaged 113 s.
 * Half the 3600-file measurement leaves the margin a slower queue day needs.
 */
const FULL_SCAN_MAX_FILES = 1800;

/** How many not-looked-for paths a sentence names before it says "and N more". */
const NOT_LOOKED_FOR_LISTED_MAX = 10;

/**
 * The deleted or renamed paths the import graph cannot find importers of: it follows JS/TS edges only
 * (import-graph.js `JS_EXTS`), so a deleted `.py`, `.go`, JSON, asset or config file has importers it
 * cannot see. The one definition of "resolvable by the graph" is the graph's own extension list.
 * @param {string[]} deleted repo-relative
 * @returns {string[]}
 */
function deletedNotResolvable(deleted) {
  const { JS_EXTS } = require('./import-graph');
  return (Array.isArray(deleted) ? deleted : []).filter((p) => !JS_EXTS.includes(path.extname(String(p)).toLowerCase()));
}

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
 * @param {boolean} [input.changedSetComplete] the changed list is exact and every changed text file was read
 *   (digests on both sides), whatever the cap cut. A capped repository is exactly the one a whole-tree run cannot
 *   finish inside the hosted time budget (Tallrig, 8336 files, 2026-11-22: inventory modules never started), so
 *   with a complete changed set the plan is `diff` and says `treeCapped`; without it a cap still means `full`.
 * @param {object} [input.env]
 * @returns {{scope:'diff', base:string, changed:string[], oversized?:true, deleted?:string[], deletedNotLookedFor?:string[], treeCapped?:true} | {scope:'full', reason:string}}
 */
function planDiffScope({ eligible, base, changed, deleted = [], filesInRepo, truncated = false, changedSetComplete = false, parentsUnknown = false, env = process.env }) {
  if (!diffScopeEnabled(env)) return { scope: 'full', reason: `switched off (${DIFF_SCOPE_ENV}=0)` };
  if (!eligible) return { scope: 'full', reason: 'this scan is not a free pull-request or branch scan' };
  if (!base) return { scope: 'full', reason: 'no base commit' };
  if (!Array.isArray(changed)) return { scope: 'full', reason: 'the base tree could not be compared' };
  if (truncated && changedSetComplete !== true) return { scope: 'full', reason: 'the repository is over the per-scan file cap' };
  if (changed.length === 0) return { scope: 'full', reason: 'no changed files found' };
  const unlooked = deletedNotResolvable(deleted);
  if (unlooked.length > 0 && filesInRepo < FULL_SCAN_MAX_FILES) return { scope: 'full', reason: `the change deletes or renames ${unlooked.length} file${unlooked.length === 1 ? '' : 's'} the import graph cannot follow (${unlooked.slice(0, 3).join(', ')}), so their importers can only be found by a full scan, and the whole repository (${filesInRepo} files) is small enough to scan in full` };
  const limit = diffScopeLimit(filesInRepo);
  const oversized = changed.length > limit;
  if (oversized && filesInRepo < FULL_SCAN_MAX_FILES) {
    // An over-limit change is the signature of a merge of the target branch into the PR branch whose
    // parents were not read: say so, so the full scan is not mistaken for a big PR.
    const why = parentsUnknown ? ` (the head commit's parents could not be read, so a merge of the target branch into this branch could not be ruled out)` : '';
    return { scope: 'full', reason: `${changed.length} changed files is over the diff-scope limit of ${limit}, and the whole repository (${filesInRepo} files) is small enough to scan in full${why}` };
  }
  return {
    scope: 'diff', base, changed: [...changed],
    ...(oversized ? { oversized: true } : {}),
    ...(deleted.length > 0 ? { deleted: [...deleted] } : {}),
    ...(unlooked.length > 0 ? { deletedNotLookedFor: unlooked } : {}),
    ...(truncated ? { treeCapped: true } : {}),
  };
}

/**
 * Where a scan's `baseSha` came from. Only the first may ever be rebased (baseForMergeHead); the others
 * are named so the executor and the tests say what they mean. An absent or unrecognised value is
 * `unknown`, which is never rebased.
 */
const BASE_SOURCES = Object.freeze({ PUSH_BEFORE: 'push-before', PR_BASE: 'pr-base', MERGE_BASE: 'merge-base', UNKNOWN: 'unknown' });

/** @param {unknown} v @returns {string} one of BASE_SOURCES, `unknown` for anything else */
function baseSourceName(v) {
  return Object.values(BASE_SOURCES).includes(/** @type {string} */ (v)) ? /** @type {string} */ (v) : BASE_SOURCES.UNKNOWN;
}

/**
 * The parent a merge head merged IN, when the base is the OTHER parent and the base is known to be the
 * branch's previous tip: the CANDIDATE for baseForMergeHead, still unproven. Null in every other case
 * (no base, not a push-before base, not exactly two parents, the base is not one of them).
 *
 * @param {{ base: string|null, baseSource?: string|null, parents: string[]|null }} input
 * @returns {string|null} the other parent's sha, lower-cased
 */
function mergedInParent({ base, baseSource, parents }) {
  if (!base || baseSource !== BASE_SOURCES.PUSH_BEFORE) return null;
  if (!Array.isArray(parents) || parents.length !== 2) return null;
  const lower = parents.map((p) => String(p).toLowerCase());
  const b = String(base).toLowerCase();
  if (!lower.includes(b)) return null;
  const other = lower.find((p) => p !== b);
  return other || null;
}

/**
 * The base a pull-request scan compares its head against, when the head is a MERGE commit.
 *
 * Narrowing the scope must be PROVEN correct; whenever anything is unknown the base is returned as is
 * (a wider diff, or the whole tree: slower, never a false green). A push's `baseSha` is the branch's
 * previous tip (post-receive's oldSha; GitHub `push.before`). When the new head merges the target branch
 * into the PR branch, the head's tree holds every file the target branch moved, so `previous tip ->
 * head` is the target branch's work plus the PR's: hundreds of files, over the diff-scope limit, a
 * whole-tree scan (Merjax PR 9810 head abf0d11b49: 67 of 83 modules, 5,600+ issues). The PR's own
 * change is the head against the side merged IN. Two guards, both required:
 *
 *   1. the base is the push's previous tip (`baseSource === 'push-before'`), never a PR base sha or a
 *      merge-base: for M = merge(prTip, mainTip) both of those ARE mainTip, and swapping it for prTip
 *      would diff main's new work and leave the PR's own files unread (the false green);
 *   2. the merged-in parent is PROVEN to be on the target branch (`otherParentOnTarget === true`, from
 *      the host: it is the target tip or an ancestor of it). A topic branch merged into the PR is not
 *      on the target, and its changes still need reading.
 *
 * @param {{ base: string|null, baseSource?: string|null, parents: string[]|null, otherParentOnTarget?: boolean|null }} input
 * @returns {{ base: string|null, mergedIn: string|null, replaced: string|null }}
 */
function baseForMergeHead({ base, baseSource, parents, otherParentOnTarget }) {
  const none = { base, mergedIn: null, replaced: null };
  const other = mergedInParent({ base, baseSource, parents });
  if (!other || otherParentOnTarget !== true) return none;
  return { base: other, mergedIn: other, replaced: String(base).toLowerCase() };
}

/**
 * The scan set: the changed files plus every source file that imports one or
 * is imported by one (one hop, every edge kind). Two hops are not followed:
 * the ADR names what that loses.
 *
 * With `limit` (the scan-set size above which narrowing is not worth it) a set over the limit is
 * BOUNDED, never abandoned for a whole-repository run: every changed file stays, and the nearest
 * neighbours fill the rest, ranked by import distance. Every neighbour is one hop away, so the rank
 * within the hop is how many changed files it is directly tied to (an importer or importee of more
 * of the change is nearer to it), then path order, so the same input always gives the same set.
 * `neighboursTotal` is the whole one-hop count, so a surface can say "M of N checked".
 *
 * @param {string} projectRoot
 * @param {string[]} changed repo-relative
 * @param {{limit?: number, deleted?: string[]}} [opts] `deleted`: repo-relative paths removed or renamed by the change
 * @returns {{ scanSet: string[], changed: string[], neighbours: string[], neighboursTotal: number, bounded: boolean }}
 */
function expandOneHop(projectRoot, changed, opts = {}) {
  const { buildImportGraph, reverseGraph, collectSourceFiles } = require('./import-graph');
  // A deleted or renamed path is not in the head tree, so nothing resolves to it. It joins the file set
  // as an absent entry: the ONE resolver then finds every head file whose specifier names it.
  const deleted = Array.isArray(opts.deleted) ? opts.deleted : [];
  const deletedAbs = deleted.map((rel) => path.resolve(projectRoot, rel));
  const graph = buildImportGraph({ projectRoot, ...(deletedAbs.length ? { files: [...collectSourceFiles(projectRoot), ...deletedAbs] } : {}) });
  const importersOf = reverseGraph(graph.fullGraph);
  const own = new Set(changed);
  // Every head file that imports a deleted path must be scanned: the change broke it without touching it.
  const deletedImporters = new Set();
  for (const abs of deletedAbs) for (const from of importersOf.get(abs) || []) {
    const r = graph.rel(from);
    if (!own.has(r) && !deletedAbs.includes(from)) deletedImporters.add(r);
  }
  const required = [...deletedImporters].sort();
  const mustHave = new Set([...changed, ...required]);
  const ties = new Map();
  for (const rel of changed) {
    const abs = path.resolve(projectRoot, rel);
    const touched = new Set();
    for (const to of graph.fullGraph.get(abs) || []) touched.add(graph.rel(to));
    for (const from of importersOf.get(abs) || []) touched.add(graph.rel(from));
    for (const n of touched) if (!mustHave.has(n)) ties.set(n, (ties.get(n) || 0) + 1);
  }
  const all = [...ties.keys()].sort((a, b) => (ties.get(b) - ties.get(a)) || (a < b ? -1 : a > b ? 1 : 0));
  const limit = opts && Number.isFinite(opts.limit) ? opts.limit : Infinity;
  const room = Math.max(0, limit - mustHave.size);
  const bounded = mustHave.size + all.length > limit;
  const kept = bounded ? all.slice(0, room) : all;
  const extra = [...kept].sort();
  return { scanSet: [...changed, ...required, ...extra], changed: [...changed], neighbours: [...required, ...extra], deletedImporters: required, neighboursTotal: all.length + required.length, bounded };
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
 * @param {{changedFiles:number, neighbourFiles:number, filesNotChecked:number, repoWideChecks:{ranWholeTree:string[], notRun:string[]}, treeCapped?:boolean, filesRead?:number, filesInTree?:number}} d
 */
function diffScopeSentence(d) {
  const n = d.changedFiles;
  const near = d.neighbourFiles > 0 ? ` and ${d.neighbourFiles} importing or imported file${d.neighbourFiles === 1 ? '' : 's'}` : '';
  const ran = d.repoWideChecks.ranWholeTree.length;
  const notRun = d.repoWideChecks.notRun.length;
  const bound = d.bounded === true && typeof d.neighboursTotal === 'number'
    ? `; ${d.neighbourFiles} of ${d.neighboursTotal} one-hop neighbours checked (nearest by import distance)` : '';
  const cap = d.treeCapped === true && Number.isFinite(d.filesRead) && Number.isFinite(d.filesInTree)
    ? `; the repository is over the per-scan file cap: importing or imported files were looked for only among the ${d.filesRead} of ${d.filesInTree} files read, and the other ${Math.max(0, d.filesInTree - d.filesRead)} were never read` : '';
  const over = d.oversized === true
    ? `; ${n} changed files is over the diff-scope limit of ${d.limit}, so every changed file was scanned and neighbours were limited to ${d.neighbourFiles}` : '';
  const del = Array.isArray(d.deletedImporters) && d.deletedImporters.length > 0
    ? `; ${d.deletedImporters.length} file${d.deletedImporters.length === 1 ? '' : 's'} importing a deleted or renamed path scanned` : '';
  const nl = Array.isArray(d.deletedNotLookedFor) && d.deletedNotLookedFor.length > 0
    ? `; importers of ${d.deletedNotLookedFor.length} deleted non-JS file${d.deletedNotLookedFor.length === 1 ? '' : 's'} were not looked for: ${d.deletedNotLookedFor.slice(0, NOT_LOOKED_FOR_LISTED_MAX).join(', ')}${d.deletedNotLookedFor.length > NOT_LOOKED_FOR_LISTED_MAX ? ` and ${d.deletedNotLookedFor.length - NOT_LOOKED_FOR_LISTED_MAX} more` : ''}` : '';
  const wide = `${ran} repo-wide check${ran === 1 ? '' : 's'} ran on the whole tree` + (notRun > 0 ? ` and ${notRun} ${notRun === 1 ? 'was' : 'were'} not run` : '');
  return `diff-scoped: ${n} changed file${n === 1 ? '' : 's'}${near} checked${over}${del}${nl}${bound}${cap}; ${wide}; the other ${d.filesNotChecked} file${d.filesNotChecked === 1 ? ' was' : 's were'} outside this scan`;
}

module.exports = { DEFAULT_BRANCH_NAMES, defaultBranchName, diffScopeRowDecision, diffScopeLimit, isDiffScopeRow, DIFF_SCOPE_ENV, MAX_CHANGED_FILES, MAX_CHANGED_FRACTION, FULL_SCAN_MAX_FILES, deletedNotResolvable, diffScopeEnabled, planDiffScope, baseForMergeHead, mergedInParent, BASE_SOURCES, baseSourceName, expandOneHop, repoWideModules, diffScopeSentence };
