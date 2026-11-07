// =============================================================================
// SECRETS STORE ON A REAL POSTGRES — the one-statement rekey (GT-F.97 d)
// =============================================================================
// tests/admin-secrets-rekey-audit.test.js proves the rekey over an in-memory
// adapter and a recording stand-in for the driver. Neither can show that the
// statement is VALID SQL or that its two writes really commit together. This
// file runs store-pg.js's replaceCipherAudited, and the sweep's rekeyOne over
// it, on a throwaway PostgreSQL (tests/helpers/pg-local.js, untyped parameters
// like the Neon driver):
//   - a moved row: cipher and key_version changed AND one audit row written
//   - a stale key_version: false, nothing written
//   - a prev_hash collision: the UPDATE rolls back with the INSERT
//   - rekeyOne end to end: audit row present, hash chain verifies
//   - two sweeps racing on one row: exactly one moves it, one audit row
// When no PostgreSQL 16+ is installed the suite says NOT CHECKED, never a pass.
// =============================================================================

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const LIB = path.join(ROOT, 'website', 'app', 'lib', 'secrets');
const { startLocalPg } = require('../helpers/pg-local');
const { createPgAdapter } = require(path.join(LIB, 'store-pg.js'));
const { verifyAuditChain } = require(path.join(LIB, 'audit.js'));
const sc = require(path.join(LIB, 'crypto.js'));
const { rekeyOne, planRekey } = require(path.join(ROOT, 'scripts', 'ops', 'secrets-rekey.js'));
const { runMigrations } = require(path.join(ROOT, 'website', 'app', 'lib', 'migrate', 'runner'));
const { fromUrl } = require(path.join(ROOT, 'website', 'app', 'lib', 'migrate', 'adapter'));
const gate = require(path.join(ROOT, 'website', 'app', 'lib', 'migrate', 'require-schema'));
const MIGRATIONS = path.join(ROOT, 'website', 'migrations', 'schema');

const pg = startLocalPg();
const skip = pg.available ? false : `NOT CHECKED — ${pg.reason}`;
if (skip) process.stdout.write(`# secrets-store-pg: ${skip}\n`);

describe('secrets store: the rekey statement on a real PostgreSQL', { skip }, () => {
  let adapter;
  before(async () => {
    adapter = createPgAdapter(pg.sql);
    // Control: on an empty database the adapter is not checked and creates nothing.
    gate.useAdapterForTests(fromUrl(pg.url));
    await assert.rejects(() => adapter.ensureSchema(), (e) => e.code === 'schema_not_checked');
    await assert.rejects(() => adapter.listSecrets(), (e) => e.code === 'schema_not_checked');
    assert.equal((await pg.sql`SELECT to_regclass('public.platform_secrets') IS NOT NULL AS present`)[0].present, false);
    // The migration runner owns the tables (ADR-003).
    assert.equal((await runMigrations(fromUrl(pg.url), MIGRATIONS)).status, 'applied');
    gate.useAdapterForTests(fromUrl(pg.url));
    await adapter.ensureSchema();
  });
  after(() => { gate.useAdapterForTests(null); if (pg.available) pg.stop(); });

  const NOW = '2026-10-28T00:00:00.000Z';
  const row = (name, prevHash, hash) => ({ at: NOW, actor: 'ops:rekey', action: 'rekey', name, ip: 'box', outcome: 'rekeyed', detail: 'v1:old->v1:new', prevHash, hash });
  const secret = (name, keyVersion) => ({ name, ciphertext: `c-${name}`, iv: `i-${name}`, tag: `t-${name}`, keyVersion, fingerprint: 'ffffffff', updatedAt: NOW, updatedBy: 'test' });
  const sealed = (tag) => ({ ciphertext: `c2-${tag}`, iv: `i2-${tag}`, tag: `t2-${tag}`, keyVersion: 'v1:new' });
  const auditCount = async () => (await pg.sql`SELECT COUNT(*) AS n FROM platform_secret_audit`)[0].n;

  it('a moved row: new cipher and version AND one audit row, in one statement', async () => {
    await adapter.upsertSecret(secret('MOVE_ME', 'v1:old'));
    const before = Number(await auditCount());
    assert.equal(await adapter.replaceCipherAudited('MOVE_ME', 'v1:old', sealed('m'), row('MOVE_ME', 'genesis', 'hash-move')), true);
    const r = await adapter.getSecret('MOVE_ME');
    assert.deepEqual([r.ciphertext, r.iv, r.tag, r.keyVersion], ['c2-m', 'i2-m', 't2-m', 'v1:new']);
    assert.equal(Number(await auditCount()), before + 1);
    assert.equal((await adapter.lastAudit()).hash, 'hash-move');
  });

  it('a stale key_version: false, row untouched, no audit row', async () => {
    await adapter.upsertSecret(secret('STALE_ROW', 'v1:other'));
    const before = Number(await auditCount());
    assert.equal(await adapter.replaceCipherAudited('STALE_ROW', 'v1:old', sealed('s'), row('STALE_ROW', 'hash-move', 'hash-stale')), false);
    assert.equal((await adapter.getSecret('STALE_ROW')).ciphertext, 'c-STALE_ROW');
    assert.equal(Number(await auditCount()), before);
  });

  it('a prev_hash collision aborts the statement: the UPDATE rolls back with the INSERT', async () => {
    await adapter.upsertSecret(secret('COLLIDE', 'v1:old'));
    const before = Number(await auditCount());
    await assert.rejects(
      adapter.replaceCipherAudited('COLLIDE', 'v1:old', sealed('x'), row('COLLIDE', 'genesis', 'hash-collide')),
      (e) => e.code === '23505' || /duplicate key|unique/i.test(String(e && e.message)),
    );
    const r = await adapter.getSecret('COLLIDE');
    assert.equal(r.ciphertext, 'c-COLLIDE', 'the old cipher is still there');
    assert.equal(r.keyVersion, 'v1:old');
    assert.equal(Number(await auditCount()), before, 'and no audit row');
  });

  describe('rekeyOne end to end over the real adapter', () => {
    const oldKey = crypto.randomBytes(32).toString('base64');
    const newKey = crypto.randomBytes(32).toString('base64');
    const oldRing = sc.loadKeyring({ GATETEST_SECRETS_MASTER_KEY: oldKey }, { exampleFiles: [] });
    const ring = sc.loadKeyring({ GATETEST_SECRETS_MASTER_KEY: oldKey, GATETEST_SECRETS_MASTER_KEY_NEXT: newKey }, { exampleFiles: [] });
    const seed = (name) => adapter.upsertSecret({ name, ...sc.encrypt(oldRing, name, `${name}-plain-1234`), fingerprint: sc.fingerprint(`${name}-plain-1234`), updatedAt: NOW, updatedBy: 'test' });
    // The statement tests above wrote placeholder hashes; start the real chain from genesis.
    before(async () => { await pg.sql`DELETE FROM platform_secret_audit`; });
    const mine = (plan, names) => plan.filter((p) => names.includes(p.name));

    it('rekeys onto the write key, readable with NEXT alone, one audit row each, chain intact', async () => {
      const names = ['E2E_ONE', 'E2E_TWO'];
      for (const n of names) await seed(n);
      const before = Number(await auditCount());
      for (const item of mine(planRekey(await adapter.listSecrets(), ring), names)) {
        assert.equal(await rekeyOne(adapter, ring, item), 'rekeyed', item.name);
      }
      assert.equal(Number(await auditCount()), before + 2);
      const onlyNew = sc.loadKeyring({ GATETEST_SECRETS_MASTER_KEY: newKey }, { exampleFiles: [] });
      assert.equal(sc.decrypt(onlyNew, 'E2E_ONE', await adapter.getSecret('E2E_ONE')), 'E2E_ONE-plain-1234');
      assert.equal(verifyAuditChain(await adapter.allAudit()).ok, true, 'the chain verifies on the real table');
    });

    it('two sweeps racing on one row: exactly one moves it and exactly one audit row is written', async () => {
      await seed('RACE_ROW');
      const [item] = mine(planRekey(await adapter.listSecrets(), ring), ['RACE_ROW']);
      const before = Number(await auditCount());
      const outcomes = await Promise.all([rekeyOne(adapter, ring, item), rekeyOne(adapter, ring, item)]);
      assert.deepEqual(outcomes.slice().sort(), ['changed-concurrently', 'rekeyed']);
      assert.equal(Number(await auditCount()), before + 1);
      assert.equal(verifyAuditChain(await adapter.allAudit()).ok, true);
    });
  });
});
