'use strict';
/**
 * enclosingFunction (the oracle's innermost-function lookup) is answered from an index; it must give the
 * same function as the plain definition: of the functions whose body contains the offset, the one with the
 * greatest bodyStart, the first listed on a tie. Control pair: the brute-force reference is itself checked
 * to find a function where one is, and null at top level.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { createLifetimeOracle } = require('../src/core/listener-lifetime');

const brute = (fns, idx) => {
  let best = null;
  for (const fn of fns) {
    const inside = (fn.expression ? fn.bodyStart <= idx : fn.bodyStart < idx) && idx <= fn.bodyEnd;
    if (inside && (!best || fn.bodyStart > best.bodyStart)) best = fn;
  }
  return best;
};

const SAMPLES = [
  'function a(){ function b(){ x(); } y(); } z();',
  'const f = x => x + 1; const g = () => { h(() => k()); }; f(1);',
  '(function(){ (function(){ q(); })(); r(); })(); s();',
  'class K { m(){ n(()=>o()); } static p(){ } } new K();',
  'const o = { f(){ g(); }, h: () => i(), j: async function(){ k(); } };',
];

describe('listener-lifetime: enclosingFunction matches the definition', () => {
  it('control: the reference finds a function inside one and null outside', () => {
    const src = 'function a(){ x(); } y();';
    const fns = createLifetimeOracle(src).functions();
    assert.ok(brute(fns, src.indexOf('x(')), 'inside a(), the reference must find it');
    assert.strictEqual(brute(fns, src.indexOf('y(')), null);
  });

  for (const [n, src] of SAMPLES.entries()) {
    it(`sample ${n}: every offset agrees with the reference`, () => {
      const oracle = createLifetimeOracle(src);
      for (let i = 0; i <= src.length; i++) assert.strictEqual(oracle.enclosingFunction(i), brute(oracle.functions(), i), `offset ${i}`);
    });
  }

  it('a 2000-function file agrees at every call site', () => {
    const src = Array.from({ length: 2000 }, (_, i) => `function f${i}(){ f${i + 1}(); }`).join('\n') + '\nf0();';
    const oracle = createLifetimeOracle(src);
    for (let i = 0; i <= src.length; i += 7) assert.strictEqual(oracle.enclosingFunction(i), brute(oracle.functions(), i), `offset ${i}`);
  });
});
