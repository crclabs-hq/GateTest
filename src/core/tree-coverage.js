'use strict';

/**
 * TREE COVERAGE — the one definition of "the tree this run was given is
 * declared incomplete" (hosted scans over a capped file read).
 *
 * A hosted scan normally reads the whole tree through the git host's archive (up to
 * `maxFiles`). Only when that archive could not be read does it fall back to a capped
 * per-file sample (`maxBlobReads`, 200 of 6,101 for this repo on 2026-11-14): an
 * EXCEPTION, never the expected state, and the verdict says why (`coverageReason`).
 * The engine then runs on that sample. A check whose finding is "X is ABSENT" (no `.gitignore`, a name
 * missing from the example env file, no route handler for a health URL, no
 * sitemap, a link target that does not exist) is then wrong in a specific way:
 * the thing was simply not fetched. Such a finding, at error severity, closed
 * the git host's merge gate on files the scan never read.
 *
 * The runner is given the fact as an engine option, `coverage`:
 *
 *   new GateTest(root, { hosted: true,
 *     coverage: { truncated: true, filesAnalysed: 200, filesInRepo: 6101 } })
 *
 * It reaches a module as `config._runnerOptions.coverage` (and the summary as
 * `summary.coverage`). Absent or `truncated !== true` means a complete tree:
 * every local, CLI and CI run, so their findings are unchanged.
 *
 * A module that asserts absence calls `BaseModule._absence(...)` (which uses
 * this file) instead of `result.addCheck(name, false, ...)`; on a partial tree
 * the finding becomes ONE "not checked" note per module naming the count
 * ("200 of 6101 files read"), never a pass and never a blocking error.
 * Presence findings (a bad line in a file that WAS read) never call it.
 *
 * A COMPLETE read can still lack a file: the hosted loader drops lockfiles, minified bundles and
 * source maps. The option's `treePaths` lists the whole repository tree, and an absence rule that
 * names the file it expects (`_absence(..., expects)`) reports NOT CHECKED when the tree lists it
 * (`presentButUnread`): present in the repository, not read.
 */

/** A non-negative integer, or null. */
function wholeNumber(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null;
}

/** Repo-relative, forward-slash, no leading "./" — the one spelling of a tree path. */
function treePath(p) {
  return typeof p === 'string' ? p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '') : '';
}

/**
 * The coverage fact in its one shape, or null when the caller declared nothing.
 * Accepts the raw option (`{ truncated, filesAnalysed, filesInRepo, treePaths }`).
 *
 * `truncated: true` declares the tree incomplete (a capped file read). `treePaths` is the whole
 * repository tree the loader listed, whether or not each file was read: a hosted loader also
 * drops lockfiles, minified bundles and source maps before the engine sees them, so a file can be
 * missing from the workspace on a COMPLETE read. Presence is judged from this list
 * (`presentButUnread`), never from the workspace alone.
 *
 * `unreadReasons` ({ path: sentence }) says why a listed lockfile was not handed over: a rule that needs the
 * file reports that reason (`unreadReasonsOf`), not "absent".
 *
 * @param {object|null|undefined} raw
 * @returns {{ truncated: boolean, filesAnalysed: number|null, filesInRepo: number|null, treePaths: Set<string>|null, unreadReasons?: Map<string, string> } | null}
 */
function normaliseCoverage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const truncated = raw.truncated === true;
  const list = Array.isArray(raw.treePaths) ? raw.treePaths : raw.treePaths instanceof Set ? [...raw.treePaths] : null;
  const treePaths = list ? new Set(list.map(treePath).filter(Boolean)) : null;
  if (!truncated && !treePaths) return null;
  const given = raw.unreadReasons && typeof raw.unreadReasons === 'object' ? raw.unreadReasons : null;
  const pairs = given ? (given instanceof Map ? [...given] : Object.entries(given)).filter(([p, why]) => treePath(p) && typeof why === 'string' && why) : [];
  return { truncated, filesAnalysed: wholeNumber(raw.filesAnalysed), filesInRepo: wholeNumber(raw.filesInRepo), treePaths, ...(pairs.length ? { unreadReasons: new Map(pairs.map(([p, why]) => [treePath(p), why.slice(0, 200)])) } : {}) };
}

/**
 * Read the coverage fact from engine options, a module config
 * (`config._runnerOptions.coverage`) or an options-bearing object.
 *
 * @param {object|null|undefined} source
 * @returns {ReturnType<typeof normaliseCoverage>}
 */
function coverageOf(source) {
  if (!source || typeof source !== 'object') return null;
  const direct = normaliseCoverage(source.coverage);
  if (direct) return direct;
  const opts = source._runnerOptions;
  return opts && typeof opts === 'object' ? normaliseCoverage(opts.coverage) : null;
}

/** Is the tree this run was given declared incomplete? */
function isPartialTree(source) {
  const c = coverageOf(source);
  return c !== null && c.truncated === true;
}

/**
 * Of these repo-relative paths, the ones the loader's tree lists: they exist in the repository
 * even though the workspace has no such file (loader-excluded, unread). A rule that found a file
 * absent asks this before filing "X is missing". Empty without a tree list, or when none is listed.
 *
 * @param {object|null|undefined} source
 * @param {string[]} rels
 * @returns {string[]}
 */
function presentButUnread(source, rels) {
  const c = coverageOf(source);
  if (!c || !c.treePaths || !Array.isArray(rels)) return [];
  return rels.map(treePath).filter((r) => r && c.treePaths.has(r));
}

/** Every listed file the loader gave a reason for not reading: `[path, sentence]` in path order; empty without reasons. */
function unreadReasonsOf(source) {
  const c = coverageOf(source);
  return c && c.unreadReasons ? [...c.unreadReasons].sort((a, b) => (a[0] < b[0] ? -1 : 1)) : [];
}

/** The coverage fact without the tree list: what a result or a verdict carries. */
function publicCoverage(source) {
  const c = coverageOf(source);
  if (!c || !c.truncated) return null;
  return { truncated: true, filesAnalysed: c.filesAnalysed, filesInRepo: c.filesInRepo };
}

/**
 * "200 of 6101 files read", or "only part of the repository was read" when the
 * counts are unknown. Empty string for a complete tree.
 */
function partialTreeCounts(source) {
  const c = coverageOf(source);
  if (!c || !c.truncated) return '';
  if (c.filesAnalysed !== null && c.filesInRepo !== null) return `${c.filesAnalysed} of ${c.filesInRepo} files read`;
  return 'only part of the repository was read';
}

module.exports = { normaliseCoverage, coverageOf, isPartialTree, presentButUnread, unreadReasonsOf, publicCoverage, partialTreeCounts };
