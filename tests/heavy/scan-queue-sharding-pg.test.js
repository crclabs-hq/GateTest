'use strict';

// GT-S.23: Real PG16 proof for migration 0018 (scan_queue.shard_key), indexed SKIP LOCKED
// claimNextJobInShards, and opt-in worker shard scoping. Reports NOT CHECKED if PG16 is absent.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startLocalPg } = require('../helpers/pg-local');
const { loadControl } = require('../control-harness');
const { runMigrations, parseBlocks } = require('../../website/app/lib/migrate/runner');
const { fromUrl } = require('../../website/app/lib/migrate/adapter');
const { createSql, closePools } = require('../../website/app/lib/db-driver');
const gate = require('../../website/app/lib/migrate/require-schema');
const store = require('../../website/app/lib/scan-queue-store');
const fairness = require('../../website/app/lib/scan-queue-fairness');
const { runWorkerTick } = require('../../website/app/lib/scan-worker');

const SCHEMA_DIR = path.join(__dirname, '..', '..', 'website', 'migrations', 'schema');
const MIGRATION_0018 = '0018_scan_queue_shard_key.sql';
const pg = startLocalPg();
const skip = pg.available ? false : `not checked: ${pg.reason}`;
const pgSuite = !skip
  ? describe
  : (name) => (process.env.GATETEST_REQUIRE_PG === '1' ? it(name, () => assert.fail(`GATETEST_REQUIRE_PG=1 but ${skip}`)) : it(name, { skip }, () => {}));

describe('GT-S.23 config parsing, fail-closed wrapper, and tick route guard', () => {
  it('parseWorkerShardsConfig & resolveQueueShardCount accept valid inputs and fail closed on malformed', () => {
    assert.deepEqual(fairness.parseWorkerShardsConfig({}), { configured: false, ok: true, assignedShards: null });
    assert.deepEqual(fairness.parseWorkerShardsConfig({ GATETEST_WORKER_SHARDS: ' 0, 1, 2, 1, 1023 ' }), { configured: true, ok: true, assignedShards: [0, 1, 2, 1023] });
    for (const bad of ['abc', '-1', '0,,2', '1.5', '1024', '32768', ',0', '0,', Array.from({ length: 1025 }, (_, i) => i).join(',')]) {
      const r = fairness.parseWorkerShardsConfig({ GATETEST_WORKER_SHARDS: bad });
      assert.equal(r.configured, true);
      assert.equal(r.ok, false);
      assert.equal(r.assignedShards, null);
    }
    assert.deepEqual(fairness.resolveQueueShardCount({ env: {} }), { configured: false, ok: true, shardCount: null });
    assert.deepEqual(fairness.resolveQueueShardCount({ env: { GATETEST_SCAN_QUEUE_SHARD_COUNT: '8' } }), { configured: true, ok: true, shardCount: 8 });
    assert.deepEqual(fairness.resolveQueueShardCount({ env: { GATETEST_SCAN_QUEUE_SHARD_COUNT: '1024' } }), { configured: true, ok: true, shardCount: 1024 });
    assert.deepEqual(fairness.resolveQueueShardCount({ shardCount: 1024 }), { configured: true, ok: true, shardCount: 1024 });
    assert.deepEqual(fairness.resolveQueueShardCount({ shardCount: 4, env: { GATETEST_SCAN_QUEUE_SHARD_COUNT: 'bad' } }), { configured: true, ok: true, shardCount: 4 });
    for (const bad of ['0', '-2', '1.5', 'abc', '1025', '32768']) {
      const r = fairness.resolveQueueShardCount({ env: { GATETEST_SCAN_QUEUE_SHARD_COUNT: bad } });
      assert.equal(r.configured, true);
      assert.equal(r.ok, false);
      assert.equal(r.shardCount, null);
    }
    assert.equal(fairness.resolveQueueShardCount({ shardCount: 1025 }).ok, false);
  });

  it('withShardScopedClaim fails closed on invalid shards and NEVER falls back to unscoped claim', async () => {
    let unscopedCalls = 0;
    const base = {
      claimNextJobOutcome: async () => { unscopedCalls += 1; return { job: { id: 99 }, deferred: null, concurrency: 2 }; },
      claimNextJob: async () => { unscopedCalls += 1; return { id: 99 }; },
    };
    const noSql = async () => { throw new Error('sql must not run'); };
    for (const badShards of [[], null, [-1], [1024], [32768], ['0']]) {
      const wrapped = fairness.withShardScopedClaim(base, { assignedShards: badShards });
      const out = await wrapped.claimNextJobOutcome(noSql);
      assert.equal(out.status, 'not_checked');
      assert.equal(out.notChecked, true);
      assert.equal(out.job, null);
      assert.equal(await wrapped.claimNextJob(noSql), null);
    }
    assert.equal(unscopedCalls, 0);
  });

  it('POST /api/scan/worker/tick fails closed with HTTP 503 when GATETEST_WORKER_SHARDS is malformed', async () => {
    const saved = { shards: process.env.GATETEST_WORKER_SHARDS, cron: process.env.CRON_SECRET };
    process.env.GATETEST_WORKER_SHARDS = '0,,bad';
    process.env.CRON_SECRET = 'shard-test-secret';
    try {
      const route = loadControl('app/api/scan/worker/tick/route.ts', {
        'lib/db.ts': { getDb: () => { throw new Error('must not touch DB on invalid shards'); } },
        'lib/admin-auth-origin.ts': { isAdminRequestSameOriginAsync: async () => false },
        'lib/scan-executor.ts': { runScan: async () => ({}) },
        'lib/admin-platforms.ts': { getAdminOrgs: async () => [] },
        'lib/scan-telemetry-store.ts': { recordScanBatch: async () => ({ ok: true }) },
        'stores/heartbeats.ts': { beat: async () => ({ state: 'ok' }) },
        'stores/module-stats.ts': { record: async () => ({ ok: true }) },
      });
      const res = await route.POST({ headers: new Headers({ authorization: 'Bearer shard-test-secret' }), cookies: { get: () => undefined } });
      assert.equal(res.status, 503);
      assert.deepEqual([res.body.ok, res.body.state, res.body.code], [false, 'not_checked', 'invalid_worker_shards']);
    } finally {
      if (saved.shards === undefined) delete process.env.GATETEST_WORKER_SHARDS; else process.env.GATETEST_WORKER_SHARDS = saved.shards;
      if (saved.cron === undefined) delete process.env.CRON_SECRET; else process.env.CRON_SECRET = saved.cron;
    }
  });
});

pgSuite('GT-S.23 real PostgreSQL 16 migration 0018, SKIP LOCKED zero-cross-shard proof & controls', () => {
  const { sql } = pg;
  let adapter;
  let preDir;
  let seq = 0;
  const nextSha = () => String(seq += 1).padStart(40, '0');
  const reset = async (concurrency = 8) => {
    await sql`DELETE FROM medic_controls WHERE key = 'scan_queue_paused'`;
    await sql`DELETE FROM scan_slots`;
    await sql`DELETE FROM scan_queue`;
    await store.ensureScanSlots(sql, { concurrency });
  };

  before(async () => {
    adapter = fromUrl(pg.url);
    preDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-s23-pre-'));
    for (const f of fs.readdirSync(SCHEMA_DIR).filter((n) => /^\d{4}_/.test(n) && Number(n.slice(0, 4)) < 18)) {
      fs.copyFileSync(path.join(SCHEMA_DIR, f), path.join(preDir, f));
    }
    assert.equal((await runMigrations(adapter, preDir)).status, 'applied');
    gate.useAdapterForTests(adapter);
  });

  after(async () => { gate.useAdapterForTests(null); if (preDir) fs.rmSync(preDir, { recursive: true, force: true }); await closePools(); pg.stop(); });

  it('migration 0018 adds shard_key + partial index, backfills valid legacy JSONB rows safely, and is idempotent', async () => {
    await sql`INSERT INTO scan_queue (event_id, repository, sha, host, status, metadata) VALUES
      ('bf-valid', 'o/a', ${nextSha()}, 'github', 'queued', '{"shardKey":5}'::jsonb),
      ('bf-str',   'o/b', ${nextSha()}, 'github', 'queued', '{"shardKey":"3"}'::jsonb),
      ('bf-bad',   'o/c', ${nextSha()}, 'github', 'queued', '{"shardKey":"not-a-num"}'::jsonb),
      ('bf-big',   'o/d', ${nextSha()}, 'github', 'queued', '{"shardKey":99999}'::jsonb),
      ('bf-null',  'o/e', ${nextSha()}, 'github', 'queued', NULL)`;

    fs.copyFileSync(path.join(SCHEMA_DIR, MIGRATION_0018), path.join(preDir, MIGRATION_0018));
    const up = await runMigrations(adapter, preDir);
    assert.equal(up.status, 'applied');
    assert.deepEqual(up.applied, ['0018_scan_queue_shard_key']);

    // Re-running raw 0018 DDL/backfill statements directly proves idempotency.
    const { blocks } = parseBlocks(fs.readFileSync(path.join(SCHEMA_DIR, MIGRATION_0018), 'utf8'));
    for (const stmt of blocks) await adapter.query(stmt, []);

    const [col] = await sql`SELECT data_type FROM information_schema.columns WHERE table_name = 'scan_queue' AND column_name = 'shard_key'`;
    assert.equal(col && col.data_type, 'smallint');
    const [idx] = await sql`SELECT indexdef FROM pg_indexes WHERE tablename = 'scan_queue' AND indexname = 'idx_scan_queue_queued_shard'`;
    assert.ok(idx, 'idx_scan_queue_queued_shard must exist');
    assert.match(idx.indexdef, /\(shard_key, next_run_at, id\)/i);
    assert.match(idx.indexdef, /WHERE \(\(status = 'queued'::text\) AND \(shard_key IS NOT NULL\)\)/i);
    const [legIdx] = await sql`SELECT indexdef FROM pg_indexes WHERE tablename = 'scan_queue' AND indexname = 'idx_scan_queue_queued_legacy_shard'`;
    assert.ok(legIdx, 'idx_scan_queue_queued_legacy_shard must exist');
    assert.match(legIdx.indexdef, /WHERE \(\(status = 'queued'::text\) AND \(shard_key IS NULL\) AND \(metadata \? 'shardKey'::text\)\)/i);

    const rows = await sql`SELECT event_id, shard_key FROM scan_queue WHERE event_id LIKE 'bf-%' ORDER BY event_id`;
    assert.deepEqual(Object.fromEntries(rows.map((r) => [r.event_id, r.shard_key])), { 'bf-bad': null, 'bf-big': null, 'bf-null': null, 'bf-str': 3, 'bf-valid': 5 });
  });

  it('concurrent SKIP LOCKED workers across [0..3] and [4..7] claim all 16 jobs with zero cross-shard or duplicate claims', async () => {
    await reset(8);
    // Pick 2 distinct tenants per shard across 0..7 (16 jobs total).
    const buckets = Array.from({ length: 8 }, () => []);
    for (let n = 0; buckets.some((b) => b.length < 2); n += 1) {
      const repo = `tenant${n}/app`;
      const s = store.assignTenantShard(repo, { shardCount: 8 });
      if (buckets[s.shardId].length < 2) buckets[s.shardId].push({ repo, shardId: s.shardId });
    }
    const expected = new Map();
    for (const item of buckets.flat()) {
      const eventId = `sh16-${item.repo.replace('/', '-')}`;
      const res = await store.enqueueScan({ eventId, repository: item.repo, sha: nextSha(), shardCount: 8, sql });
      assert.ok(res.id);
      expected.set(eventId, item.shardId);
    }

    const stored = await sql`SELECT event_id, shard_key, (metadata->>'shardKey')::int AS meta_shard FROM scan_queue`;
    assert.equal(stored.length, 16);
    for (const r of stored) assert.deepEqual([r.shard_key, r.meta_shard], [expected.get(r.event_id), expected.get(r.event_id)]);
    const drain = async (assignedShards) => {
      const claimed = [];
      for (let i = 0; i < 32; i += 1) {
        const out = await fairness.claimNextJobInShards(sql, { assignedShards, concurrency: 8 });
        if (!out.job) break;
        claimed.push(out.job);
        await store.markDone(out.job.id, { status: 'complete' }, sql, { claim: store.claimOf(out.job) });
      }
      return claimed;
    };
    const [claimsA, claimsB] = await Promise.all([drain([0, 1, 2, 3]), drain([4, 5, 6, 7])]);
    assert.deepEqual([claimsA.length, claimsB.length], [8, 8]);
    for (const j of claimsA) { assert.ok([0, 1, 2, 3].includes(j.shard_key)); assert.equal(j.shard_key, expected.get(j.event_id)); }
    for (const j of claimsB) { assert.ok([4, 5, 6, 7].includes(j.shard_key)); assert.equal(j.shard_key, expected.get(j.event_id)); }
    assert.equal(new Set([...claimsA, ...claimsB].map((j) => j.event_id)).size, 16);
  });

  it('controls: unsharded row skipped, legacy JSONB fallback claimed only by matching shard, and runWorkerTick scoped end-to-end', async () => {
    await reset(4);
    await store.enqueueScan({ eventId: 'unsharded-1', repository: 'plain/repo', sha: nextSha(), env: {}, sql });
    await sql`INSERT INTO scan_queue (event_id, repository, sha, host, status, metadata, shard_key) VALUES ('legacy-s2', 'leg/repo', ${nextSha()}, 'github', 'queued', '{"shardKey":2}'::jsonb, NULL)`;
    assert.equal((await fairness.claimNextJobInShards(sql, { assignedShards: [3], concurrency: 4 })).job, null);
    const leg = await fairness.claimNextJobInShards(sql, { assignedShards: [2], concurrency: 4 });
    assert.equal(leg.job && leg.job.event_id, 'legacy-s2');
    await store.markDone(leg.job.id, { status: 'complete' }, sql, { claim: store.claimOf(leg.job) });
    assert.equal((await fairness.claimNextJobInShards(sql, { assignedShards: [0, 1, 2, 3], concurrency: 4 })).job, null);
    await assert.rejects(() => store.enqueueScan({ eventId: 'bad-env', repository: 'a/b', sha: nextSha(), env: { GATETEST_SCAN_QUEUE_SHARD_COUNT: 'bad' }, sql }), /invalid shard count/);
    await assert.rejects(() => store.enqueueScan({ eventId: 'bad-1025', repository: 'a/b', sha: nextSha(), env: { GATETEST_SCAN_QUEUE_SHARD_COUNT: '1025' }, sql }), /invalid shard count/);
    const ok1024 = await store.enqueueScan({ eventId: 'ok-1024', repository: 'a/b', sha: nextSha(), env: { GATETEST_SCAN_QUEUE_SHARD_COUNT: '1024' }, sql });
    assert.ok(ok1024.id, 'enqueueScan must accept MAX_SHARD_COUNT=1024');

    await reset(4);
    const sA = store.assignTenantShard('alphaorg/repo', { shardCount: 8 }).shardId;
    const otherShard = (sA + 1) % 8;
    let otherRepo = null;
    for (let i = 0; !otherRepo; i += 1) {
      if (store.assignTenantShard(`beta${i}/repo`, { shardCount: 8 }).shardId === otherShard) otherRepo = `beta${i}/repo`;
    }
    await store.enqueueScan({ eventId: 'tick-a', repository: 'alphaorg/repo', sha: nextSha(), host: 'github', env: { GATETEST_SCAN_QUEUE_SHARD_COUNT: '8' }, sql });
    await store.enqueueScan({ eventId: 'tick-b', repository: otherRepo, sha: nextSha(), host: 'github', env: { GATETEST_SCAN_QUEUE_SHARD_COUNT: '8' }, sql });
    const ran = [];
    const scopedStore = fairness.withShardScopedClaim(store, { assignedShards: [sA] });
    const tick1 = await runWorkerTick({
      sql, queueStore: scopedStore,
      runScan: async (repoUrl) => { ran.push(repoUrl); return { status: 'complete', modules: [], totalModules: 0, completedModules: 0, totalIssues: 0, totalFixed: 0, duration: 10 }; },
      sendCallback: async () => ({ delivery: 'delivered', status: 200 }),
    });
    assert.equal(tick1.ok, true);
    assert.equal(ran.length, 1);
    assert.match(ran[0], /alphaorg\/repo/);
    const tick2 = await runWorkerTick({ sql, queueStore: scopedStore, runScan: async () => { throw new Error('must not run other shard'); }, sendCallback: async () => ({ delivery: 'delivered', status: 200 }) });
    assert.deepEqual([tick2.ok, tick2.idle], [true, true]);
  });

  it('EXPLAIN (FORMAT JSON) uses idx_scan_queue_queued_shard (zero Seq Scan) under 600 noisy-neighbor rows', async () => {
    await reset(4);
    await sql`
      INSERT INTO scan_queue (event_id, repository, sha, host, status, attempts, next_run_at, shard_key, metadata)
      SELECT 'noisy-' || g, 'noisy/repo', lpad(g::text, 40, '0'), 'github', 'queued', 0, NOW() - interval '1 minute', 0::smallint, '{"shardKey":0}'::jsonb
      FROM generate_series(1, 600) g`;
    await sql`
      INSERT INTO scan_queue (event_id, repository, sha, host, status, attempts, next_run_at, shard_key, metadata)
      VALUES ('target-s3', 'target/repo', ${nextSha()}, 'github', 'queued', 0, NOW(), 3::smallint, '{"shardKey":3}'::jsonb)`;
    await sql`ANALYZE scan_queue`;
    await sql`ANALYZE scan_slots`;

    let captured;
    await fairness.claimNextJobInShards((strings, ...values) => { captured = { strings, values }; return []; }, { assignedShards: [3], concurrency: 4 });
    const explainStrings = [`EXPLAIN (FORMAT JSON) ${captured.strings[0]}`, ...captured.strings.slice(1)];
    explainStrings.raw = explainStrings;
    const driverSql = createSql(pg.url);
    const [planRow] = await driverSql(explainStrings, ...captured.values);
    const nodes = [];
    const walk = (n) => {
      if (!n || typeof n !== 'object') return;
      if (n['Relation Name'] === 'scan_queue') nodes.push({ type: n['Node Type'], index: n['Index Name'] || null });
      if (Array.isArray(n.Plans)) for (const c of n.Plans) walk(c);
    };
    walk(planRow['QUERY PLAN'][0].Plan);
    assert.ok(nodes.some((n) => n.index === 'idx_scan_queue_queued_shard'), `expected idx_scan_queue_queued_shard in ${JSON.stringify(nodes)}`);
    assert.ok(nodes.some((n) => n.index === 'idx_scan_queue_queued_legacy_shard'), `expected idx_scan_queue_queued_legacy_shard in ${JSON.stringify(nodes)}`);
    assert.equal(nodes.some((n) => n.type === 'Seq Scan'), false, `unexpected Seq Scan on scan_queue: ${JSON.stringify(nodes)}`);

    const claimed = await fairness.claimNextJobInShards(sql, { assignedShards: [3], concurrency: 4 });
    assert.equal(claimed.job && claimed.job.event_id, 'target-s3');
    assert.equal(claimed.job && claimed.job.shard_key, 3);
  });

  it('withShardScopedClaim self-heals empty scan_slots via ensureScanSlots and claims assigned-shard job', async () => {
    await sql`DELETE FROM medic_controls WHERE key = 'scan_queue_paused'`;
    await sql`DELETE FROM scan_slots`;
    await sql`DELETE FROM scan_queue`;
    await sql`INSERT INTO scan_queue (event_id, repository, sha, host, status, attempts, next_run_at, shard_key, metadata)
              VALUES ('heal-s2', 'heal/repo', ${nextSha()}, 'github', 'queued', 0, NOW(), 2::smallint, '{"shardKey":2}'::jsonb)`;

    const rawCap = await fairness.claimNextJobInShards(sql, { assignedShards: [2], concurrency: 3 });
    assert.deepEqual([rawCap.deferred, rawCap.slotCount, rawCap.job], ['concurrency-cap', 0, null]);

    const scoped = fairness.withShardScopedClaim(store, { assignedShards: [2] });
    const healed = await scoped.claimNextJobOutcome(sql, { concurrency: 3 });
    assert.equal(healed.status, 'ok');
    assert.equal(healed.deferred, null);
    assert.equal(healed.job && healed.job.event_id, 'heal-s2');
    const [slotRow] = await sql`SELECT COUNT(*)::int AS cnt FROM scan_slots WHERE slot <= 3`;
    assert.equal(slotRow.cnt, 3);
  });
});
