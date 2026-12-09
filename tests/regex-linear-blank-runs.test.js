'use strict';
// GT-F.263: a masked line that is a long run of blanks (a minified or blanked
// file: thingsboard's worker-tbel.js, ~8.5k characters) sent three
// `[^;]*?\s*;?\s*$` regexes super-linear (2000 spaces 3 s, 4000 spaces 24 s,
// 8.5k never returned). Each line shape below must stay linear.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { assertGrowsLinearly, HANG_GUARD_MS } = require('./helpers/growth-guard');
const { findSqlConcatInjection } = require('../src/core/request-sink-rules');
const { carriers, guardCoversSink, splitOrCall } = require('../src/core/guard-coverage');
const { norm } = require('../src/core/guard-text');
const { beforeDot } = require('../src/core/test-integrity-live');

const SMALL = 125_000;
const LARGE = 1_000_000;
const LINEAR_OPTS = { sizes: [SMALL, LARGE], maxEscalation: 1 };
const SQL = 'db.query("SELECT * FROM t WHERE a=\'" + q + "\'");';
const run = (lines) => findSqlConcatInjection(lines, lines);

describe('request-sink-rules: blank runs stay linear', () => {
  for (const [name, head] of [['const alias', 'const x ='], ['destructure', 'const { a } ='], ['bare concat', 'where +=']]) {
    it(`${name} over blank runs grows linearly up to ${LARGE} blanks`, async () => {
      let last = null;
      const m = await assertGrowsLinearly(assert, `request-sink-rules: ${name}`, (n) => {
        const input = ['const q = req.query.q;', head + ' '.repeat(n), SQL];
        return () => { last = run(input); };
      }, LINEAR_OPTS);
      assert.ok(m.tLarge < HANG_GUARD_MS, `${name}: ${m.tLarge.toFixed(1)} ms`);
      assert.deepStrictEqual(last, [{ line: 3 }]);
    });
  }
  it(`blanks before a trailing semicolon grow linearly up to ${LARGE} blanks`, async () => {
    let last = null;
    const m = await assertGrowsLinearly(assert, 'request-sink-rules: trailing semicolon', (n) => {
      const lines = ['const q = req.query.q;', 'const x = ' + ' '.repeat(n) + ' ;', SQL];
      return () => { last = run(lines); };
    }, LINEAR_OPTS);
    assert.ok(m.tLarge < HANG_GUARD_MS, `trailing semicolon: ${m.tLarge.toFixed(1)} ms`);
    assert.deepStrictEqual(last, [{ line: 3 }]);
  });
  it('QUADRATIC CONTROL: assertGrowsLinearly rejects a super-linear blank-run scanner', async () => {
    function quadraticBlankScan(line) {
      let misses = 0;
      for (let i = 0; i < line.length; i += 1) {
        if (line.charCodeAt(i) === 32) {
          let found = false;
          for (let j = i + 1; j < line.length; j += 1) {
            if (line.charCodeAt(j) === 59) { found = true; break; }
          }
          if (!found) misses += 1;
        }
      }
      return misses;
    }
    for (let w = 0; w < 5; w += 1) assert.strictEqual(quadraticBlankScan(' '.repeat(400)), 400);
    await assert.rejects(
      assertGrowsLinearly(assert, 'quadratic blank-run control', (n) => {
        const line = ' '.repeat(n);
        return () => { assert.strictEqual(quadraticBlankScan(line), n); };
      }, { sizes: [500, 4000], maxEscalation: 1 }),
      /super-linear growth/,
    );
  });
});

describe('request-sink-rules: captures unchanged on normal code (control pair)', () => {
  it('FIRES: a direct alias of request data reaches a concatenated query', () => {
    assert.deepStrictEqual(run(['const q = req.query.q;', SQL]), [{ line: 2 }]);
  });
  it('FIRES: alias with a type annotation, spaces before the semicolon, and a destructure', () => {
    assert.deepStrictEqual(run(['const q : string = req.query.q ;', SQL]), [{ line: 2 }]);
    assert.deepStrictEqual(run(['const { q } = req.body', SQL]), [{ line: 2 }]);
  });
  it('FIRES: a tainted WHERE fragment held in a variable', () => {
    const lines = ['const q = req.query.q;', 'let where = "a=" + q;', 'db.query("SELECT * FROM t WHERE " + where);'];
    assert.deepStrictEqual(run(lines), [{ line: 3 }]);
  });
  it('QUIET: a literal value, and a statement with a second statement after the semicolon', () => {
    assert.deepStrictEqual(run(['const q = "fixed";', SQL]), []);
    assert.deepStrictEqual(run(['const q = req.query.q; foo();', SQL]), []);
  });
  it('QUIET: a parameterised query', () => {
    assert.deepStrictEqual(run(['const q = req.query.q;', 'db.query("SELECT * FROM t WHERE a=?", [q]);']), []);
  });
});

describe('guard-coverage: blank runs stay linear', () => {
  it(`destructure and or-exit shapes grow linearly up to ${LARGE} blanks`, async () => {
    let lastCarriers = null;
    let lastCovered = null;
    const m = await assertGrowsLinearly(assert, 'guard-coverage: destructure and or-exit', (n) => {
      const lines = ['const {' + ' '.repeat(n), 'x(' + ' '.repeat(n), 'x ||' + ' '.repeat(n), 'sink(a)'];
      return () => {
        lastCarriers = carriers(lines, lines, 3, ['req.query.a'], () => false);
        lastCovered = guardCoversSink({ lines, masked: lines, sinkIdx: 3, tainted: ['a'], isGuardOp: () => false });
      };
    }, LINEAR_OPTS);
    assert.deepStrictEqual(
      { ok: m.tLarge < HANG_GUARD_MS, recs: lastCarriers.recs, covered: lastCovered },
      { ok: true, recs: [], covered: false },
      `guard-coverage: ${m.tLarge.toFixed(1)} ms`,
    );
  });
  it('norm: linear on a blank run, and unchanged on normal text', async () => {
    let last = '';
    const m = await assertGrowsLinearly(assert, 'guard-text: norm', (n) => {
      const s = 'x' + ' '.repeat(n) + 'y';
      return () => { last = norm(s); };
    }, LINEAR_OPTS);
    assert.ok(m.tLarge < HANG_GUARD_MS, `norm: ${m.tLarge.toFixed(1)} ms`);
    assert.strictEqual(last, 'x y');
    assert.strictEqual(norm('a . b\n .  c   d'), 'a.b.c d');
    assert.strictEqual(norm('  req . query .name '), ' req.query.name ');
  });
  it('beforeDot: linear on a blank run, same answer as the split it replaced', async () => {
    let last = '';
    const m = await assertGrowsLinearly(assert, 'test-integrity-live: beforeDot', (n) => {
      const s = 'x' + ' '.repeat(n) + 'y';
      return () => { last = beforeDot(s); };
    }, LINEAR_OPTS);
    assert.ok(m.tLarge < HANG_GUARD_MS, `beforeDot: ${m.tLarge.toFixed(1)} ms`);
    assert.strictEqual(last.length, LARGE + 2);
    for (const t of ['a.b', 'a  .  b.c', '  a ', 'a\n.b', '.b', 'plain', 'x \t.']) assert.strictEqual(beforeDot(t), t.split(/\s*\.\s*/)[0], JSON.stringify(t));
  });
  it('splitOrCall: FIRES on `A || abort(res);`, QUIET on shapes without a trailing call', () => {
    assert.deepStrictEqual(splitOrCall('  ok(v) || abort(res);'), ['  ok(v) || abort(res);', '  ', 'ok(v)', 'abort', 'res']);
    assert.strictEqual(splitOrCall('a || b'), null);
    assert.strictEqual(splitOrCall('abort(res)'), null);
    assert.strictEqual(splitOrCall('|| abort(res)'), null);
  });
  it('carriers still reads a normal destructure of request data', () => {
    const lines = ['const { name } = req.query;', 'sink(name)'];
    const { recs } = carriers(lines, lines, 1, ['req.query.name'], () => false);
    assert.ok(recs.some((r) => r.name === 'name' && r.kind === 'alias'));
  });
});
