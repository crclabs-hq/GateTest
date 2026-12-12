'use strict';

/** GT-F.124 Part 2 control-pair unit tests for tenant-RLS-wired stores (api-key, fix-recipe-store, scan-history-store). */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { TENANT_SCOPE_REQUIRED, TenantScopeError } = require('../website/app/lib/tenant-rls');
const { verifyTransactionTenantScoping } = require('../src/core/db-rls-verifier');
const recipeStore = require('../website/app/lib/fix-recipe-store');
const historyStore = require('../website/app/lib/scan-history-store');
const ledger = require('./helpers/schema-ledger');

const ROOT = path.resolve(__dirname, '..');
const API_KEY_FILE = path.join(ROOT, 'website', 'app', 'lib', 'api-key.ts');
const isScopeErr = (err) => err instanceof TenantScopeError && err.code === TENANT_SCOPE_REQUIRED;

function loadApiKeyStore(sql) {
  let ts;
  try { ts = require('typescript'); } catch { ts = require(path.join(ROOT, 'website', 'node_modules', 'typescript', 'lib', 'typescript.js')); }
  const { outputText } = ts.transpileModule(fs.readFileSync(API_KEY_FILE, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true }, fileName: API_KEY_FILE,
  });
  const m = new Module(API_KEY_FILE, module);
  m.filename = API_KEY_FILE;
  m.paths = Module._nodeModulePaths(path.dirname(API_KEY_FILE));
  const realRequire = m.require.bind(m);
  m.require = (id) => (id === './db' ? { getDb: () => sql } : realRequire(id));
  m._compile(outputText, API_KEY_FILE);
  return m.exports;
}

function makeTxSql(answer = () => []) {
  const recorded = [];
  let txCount = 0;
  const sql = (strings, ...values) => ({ text: strings.reduce((acc, p, i) => acc + p + (i < values.length ? `$${i + 1}` : ''), ''), values });
  sql.transaction = async (queriesOrFn) => {
    txCount += 1;
    const queries = typeof queriesOrFn === 'function' ? queriesOrFn(sql) : queriesOrFn;
    return queries.map((q) => { recorded.push(q); return answer(q.text, q.values); });
  };
  return { sql, recorded, stats: () => ({ txCount }) };
}

function makeRawSqlOnly() {
  let called = 0;
  return { sql: async () => { called += 1; return []; }, calls: () => called };
}

describe('GT-F.124 Part 2: static wiring & zero session-level SET invariant', () => {
  it('all 3 stores import tenant-rls, invoke withTenantQuery/Transaction, and never issue session-level SET', () => {
    for (const rel of ['website/app/lib/api-key.ts', 'website/app/lib/fix-recipe-store.js', 'website/app/lib/scan-history-store.js']) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.match(src, /tenant-rls/, `${rel} must import tenant-rls`);
      assert.match(src, /\bwithTenant(?:Query|Transaction)\(/, `${rel} must execute via tenant-rls`);
      assert.doesNotMatch(src, /set_config\([^)]*false/i, `${rel} must never set session-level GUC`);
      assert.doesNotMatch(src, /\bSET\s+(?:SESSION\s+)?app\.tenant_id/i, `${rel} must never use SET app.tenant_id`);
    }
  });
});

describe('GT-F.124 Part 2: api-key.ts tenant-RLS controls', () => {
  it('positive control: issueApiKey, listApiKeysForEmail, revokeApiKey, recordApiCall scope strictly via set_config(..., true)', async () => {
    const { sql, recorded, stats } = makeTxSql((text) => {
      if (text.includes('INSERT INTO api_keys')) return [{ id: 'key_1', key_prefix: 'gt_live_abcd', name: 'ci', customer_email: 'alice@acme.test', tier_allowed: 'full', rate_limit_per_hour: 120, active: true, created_at: '2026-12-08T00:00:00Z', last_used_at: null, revoked_at: null, total_calls: 0 }];
      if (text.includes('FROM api_keys')) return [{ id: 'key_1', key_prefix: 'gt_live_abcd', name: 'ci', customer_email: 'alice@acme.test', active: true }];
      if (text.includes('UPDATE api_keys') && text.includes('revoked_at')) return [{ id: 'key_1', revoked_at: '2026-12-08T01:00:00Z' }];
      return [];
    });
    const apiKey = loadApiKeyStore(sql);
    const created = await apiKey.issueApiKey({ sql, customerEmail: ' Alice@Acme.Test ', name: 'ci', tierAllowed: 'full', rateLimitPerHour: 120 });
    assert.equal(created.id, 'key_1');
    assert.ok(/^gt_live_/.test(created.plaintext) && !('key_hash' in created));
    assert.equal((await apiKey.listApiKeysForEmail('ALICE@ACME.TEST', { sql })).length, 1);
    assert.equal((await apiKey.revokeApiKey({ sql, customerEmail: 'alice@acme.test', keyId: 'key_1' })).revoked, true);
    await apiKey.recordApiCall({ sql, apiKeyId: 'key_1', customerEmail: 'alice@acme.test', statusCode: 200 });
    assert.equal(stats().txCount, 4);
    assert.ok(recorded.some((q) => /INSERT INTO api_calls[\s\S]*FROM api_keys/i.test(q.text)), 'api_calls insert must be gated on RLS-owned api_keys');
    const setQueries = recorded.filter((q) => q.text.includes('set_config'));
    assert.equal(setQueries.length, 4);
    for (const q of setQueries) { assert.deepEqual(q.values, ['alice@acme.test', 'strict']); assert.equal(verifyTransactionTenantScoping(q.text).status, 'passed'); }
  });

  it('negative control: empty/invalid email, empty RETURNING, or non-tx sql fails closed with zero queries', async () => {
    const raw = makeRawSqlOnly();
    const apiKey = loadApiKeyStore(raw.sql);
    for (const bad of ['', '   ', null, 'bad\nid@acme.test']) {
      await assert.rejects(() => apiKey.issueApiKey({ sql: raw.sql, customerEmail: bad, name: 'k' }), isScopeErr);
      await assert.rejects(() => apiKey.listApiKeysForEmail(bad, { sql: raw.sql }), isScopeErr);
      await assert.rejects(() => apiKey.revokeApiKey({ sql: raw.sql, customerEmail: bad, keyId: 'k1' }), isScopeErr);
      if (bad !== null) await assert.rejects(() => apiKey.recordApiCall({ sql: raw.sql, apiKeyId: 'k1', customerEmail: bad, statusCode: 200 }), isScopeErr);
    }
    await assert.rejects(() => apiKey.issueApiKey({ sql: raw.sql, customerEmail: 'a@b.test', name: 'k' }), isScopeErr);
    await assert.rejects(() => apiKey.listApiKeysForEmail('a@b.test', { sql: raw.sql }), isScopeErr);
    await assert.rejects(() => apiKey.revokeApiKey({ sql: raw.sql, customerEmail: 'a@b.test', keyId: 'k1' }), isScopeErr);
    await assert.rejects(() => apiKey.recordApiCall({ sql: raw.sql, apiKeyId: 'k1', customerEmail: 'a@b.test', statusCode: 200 }), isScopeErr);
    assert.equal(raw.calls(), 0);
    const emptyTx = makeTxSql(() => []);
    await assert.rejects(() => loadApiKeyStore(emptyTx.sql).issueApiKey({ sql: emptyTx.sql, customerEmail: 'a@b.test', name: 'k' }), /insert returned no row/);
  });
});

describe('GT-F.124 Part 2: fix-recipe-store.js & scan-history-store.js tenant-RLS controls', () => {
  beforeEach(() => ledger.at(16));
  afterEach(() => ledger.reset());

  it('positive control: fix-recipe-store & scan-history-store execute tenant operations inside strict RLS transactions', async () => {
    const { sql, recorded, stats } = makeTxSql((text) => {
      if (text.includes('SELECT before_snippet')) return [{ before_snippet: 'bad()', after_snippet: 'good()', confidence: 0.9, usage_count: 1, tenant_id: 'alice@acme.test' }];
      if (text.includes('SELECT id, module')) return [{ id: 7, module: 'sec', tenant_id: 'alice@acme.test' }];
      if (text.includes('INSERT INTO scan_history')) return [{ id: 99 }];
      if (text.includes('FROM scan_history')) return [{ id: 99, tier: 'full', tenant_id: 'alice@acme.test' }];
      return [];
    });
    await recipeStore.recordRecipe({ sql, module: 'sec', issue: 'bad (sec-1)', filePath: 'a.js', beforeContent: 'bad()', afterContent: 'good()', tenantId: ' Alice@Acme.Test ' });
    assert.ok(await recipeStore.lookupRecipe({ sql, module: 'sec', issue: 'bad (sec-1)', filePath: 'a.js', tenantId: 'alice@acme.test' }));
    assert.equal((await recipeStore.listRecipesForTenant(sql, 'alice@acme.test')).length, 1);
    assert.equal((await historyStore.saveScanResult({ sql, repoUrl: 'https://github.com/secret-org/app', tier: 'full', totalIssues: 2, totalModules: 5, tenantId: 'alice@acme.test' })).id, 99);
    assert.equal((await historyStore.getRepoHistory(sql, 'https://github.com/secret-org/app', 10, { tenantId: 'alice@acme.test' })).length, 1);
    assert.equal((await historyStore.listScanHistoryForTenant(sql, 'alice@acme.test', 10)).length, 1);
    assert.equal(stats().txCount, 6);
    for (const q of recorded) for (const v of q.values) if (typeof v === 'string') assert.ok(!v.includes('secret-org'));
    for (const q of recorded.filter((x) => x.text.includes('set_config'))) assert.deepEqual(q.values, ['alice@acme.test', 'strict']);
  });

  it('negative control: invalid/explicit-undefined tenantId or non-tx sql fails closed with zero queries', async () => {
    const raw = makeRawSqlOnly();
    for (const bad of ['', '   ', null, undefined, 'a\nb']) {
      await assert.rejects(() => recipeStore.recordRecipe({ sql: raw.sql, module: 'sec', issue: 'x', filePath: 'a.js', beforeContent: 'a', afterContent: 'b', tenantId: bad }), isScopeErr);
      await assert.rejects(() => recipeStore.lookupRecipe({ sql: raw.sql, module: 'sec', issue: 'x', filePath: 'a.js', tenantId: bad }), isScopeErr);
      await assert.rejects(() => recipeStore.listRecipesForTenant(raw.sql, bad), isScopeErr);
      await assert.rejects(() => recipeStore.tryRecipeFix({ sql: raw.sql, content: 'a', filePath: 'a.js', issueObjects: [{ module: 'sec', issue: 'x' }], tenantId: bad }), isScopeErr);
      await assert.rejects(() => recipeStore.recordSuccessfulFixes(raw.sql, [{ file: 'a.js', original: 'a', fixed: 'b', issues: ['x'] }], 'sec', bad), isScopeErr);
      await assert.rejects(() => recipeStore.getRecipeStats(raw.sql, { tenantId: bad }), isScopeErr);
      await assert.rejects(() => historyStore.saveScanResult({ sql: raw.sql, repoUrl: 'https://github.com/o/r', tier: 'quick', totalIssues: 0, totalModules: 1, tenantId: bad }), isScopeErr);
      await assert.rejects(() => historyStore.getRepoHistory(raw.sql, 'https://github.com/o/r', 5, { tenantId: bad }), isScopeErr);
      await assert.rejects(() => historyStore.listScanHistoryForTenant(raw.sql, bad), isScopeErr);
    }
    await assert.rejects(() => recipeStore.listRecipesForTenant(raw.sql, 'a@b.test'), isScopeErr);
    await assert.rejects(() => historyStore.listScanHistoryForTenant(raw.sql, 'a@b.test'), isScopeErr);
    assert.equal(raw.calls(), 0);
  });
});
