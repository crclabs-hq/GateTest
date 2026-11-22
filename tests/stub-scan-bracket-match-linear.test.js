'use strict';
/**
 * matchClose (src/modules/forensic-stub-scan.js, used by forensicStub and
 * noSlop) is linear per text and identical to the old scanner.
 *
 * Oracle: the old scanner, verbatim. Identity: every position of hand cases
 * and 30,000 seeded random strings, texts both below and above the cache
 * threshold, first call (scan) and later calls (table). Linearity: whole
 * modules in a child process on hostile single-line files, plus a ratio
 * control that the quadratic shape fails.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const { matchClose, hasRouteHint, emptyFnNames } = require('../src/modules/forensic-stub-scan');

/** The pre-fix matchClose, verbatim: the oracle. */
function oldMatchClose(m, open) {
  const pair = { '(': ')', '{': '}', '[': ']' }[m[open]];
  const opener = m[open];
  let depth = 0;
  for (let i = open; i < m.length; i += 1) {
    if (m[i] === opener) depth += 1;
    else if (m[i] === pair) { depth -= 1; if (depth === 0) return i; }
  }
  return -1;
}

/** Compare old and new at every position (twice: scan path, then table path) and out-of-range ones. */
function diffCount(text) {
  let bad = 0;
  for (let pass = 0; pass < 3; pass += 1) {
    for (let i = -2; i <= text.length + 1; i += 1) if (matchClose(text, i) !== oldMatchClose(text, i)) bad += 1;
  }
  return bad;
}

const HAND = [
  '', '(', ')', '()', '(()', '(()))', '{[(])}', '{ ( [ } ] )', 'a(b{c[d(e)f]g}h)i', '((((', '))))((',
  'f("a)", \'b(\', `c(${ ( }`) { x }', 'const r = /[(]/; f(r)', '// ( ( (\nf(1)', '/* ) */ f(1) /* ( */',
  '<div onClick={() => { go(); }}>{a}</div>', 'f(\r\n  a,\r\n  b\r\n)\r\n{', 'f(\u{1F600}, (\u{1F4A9}))', '{{{[[[(((x)))]]]}}',
  'export function f(', 'export function f() {', 'foo(bar(baz(', 'a ) b ( c ) d (', '\\(\\)', '"(" ( "(', '`${(`',
];

describe('matchClose identity with the old scanner', () => {
  it('hand list, short and padded above the cache threshold', () => {
    let bad = 0;
    for (const h of HAND) {
      bad += diffCount(h);
      bad += diffCount(h + ' '.repeat(2100));
      bad += diffCount(' '.repeat(2100) + h);
      bad += diffCount(h.repeat(400));
    }
    assert.strictEqual(bad, 0);
  });

  it('30,000 seeded random strings, zero differences', () => {
    const ALPHA = ['(', ')', '{', '}', '[', ']', "'", '"', '`', '\\', '/', '*', '$', '\n', 'a', 'b', ';', '=>', 'function', 'export', 'async'];
    let seed = 20261123;
    const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
    let bad = 0;
    for (let n = 0; n < 30000; n += 1) {
      const len = 1 + Math.floor(rnd() * (n % 50 === 0 ? 900 : 40));
      let s = '';
      for (let k = 0; k < len; k += 1) s += ALPHA[Math.floor(rnd() * ALPHA.length)];
      if (n % 50 === 0) s += ' '.repeat(Math.max(0, 2048 - s.length)); // long enough to take the table path
      bad += diffCount(s);
    }
    assert.strictEqual(bad, 0);
  });

  it('control: the oracle is not trivially equal (it finds closers and reports unclosed)', () => {
    assert.strictEqual(oldMatchClose('f(a(b))', 1), 6);
    assert.strictEqual(oldMatchClose('f(a(b)', 1), -1);
    assert.strictEqual(matchClose('f(a(b))', 1), 6);
  });
});

/** Run a whole module over one file in a fresh child; returns CPU ms (best of three) or null on timeout. */
const CHILD = `
const fs = require('fs');
const [root, mod, repo] = process.argv.slice(1);
const { GateTestConfig } = require(repo + '/src/core/config');
const Mod = require(repo + '/src/modules/' + mod);
const result = { checks: [], addCheck(n, p, d = {}) { this.checks.push({ name: n, passed: p, ...d }); } };
const t0 = process.cpuUsage();
Promise.resolve(new Mod().run(result, Object.assign(new GateTestConfig(root), {}))).then(() => {
  const t = process.cpuUsage(t0);
  process.stdout.write(JSON.stringify({ ms: (t.user + t.system) / 1000, n: result.checks.length }));
});
`;

function cpuMs(text, mod, repo = path.join(__dirname, '..')) {
  const root = makeTempDir('gt-mclose-');
  try {
    fs.writeFileSync(path.join(root, 'index.js'), text);
    let best = Infinity;
    for (let k = 0; k < 3; k += 1) {
      const r = spawnSync(process.execPath, ['-e', CHILD, root, mod, repo], { encoding: 'utf-8', timeout: 120000, env: { ...process.env, GATETEST_NO_TELEMETRY: '1' } });
      if (r.status !== 0) return null;
      best = Math.min(best, JSON.parse(r.stdout).ms);
      if (best < 100) break;
    }
    return best;
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

const MODS = ['no-slop', 'forensic-stub'];
const fill = (unit, bytes) => unit.repeat(Math.ceil(bytes / unit.length)).slice(0, bytes);
const SHAPES = {
  'export function f(': (n) => fill('export function f(', n),
  'export async function f() {': (n) => fill('export async function f() {', n),
  'fetch(': (n) => fill('fetch(', n),
  '({[': (n) => fill('({[', n),
  ')': (n) => fill(')', n),
  '"(': (n) => fill('"(', n),
  '`${(': (n) => fill('`${(', n),
  'alternating ( { then closed': (n) => { const h = Math.floor(n / 4); return '({'.repeat(h) + '})'.repeat(h); },
  'complete small functions': (n) => fill('function f(){} ', n),
  'onClick={ unclosed': (n) => fill('<b onClick={', n),
  'const f: T = (a) => {} repeated': (n) => fill('const f = (a) => {}; ', n),
  'onClick={x} then function f( (no close paren)': (n) => 'onClick={x}; ' + fill('function f(', n),
  'onClick={x} then const x: (no =)': (n) => 'onClick={x}; ' + fill('const x: ', n),
};

const OLD_ROUTE_RE = /\bexport\b[^\n]*\b(?:GET|POST|PUT|PATCH|DELETE)\b|\.\s*(?:get|post|put|patch|delete)\s*\(/;
function oldEmptyFnNames(masked) {
  const names = new Set();
  const decl = /(?:const|let|var)\s+([\w$]+)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^()]*\)|[\w$]+)\s*=>\s*\{\s*\}|function\s+([\w$]+)\s*\([^)]*\)\s*\{\s*\}/g;
  let d;
  while ((d = decl.exec(masked)) !== null) names.add(d[1] || d[2]);
  return names;
}
const sameSet = (a, b) => a.size === b.size && [...a].every((x) => b.has(x));

describe('hasRouteHint and emptyFnNames identity with the old expressions', () => {
  const HAND2 = [
    '', 'export const GET = 1', 'export async function POST() {}', 'xexport GET', 'export\nGET', 'export GETx', 'export x\nexport GET', 'export export GET',
    'app.get("/")', 'a . post (', 'router\n.delete\n(', 'export default function handler() {}', 'exports GET', 'export const x = {GET: 1}',
    'const f = () => {}', 'let g = async (a, b) => {  }', 'var h = x => {}', 'const a: T = () => {}', 'const a: = () => {}', 'const a:T=()=>{}',
    'function f() {}', 'function f(a, b) { }', 'function f(a {}) {}', 'function f( ) {} function g() {}', 'xconst a = () => {}', 'const async = async => {}',
    'const f = async x => {}', 'const f = asyncx => {}', 'const f = async (x) => {}', 'const f = ((x)) => {}', 'const f = (a(b)) => {}', 'const f: (a: number) => void = () => {}',
    'const f = () => { return }', 'function function f() {}', 'const const f = () => {}', 'const f = () =>\n{\n}', 'function f()\r\n{}', 'const f = (',
  ];
  it('hand list', () => {
    for (const h of HAND2) {
      assert.strictEqual(hasRouteHint(h), OLD_ROUTE_RE.test(h), JSON.stringify(h));
      assert.ok(sameSet(emptyFnNames(h), oldEmptyFnNames(h)), JSON.stringify(h));
      const big = h + '\n' + h.repeat(3);
      assert.strictEqual(hasRouteHint(big), OLD_ROUTE_RE.test(big));
      assert.ok(sameSet(emptyFnNames(big), oldEmptyFnNames(big)));
    }
  });
  it('30,000 seeded random texts each, zero differences', () => {
    const ALPHA = ['export', ' ', ' ', '\n', 'GET', 'POST', 'get', 'post', '.', '(', ')', '{', '}', '=>', '=', ':', 'const', 'let', 'var', 'function', 'async', 'f', 'g', 'x', ',', ';', '$', '\r'];
    const FRAGS = ['const f = ', 'let g', ' = ', ': T', ': ', '(a, b)', '()', ' => ', '{}', '{ }', '{ x }', 'async ', 'async', 'x', 'function ', 'function h', '(', ')', ';', '\n', ' ', 'var v = ', '=> {}', 'export const GET = ', '.get(', 'export '];
    let seed = 777;
    const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
    let routeBad = 0;
    let fnBad = 0;
    let fnHits = 0;
    let routeHits = 0;
    for (let n = 0; n < 30000; n += 1) {
      const len = 1 + Math.floor(rnd() * 30);
      let t = '';
      const pool = n % 2 ? ALPHA : FRAGS;
      for (let k = 0; k < (n % 2 ? len : 1 + Math.floor(rnd() * 8)); k += 1) t += pool[Math.floor(rnd() * pool.length)];
      if (hasRouteHint(t) !== OLD_ROUTE_RE.test(t)) routeBad += 1;
      if (OLD_ROUTE_RE.test(t)) routeHits += 1;
      const a = emptyFnNames(t);
      const b = oldEmptyFnNames(t);
      if (!sameSet(a, b)) fnBad += 1;
      if (b.size) fnHits += 1;
    }
    assert.strictEqual(routeBad, 0);
    assert.strictEqual(fnBad, 0);
    assert.ok(routeHits > 300 && fnHits > 15, `controls must fire: ${routeHits} route, ${fnHits} fn`);
  });
});

describe('whole modules are linear on one hostile line', () => {
  for (const [name, make] of Object.entries(SHAPES)) {
    for (const mod of MODS) {
      it(`${mod}: 1,000,000-byte line of ${name} under 1.5 s CPU`, () => {
        const ms = cpuMs(make(1000000), mod);
        assert.notStrictEqual(ms, null, 'timed out or crashed: NOT CHECKED');
        assert.ok(ms < 1500, `${ms} ms`);
      });
    }
  }

  const RATIO_CASES = [['no-slop', 'export function f('], ['forensic-stub', 'export function f('], ['forensic-stub', 'onClick={x} then function f( (no close paren)'], ['forensic-stub', 'onClick={x} then const x: (no =)']];
  for (const [mod, shape] of RATIO_CASES) {
    it(`ratio: ${mod} on ${shape}: 8n costs under 20x n`, () => {
      const n = 40000;
      const small = cpuMs(SHAPES[shape](n), mod);
      const big = cpuMs(SHAPES[shape](n * 8), mod);
      assert.ok(small !== null && big !== null);
      assert.ok(big / Math.max(small, 50) < 20, `${small} ms -> ${big} ms`);
    });
  }
});
