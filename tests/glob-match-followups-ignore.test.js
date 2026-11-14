'use strict';

// DOS-GLOB-2 seam 3: .gatetestignore / .gatetest.json `ignore` globs. The old
// regex translation lives HERE as the reference; the product no longer builds a
// RegExp from ignore text. Differences allowed: none (`?` was already one
// non-slash character, not a quantifier, so it is unchanged too).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ignore = require('../src/core/ignore-file');
const { compileIgnoreGlob, newBudget, MAX_PATTERN } = require('../src/core/glob-match');

function oldGlobToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') { re += '.*'; i += 1; } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if ('/.+^${}()|[]\\'.includes(c)) re += '\\' + c;
    else re += c;
  }
  return new RegExp('^' + re + '$', 'i');
}

function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}

const ALPHA = ['a', 'b', 'A', 'c', '.', '-', '_', '@', '+', '(', '[', '{', '$', '^', '|', ' ', '/', '/', 'x', 'é'];

describe('ignore globs: differential against the old regex translation', () => {
  it('agrees on 6,000 seeded random safe cases (<= 3 wildcards, short strings)', () => {
    const r = rng(20261114);
    const pick = () => ALPHA[Math.floor(r() * ALPHA.length)];
    let matched = 0;
    for (let n = 0; n < 6000; n += 1) {
      let pat = '';
      const plen = 1 + Math.floor(r() * 8);
      let wild = 0;
      for (let i = 0; i < plen; i += 1) {
        const q = r();
        if (q < 0.18 && wild < 3) { pat += '*'; wild += 1; if (r() < 0.4) pat += '*'; }
        else if (q < 0.26 && wild < 3) { pat += '?'; wild += 1; }
        else pat += pick();
      }
      let text = '';
      const tlen = Math.floor(r() * 10);
      for (let i = 0; i < tlen; i += 1) text += pick();
      if (n % 3 === 0) text = pat.replace(/\*+/g, () => 'ab').replace(/\?/g, 'z');
      const want = oldGlobToRegExp(pat).test(text);
      const got = compileIgnoreGlob(pat).test(text);
      if (want) matched += 1;
      assert.equal(got, want, `pattern ${JSON.stringify(pat)} text ${JSON.stringify(text)}`);
    }
    assert.ok(matched > 500, `positive control: only ${matched} cases matched, the corpus is not exercising matches`);
  });

  const REAL = ['src/**', '**/*.test.js', 'tests/fixtures/**', '*.min.js', 'packages/*/dist/**', 'docs/', '/build', 'a/**/b', 'src/*.js', 'a?c', '**', '*'];
  const PATHS = ['src/a.js', 'src/x/y/z.ts', 'tests/a.test.js', 'a/b.test.js', 'tests/fixtures/x/y.json', 'tests/fixtures', 'app.min.js', 'dist/app.min.js',
    'packages/ui/dist/index.js', 'packages/ui/src/dist/index.js', 'docs/', 'docs/x.md', '/build', 'build', 'build/x', 'a/b', 'a/x/y/b', 'ab', 'a/b/b', 'abc', 'a/c', 'SRC/A.JS', '', 'src/', 'x\ny'];
  it('agrees on a table of real ignore globs x paths', () => {
    let positives = 0;
    for (const g of REAL) {
      for (const p of PATHS) {
        const want = oldGlobToRegExp(g).test(p);
        if (want) positives += 1;
        assert.equal(compileIgnoreGlob(g).test(p), want, `${g} vs ${JSON.stringify(p)}`);
      }
    }
    assert.ok(positives > 25, `positive control: ${positives}`);
  });

  it('`?` is one non-slash character (as before), never a quantifier', () => {
    assert.equal(compileIgnoreGlob('a?c').test('abc'), true);
    assert.equal(compileIgnoreGlob('a?c').test('ac'), false);
    assert.equal(compileIgnoreGlob('a?c').test('a/c'), false);
    assert.equal(compileIgnoreGlob('colou?r').test('colouxr'), true);
    assert.equal(compileIgnoreGlob('colou?r').test('color'), false);
  });
});

describe('ignore globs: hostile input is bounded by steps, not wall-clock', () => {
  it('a*a*a*a*a*a*a*a*b against a 250-char path', () => {
    const b = newBudget();
    assert.equal(compileIgnoreGlob('a*a*a*a*a*a*a*a*b').test('a'.repeat(250), b), false);
    assert.ok(b.steps <= 9 * 252, `steps ${b.steps}`);
  });
  it('50 and 200 stars', () => {
    for (const n of [50, 200]) {
      const b = newBudget();
      const g = 'a*'.repeat(n) + 'b';
      assert.equal(compileIgnoreGlob(g).test('a'.repeat(250), b), false);
      assert.ok(b.steps <= (2 * n + 2) * 252, `n=${n} steps ${b.steps}`);
    }
  });
  it('**/ x200 against a 200-segment path', () => {
    const b = newBudget();
    const g = '**/'.repeat(200) + 'z';
    const p = Array.from({ length: 200 }, () => 'a').join('/');
    assert.equal(compileIgnoreGlob(g).test(p, b), false);
    assert.ok(b.steps <= 402 * 400, `steps ${b.steps}`);
  });
  it('5,000 ignore lines against findings: 2,000,000 glob tests finish well inside the CPU bound', () => {
    const lines = [];
    for (let i = 0; i < 5000; i += 1) lines.push(`dir${i}/**/*.gen${i % 7}.js`);
    const m = ignore.parse(lines.join('\n'));
    assert.equal(m.rules.length, 5000);
    const t0 = process.cpuUsage();
    let hits = 0;
    for (let i = 0; i < 400; i += 1) {
      if (m.matches({ module: 'm', ruleKey: 'm:r', file: `dir${i * 11}/deep/er/file${i}.gen${(i * 11) % 7}.js` })) hits += 1;
    }
    const cpu = process.cpuUsage(t0);
    assert.ok(hits > 100, `positive control: ${hits}`);
    assert.ok((cpu.user + cpu.system) / 1e6 < 60, `cpu ${(cpu.user + cpu.system) / 1e6}s for 2M glob tests`);
  });
});

describe('ignore globs: over-cap lines are not silently dropped or widened', () => {
  it('a line longer than the cap becomes a warning naming line and cap, and matches nothing', () => {
    const long = `${'a'.repeat(MAX_PATTERN + 1)}/**`;
    const m = ignore.parse(`src/**\n${long}\nsecrets@${'*'.repeat(MAX_PATTERN + 5)}`);
    assert.equal(m.rules.length, 1);
    assert.equal(m.warnings.length, 2);
    assert.equal(m.warnings[0].line, 2);
    assert.match(ignore.formatWarning(m.warnings[0]), /line 2 ignored \(pattern is longer than 1,024 characters and was not applied\)/);
    assert.ok(ignore.formatWarning(m.warnings[1]).length < 300, 'the warning does not echo the whole line');
    assert.equal(m.matches({ module: 'secrets', file: 'anything/at/all.js' }), false);
    assert.equal(m.matches({ module: 'x', file: 'src/a.js' }), true, 'the normal line still applies');
  });
  it('an over-cap entry from .gatetest.json `ignore` is reported against that file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ign-'));
    try {
      const m = ignore.load(dir, ['*'.repeat(2000) + '/x', 'docs/**']);
      assert.equal(m.rules.length, 1);
      assert.equal(m.warnings[0].file, '.gatetest.json');
      assert.equal(m.warnings[0].line, 1);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('a path over the bound does not match a wildcard glob (finding stays visible) and flags the budget', () => {
    const b = newBudget();
    assert.equal(compileIgnoreGlob('src/**').test(`src/${'a'.repeat(9000)}`, b), false);
    assert.equal(b.capped, true);
    assert.equal(compileIgnoreGlob('src/known.js').test('src/known.js', newBudget()), true);
  });
});

describe('ignore-file.js invariant', () => {
  it('never builds a RegExp from ignore text', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'core', 'ignore-file.js'), 'utf8');
    assert.ok(!/RegExp\s*\(/.test(src), 'RegExp( found in ignore-file.js');
    assert.ok(!/_globToRegExp/.test(src));
  });
});
