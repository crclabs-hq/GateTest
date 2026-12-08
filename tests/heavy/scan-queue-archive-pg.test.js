'use strict';

// GT-F.121: Real PG16 proof for migration 0019 (scan_queue_archive + autovacuum tuning),
// bounded fail-closed archiveFinishedScanQueueRows, and FORCE RLS tenant isolation.
// Reports NOT CHECKED if PG16 is absent; GATETEST_REQUIRE_PG=1 fails closed.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { startLocalPg } = require('../helpers/pg-local');
const { runMigrations, parseBlocks } = require('../../website/app/lib/migrate/runner');
const { fromUrl } = require('../../website/app/lib/migrate/adapter');
const { createSql, closePools } = require('../../website/app/lib/db-driver');
const {
  MIN_ARCHIVE_AGE_HOURS,
  archiveFinishedScanQueueRows,
} = require('../../website/app/lib/scan-queue-health');

const SCHEMA_DIR = path.join(__dirname, '..', '..', 'website', 'migrations', 'schema');
const MIGRATION_0019 = '0019_scan_queue_archive.sql';
const PG_ENV = { ...process.env, GATETEST_DB_DRIVER: 'pg' };

const pg = startLocalPg();
const skip = pg.available ? false : `not checked: ${pg.reason}`;
const pgSuite = !skip
  ? describe
  : (name) => (process.env.GATETEST_REQUIRE_PG === '1'
    ? it(name, () => assert.fail(`GATETEST_REQUIRE_PG=1 but ${skip}`))
    : it(name, { skip }, () => {}));

describe('GT-F.121 archiveFinishedScanQueueRows fail-closed controls', () => {
  it('blocks below-192h lookback and invalid batchLimit, and reports NOT CHECKED on null sql or DB error', async () => {
    const noDb = await archiveFinishedScanQueueRows(null);
    assert.deepEqual([noDb.status, noDb.moved, noDb.hasMore], ['NOT CHECKED', 0, false]);

    let queries = 0;
    const spySql = async () => { queries += 1; return []; };
    assert.equal((await archiveFinishedScanQueueRows(spySql, { olderThanHours: 191 })).status, 'BLOCKED');
    assert.equal((await archiveFinishedScanQueueRows(spySql, { olderThanHours: 192.5 })).status, 'BLOCKED');
    assert.equal((await archiveFinishedScanQueueRows(spySql, { batchLimit: 0 })).status, 'BLOCKED');
    assert.equal((await archiveFinishedScanQueueRows(spySql, { batchLimit: 5001 })).status, 'BLOCKED');
    assert.equal(queries, 0);

    const errRes = await archiveFinishedScanQueueRows(async () => { throw new Error('db unreachable'); });
    assert.deepEqual([errRes.status, errRes.moved, errRes.hasMore], ['NOT CHECKED', 0, false]);

    const ok = await archiveFinishedScanQueueRows(
      async () => [{ moved_count: 2, inserted_count: 1 }],
      { olderThanHours: 192, batchLimit: 2 },
    );
    assert.deepEqual([ok.status, ok.moved, ok.inserted, ok.hasMore], ['PASSED', 2, 1, true]);
  });
});

pgSuite('GT-F.121 real PostgreSQL 16 migration 0019, bounded archiver, and FORCE RLS proof', () => {
  const DB_NAME = 'gt_f121_archive_proof';
  let adapter;
  let ownerSql;
  let appSql;

  before(async () => {
    const setup = await pg.runScript(`
      CREATE ROLE gt_archive_owner LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
      CREATE ROLE gt_archive_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
      CREATE DATABASE gt_f121_archive_proof OWNER gt_archive_owner;
    `);
    assert.equal(setup.code, 0, setup.err);

    const harden = await pg.runScript(`
      ALTER SCHEMA public OWNER TO gt_archive_owner;
      GRANT USAGE, CREATE ON SCHEMA public TO gt_archive_owner;
      GRANT CONNECT ON DATABASE gt_f121_archive_proof TO gt_archive_app;
      GRANT USAGE ON SCHEMA public TO gt_archive_app;
    `, ['-d', DB_NAME]);
    assert.equal(harden.code, 0, harden.err);

    const ownerUrl = pg.urlFor(DB_NAME).replace('//gt@', '//gt_archive_owner@');
    const appUrl = pg.urlFor(DB_NAME).replace('//gt@', '//gt_archive_app@');
    adapter = fromUrl(ownerUrl, PG_ENV);

    const mig = await runMigrations(adapter, SCHEMA_DIR);
    assert.equal(mig.status, 'applied', JSON.stringify(mig));
    assert.ok(mig.applied.includes('0019_scan_queue_archive'), `0019 missing from ${JSON.stringify(mig.applied)}`);

    // Re-running raw 0019 statements directly proves strict idempotency.
    const { blocks } = parseBlocks(fs.readFileSync(path.join(SCHEMA_DIR, MIGRATION_0019), 'utf8'));
    for (const stmt of blocks) await adapter.query(stmt, []);

    const grants = await pg.runScript(`
      GRANT SELECT, INSERT, UPDATE, DELETE ON public.scan_queue, public.scan_queue_archive TO gt_archive_app;
      GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO gt_archive_app;
    `, ['-d', DB_NAME, '-U', 'gt_archive_owner']);
    assert.equal(grants.code, 0, grants.err);

    ownerSql = createSql(ownerUrl, {}, { ...PG_ENV, GATETEST_DB_POOL_MAX: '2' });
    appSql = createSql(appUrl, {}, { ...PG_ENV, GATETEST_DB_POOL_MAX: '1' });
  });

  after(async () => {
    await closePools();
    pg.stop();
  });

  it('verifies autovacuum scale factors on scan_queue, archive schema/indexes, and FORCE RLS metadata', async () => {
    const [queueRel] = await ownerSql`
      SELECT reloptions FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = 'scan_queue'
    `;
    assert.ok(Array.isArray(queueRel && queueRel.reloptions), `expected reloptions on scan_queue: ${JSON.stringify(queueRel)}`);
    assert.ok(queueRel.reloptions.includes('autovacuum_vacuum_scale_factor=0.05'), `got ${JSON.stringify(queueRel.reloptions)}`);
    assert.ok(queueRel.reloptions.includes('autovacuum_analyze_scale_factor=0.02'), `got ${JSON.stringify(queueRel.reloptions)}`);

    const [archRel] = await ownerSql`
      SELECT relrowsecurity, relforcerowsecurity FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = 'scan_queue_archive'
    `;
    assert.deepEqual([archRel.relrowsecurity, archRel.relforcerowsecurity], [true, true]);

    const [idCol] = await ownerSql`
      SELECT column_default FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'scan_queue_archive' AND column_name = 'id'
    `;
    assert.equal(idCol && idCol.column_default, null, 'scan_queue_archive.id must drop scan_queue_id_seq default');

    const [archCol] = await ownerSql`
      SELECT data_type, is_nullable FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'scan_queue_archive' AND column_name = 'archived_at'
    `;
    assert.deepEqual([archCol.data_type, archCol.is_nullable], ['timestamp with time zone', 'NO']);

    const idxs = await ownerSql`
      SELECT indexname FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'scan_queue_archive'
      ORDER BY indexname
    `;
    assert.deepEqual(idxs.map((r) => r.indexname), ['idx_scan_queue_archive_completed_at', 'idx_scan_queue_archive_id']);
  });

  it('archives only finished rows older than 192h in bounded batches, preserves protected rows, and enforces FORCE RLS', async () => {
    await ownerSql`DELETE FROM public.scan_queue_archive`;
    await ownerSql`DELETE FROM public.scan_queue`;

    const sha = (n) => String(n).padStart(40, '0');
    await ownerSql`
      INSERT INTO public.scan_queue (event_id, repository, sha, host, status, completed_at, tenant_id, shard_key) VALUES
        ('arch-done-a',        'tenant-a/api', ${sha(1)}, 'merjax', 'done',        NOW() - INTERVAL '10 days', 'tenant-a', 1),
        ('arch-dead-a',        'tenant-a/web', ${sha(2)}, 'merjax', 'dead',        NOW() - INTERVAL '9 days 6 hours', 'tenant-a', 2),
        ('arch-notchecked-b',  'tenant-b/app', ${sha(3)}, 'merjax', 'not_checked', NOW() - INTERVAL '9 days', 'tenant-b', 3),
        ('keep-recent-done-a', 'tenant-a/new', ${sha(4)}, 'merjax', 'done',        NOW() - INTERVAL '3 days', 'tenant-a', 1),
        ('keep-queued-a',      'tenant-a/q',   ${sha(5)}, 'merjax', 'queued',      NOW() - INTERVAL '10 days', 'tenant-a', 1),
        ('keep-running-b',     'tenant-b/r',   ${sha(6)}, 'merjax', 'running',     NOW() - INTERVAL '10 days', 'tenant-b', 3)
    `;

    // Pre-seed arch-done-a into scan_queue_archive to prove ON CONFLICT (id) DO NOTHING keeps hasMore=true.
    await ownerSql`
      INSERT INTO public.scan_queue_archive (id, event_id, repository, sha, host, status, completed_at, tenant_id, shard_key)
      SELECT id, event_id, repository, sha, host, status, completed_at, tenant_id, shard_key
      FROM public.scan_queue WHERE event_id = 'arch-done-a'
    `;

    // Batch 1 (limit 2): moves 2 hot rows (1 conflict + 1 new insert) and still signals hasMore=true.
    const b1 = await archiveFinishedScanQueueRows(ownerSql, { olderThanHours: MIN_ARCHIVE_AGE_HOURS, batchLimit: 2 });
    assert.deepEqual(b1, { status: 'PASSED', moved: 2, inserted: 1, hasMore: true, olderThanHours: 192, batchLimit: 2 });

    // Batch 2 (limit 2): moves final 1 eligible row and signals hasMore=false.
    const b2 = await archiveFinishedScanQueueRows(ownerSql, { olderThanHours: MIN_ARCHIVE_AGE_HOURS, batchLimit: 2 });
    assert.deepEqual(b2, { status: 'PASSED', moved: 1, inserted: 1, hasMore: false, olderThanHours: 192, batchLimit: 2 });

    // Batch 3 (limit 2): nothing left eligible -> moved=0, inserted=0, hasMore=false.
    const b3 = await archiveFinishedScanQueueRows(ownerSql, { olderThanHours: MIN_ARCHIVE_AGE_HOURS, batchLimit: 2 });
    assert.deepEqual(b3, { status: 'PASSED', moved: 0, inserted: 0, hasMore: false, olderThanHours: 192, batchLimit: 2 });

    const remaining = await ownerSql`SELECT event_id, status FROM public.scan_queue ORDER BY event_id`;
    assert.deepEqual(
      remaining.map((r) => [r.event_id, r.status]),
      [
        ['keep-queued-a', 'queued'],
        ['keep-recent-done-a', 'done'],
        ['keep-running-b', 'running'],
      ],
    );

    const archived = await ownerSql`
      SELECT event_id, status, tenant_id, shard_key, archived_at
      FROM public.scan_queue_archive
      ORDER BY event_id
    `;
    assert.equal(archived.length, 3);
    assert.deepEqual(
      archived.map((r) => [r.event_id, r.status, r.tenant_id, r.shard_key]),
      [
        ['arch-dead-a', 'dead', 'tenant-a', 2],
        ['arch-done-a', 'done', 'tenant-a', 1],
        ['arch-notchecked-b', 'not_checked', 'tenant-b', 3],
      ],
    );
    for (const row of archived) assert.ok(row.archived_at instanceof Date, 'archived_at must be a non-null timestamp');

    // FORCE RLS proof under NOSUPERUSER NOBYPASSRLS role (`gt_archive_app`).
    const [, , tenantARows] = await appSql.transaction([
      appSql`SELECT set_config('app.rls_enforce', 'strict', true)`,
      appSql`SELECT set_config('app.tenant_id', 'tenant-a', true)`,
      appSql`SELECT event_id, tenant_id FROM public.scan_queue_archive ORDER BY event_id`,
    ]);
    assert.deepEqual(tenantARows.map((r) => r.event_id), ['arch-dead-a', 'arch-done-a']);

    const [, , tenantBRows] = await appSql.transaction([
      appSql`SELECT set_config('app.rls_enforce', 'strict', true)`,
      appSql`SELECT set_config('app.tenant_id', 'tenant-b', true)`,
      appSql`SELECT event_id, tenant_id FROM public.scan_queue_archive ORDER BY event_id`,
    ]);
    assert.deepEqual(tenantBRows.map((r) => r.event_id), ['arch-notchecked-b']);

    // Strict mode without app.tenant_id fails closed (0 rows).
    const [, strictEmpty] = await appSql.transaction([
      appSql`SELECT set_config('app.rls_enforce', 'strict', true)`,
      appSql`SELECT event_id FROM public.scan_queue_archive`,
    ]);
    assert.deepEqual(strictEmpty, []);

    // Unscoped non-strict read remains compatible with pg_dump --enable-row-security snapshots (#11654).
    const unscoped = await appSql`SELECT event_id FROM public.scan_queue_archive ORDER BY event_id`;
    assert.equal(unscoped.length, 3);
  });
});
