'use strict';
// The redos analysis must not depend on WHICH characters a pattern is written with: its symbolic input is derived from
// the pattern's own character classes (src/core/regex-continuation.js classRepresentatives), never from a list of
// letters. Round 7 found `(c+)+$` quiet while `(a+)+$` was reported (68 of 77 single characters were missed).
//
// 1. Invariance: each template is instantiated with EVERY printable ASCII character (as a literal) and with classes;
//    the verdict must be the template's, whatever the characters are.
// 2. Truth: 64 seeded random instantiations are measured in the real engine (CPU time at three sizes, the attack built
//    from members/non-members found by testing the class itself, not by the analysis), and must agree with the label.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('child_process');
const { analyzeRegex } = require('../src/core/regex-ambiguity');

// every non-alphanumeric character is written as a \xHH escape: legal for any character, never a metacharacter
const lit = (code) => (code === undefined ? '' : /[A-Za-z0-9]/.test(String.fromCharCode(code)) ? String.fromCharCode(code) : `\\x${code.toString(16).padStart(2, '0')}`);
const PRINTABLE = Array.from({ length: 95 }, (_, i) => i + 32);
// classes X may be (each with the disjoint symbols the templates need chosen below)
const CLASSES = ['\\d', '\\w', '\\s', '[^,]', '.', '[xy]', '[a-f]', '[^a-f]', '\\D', '\\W'];

const memberOf = (source) => { const re = new RegExp(`^(?:${source})$`); return (code) => re.test(String.fromCharCode(code)); };
/** The first characters (0..127, preferring printable) that are not members of any of `sources`. */
function outside(sources, count = 3) {
  const tests = sources.map(memberOf);
  const order = [...PRINTABLE, 10, 9, 13, 0, 1, 2];
  return order.filter((c) => !tests.some((t) => t(c))).slice(0, count);
}

// label: what the analysis must say, and what the engine does (measured: exp = time multiplies per character)
const TEMPLATES = [
  { name: '(X+)+$', make: ({ X }) => `(${X}+)+$`, truth: 'exp' },
  { name: '(X+)+Y', make: ({ X, Y }) => `(${X}+)+${Y}`, truth: 'exp' },
  { name: '(?:X|X)*Y', make: ({ X, Y }) => `(?:${X}|${X})*${Y}`, truth: 'exp' },
  { name: '(X|X)*Y', make: ({ X, Y }) => `(${X}|${X})*${Y}`, truth: 'exp' },
  { name: '(X+Z?)+$', make: ({ X, Z }) => `(${X}+${Z}?)+$`, truth: 'exp' },
  { name: '(?:X|X)+Y', make: ({ X, Y }) => `(?:${X}|${X})+${Y}`, truth: 'exp' },
  { name: '(X*)*Y', make: ({ X, Y }) => `(${X}*)*${Y}`, truth: 'exp' },
  { name: '(X+)+', make: ({ X }) => `(${X}+)+`, truth: 'linear' },
  { name: 'X+Y', make: ({ X, Y }) => `${X}+${Y}`, truth: 'linear' },
  { name: '(?:XY)+$', make: ({ X, Y }) => `(?:${X}${Y})+$`, truth: 'linear' },
  { name: '(?:X|Z)+$', make: ({ X, Z }) => `(?:${X}|${Z})+$`, truth: 'linear' },
];

const literalSources = PRINTABLE.map((c) => ({ label: `literal ${JSON.stringify(String.fromCharCode(c))}`, X: lit(c) }));
const classSources = CLASSES.map((c) => ({ label: `class ${c}`, X: c }));
const ALL = [...literalSources, ...classSources];

describe('redos verdicts do not depend on which characters the pattern uses', () => {
  for (const t of TEMPLATES) {
    it(`${t.name}: the same verdict for every printable literal and ${CLASSES.length} classes`, () => {
      let counted = 0;
      for (const { label, X } of ALL) {
        const [y, z] = outside([X], 2);
        if (/Z/.test(t.name) && z === undefined) continue; // a class with a single non-member has no second disjoint symbol
        const re = t.make({ X, Y: lit(y), Z: lit(z) });
        const a = analyzeRegex(re, '');
        assert.strictEqual(a.unknown, false, `${t.name} with ${label}: ${re} is not analysable`);
        assert.strictEqual(a.kind, t.truth === 'exp' ? 'exponential' : null, `${t.name} with ${label}: ${re} -> ${a.kind}`);
        counted += 1;
      }
      assert.ok(counted >= 95 + CLASSES.length - 2, `${counted} instantiations`);
    });
  }

  it('([X-W]+)+$: every printable range, and ranges written with escapes', () => {
    let counted = 0;
    for (let c = 33; c < 126; c += 1) {
      const re = `([${lit(c)}-${lit(c + 1)}]+)+$`;
      const a = analyzeRegex(re, '');
      assert.strictEqual(a.kind, 'exponential', re);
      counted += 1;
    }
    assert.strictEqual(counted, 93);
  });

  it('the analysis source names no probe character: the symbolic input comes from the pattern', () => {
    const fs = require('fs');
    const path = require('path');
    for (const f of ['regex-continuation.js', 'regex-ambiguity.js']) {
      const text = fs.readFileSync(path.join(__dirname, '..', 'src', 'core', f), 'utf8');
      assert.ok(!/PROBE_BASE|PROBE_POOL/.test(text), `${f} still has a fixed probe pool`);
    }
  });
});

describe('several polynomial candidates: the worst degree is reported, whatever their order', () => {
  it('every order of `(a+){1,3}-`, `(a+){1,5}z` and `x` (alternatives or a sequence) reports degree 5', () => {
    const perms = (a) => (a.length < 2 ? [a] : a.flatMap((x, i) => perms([...a.slice(0, i), ...a.slice(i + 1)]).map((p) => [x, ...p])));
    const seen = new Set();
    for (const p of perms(['(a+){1,3}-', '(a+){1,5}z', 'x'])) {
      for (const joined of [p.join('|'), p.filter((x) => x !== 'x').join('')]) {
        const a = analyzeRegex(joined, '');
        seen.add(`${a.kind}:${a.degree}`);
      }
    }
    assert.deepStrictEqual([...seen], ['polynomial:5']);
  });
});

// ---- truth: the real engine, on seeded random instantiations ----
function rng(seed) { let s = seed; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }

/**
 * CPU ms for `re` against each input in turn, in ONE child (a regex cannot be interrupted in-process): an input that
 * does not finish before the timeout, and every later one, is Infinity.
 */
function cpuMs(re, inputs) {
  const script = `const r=new RegExp(${JSON.stringify(`^(?:${re})`)});for(const s of ${JSON.stringify(inputs)}){const t=process.cpuUsage();r.test(s);const c=process.cpuUsage(t);console.log((c.user+c.system)/1000)}`;
  const out = spawnSync(process.execPath, ['-e', script], { timeout: 4000, encoding: 'utf8' });
  const done = String(out.stdout || '').split('\n').filter(Boolean).map(Number);
  return inputs.map((_, i) => (i < done.length ? done[i] : Infinity));
}

/**
 * Per-input MINIMUM CPU ms over up to `repeats` fresh children, stopping at the first look that satisfies `holds`. One
 * burst of load or a cold child can only inflate a reading (merge-train preview for #9367, 2026-11-20: n=16 read 24 ms
 * where it costs 0.2 ms, so 24/104 failed an exponential pattern); extra looks can only lower a minimum toward the
 * truth. A real exponential stays far over the bar at every look, and a linear pattern's minimum stays under its
 * bound, so neither verdict becomes easier to reach by repeating, only less random.
 */
function cpuMsMin(re, inputs, holds, repeats = 5) {
  let best = inputs.map(() => Infinity);
  for (let i = 0; i < repeats; i += 1) {
    const ms = cpuMs(re, inputs);
    best = best.map((b, j) => Math.min(b, ms[j]));
    if (holds(best)) break;
  }
  return best;
}
const LINEAR_GROWTH_LIMIT = 16 ** 1.5;
const isExponential = ([a, c]) => c >= 10 && (c === Infinity || c > a * 8);

describe('redos verdicts equal the measured engine on random instantiations', () => {
  it('64 seeded instantiations: exponential ones blow up in the engine (CPU at n=16 and n=24), linear ones do not', () => {
    const rand = rng(20261114);
    let measured = 0;
    const seen = { exp: 0, linear: 0 };
    while (measured < 64) {
      const t = TEMPLATES[Math.floor(rand() * TEMPLATES.length)];
      const { X } = ALL[Math.floor(rand() * ALL.length)];
      const [y, z] = outside([X], 2);
      if (/Z/.test(t.name) && z === undefined) continue;
      const re = t.make({ X, Y: lit(y), Z: lit(z) });
      // the run character is a MEMBER of X found by testing the class itself; the terminator is a non-member
      const isX = memberOf(X);
      const member = [...PRINTABLE, 10].find((c) => isX(c));
      if (member === undefined) continue;
      const stop = outside([X, lit(y), ...(z === undefined ? [] : [lit(z)])], 1)[0];
      const run = String.fromCharCode(member);
      const label = `${t.name} with ${X}: ${re}`;
      if (t.truth === 'exp') {
        const attack = (n) => `${run.repeat(n)}${/\$$/.test(t.name) ? String.fromCharCode(stop) : ''}`;
        const [a, c] = cpuMsMin(re, [16, 24].map(attack), isExponential);
        assert.ok(isExponential([a, c]), `${label}: expected exponential, CPU ms ${a}/${c}`);
        seen.exp += 1;
      } else {
        // XY: alternate X-member and Y so the match proceeds; the others: a long run
        const attack = (n) => (t.name === '(?:XY)+$' ? `${(run + String.fromCharCode(y)).repeat(n)}!` : `${run.repeat(n)}${String.fromCharCode(stop)}`);
        // Growth, not a millisecond ceiling: 16x the run must cost about 16x (a quadratic about 256x, limit 16^1.5 = 64x). The small
        // reading is floored at 1 ms so a sub-tick CPU reading cannot make the ratio noise; the child's own 4 s timeout reads Infinity.
        const ms = cpuMsMin(re, [800, 12800].map(attack), (m) => m[1] / Math.max(m[0], 1) < LINEAR_GROWTH_LIMIT);
        assert.ok(ms[1] / Math.max(ms[0], 1) < LINEAR_GROWTH_LIMIT, `${label}: expected linear, CPU ms ${ms.join('/')} (limit x${LINEAR_GROWTH_LIMIT})`);
        assert.ok(ms[1] < 4000, `${label}: hang guard, CPU ms ${ms.join('/')}`);
        seen.linear += 1;
      }
      measured += 1;
    }
    assert.ok(seen.exp >= 10 && seen.linear >= 10, JSON.stringify(seen));
  });
});

describe('the exponential / linear classifier itself (controls)', () => {
  it('a known exponential pattern is classified exponential, a known linear one is not', () => {
    const exp = cpuMsMin('(?:a|a)+b', [16, 24].map((n) => 'a'.repeat(n)), isExponential);
    assert.ok(isExponential(exp), `(?:a|a)+b: CPU ms ${exp}`);
    const lin = cpuMsMin('a+b', [16, 24].map((n) => 'a'.repeat(n)), isExponential, 2);
    assert.ok(!isExponential(lin), `a+b: CPU ms ${lin}`);
  });
  it('one inflated reading on the small size does not turn exponential into "not exponential", nor linear into exponential', () => {
    assert.strictEqual(isExponential([24, 104]), false, 'the failing reading as measured, taken alone');
    assert.strictEqual(isExponential([Math.min(24, 0.2), Math.min(104, 44)]), true, 'its minimum with a clean look');
    assert.strictEqual(isExponential([5, 5.5]), false, 'linear stays linear');
  });
});
