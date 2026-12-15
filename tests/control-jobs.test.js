'use strict';

/** ADR-015 A06: the job store's contracts, the handler registry, the heartbeat interval. Real Postgres: tests/heavy/control-jobs-pg.test.js. */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadControl, WEB } = require('./control-harness');
const { declarations } = require('./helpers/control-live');
const { ROOT } = require('./control-harness');

const jobs = loadControl('app/lib/control/stores/jobs.ts');
const registry = loadControl('app/lib/control/jobs/registry.ts');
const hb = loadControl('app/lib/control/stores/heartbeats.ts');
const migrate = loadControl('app/lib/control/migrate.ts');

const flat = (strings) => strings.join('?').replace(/\s+/g, ' ');
function recorder(rowsFor = () => []) {
  const calls = [];
  const sql = (strings, ...values) => { calls.push({ text: flat(strings), values }); return Promise.resolve(rowsFor(flat(strings))); };
  return { sql, calls };
}

describe('the handler registry', () => {
  it('the registered kinds are exactly the per-owner declarations (tests/fixtures/control-live); every one has a handler and a test naming it', () => {
    const kinds = Object.keys(registry.allHandlers());
    const declared = declarations().jobs;
    assert.ok(kinds.includes('events_purge'), 'control: the built-in purge is registered');
    assert.deepEqual([...kinds].sort(), declared.map((j) => j.kind).sort(), 'a kind is live iff its owner declares it');
    for (const j of declared) {
      assert.equal(typeof registry.allHandlers()[j.kind], 'function', `${j.kind} has a handler`);
      assert.ok(j.test && fs.existsSync(path.join(ROOT, j.test)), `${j.kind}: test file ${j.test} exists`);
      assert.ok(fs.readFileSync(path.join(ROOT, j.test), 'utf8').includes(j.kind), `${j.kind} is named in ${j.test}`);
    }
  });

  it('has one empty-or-declared list per owner', () => {
    assert.deepEqual(Object.keys(registry.OWNERS).sort(), ['community', 'community-draft', 'launch', 'scans']);
    for (const o of Object.keys(registry.OWNERS)) assert.ok(fs.existsSync(path.join(WEB, 'app/lib/control/jobs', `${o}.ts`)));
  });

  it('an owner can add a kind without the registry changing; a kind listed twice throws', () => {
    const fn = async () => 1;
    const all = registry.allHandlers({ onboarding: { 'dispute.escalate': fn } });
    assert.equal(all['dispute.escalate'], fn);
    assert.throws(() => registry.allHandlers({ a: { x: fn }, b: { x: fn } }), /registered by b and by a/);
    assert.throws(() => registry.allHandlers({ a: { events_purge: fn } }), /built-in/);
  });
});

describe('enqueue', () => {
  it('refuses an unregistered kind before any statement runs (control: a registered kind is stored)', async () => {
    const r = recorder(() => [{ id: 5, fresh: true }]);
    const no = await jobs.enqueueJob(r.sql, { kind: 'nobody_handles_this', dedupeKey: 'k', actor: 'craig' });
    assert.equal(no.state, 'not_checked');
    assert.match(no.reason, /no handler registered/);
    assert.equal(r.calls.length, 0);
    const yes = await jobs.enqueueJob(r.sql, { kind: 'events_purge', dedupeKey: 'k', actor: 'system' });
    assert.deepEqual(yes.data, { id: 5, duplicate: false });
    assert.equal(r.calls.length, 1);
    assert.match(r.calls[0].text, /ON CONFLICT \(kind, dedupe_key\) DO NOTHING/);
    assert.match(r.calls[0].text, /INSERT INTO control_events/);
  });

  it('a repeat reads as a duplicate of the same job', async () => {
    const r = recorder(() => [{ id: 5, fresh: false }]);
    const again = await jobs.enqueueJob(r.sql, { kind: 'events_purge', dedupeKey: 'k', actor: 'system' });
    assert.deepEqual(again.data, { id: 5, duplicate: true });
  });
});

describe('claim and drain', () => {
  it('claims with a row lock that skips locked rows, one statement, lease and attempt bump', async () => {
    const r = recorder(() => [{ id: 3, kind: 'events_purge', attempts: 1, input: {}, actor: 'system' }]);
    const c = await jobs.claimJob(r.sql, { kinds: ['events_purge'], worker: 'w' });
    assert.equal(c.data.attempt, 1);
    assert.equal(r.calls.length, 1);
    assert.match(r.calls[0].text, /FOR UPDATE SKIP LOCKED/);
    assert.match(r.calls[0].text, /lease_until < NOW\(\)/);
    assert.match(r.calls[0].text, /attempts < max_attempts/);
  });

  it('with no handler registered nothing is claimed and no statement runs', async () => {
    const r = recorder();
    assert.equal((await jobs.claimJob(r.sql, { kinds: [], worker: 'w' })).state, 'empty');
    assert.equal(r.calls.length, 0);
  });

  it('a job whose kind has no handler is failed with that reason, never left waiting', async () => {
    const r = recorder(() => [{ id: 9 }]);
    const out = await jobs.failUnregistered(r.sql, ['events_purge']);
    assert.equal(out.data, 1);
    assert.match(r.calls[0].text, /state = 'failed'/);
    assert.match(r.calls[0].text, /no handler registered for job kind/);
    assert.match(r.calls[0].text, /NOT \(kind = ANY/);
  });

  it('a database failure is NOT CHECKED, not an empty drain', async () => {
    const sql = () => Promise.reject(new Error('connection refused'));
    const out = await jobs.runJobs(sql, undefined, { worker: 'w' });
    assert.equal(out.state, 'not_checked');
  });

  it('a handler that throws fails its attempt; a handler that returns completes it (token = attempt)', async () => {
    const seen = [];
    const sql = (strings, ...values) => {
      const t = flat(strings);
      seen.push(t);
      if (/FOR UPDATE SKIP LOCKED/.test(t)) return Promise.resolve(seen.filter((x) => /FOR UPDATE SKIP LOCKED/.test(x)).length <= 2 ? [{ id: seen.length, kind: 'boom', attempts: 2, input: {}, actor: 'a' }] : []);
      return Promise.resolve([{ id: 1, state: 'queued' }]);
    };
    let n = 0;
    const handlers = { boom: async () => { if (n++ === 0) throw new Error('first fails'); return { fine: true }; } };
    const out = await jobs.runJobs(sql, handlers, { worker: 'w', maxJobs: 5 });
    assert.deepEqual([out.data.ran, out.data.failed], [1, 1]);
    assert.ok(seen.some((t) => /SET state = 'done'/.test(t) && /attempts = \?::int/.test(t)));
    assert.ok(seen.some((t) => /last_error = \?/.test(t)));
  });
});

describe('heartbeat interval', () => {
  it('the worker and watches beats declare their period in detail.intervalSeconds', async () => {
    const written = [];
    const sql = (strings, ...values) => { written.push(values); return Promise.resolve([]); };
    const deps = { ensureMigrated: async () => ({ state: 'ok', applied: [] }) };
    await hb.beat(sql, 'worker_tick', 'ok', { ran: 1 }, deps);
    await hb.beat(sql, 'watches_tick', 'ok', {}, deps);
    await hb.beat(sql, 'medic', 'ok', {}, deps);
    assert.deepEqual(JSON.parse(written[0][3]), { ran: 1, intervalSeconds: 120 });
    assert.deepEqual(JSON.parse(written[1][3]), { intervalSeconds: 300 });
    assert.deepEqual(JSON.parse(written[2][3]), {}, 'a source with no timer of its own declares none');
  });

  it('read() exposes the declared interval as intervalSeconds', async () => {
    const sql = () => Promise.resolve([{ source: 'worker_tick', beat_at: new Date().toISOString(), state: 'ok', detail: { intervalSeconds: 120 } }]);
    const { sources } = await hb.read(sql, { ensureMigrated: async () => ({ state: 'ok', applied: [] }) });
    assert.equal(sources.worker_tick.intervalSeconds, 120);
    assert.equal(sources.watches_tick.intervalSeconds, undefined);
  });
});

describe('unified control_jobs migration', () => {
  const schemaDir = path.join(WEB, 'migrations', 'schema');
  const unified = fs.readdirSync(schemaDir).find((f) => /_control_schema_unified\.sql$/.test(f));
  const file = path.join(schemaDir, unified);
  it('is idempotent with the dedupe and claim indexes inside website/migrations/schema/', () => {
    assert.ok(unified, 'unified control schema migration exists');
    const body = fs.readFileSync(file, 'utf8');
    const parts = migrate.statementsOf(body).filter((s) => /control_jobs|control_events_at_idx/.test(s));
    assert.equal(parts.length, 4);
    for (const s of parts) assert.match(s, /IF NOT EXISTS/);
    assert.match(body, /UNIQUE INDEX IF NOT EXISTS control_jobs_dedupe_idx ON control_jobs \(kind, dedupe_key\)/);
    assert.match(body, /state IN \('queued', 'running', 'done', 'failed'\)/);
  });
});

describe('enqueue keys and handler timeouts', () => {
  it('the migration keeps dedupe_key NOT NULL with the unique index in every state (the hourly purge relies on it)', () => {
    const schemaDir = path.join(WEB, 'migrations', 'schema');
    const unified = fs.readdirSync(schemaDir).find((f) => /_control_schema_unified\.sql$/.test(f));
    const body = fs.readFileSync(path.join(schemaDir, unified), 'utf8');
    assert.match(body, /dedupe_key\s+TEXT\s+NOT NULL/);
    assert.match(body, /UNIQUE INDEX IF NOT EXISTS control_jobs_dedupe_idx ON control_jobs \(kind, dedupe_key\)\n/);
    assert.doesNotMatch(body, /dedupe_idx[^\n]*WHERE/);
  });

  it('a handler that outlives its timeout is no longer awaited and its job is failed with "timeout"', async () => {
    const seen = [];
    let claimed = 0;
    const sql = (strings) => {
      const t = flat(strings);
      seen.push(t);
      if (/FOR UPDATE SKIP LOCKED/.test(t)) return Promise.resolve(claimed++ === 0 ? [{ id: 4, kind: 'slow', attempts: 1, input: {}, actor: 'a' }] : []);
      return Promise.resolve([]);
    };
    const out = await jobs.runJobs(sql, { slow: () => new Promise(() => {}) }, { worker: 'w', handlerMs: 30 });
    assert.equal(out.data.timedOut, 1);
    assert.equal(out.data.ran, 0);
    assert.ok(!seen.some((t) => /SET state = 'done'/.test(t)));
    assert.ok(seen.some((t) => /SET state = CASE/.test(t)), 'failJob ran');
  });

  it('a database that fails while failing a job does not throw out of the drain', async () => {
    let n = 0;
    const sql = (strings) => {
      const t = flat(strings);
      if (/FOR UPDATE SKIP LOCKED/.test(t)) return Promise.resolve(n++ === 0 ? [{ id: 4, kind: 'x', attempts: 1, input: {}, actor: 'a' }] : []);
      if (/SET state = CASE/.test(t)) return Promise.reject(new Error('db gone'));
      return Promise.resolve([]);
    };
    const out = await jobs.runJobs(sql, { x: async () => { throw new Error('handler'); } }, { worker: 'w' });
    assert.equal(out.state, 'ok');
    assert.equal(out.data.failed, 1);
  });
});

describe('consoleSchemaState (ticks assert, they never migrate)', () => {
  const dir = path.join(WEB, 'migrations', 'schema');
  const { listMigrations } = require('../website/app/lib/migrate/runner');
  const all = listMigrations(dir);
  const ledger = (skip = 0) => all.slice(skip).map((m) => ({ version: m.version, name: m.name, checksum: m.checksum }));

  it('ok when schema_migrations holds every file; one SELECT, no lock, no DDL; cached once ok (control: not cached when not ok)', async () => {
    migrate.resetConsoleSchemaCache();
    const seen = [];
    const sql = (strings) => { seen.push(flat(strings)); return Promise.resolve(ledger()); };
    assert.deepEqual(await migrate.consoleSchemaState(sql, { dir }), { state: 'ok' });
    assert.deepEqual(seen, ['SELECT version, name, checksum FROM schema_migrations ORDER BY version']);
    await migrate.consoleSchemaState(sql, { dir });
    assert.equal(seen.length, 1, 'cached after ok');
    migrate.resetConsoleSchemaCache();
    let n = 0;
    const behind = () => { n++; return Promise.resolve(ledger(1)); };
    await migrate.consoleSchemaState(behind, { dir });
    await migrate.consoleSchemaState(behind, { dir });
    assert.equal(n, 2, 'not_checked is asked again');
  });

  it('pending, changed, missing ledger, unreadable and a hang are each not_checked with their reason', async () => {
    migrate.resetConsoleSchemaCache();
    const pending = await migrate.consoleSchemaState(() => Promise.resolve(ledger(2)), { dir });
    assert.match(pending.reason, /^2 pending \(first 0001_/);
    const changed = await migrate.consoleSchemaState(() => Promise.resolve([{ version: all[0].version, name: all[0].name, checksum: 'x' }]), { dir });
    assert.equal(changed.reason, `${all[0].file} changed`);
    const missing = await migrate.consoleSchemaState(() => Promise.reject(new Error('relation "schema_migrations" does not exist')), { dir });
    assert.equal(missing.reason, 'ledger missing');
    assert.equal((await migrate.consoleSchemaState(() => Promise.reject(new Error('refused')), { dir })).reason, 'ledger unreadable');
    const t0 = Date.now();
    assert.equal((await migrate.consoleSchemaState(() => new Promise(() => {}), { dir, timeoutMs: 50 })).state, 'not_checked');
    assert.ok(Date.now() - t0 < 1000);
  });
});

describe('the worker tick with the console behind', () => {
  const { loadTsRoute } = require('./helpers/load-ts-route');
  const nextServer = { NextResponse: { json: (body, init) => new Response(JSON.stringify(body), { status: (init && init.status) || 200, headers: { 'content-type': 'application/json' } }) } };
  const queue = (claimed) => ({
    ensureScanQueueTable: async () => {},
    reclaimStuck: async () => ({ requeued: 0, deadLettered: [] }),
    claimNextJob: async () => { claimed.n++; return null; },
    withQueueEvents: (q) => { claimed.withEvents = true; return q; },
  });
  function load(over = {}, claimed = { n: 0 }) {
    const mocks = {
      'next/server': nextServer,
      '@/app/lib/db': { getDb: () => (() => Promise.resolve([])) },
      '@/app/lib/admin-auth-origin': { isAdminRequestSameOriginAsync: async () => true },
      '@/app/lib/scan-executor': { runScan: async () => { throw new Error('no scan expected'); } },
      '@/app/lib/gluecron-callback': { sendGluecronCallback: async () => {} },
      '@/app/lib/github-callback': { sendGithubCallback: async () => {}, buildMarkdownComment: () => '' },
      '@/app/lib/admin-platforms': { getAdminOrgs: async () => [] },
      '@/app/lib/gluecron-client': { postStatus: async () => {}, upsertPrComment: async () => ({}), gluecronWebBase: () => '', describeCommentUpsert: () => '', PR_COMMENT_MARKER: '' },
      '@/app/lib/gate-verdict': { computeGateVerdict: () => ({}) },
      '@/app/lib/site-url': { siteUrl: () => 'https://site.test' },
      '@/app/lib/control/stores/heartbeats': { beat: async () => ({ state: 'ok' }) },
      '@/app/lib/control/migrate': { consoleSchemaState: async () => ({ state: 'ok' }) },
      '@/app/lib/scan-telemetry-store': { recordScanBatch: async () => ({ ok: true }) },
      '@/app/lib/control/stores/module-stats': { record: async () => ({ state: 'ok' }) },
      '@/app/lib/control/stores/jobs': { enqueueJob: async () => ({ state: 'ok' }), purgeKey: () => 'h', EVENTS_PURGE_KIND: 'events_purge', runJobs: async () => ({ state: 'ok', data: {} }) },
      '@/app/lib/scan-queue-store': queue(claimed),
      ...over,
    };
    return { route: loadTsRoute('app/api/scan/worker/tick/route.ts', mocks), claimed };
  }
  const req = () => ({ headers: new Headers({ authorization: 'Bearer x' }), url: 'https://site.test/api/scan/worker/tick' });

  it('neither tick route can call the migration runner (they import only the read-only check)', () => {
    for (const f of ['app/api/scan/worker/tick/route.ts', 'app/api/watches/tick/route.ts']) {
      assert.doesNotMatch(fs.readFileSync(path.join(WEB, f), 'utf8'), /import \{[^}]*ensureMigrated[^}]*\}|ensureMigrated\(sql|ensureLedger/, f);
    }
  });

  it('console behind: scans are still claimed and run, nothing console-side runs, the response says so', async () => {
    let drained = 0;
    const { route, claimed } = load({
      '@/app/lib/control/stores/heartbeats': { beat: async () => ({ state: 'not_checked', reason: 'behind' }) },
      '@/app/lib/control/migrate': { consoleSchemaState: async () => ({ state: 'not_checked', reason: '3 pending (first 0034_control_jobs.sql)' }) },
      '@/app/lib/control/stores/jobs': { enqueueJob: async () => { drained++; }, purgeKey: () => 'h', EVENTS_PURGE_KIND: 'events_purge', runJobs: async () => { drained++; } },
    });
    const body = await (await route.POST(req())).json();
    assert.equal(body.ok, true);
    assert.equal(claimed.n >= 1, true, 'the queue was claimed');
    assert.equal(claimed.withEvents, undefined, 'no event emission');
    assert.equal(drained, 0, 'no job work');
    assert.equal(body.console.state, 'not_checked');
    assert.match(body.console.reason, /pending/);
    assert.equal(body.events.state, 'not_checked');
    assert.equal(body.jobs.state, 'not_checked');
  });

  it('CONTROL: console ok turns events and the drain on', async () => {
    let drained = 0;
    const { route, claimed } = load({ '@/app/lib/control/stores/jobs': { enqueueJob: async () => { drained++; }, purgeKey: () => 'h', EVENTS_PURGE_KIND: 'events_purge', runJobs: async () => { drained++; return { state: 'ok', data: {} }; } } });
    const body = await (await route.POST(req())).json();
    assert.equal(body.console.state, 'ok');
    assert.equal(claimed.withEvents, true);
    assert.equal(drained, 2);
  });

  it('a job drain that throws does not change the tick\'s scan result', async () => {
    const { route } = load({ '@/app/lib/control/stores/jobs': { enqueueJob: async () => ({ state: 'ok' }), purgeKey: () => 'h', EVENTS_PURGE_KIND: 'events_purge', runJobs: async () => { throw new Error('handler exploded'); } } });
    const res = await route.POST(req());
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.jobs.state, 'not_checked');
    assert.equal(body.jobs.reason, "job drain failed");
    assert.doesNotMatch(body.jobs.reason, /handler exploded/);
  });
});
