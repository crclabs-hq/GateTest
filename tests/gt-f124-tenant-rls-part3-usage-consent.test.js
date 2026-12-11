'use strict';

/** GT-F.124 Part 3 control-pair unit tests for usage-ledger.js (live-scan-consent-store.js was deleted as dead code, GT-S.33b). */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const schemaLedger = require('./helpers/schema-ledger');
const { TENANT_SCOPE_REQUIRED, TenantScopeError } = require('../website/app/lib/tenant-rls');
const usageLedger = require('../website/app/lib/usage-ledger');
const { verifyTransactionTenantScoping } = require('../src/core/db-rls-verifier');

const ROOT = path.resolve(__dirname, '..');
const isScopeErr = (err) => err instanceof TenantScopeError && err.code === TENANT_SCOPE_REQUIRED;

function makeTxSql(answer = () => []) {
  const recorded = [];
  const txOptsHistory = [];
  const sql = (strings, ...values) => ({
    text: strings.reduce((acc, part, idx) => acc + part + (idx < values.length ? `$${idx + 1}` : ''), ''),
    values,
  });
  sql.transaction = async (queriesOrFn, opts) => {
    txOptsHistory.push(opts);
    const queries = typeof queriesOrFn === 'function' ? queriesOrFn(sql) : queriesOrFn;
    return queries.map((q) => { recorded.push(q); return answer(q.text, q.values); });
  };
  return { sql, recorded, txOptsHistory };
}

beforeEach(() => schemaLedger.at(16));
afterEach(() => schemaLedger.reset());

describe('GT-F.124 Part 3: usage-ledger per-transaction RLS controls', () => {
  it('wraps recordUsage, single-key and multi-key summarizeUsage & listUsage in strict tenant transactions', async () => {
    const { sql, recorded, txOptsHistory } = makeTxSql((text, values) => {
      if (text.includes('set_config')) return [{ set_config: 'ok' }];
      if (text.includes('INSERT INTO usage_events')) return [{ id: 101 }];
      if (text.includes('GROUP BY 1, 2, 3')) {
        return values[0] === 'email:a@acme.test'
          ? [{ day: '2026-12-08', surface: 'api', key_owner: 'gatetest', events: 2, modules_run: 4, findings_total: 3, findings_blocking: 1, ai_calls: 1, tokens_in: 100, tokens_out: 50, usd_estimated: 0.25 }]
          : [{ day: '2026-12-08', surface: 'api', key_owner: 'byok', events: 1, modules_run: 2, findings_total: 1, findings_blocking: 0, ai_calls: 1, tokens_in: 40, tokens_out: 10, usd_estimated: 0.1 }];
      }
      if (text.includes('ORDER BY id DESC LIMIT')) {
        return values[0] === 'email:a@acme.test'
          ? [{ id: 30, occurred_at: '2026-12-08T12:00:00Z', surface: 'api', key_owner: 'gatetest', usd_estimated: 0.2 }, { id: 10, occurred_at: '2026-12-08T10:00:00Z', surface: 'api', key_owner: 'gatetest', usd_estimated: 0.05 }]
          : [{ id: 20, occurred_at: '2026-12-08T11:00:00Z', surface: 'api', key_owner: 'byok', usd_estimated: 0.1 }];
      }
      return [];
    });
    const rec = await usageLedger.recordUsage(sql, { accountKey: 'Email:A@Acme.Test', surface: 'api', usdEstimated: 0.25 });
    assert.equal(rec.id, 101);
    const sum = await usageLedger.summarizeUsage(sql, ['Email:A@Acme.Test', 'apikey:k1', 'email:a@acme.test'], { from: new Date('2026-12-08T00:00:00Z'), to: new Date('2026-12-08T23:59:59Z') });
    assert.equal(sum.totals.events, 3);
    assert.equal(sum.totals.usdEstimated, 0.35);
    assert.equal(sum.totals.usdByok, 0.1);
    assert.equal(sum.totals.usdGatetestPaid, 0.25);
    const listed = await usageLedger.listUsage(sql, ['email:a@acme.test', 'apikey:k1'], { limit: 2 });
    assert.deepEqual(listed.events.map((e) => e.id), [30, 20]);
    assert.equal(listed.nextCursor, 20);

    const listedFrac = await usageLedger.listUsage(sql, 'email:a@acme.test', { limit: 0.5 });
    assert.equal(listedFrac.events.length, 2, 'fractional limit < 1 defaults to 50 and returns rows (never LIMIT 0)');
    assert.equal(recorded[recorded.length - 1].values[recorded[recorded.length - 1].values.length - 1], 51);

    const setQueries = recorded.filter((q) => q.text.includes('set_config'));
    assert.deepEqual(setQueries.map((q) => q.values), [
      ['email:a@acme.test', 'strict'],
      ['email:a@acme.test', 'strict'],
      ['apikey:k1', 'strict'],
      ['email:a@acme.test', 'strict'],
      ['apikey:k1', 'strict'],
      ['email:a@acme.test', 'strict'],
    ]);
    assert.deepEqual(txOptsHistory, [undefined, { readOnly: true }, { readOnly: true }, { readOnly: true }, { readOnly: true }, { readOnly: true }]);
    const audit = verifyTransactionTenantScoping(recorded.map((q) => q.text));
    assert.equal(audit.status, 'passed');
    assert.equal(audit.scopedStatements, 6);
  });

  it('control pair: bare-SQL keeps distinct-cased keys for ANY(...) while tx SQL deduplicates case-insensitively', async () => {
    const bareQueries = [];
    const bareSql = (strings, ...values) => { bareQueries.push(values); return Promise.resolve([]); };
    const win = { from: new Date('2026-12-08T00:00:00Z'), to: new Date('2026-12-08T23:59:59Z') };
    await usageLedger.summarizeUsage(bareSql, ['Email:A@B.test', 'email:a@b.test'], win);
    assert.deepEqual(bareQueries[0][0], ['Email:A@B.test', 'email:a@b.test']);
    const tx = makeTxSql(() => []);
    await usageLedger.summarizeUsage(tx.sql, ['Email:A@B.test', 'email:a@b.test'], win);
    const sets = tx.recorded.filter((q) => q.text.includes('set_config'));
    assert.deepEqual(sets.map((q) => q.values), [['email:a@b.test', 'strict']]);
  });

  it('negative control: requireRls fails closed across all entrypoints (incl. recordUsageDetailed & buildUsageReport)', async () => {
    let calls = 0;
    const bareSql = () => { calls += 1; return Promise.resolve([]); };
    await assert.rejects(() => usageLedger.recordUsage(bareSql, { accountKey: 'k1', surface: 'api' }, { requireRls: true }), isScopeErr);
    await assert.rejects(() => usageLedger.summarizeUsage(bareSql, 'k1', { requireRls: true }), isScopeErr);
    await assert.rejects(() => usageLedger.listUsage(bareSql, 'k1', { requireRls: true }), isScopeErr);
    await assert.rejects(() => usageLedger.buildUsageReport(bareSql, 'k1', { requireRls: true }), isScopeErr);
    const origWarn = console.warn;
    console.warn = () => {};
    let detailed;
    try {
      detailed = await usageLedger.recordUsageDetailed({ accountKey: 'email:a@b.test', surface: 'api' }, { sql: bareSql, requireRls: true });
    } finally { console.warn = origWarn; }
    assert.deepEqual(detailed, { ok: false, id: null, duplicate: false });
    await assert.rejects(() => usageLedger.summarizeUsage(bareSql, 'bad\0key'), isScopeErr);
    assert.equal(calls, 0);
  });

  it('static source invariant: usage-ledger uses tenant-rls with zero session-level SET or inline DDL', () => {
    for (const rel of ['website/app/lib/usage-ledger.js']) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.match(src, /tenant-rls/, `${rel} must import tenant-rls`);
      assert.match(src, /\bwithTenantQuery\(/, `${rel} must call withTenantQuery`);
      assert.doesNotMatch(src, /set_config\([^)]*false/i);
      assert.doesNotMatch(src, /\bSET\s+(?:SESSION\s+)?app\.tenant_id/i);
      assert.doesNotMatch(src, /CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX)|ALTER\s+TABLE/i);
    }
  });
});
