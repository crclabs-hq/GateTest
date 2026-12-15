'use strict';
/**
 * Monorepo path filters — `.gatetest.json`:
 *
 *   "paths": { "include": ["packages/api/**"], "exclude": ["**\/fixtures/**"] }
 *
 * One definition of "is this path in scope for this repository's gate"
 * (Doctrine §4), applied at the one seam every module's file set passes
 * through (`BaseModule._collectFiles`) and, for modules with their own
 * lookups, to their findings at the runner. A bare directory (`packages/api`)
 * means everything under it; globs use the same grammar as workspace
 * patterns (`*` one segment, `**` any depth; a double-star segment before a slash
 * also matches zero directories, as in gitignore, so a leading fixtures pattern covers a root
 * `fixtures/`). Exclude wins over include.
 * With neither key set there is no filter and nothing changes (the Fifty,
 * move 27).
 */

const { globToRegExp } = require('./workspaces');
const { MAX_PATTERN, normalizeGlob } = require('./glob-match');

/**
 * Patterns -> compiled globs. A pattern longer than the matcher's bound (glob-match.js
 * `MAX_PATTERN`) never matches (`capped`); when `report` is given, each such pattern is
 * pushed to it once as `{kind, index, length, message}` (`index` is 1-based in the
 * configured list) so the report can say it was not applied (Doctrine #1, #6).
 */
function compile(patterns, report, kind) {
  const out = [];
  const list = Array.isArray(patterns) ? patterns : [];
  list.forEach((raw, idx) => {
    if (typeof raw !== 'string') return;
    const g = normalizeGlob(raw);
    if (!g) return;
    // A bare directory: the directory and everything below it.
    const globs = /[*?]/.test(g) ? [globToRegExp(g)] : [globToRegExp(g), globToRegExp(`${g}/**`)];
    out.push(...globs);
    if (report && globs.some((x) => x.capped)) report.push(notApplied(kind, idx + 1, Math.max(...globs.map((x) => x.source.length))));
  });
  return out;
}

function notApplied(kind, index, length) {
  const effect = kind === 'include' ? 'files it names are outside the scan scope' : 'files it names stay in scope';
  return {
    kind, index, length,
    message: `paths.${kind} pattern ${index} is longer than ${MAX_PATTERN.toLocaleString('en-US')} characters and was not applied (${effect})`,
  };
}

/**
 * @param {object} config  a GateTestConfig (or anything with .get)
 * @returns {{include:object[], exclude:object[], raw:{include:string[], exclude:string[]}, notApplied:object[]}|null}
 *   `notApplied`: over-cap patterns (empty when none); the consumer that reports the filter prints each `message`.
 */
function readPathFilter(config) {
  const paths = config && typeof config.get === 'function' ? config.get('paths') : null;
  const include = paths && Array.isArray(paths.include) ? paths.include.filter((s) => typeof s === 'string' && s.trim()) : [];
  const exclude = paths && Array.isArray(paths.exclude) ? paths.exclude.filter((s) => typeof s === 'string' && s.trim()) : [];
  if (include.length === 0 && exclude.length === 0) return null;
  const report = [];
  return { include: compile(include, report, 'include'), exclude: compile(exclude, report, 'exclude'), raw: { include, exclude }, notApplied: report };
}

/** `rel` is '/'-joined and relative to the project root. */
function pathInScope(filter, rel) {
  if (!filter) return true;
  const p = String(rel).replace(/\\/g, '/').replace(/^\.\//, '');
  if (filter.exclude.some((re) => re.test(p))) return false;
  if (filter.include.length === 0) return true;
  return filter.include.some((re) => re.test(p));
}

module.exports = { readPathFilter, pathInScope, compilePatterns: compile };
