'use strict';

/** GT-F.124 control-pair unit tests for website/app/lib/tenant-rls.js and production wiring. */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  TENANT_SCOPE_REQUIRED,
  MAX_TENANT_ID_LENGTH,
  TenantScopeError,
  normalizeTenantId,
  tenantScopeSetQuery,
  withTenantTransaction,
  withTenantQuery,
} = require('../website/app/lib/tenant-rls');
const { verifyTransactionTenantScoping } = require('../src/core/db-rls-verifier');

const ROOT = path.resolve(__dirname, '..');
const isScopeErr = (err) => err instanceof TenantScopeError && err.code === TENANT_SCOPE_REQUIRED;

function makeMockSql(answer = () => []) {
  const recorded = [];
  let txCount = 0;
  let lastTxOpts;
  const sql = (strings, ...values) => ({
    text: strings.reduce((acc, part, idx) => acc + part + (idx < values.length ? `$${idx + 1}` : ''), ''),
    values,
  });
  sql.transaction = async (queriesOrFn, opts) => {
    txCount += 1;
    lastTxOpts = opts;
    const queries = typeof queriesOrFn === 'function' ? queriesOrFn(sql) : queriesOrFn;
    return queries.map((q) => { recorded.push(q); return answer(q.text, q.values); });
  };
  return { sql, recorded, stats: () => ({ txCount, lastTxOpts }) };
}

describe('GT-F.124 tenant-rls: normalizeTenantId controls', () => {
  it('positive control: trims spaces and lowercases valid tenant IDs up to 320 chars', () => {
    assert.equal(normalizeTenantId('  Alice@Acme.Test  '), 'alice@acme.test');
    assert.equal(normalizeTenantId('Owner-Login_1'), 'owner-login_1');
    const maxLen = `${'a'.repeat(MAX_TENANT_ID_LENGTH - 10)}@acme.test`;
    assert.equal(normalizeTenantId(maxLen), maxLen);
  });

  it('negative control: rejects empty, non-string, control-char, and overlong values fail-closed', () => {
    const invalid = [
      '', '   ', null, undefined, 42, {},
      'alice@acme.test\0', 'alice@acme.test\n', 'alice\r@acme.test',
      'alice\t@acme.test', 'alice\x1b@acme.test', 'alice\x7f@acme.test',
      'a'.repeat(MAX_TENANT_ID_LENGTH + 1),
    ];
    for (const bad of invalid) {
      assert.throws(() => normalizeTenantId(bad), isScopeErr, `expected TenantScopeError for ${JSON.stringify(bad)}`);
    }
  });
});

describe('GT-F.124 tenant-rls: fail-closed transaction & query execution', () => {
  it('fails closed when sql lacks .transaction() and never runs unscoped queries', async () => {
    let rawCalled = false;
    const rawSqlOnly = () => { rawCalled = true; return Promise.resolve([]); };
    for (const badSql of [null, undefined, {}, rawSqlOnly]) {
      await assert.rejects(() => withTenantTransaction(badSql, 'alice@acme.test', (tx) => [tx`SELECT 1`]), isScopeErr);
      await assert.rejects(() => withTenantQuery(badSql, 'alice@acme.test', (tx) => tx`SELECT 1`), isScopeErr);
    }
    assert.equal(rawCalled, false, 'unscoped sql function must never execute');
  });

  it('fails closed on invalid tenantId or invalid callbacks without opening extra transactions', async () => {
    const { sql, stats } = makeMockSql();
    await assert.rejects(() => withTenantTransaction(sql, '   ', (tx) => [tx`SELECT 1`]), isScopeErr);
    await assert.rejects(() => withTenantTransaction(sql, 'alice@acme.test', null), TypeError);
    await assert.rejects(() => withTenantTransaction(sql, 'alice@acme.test', () => 'not-an-array'), TypeError);
    await assert.rejects(() => withTenantQuery(sql, 'alice@acme.test', null), TypeError);
    assert.throws(() => tenantScopeSetQuery(null, 'alice@acme.test'), isScopeErr);
    assert.equal(stats().txCount, 1);
  });

  it('sets transaction-local strict GUCs, passes db-rls-verifier, and strips set_config 1:1', async () => {
    const { sql, recorded, stats } = makeMockSql((text) => {
      if (text.includes('set_config')) return [{ set_config: 'ok' }];
      if (text.includes('FROM scans')) return [{ id: 'scan-1' }];
      if (text.includes('FROM customers')) return [{ email: 'alice@acme.test' }];
      return [];
    });
    const [scans, customers] = await withTenantTransaction(
      sql, '  Alice@Acme.Test ', (tx) => [tx`SELECT id FROM scans`, tx`SELECT email FROM customers`], { readOnly: true },
    );
    assert.deepEqual(scans, [{ id: 'scan-1' }]);
    assert.deepEqual(customers, [{ email: 'alice@acme.test' }]);
    assert.equal(recorded.length, 3);
    assert.deepEqual(recorded[0].values, ['alice@acme.test', 'strict']);
    assert.match(recorded[0].text, /set_config\('app\.tenant_id',\s*\$1,\s*true\)/);
    assert.match(recorded[0].text, /set_config\('app\.rls_enforce',\s*\$2,\s*true\)/);
    assert.deepEqual(stats().lastTxOpts, { readOnly: true });

    const audit = verifyTransactionTenantScoping(recorded[0].text);
    assert.equal(audit.status, 'passed');
    assert.equal(audit.scopedStatements, 1);
    assert.deepEqual(audit.violations, []);
  });

  it('supports strict: false (staged mode) and withTenantQuery single-query return', async () => {
    const { sql, recorded } = makeMockSql((text) => (text.includes('FROM watches') ? [{ id: 7 }] : []));
    const rows = await withTenantQuery(sql, 'OwnerA', (tx) => tx`SELECT id FROM watches`, { strict: false });
    assert.deepEqual(rows, [{ id: 7 }]);
    assert.deepEqual(recorded[0].values, ['ownera', 'staged']);
  });
});

describe('GT-F.124 tenant-rls: production wiring & zero session-level SET invariant', () => {
  it('tenant-rls.js never issues session-level SET or set_config(..., false)', () => {
    const src = fs.readFileSync(path.join(ROOT, 'website', 'app', 'lib', 'tenant-rls.js'), 'utf8');
    assert.doesNotMatch(src, /set_config\([^)]*false/i);
    assert.doesNotMatch(src, /\bSET\s+(?:SESSION\s+)?app\.tenant_id/i);
  });

  it('production tenant callers under website/app/ import and call tenant-rls', () => {
    for (const rel of [
      'website/app/api/dashboard/route.ts', 'website/app/api/watches/route.ts',
      'website/app/lib/repo-ownership.js', 'website/app/lib/server-spend-reservation.js',
    ]) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.match(src, /tenant-rls/, `${rel} must import tenant-rls`);
      assert.match(src, /\bwithTenant(?:Transaction|Query)\(/, `${rel} must execute via tenant-rls`);
    }
  });
});
