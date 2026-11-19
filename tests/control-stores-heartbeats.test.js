'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { makeDb, loadStore, okMigrated } = require('./control-stores-fakedb');

const hb = loadStore('heartbeats');
const NOW = new Date('2026-10-31T12:00:00Z');
const minutesAgo = (m) => new Date(NOW.getTime() - m * 60000);

describe('heartbeats store', () => {
  it('beat upserts one row per source', async () => {
    const { sql, t } = makeDb();
    await hb.beat(sql, 'worker_tick', 'ok', { n: 1 }, { ensureMigrated: okMigrated, now: minutesAgo(5) });
    const r = await hb.beat(sql, 'worker_tick', 'ok', { n: 2 }, { ensureMigrated: okMigrated, now: minutesAgo(1) });
    assert.deepEqual(r, { state: 'ok' });
    assert.equal(t.heartbeats.size, 1);
    assert.deepEqual(t.heartbeats.get('worker_tick').detail, { n: 2, intervalSeconds: 120 }); // the declared period rides every beat (ADR-015 A06)
  });

  it('a recent beat reads fresh; one past its limit reads stale; a never-beaten source reads not_checked', async () => {
    const { sql } = makeDb();
    const deps = { ensureMigrated: okMigrated, now: NOW };
    await hb.beat(sql, 'worker_tick', 'ok', {}, { ...deps, now: minutesAgo(1) });
    await hb.beat(sql, 'watches_tick', 'ok', {}, { ...deps, now: minutesAgo(hb.STALE_AFTER_MINUTES.watches_tick + 5) });
    const out = await hb.read(sql, deps);
    assert.equal(out.sources.worker_tick.status, 'fresh');
    assert.equal(out.sources.watches_tick.status, 'stale');
    assert.equal(out.sources.medic.status, 'not_checked');
  });

  it('control: the limit is per source (same age, different verdict)', async () => {
    const { sql } = makeDb();
    const deps = { ensureMigrated: okMigrated, now: NOW };
    await hb.beat(sql, 'worker_tick', 'ok', {}, { ...deps, now: minutesAgo(15) });
    await hb.beat(sql, 'medic', 'ok', {}, { ...deps, now: minutesAgo(15) });
    const out = await hb.read(sql, deps);
    assert.equal(out.sources.worker_tick.status, 'stale');
    assert.equal(out.sources.medic.status, 'fresh');
  });

  it('DB down: beat does not throw and says not_checked; read marks every known source not_checked', async () => {
    const { sql } = makeDb({ down: true });
    const deps = { ensureMigrated: okMigrated, now: NOW };
    assert.equal((await hb.beat(sql, 'worker_tick', 'ok', {}, deps)).state, 'not_checked');
    const out = await hb.read(sql, deps);
    assert.equal(out.persistence.state, 'not_checked');
    for (const s of hb.KNOWN_SOURCES) assert.equal(out.sources[s].status, 'not_checked');
  });

  it('refuses an invalid source name without a query', async () => {
    const { sql, t } = makeDb();
    const r = await hb.beat(sql, 'x; DROP TABLE', 'ok', {}, { ensureMigrated: okMigrated });
    assert.equal(r.state, 'not_checked');
    assert.equal(t.heartbeats.size, 0);
  });
});
