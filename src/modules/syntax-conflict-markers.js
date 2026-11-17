'use strict';
/**
 * syntax:conflict-marker — an unresolved git merge-conflict block left in a
 * tracked text file (issue 21430, item 6: a union-merged status document kept
 * both sides of five conflicts and a gate read only the first).
 *
 * Certainty decides everything. A finding needs a COMPLETE, ORDERED block at
 * column 0: opener `<<<<<<< label`, an optional diff3 base `||||||| label`, a
 * separator of `=======` exactly, a closer `>>>>>>> label`; all runs the same
 * length (7 or more, git's configurable marker size) and no second opener
 * between. A lone opener, closer, separator or one-line ruler never fires
 * (a lone `=======` is a Markdown setext underline). One finding per block, at
 * the opener.
 *  - ERROR where a marker line cannot be content: JSON, lockfiles, JS/TS and
 *    Python code position (the shared masker), YAML.
 *  - WARNING ("possible") in Markdown outside fences, `<pre>`, comments and
 *    indentation: Markdown also carries MDX template literals, Liquid/Jekyll
 *    `{% raw %}` and Hugo shortcode blocks and fences nested in list items,
 *    where a documented conflict example is legitimate content, so it never
 *    blocks on its own.
 *  - WARNING ("possible") in every other source type, unless the block sits
 *    inside a multi-line literal found by a cheap line scan (heredoc, backtick,
 *    triple-quote, raw string, Lua long string, block or markup comment). A
 *    literal that never closes is not a literal.
 * Oversized files: the shared size ceiling (src/core/scan-limits.js) stops the
 * walker first and already reports each file it refuses, with its path, as not
 * checked; nothing here re-decides size.
 *  - QUIET by path: prose and mail formats, fixture/snapshot/golden paths (by
 *    path SEGMENT or file suffix), .gitattributes, diff and patch files.
 */
const { maskSource } = require('../core/source-strip');

const CHUNK = 64 * 1024;
const BINARY_EXT = /\.(?:png|jpe?g|gif|webp|avif|ico|pdf|zip|gz|tgz|bz2|xz|7z|woff2?|ttf|otf|eot|mp3|mp4|mov|webm|wasm|so|dylib|dll|exe|bin|jar|class|pyc|o|a)$/i;
const MASKED_EXT = /\.(?:[cm]?[jt]sx?|py)$/i;
const MD_EXT = /\.(?:md|mdx|markdown)$/i;
const MARKUP_PRE_EXT = /\.(?:md|mdx|markdown|html?)$/i;
const YAML_EXT = /\.ya?ml$/i;
// .orig and .rej are merge leftovers by definition (a tool wrote them from a
// conflicted merge), never the file being judged: quiet.
const PROSE_EXT = /\.(?:txt|org|tex|adoc|asciidoc|rst|rtf|mbox|eml|log|diff|patch|fixture|snap|golden|sample|orig|rej)$/i;
const FIXTURE_DIRS = new Set(['testdata', 'fixtures', '__fixtures__', '__snapshots__', 'snapshots', 'golden']);
const LOCKFILES = new Set(['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock',
  'cargo.lock', 'composer.lock', 'gemfile.lock', 'poetry.lock', 'go.sum']);
const DIFF_LINE = /^(?:[+\- @\\]|diff |index |--- |\+\+\+ )/;

const baseName = (rel) => rel.split('/').pop().toLowerCase();
const isLockfile = (rel) => LOCKFILES.has(baseName(rel));
const isJson = (rel) => /\.json$/i.test(rel);

const CONFIG_TXT_WORDS = new Set(['requirements', 'constraints']);
const CONFIG_TXT_NAMES = new Set(['cmakelists', 'robots', 'versions', 'packages']);

/** A .txt that is configuration, not prose: judged (warning tier), not quiet. */
function isConfigTxt(segs, name) {
  if (!name.endsWith('.txt')) return false;
  const stem = name.slice(0, -4);
  return CONFIG_TXT_NAMES.has(stem) || stem.split(/[-_.]/).some((w) => CONFIG_TXT_WORDS.has(w)) || segs.includes('requirements');
}

/** One definition of "never judge this path": prose, fixtures, attributes. */
function isQuietPath(rel) {
  const segs = rel.toLowerCase().split('/');
  const name = segs.pop();
  if (segs.some((s) => FIXTURE_DIRS.has(s))) return true;
  if (isConfigTxt(segs, name)) return false;
  return PROSE_EXT.test(name) || name === '.gitattributes';
}

/** Decided before any byte is read: binary types and quiet paths are skipped. */
function shouldRead(rel) {
  return !BINARY_EXT.test(rel) && !isQuietPath(rel);
}

/** Is this file one whose certainty is ERROR when the block is in code position? */
function isErrorTier(rel) {
  return isJson(rel) || isLockfile(rel) || MASKED_EXT.test(rel) || YAML_EXT.test(rel);
}

/** True when `lines[start+1 .. end-1]` hold a block between two region ends. */
function mark(inside, start, end) {
  for (let i = start + 1; i < end; i++) inside[i] = true;
}

/** Lines inside a closed ``` / ~~~ fence (an unclosed fence runs to the end). */
function fencedLines(lines) {
  const inside = new Array(lines.length).fill(false);
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const m = /^ {0,3}(`{3,}|~{3,})/.exec(lines[i]);
    if (fence) {
      inside[i] = true;
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length && /^\s*$/.test(lines[i].slice(m[0].length))) fence = null;
    } else if (m) { fence = m[1]; inside[i] = true; }
  }
  return inside;
}

/**
 * `find(from)`: the first index >= `from` whose line satisfies `pred`, or -1.
 * Callers ask with `from` only growing, so each line is tested at most once per
 * finder: a hit is reused while it lies ahead, and a miss means no later line
 * matches either. An unclosed opener on every line was a scan to the end per
 * line (quadratic: 87k lines took 33 s, review of c14dfd97).
 */
function nextLineFinder(lines, pred) {
  let scanned = 0; // every line before this index was tested
  let hit = -1;
  return (from) => {
    if (hit >= from) return hit;
    for (let j = Math.max(from, scanned); j < lines.length; j++) {
      if (pred(lines[j])) { scanned = j + 1; hit = j; return j; }
    }
    scanned = lines.length;
    return -1;
  };
}

/** One finder per key (a closing token, a heredoc id), built on first use. */
function finderCache(lines, predFor) {
  const cache = new Map();
  return (key, from) => {
    if (!cache.has(key)) cache.set(key, nextLineFinder(lines, predFor(key)));
    return cache.get(key)(from);
  };
}

const count = (s, sub) => s.split(sub).length - 1;

/** Open/close pairs for toggled literals (odd count of a token flips state). */
function toggleRegions(lines, inside, token) {
  let open = -1;
  lines.forEach((l, i) => {
    if (count(l, token) % 2 === 0) return;
    if (open < 0) open = i; else { mark(inside, open, i); open = -1; }
  });
}

/** The heredoc id a line ends: the whole trimmed line, or its leading identifier before `;` or `)`. */
function heredocTerminatorIds(line) {
  const t = line.trim();
  const ids = [];
  if (/^[A-Za-z_]\w*$/.test(t)) ids.push(t);
  const lead = /^([A-Za-z_]\w*)[;)]/.exec(t);
  if (lead) ids.push(lead[1]);
  return ids;
}

/** Heredocs (shell, Ruby, Perl, PHP): `<<ID`, `<<-ID`, `<<~ID`, `<<'ID'`, `<<<ID`. */
function heredocRegions(lines, inside) {
  // Terminator lines indexed once by the id they end, so a heredoc that never
  // ends costs a lookup, not a scan (distinct ids defeat a per-id finder).
  const ends = new Map();
  lines.forEach((l, i) => {
    for (const id of heredocTerminatorIds(l)) {
      if (!ends.has(id)) ends.set(id, { at: [], next: 0 });
      ends.get(id).at.push(i);
    }
  });
  for (let i = 0; i < lines.length; i++) {
    const m = /<<<?[-~]?(['"]?)([A-Za-z_]\w*)\1/.exec(lines[i]);
    if (!m) continue;
    const e = ends.get(m[2]);
    if (!e) continue;
    while (e.next < e.at.length && e.at[e.next] <= i) e.next++;
    if (e.next < e.at.length) { const end = e.at[e.next]; mark(inside, i, end); i = end; }
  }
}

/** An opener with no close after it on its line: the last opener decides (if any lacks one, the last does). */
const fixedPair = (open, close) => (l) => {
  const at = l.lastIndexOf(open);
  return at >= 0 && l.indexOf(close, at + open.length) < 0 ? close : null;
};
/** `[[` / `[==[` (Lua long strings): the first opener whose own `]=*]` does not follow it. */
function luaLongOpen(l) {
  if (!l.includes('[')) return null;
  // `=` count -> last index of its close `]=*]` on this line, from one pass: a lastIndexOf per level
  // made a line of sqrt(L) distinct levels cost L^1.5 (review of 15199cd7).
  const lastClose = new Map();
  const closes = /\](=*)(?=\])/g;
  for (let c = closes.exec(l); c; c = closes.exec(l)) lastClose.set(c[1].length, c.index);
  const re = /\[(=*)\[/g;
  for (let m = re.exec(l); m; m = re.exec(l)) {
    const at = lastClose.has(m[1].length) ? lastClose.get(m[1].length) : -1;
    if (at < m.index + m[0].length) return `]${m[1]}]`;
    re.lastIndex = m.index + 1;
  }
  return null;
}
/** Literals and comments delimited by distinct start/end tokens on different lines: line -> closing token or null. */
const PAIRS = [
  (l) => { const m = /r(#*)"(?![^"]*"\1)/.exec(l); return m ? `"${m[1]}` : null; },
  luaLongOpen,
  fixedPair('/*', '*/'),
  fixedPair('<!--', '-->'),
  fixedPair('<%', '%>'),
];
/** First index >= `from` in the sorted list `at`, or -1. */
function firstAtOrAfter(at, from) {
  let lo = 0;
  let hi = at.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (at[mid] < from) lo = mid + 1; else hi = mid; }
  return lo < at.length ? at[lo] : -1;
}

/**
 * Rust raw-string closers `"`, `"#`, `"##`, ...: a line holds `"` + k `#` when some quote there is
 * followed by k or more `#`. Each line's longest such run goes into a max segment tree, so "the next line
 * that closes k" is one O(log n) descent. Distinct k never closed used to cost a scan of the rest of the
 * file each (review of f35cf99f: about S^1.5, 3.8 MB in 7.1 s).
 */
function rawCloseIndex(lines) {
  let size = 1;
  while (size < lines.length) size *= 2;
  const tree = new Int32Array(2 * size).fill(-1);
  lines.forEach((l, i) => {
    let best = -1;
    for (let q = l.indexOf('"'); q >= 0; q = l.indexOf('"', q + 1)) {
      let k = 0;
      while (l[q + 1 + k] === '#') k++;
      if (k > best) best = k;
    }
    tree[size + i] = best;
  });
  for (let n = size - 1; n >= 1; n--) tree[n] = Math.max(tree[2 * n], tree[2 * n + 1]);
  const first = (n, lo, hi, from, k) => {
    if (hi <= from || tree[n] < k) return -1;
    if (hi - lo === 1) return lo;
    const mid = (lo + hi) >> 1;
    const left = first(2 * n, lo, mid, from, k);
    return left >= 0 ? left : first(2 * n + 1, mid, hi, from, k);
  };
  return (k, from) => (from >= lines.length ? -1 : first(1, 0, size, from, k));
}

/** Lua long-string closers `]]`, `]=]`, `]==]`, ...: line indexes per exact `=` count, searched by binary search. */
function luaCloseIndex(lines) {
  const byLevel = new Map();
  lines.forEach((l, i) => {
    const re = /\](=*)(?=\])/g;
    const seen = new Set();
    for (let m = re.exec(l); m; m = re.exec(l)) {
      const k = m[1].length;
      if (seen.has(k)) continue;
      seen.add(k);
      if (!byLevel.has(k)) byLevel.set(k, []);
      byLevel.get(k).push(i);
    }
  });
  return (k, from) => firstAtOrAfter(byLevel.get(k) || [], from);
}

/** `closeAfter(tok, from)`: the first line >= `from` that holds `tok`. Families of tokens are indexed once. */
function closerIndex(lines) {
  const fixed = finderCache(lines, (tok) => (l) => l.includes(tok));
  let raw = null;
  let lua = null;
  return (tok, from) => {
    if (/^"#*$/.test(tok)) return (raw || (raw = rawCloseIndex(lines)))(tok.length - 1, from);
    if (/^\]=*\]$/.test(tok)) return (lua || (lua = luaCloseIndex(lines)))(tok.length - 2, from);
    return fixed(tok, from);
  };
}

function pairRegions(lines, inside, pairs = PAIRS) {
  const closeAfter = closerIndex(lines);
  for (let i = 0; i < lines.length; i++) {
    for (const openOf of pairs) {
      const tok = openOf(lines[i]);
      if (!tok) continue;
      const end = closeAfter(tok, i + 1);
      if (end > 0) { mark(inside, i, end); i = end; break; }
    }
  }
}

/** Lines inside a multi-line literal in a language the masker does not know. */
function literalLines(lines, rel) {
  const inside = new Array(lines.length).fill(false);
  heredocRegions(lines, inside);
  pairRegions(lines, inside);
  for (const token of ['"""', "'''", '`']) toggleRegions(lines, inside, token);
  if (/\.nix$/i.test(rel)) toggleRegions(lines, inside, "''");
  if (/\.cs$/i.test(rel)) {
    const oddQuotes = nextLineFinder(lines, (l) => count(l, '"') % 2 === 1);
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].includes('@"') && count(lines[i], '"') % 2 === 1) {
        const end = oddQuotes(i + 1);
        if (end > 0) { mark(inside, i, end); i = end; }
      }
    }
  }
  return inside;
}

/** `<pre>` ... `</pre>` (Markdown and HTML), only where it closes. */
function preLines(lines) {
  const inside = new Array(lines.length).fill(false);
  const preClose = nextLineFinder(lines, (l) => /<\/pre>/i.test(l));
  for (let i = 0; i < lines.length; i++) {
    if (!/<pre\b/i.test(lines[i]) || /<\/pre>/i.test(lines[i])) continue;
    const end = preClose(i + 1);
    if (end > 0) { mark(inside, i, end); i = end; }
  }
  return inside;
}

/** YAML block scalars: lines more indented than a `key: |` / `- >` header. */
function yamlScalarLines(lines) {
  const inside = new Array(lines.length).fill(false);
  let indent = -1;
  lines.forEach((l, i) => {
    const lead = l.length - l.trimStart().length;
    if (indent >= 0 && (l.trim() === '' || lead > indent)) { inside[i] = true; return; }
    // `#[\s\S]*`, not `#.*`: `.` stops at a lone CR or U+2028, and the failed match then backtracked
    // over the rest of the line at every header-shaped spot (quadratic; review of 0d07dc7f).
    indent = /[:-]\s+[|>][+-]?\d*\s*(?:#[\s\S]*)?$/.test(l) ? lead : -1;
  });
  return inside;
}

/** For each line, true when a marker there would be literal text, not code. */
function maskedAsContent(lines, content, rel) {
  const none = new Array(lines.length).fill(false);
  const is = (...a) => a.reduce((acc, x) => acc.map((v, i) => v || x[i]), none);
  if (MASKED_EXT.test(rel)) {
    const m = maskSource(content, rel).split(/\r?\n/);
    return lines.map((l, i) => m[i] !== undefined && m[i][0] !== l[0]);
  }
  if (MD_EXT.test(rel)) {
    const comment = new Array(lines.length).fill(false);
    pairRegions(lines, comment, [PAIRS[3]]); // <!-- ... --> is never rendered
    return is(fencedLines(lines), preLines(lines), comment);
  }
  if (YAML_EXT.test(rel)) return is(yamlScalarLines(lines));
  if (isJson(rel) || isLockfile(rel)) return none;
  return is(literalLines(lines, rel), MARKUP_PRE_EXT.test(rel) ? preLines(lines) : none);
}

function looksLikeDiff(lines) {
  const body = lines.filter((l) => l.length > 0);
  return body.length > 0 && body.every((l) => DIFF_LINE.test(l));
}

/** Exactly `n` of `ch`, then (for a label) a space and more text; bare when `labelled` is false. */
function isRun(l, ch, n, labelled) {
  if (!l.startsWith(ch.repeat(n)) || l[n] === ch) return false;
  return l.length === n ? !labelled : l[n] === ' ' && l.length > n + 1 && l[n + 1] !== ' ';
}

/** Complete ordered blocks over the lines that are in code position. */
function scanBlocks(lines, dead) {
  const blocks = [];
  let cur = null;
  for (let i = 0; i < lines.length; i++) {
    if (dead[i]) continue;
    const l = lines[i];
    const op = /^(<{7,}) \S/.exec(l);
    if (op) { cur = { line: i + 1, n: op[1].length, state: 'open' }; continue; }
    if (!cur) continue;
    const n = cur.n;
    if (cur.state === 'open' && isRun(l, '|', n, false)) cur.baseLine = i + 1;
    else if (cur.state === 'sep' && l === '='.repeat(n)) cur = null; // git never writes two separators
    else if (cur.state === 'open' && l === '='.repeat(n)) { cur.sepLine = i + 1; cur.state = 'sep'; }
    else if (cur.state === 'sep' && isRun(l, '>', n, true)) { cur.closeLine = i + 1; blocks.push(cur); cur = null; }
  }
  return blocks;
}

/**
 * @param {string} content
 * @param {string} rel repo-relative path (decides tier and quiet rules)
 * @returns {{line:number, sepLine:number, closeLine:number, baseLine?:number, severity:'error'|'warning'}[]}
 */
function findConflictMarkers(content, rel) {
  if (typeof content !== 'string' || content.slice(0, 8192).includes('\u0000')) return [];
  if (isQuietPath(rel) || !content.includes('<<<<<<<')) return [];
  const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/);
  if (looksLikeDiff(lines)) return [];
  const dead = maskedAsContent(lines, content.replace(/^\uFEFF/, ''), rel);
  const severity = isErrorTier(rel) ? 'error' : 'warning';
  return scanBlocks(lines, dead).map((b) => ({ ...b, severity }));
}

/** True when the file holds `<<<<<<<` anywhere: read in chunks, decode nothing. */
function hasCandidate(fs, file) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(CHUNK + 8);
    let carry = 0; // bytes kept from the previous chunk so a marker across the seam is seen
    for (;;) {
      const n = fs.readSync(fd, buf, carry, CHUNK, null);
      if (n === 0) return false;
      const end = carry + n;
      if (buf.subarray(0, end).indexOf('<<<<<<<') >= 0) return true;
      carry = Math.min(6, end);
      buf.copy(buf, 0, end - carry, end);
    }
  } finally { fs.closeSync(fd); }
}

/** Walk the tracked text files; `mod` is the SyntaxModule (walker + ignore rules). */
function checkConflictMarkers(mod, projectRoot, result) {
  const fs = require('fs');
  const { repoRelative } = require('../core/repo-path');
  for (const file of mod._collectFiles(projectRoot, ['*'])) {
    const rel = repoRelative(projectRoot, file);
    if (!shouldRead(rel)) continue;
    let content;
    try {
      if (!hasCandidate(fs, file)) continue;
      content = fs.readFileSync(file, 'utf-8');
    } catch { continue; }
    for (const b of findConflictMarkers(content, rel)) {
      const tail = `separator line ${b.sepLine}, closer line ${b.closeLine}`;
      result.addCheck(`syntax:conflict-marker:${rel}:${b.line}`, false, {
        file: rel, line: b.line, severity: b.severity,
        message: b.severity === 'error'
          ? `Unresolved merge-conflict block (${tail})`
          : `Possible unresolved merge-conflict block (${tail})`,
        suggestion: 'Resolve the conflict: keep the intended side and delete every marker line',
      });
    }
  }
}

module.exports = { findConflictMarkers, checkConflictMarkers, shouldRead };
