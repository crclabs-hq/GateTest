'use strict';

// Tick / worker / fleet wiring: a failing persistence write never changes the
// caller's outcome and is reported as persistence: not_checked.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { loadTsRoute } = require('./helpers/load-ts-route');
const { makeDb, loadStore, okMigrated } = require('./control-stores-fakedb');
const { runWorkerTick } = require('../website/app/lib/scan-worker');

const nextServer = {
  NextResponse: { json: (body, init) => new Response(JSON.stringify(body), { status: (init && init.status) || 200, headers: { 'content-type': 'application/json' } }) },
};
// beat(sql, source, state, detail, deps) / record(sql, scanId, modules, deps)
const heartbeatsMock = () => { const r = loadStore('heartbeats'); return { beat: (sql, s, st, d) => r.beat(sql, s, st, d, { ensureMigrated: okMigrated }) }; };
const moduleStatsMock = () => { const r = loadStore('module-stats'); return { record: (sql, id, m) => r.record(sql, id, m, { ensureMigrated: okMigrated }) }; };

function idleQueue() {
  return {
    ensureScanQueueTable: async () => {},
    reclaimStuck: async () => ({ requeued: 0, deadLettered: [] }),
    claimNextJob: async () => null,
  };
}

function loadWorkerTick(sql) {
  return loadTsRoute('app/api/scan/worker/tick/route.ts', {
    'next/server': nextServer,
    '@/app/lib/db': { getDb: () => sql },
    '@/app/lib/admin-auth-origin': { isAdminRequestSameOriginAsync: async () => true },
    '@/app/lib/scan-executor': { runScan: async () => { throw new Error('no scan expected'); } },
    '@/app/lib/gluecron-callback': { sendGluecronCallback: async () => {} },
    '@/app/lib/github-callback': { sendGithubCallback: async () => {}, buildMarkdownComment: () => '' },
    '@/app/lib/admin-platforms': { getAdminOrgs: async () => [] },
    '@/app/lib/gluecron-client': { postStatus: async () => {}, upsertPrComment: async () => ({}), gluecronWebBase: () => '', describeCommentUpsert: () => '', PR_COMMENT_MARKER: '' },
    '@/app/lib/gate-verdict': { computeGateVerdict: () => ({}) },
    '@/app/lib/site-url': { siteUrl: () => 'https://site.test' },
    '@/app/lib/control/stores/heartbeats': heartbeatsMock(),
    '@/app/lib/control/migrate': { consoleSchemaState: async () => ({ state: 'ok' }) },
    '@/app/lib/control/stores/jobs': { enqueueJob: async () => ({ state: 'ok' }), purgeKey: () => 'h', EVENTS_PURGE_KIND: 'events_purge', runJobs: async () => ({ state: 'ok', data: { ran: 0, failed: 0, reaped: 0, unhandled: 0, timedOut: 0 } }) },
    '@/app/lib/scan-telemetry-store': { recordScanBatch: async () => ({ ok: true }) },
    '@/app/lib/control/stores/module-stats': moduleStatsMock(),
    '@/app/lib/scan-queue-store': { ...idleQueue(), withQueueEvents: (q) => q },
  });
}

const tickReq = () => ({ headers: new Headers({ authorization: 'Bearer x' }), url: 'https://site.test/api/scan/worker/tick' });

describe('worker tick heartbeat', () => {
  it('beats worker_tick and reports persistence ok', async () => {
    const { sql, t } = makeDb();
    const res = await loadWorkerTick(sql).POST(tickReq());
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.ok, true);
    assert.deepEqual(body.persistence, { state: 'ok' });
    assert.ok(t.heartbeats.has('worker_tick'));
  });

  it('control: DB down for the heartbeat, the tick still succeeds and carries the note', async () => {
    const { sql } = makeDb({ down: true });
    const res = await loadWorkerTick(sql).POST(tickReq());
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.persistence.state, 'not_checked');
  });
});

describe('scan worker records module stats', () => {
  const job = { id: 7, event_id: 'evt-7', repository: 'a/b', sha: 'a'.repeat(40), ref: 'refs/heads/main', attempts: 1, host: 'gluecron' };
  const queue = () => ({
    ...idleQueue(),
    claimNextJob: async () => job,
    markDone: async () => ({}),
    markFailed: async () => ({}),
  });
  const scan = async () => ({ status: 'complete', modules: [{ name: 'lint', status: 'failed', checks: 1, issues: 2, duration: 40 }], totalModules: 1, completedModules: 1, totalIssues: 2, totalFixed: 0, duration: 50 });

  it('writes one row per module and reports persistence', async () => {
    const { sql, t } = makeDb();
    const ms = moduleStatsMock();
    const out = await runWorkerTick({ sql, queueStore: queue(), runScan: scan, sendCallback: async () => {}, recordModuleStats: (id, m) => ms.record(sql, id, m) });
    assert.equal(out.ok, true);
    assert.deepEqual(out.persistence, { state: 'ok' });
    assert.deepEqual(t.stats.map((s) => [s.scan_id, s.module, s.duration_ms, s.findings]), [['evt-7', 'lint', 40, 2]]);
  });

  it('control: a throwing recorder or a down DB never fails the scan', async () => {
    const boom = await runWorkerTick({ sql: () => [], queueStore: queue(), runScan: scan, sendCallback: async () => {}, recordModuleStats: async () => { throw new Error('x'); } });
    assert.equal(boom.ok, true);
    assert.equal(boom.persistence.state, 'not_checked');
    const down = makeDb({ down: true });
    const ms = moduleStatsMock();
    const out = await runWorkerTick({ sql: down.sql, queueStore: queue(), runScan: scan, sendCallback: async () => {}, recordModuleStats: (id, m) => ms.record(down.sql, id, m) });
    assert.equal(out.ok, true);
    assert.equal(out.persistence.state, 'not_checked');
  });

  it('control: without a recorder the tick result is unchanged (no persistence key)', async () => {
    const out = await runWorkerTick({ sql: () => [], queueStore: queue(), runScan: scan, sendCallback: async () => {} });
    assert.deepEqual(out, { ok: true, ran: 7, reclaimed: 0, claimed: true });
  });
});

// The stores' DEFAULT guard (no injected check) is the real read-only ledger check (ADR-015 section 8.4).
describe('stores with the default guard: ledger behind writes nothing, ledger current writes', () => {
  const path = require('node:path');
  const core = require('../website/app/lib/control/migrate-core');
  const { WEB } = require('./helpers/load-ts-route');
  const files = core.listFiles(path.join(WEB, 'migrations', 'schema')).files;
  const run = { source: 'fleet', platform: 'github', repo: 'o/r', state: 'ok', complete: true };

  /** The fake database plus a schema_migrations ledger holding `rows`; counts every statement it was sent. */
  function withLedger(rows) {
    const { sql, t } = makeDb();
    const seen = [];
    const wrapped = async (strings, ...v) => {
      const q = strings.join('?').replace(/\s+/g, ' ');
      seen.push(q);
      if (/FROM schema_migrations/.test(q)) return rows;
      return sql(strings, ...v);
    };
    return { sql: wrapped, t, seen };
  }
  const full = files.map((f) => ({ version: f.version, name: f.baseName, checksum: f.sha }));

  it('behind (nothing applied): estate and self-scan answer not_checked with the reason and run no statement but the ledger read', async () => {
    core.resetCache();
    const { sql, t, seen } = withLedger([]);
    const estate = loadStore('estate');
    const r = await estate.recordRun(sql, run);
    assert.equal(r.persistence.state, 'not_checked');
    assert.match(r.persistence.reason, /^\d+ pending \(first 0001_baseline\.sql\)$/);
    assert.equal(t.runs.length, 0);
    assert.deepEqual([...new Set(seen)], ['SELECT version, name, checksum FROM schema_migrations ORDER BY version']);
    const heartbeats = loadStore('heartbeats');
    assert.equal((await heartbeats.beat(sql, 'worker_tick', 'ok', {})).state, 'not_checked');
    assert.equal(t.heartbeats.size, 0);
  });

  it('a changed applied file is not_checked and names it', async () => {
    core.resetCache();
    const { sql } = withLedger(full.map((x, i) => (i === 0 ? { ...x, checksum: 'e'.repeat(64) } : x)));
    const r = await loadStore('estate').recordRun(sql, run);
    assert.deepEqual(r.persistence, { state: 'not_checked', reason: `${files[0].name} changed` });
  });

  it('CONTROL: current: the estate and self-scan stores (no tick wires them) write', async () => {
    core.resetCache();
    const { sql, t } = withLedger(full);
    const r = await loadStore('estate').recordRun(sql, run);
    assert.deepEqual(r.persistence, { state: 'ok' });
    assert.equal(t.runs.length, 1);
    const hb = await loadStore('heartbeats').beat(sql, 'worker_tick', 'ok', { n: 1 });
    assert.deepEqual(hb, { state: 'ok' });
    assert.ok(t.heartbeats.has('worker_tick'));
    core.resetCache();
  });
});
