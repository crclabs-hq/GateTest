'use strict';

/** ADR-008 audit chain: append, verify, tamper detection, key handling, anchor. */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { loadControl, makeFakeSql, KEY } = require('./control-harness');

const audit = loadControl('app/lib/control/audit.ts');
const env = { CONTROL_AUDIT_KEY: KEY };

const entry = (n) => ({
  at: `2026-10-31T10:00:0${n}.000Z`, actor: 'craig', role: 'owner', ip: '203.0.113.7', ua: 'UA-1',
  action: 'session.revoke', inputSha256: 'a'.repeat(64), before: { n, k: { b: 1, a: 2 } }, after: { n, revoked: true },
});

async function chain(len) {
  const fake = makeFakeSql();
  for (let i = 1; i <= len; i++) assert.equal((await audit.append(fake.sql, entry(i), env)).state, 'ok');
  return fake;
}

describe('audit chain', () => {
  it('appends in sequence and verifies clean', async () => {
    const { sql, db } = await chain(5);
    assert.deepEqual(db.audit.map((r) => r.seq), [1, 2, 3, 4, 5]);
    assert.equal(db.audit[0].prev_hash, audit.GENESIS_HASH);
    assert.equal(db.audit[1].prev_hash, db.audit[0].entry_hash);
    const v = await audit.verify(sql, {}, env);
    assert.equal(v.state, 'ok');
    assert.equal(v.data.checked, 5);
    assert.equal(v.data.broken, undefined);
  });

  it('a tampered row fails verify AT THAT ROW (control: the untouched chain passed above)', async () => {
    const { sql, db } = await chain(5);
    db.audit[2].after_state = { n: 3, revoked: false };
    const v = await audit.verify(sql, {}, env);
    assert.equal(v.state, 'ok');
    assert.equal(v.data.broken.seq, 3);
    assert.match(v.data.broken.reason, /entry_hash/);
  });

  it('rewriting a row AND its hash without the key is caught at the next row', async () => {
    const { sql, db } = await chain(4);
    db.audit[1].actor = 'mallory';
    db.audit[1].entry_hash = 'f'.repeat(64);
    const v = await audit.verify(sql, {}, env);
    assert.equal(v.data.broken.seq, 2);
  });

  it('a deleted row is a seq gap, reported at the row after it', async () => {
    const { sql, db } = await chain(4);
    db.audit.splice(1, 1);
    const v = await audit.verify(sql, {}, env);
    assert.equal(v.data.broken.seq, 3);
    assert.match(v.data.broken.reason, /gap/);
  });

  it('verify honours a range and still catches a break inside it', async () => {
    const { sql, db } = await chain(6);
    assert.equal((await audit.verify(sql, { from: 3, to: 5 }, env)).data.checked, 3);
    db.audit[3].ip = '198.51.100.1';
    assert.equal((await audit.verify(sql, { from: 3, to: 5 }, env)).data.broken.seq, 4);
    assert.equal((await audit.verify(sql, { from: 5, to: 6 }, env)).data.broken, undefined);
  });

  it('a wrong key cannot verify the chain (the key is what a DB writer lacks)', async () => {
    const { sql } = await chain(3);
    const v = await audit.verify(sql, {}, { CONTROL_AUDIT_KEY: 'another-key-0123456789abcdef' });
    assert.equal(v.data.broken.seq, 1);
  });

  it('a missing or short CONTROL_AUDIT_KEY is not_checked and refuses writes (control: with the key it writes)', async () => {
    const fake = makeFakeSql();
    for (const e of [{}, { CONTROL_AUDIT_KEY: 'short' }]) {
      const w = await audit.append(fake.sql, entry(1), e);
      assert.equal(w.state, 'not_checked');
      assert.match(w.reason, /CONTROL_AUDIT_KEY/);
      assert.equal(fake.db.audit.length, 0);
      assert.equal((await audit.verify(fake.sql, {}, e)).state, 'not_checked');
      assert.equal((await audit.anchorHead(fake.sql, e)).state, 'not_checked');
    }
    assert.equal((await audit.append(fake.sql, entry(1), env)).state, 'ok');
  });

  it('an empty log verifies as empty, not ok; a down store is not_checked', async () => {
    const fake = makeFakeSql();
    assert.equal((await audit.verify(fake.sql, {}, env)).state, 'empty');
    fake.flags.down = true;
    assert.equal((await audit.verify(fake.sql, {}, env)).state, 'not_checked');
    assert.equal((await audit.append(fake.sql, entry(1), env)).state, 'not_checked');
  });

  it('anchorHead returns the head hash and moves when the chain grows', async () => {
    const fake = await chain(2);
    const a = await audit.anchorHead(fake.sql, env);
    assert.equal(a.state, 'ok');
    assert.equal(a.data.seq, 2);
    assert.equal(a.data.hash, fake.db.audit[1].entry_hash);
    await audit.append(fake.sql, entry(3), env);
    const b = await audit.anchorHead(fake.sql, env);
    assert.notEqual(b.data.hash, a.data.hash);
  });

  it('unified schema migration makes control_audit append-only with a trigger on UPDATE and DELETE', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const schemaDir = path.join(__dirname, '..', 'website', 'migrations', 'schema');
    const unified = fs.readdirSync(schemaDir).find((f) => /_control_schema_unified\.sql$/.test(f));
    assert.ok(unified, 'unified Mission Control schema migration exists');
    const sqlText = fs.readFileSync(path.join(schemaDir, unified), 'utf8');
    assert.match(sqlText, /BEFORE UPDATE OR DELETE ON control_audit/);
    assert.match(sqlText, /RAISE EXCEPTION/);
  });
});
