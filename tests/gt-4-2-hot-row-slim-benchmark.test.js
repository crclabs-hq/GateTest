'use strict';
/**
 * GT-4.2 real PostgreSQL 16 control-pair and benchmark tests:
 * 1. Aged scan_queue rows (> age threshold) shrink >= 80% in result_json bytes while
 *    preserving verdict/grade/score/blockingCount/commitSha/topFindingIds; fresh rows
 *    (< age threshold) stay untouched and malformed JSONB rows are skipped honestly.
 * 2. Re-running slimHotRows is idempotent (0 re-slimmed rows, 0 double-counted rollup
 *    events/tokens/cost) and aggregates > default batchSize (100) without truncation.
 * 3. /tmp sweeper removes expired gt-* dirs while refusing foreign, fresh, and symlink targets.
 * 4. Telemetry JSONL rotation rotates oversized and age-expired files, enforces maxBackups,
 *    leaves small/fresh files untouched, and handles absent/corrupt inputs honestly.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const { startLocalPg } = require('./helpers/pg-local');
const { runMigrations } = require('../website/app/lib/migrate/runner');
const { fromUrl } = require('../website/app/lib/migrate/adapter');
const { createSql, closePools } = require('../website/app/lib/db-driver');
const { SCAN_QUEUE_SLIM_AGE_DAYS, slimHotRows } = require('../website/app/lib/maintenance-tick');
const {
  compressScanResultSummary,
  decompressScanResultSummary,
  rollupDailyUsageRows,
  sweepExpiredTempEntries,
  rotateTelemetryJsonl,
} = require('../src/core/hot-row-slim');
const { buildRealisticScanResult, measureHotRowSlim } = require('../scripts/ops/measure-hot-row-slim');

const ROOT = path.join(__dirname, '..');
const SCHEMA_DIR = path.join(ROOT, 'website', 'migrations', 'schema');
const DAY_MS = 86_400_000;
const REQUIRE_PG = process.env.GATETEST_REQUIRE_PG === '1';

describe('GT-4.2 core unit control pairs (compression idempotency, rollup merge, age rotation)', () => {
  it('compressScanResultSummary is idempotent on plain and gzip summaries and fails closed on corrupt input', () => {
    const raw = buildRealisticScanResult(0, 'unit');
    const plain = compressScanResultSummary(raw);
    const plainAgain = compressScanResultSummary(plain);
    assert.deepEqual(plainAgain, plain);

    const gzipped = compressScanResultSummary(raw, { gzip: true });
    assert.equal(gzipped.encoding, 'gzip+base64');
    assert.deepEqual(compressScanResultSummary(gzipped), plain);
    assert.deepEqual(decompressScanResultSummary(compressScanResultSummary(gzipped, { gzip: true })), plain);

    assert.equal(compressScanResultSummary('{corrupt').status, 'not_checked');
    assert.equal(compressScanResultSummary({ slimVersion: 1, encoding: 'gzip+base64', payload: '!!!' }).status, 'not_checked');
    assert.equal(compressScanResultSummary(['not', 'an', 'object']).status, 'not_checked');
  });

  it('rollupDailyUsageRows merges pre-aggregated SQL buckets and raw rows deterministically without double-counting', () => {
    const res = rollupDailyUsageRows([
      { utc_day: '2026-12-13', surface: 'api', tier: 'pro', event_count: 140, total_tokens: '140000', total_cost_usd: 1.4, total_wall_ms: 42000, total_bytes_read: '573440' },
      { utc_day: '2026-12-13', surface: 'api', tier: 'pro', event_count: 60, total_tokens: '0', total_cost_usd: 0, total_wall_ms: 8000, total_bytes_read: '0' },
      { utc_day: '2026-02-31', surface: 'api', tier: 'pro', event_count: 5 },
      { utc_day: '2026-12-13', surface: 'cli', tier: 'free', event_count: 0 },
    ]);
    assert.equal(res.status, 'ok');
    assert.equal(res.skippedRows, 2);
    assert.deepEqual(res.buckets, [
      { utcDay: '2026-12-13', surface: 'api', tier: 'pro', eventCount: 200, totalTokens: 140000, totalCostUsd: 1.4, totalWallMs: 50000, totalBytesRead: 573440 },
    ]);
  });

  it('rotateTelemetryJsonl supports size and age rotation, leaves small/fresh/empty files untouched, and caps backups', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt42-rot-bench-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

    const now = Date.parse('2026-12-13T12:00:00.000Z');
    const ageFile = path.join(dir, 'aged.jsonl');
    const freshFile = path.join(dir, 'fresh.jsonl');
    const emptyOldFile = path.join(dir, 'empty-old.jsonl');
    const bigFile = path.join(dir, 'oversized.jsonl');

    const agedBody = '{"event":"scan","ok":true}\n';
    fs.writeFileSync(ageFile, agedBody);
    fs.writeFileSync(freshFile, agedBody);
    fs.writeFileSync(emptyOldFile, '');
    const bigBody = (`{"event":"scan","payload":"${'x'.repeat(120)}"}\n`).repeat(20);
    fs.writeFileSync(bigFile, bigBody);

    const oldTime = new Date(now - 3 * DAY_MS);
    const freshTime = new Date(now - 60_000);
    fs.utimesSync(ageFile, oldTime, oldTime);
    fs.utimesSync(emptyOldFile, oldTime, oldTime);
    fs.utimesSync(freshFile, freshTime, freshTime);

    const rotAged = rotateTelemetryJsonl({ filePath: ageFile, maxBytes: 1024 * 1024, maxAgeMs: DAY_MS, now, maxBackups: 2 });
    assert.equal(rotAged.status, 'ok');
    assert.equal(rotAged.rotated, true);
    assert.equal(fs.statSync(ageFile).size, 0);
    assert.equal(zlib.gunzipSync(fs.readFileSync(`${ageFile}.1.gz`)).toString('utf8'), agedBody);

    const quietFresh = rotateTelemetryJsonl({ filePath: freshFile, maxBytes: 1024 * 1024, maxAgeMs: DAY_MS, now, maxBackups: 2 });
    assert.deepEqual([quietFresh.status, quietFresh.rotated], ['ok', false]);
    assert.equal(fs.readFileSync(freshFile, 'utf8'), agedBody);

    const quietEmpty = rotateTelemetryJsonl({ filePath: emptyOldFile, maxBytes: 1024 * 1024, maxAgeMs: DAY_MS, now, maxBackups: 2 });
    assert.deepEqual([quietEmpty.status, quietEmpty.rotated], ['ok', false]);

    const rotBig = rotateTelemetryJsonl({ filePath: bigFile, maxBytes: 256, maxBackups: 2 });
    assert.equal(rotBig.status, 'ok');
    assert.equal(rotBig.rotated, true);
    assert.ok(rotBig.compressedBytes < rotBig.originalBytes);

    assert.equal(rotateTelemetryJsonl({ filePath: ageFile, maxBytes: 256, maxAgeMs: -1, now }).status, 'not_checked');
  });

  it('sweepExpiredTempEntries removes expired gt-* dirs and protects fresh, foreign, and symlink-escape paths', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt42-tmp-bench-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'gt42-tmp-out-'));
    t.after(() => {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    });

    const now = Date.parse('2026-12-13T12:00:00.000Z');
    const oldTime = new Date(now - 2 * DAY_MS);
    const freshTime = new Date(now - 10 * 60_000);

    const expiredA = path.join(dir, 'gt-scan-old-a');
    const expiredB = path.join(dir, 'gt-scan-old-b');
    const active = path.join(dir, 'gt-scan-fresh');
    const foreign = path.join(dir, 'npm-cache-old');
    const escapeLink = path.join(dir, 'gt-link-escape');
    const sentinel = path.join(outside, 'keep.txt');

    for (const p of [expiredA, expiredB, active, foreign]) fs.mkdirSync(p);
    fs.writeFileSync(path.join(expiredA, 'a.bin'), 'a'.repeat(4096));
    fs.writeFileSync(path.join(expiredB, 'b.bin'), 'b'.repeat(2048));
    fs.writeFileSync(path.join(active, 'live.txt'), 'active');
    fs.writeFileSync(path.join(foreign, 'f.txt'), 'foreign');
    fs.writeFileSync(sentinel, 'protected');
    fs.symlinkSync(outside, escapeLink);

    for (const p of [expiredA, expiredB, foreign]) fs.utimesSync(p, oldTime, oldTime);
    fs.utimesSync(active, freshTime, freshTime);
    fs.lutimesSync(escapeLink, oldTime, oldTime);

    const swept = sweepExpiredTempEntries({ tmpDir: dir, prefixes: ['gt-'], maxAgeMs: DAY_MS, now });
    assert.equal(swept.status, 'ok');
    assert.deepEqual(swept.removed, ['gt-scan-old-a', 'gt-scan-old-b']);
    assert.deepEqual(swept.kept, ['gt-scan-fresh']);
    assert.equal(swept.skippedForeign, 2);
    assert.ok(swept.bytesFreed >= 6144);
    assert.deepEqual(
      [fs.existsSync(expiredA), fs.existsSync(expiredB), fs.existsSync(active), fs.existsSync(foreign), fs.existsSync(sentinel)],
      [false, false, true, true, true],
    );
  });
});

describe('GT-4.2 real PostgreSQL 16 storage reduction, rollup accuracy, and idempotency controls', () => {
  let pg;
  let adapter;
  let sql;
  let sandbox;

  before(async () => {
    pg = startLocalPg();
    if (!pg.available) {
      if (REQUIRE_PG) throw new Error(`GATETEST_REQUIRE_PG=1 but PostgreSQL unavailable: ${pg.reason}`);
      return;
    }
    const pgEnv = { ...process.env, GATETEST_DB_DRIVER: 'pg' };
    adapter = fromUrl(pg.url, pgEnv);
    assert.equal((await runMigrations(adapter, SCHEMA_DIR)).status, 'applied');
    sql = createSql(pg.url, {}, pgEnv);
    sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'gt42-pg-bench-'));
  });

  after(async () => {
    if (adapter && typeof adapter.close === 'function') await adapter.close();
    await closePools();
    if (sandbox) fs.rmSync(sandbox, { recursive: true, force: true });
    if (pg && pg.available) pg.stop();
  });

  const skipIfNoPg = (t) => (pg && pg.available ? false : (t.skip(`NOT CHECKED: ${pg && pg.reason}`), true));

  it('shrinks aged scan_queue result_json >= 80%, preserves fresh rows + malformed rows, rolls up >100 rows without truncation, and is idempotent on re-run', async (t) => {
    if (skipIfNoPg(t)) return;
    const now = new Date('2026-12-13T12:00:00.000Z');
    const agedIso = new Date(now.getTime() - 10 * DAY_MS).toISOString();
    const freshIso = new Date(now.getTime() - 2 * DAY_MS).toISOString();
    const cutoffIso = new Date(now.getTime() - SCAN_QUEUE_SLIM_AGE_DAYS * DAY_MS).toISOString();

    // Insert 60 aged rows (> 8d) + 10 fresh rows (< 8d) + 1 aged malformed JSONB array row.
    for (let i = 0; i < 60; i += 1) {
      const r = buildRealisticScanResult(i, 'pg-aged');
      if (i === 0) delete r.commitSha; // Verify fallback to scan_queue.sha
      await sql`INSERT INTO scan_queue (event_id, repository, sha, status, result_json, created_at, completed_at)
        VALUES (${`evt-aged-${i}`}, 'acme/app', ${`shaaged${String(i).padStart(4, '0')}`}, 'done', ${JSON.stringify(r)}::jsonb, ${agedIso}::timestamptz, ${agedIso}::timestamptz)`;
    }
    for (let i = 0; i < 10; i += 1) {
      const r = buildRealisticScanResult(i, 'pg-fresh');
      await sql`INSERT INTO scan_queue (event_id, repository, sha, status, result_json, created_at, completed_at)
        VALUES (${`evt-fresh-${i}`}, 'acme/app', ${`shafresh${String(i).padStart(3, '0')}`}, 'done', ${JSON.stringify(r)}::jsonb, ${freshIso}::timestamptz, ${freshIso}::timestamptz)`;
    }
    await sql`INSERT INTO scan_queue (event_id, repository, sha, status, result_json, created_at, completed_at)
      VALUES ('evt-malformed', 'acme/app', 'shabad0001', 'done', '["corrupt-array"]'::jsonb, ${agedIso}::timestamptz, ${agedIso}::timestamptz)`;

    // Insert 140 usage_events + 120 api_calls (> default batchSize 100!) + 2 out-of-window rows.
    const inWindowIso = new Date(now.getTime() - 3 * 3600_000).toISOString();
    const outWindowIso = new Date(now.getTime() - 48 * 3600_000).toISOString();
    await sql.query(
      `INSERT INTO usage_events (occurred_at, account_key, surface, tier, model_tier, tokens_in, tokens_out, usd_estimated, wall_ms, bytes_read)
       SELECT $1::timestamptz, 'acct-1', CASE WHEN g % 2 = 0 THEN 'webhook' ELSE 'cli' END, 'pro', 'pro', 1000, 250, 0.01, 400, 4096
       FROM generate_series(1, 140) AS g`,
      [inWindowIso],
    );
    await sql.query(
      `INSERT INTO usage_events (occurred_at, account_key, surface, tier, model_tier, tokens_in, tokens_out, usd_estimated, wall_ms, bytes_read)
       VALUES ($1::timestamptz, 'acct-old', 'webhook', 'pro', 'pro', 9999, 9999, 9.99, 999, 999)`,
      [outWindowIso],
    );
    await sql.query(
      `INSERT INTO api_calls (api_key_id, repo_url, tier, status_code, issues_found, duration_ms, created_at)
       SELECT 'key-1', 'acme/app', 'free', 200, 1, 150, $1::timestamptz
       FROM generate_series(1, 120) AS g`,
      [inWindowIso],
    );
    await sql.query(
      `INSERT INTO api_calls (api_key_id, repo_url, tier, status_code, issues_found, duration_ms, created_at)
       VALUES ('key-old', 'acme/app', 'free', 200, 0, 999, $1::timestamptz)`,
      [outWindowIso],
    );

    await sql`VACUUM ANALYZE scan_queue`;
    const [before] = await sql`
      SELECT
        SUM(pg_column_size(result_json)) FILTER (WHERE completed_at < ${cutoffIso}::timestamptz AND event_id <> 'evt-malformed')::bigint AS aged_col,
        SUM(octet_length(result_json::text)) FILTER (WHERE completed_at < ${cutoffIso}::timestamptz AND event_id <> 'evt-malformed')::bigint AS aged_txt,
        SUM(pg_column_size(result_json)) FILTER (WHERE completed_at >= ${cutoffIso}::timestamptz)::bigint AS fresh_col
      FROM scan_queue`;

    const tmpRoot = path.join(sandbox, 'tmp');
    const expiredDir = path.join(tmpRoot, 'gt-old-job');
    const freshDir = path.join(tmpRoot, 'gt-new-job');
    const foreignDir = path.join(tmpRoot, 'other-old');
    fs.mkdirSync(expiredDir, { recursive: true });
    fs.mkdirSync(freshDir, { recursive: true });
    fs.mkdirSync(foreignDir, { recursive: true });
    fs.writeFileSync(path.join(expiredDir, 'trace.log'), 'z'.repeat(2048));
    const oldT = new Date(now.getTime() - 2 * DAY_MS);
    const freshT = new Date(now.getTime() - 60_000);
    fs.utimesSync(expiredDir, oldT, oldT);
    fs.utimesSync(foreignDir, oldT, oldT);
    fs.utimesSync(freshDir, freshT, freshT);

    const bigTel = path.join(sandbox, 'big.jsonl');
    const smallTel = path.join(sandbox, 'small.jsonl');
    fs.writeFileSync(bigTel, '{"event":"scan","ok":true}\n'.repeat(40));
    fs.writeFileSync(smallTel, '{"event":"ok"}\n');

    const opts = {
      sql,
      now,
      ageDays: SCAN_QUEUE_SLIM_AGE_DAYS,
      batchSize: 100,
      tmpDir: tmpRoot,
      telemetryFiles: [bigTel, smallTel],
      telemetryMaxBytes: 256,
      telemetryMaxBackups: 2,
    };

    const run1 = await slimHotRows(opts);
    assert.equal(run1.status, 'PASSED');
    assert.equal(run1.scanQueue.slimmed, 60);
    assert.equal(run1.scanQueue.skipped, 1, 'malformed JSONB array must be skipped honestly');

    // Verify >= 80% byte reduction on real PG16 column and text sizes.
    await sql`VACUUM FULL ANALYZE scan_queue`;
    const [after] = await sql`
      SELECT
        SUM(pg_column_size(result_json)) FILTER (WHERE completed_at < ${cutoffIso}::timestamptz AND event_id <> 'evt-malformed')::bigint AS aged_col,
        SUM(octet_length(result_json::text)) FILTER (WHERE completed_at < ${cutoffIso}::timestamptz AND event_id <> 'evt-malformed')::bigint AS aged_txt,
        SUM(pg_column_size(result_json)) FILTER (WHERE completed_at >= ${cutoffIso}::timestamptz)::bigint AS fresh_col
      FROM scan_queue`;

    const colReductionPct = ((Number(before.aged_col) - Number(after.aged_col)) / Number(before.aged_col)) * 100;
    const txtReductionPct = ((Number(before.aged_txt) - Number(after.aged_txt)) / Number(before.aged_txt)) * 100;
    assert.ok(colReductionPct >= 80, `expected >= 80% PG column reduction, got ${colReductionPct.toFixed(2)}%`);
    assert.ok(txtReductionPct >= 80, `expected >= 80% JSON text reduction, got ${txtReductionPct.toFixed(2)}%`);
    assert.equal(Number(after.fresh_col), Number(before.fresh_col), 'fresh rows must remain byte-for-byte untouched');

    // Verify preserved summary fields (including commitSha fallback from scan_queue.sha).
    const [row0] = await sql`SELECT sha, result_json FROM scan_queue WHERE event_id = 'evt-aged-0'`;
    assert.equal(row0.result_json.slimVersion, 1);
    assert.equal(row0.result_json.verdict, 'BLOCKED');
    assert.equal(row0.result_json.grade, 'C');
    assert.equal(row0.result_json.commitSha, row0.sha);
    assert.ok(row0.result_json.blockingCount >= 3);
    assert.ok(Array.isArray(row0.result_json.topFindingIds) && row0.result_json.topFindingIds.length >= 3);
    assert.equal('rawFiles' in row0.result_json, false);

    // Verify fresh negative control kept full result_json and malformed row was not overwritten.
    const [fresh0] = await sql`SELECT result_json FROM scan_queue WHERE event_id = 'evt-fresh-0'`;
    assert.equal(fresh0.result_json.slimVersion, undefined);
    assert.ok(fresh0.result_json.rawFiles);
    const [malformed] = await sql`SELECT result_json FROM scan_queue WHERE event_id = 'evt-malformed'`;
    assert.deepEqual(malformed.result_json, ['corrupt-array']);

    // Verify ALL 260 in-window events (140 usage_events + 120 api_calls) rolled up with ZERO truncation!
    const totalEvents1 = run1.dailyRollup.buckets.reduce((s, b) => s + b.eventCount, 0);
    const totalTokens1 = run1.dailyRollup.buckets.reduce((s, b) => s + b.totalTokens, 0);
    assert.equal(totalEvents1, 260, 'must aggregate all 140 usage_events + 120 api_calls beyond batchSize=100');
    assert.equal(totalTokens1, 140 * 1250);

    // Verify /tmp sweeper & telemetry rotation controls.
    assert.deepEqual([fs.existsSync(expiredDir), fs.existsSync(freshDir), fs.existsSync(foreignDir)], [false, true, true]);
    assert.deepEqual([fs.existsSync(`${bigTel}.1.gz`), fs.statSync(bigTel).size, fs.statSync(smallTel).size > 0], [true, 0, true]);

    // Idempotent second run: 0 re-slimmed rows, 0 double-counted rollup events/tokens, 0 re-rotations.
    const run2 = await slimHotRows(opts);
    assert.equal(run2.status, 'PASSED');
    assert.equal(run2.scanQueue.slimmed, 0);
    assert.deepEqual(run2.dailyRollup.buckets, run1.dailyRollup.buckets);
    assert.equal(run2.tmpSweep.removed.length, 0);
    assert.equal(run2.telemetry.files.filter((f) => f.rotated).length, 0);
  });
});

describe('GT-4.2 measurement harness end-to-end (ephemeral PG16)', () => {
  it('measureHotRowSlim emits PASSED JSON proof with >= 80% reduction and zero idempotency delta', async (t) => {
    const probe = startLocalPg();
    if (!probe.available) {
      if (REQUIRE_PG) throw new Error(`GATETEST_REQUIRE_PG=1 but PostgreSQL unavailable: ${probe.reason}`);
      t.skip(`NOT CHECKED: ${probe.reason}`);
      return;
    }
    probe.stop();

    const { exitCode, report } = await measureHotRowSlim({
      agedScans: 100,
      freshScans: 10,
      usageEvents: 150,
      apiCalls: 120,
    });
    assert.equal(exitCode, 0);
    assert.equal(report.status, 'PASSED');
    assert.equal(report.planRow, 'GT-4.2');
    assert.ok(report.storage.per1000Scans.pgColumnReductionPct >= 80);
    assert.ok(report.storage.per1000Scans.jsonTextReductionPct >= 80);
    assert.ok(report.storage.per1000Scans.pgTableReductionPct >= 75);
    assert.equal(report.dailyRollup.totalEventsRolledUp, 270);
    assert.equal(report.idempotency.reSlimmedRows, 0);
    assert.equal(report.idempotency.rollupDeltaEvents, 0);
    assert.equal(report.idempotency.rollupBucketsExactMatch, true);
    assert.equal(report.controls.freshRowsUntouched, true);
  });
});
