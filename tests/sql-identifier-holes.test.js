'use strict';

// The helpers moved out of the legacy dataIntegrity and unitTests modules
// (G11: legacy files may not grow), checked at their new home (issue #25431).
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { templateHoles, onlyQuotedIdentifierHoles } = require('../src/core/sql-identifier-holes');
const { unitTestTimeoutMs } = require('../src/modules/unit-tests-env');

describe('sql-identifier-holes', () => {
  it('reads a nested template or object inside a hole as one hole', () => {
    const text = 'sql`SELECT ${a({ b: `${c}` })} FROM ${q(t)}`';
    assert.deepStrictEqual(templateHoles(text, text.indexOf('`')), ['a({ b: `${c}` })', 'q(t)']);
  });

  it('returns null for an unterminated template', () => {
    assert.strictEqual(templateHoles('sql`SELECT ${q(t)', 3), null);
  });

  it('is true only when every hole is an identifier-quoter call (control pair)', () => {
    const quoted = 'db.query(`DELETE FROM ${quoteIdent(table)} WHERE ${sql.identifier(col)} = 1`)';
    const valued = 'db.query(`DELETE FROM ${quoteIdent(table)} WHERE id = ${id}`)';
    assert.strictEqual(onlyQuotedIdentifierHoles(quoted, 0), true);
    assert.strictEqual(onlyQuotedIdentifierHoles(valued, 0), false);
    assert.strictEqual(onlyQuotedIdentifierHoles('db.query("SELECT 1")', 0), false);
  });
});

describe('unitTestTimeoutMs', () => {
  const cfg = (unitTests) => ({ getModuleConfig: (name) => (name === 'unitTests' ? unitTests : null) });
  it('uses a positive finite timeoutSeconds', () => {
    assert.strictEqual(unitTestTimeoutMs(cfg({ timeoutSeconds: 450 }), 300000), 450000);
  });
  it('falls back for missing, zero, negative, non-finite or non-number values', () => {
    for (const v of [undefined, 0, -5, Infinity, NaN, '450']) {
      assert.strictEqual(unitTestTimeoutMs(cfg({ timeoutSeconds: v }), 300000), 300000);
    }
    assert.strictEqual(unitTestTimeoutMs(null, 1234), 1234);
    assert.strictEqual(unitTestTimeoutMs({}, 1234), 1234);
  });
});
