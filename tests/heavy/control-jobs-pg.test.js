// =============================================================================
// CONTROL JOBS AND QUEUE EVENTS ON A REAL POSTGRES (ADR-015 A06, GT-F.169)
// =============================================================================
// The unit tests assert statement text through a fake. This file runs the real
// statements against a throwaway PostgreSQL (tests/helpers/pg-local.js; each
// sql call is its own psql session, so concurrent calls are concurrent
// connections, with untyped parameters like the Neon driver):
//   - two concurrent claims never both get one job (repeated 8 times)
//   - a lease that lapsed is reclaimed by the next claim; a live lease is not
//   - attempts are capped: the exhausted job is failed with its reason
//   - a worker that lost its lease cannot overwrite the newer run (stale write)
//   - a queued job whose kind has no handler is failed with that reason
//   - N concurrent enqueues with one key make one job; the key stays taken after the job is done
//   - a handler that overruns is failed with "timeout"
//   (the queue-event isolation proof is tests/heavy/queue-events-isolation-pg.test.js)
//   - events older than 7 days are purged, newer ones kept
// No PostgreSQL 16+: the suite says NOT CHECKED; GATETEST_REQUIRE_PG=1 makes that a failure.
// =============================================================================

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { startLocalPg } = require('../helpers/pg-local');
const { loadControl, WEB } = require('../control-harness');
const store = require('../../website/app/lib/scan-queue-store.js');
const { runMigrations } = require('../../website/app/lib/migrate/runner');
const { fromUrl } = require('../../website/app/lib/migrate/adapter');
const gate = require('../../website/app/lib/migrate/require-schema');

const pg = startLocalPg();
const skip = pg.available ? false : `not checked: ${pg.reason}`;
if (skip) process.stdout.write(`# control-jobs-pg: ${skip}\n`);
const required = process.env.GATETEST_REQUIRE_PG === '1';
const suite = !skip
  ? describe
  : (name) => (required
    ? it(name, () => { assert.fail(`GATETEST_REQUIRE_PG=1 but ${skip}`); })
    : it(name, { skip }, () => {}));

/** The Neon calling convention over pg-local, for the console migration runner (no real transaction: in order). */
function neonLike() {
  const lazy = (strings, values) => ({ exec: () => pg.sql(strings, ...values), then: (a, b) => pg.sql(strings, ...values).then(a, b) });
  const sql = (strings, ...values) => lazy(strings, values);
  sql.query = (text) => lazy(Object.assign([text], { raw: [text] }), []);
  sql.transaction = async (list) => { const out = []; for (const q of list) out.push(await q.exec()); return out; };
  return sql;
}

suite('control jobs and queue events on a real PostgreSQL', () => {
  const { sql } = pg;
  const jobs = loadControl('app/lib/control/stores/jobs.ts');
  const events = loadControl('app/lib/control/events.ts');
  const migrate = loadControl('app/lib/control/migrate.ts');
  const SHA = 'b'.repeat(40);

  after(() => { gate.useAdapterForTests(null); pg.stop(); });
  before(async () => {
    const m = await migrate.ensureMigrated(neonLike(), { dir: path.join(WEB, 'migrations') });
    assert.equal(m.state, 'ok', m.reason);
    assert.ok(m.applied.some((f) => /_control_schema_unified\.sql$/.test(f)), JSON.stringify(m.applied));
    assert.equal((await runMigrations(fromUrl(pg.url), path.join(WEB, 'migrations', 'schema'))).status, 'current');
    gate.useAdapterForTests(fromUrl(pg.url));
    await store.ensureScanQueueTable(sql, { concurrency: 2 });
  });

  const enq = async (key, over = {}) => {
    const r = await jobs.enqueueJob(sql, { kind: 'events_purge', dedupeKey: key, actor: 'craig', ...over });
    assert.equal(r.state, 'ok', r.reason);
    return r.data.id;
  };
  const claim = (worker, leaseSeconds = 60) => jobs.claimJob(sql, { kinds: ['events_purge'], worker, leaseSeconds });
  const row = async (id) => (await sql`SELECT state, attempts, last_error, lease_until FROM control_jobs WHERE id = ${id}`)[0];
  const expire = (id) => sql`UPDATE control_jobs SET lease_until = NOW() - interval '1 second' WHERE id = ${id}`;
  const drainAll = async () => { for (;;) { const c = await claim('drain'); if (c.state !== 'ok') return; await jobs.completeJob(sql, c.data.id, c.data.attempt, {}); } };

  it('enqueue is idempotent on (kind, dedupe key) and writes its outbox row', async () => {
    const a = await enq('idem');
    const again = await jobs.enqueueJob(sql, { kind: 'events_purge', dedupeKey: 'idem', actor: 'craig' });
    assert.deepEqual(again.data, { id: a, duplicate: true });
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM control_jobs WHERE dedupe_key = 'idem'`)[0].n, 1);
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM control_events WHERE kind = 'job.queued'`)[0].n >= 1, true);
    await drainAll();
  });

  it('two concurrent claims never both get one job (8 rounds); CONTROL: two jobs, two claims, both succeed', async () => {
    for (let i = 0; i < 8; i += 1) {
      const id = await enq(`race-${i}`);
      const [a, b] = await Promise.all([claim('w-a'), claim('w-b')]);
      const won = [a, b].filter((r) => r.state === 'ok');
      assert.equal(won.length, 1, `round ${i}: exactly one winner`);
      assert.equal(won[0].data.id, id);
      assert.equal((await row(id)).attempts, 1);
      await jobs.completeJob(sql, id, 1, {});
    }
    const x = await enq('two-x');
    const y = await enq('two-y');
    const [a, b] = await Promise.all([claim('w-a'), claim('w-b')]);
    assert.deepEqual([a.state, b.state], ['ok', 'ok']);
    assert.deepEqual([a.data.id, b.data.id].sort(), [x, y].sort());
    await drainAll();
  });

  it('a live lease is not reclaimed; a lapsed one is, with the next attempt number', async () => {
    const id = await enq('lease');
    const first = await claim('w-a');
    assert.equal(first.data.attempt, 1);
    assert.equal((await claim('w-b')).state, 'empty', 'CONTROL: a live lease is not taken');
    await expire(id);
    const view = await jobs.getJob(sql, id);
    assert.equal(view.data.state, 'stale', 'readable as stale');
    const second = await claim('w-b');
    assert.equal(second.state, 'ok');
    assert.equal(second.data.attempt, 2);
    const late = await jobs.completeJob(sql, id, 1, { from: 'old worker' });
    assert.deepEqual(late, { updated: false, stale: true }, 'the worker that lost its lease writes nothing');
    assert.equal((await row(id)).state, 'running');
    assert.equal((await jobs.completeJob(sql, id, 2, { ok: 1 })).updated, true);
    assert.equal((await jobs.getJob(sql, id)).data.state, 'done');
  });

  it('attempts are capped: after max_attempts the job is failed with its reason, never claimed again', async () => {
    const id = await enq('cap', { maxAttempts: 2 });
    for (let n = 1; n <= 2; n += 1) {
      const c = await claim('w');
      assert.equal(c.data.attempt, n);
      await expire(id);
    }
    assert.equal((await claim('w')).state, 'empty', 'no third attempt');
    assert.equal((await jobs.failExhausted(sql)).data, 1);
    const r = await row(id);
    assert.equal(r.state, 'failed');
    assert.match(r.last_error, /lease expired after 2 attempts/);
    assert.equal((await jobs.failExhausted(sql)).data, 0, 'CONTROL: nothing left to fail');
  });

  it('a failed attempt requeues with a delay while attempts remain, then ends failed', async () => {
    const id = await enq('retry', { maxAttempts: 2 });
    const c1 = await claim('w');
    assert.deepEqual(await jobs.failJob(sql, id, c1.data.attempt, new Error('first')), { updated: true, stale: false, final: false });
    assert.equal((await claim('w')).state, 'empty', 'backoff: not due yet');
    await sql`UPDATE control_jobs SET run_after = NOW() WHERE id = ${id}`;
    const c2 = await claim('w');
    assert.equal(c2.data.attempt, 2);
    assert.equal((await jobs.failJob(sql, id, 2, new Error('second'))).final, true);
    assert.equal((await row(id)).state, 'failed');
  });

  it('a queued job whose kind has no handler is failed with that reason by the drain', async () => {
    const [{ id }] = await sql`INSERT INTO control_jobs (kind, dedupe_key, actor) VALUES ('ghost_kind', 'g', 'craig') RETURNING id`;
    const out = await jobs.runJobs(sql, undefined, { worker: 'w' });
    assert.equal(out.state, 'ok');
    assert.equal(out.data.unhandled, 1);
    const r = await row(id);
    assert.equal(r.state, 'failed');
    assert.match(r.last_error, /no handler registered for job kind ghost_kind/);
  });

  it('N concurrent enqueues with one key produce one job (the rest read as duplicates); a new key is a new job', async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () => jobs.enqueueJob(sql, { kind: 'events_purge', dedupeKey: 'burst', actor: 'craig' })));
    assert.ok(results.every((r) => r.state === 'ok'), 'a conflict is "already queued", not an error');
    assert.equal(new Set(results.map((r) => r.data.id)).size, 1);
    assert.equal(results.filter((r) => !r.data.duplicate).length, 1);
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM control_jobs WHERE dedupe_key = 'burst'`)[0].n, 1);
    const other = await jobs.enqueueJob(sql, { kind: 'events_purge', dedupeKey: 'burst-2', actor: 'craig' });
    assert.equal(other.data.duplicate, false);
    await drainAll();
  });

  it('the key stays taken after the job is done (the hourly purge runs once an hour, not on every tick)', async () => {
    const key = jobs.purgeKey();
    const first = await jobs.enqueueJob(sql, { kind: 'events_purge', dedupeKey: key, actor: 'system' });
    const out = await jobs.runJobs(sql, undefined, { worker: 'w' });
    assert.equal(out.data.ran >= 1, true);
    assert.equal((await jobs.getJob(sql, first.data.id)).data.state, 'done');
    const again = await jobs.enqueueJob(sql, { kind: 'events_purge', dedupeKey: key, actor: 'system' });
    assert.deepEqual(again.data, { id: first.data.id, duplicate: true });
  });

  it('a handler that overruns its timeout is failed with "timeout" and does not hold the drain', async () => {
    const id = await enq('slow-handler', { maxAttempts: 1 });
    const out = await jobs.runJobs(sql, { events_purge: () => new Promise(() => {}) }, { worker: 'w', handlerMs: 50 });
    assert.equal(out.data.timedOut, 1);
    const r = (await sql`SELECT state, last_error FROM control_jobs WHERE id = ${id}`)[0];
    assert.equal(r.state, 'failed');
    assert.equal(r.last_error, 'timeout');
  });

  it('consoleSchemaState on a real pg Pool client: current is ok and then served from the cache; pending and changed name the file', async () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const { createSql, closePools } = require('../../website/app/lib/db-driver.js');
    const real = createSql(pg.url);
    let statements = 0;
    const counted = (strings, ...v) => { statements += 1; return real(strings, ...v); };
    const dir = path.join(WEB, 'migrations', 'schema');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'console-schema-'));
    try {
      migrate.resetConsoleSchemaCache();
      assert.deepEqual(await migrate.consoleSchemaState(counted, { dir }), { state: 'ok' });
      assert.equal(statements, 1);
      assert.deepEqual(await migrate.consoleSchemaState(counted, { dir }), { state: 'ok' });
      assert.equal(statements, 1, 'a second call after ok runs zero statements');

      // A build with one file the ledger has not seen (contiguous next version).
      const shipped = fs.readdirSync(dir).filter((x) => x.endsWith('.sql')).sort();
      for (const f of shipped) fs.copyFileSync(path.join(dir, f), path.join(tmp, f));
      const nextFile = `${String(shipped.length + 1).padStart(4, '0')}_zz_probe.sql`;
      const lastFile = shipped[shipped.length - 1];
      fs.writeFileSync(path.join(tmp, nextFile), 'SELECT 1');
      migrate.resetConsoleSchemaCache();
      const pending = await migrate.consoleSchemaState(counted, { dir: tmp });
      assert.deepEqual(pending, { state: 'not_checked', reason: `1 pending (first ${nextFile})` });

      // A build whose applied file differs from what was applied.
      fs.rmSync(path.join(tmp, nextFile));
      fs.appendFileSync(path.join(tmp, lastFile), '\n-- edited after apply\n');
      migrate.resetConsoleSchemaCache();
      assert.deepEqual(await migrate.consoleSchemaState(counted, { dir: tmp }), { state: 'not_checked', reason: `${lastFile} changed` });
      assert.equal((await migrate.consoleSchemaState(counted, { dir })).state, 'ok', 'control: the real directory is still current');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      migrate.resetConsoleSchemaCache();
      await closePools();
    }
  });

  it('events older than 7 days are purged; newer ones stay', async () => {
    await sql`INSERT INTO control_events (at, kind, actor) VALUES (NOW() - interval '8 days', 'old.one', 'x'), (NOW() - interval '6 days', 'recent.one', 'x')`;
    const out = await events.purgeOlderThan(sql);
    assert.equal(out.state, 'ok');
    assert.ok(out.data >= 1);
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM control_events WHERE kind = 'old.one'`)[0].n, 0);
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM control_events WHERE kind = 'recent.one'`)[0].n, 1);
  });

  it('community_poll (GT-C.37) enqueues via jobs/registry, runs idempotently, and preserves triage state on real PostgreSQL', async () => {
    const community = loadControl('app/lib/control/jobs/community.ts');
    const hn = require('../../website/app/lib/community/sources/hn.js');
    await sql`TRUNCATE community_drafts, community_mentions, community_queries, community_collector_state RESTART IDENTITY CASCADE`;
    await sql`INSERT INTO community_queries (source, kind, query, purpose, enabled) VALUES ('hn','search','gatetest','mention',TRUE),('hn','thread-watch','42900000','mention',TRUE)`;
    const enq = await jobs.enqueueJob(sql, { kind: 'community_poll', dedupeKey: 'hn:2026-12-12T00:00', actor: 'timer', input: { source: 'hn' } });
    assert.deepEqual([enq.state, enq.data.duplicate], ['ok', false]);
    const hits = [
      { objectID: '910001', author: 'alice', story_id: 42900000, parent_id: 42900000, comment_text: '<p>GateTest review</p>', story_title: 'Show HN: GateTest', created_at: '2026-12-10T14:00:00.000Z', created_at_i: 1796911200, points: 11, _tags: ['comment', 'story_42900000'] },
      { objectID: '910002', author: 'bob', story_id: 42900000, parent_id: 910001, comment_text: '<p>Reply without product name</p>', story_title: 'Show HN', created_at: '2026-12-10T14:01:00.000Z', created_at_i: 1796911260, points: null, _tags: ['comment', 'story_42900000'] },
    ];
    const stubSource = {
      name: hn.name, hosts: hn.hosts,
      fetchSince: (spec, cursor, opts = {}) => hn.fetchSince(spec, cursor, {
        ...opts,
        fetch: async (rawUrl) => {
          const u = new URL(rawUrl); const q = (u.searchParams.get('query') || '').toLowerCase();
          const matched = u.searchParams.get('tags') === 'story_42900000' ? hits : hits.filter((h) => `${h.comment_text} ${h.story_title}`.toLowerCase().includes(q));
          return { ok: true, status: 200, json: async () => ({ hits: matched, nbHits: matched.length, page: 0, nbPages: 1 }) };
        },
      }),
    };
    const drained = await jobs.runJobs(sql, { community_poll: (_j, ctx) => community.runCommunityPoll(ctx.sql, { sources: { hn: stubSource }, sleep: async () => {} }) }, { worker: 'w-community' });
    assert.deepEqual([drained.state, drained.data.ran], ['ok', 1]);
    const jobView = await jobs.getJob(sql, enq.data.id);
    const res = typeof jobView.data.result === 'string' ? JSON.parse(jobView.data.result) : jobView.data.result;
    assert.deepEqual([jobView.data.state, res.state, res.inserted], ['done', 'ok', 2]);
    await sql`UPDATE community_mentions SET state = 'replied', state_by = 'craig', replied_url = 'https://news.ycombinator.com/item?id=999999' WHERE item_id = '910001'`;
    await sql`INSERT INTO community_queries (source, kind, query, purpose, enabled) VALUES ('hn','search','gatetest','threat-intel',TRUE)`;
    assert.equal((await community.runCommunityPoll(sql, { sources: { hn: stubSource }, sleep: async () => {} })).state, 'ok');
    const r = (await sql`SELECT state, state_by, replied_url, purposes FROM community_mentions WHERE item_id = '910001'`)[0];
    assert.deepEqual([r.state, r.state_by, r.replied_url], ['replied', 'craig', 'https://news.ycombinator.com/item?id=999999']);
    assert.match(String(r.purposes), /mention.*threat-intel/);
  });
});
