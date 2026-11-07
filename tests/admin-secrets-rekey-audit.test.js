'use strict';

// =============================================================================
// GT-F.97 (d) — a rekey writes its audit row in the SAME statement as its
// update (ADR-002 stage 1). The Neon HTTP driver has no interactive
// transaction, so the UPDATE and the audit INSERT are one CTE, as store-pg.js
// does for set and delete. Control pair: a failed statement leaves neither; a
// row changed meanwhile is skipped and audited separately.
// =============================================================================

const { describe, it, beforeEach, afterEach } = require('node:test');
const ledger = require('./helpers/schema-ledger');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const LIB = path.join(ROOT, 'website', 'app', 'lib', 'secrets');
const { createMemoryAdapter } = require('./helpers/secrets-memory-adapter');
const { verifyAuditChain, appendAudit } = require(path.join(LIB, 'audit.js'));
const sc = require(path.join(LIB, 'crypto.js'));
const { rekeyOne, planRekey, auditOutcome } = require(path.join(ROOT, 'scripts', 'ops', 'secrets-rekey.js'));
const { createPgAdapter } = require(path.join(LIB, 'store-pg.js'));

function rekeyFixture() {
  const oldKey = crypto.randomBytes(32).toString('base64');
  const newKey = crypto.randomBytes(32).toString('base64');
  const oldRing = sc.loadKeyring({ GATETEST_SECRETS_MASTER_KEY: oldKey }, { exampleFiles: [] });
  const ring = sc.loadKeyring({ GATETEST_SECRETS_MASTER_KEY: oldKey, GATETEST_SECRETS_MASTER_KEY_NEXT: newKey }, { exampleFiles: [] });
  const adapter = createMemoryAdapter();
  return { oldRing, ring, adapter };
}

async function seed(adapter, oldRing, names) {
  for (const n of names) {
    await adapter.upsertSecret({ name: n, ...sc.encrypt(oldRing, n, `${n}-plain-1234`), fingerprint: sc.fingerprint(`${n}-plain-1234`) });
  }
}

describe('a rekey writes its audit row in the SAME statement as its update', () => {
  it('one statement per row: replaceCipherAudited only, never replaceCipher followed by an audit insert', async () => {
    const { oldRing, ring, adapter } = rekeyFixture();
    await seed(adapter, oldRing, ['A_TOKEN', 'B_TOKEN']);
    const plan = planRekey(await adapter.listSecrets(), ring);
    for (const item of plan) assert.equal(await rekeyOne(adapter, ring, item), 'rekeyed');
    assert.deepEqual(adapter.statements, ['replaceCipherAudited', 'replaceCipherAudited']);
    assert.equal(adapter.audit.length, 2, 'one audit row per moved row');
    assert.deepEqual(adapter.audit.map((a) => [a.actor, a.action, a.outcome, a.name]), [
      ['ops:rekey', 'rekey', 'rekeyed', 'A_TOKEN'], ['ops:rekey', 'rekey', 'rekeyed', 'B_TOKEN'],
    ]);
    assert.deepEqual(planRekey(await adapter.listSecrets(), ring), [], 'control: the rows really moved');
  });

  it('the hash chain verifies after a rekey, on top of earlier audit rows', async () => {
    const { oldRing, ring, adapter } = rekeyFixture();
    await seed(adapter, oldRing, ['A_TOKEN', 'B_TOKEN', 'C_TOKEN']);
    await appendAudit(adapter, { actor: 'admin', action: 'set', name: 'A_TOKEN', ip: '203.0.113.9', outcome: 'ok' });
    for (const item of planRekey(await adapter.listSecrets(), ring)) await rekeyOne(adapter, ring, item);
    assert.equal(adapter.audit.length, 4);
    assert.deepEqual(verifyAuditChain(await adapter.allAudit()), { ok: true, count: 4 });
    const tampered = (await adapter.allAudit()).map((a) => ({ ...a }));
    tampered[2].name = 'OTHER';
    assert.equal(verifyAuditChain(tampered).ok, false, 'control: the verifier does catch an edited rekey row');
  });

  it('a failure leaves neither the new cipher nor an audit row', async () => {
    const { oldRing, ring, adapter } = rekeyFixture();
    await seed(adapter, oldRing, ['A_TOKEN']);
    const before = await adapter.getSecret('A_TOKEN');
    adapter.insertAudit = async () => { throw Object.assign(new Error('connection terminated'), { code: '57P01' }); };
    const [item] = planRekey(await adapter.listSecrets(), ring);
    assert.equal(await rekeyOne(adapter, ring, item), 'write-failed');
    assert.deepEqual(await adapter.getSecret('A_TOKEN'), before, 'the old cipher and key version are untouched');
    assert.equal(adapter.audit.length, 0);
    assert.equal(sc.decrypt(oldRing, 'A_TOKEN', await adapter.getSecret('A_TOKEN')), 'A_TOKEN-plain-1234', 'control: still readable with the old key');
  });

  it('a prev_hash collision re-runs the whole pair on the new tail: one cipher swap, one audit row', async () => {
    const { oldRing, ring, adapter } = rekeyFixture();
    await seed(adapter, oldRing, ['A_TOKEN']);
    const real = adapter.insertAudit;
    let first = true;
    adapter.insertAudit = async (r) => {
      if (first) { first = false; throw Object.assign(new Error('duplicate'), { code: '23505' }); }
      return real(r);
    };
    const [item] = planRekey(await adapter.listSecrets(), ring);
    assert.equal(await rekeyOne(adapter, ring, item), 'rekeyed');
    assert.equal(adapter.audit.length, 1);
    assert.deepEqual(adapter.statements, ['replaceCipherAudited', 'replaceCipherAudited'], 'the retry re-ran the pair, not a bare update');
    assert.equal((await adapter.getSecret('A_TOKEN')).keyVersion, ring.writeVersion);
  });

  it('a row changed meanwhile writes no rekey row from the statement; auditOutcome records the skip, chain intact', async () => {
    const { oldRing, ring, adapter } = rekeyFixture();
    await seed(adapter, oldRing, ['A_TOKEN']);
    const [item] = planRekey(await adapter.listSecrets(), ring);
    await adapter.upsertSecret({ name: 'A_TOKEN', ...sc.encrypt(ring, 'A_TOKEN', 'edited-meanwhile-99'), fingerprint: 'x' });
    const edited = await adapter.getSecret('A_TOKEN');
    assert.equal(await rekeyOne(adapter, ring, item), 'changed-concurrently');
    assert.deepEqual(await adapter.getSecret('A_TOKEN'), edited, 'the edit survives');
    assert.equal(adapter.audit.length, 0, 'nothing moved, so the statement wrote nothing');
    assert.equal(await auditOutcome(adapter, ring, item, 'changed-concurrently'), true);
    assert.deepEqual(adapter.audit.map((a) => a.outcome), ['changed-concurrently']);
    assert.equal(verifyAuditChain(await adapter.allAudit()).ok, true);
  });

  it('no value, plaintext or ciphertext reaches an audit row', async () => {
    const { oldRing, ring, adapter } = rekeyFixture();
    await seed(adapter, oldRing, ['A_TOKEN']);
    const sealedBefore = await adapter.getSecret('A_TOKEN');
    const [item] = planRekey(await adapter.listSecrets(), ring);
    await rekeyOne(adapter, ring, item);
    const sealedAfter = await adapter.getSecret('A_TOKEN');
    const trail = JSON.stringify(adapter.audit);
    for (const needle of ['A_TOKEN-plain-1234', sealedBefore.ciphertext, sealedAfter.ciphertext]) assert.ok(!trail.includes(needle), needle);
    assert.ok(trail.includes('A_TOKEN'), 'control: the name is in the trail');
  });

  describe('the Postgres statement', () => {
    beforeEach(() => ledger.at(1)); // schema current: the adapter proceeds (ADR-003)
    afterEach(() => ledger.reset());
    /** A tagged-template stand-in for the Neon driver that records every statement. */
    function recordingSql(answer) {
      const calls = [];
      const sql = async (strings, ...values) => {
        const text = strings.join('?');
        calls.push({ text, values });
        return /^\s*CREATE/.test(text) ? [] : answer;
      };
      return { sql, calls };
    }
    /** The statements sent by one call, after the schema bootstrap. */
    async function sent(answer, call) {
      const { sql, calls } = recordingSql(answer);
      const pg = createPgAdapter(sql);
      await pg.ensureSchema();
      const before = calls.length;
      const result = await call(pg);
      return { result, sent: calls.slice(before) };
    }
    const sealed = { ciphertext: 'CIPHER-b64', iv: 'IV-b64', tag: 'TAG-b64', keyVersion: 'v1:0123456789abcdef' };
    const row = { at: '2026-10-28T00:00:00.000Z', actor: 'ops:rekey', action: 'rekey', name: 'A_TOKEN', ip: 'box', outcome: 'rekeyed', detail: 'v1:x->v1:y', prevHash: 'PREV-HASH-fixture', hash: 'HASH-fixture' };

    it('is one parameterised CTE: the UPDATE guarded by the old key version, the audit INSERT fed from it', async () => {
      const { result, sent: calls } = await sent([{ id: 7 }], (pg) => pg.replaceCipherAudited('A_TOKEN', 'v1:old', sealed, row));
      assert.equal(result, true);
      assert.equal(calls.length, 1, 'one statement');
      const { text, values } = calls[0];
      assert.match(text, /^WITH moved AS \(\s*UPDATE platform_secrets SET/);
      assert.match(text, /WHERE name = \? AND key_version = \? RETURNING name\)/);
      assert.match(text, /INSERT INTO platform_secret_audit[\s\S]*FROM moved\s+RETURNING id/);
      for (const v of ['CIPHER-b64', 'IV-b64', 'TAG-b64', 'A_TOKEN', 'v1:old', 'PREV-HASH-fixture', 'HASH-fixture']) {
        assert.ok(values.includes(v), `${v} travels as a bound parameter`);
        assert.ok(!text.includes(v), `${v} is not spliced into the SQL text`);
      }
    });

    it('answers false when the row no longer carries the old version (the CTE returns no rows)', async () => {
      const { result } = await sent([], (pg) => pg.replaceCipherAudited('A_TOKEN', 'v1:old', sealed, row));
      assert.equal(result, false);
    });
  });
});
