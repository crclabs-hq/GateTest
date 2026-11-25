'use strict';
// GT-F.263: a masked line that is a long run of blanks (a minified or blanked
// file: thingsboard's worker-tbel.js, ~8.5k characters) sent three
// `[^;]*?\s*;?\s*$` regexes super-linear (2000 spaces 3 s, 4000 spaces 24 s,
// 8.5k never returned). Each line shape below must stay linear.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { findSqlConcatInjection } = require('../src/core/request-sink-rules');
const { carriers, guardCoversSink, splitOrCall } = require('../src/core/guard-coverage');
const { norm } = require('../src/core/guard-text');
const { beforeDot } = require('../src/core/test-integrity-live');

const SIZES = [8500, 50000, 1000000];
const LIMIT_MS = 50;
const SQL = 'db.query("SELECT * FROM t WHERE a=\'" + q + "\'");';

function timed(fn) {
  const t = process.hrtime.bigint();
  const out = fn();
  return { out, ms: Number(process.hrtime.bigint() - t) / 1e6 };
}
const run = (lines) => findSqlConcatInjection(lines, lines);

describe('request-sink-rules: blank runs stay linear', () => {
  for (const n of SIZES) {
    for (const [name, head] of [['const alias', 'const x ='], ['destructure', 'const { a } ='], ['bare concat', 'where +=']]) {
      it(`${name} then ${n} blanks, under ${LIMIT_MS} ms`, () => {
        const lines = ['const q = req.query.q;', head + ' '.repeat(n), SQL];
        const { ms } = timed(() => run(lines));
        assert.ok(ms < LIMIT_MS, `${ms.toFixed(1)} ms`);
      });
    }
    it(`${n} blanks before a trailing semicolon, under ${LIMIT_MS} ms`, () => {
      const lines = ['const q = req.query.q;', 'const x = ' + ' '.repeat(n) + ' ;', SQL];
      assert.ok(timed(() => run(lines)).ms < LIMIT_MS);
    });
  }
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
  for (const n of SIZES) {
    it(`destructure and or-exit shapes over ${n} blanks, under ${LIMIT_MS} ms`, () => {
      const masked = ['const {' + ' '.repeat(n), 'x(' + ' '.repeat(n), 'x ||' + ' '.repeat(n), 'sink(a)'];
      const { ms } = timed(() => {
        carriers(masked, masked, 3, ['req.query.a'], () => false);
        guardCoversSink({ lines: masked, masked, sinkIdx: 3, tainted: ['a'], isGuardOp: () => false });
      });
      assert.ok(ms < LIMIT_MS, `${ms.toFixed(1)} ms`);
    });
  }
  it('norm: linear on a blank run, and unchanged on normal text', () => {
    for (const n of SIZES) assert.ok(timed(() => norm('x' + ' '.repeat(n) + 'y')).ms < LIMIT_MS);
    assert.strictEqual(norm('a . b\n .  c   d'), 'a.b.c d');
    assert.strictEqual(norm('  req . query .name '), ' req.query.name ');
  });
  it('beforeDot: linear on a blank run, same answer as the split it replaced', () => {
    for (const n of SIZES) assert.ok(timed(() => beforeDot('x' + ' '.repeat(n) + 'y')).ms < LIMIT_MS);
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
