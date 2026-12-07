'use strict';
/**
 * src/core/sql-sanitizers.js made linear (shared by security.js and cross-file-taint.js):
 *   - the call regex no longer retries a receiver chain from every segment (`x.y.z.w.` x n);
 *   - matching parens come from one stack pass instead of a depth count per call;
 *   - sqlStateBefore resumes one scan per line instead of rescanning from the start for each hole.
 * The pre-change implementation is kept below as the REFERENCE; the new one must agree with it on this
 * repository's own source, on hand-written shapes and on a seeded fuzz, and run linear on 1 MB.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { assertGrowsLinearly } = require('./helpers/growth-guard');
const S = require('../src/core/sql-sanitizers');
const { stripStringsAndComments, splitTopLevel } = require('../src/core/source-strip');

// ------------------------------------------------------------ reference (pre-change)
const REF_CALL_RE = new RegExp(`(?<![\\w$])(?:[\\w$]+\\s*\\.\\s*)*(?:${S.SANITISER_CALLS.join('|')})\\s*\\(`, 'g');
const REF_FORMAT_RE = /(?<![\w$.])(?:pgFormat|pgformat|format)\s*\(/g;
const REF_BUILDER_RE = /(?<![\w$])sql\s*\.\s*(?:identifier|literal)\s*\(/g;
const LITERAL_NAME_RE = /(?:escapeLiteral|quoteLiteral|pgEscapeLiteral|literal)$/;

function refCloseOf(masked, open) {
  let depth = 0;
  for (let k = open; k < masked.length; k += 1) {
    if (masked[k] === '(') depth += 1;
    else if (masked[k] === ')' && --depth === 0) return k + 1;
  }
  return -1;
}

function refFormatKind(rawArgs) {
  const first = splitTopLevel(rawArgs, ',')[0] || '';
  const lit = /^\s*(['"`])((?:[^\\]|\\.)*?)\1\s*$/.exec(first);
  if (!lit || /%(?:\d+\$)?s/.test(lit[2])) return null;
  const i = /%I/.test(lit[2]);
  const l = /%L/.test(lit[2]);
  if (i && l) return 'mixed';
  return i ? 'ident' : (l ? 'literal' : null);
}

function refSpans(text) {
  const raw = String(text);
  const masked = stripStringsAndComments(raw);
  const spans = [];
  const scan = (re, kindOf) => {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(masked)) !== null) {
      const open = m.index + m[0].length - 1;
      const end = refCloseOf(masked, open);
      if (end === -1) continue;
      const quoting = kindOf(m[0], raw.slice(open + 1, end - 1));
      if (quoting) spans.push({ start: m.index, end, kind: 'call', quoting });
    }
  };
  const byName = (head) => (LITERAL_NAME_RE.test(head.replace(/\s*\($/, '').trim()) ? 'literal' : 'ident');
  scan(REF_CALL_RE, byName);
  scan(REF_BUILDER_RE, byName);
  scan(REF_FORMAT_RE, (_h, args) => refFormatKind(args));
  return spans.sort((a, b) => a.start - b.start || b.end - a.end);
}

function refStateOf(t) {
  let st = 'none';
  for (let i = 0; i < t.length; i += 1) {
    const ch = t[i];
    if (st === 'none' && ch === '-' && t[i + 1] === '-') { const nl = t.indexOf('\n', i); if (nl === -1) return 'comment'; i = nl; continue; }
    if (st === 'none' && ch === '/' && t[i + 1] === '*') { const end = t.indexOf('*/', i + 2); if (end === -1) return 'comment'; i = end + 1; continue; }
    if (ch === "'" && st !== 'double') st = st === 'single' ? 'none' : 'single';
    else if (ch === '"' && st !== 'single') st = st === 'double' ? 'none' : 'double';
  }
  return st;
}

function refStateBeforeRaw(line, idx, from = 0) {
  let sql = '';
  let i = from;
  while (i < idx && i < line.length) {
    const ch = line[i];
    if (ch !== "'" && ch !== '"' && ch !== '`') { i += 1; continue; }
    let k = i + 1;
    for (; k < line.length && k < idx; k += 1) {
      if (line[k] === '\\') { k += 1; sql += 'X'; continue; }
      if (line[k] === ch) break;
      if (ch === '`' && line[k] === '$' && line[k + 1] === '{') {
        let depth = 0;
        let e = k + 1;
        for (; e < line.length; e += 1) {
          if (line[e] === '{') depth += 1;
          else if (line[e] === '}' && --depth === 0) break;
        }
        if (idx > k && idx <= e) return refStateOf(sql);
        sql += 'X';
        k = e;
        continue;
      }
      sql += line[k];
    }
    if (k >= idx) return refStateOf(sql);
    i = k + 1;
  }
  return refStateOf(sql);
}

// Per-line cache for `refStateBefore(line, idx, from)`: computes `table[0..line.length]` in one
// pass using the exact same extracted `sql` slices and unmodified `refStateOf(sql)` (re-evaluating
// `refStateOf` only when SQL-significant chars `'`, `"`, `-`, `*`, `/`, `\n` enter `sql`).
// Two slots keep both `from = 0` and `from = Math.min(3, len)` hot so the descending pass hits O(1).
const REF_STATES = ['none', 'single', 'double', 'comment'];
const REF_CODE = { none: 0, single: 1, double: 2, comment: 3 };
let refCacheLine = null;
let refCache0 = new Uint8Array(512);
let refCacheAlt = new Uint8Array(512);
let refCache0Ready = false;
let refCacheAltFrom = -1;

function fillRefStates(line, from, table) {
  const len = line.length;
  let sql = '';
  let code = 0;
  let hasMeta = false;
  let dirty = false;
  let filled = 0;
  let i = from;
  while (i < len) {
    const ch = line.charCodeAt(i);
    if (ch !== 39 && ch !== 34 && ch !== 96) { i += 1; continue; }
    if (dirty) { code = REF_CODE[refStateOf(sql)]; dirty = false; }
    const endI = i + 1 <= len ? i + 1 : len;
    while (filled <= endI) { table[filled] = code; filled += 1; }
    let k = i + 1;
    let segStart = k;
    for (; k < len; k += 1) {
      if (dirty) {
        if (k > segStart) { sql += line.slice(segStart, k); segStart = k; }
        code = REF_CODE[refStateOf(sql)];
        dirty = false;
      }
      while (filled <= k) { table[filled] = code; filled += 1; }
      const c = line.charCodeAt(k);
      if (c === 92) {
        if (hasMeta && k > segStart) sql += line.slice(segStart, k);
        k += 1;
        if (hasMeta) sql += 'X';
        segStart = k + 1;
        continue;
      }
      if (c === ch) {
        if (hasMeta && k > segStart) sql += line.slice(segStart, k);
        segStart = k;
        break;
      }
      if (ch === 96 && c === 36 && line.charCodeAt(k + 1) === 123) {
        if (hasMeta && k > segStart) sql += line.slice(segStart, k);
        let depth = 0;
        let e = k + 1;
        for (; e < len; e += 1) {
          const ec = line.charCodeAt(e);
          if (ec === 123) depth += 1;
          else if (ec === 125 && --depth === 0) break;
        }
        const endE = e <= len ? e : len;
        while (filled <= endE) { table[filled] = code; filled += 1; }
        if (hasMeta) sql += 'X';
        k = e;
        segStart = e + 1;
        continue;
      }
      if (c === 39 || c === 34 || c === 45 || c === 47 || (hasMeta && (c === 42 || c === 10))) {
        if (!hasMeta) { hasMeta = true; segStart = k; }
        dirty = true;
      }
    }
    if (hasMeta && k > segStart) sql += line.slice(segStart, k);
    if (k >= len) break;
    i = k + 1;
  }
  if (dirty) code = REF_CODE[refStateOf(sql)];
  while (filled <= len) { table[filled] = code; filled += 1; }
}

function refStateBefore(line, idx, from = 0) {
  const len = line.length;
  if (len >= refCache0.length) {
    refCache0 = new Uint8Array(len + 64);
    refCacheAlt = new Uint8Array(len + 64);
    refCacheLine = null;
  }
  if (line !== refCacheLine) { refCacheLine = line; refCache0Ready = false; refCacheAltFrom = -1; }
  let table;
  if (from === 0) {
    if (!refCache0Ready) { fillRefStates(line, 0, refCache0); refCache0Ready = true; }
    table = refCache0;
  } else {
    if (refCacheAltFrom !== from) { fillRefStates(line, from, refCacheAlt); refCacheAltFrom = from; }
    table = refCacheAlt;
  }
  return REF_STATES[table[idx <= 0 ? 0 : (idx < len ? idx : len)]];
}

// ------------------------------------------------------------ corpus
const ROOT = path.resolve(__dirname, '..');
function walk(dir, out) {
  let es;
  try { es = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; } // error-ok: optional dir
  for (const e of es) {
    if (e.name === 'node_modules' || e.name === '.next') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else if (/\.(?:[cm]?js|tsx?)$/.test(e.name)) out.push(p);
  }
  return out;
}
const SOURCES = ['src', 'bin', 'lib', 'scripts', 'website/app', 'tests', 'reliability-corpus/known-good'].flatMap((d) => walk(path.join(ROOT, d), [])).map((f) => ({ f, text: fs.readFileSync(f, 'utf8') }));

const SHAPES = [
  'pool.query(`select * from ${client.escapeIdentifier(ext)}`)',
  'a.b.c.escapeLiteral(x) + b.quoteIdent(y)',
  'x . y . escapeId ( z )',
  'escapeId.escapeIdentifier(q)',
  'foo().escapeId(a)', 'a["k"].escapeId(a)', 'sql.identifier(a) sql . literal(b)',
  "format('%I.%L', a, b) pgFormat('%s', c) x.format('%I', d)",
  'escapeIdentifier(escapeIdentifier(x)) escapeId(',
  'f(escapeLiteral(a, b)).escapeId(c)', '1.escapeId(x) $a.escapeId(x) _a.b$.escapeId(x)',
  'db.query(`select * from "${name.replace(/"/g, \'""\')}" where a = \'${v}\'`)',
  '`a ${b} "${c}" \'${d}\' -- ${e}\n ${f} /* ${g} */ ${h}`',
  'const q = \'select \' + escapeIdentifier(a) + " from t where x = \'" + escapeLiteral(b) + "\'"',
];

const HOLE_CHAR = new Uint8Array(128);
for (const c of "'\"`${}-/*\\") HOLE_CHAR[c.charCodeAt(0)] = 1;

function holeIndexes(line) {
  const idx = [0, line.length, line.length + 5];
  for (let i = 0; i < line.length; i += 1) {
    const cc = line.charCodeAt(i);
    if (cc < 128 && HOLE_CHAR[cc]) idx.push(i, i + 1, i + 2);
  }
  return idx;
}

test('corpus is real (not vacuous)', () => {
  assert.ok(SOURCES.length > 500);
  assert.ok(SOURCES.filter((s) => /escape(?:Identifier|Literal|Id)\(|quoteIdent/.test(s.text)).length >= 5);
});

test('sanitisedSpans: identical to the pre-change implementation on every corpus file and shape', () => {
  let withSpans = 0;
  for (const s of SHAPES) assert.deepStrictEqual(S.sanitisedSpans(s), refSpans(s), s);
  for (const { f, text } of SOURCES) {
    const got = S.sanitisedSpans(text);
    if (got.length) withSpans += 1;
    assert.deepStrictEqual(got, refSpans(text), f);
  }
  assert.ok(withSpans >= 3, `files with spans: ${withSpans}`);
  // control pair: a real call is a span, a lookalike is not
  assert.strictEqual(S.sanitisedSpans('a.b.escapeIdentifier(x)')[0].start, 0);
  assert.deepStrictEqual(S.sanitisedSpans('a.b.notEscapeIdentifier(x) myescapeId(y)'), []);
});

test('sqlStateBefore: identical state at every interesting index of every corpus line, ascending and not', () => {
  let compared = 0;
  const lines = SHAPES.concat(SOURCES.flatMap((s) => s.text.split('\n')).filter((l) => /['"`]/.test(l) && l.length < 400));
  for (const line of lines) {
    const idxs = holeIndexes(line);
    for (const from of [0, Math.min(3, line.length)]) {
      for (const idx of idxs.slice().sort((a, b) => a - b)) {
        compared += 1;
        const want = refStateBefore(line, idx, from);
        if (S.sqlStateBefore(line, idx, from) !== want) assert.fail(`${JSON.stringify(line)} idx=${idx} from=${from}`);
      }
    }
    // descending order (the memo must restart, not return a stale answer)
    for (const idx of idxs.slice().sort((a, b) => b - a).slice(0, 20)) assert.strictEqual(S.sqlStateBefore(line, idx), refStateBefore(line, idx), `${line} desc ${idx}`);
  }
  assert.ok(compared > 100000, `compared ${compared}`);
});

test('refStateBefore cache agrees identically with uncached reference on shapes and seeded fuzz', () => {
  for (const line of SHAPES) {
    const idxs = holeIndexes(line);
    for (const from of [0, Math.min(3, line.length)]) {
      for (const idx of idxs) assert.strictEqual(refStateBefore(line, idx, from), refStateBeforeRaw(line, idx, from), `${line} idx=${idx} from=${from}`);
    }
  }
  let seed = 20261113;
  const rnd = (n) => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed % n; };
  const alphabet = ["'", '"', '`', '${', '}', '{', '$', '\\', '-', '--', '/*', '*/', '/', '*', '\n', ' ', 'a', 'b', '(', ')'];
  for (let n = 0; n < 4000; n += 1) {
    let line = '';
    for (let j = rnd(40); j > 0; j -= 1) line += alphabet[rnd(alphabet.length)];
    for (let idx = 0; idx <= line.length + 2; idx += 3) {
      assert.strictEqual(refStateBefore(line, idx, 0), refStateBeforeRaw(line, idx, 0), `${JSON.stringify(line)} idx=${idx}`);
    }
  }
});

test('sqlStateBefore: seeded fuzz agrees with the reference', () => {
  let seed = 20261113;
  const rnd = (n) => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed % n; };
  const alphabet = ["'", '"', '`', '${', '}', '{', '$', '\\', '-', '--', '/*', '*/', '/', '*', '\n', ' ', 'a', 'b', '(', ')'];
  for (let n = 0; n < 4000; n += 1) {
    let line = '';
    for (let j = rnd(40); j > 0; j -= 1) line += alphabet[rnd(alphabet.length)];
    const idxs = Array.from({ length: 8 }, () => rnd(line.length + 3)).sort((a, b) => (n % 2 ? a - b : b - a));
    for (const idx of idxs) assert.strictEqual(S.sqlStateBefore(line, idx), refStateBefore(line, idx), `${JSON.stringify(line)} idx=${idx}`);
  }
});

test('holeIsSanitised / sanitisedRegions keep their verdicts on the documented shapes', () => {
  const t = '`select * from "${name.replace(/"/g, \'""\')}" where a = ${escapeLiteral(b)} and c = \'${escapeLiteral(d)}\'`';
  const holes = [...t.matchAll(/\$\{([^{}]*)\}/g)];
  assert.deepStrictEqual(holes.map((h) => S.holeIsSanitised(t, h.index, h.index + h[0].length, h[1])), [true, true, false]);
});

// ------------------------------------------------------------ linear time
// Growth, not milliseconds (tests/helpers/growth-guard.js): each shape is built inside the clock at MB/8 and at MB (`MB` is the parameter),
// so 8x the input must cost about 8x. No size climb (maxEscalation: 1): 1 MB is the contract, and a regex overflows its stack past it. The label is the shape's own source.
const MB = 1024 * 1024;
const grows = (fn) => assertGrowsLinearly(assert, fn.toString().slice(0, 90), (n) => () => fn(n), { sizes: [MB / 8, MB], maxEscalation: 1 });

test('sanitisedSpans: 1 MB receiver chains, nested calls and holes are linear', async () => {
  await grows((MB) => S.sanitisedSpans('x.y.z.w.'.repeat(MB / 8)));
  await grows((MB) => S.sanitisedSpans('req.query.'.repeat(MB / 10)));
  await grows((MB) => S.sanitisedSpans(`${'escapeIdentifier('.repeat(MB / 34)}a${')'.repeat(MB / 34)}`));
  await grows((MB) => S.sanitisedSpans('escapeId('.repeat(MB / 9)));
  await grows((MB) => S.sanitisedSpans(`${'a.'.repeat(MB / 4)}escapeId(x)`));
});

test('sqlStateBefore / holeIsSanitised / sanitisedRegions: 1 MB of holes is linear', async () => {
  // The body is built OUTSIDE the clock and handed to the work as one string object: sqlStateBefore keeps a one-entry scanner cache
  // keyed on the line, so a body that is equal but a fresh object each call would be compared in full on every call.
  const growsOn = (work) => assertGrowsLinearly(assert, work.toString().slice(0, 90), (n) => {
    const body = `\`select ${'${a}+'.repeat(n / 5)}\``;
    return () => work(body);
  }, { sizes: [MB / 8, MB], maxEscalation: 1 });
  await growsOn((body) => S.sanitisedRegions(body));
  await growsOn((body) => {
    let count = 0;
    for (const m of body.matchAll(/\$\{a\}/g)) { S.holeIsSanitised(body, m.index, m.index + m[0].length, 'a'); count += 1; }
    return count;
  });
  await growsOn((body) => { for (let i = 0; i < body.length; i += 7) S.sqlStateBefore(body, i); });
});
