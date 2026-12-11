'use strict';

/** GT-F.124 Part 3 control-pair unit tests for live-scan-consent-store.js and usage-ledger.js. */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const schemaLedger = require('./helpers/schema-ledger');
const { TENANT_SCOPE_REQUIRED, TenantScopeError } = require('../website/app/lib/tenant-rls');
const consentStore = require('../website/app/lib/live-scan-consent-store');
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

describe('GT-F.124 Part 3: live-scan-consent-store controls', () => {
  it('normalizeTargetHost accepts valid bare DNS hosts and rejects malformed inputs fail-closed', () => {
    assert.equal(consentStore.normalizeTargetHost('  App.Example.COM. '), 'app.example.com');
    assert.equal(consentStore.normalizeTargetHost('a1-b2.sub.example.test'), 'a1-b2.sub.example.test');
    assert.equal(consentStore.normalizeTargetHost('sub.xn--p1ai'), 'sub.xn--p1ai');
    const badHosts = [
      null, undefined, 42, '', '   ', 'app.example.com\n', 'app\0.example.com', 'app example.com',
      'https://app.example.com', 'app.example.com/path', 'app.example.com:8443', '*.example.com',
      'app..example.com', 'app.example.com..', '-bad.example.com', 'bad-.example.com',
      '127.0.0.1', '169.254.169.254', '0.0.0.0', 'localhost', 'sub.localhost', 'a', 'example.123',
      '127.0.0.0x1', '0x7f.0x0.0x0.0x1', '0177.0.0.0x1', '127.0x1', '169.254.169.0xfe',
      `${'a'.repeat(64)}.example.com`, `${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.${'e'.repeat(20)}`,
    ];
    for (const bad of badHosts) assert.throws(() => consentStore.normalizeTargetHost(bad), `expected throw for ${JSON.stringify(bad)}`);
  });

  it('grant, active check, revoke, and list enforce transaction-local strict tenant RLS', async () => {
    const exp = new Date('2027-01-01T00:00:00Z');
    const { sql, recorded, txOptsHistory } = makeTxSql((text) => {
      if (text.includes('set_config')) return [{ set_config: 'ok' }];
      if (text.includes('INSERT INTO live_scan_consents')) return [{ id: 11, tenant_id: 'alice@acme.test', target_host: 'app.example.com', granted_by: 'ops', expires_at: exp.toISOString(), revoked_at: null }];
      if (text.includes('UPDATE live_scan_consents')) return [{ id: 11, target_host: 'app.example.com', revoked_at: '2026-12-08T00:00:00Z' }];
      if (text.includes('SELECT id, target_host, expires_at')) return [{ id: 11, target_host: 'app.example.com', expires_at: exp.toISOString() }];
      if (text.includes('SELECT id, tenant_id')) return [{ id: 11, tenant_id: 'alice@acme.test', target_host: 'app.example.com', revoked_at: null }];
      return [];
    });
    const granted = await consentStore.grantLiveScanConsent(sql, { tenantId: ' Alice@Acme.Test ', targetHost: 'APP.Example.COM.', grantedBy: 'ops', expiresAt: exp });
    assert.equal(granted.id, 11);
    const active = await consentStore.hasActiveLiveScanConsent(sql, { tenantId: 'alice@acme.test', targetHost: 'app.example.com', now: new Date('2026-12-08T00:00:00Z') });
    assert.equal(active.active, true);
    const listed = await consentStore.listLiveScanConsentsForTenant(sql, 'alice@acme.test', { limit: 999 });
    assert.equal(listed.length, 1);
    assert.equal(recorded[recorded.length - 1].values[1], 200, 'limit clamped to 200');
    const listedAll = await consentStore.listLiveScanConsentsForTenant(sql, 'alice@acme.test', { includeRevoked: true, limit: 0.5 });
    assert.equal(listedAll.length, 1);
    assert.equal(recorded[recorded.length - 1].values[1], 50, 'fractional limit < 1 defaults to 50 (never LIMIT 0)');
    assert.doesNotMatch(recorded[recorded.length - 1].text, /revoked_at IS NULL/);
    const revoked = await consentStore.revokeLiveScanConsent(sql, { tenantId: 'alice@acme.test', targetHost: 'app.example.com' });
    assert.deepEqual(revoked, { revokedCount: 1, ids: [11] });
    assert.deepEqual(txOptsHistory, [undefined, { readOnly: true }, { readOnly: true }, { readOnly: true }, undefined]);

    const setQueries = recorded.filter((q) => q.text.includes('set_config'));
    assert.equal(setQueries.length, 5);
    for (const sq of setQueries) assert.deepEqual(sq.values, ['alice@acme.test', 'strict']);
    const audit = verifyTransactionTenantScoping(recorded.map((q) => q.text));
    assert.equal(audit.status, 'passed');
    assert.equal(audit.scopedStatements, 5);
    assert.deepEqual(audit.violations, []);
  });

  it('negative controls: fails closed on non-tx sql, invalid inputs, empty RETURNING, and schema < 16', async () => {
    let rawCalls = 0;
    const bareSql = () => { rawCalls += 1; return Promise.resolve([]); };
    await assert.rejects(() => consentStore.grantLiveScanConsent(bareSql, { tenantId: 'a@b.test', targetHost: 'app.example.com' }), isScopeErr);
    await assert.rejects(() => consentStore.hasActiveLiveScanConsent(bareSql, { tenantId: 'a@b.test', targetHost: 'app.example.com' }), isScopeErr);
    await assert.rejects(() => consentStore.revokeLiveScanConsent(bareSql, { tenantId: 'a@b.test', targetHost: 'app.example.com' }), isScopeErr);
    await assert.rejects(() => consentStore.listLiveScanConsentsForTenant(bareSql, 'a@b.test'), isScopeErr);
    assert.equal(rawCalls, 0);

    const emptyTx = makeTxSql(() => []);
    await assert.rejects(() => consentStore.grantLiveScanConsent(emptyTx.sql, { tenantId: 'a@b.test', targetHost: 'app.example.com' }), /empty|no rows/i);
    await assert.rejects(() => consentStore.grantLiveScanConsent(emptyTx.sql, { tenantId: ' ', targetHost: 'app.example.com' }), isScopeErr);
    for (const badTs of ['not-a-date', '0', '1', 'hello 2020', '2026-02-30T00:00:00Z', '2026-12-08']) {
      await assert.rejects(() => consentStore.grantLiveScanConsent(emptyTx.sql, { tenantId: 'a@b.test', targetHost: 'app.example.com', expiresAt: badTs }), TypeError);
    }
    await assert.rejects(() => consentStore.hasActiveLiveScanConsent(emptyTx.sql, { tenantId: 'a@b.test', targetHost: 'app.example.com', now: new Date('invalid') }), TypeError);

    schemaLedger.at(15);
    const behindTx = makeTxSql(() => []);
    await assert.rejects(() => consentStore.listLiveScanConsentsForTenant(behindTx.sql, 'a@b.test'), (e) => e.code === 'schema_not_checked');
    assert.equal(behindTx.recorded.length, 0);
  });
});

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

  it('static source invariant: both stores use tenant-rls with zero session-level SET or inline DDL', () => {
    for (const rel of ['website/app/lib/live-scan-consent-store.js', 'website/app/lib/usage-ledger.js']) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.match(src, /tenant-rls/, `${rel} must import tenant-rls`);
      assert.match(src, /\bwithTenantQuery\(/, `${rel} must call withTenantQuery`);
      assert.doesNotMatch(src, /set_config\([^)]*false/i);
      assert.doesNotMatch(src, /\bSET\s+(?:SESSION\s+)?app\.tenant_id/i);
      assert.doesNotMatch(src, /CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX)|ALTER\s+TABLE/i);
    }
  });
});
