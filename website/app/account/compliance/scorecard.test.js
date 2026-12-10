'use strict';

const { describe, test, expect, beforeAll, afterAll, setSystemTime } = require('bun:test');
const { buildEuReadiness } = require('../../../../src/core/eu-readiness');
const { loadScorecards } = require('./scorecard');

// Visits every key/value pair in a nested result, without assuming its shape.
function walk(value, visit, key = '') {
  visit(key, value);
  if (value !== null && typeof value === 'object') {
    for (const [childKey, child] of Object.entries(value)) {
      walk(child, visit, childKey);
    }
  }
}

describe('compliance scorecard loader', () => {
  // Freeze the clock so any generated timestamp cannot make comparisons flaky.
  beforeAll(() => {
    setSystemTime(new Date('2026-01-15T00:00:00.000Z'));
  });

  afterAll(() => {
    setSystemTime();
  });

  test('returns the engine output for no project root and no scan summary', () => {
    expect(loadScorecards()).toEqual(buildEuReadiness(null, {}));
  });

  test('returns a non-empty object synchronously', () => {
    const result = loadScorecards();

    expect(result).not.toBeNull();
    expect(typeof result).toBe('object');
    expect(typeof result.then).not.toBe('function');
    expect(Object.keys(result).length).toBeGreaterThan(0);
  });

  test('is deterministic across calls', () => {
    expect(loadScorecards()).toEqual(loadScorecards());
  });

  test('reports items as not checked when there is no evidence', () => {
    expect(JSON.stringify(loadScorecards())).toMatch(/not[ _-]?checked/i);
  });

  test('never draws a pass from missing evidence', () => {
    const passes = [];

    walk(loadScorecards(), (key, value) => {
      const passStatus = typeof value === 'string' && /^(pass|passed)$/i.test(value);
      const passFlag = value === true && /^(pass|passed)$/i.test(key);
      if (passStatus || passFlag) passes.push({ key, value });
    });

    expect(passes).toEqual([]);
  });
});
