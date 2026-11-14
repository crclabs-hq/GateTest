'use strict';

/**
 * Glob and robots.txt pattern matching — the one definition (doctrine #4),
 * and it never builds a RegExp from pattern text.
 *
 * Why: the text of a workspace glob (package.json, pnpm-workspace.yaml,
 * lerna.json, .gatetest.json `paths`) and of a robots.txt rule comes from the
 * repository or site being scanned. Turned into a regular expression,
 * `a*a*a*a*b` or `a?a?a?...b` backtracks exponentially and stalls the hosted
 * worker (measured: five stars against 250 characters took more than 15 s).
 * The matcher here is the iterative two-pointer wildcard algorithm with a
 * single-star backtrack point: at most about (pattern length x input length)
 * steps, no recursion, one algorithm for every caller. `**` runs over whole
 * path segments by a row dynamic programme, so two hundred `**` cost two
 * hundred rows, not 2^200 paths.
 *
 * Glob grammar (workspace globs, `paths` include/exclude):
 *   `*`   any run of characters inside one segment (never `/`), may be empty
 *   `?`   exactly one character inside one segment (never `/`)
 *   `**`  as a whole segment: one or more whole path segments (kept from the
 *         previous implementation; pass { globstarMin: 0 } for zero or more)
 *   anything else is literal, including `[`, `]`, `{`, `}`, `!`, `(`, `)`.
 * Robots grammar (RFC 9309): `*` any run of characters including `/`, a
 * trailing `$` anchors the end, otherwise the rule is a prefix match.
 *
 * Bounds (second line of defence; every overflow sets `budget.capped` so a
 * caller can say NOT CHECKED instead of passing silently):
 *   glob pattern <= 1,024, name <= 4,096, path <= 8,192 => no match;
 *   robots wildcard pattern <= 1,024 => no match (the rule is ignored, the
 *   existing "a rule that does not match does not apply" direction); a longer
 *   path is truncated to 8,192 for an unanchored rule and fails an anchored one.
 *   A robots rule with no `*` is linear and is never capped.
 */

const MAX_PATTERN = 1024;
const MAX_NAME = 4096;
const MAX_PATH = 8192;

const SLASH = 47;
const STAR = 42;
const QMARK = 63;

const newBudget = () => ({ steps: 0, capped: false });

/**
 * Iterative wildcard core. `single` makes `?` match one character; `prefix`
 * accepts as soon as the pattern is exhausted; `barred(code)` names the
 * characters `*` and `?` may not consume.
 */
function wild(p, t, opts, b) {
  const { single, prefix, barred } = opts;
  const pl = p.length;
  const tl = t.length;
  let pi = 0;
  let ti = 0;
  let sp = -1; // pattern index of the last `*`
  let st = 0; // text index that last `*` has consumed up to
  for (;;) {
    b.steps += 1;
    if (pi === pl) {
      if (prefix || ti === tl) return true;
    } else {
      const c = p.charCodeAt(pi);
      if (c === STAR) { sp = pi; pi += 1; st = ti; continue; }
      if (ti < tl) {
        const tc = t.charCodeAt(ti);
        if (c === tc || (single && c === QMARK && !barred(tc))) { pi += 1; ti += 1; continue; }
      }
    }
    // mismatch: let the last `*` swallow one more character, or fail
    if (sp < 0 || st >= tl || barred(t.charCodeAt(st))) return false;
    st += 1;
    ti = st;
    pi = sp + 1;
  }
}

const GLOB_OPTS = { single: true, prefix: false, barred: (c) => c === SLASH };

/** One path segment against one glob segment. */
function matchSegment(pattern, name, budget) {
  const b = budget || newBudget();
  if (typeof pattern !== 'string' || typeof name !== 'string') return false;
  if (pattern.length > MAX_PATTERN || name.length > MAX_NAME) { b.capped = true; return false; }
  return wild(pattern, name, GLOB_OPTS, b);
}

/** `\` to `/`, drop a leading `./` and trailing `/`: the form every caller used. */
function normalizeGlob(glob) {
  return String(glob).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

/** One `**` row: from the set of reachable path positions to those after one-or-more (or zero-or-more) segments. */
function globstarRow(cur, ts, min) {
  const next = new Array(ts.length + 1).fill(false);
  for (let k = 0; k <= ts.length; k += 1) {
    if (min === 0 && cur[k]) next[k] = true;
    else if (k > 0 && ts[k - 1] !== '' && (cur[k - 1] || next[k - 1])) next[k] = true;
  }
  return next;
}

/**
 * `/`-separated path against a glob. `pattern` must already be normalised
 * (`normalizeGlob`); the path is used as given, as before.
 */
function matchPath(pattern, path, budget, opts) {
  const b = budget || newBudget();
  if (typeof pattern !== 'string' || typeof path !== 'string') return false;
  if (pattern.length > MAX_PATTERN || path.length > MAX_PATH) { b.capped = true; return false; }
  const min = opts && opts.globstarMin === 0 ? 0 : 1;
  const ts = path.split('/');
  let cur = new Array(ts.length + 1).fill(false);
  cur[0] = true;
  for (const seg of pattern.split('/')) {
    b.steps += ts.length + 1;
    let next;
    if (seg === '**') next = globstarRow(cur, ts, min);
    else {
      next = new Array(ts.length + 1).fill(false);
      for (let j = 0; j < ts.length; j += 1) {
        if (cur[j] && wild(seg, ts[j], GLOB_OPTS, b)) next[j + 1] = true;
      }
    }
    if (!next.includes(true)) return false;
    cur = next;
  }
  return cur[ts.length];
}

/**
 * A compiled glob: `{ test(path), source, capped }`. It duck-types the one
 * method callers used on the old RegExp (`.test`); it is not a RegExp.
 */
function compileGlob(glob, opts) {
  const source = normalizeGlob(glob);
  const capped = source.length > MAX_PATTERN;
  return {
    source,
    capped,
    test: (path, budget) => (capped ? false : matchPath(source, String(path), budget, opts)),
  };
}

// Newlines are the characters the old `.*` could not cross; kept as they were.
const ROBOTS_BARRED = (c) => c === 10 || c === 13 || c === 0x2028 || c === 0x2029;
const ROBOTS_PREFIX = { single: false, prefix: true, barred: ROBOTS_BARRED };
const ROBOTS_ANCHORED = { single: false, prefix: false, barred: ROBOTS_BARRED };

/**
 * RFC 9309 rule match. `body` and `path` are already encoding-normalised by the
 * caller (robots-txt.js owns that); `anchored` is the trailing `$`.
 */
function matchRobots(body, path, anchored, budget) {
  const b = budget || newBudget();
  const wildcard = body.indexOf('*') !== -1;
  if (wildcard && body.length > MAX_PATTERN) { b.capped = true; return false; }
  let target = path;
  if (wildcard && target.length > MAX_PATH) {
    b.capped = true;
    if (anchored) return false;
    target = target.slice(0, MAX_PATH);
  }
  return wild(body, target, anchored ? ROBOTS_ANCHORED : ROBOTS_PREFIX, b);
}

module.exports = {
  MAX_PATTERN, MAX_NAME, MAX_PATH,
  matchSegment, matchPath, matchRobots, normalizeGlob, compileGlob, newBudget,
};
