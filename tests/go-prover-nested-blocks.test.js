'use strict';

/**
 * Recall controls for the Go prover's block walker (`src/core/go-block-walker.js`).
 * The prover used to analyse only statements that opened with a block keyword, so a taint
 * assigned inside a bare block, a labeled statement, a func literal (assignment value or call
 * argument) or a three-clause `for` was never tracked to its sink. One FIRE and one QUIET
 * per shape: FIRE assigns request data then concatenates it into db.Query inside the shape,
 * QUIET does the same with a constant.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { analyzeGoSource } = require('../src/core/go-ast-prover');

const HEAD = 'package main\nimport ("net/http";"database/sql")\nvar db *sql.DB\n';
const FIRE = 'q := r.FormValue("x")\ndb.Query("select " + q)';
const QUIET = 'q := "const"\ndb.Query("select " + q)';
const run = (body) => analyzeGoSource(`${HEAD}func h(w http.ResponseWriter, r *http.Request) {\n${body}\n}\n`, 'a.go').findings.map((f) => f.rule);

const SHAPES = {
  'bare block': (s) => `{\n${s}\n}`,
  'nested bare block': (s) => `for {\n{\n${s}\n}\n}`,
  'three-clause for': (s) => `for i := 0; i < 2; i++ {\n${s}\n}`,
  'range for': (s) => `for _, v := range xs {\n_ = v\n${s}\n}`,
  'if with init': (s) => `if z := 1; z > 0 {\n${s}\n}`,
  'else branch': (s) => `if ok {\n_ = 1\n} else {\n${s}\n}`,
  'switch case': (s) => `switch r.Method {\ncase "GET":\n${s}\n}`,
  'select case': (s) => `select {\ncase <-c:\n${s}\n}`,
  'immediate closure': (s) => `func() {\n${s}\n}()`,
  'go closure': (s) => `go func() {\n${s}\n}()`,
  'defer closure': (s) => `defer func() {\n${s}\n}()`,
  'labeled for': (s) => `L:\nfor {\n${s}\nbreak L\n}`,
  'labeled block': (s) => `L: {\n${s}\n}`,
  'closure assigned': (s) => `f := func() {\n${s}\n}\nf()`,
  'closure with result': (s) => `f := func() error {\n${s}\nreturn nil\n}\n_ = f`,
  'closure as call argument': (s) => `run(func() {\n${s}\n})`,
};

describe('go prover walks every block shape', () => {
  for (const [name, wrap] of Object.entries(SHAPES)) {
    it(`FIRES: tainted concat inside ${name}`, () => {
      assert.deepEqual(run(wrap(FIRE)), ['security:go-sql-concat']);
    });
    it(`QUIET: constant query inside ${name}`, () => {
      assert.deepEqual(run(wrap(QUIET)), []);
    });
  }
  it('QUIET: a taint reassigned to a constant in a bare block does not reach the sink', () => {
    assert.deepEqual(run('q := r.FormValue("x")\n{\nq = "const"\ndb.Query("select " + q)\n}'), []);
  });
  it('FIRES: := in a bare block shadows, so the outer taint still reaches the sink', () => {
    assert.deepEqual(run('q := r.FormValue("x")\n{\nq := "c"\n_ = q\n}\ndb.Query("select " + q)'), ['security:go-sql-concat']);
  });
  it('FIRES: an outer assignment before the shadowing := in the same block is kept', () => {
    assert.deepEqual(run('q := "c"\nif ok {\nq = r.FormValue("x")\nq := "d"\n_ = q\n}\ndb.Query("select " + q)'), ['security:go-sql-concat']);
  });
  it('FIRES: an outer constant assignment inside a bare block does not clear the taint after it', () => {
    assert.deepEqual(run('q := r.FormValue("x")\n{\nq = "c"\nq := r.FormValue("y")\n_ = q\n}\ndb.Query("select " + q)'), ['security:go-sql-concat']);
  });
  it('QUIET: the shadowing := inside the block is constant at its own sink', () => {
    assert.deepEqual(run('q := r.FormValue("x")\n{\nq := "c"\ndb.Query("select " + q)\n}'), []);
  });
  it('QUIET: plain reassignment of the outer variable clears its taint', () => {
    assert.deepEqual(run('q := r.FormValue("x")\nq = "c"\ndb.Query("select " + q)'), []);
  });
  it('QUIET: a composite literal is not mistaken for a block', () => {
    assert.deepEqual(run('m := map[string]string{"a": "b"}\ndb.Query("select 1")\n_ = m'), []);
  });
});

// Each shape holds one more body per level. The walk must visit every body once: `stats.blocks`
// (a count, not a clock) grows by the same constant per level instead of doubling.
const NESTS = {
  'if init literal': (s) => `if err := tx(func() error {\n${s}\nreturn nil\n}); err != nil {\n_ = err\n}`,
  'if body call literal': (s) => `if ok {\nrun(func() {\n${s}\n})\n}`,
  'for header literal': (s) => `for run(func() bool {\n${s}\nreturn true\n}) {\n_ = 1\n}`,
  'for body call literal': (s) => `for i := 0; i < 2; i++ {\nrun(func() {\n${s}\n})\n}`,
  'switch tag literal': (s) => `switch run(func() int {\n${s}\nreturn 1\n}) {\ncase 1:\n_ = 1\n}`,
  'switch case body': (s) => `switch n {\ncase 1:\nrun(func() {\n${s}\n})\n}`,
  'select case body': (s) => `select {\ncase <-c:\nrun(func() {\n${s}\n})\n}`,
  'go call literal': (s) => `go run(func() {\n${s}\n})`,
  'go closure': (s) => `go func() {\n${s}\n}()`,
  'defer call literal': (s) => `defer run(func() {\n${s}\n})`,
  'labeled for': (s) => `L:\nfor {\nrun(func() {\n${s}\n})\n}`,
  'bare block': (s) => `{\nrun(func() {\n${s}\n})\n}`,
  'assigned closure': (s) => `f := func() {\n${s}\n}\nf()`,
};

describe('go prover walks each nested body exactly once', () => {
  const at = (wrap, depth, body) => {
    let s = body;
    for (let d = 0; d < depth; d += 1) s = wrap(s);
    return analyzeGoSource(`${HEAD}func h(w http.ResponseWriter, r *http.Request) {\n${s}\n}\n`, 'a.go');
  };
  for (const [name, wrap] of Object.entries(NESTS)) {
    it(`${name}: block visits stay linear to depth 30`, () => {
      const step = at(wrap, 1, '_ = 1').stats.blocks - at(wrap, 0, '_ = 1').stats.blocks;
      let prev = at(wrap, 0, '_ = 1').stats.blocks;
      for (let d = 1; d <= 30; d += 1) { // ascending, so an exponential walk fails at a small depth
        const blocks = at(wrap, d, '_ = 1').stats.blocks;
        assert.ok(blocks - prev <= step, `depth ${d}: ${blocks - prev} new visits, ${step} expected`);
        prev = blocks;
      }
    });
    it(`FIRES at depth 30 and QUIET on a constant: ${name}`, () => {
      assert.deepEqual(at(wrap, 30, FIRE).findings.map((f) => f.rule), ['security:go-sql-concat']);
      assert.deepEqual(at(wrap, 30, QUIET).findings, []);
    });
  }
});
