'use strict';

/**
 * Minimal expect/spyOn/test.each surface over node:test + node:assert, so
 * tests written in the describe/test/expect style run under
 * scripts/run-tests.js. Only the matchers the evidence-bundle tests use.
 */

const nodeTest = require('node:test');
const assert = require('node:assert/strict');
const util = require('node:util');

const spies = [];

function fmt(args) {
  return args.map((a) => util.format('%o', a)).join(', ');
}

function matchers(actual, negate) {
  const check = (pass, message) => {
    if (negate ? pass : !pass) assert.fail(`${negate ? 'not ' : ''}${message}`);
  };
  const m = {
    toBe: (e) => check(Object.is(actual, e), `toBe ${fmt([e])}, got ${fmt([actual])}`),
    toEqual: (e) => {
      let pass = true;
      try { assert.deepEqual(actual, e); } catch { pass = false; }
      check(pass, `toEqual ${fmt([e])}, got ${fmt([actual])}`);
    },
    toContain: (e) => check(actual.includes(e), `toContain ${fmt([e])} in ${fmt([actual])}`),
    toMatch: (e) => check((typeof e === 'string' ? actual.includes(e) : e.test(actual)), `toMatch ${e} in ${fmt([actual])}`),
    toHaveLength: (n) => check(actual.length === n, `length ${n}, got ${actual.length}`),
    toBeTruthy: () => check(Boolean(actual), `truthy, got ${fmt([actual])}`),
    toBeGreaterThanOrEqual: (n) => check(actual >= n, `>= ${n}, got ${actual}`),
    toBeLessThanOrEqual: (n) => check(actual <= n, `<= ${n}, got ${actual}`),
    toThrow: (e) => {
      let err = null;
      try { actual(); } catch (x) { err = x; }
      const ok = err !== null && (e === undefined || (typeof e === 'string' ? String(err.message).includes(e) : new RegExp(e).test(err.message)));
      check(ok, `toThrow ${e === undefined ? '' : fmt([e])}`);
    },
    toHaveBeenCalled: () => check(actual.mock.calls.length > 0, 'toHaveBeenCalled'),
    toHaveBeenCalledTimes: (n) => check(actual.mock.calls.length === n, `called ${n} times, got ${actual.mock.calls.length}`),
    toHaveBeenCalledWith: (...a) => {
      const hit = actual.mock.calls.some((c) => {
        try { assert.deepEqual(c, a); return true; } catch { return false; }
      });
      check(hit, `toHaveBeenCalledWith ${fmt(a)}, calls ${fmt(actual.mock.calls)}`);
    },
  };
  return m;
}

function expect(actual) {
  return Object.assign(matchers(actual, false), { not: matchers(actual, true) });
}

function spyOn(obj, name) {
  const original = obj[name];
  let impl = null;
  const spy = function spied(...args) {
    spy.mock.calls.push(args);
    return impl ? impl(...args) : original.apply(this, args);
  };
  spy.mock = { calls: [] };
  spy.mockImplementation = (fn) => { impl = fn; return spy; };
  obj[name] = spy;
  spies.push(() => { obj[name] = original; });
  return spy;
}

const mock = {
  restore() {
    while (spies.length) spies.pop()();
  },
};

function test(name, fn) {
  return nodeTest.test(name, fn);
}
test.each = (rows) => (name, fn) => {
  for (const row of rows) {
    const args = Array.isArray(row) ? row : [row];
    nodeTest.test(util.format(name.replace(/%p/g, '%o'), ...args), () => fn(...args));
  }
};

module.exports = {
  describe: nodeTest.describe,
  test,
  expect,
  spyOn,
  mock,
  beforeEach: nodeTest.beforeEach,
  afterEach: nodeTest.afterEach,
};
