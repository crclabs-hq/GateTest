'use strict';

/**
 * Differential test: the prover without summaries reports every FIRE shape, so a function summary
 * must not silence it. Only a proof that the callee never returns the argument (QUIET) may.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { analyzeGoSource } = require('../src/core/go-ast-prover');
const { FIRE, QUIET, ADVISORY_FIRE, ADVISORY_QUIET } = require('./helpers/go-taint-shapes');

const rules = (code) => [...new Set(analyzeGoSource(code, 'main.go').findings.map((f) => f.rule).filter((r) => /exec-command|sql/.test(r)))];

describe('an unmodelled callee keeps the argument taint', () => {
  for (const [name, code] of Object.entries(FIRE)) {
    it(`FIRES: ${name}`, () => assert.deepEqual(rules(code), [name.startsWith('db.Query') ? 'security:go-sql-concat' : 'security:go-exec-command']));
  }
  for (const [name, code] of Object.entries(ADVISORY_FIRE)) {
    it(`FIRES advisory: ${name}`, () => assert.deepEqual(rules(code), ['security:go-sql-param-format']));
  }
});

describe('a callee proven not to return the argument removes the taint', () => {
  for (const [name, code] of Object.entries({ ...QUIET, ...ADVISORY_QUIET })) {
    it(`QUIET: ${name}`, () => assert.deepEqual(rules(code), []));
  }
  it('a test file never uses a proof', () => {
    assert.equal(analyzeGoSource(QUIET.constant, 'main_test.go').findings.filter((f) => f.rule === 'security:go-exec-command').length, 1);
  });
});

describe('the summary work is bounded by counters', () => {
  const HEAD = 'package main\nimport ("net/http";"os/exec")\n';
  const run = (body) => analyzeGoSource(HEAD + body, 'main.go').interprocedural;

  it('functions that name no sink and call no sink helper are never analysed for a summary', () => {
    assert.equal(run(Array.from({ length: 50 }, (_, i) => `func f${i}(s string) string {\nreturn s\n}`).join('\n')).analyses, 0);
  });
  it('a single-parameter sink helper is analysed once; its caller once more', () => {
    assert.equal(run('func a(s string) {\nexec.Command("sh", "-c", s).Run()\n}\nfunc b(s string) {\na(s)\n}').analyses, 2);
  });
  it('mutual recursion converges within the round bound', () => {
    const ip = run('func a(s string) {\nb(s)\n}\nfunc b(s string) {\na(s)\nexec.Command("sh", "-c", s).Run()\n}');
    assert.deepEqual(ip.notes, []);
    assert.ok(ip.analyses <= 8, `${ip.analyses} analyses`);
  });
  it('the work bound stops a many-parameter package, says so, and the taint still passes through', () => {
    const params = Array.from({ length: 60 }, (_, i) => `p${i} string`).join(', ');
    const uses = Array.from({ length: 60 }, (_, i) => `exec.Command("sh", "-c", p${i}).Run()`).join('\n');
    const fns = Array.from({ length: 12 }, (_, i) => `func f${i}(${params}) string {\n${uses}\nreturn p0\n}`).join('\n');
    const res = analyzeGoSource(`${HEAD}${fns}\nfunc id(s string) string {\nreturn s\n}\nfunc h(w http.ResponseWriter, r *http.Request) {\nexec.Command("sh", "-c", id(r.FormValue("c"))).Run()\n}\n`, 'main.go');
    assert.match(res.interprocedural.notes.join(), /work bound/);
    assert.ok(res.findings.some((f) => f.source === 'r.FormValue'));
  });
});
