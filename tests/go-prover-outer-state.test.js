'use strict';

/**
 * A body the sequential pass never walked (func literal, bare or labeled block, the body of a
 * `;` header) may ADD taint and findings. It may never remove taint from, or a finding in, the
 * code around it: it may not run, may run later, and its variables may be its own. Each FIRE
 * shape here is one the block walker had lost; each QUIET is the same shape with nothing tainted.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { analyzeGoSource, analyzeGoDirectory } = require('../src/core/go-ast-prover');
const { analyzePolyglotSource } = require('../src/core/sovereign-polyglot-dispatch');
const { makeTempDir } = require('./helpers/tmp-dir');

const HEAD = 'package p\nimport ("crypto/md5";"crypto/sha1";"net/http";"os/exec")\n';
const SINK = 'exec.Command(q).Run()';
const run = (body, value = 'r.FormValue("x")') => analyzeGoSource(`${HEAD}func g(w http.ResponseWriter, r *http.Request) {\nq := ${value}\n${body}\n}\n`, 'a.go').findings.map((f) => f.rule);

const OUTER = {
  'closure that runs later': `reset := func() { q = "" }\n${SINK}\nreset()`,
  'callback that may not run': `onErr(func(err error) { q = "" })\n${SINK}`,
  'conditional inside a callback': `do(func() {\nif bad {\nq = "d"\n}\n})\n${SINK}`,
  'labeled loop with break': `L:\nfor _, x := range xs {\nif x == "" {\nq = "d"\nbreak L\n}\n}\n${SINK}`,
  'parameter shadow': `f := func(q string) { q = "d" }\nf("x")\n${SINK}`,
  'named result shadow': `f := func() (q string) {\nq = "d"\nreturn\n}\nf()\n${SINK}`,
  'var shadow': `f := func() {\nvar q string\nq = "d"\n_ = q\n}\nf()\n${SINK}`,
  'header shadow': `if q := "a"; ok {\nq = "d"\n}\n${SINK}`,
  'three-clause for': `for i := 0; i < n; i++ {\nq = "d"\n}\n${SINK}`,
  'another case of a switch in a literal': `do(func() {\nswitch {\ncase a:\nq = "d"\ndefault:\n${SINK}\n}\n})`,
  'a case-local declaration': `switch {\ncase a:\nq := "d"\n_ = q\ndefault:\n${SINK}\n}`,
  'a swap reads the old value': `do(func() {\nq, s = "d", q\nexec.Command(s).Run()\n})`,
};

describe('go prover: an unwalked body never removes taint from the code around it', () => {
  for (const [name, body] of Object.entries(OUTER)) {
    it(`FIRES: ${name}`, () => assert.deepEqual(run(body), ['security:go-exec-command']));
    it(`QUIET: ${name}, nothing tainted`, () => assert.deepEqual(run(body, '"ls"'), []));
  }
  it('FIRES: a value declared in the header is tainted in its body', () => {
    assert.deepEqual(run(`if s := r.FormValue("x"); ok {\nexec.Command(s).Run()\n}`, '"ls"'), ['security:go-exec-command']);
  });
  it('QUIET: a value declared in the header does not leak into the outer variable', () => {
    assert.deepEqual(run(`if q := r.FormValue("x"); ok {\n_ = q\n}\n${SINK}`, '"ls"'), []);
  });
  it('FIRES: the post statement of a for header still assigns', () => {
    assert.deepEqual(run(`for q = "a"; ok; q = r.FormValue("x") {\n${SINK}\n}`, '"ls"'), ['security:go-exec-command']);
  });
  it('QUIET: a constant assigned first inside the body is constant at its own sink', () => {
    assert.deepEqual(run(`do(func() {\nq = "d"\n${SINK}\n})`), []);
  });
});

const SENSITIVE = {
  'package var': (h) => `var ${h} = func(b []byte) [16]byte {\nreturn md5.Sum(b)\n}`,
  'immediate call': (h) => `func f(b []byte) {\n${h} := func(b []byte) [16]byte {\nreturn md5.Sum(b)\n}(b)\n_ = ${h}\n}`,
  'struct field': (h) => `func f(a *A) {\na.${h} = func(b []byte) [20]byte {\nh := sha1.Sum(b)\nreturn h\n}\n}`,
  'composite literal': (h) => `var ${h} = &A{Hash: func(b []byte) [16]byte {\nreturn md5.Sum(b)\n}}`,
  constructor: (h) => `func f() {\n${h} := func() hash.Hash { return md5.New() }\n_ = ${h}\n}`,
};

describe('go prover: a weak hash inside a literal keeps the context of the value it builds', () => {
  for (const [name, wrap] of Object.entries(SENSITIVE)) {
    it(`FIRES: ${name}`, () => assert.deepEqual(analyzeGoSource(`${HEAD}${wrap('tokenHash')}\n`, 'a.go').findings.map((f) => f.rule), ['security:go-weak-crypto']));
    it(`QUIET: ${name}, not a sensitive value`, () => assert.deepEqual(analyzeGoSource(`${HEAD}${wrap('etag')}\n`, 'a.go').findings, []));
  }
});

const CALL = (fn) => `func g(w http.ResponseWriter, r *http.Request) {\n${fn}(r.FormValue("x"))\n}\n`;
const MID = (fn) => `func mid(s string) {\n${fn}(s)\n}\n`;
const DO = 'exec.Command(s).Run()';
const BOUNDS = {
  'a body over the token bound': [`func big(s string) {\n${'a = b + c\n'.repeat(1000)}${DO}\n}\n${MID('big')}`, /over 4000 tokens/],
  'a duplicate function name': [`func d(s string) {\n${DO}\n}\nfunc d(s string) {\n}\n${MID('d')}`, /duplicate function name/],
  'a function past the count bound': [`${MID('last')}${Array.from({ length: 1600 }, (_, i) => `func z${i}() {\n}\n`).join('')}func last(s string) {\n${DO}\n}\n`, /more than 1500 functions/],
  'a chain past the round bound': [`${Array.from({ length: 14 }, (_, i) => `func h${i}(s string) {\n${i === 13 ? DO : `h${i + 1}(s)`}\n}\n`).join('')}${MID('h0')}`, /depth bound/],
};

describe('go prover: a bound is NOT CHECKED with its reason, never a quiet pass', () => {
  for (const [name, [body, reason]] of Object.entries(BOUNDS)) {
    it(`${name}, reached through a wrapper`, () => {
      const res = analyzeGoSource(HEAD + body + CALL('mid'), 'a.go');
      assert.equal(res.status, 'NOT CHECKED');
      assert.equal(res.ok, false);
      assert.match(res.notChecked.join(), reason);
      const poly = analyzePolyglotSource(HEAD + body + CALL('mid'), 'a.go');
      assert.equal(poly.verdict, 'NOT CHECKED');
      assert.match(poly.reason, reason);
    });
    it(`${name}: a constant argument stays PASSED`, () => {
      const res = analyzeGoSource(HEAD + body + CALL('mid').replace('r.FormValue("x")', '"ls"'), 'a.go');
      assert.deepEqual([res.status, res.notChecked], ['PASSED', []]);
    });
  }
  it('a package over the token bound names the helper it did not follow', () => {
    const dir = makeTempDir('go-bound-');
    fs.writeFileSync(path.join(dir, 'a.go'), `${HEAD}func mid(s string) {\n${DO}\n}\n`);
    fs.writeFileSync(path.join(dir, 'b.go'), HEAD + CALL('mid'));
    assert.equal(analyzeGoDirectory(dir).status, 'BLOCKED');
    fs.writeFileSync(path.join(dir, 'gen.go'), `package p\nvar x = []int{\n${'1, 2, 3, 4, 5, 6, 7, 8,\n'.repeat(30000)}}\n`);
    const res = analyzeGoDirectory(dir);
    assert.equal(res.status, 'NOT CHECKED');
    assert.match(res.reason, /package over 400000 tokens/);
    assert.equal(res.notChecked[0].file, 'b.go');
    fs.rmSync(dir, { recursive: true, force: true });
  });
  for (const [name, open, close] of [['literals', 'f(func() {\n', '})\n'], ['ifs', 'if ok {\n', '}\n'], ['bare blocks', '{\n', '}\n']]) {
    it(`5000 nested ${name}: the finding stands and the depth is reported`, () => {
      const res = analyzeGoSource(`${HEAD}func g(r *http.Request) {\n${open.repeat(5000)}exec.Command(r.FormValue("x")).Run()\n${close.repeat(5000)}}\n`, 'a.go');
      assert.deepEqual(res.findings.map((f) => f.rule), ['security:go-exec-command']);
      assert.match(res.notChecked.join(), /nested deeper than/);
    });
  }
  it('3000 nested proven calls do not overflow: the taint passes through', () => {
    const res = analyzeGoSource(`${HEAD}func id(s string) string {\nreturn s\n}\nfunc g(r *http.Request) {\nexec.Command(${'id('.repeat(3000)}r.FormValue("x")${')'.repeat(3000)}).Run()\n}\n`, 'a.go');
    assert.deepEqual(res.findings.map((f) => f.rule), ['security:go-exec-command']);
  });
});
