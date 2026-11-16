/**
 * The usage ledger no longer creates its table (ADR-003 stage 3b). It asks the
 * migration ledger for schema 1. Every reader of the ledger must turn a schema
 * that is behind or unreadable into "not checked", never into "zero spent".
 *
 * Control pair (Doctrine 3): a current schema records and reads usage; a behind
 * or unreadable schema makes the spend guard refuse (ledger-unavailable), the
 * medic and support budgets refuse, and the usage route answer 503 not_checked.
 */

'use strict';

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const schemaLedger = require('./helpers/schema-ledger');
const Ledger = require('../website/app/lib/usage-ledger');
const guard = require('../website/app/lib/server-spend-guard');
const medic = require('../website/app/lib/medic/budget');
const support = require('../website/app/lib/support/budget');

const NOW = new Date('2026-11-07T12:00:00Z');
const SPEND = { day: '2026-11-07', surface: 'api', key_owner: 'gatetest', events: 1, modules_run: 0, findings_total: 0, findings_blocking: 0, ai_calls: 1, tokens_in: 0, tokens_out: 0, usd_estimated: 1 };

function recorder(rows = []) {
  const queries = [];
  const sql = (strings) => {
    queries.push(strings.join('?').replace(/\s+/g, ' ').trim());
    return Promise.resolve(rows);
  };
  sql.queries = queries;
  return sql;
}

let savedBudget;
beforeEach(() => { savedBudget = process.env.GATETEST_DAILY_API_BUDGET_USD; process.env.GATETEST_DAILY_API_BUDGET_USD = '10'; });
afterEach(() => {
  schemaLedger.reset();
  if (savedBudget === undefined) delete process.env.GATETEST_DAILY_API_BUDGET_USD; else process.env.GATETEST_DAILY_API_BUDGET_USD = savedBudget;
});

describe('usage-ledger source', () => {
  test('carries no DDL; the baseline owns usage_events', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'website', 'app', 'lib', 'usage-ledger.js'), 'utf8');
    assert.doesNotMatch(src, /CREATE\s+(UNIQUE\s+)?(TABLE|INDEX)|ALTER\s+TABLE/i);
  });
});

describe('current schema: the ledger works (positive control)', () => {
  test('records and reads', async () => {
    schemaLedger.at(1);
    const out = await Ledger.recordUsage(recorder([{ id: 3 }]), { accountKey: 'k', surface: 'api' });
    assert.strictEqual(out.id, 3);
    const read = await Ledger.summarizeUsage(recorder([SPEND]), guard.SERVER_ACCOUNT_KEY, { from: new Date('2026-11-07T00:00:00Z'), to: NOW });
    assert.strictEqual(Number(read.totals.usdEstimated), 1);
  });
  test('the guard reads the spend and allows under the ceiling', async () => {
    schemaLedger.at(1);
    const out = await guard.checkServerSpend({ sql: recorder([SPEND]), now: NOW });
    assert.strictEqual(out.allowed, true);
  });
});

for (const [name, arm] of [['behind', () => schemaLedger.at(0)], ['unreadable', () => schemaLedger.unreadable()]]) {
  describe(`schema ${name}: not checked, never zero spent`, () => {
    beforeEach(arm);

    test('recordUsage, summarizeUsage and listUsage throw and run zero statements', async () => {
      const sql = recorder([SPEND]);
      await assert.rejects(Ledger.recordUsage(sql, { accountKey: 'k', surface: 'api' }));
      await assert.rejects(Ledger.summarizeUsage(sql, 'k', {}));
      await assert.rejects(Ledger.listUsage(sql, 'k', {}));
      assert.deepStrictEqual(sql.queries, []);
    });

    test('the spend guard refuses with ledger-unavailable, though rows would say 1 dollar', async () => {
      const sql = recorder([SPEND]);
      const out = await guard.checkServerSpend({ sql, now: NOW });
      assert.strictEqual(out.allowed, false);
      assert.strictEqual(out.reason, 'ledger-unavailable');
      assert.deepStrictEqual(sql.queries, []);
    });

    test('the medic budget refuses on the ledger', async () => {
      const deps = {
        sql: recorder([SPEND]),
        env: { GATETEST_MEDIC_DAILY_AI_BUDGET_USD: '5' },
        now: NOW,
        spendGuard: { checkServerSpend: async () => ({ allowed: true }) },
      };
      const out = await medic.aiRungGate(deps, { skipControl: true });
      assert.strictEqual(out.allowed, false);
      assert.strictEqual(out.reason, medic.REASON_LEDGER_UNAVAILABLE);
    });

    test('the support spend read throws schema_not_checked, which its gate maps to ledger-unavailable', async () => {
      const sql = recorder([SPEND]);
      await assert.rejects(support.supportSpentTodayMicros(sql, NOW), (e) => e.code === 'schema_not_checked');
      assert.deepStrictEqual(sql.queries, []);
    });

    test('GET /api/v1/usage answers 503 not_checked and runs no statement', async () => {
      const sql = recorder([SPEND]);
      const out = await Ledger.handleUsageRequest({
        auth: { ok: true, key: { id: 'k1', customer_email: 'a@b.co' } },
        searchParams: { get: () => null },
        getSql: () => sql,
        now: NOW,
      });
      assert.strictEqual(out.status, 503);
      assert.strictEqual(out.body.state, 'not_checked');
      assert.deepStrictEqual(sql.queries, []);
    });
  });
}
