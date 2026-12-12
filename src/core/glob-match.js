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
 *   `**`  as a whole segment, gitignore semantics: followed by `/` it matches zero
 *         or more whole directories (`**\/fixtures/**` selects a root `fixtures/a.js`,
 *         `a/**\/b` selects `a/b`); as the last segment it matches one or more
 *         (`a/**` names what is inside `a`, not `a`). `a**\/b` is no globstar. Options:
 *         { globstarMin: 0 } zero-or-more everywhere, { globstarMin: 1 } the legacy
 *         one-or-more everywhere
 *   anything else is literal, including `[`, `]`, `{`, `}`, `!`, `(`, `)`.
 * Robots grammar (RFC 9309): `*` any run of characters including `/`, a
 * trailing `$` anchors the end, otherwise the rule is a prefix match.
 *
 * Bounds (second line of defence; every overflow sets `budget.capped` so a
 * caller can say NOT CHECKED instead of passing silently):
 *   glob pattern <= 1,024, name <= 4,096, path <= 8,192 => no match;
 *   robots wildcard pattern <= 1,024 and path <= 8,192 => the rule could not be
 *   evaluated: no match here, `budget.capped` set and `budget.reason` is
 *   'rule-too-long' or 'path-too-long'; robots-txt.js `isAllowed` turns that
 *   into "do not fetch" for a Disallow rule (fail closed) and ignores an Allow.
 *   A robots rule with no `*` is linear and is never capped.
 */

const MAX_PATTERN = 1024;
const MAX_NAME = 4096;
const MAX_PATH = 8192;

const SLASH = 47;
const STAR = 42;
const QMARK = 63;

const newBudget = () => ({ steps: 0, capped: false, reason: null });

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
  const forced = opts && (opts.globstarMin === 0 || opts.globstarMin === 1) ? opts.globstarMin : null;
  const ts = path.split('/');
  let cur = new Array(ts.length + 1).fill(false);
  cur[0] = true;
  const psegs = pattern.split('/');
  for (let pi = 0; pi < psegs.length; pi += 1) {
    const seg = psegs[pi];
    b.steps += ts.length + 1;
    let next;
    if (seg === '**') next = globstarRow(cur, ts, forced !== null ? forced : (pi < psegs.length - 1 ? 0 : 1));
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
  if (wildcard && body.length > MAX_PATTERN) { b.capped = true; b.reason = 'rule-too-long'; return false; }
  if (wildcard && path.length > MAX_PATH) { b.capped = true; b.reason = 'path-too-long'; return false; }
  return wild(body, path, anchored ? ROBOTS_ANCHORED : ROBOTS_PREFIX, b);
}

// ---- ignore-file globs (.gatetestignore, .gatetest.json `ignore`) ---------
// Grammar kept exactly as the regex translation it replaced: `*` a run of
// non-`/`, a run of two or more `*` any run (it crosses `/`, and is not
// segment-aware), `?` one non-`/` character, everything else literal, the
// whole path anchored both ends, ASCII/Unicode case-insensitive as a /i
// RegExp is. The old `.` also stopped at line terminators; kept.

const IGNORE_NL = (c) => c === 10 || c === 13 || c === 0x2028 || c === 0x2029;

/** The character a /i RegExp (no `u` flag) compares: toUpperCase when it stays one code unit and does not leave ASCII. */
function canonChar(ch) {
  const u = ch.toUpperCase();
  if (u.length !== 1) return ch;
  return ch.charCodeAt(0) >= 128 && u.charCodeAt(0) < 128 ? ch : u;
}

// One finding path is tested against every ignore rule in turn: canonicalise it once.
let lastRaw = null;
let lastCanon = '';
function canon(str) {
  if (str === lastRaw) return lastCanon;
  let out = '';
  for (let i = 0; i < str.length; i += 1) out += canonChar(str[i]);
  lastRaw = str;
  lastCanon = out;
  return out;
}

/** Pattern -> tokens: {k:'lit',c} | {k:'any1'} (`?`) | {k:'run'} (`*`) | {k:'free'} (`**`+). */
function ignoreTokens(pattern) {
  const out = [];
  for (let i = 0; i < pattern.length; i += 1) {
    const c = pattern[i];
    if (c === '*') {
      let j = i;
      while (pattern[j + 1] === '*') j += 1;
      out.push({ k: j > i ? 'free' : 'run' });
      i = j;
    } else out.push(c === '?' ? { k: 'any1' } : { k: 'lit', c });
  }
  return out;
}

/** In place: one row of the reachability table advanced over one wildcard-or-literal token. */
function advance(row, tok, t, b) {
  const m = t.length;
  b.steps += m + 1;
  let any = false;
  if (tok.k === 'lit' || tok.k === 'any1') {
    for (let i = m - 1; i >= 0; i -= 1) {
      const code = t.charCodeAt(i);
      row[i + 1] = row[i] && (tok.k === 'lit' ? t[i] === tok.c : code !== SLASH) ? 1 : 0;
      if (row[i + 1]) any = true;
    }
    row[0] = 0;
    return any;
  }
  const barred = tok.k === 'run' ? (c) => c === SLASH : IGNORE_NL;
  for (let i = 0; i <= m; i += 1) {
    if (!row[i] && i > 0 && row[i - 1] && !barred(t.charCodeAt(i - 1))) row[i] = 1;
    if (row[i]) any = true;
  }
  return any;
}

/** Match tokens against `t` (already canonical). Cost: tokens x (length + 1), never exponential. */
function matchTokens(tokens, t, b) {
  let lo = 0;
  let hi = tokens.length;
  let a = 0;
  let z = t.length;
  while (lo < hi && tokens[lo].k === 'lit') { if (a >= z || t[a] !== tokens[lo].c) return false; lo += 1; a += 1; }
  while (hi > lo && tokens[hi - 1].k === 'lit') { if (z <= a || t[z - 1] !== tokens[hi - 1].c) return false; hi -= 1; z -= 1; }
  const mid = t.slice(a, z);
  if (lo === hi) return mid.length === 0;
  if (hi - lo === 1 && tokens[lo].k === 'free') return ![...mid].some((ch) => IGNORE_NL(ch.charCodeAt(0)));
  const row = new Uint8Array(mid.length + 1);
  row[0] = 1;
  for (let i = lo; i < hi; i += 1) if (!advance(row, tokens[i], mid, b)) return false;
  return row[mid.length] === 1;
}

/**
 * Compile one ignore-file glob: `{ test(path, budget), capped }`. A pattern over
 * MAX_PATTERN sets `capped` and never matches (the caller reports it); a path over
 * MAX_PATH does not match a glob that has a wildcard (findings stay visible) and sets
 * `budget.capped`. A glob with no wildcard is a plain comparison at any length.
 */
function compileIgnoreGlob(glob) {
  const pattern = String(glob);
  const capped = pattern.length > MAX_PATTERN;
  const tokens = capped ? [] : ignoreTokens(canon(pattern));
  const wildcard = tokens.some((t) => t.k !== 'lit');
  return {
    capped,
    test(path, budget) {
      if (capped || typeof path !== 'string') return false;
      const b = budget || newBudget();
      if (wildcard && path.length > MAX_PATH) { b.capped = true; return false; }
      return matchTokens(tokens, canon(path), b);
    },
  };
}

module.exports = {
  MAX_PATTERN, MAX_NAME, MAX_PATH,
  matchSegment, matchPath, matchRobots, normalizeGlob, compileGlob, compileIgnoreGlob, newBudget,
};
