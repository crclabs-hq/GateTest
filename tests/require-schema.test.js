// requireSchema (ADR-003 stage 3): one cached ledger read per process, an honest
// not_checked otherwise, never DDL, never a throw. Fake adapter, no database.

'use strict';

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { requireSchema, assertSchema, publicSchemaReason, SchemaNotCheckedError, useAdapterForTests, RETRY_MS } = require('../website/app/lib/migrate/require-schema');

function fake(handler) {
  const calls = [];
  return { calls, async query(text, params) { calls.push(text); return handler(calls.length); }, async transaction() { throw new Error('DDL attempted'); } };
}

beforeEach(() => useAdapterForTests(null));

describe('requireSchema', () => {
  it('ok when the ledger is at or past the minimum', async () => {
    const a = fake(() => [{ version: 2 }]);
    assert.deepEqual(await requireSchema(1, { adapter: a }), { ok: true });
  });

  it('behind: not_checked naming both versions (control: never ok)', async () => {
    const a = fake(() => [{ version: 0 }]);
    assert.deepEqual(await requireSchema(1, { adapter: a }), { ok: false, state: 'not_checked', reason: 'schema at 0, needs 1' });
  });

  it('a missing ledger table is schema at 0; any other error is "ledger unreadable"', async () => {
    const none = fake(() => { const e = new Error('relation "schema_migrations" does not exist'); e.code = '42P01'; throw e; });
    assert.equal((await requireSchema(1, { adapter: none })).reason, 'schema at 0, needs 1');
    const down = fake(() => { throw new Error('connection refused'); });
    assert.deepEqual(await requireSchema(1, { adapter: down }), { ok: false, state: 'not_checked', reason: 'ledger unreadable: connection refused' });
  });

  it('caches an ok: one ledger read however many requests', async () => {
    const a = fake(() => [{ version: 1 }]);
    for (let i = 0; i < 5; i += 1) await requireSchema(1, { adapter: a });
    assert.equal(a.calls.length, 1);
  });

  it('never throws: no DATABASE_URL and a null result are not_checked', async () => {
    const saved = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      const r = await requireSchema(1);
      assert.equal(r.ok, false);
      assert.match(r.reason, /^ledger unreadable: /);
    } finally { if (saved !== undefined) process.env.DATABASE_URL = saved; }
    assert.equal((await requireSchema(1, { adapter: fake(() => null) })).reason, 'schema at 0, needs 1');
  });

  it('a failure is not re-read inside the backoff, then retried, then cached once ok', async () => {
    let healthy = false;
    const a = fake(() => { if (!healthy) throw new Error('down'); return [{ version: 1 }]; });
    let t = 1000;
    const now = () => t;
    assert.equal((await requireSchema(1, { adapter: a, now })).ok, false);
    assert.equal((await requireSchema(1, { adapter: a, now })).ok, false);
    assert.equal(a.calls.length, 1, 'inside the backoff the ledger is not asked again');
    healthy = true;
    assert.equal((await requireSchema(1, { adapter: a, now })).ok, false, 'still inside the backoff');
    t += RETRY_MS + 1;
    assert.equal((await requireSchema(1, { adapter: a, now })).ok, true);
    assert.equal(a.calls.length, 2);
    await requireSchema(1, { adapter: a, now });
    assert.equal(a.calls.length, 2, 'the ok is cached');
  });

  it('runs no DDL: the only statement is the ledger SELECT', async () => {
    const a = fake(() => [{ version: 1 }]);
    await requireSchema(1, { adapter: a });
    assert.equal(a.calls.length, 1);
    assert.match(a.calls[0], /^SELECT .* FROM schema_migrations/);
  });
});

describe('assertSchema', () => {
  it('resolves when ok; throws SchemaNotCheckedError (code schema_not_checked) when behind', async () => {
    useAdapterForTests(fake(() => [{ version: 1 }]));
    await assertSchema(1);
    useAdapterForTests(fake(() => [{ version: 0 }]));
    await assert.rejects(() => assertSchema(1), (e) => e instanceof SchemaNotCheckedError && e.code === 'schema_not_checked' && /schema at 0, needs 1/.test(e.message));
  });
});

describe('publicSchemaReason: what a response body may say about a refusal', () => {
  it('a version refusal keeps its fixed words', async () => {
    useAdapterForTests(fake(() => [{ version: 3 }]));
    const err = await assertSchema(5).then(() => null, (e) => e);
    assert.equal(publicSchemaReason(err), 'schema at 3, needs 5');
  });
  it('control: an unreadable ledger never returns the driver text', async () => {
    useAdapterForTests(fake(() => { throw new Error('connect ECONNREFUSED 10.0.0.5:5432'); }));
    const err = await assertSchema(1).then(() => null, (e) => e);
    assert.match(err.reason, /ECONNREFUSED/, 'the refusal itself carries the driver text');
    assert.equal(publicSchemaReason(err), 'schema ledger unreadable');
    assert.equal(publicSchemaReason(null), 'schema ledger unreadable');
  });
});
