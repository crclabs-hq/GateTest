'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert');
const { buildEuReadiness } = require('../src/core/eu-readiness');
const { loadScorecards } = require('../website/app/account/compliance/scorecard');

describe('compliance scorecard loader', () => {
  test('returns the engine output for no project root and no scan summary', () => {
    assert.deepStrictEqual(loadScorecards(), buildEuReadiness(null, {}));
  });

  test('is a synchronous, non-empty, deterministic object', () => {
    const result = loadScorecards();
    assert.strictEqual(typeof result, 'object');
    assert.notStrictEqual(typeof result.then, 'function');
    assert.ok(Object.keys(result).length > 0);
    assert.deepStrictEqual(loadScorecards(), loadScorecards());
  });

  test('reports not checked, never a pass, when there is no evidence', () => {
    const items = Object.values(loadScorecards().scorecards).flatMap((c) => c.items);
    assert.ok(items.length > 0);
    assert.ok(items.every((i) => i.state === 'NOT CHECKED'));
  });
});
