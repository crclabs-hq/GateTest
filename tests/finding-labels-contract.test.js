'use strict';
// ADR-025: the labels contract. The schema and fixture in docs/contracts are the one definition;
// src/core/finding-labels-contract.js is the one validator (the host's contract test imports both).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { validateBatch, validate, loadSchema, loadFixture, knownMarker } = require('../src/core/finding-labels-contract');

const fixture = loadFixture();

test('the fixture names the schema it is judged by', () => {
  assert.equal(fixture.schema, 'finding-labels.v1.schema.json');
  assert.ok(fixture.valid.length >= 3 && fixture.invalid.length >= 4);
});

for (const x of fixture.valid) test(`valid: ${x.name}`, () => assert.deepEqual(validateBatch(x.batch), []));
for (const x of fixture.invalid) {
  test(`invalid: ${x.name}`, () => {
    assert.ok(x.expectedError, 'every invalid case pins its expectedError');
    assert.deepEqual(validateBatch(x.batch), [x.expectedError]);
  });
}

const good = () => JSON.parse(JSON.stringify(fixture.valid[0].batch));

test('control: a good body is accepted; free-text reason is rejected, not truncated', () => {
  const b = good();
  assert.deepEqual(validateBatch(b), []);
  b.labels[0].reason = 'fixed it, thanks Bob';
  assert.deepEqual(validateBatch(b), ['pattern $.labels[0].reason']);
  b.labels[0].reason = 'x'.repeat(41);
  assert.deepEqual(validateBatch(b), ['pattern $.labels[0].reason']);
});

test('markers come from the engine lists: a module marker and a foreign marker are known, a made-up one is not', () => {
  assert.equal(knownMarker('secrets-ok'), true);
  assert.equal(knownMarker('gitleaks:allow'), true);
  assert.equal(knownMarker('nope-ok'), false);
});

test('limits and shape: no labels, more than 500, a bad nearby distance, a missing field', () => {
  const b = good();
  b.labels = [];
  assert.deepEqual(validateBatch(b), ['minItems $.labels']);
  b.labels = Array.from({ length: 501 }, () => good().labels[0]);
  assert.deepEqual(validateBatch(b), ['maxItems $.labels']);
  const n = good();
  n.labels[0].evidence = 'fix-touched-nearby(11)';
  assert.deepEqual(validateBatch(n), ['pattern $.labels[0].evidence']);
  const m = good();
  delete m.mergeSha;
  assert.deepEqual(validateBatch(m), ['required $.mergeSha']);
});

test('an unsupported schema keyword fails loud instead of passing silently', () => {
  assert.throws(() => validate({ oneOf: [] }, {}, '$', []), /unsupported schema keyword/);
  assert.ok(loadSchema().properties.labels);
});
