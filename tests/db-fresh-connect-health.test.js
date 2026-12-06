'use strict';

/**
 * Deep health db/queue honesty (GT-F.52). 2026-12-05: Postgres refused every NEW
 * connection for 4 hours while /api/health/deep read db ok (pooled connection)
 * and queue said only "queue table unreadable".
 * Control pair: fresh connect fails while the pool works -> db down with the error;
 * both work -> ok.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadTsRoute } = require('./helpers/load-ts-route');
const fresh = require(path.join(__dirname, '..', 'website/app/lib/db-fresh-connect.js'));

const URL_ = 'postgres://gtuser:s3cretpw@db.internal.example:5432/gatetest';
const SHM = 'FATAL: could not open shared memory segment "/PostgreSQL.123"';

function fakeClient({ connectError, queryError } = {}) {
  const calls = { ended: 0, queried: [] };
  class C {
    on() {}
    async connect() { if (connectError) throw new Error(connectError); }
    async query(q) { calls.queried.push(q); if (queryError) throw new Error(queryError); }
    async end() { calls.ended += 1; }
  }
  return { C, calls };
}

async function runDb({ poolError, freshResult, queueError }) {
  const saved = process.env.DATABASE_URL;
  process.env.DATABASE_URL = URL_;
  try {
    const getDb = () => async (strings) => {
      const text = strings.join('?');
      if (/scan_queue/.test(text) && queueError) throw new Error(queueError);
      if (poolError) throw new Error(poolError);
      return [{ one: 1, last_activity: null }];
    };
    const mod = loadTsRoute('app/lib/health-deep.ts', {
      'next/cache': { unstable_cache: (fn) => fn },
      '@/app/lib/db': { getDb },
      '@/app/lib/db-fresh-connect': { probeFreshConnection: async () => freshResult, redactDbError: fresh.redactDbError },
      '@/app/lib/scan-queue-store': {
        getQueueStats: async (sql) => { await sql`SELECT 1 FROM scan_queue`; return { queued: 0, running: 0, done: 0, dead: 0, oldest_queued_age_s: null }; },
      },
    });
    return await mod.getRequiredCheckResults();
  } finally {
    if (saved === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = saved;
  }
}

describe('db check proves a NEW connection can be opened', () => {
  it('pool query ok but fresh connect refused -> down with the Postgres error', async () => {
    const r = await runDb({ freshResult: { ok: false, message: SHM } });
    assert.equal(r.db.status, 'down');
    assert.match(r.db.reason, /could not open shared memory segment/);
  });
  it('control: pool and fresh connect both succeed -> ok', async () => {
    const r = await runDb({ freshResult: { ok: true } });
    assert.equal(r.db.status, 'ok');
    assert.equal(r.db.reason, 'connected');
  });
  it('pool query failing is down and carries the error, redacted', async () => {
    const r = await runDb({ poolError: `${SHM} at db.internal.example`, freshResult: { ok: true } });
    assert.equal(r.db.status, 'down');
    assert.match(r.db.reason, /shared memory segment/);
    assert.doesNotMatch(r.db.reason, /db\.internal\.example|s3cretpw/);
  });
});

describe('queue check names the underlying error', () => {
  it('unreadable queue reason carries the error text', async () => {
    const r = await runDb({ freshResult: { ok: true }, queueError: SHM });
    assert.equal(r.queue.status, 'down');
    assert.match(r.queue.reason, /^queue table unreadable: .*could not open shared memory segment/);
  });
});

describe('probeFreshConnection', () => {
  it('connect error -> not ok, redacted, client closed', async () => {
    const { C, calls } = fakeClient({ connectError: `${SHM} (connect to db.internal.example 10.1.2.3:5432 as gtuser pw s3cretpw)` });
    const r = await fresh.probeFreshConnection(URL_, { Client: C });
    assert.equal(r.ok, false);
    assert.match(r.message, /shared memory segment/);
    assert.doesNotMatch(r.message, /db\.internal\.example|s3cretpw|10\.1\.2\.3|gtuser/);
    assert.equal(calls.ended, 1);
  });
  it('control: success runs select 1 and closes the client', async () => {
    const { C, calls } = fakeClient();
    assert.deepEqual(await fresh.probeFreshConnection(URL_, { Client: C }), { ok: true });
    assert.deepEqual(calls.queried, ['select 1']);
    assert.equal(calls.ended, 1);
  });
  it('a failing select 1 is not ok', async () => {
    const { C } = fakeClient({ queryError: 'canceling statement due to statement timeout' });
    const r = await fresh.probeFreshConnection(URL_, { Client: C });
    assert.equal(r.ok, false);
    assert.match(r.message, /statement timeout/);
  });
});
