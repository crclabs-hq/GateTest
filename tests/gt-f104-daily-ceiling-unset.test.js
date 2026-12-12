'use strict';

/** GT-F.104 / D-C (2026-12-07): a blank daily ceiling is NOT CHECKED, never unlimited. */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const ledger = require('./helpers/schema-ledger');
const guard = require('../website/app/lib/server-spend-guard');

let saved;
beforeEach(() => { ledger.at(1); saved = { b: process.env.GATETEST_DAILY_API_BUDGET_USD, d: process.env.DATABASE_URL }; });
afterEach(() => {
  ledger.reset();
  for (const [k, v] of [['GATETEST_DAILY_API_BUDGET_USD', saved.b], ['DATABASE_URL', saved.d]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

/** A ledger double that reads $0 spent and records inserts. */
function withLedger() {
  const rows = [];
  const sql = (strings, ...values) => {
    const text = (typeof strings === 'string' ? strings : strings.join('?')).replace(/\s+/g, ' ').trim();
    if (/^INSERT INTO usage_events/i.test(text)) { rows.push(values); return Promise.resolve([{ id: rows.length }]); }
    return Promise.resolve([]);
  };
  sql.query = (text) => sql(String(text));
  sql.rows = rows;
  return sql;
}

describe('daily ceiling: blank is NOT CHECKED, never unlimited (D-C)', () => {
  it('unset and blank refuse with ceiling-unset and a described not-checked code', async () => {
    delete process.env.GATETEST_DAILY_API_BUDGET_USD;
    for (const v of [undefined, '', '   ']) {
      if (v === undefined) delete process.env.GATETEST_DAILY_API_BUDGET_USD; else process.env.GATETEST_DAILY_API_BUDGET_USD = v;
      const out = await guard.checkServerSpend({ sql: withLedger() });
      assert.equal(out.allowed, false);
      assert.equal(out.reason, 'ceiling-unset');
      assert.equal(guard.describeNotChecked(out).code, 'budget_ceiling_unset');
    }
  });
  it('zero and negative stay fail-closed as misconfigured', async () => {
    for (const v of ['0', '-3', 'abc']) {
      process.env.GATETEST_DAILY_API_BUDGET_USD = v;
      assert.equal((await guard.checkServerSpend({ sql: withLedger() })).reason, 'misconfigured');
    }
  });
  it('control: the decided $10 allows under it, and an unreadable ledger is not checked', async () => {
    process.env.GATETEST_DAILY_API_BUDGET_USD = '10';
    assert.equal((await guard.checkServerSpend({ sql: withLedger() })).allowed, true);
    delete process.env.DATABASE_URL;
    assert.equal((await guard.checkServerSpend({})).reason, 'ledger-unavailable');
  });
  it('a reservation with no ceiling is refused and writes nothing; a customer key is never counted either way', async () => {
    delete process.env.GATETEST_DAILY_API_BUDGET_USD;
    const sql = withLedger();
    const r = await guard.reserveSpend({ sql, route: '/x', model: 'claude-sonnet-5', estimatedInputTokens: 1, estimatedOutputTokens: 1 });
    assert.equal(r.allowed, false);
    assert.equal(r.reason, 'ceiling-unset');
    const byok = await guard.reserveSpend({ sql, route: '/x', isCustomerKey: true });
    assert.equal(byok.allowed, true);
    assert.equal(sql.rows.length, 0);
  });
});
