'use strict';
// A regex taken from a SCANNED repository is never executed until a static check
// has shown it cheap: V8 cannot time out a synchronous regex, so executing a
// hostile pattern would hang the hosted scanner.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { regexAdmissible } = require('../src/core/regex-admission');
const { regexGuards, TRAVERSAL_PROBES, KEY_PROBES_DEEP } = require('../src/core/guard-proofs');
const SecurityModule = require('../src/modules/security');
const evil = require('./helpers/rules-security-cases/evil-regexes');

const literal = (source, flags = '') => `if (!/${source}/${flags}.test(req.body.key)) { return; }`;

describe('static admission', () => {
  it('REJECTS every hostile pattern, and regexGuards never executes one (spy executor)', () => {
    for (const source of evil) {
      assert.strictEqual(regexAdmissible(source), false, source.slice(0, 50));
      let calls = 0;
      const verdict = regexGuards(literal(source), KEY_PROBES_DEEP, () => { calls++; return false; });
      assert.strictEqual(verdict, false, source.slice(0, 50));
      assert.strictEqual(calls, 0, `executed: ${source.slice(0, 50)}`);
    }
  });
  it('ADMITS the strict idioms (control pair), and executes them', () => {
    for (const source of ['^deck-\\d+\\.png$', '^[\\w-]+$', '^[a-z0-9]{8}$', '^(?:a|b)$', '^\\w+$|^x{3}$']) {
      assert.strictEqual(regexAdmissible(source), true, source);
    }
    let calls = 0;
    assert.strictEqual(regexGuards(literal('^deck-\\d+\\.png$'), TRAVERSAL_PROBES, (rx, p) => { calls++; return rx.test(p); }), true);
    assert.ok(calls > 0);
  });
  it('the limits sit exactly where documented', () => {
    assert.strictEqual(regexAdmissible('^a*b*c*$'), true, 'three unbounded');
    assert.strictEqual(regexAdmissible('^a*b*c*d*$'), false, 'four unbounded');
    assert.strictEqual(regexAdmissible('^a{16}b{16}c{16}d{16}$'), true, 'counted up to 16 is small');
    assert.strictEqual(regexAdmissible('^a{17}b{17}c{17}d{17}$'), false, 'counted above 16 is unbounded: four of them');
    assert.strictEqual(regexAdmissible('^a{65}$'), false, 'bound above 64');
    assert.strictEqual(regexAdmissible(`^${'a'.repeat(118)}$`), true, '120 characters');
    assert.strictEqual(regexAdmissible(`^${'a'.repeat(119)}$`), false, '121 characters');
    assert.strictEqual(regexAdmissible('^(?:ab)$'), true, 'an UNquantified group is fine');
    assert.strictEqual(regexAdmissible('^(?:ab)?$'), false, 'a quantified group is not');
  });
  it('the m flag is never a guard, and g/y are stripped, u parse errors are caught', () => {
    assert.strictEqual(regexGuards(literal('^[\\w-]+$', 'm'), TRAVERSAL_PROBES), false);
    assert.strictEqual(regexGuards(literal('^[\\w-]+$', 'g'), TRAVERSAL_PROBES), true);
    assert.strictEqual(regexGuards(literal('^[\\q]+$', 'u'), TRAVERSAL_PROBES), false);
  });
  it('a computed regex is never executed', () => {
    let calls = 0;
    assert.strictEqual(regexGuards('!new RegExp(process.env.P).test(req.body.key)', KEY_PROBES_DEEP, () => { calls++; return false; }), false);
    assert.strictEqual(calls, 0);
  });
});

describe('the module finishes at once on a hostile repository', () => {
  it('the 83-character pattern (and the shorter ones) in a path guard and a key guard: under 1 second', () => {
    const root = makeTempDir('gt-dos-');
    try {
      const bad = `^${'.*'.repeat(40)}x$`;
      const shapes = [bad, '^(?:\\/?\\w?){60}x$', '^(?:.?){40}.{40}x$', '^(?:\\w*\\.?){25}x$'];
      const files = shapes.map((src, i) => [`t${i}.js`, `app.get('/f', (req, res) => {\n  if (!/${src}/.test(req.query.name)) { return; }\n  fs.readFile('/d/' + req.query.name, cb);\n});\n`])
        .concat(shapes.map((src, i) => [`p${i}.js`, `app.post('/s', (req, res) => {\n  const target = {};\n  if (!/${src}/.test(req.body.key)) { return; }\n  target[req.body.key] = req.body.value;\n});\n`]));
      for (const [name, body] of files) fs.writeFileSync(path.join(root, name), body);
      const checks = [];
      const sink = { addCheck(n, p, m) { checks.push({ n, p, ...m }); } };
      const t = process.hrtime.bigint();
      new SecurityModule()._checkPathTraversal(root, sink);
      new SecurityModule()._checkPrototypePollution(root, sink);
      const ms = Number(process.hrtime.bigint() - t) / 1e6;
      assert.ok(ms < 1000, `took ${ms.toFixed(0)} ms`);
      const fired = checks.filter((c) => !c.p);
      assert.strictEqual(fired.length, files.length, 'every hostile guard is "not verifiable": the finding fires');
      assert.ok(fired.every((c) => /too complex to verify/.test(c.message)), fired[0] && fired[0].message);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('property: every admitted pattern executes fast on every probe', () => {
  // A tiny deterministic generator over the grammar the admission check allows.
  let seed = 0x9e3779b9;
  const rnd = (n) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % n; };
  const ATOMS = ['a', 'x', '\\w', '\\d', '\\.', '\\/', '.', '[a-z]', '[^x]', '[\\w.\\/-]', '\\S', '\\s', '_'];
  const QUANTS = ['', '', '', '*', '+', '?', '{2}', '{1,3}', '{0,16}', '{3,}', '{20}', '*?', '+?'];
  const pattern = () => {
    const parts = [];
    const n = 1 + rnd(12);
    for (let i = 0; i < n; i++) {
      const alt = rnd(6) === 0 ? `(?:${ATOMS[rnd(ATOMS.length)]}|${ATOMS[rnd(ATOMS.length)]})` : ATOMS[rnd(ATOMS.length)];
      parts.push(alt + QUANTS[rnd(QUANTS.length)]);
    }
    const body = parts.join('');
    return `^${body}${rnd(3) === 0 ? `|^${ATOMS[rnd(ATOMS.length)]}+$` : '$'}`;
  };
  it('3,000 generated patterns: those admitted run each probe in under 5 ms', () => {
    let admitted = 0;
    let worst = 0;
    for (let i = 0; i < 3000; i++) {
      const source = pattern();
      if (!regexAdmissible(source)) continue;
      admitted++;
      const rx = new RegExp(source);
      for (const probe of [...TRAVERSAL_PROBES, ...KEY_PROBES_DEEP, 'a'.repeat(20), 'x'.repeat(20)]) {
        // Best of three: scheduling noise on a loaded machine is not backtracking; a
        // catastrophic pattern is slow on every run.
        let best = Infinity;
        for (let k = 0; k < 3; k++) {
          const t = process.hrtime.bigint();
          rx.test(probe);
          best = Math.min(best, Number(process.hrtime.bigint() - t) / 1e6);
        }
        worst = Math.max(worst, best);
      }
    }
    assert.ok(admitted >= 500, `only ${admitted} admitted: the generator is not exercising the check`);
    assert.ok(worst < 5, `slowest admitted probe took ${worst.toFixed(2)} ms`);
  });
});
