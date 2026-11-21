'use strict';

// =============================================================================
// Demotions are generated from /noise data, keyed by rule CLASS id. The runner
// finalises severity from the full rule identity, which can carry more
// (`env-vars:missing-from-example:DB_URL`). The lookup must try the class id,
// then the exact identity.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert');

const demotion = require('../src/core/rule-demotion');
const { _applyFieldDemotion } = require('../src/core/runner');

const entry = { from: 'error', to: 'warning', reason: 'field silence data', silencedRate: 0.4, sampleSize: 90 };

describe('field demotion lookup', () => {
  it('a demotion keyed by class id matches a full identity that carries a customer value', () => {
    const demotions = { 'env-vars:missing-from-example': entry };
    const r = _applyFieldDemotion(demotion, 'env-vars:missing-from-example:DB_URL', 'error', { demotions });
    assert.strictEqual(r.severity, 'warning');
    assert.strictEqual(r.demotion.sampleSize, 90);
  });

  it('the class key does not match a different rule that shares a prefix (control)', () => {
    const demotions = { 'env-vars:missing-from-example': entry };
    for (const id of ['env-vars:missing-from-example-x:DB_URL', 'env-vars:other:DB_URL', 'env-vars']) {
      assert.strictEqual(_applyFieldDemotion(demotion, id, 'error', { demotions }).severity, 'error', id);
    }
  });

  it('a table keyed by the exact full identity still matches (fallback)', () => {
    const demotions = { 'env-vars:missing-from-example:DB_URL': entry };
    assert.strictEqual(_applyFieldDemotion(demotion, 'env-vars:missing-from-example:DB_URL', 'error', { demotions }).severity, 'warning');
  });

  it('only an error is ever demoted, by class or exact', () => {
    const demotions = { 'env-vars:missing-from-example': entry };
    assert.strictEqual(_applyFieldDemotion(demotion, 'env-vars:missing-from-example:DB_URL', 'warning', { demotions }).severity, 'warning');
    assert.strictEqual(_applyFieldDemotion(demotion, 'env-vars:missing-from-example:DB_URL', 'info', { demotions }).demotion, null);
  });

  it('an id with no class and no entry is untouched', () => {
    assert.strictEqual(_applyFieldDemotion(demotion, 'nonexistent-root:rule', 'error', { demotions: {} }).severity, 'error');
  });
});
