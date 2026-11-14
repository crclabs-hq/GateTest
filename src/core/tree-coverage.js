'use strict';

/**
 * TREE COVERAGE — the one definition of "the tree this run was given is
 * declared incomplete" (hosted scans over a capped file read).
 *
 * A hosted scan reads at most N files of a repository (`maxBlobReads`, 200 of
 * 6,101 for this repo on 2026-11-14) and runs the whole engine on that
 * sample. A check whose finding is "X is ABSENT" (no `.gitignore`, a name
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
 */

/** A non-negative integer, or null. */
function wholeNumber(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null;
}

/**
 * The coverage fact in its one shape, or null for a complete tree.
 * Accepts the raw option (`{ truncated, filesAnalysed, filesInRepo }`).
 *
 * @param {object|null|undefined} raw
 * @returns {{ truncated: true, filesAnalysed: number|null, filesInRepo: number|null } | null}
 */
function normaliseCoverage(raw) {
  if (!raw || typeof raw !== 'object' || raw.truncated !== true) return null;
  return { truncated: true, filesAnalysed: wholeNumber(raw.filesAnalysed), filesInRepo: wholeNumber(raw.filesInRepo) };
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
  return coverageOf(source) !== null;
}

/**
 * "200 of 6101 files read", or "only part of the repository was read" when the
 * counts are unknown. Empty string for a complete tree.
 */
function partialTreeCounts(source) {
  const c = coverageOf(source);
  if (!c) return '';
  if (c.filesAnalysed !== null && c.filesInRepo !== null) return `${c.filesAnalysed} of ${c.filesInRepo} files read`;
  return 'only part of the repository was read';
}

module.exports = { normaliseCoverage, coverageOf, isPartialTree, partialTreeCounts };
