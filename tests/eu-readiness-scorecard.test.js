'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert');
const { buildEuReadiness, panelRows } = require('../src/core/eu-readiness');

describe('account panel rows (folded into /account)', () => {
  test('one row per engine item, derived from the engine builder', () => {
    const items = Object.values(buildEuReadiness(null, {}).scorecards).flatMap((c) => c.items);
    const rows = panelRows();
    assert.ok(rows.length > 0);
    assert.deepStrictEqual(rows.map((r) => r.id), items.map((i) => i.id));
  });

  test('is deterministic and every row cites its article', () => {
    assert.deepStrictEqual(panelRows(), panelRows());
    assert.ok(panelRows().every((r) => r.cite && r.title && r.group));
  });

  test('reports not checked, never a pass, when there is no evidence', () => {
    assert.ok(panelRows().every((r) => r.state === 'NOT CHECKED'));
  });

  test('the dedicated /account/compliance route no longer exists', () => {
    assert.ok(!require('node:fs').existsSync(require('node:path').join(__dirname, '../website/app/account/compliance')));
  });
});
