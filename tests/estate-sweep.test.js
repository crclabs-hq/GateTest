'use strict';
/**
 * The nightly estate sweep (ADR-012): auth 401, enqueue per repo, idempotent per
 * repo per UTC day, not_checked per repo it could not enqueue. The queue store
 * is a double that honours the real ON CONFLICT (event_id) DO NOTHING contract.
 * The route's auth and the timer units are pinned from source.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { runEstateSweep, sweepEventId } = require('../website/app/lib/estate-sweep');
const { estateRepos } = require('../website/app/lib/estate-repos');

const ROOT = path.join(__dirname, '..');
const SHA = 'a'.repeat(40);

function fakeQueue() {
  const rows = new Map();
  return {
    rows,
    ensureScanQueueTable: async () => {},
    enqueueScan: async (a) => {
      if (rows.has(a.eventId)) return { duplicate: true, id: null };
      rows.set(a.eventId, a);
      return { duplicate: false, id: rows.size };
    },
  };
}
const head = async () => ({ sha: SHA, ref: 'refs/heads/main' });
const DAY1 = new Date('2026-11-05T03:30:00Z');

describe('estate sweep', () => {
  it('enqueues one gluecron row per registry repo', async () => {
    const q = fakeQueue();
    const out = await runEstateSweep({ sql: () => {}, queueStore: q, resolveHead: head, now: DAY1 });
    assert.equal(out.ok, true);
    assert.equal(out.enqueued, estateRepos().length);
    assert.equal(q.rows.size, estateRepos().length);
    for (const row of q.rows.values()) {
      assert.equal(row.host, 'gluecron');
      assert.equal(row.sha, SHA);
      assert.equal(row.metadata.estateSweep, true);
      assert.deepEqual(row.metadata.noSlop, { state: 'not_wired' });
    }
  });
  it('NEGATIVE: a second sweep the same UTC day enqueues nothing', async () => {
    const q = fakeQueue();
    await runEstateSweep({ sql: () => {}, queueStore: q, resolveHead: head, now: DAY1 });
    const again = await runEstateSweep({ sql: () => {}, queueStore: q, resolveHead: head, now: new Date('2026-11-05T22:00:00Z') });
    assert.equal(again.enqueued, 0);
    assert.equal(again.duplicate, estateRepos().length);
    assert.equal(q.rows.size, estateRepos().length);
  });
  it('POSITIVE: the next UTC day enqueues again', async () => {
    const q = fakeQueue();
    await runEstateSweep({ sql: () => {}, queueStore: q, resolveHead: head, now: DAY1 });
    const next = await runEstateSweep({ sql: () => {}, queueStore: q, resolveHead: head, now: new Date('2026-11-06T03:30:00Z') });
    assert.equal(next.enqueued, estateRepos().length);
  });
  it('says not_checked, with the reason, for a repo whose head cannot be resolved', async () => {
    const q = fakeQueue();
    const resolveHead = async (e) => (e.repo === 'ccantynz/voxlen' ? { sha: null, reason: 'HTTP 404' } : head());
    const out = await runEstateSweep({ sql: () => {}, queueStore: q, resolveHead, now: DAY1 });
    const bad = out.results.find((r) => r.repo === 'ccantynz/voxlen');
    assert.equal(bad.state, 'not_checked');
    assert.equal(bad.reason, 'HTTP 404');
    assert.equal(out.notChecked, 1);
    assert.equal(out.ok, true);
    assert.equal(q.rows.has(sweepEventId({ host: 'gluecron', repo: 'ccantynz/voxlen' }, out.day)), false);
  });
  it('says not_checked when the head lookup throws or the enqueue fails, and ok:false when nothing was checked', async () => {
    const q = fakeQueue();
    const out = await runEstateSweep({ sql: () => {}, queueStore: q, resolveHead: async () => { throw new Error('boom'); }, now: DAY1 });
    assert.equal(out.ok, false);
    assert.ok(out.results.every((r) => r.state === 'not_checked' && /boom/.test(r.reason)));
    const broken = { ...fakeQueue(), enqueueScan: async () => { throw new Error('db down'); } };
    const out2 = await runEstateSweep({ sql: () => {}, queueStore: broken, resolveHead: head, now: DAY1 });
    assert.ok(out2.results.every((r) => /db down/.test(r.reason)));
  });
  it('rejects a head that is not a 40-hex sha', async () => {
    const out = await runEstateSweep({ sql: () => {}, queueStore: fakeQueue(), resolveHead: async () => ({ sha: 'main' }), now: DAY1 });
    assert.equal(out.ok, false);
  });
});

describe('estate sweep route and timer (source pins)', () => {
  const route = fs.readFileSync(path.join(ROOT, 'website/app/api/estate/sweep/route.ts'), 'utf8');
  it('answers 401 before touching the database, and never accepts an admin session', () => {
    assert.ok(route.indexOf('"unauthorised"') > 0 && route.indexOf('"unauthorised"') < route.indexOf('getDb()'));
    assert.match(route, /isAdmin: false/);
    assert.match(route, /status: 401/);
  });
  it('keeps no state in memory across requests', () => {
    assert.doesNotMatch(route, /^let \w+|new Map\(/m);
  });
  it('the CRON_SECRET gate itself rejects a missing and a wrong secret, and accepts the right one', () => {
    const { isAuthorisedTick } = require('../website/app/lib/scan-worker');
    assert.equal(isAuthorisedTick({ cronHeader: null, isAdmin: false, env: { CRON_SECRET: 's' } }), false);
    assert.equal(isAuthorisedTick({ cronHeader: 'x', isAdmin: false, env: { CRON_SECRET: 's' } }), false);
    assert.equal(isAuthorisedTick({ cronHeader: 's', isAdmin: false, env: { CRON_SECRET: 's' } }), true);
  });
  it('the timer is installed on both patterns, beside the watches timer', () => {
    for (const f of [
      'scripts/deploy/systemd/gatetest-estate-sweep.service', 'scripts/deploy/systemd/gatetest-estate-sweep.timer',
      'infra/systemd/gatetest-estate-sweep.service.d-10-own-box.conf', 'infra/systemd/gatetest-estate-sweep.service.d-20-harden.conf',
    ]) assert.ok(fs.existsSync(path.join(ROOT, f)), f);
    const svc = fs.readFileSync(path.join(ROOT, 'scripts/deploy/systemd/gatetest-estate-sweep.service'), 'utf8');
    assert.match(svc, /tick\.sh \/api\/estate\/sweep/);
    assert.match(fs.readFileSync(path.join(ROOT, 'scripts/new-box/bootstrap.sh'), 'utf8'), /for u in tick watches estate-sweep/);
  });
});
