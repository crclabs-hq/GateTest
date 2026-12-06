'use strict';
/**
 * Control-pair + real PostgreSQL 16 integration tests for GT-4.1 + GT-4.2 production wiring:
 * retention policy scheduled purge (8-day scan_queue floor + support purge) and hot-row slimming.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { startLocalPg } = require('./helpers/pg-local');
const { runMigrations } = require('../website/app/lib/migrate/runner');
const { fromUrl } = require('../website/app/lib/migrate/adapter');
const gate = require('../website/app/lib/migrate/require-schema');
const { createSql, closePools } = require('../website/app/lib/db-driver');
const { RETENTION_POLICY, SCAN_QUEUE_MIN_DAYS, planRetentionPurge } = require('../website/app/lib/retention-policy');
const { MAINTENANCE_JOB, MERJAX_SUPERSEDE_LOOKBACK_DAYS, slimHotRows, runMaintenanceTick } = require('../website/app/lib/maintenance-tick');
const legalFacts = require('../website/app/legal/_facts');
const { parseArgs, runCli } = require('../scripts/ops/run-retention-purge');

const ROOT = path.join(__dirname, '..');
const SCHEMA_DIR = path.join(ROOT, 'website', 'migrations', 'schema');
const DAY_MS = 86_400_000;
const REQUIRE_PG = process.env.GATETEST_REQUIRE_PG === '1';

function makeVerboseResult(tag) {
  const bigLog = `trace-${tag}: `.repeat(150);
  return {
    verdict: 'BLOCKED', grade: 'C', score: 68, commitSha: `deadbeef${tag}`,
    findings: [
      { ruleId: 'GT-SEC-001', severity: 'blocking', snippet: 'x'.repeat(200) },
      { ruleId: 'GT-SEC-002', severity: 'blocking', snippet: 'y'.repeat(200) },
      { ruleId: 'GT-WARN-01', severity: 'warning', snippet: 'z'.repeat(200) },
    ],
    modules: [{ id: 'security', status: 'blocked', stdout: bigLog }, { id: 'lint', status: 'passed', stdout: bigLog }],
    rawFiles: { 'src/index.js': 'const a = 1;\n'.repeat(300) },
    diffs: [bigLog], logs: [bigLog, bigLog],
  };
}

describe('GT-4.1 + GT-4.2 contracts, 8-day floor, and fail-closed controls', () => {
  it('enforces >= 8-day scan_queue.event_id floor (Merjax 7d lookback + 1d margin) and rejects < 8d', () => {
    assert.equal(MERJAX_SUPERSEDE_LOOKBACK_DAYS, 7);
    assert.ok(SCAN_QUEUE_MIN_DAYS >= MERJAX_SUPERSEDE_LOOKBACK_DAYS + 1);
    assert.equal(RETENTION_POLICY.scan_queue_finished.minDays, 8);
    const now = '2026-12-06T00:00:00.000Z';
    for (const badDays of [0, 1, 7]) {
      const blocked = planRetentionPurge({
        now, policy: { ...RETENTION_POLICY, scan_queue_finished: { ...RETENTION_POLICY.scan_queue_finished, days: badDays } },
      });
      assert.equal(blocked.status, 'BLOCKED', `expected ${badDays}d to be BLOCKED`);
      assert.ok(blocked.violations.some((v) => v.includes('8d')));
    }
    const ok8 = planRetentionPurge({
      now, policy: { ...RETENTION_POLICY, scan_queue_finished: { ...RETENTION_POLICY.scan_queue_finished, days: 8 } },
    });
    assert.equal(ok8.status, 'PASSED');
  });

  it('matches read-only legal/_facts retention windows without touching website/app/legal/', () => {
    assert.equal(legalFacts.AUDIT_LOG_YEARS, RETENTION_POLICY.audit_logs.days / 365);
    assert.equal(legalFacts.ADMIN_SESSION_DAYS, RETENTION_POLICY.admin_sessions_expired.days);
  });

  it('fails closed (NOT CHECKED, never throws) when DB is unavailable or options are invalid', async () => {
    assert.deepEqual([await runMaintenanceTick({ sql: null }), await runMaintenanceTick({ sql: async () => [], now: 'bad' })].map((r) => [r.ran, r.status]), [[false, 'NOT CHECKED'], [false, 'NOT CHECKED']]);
    const failed = await runMaintenanceTick({ sql: async () => { throw new Error('db refused'); } });
    assert.equal(failed.ran, false);
    assert.equal(failed.status, 'NOT CHECKED');
    assert.equal((await slimHotRows({ sql: null })).status, 'NOT CHECKED');
    assert.equal((await slimHotRows({ sql: async () => [], ageDays: 0 })).status, 'NOT CHECKED');
    assert.equal((await slimHotRows({ sql: async () => [], batchSize: 0 })).status, 'NOT CHECKED');
  });

  it('wires maintenance-tick into /api/scan/worker/tick and CLI defaults to safe dry-run', async () => {
    const routeSrc = fs.readFileSync(path.join(ROOT, 'website', 'app', 'api', 'scan', 'worker', 'tick', 'route.ts'), 'utf8');
    assert.match(routeSrc, /@\/app\/lib\/maintenance-tick/);
    assert.match(routeSrc, /runMaintenanceTick\(/);
    assert.match(routeSrc, /heartbeat,\s*jobs,\s*maintenance/);
    assert.equal(parseArgs([]).dryRun, true);
    assert.deepEqual([parseArgs(['--live', '--max-rows=250']).dryRun, parseArgs(['--live', '--max-rows=250']).maxRows], [false, 250]);
    const noUrl = await runCli([], {});
    assert.equal(noUrl.exitCode, 2);
    assert.equal(noUrl.report.status, 'NOT CHECKED');
  });
});

describe('GT-4.1 + GT-4.2 real PostgreSQL 16 integration (migrated 0001..0014)', () => {
  let pg;
  let sql;
  let adapter;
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
    gate.useAdapterForTests(adapter);
    sql = createSql(pg.url, {}, pgEnv);
    sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'gt4142-pg-'));
  });

  after(async () => {
    gate.useAdapterForTests(null);
    if (adapter && typeof adapter.close === 'function') await adapter.close();
    await closePools();
    if (sandbox) fs.rmSync(sandbox, { recursive: true, force: true });
    if (pg && pg.available) pg.stop();
  });

  const skipIfNoPg = (t) => (pg && pg.available ? false : (t.skip(`NOT CHECKED: ${pg && pg.reason}`), true));

  it('GT-4.2: slims >30d scan_queue.result_json on PG16, preserves <30d/queued rows, rolls up usage, sweeps /tmp, rotates JSONL', async (t) => {
    if (skipIfNoPg(t)) return;
    const now = new Date('2026-12-06T12:00:00.000Z');
    const ago = (days) => new Date(now.getTime() - days * DAY_MS).toISOString();

    await sql`INSERT INTO scan_queue (event_id, repository, sha, status, result_json, created_at, completed_at) VALUES
      ('evt-slim-40d', 'acme/app', 'sha40', 'done', ${JSON.stringify(makeVerboseResult('40d'))}::jsonb, ${ago(41)}::timestamptz, ${ago(40)}::timestamptz),
      ('evt-keep-5d',  'acme/app', 'sha05', 'done', ${JSON.stringify(makeVerboseResult('05d'))}::jsonb, ${ago(6)}::timestamptz,  ${ago(5)}::timestamptz),
      ('evt-queued',   'acme/app', 'shaq0', 'queued', NULL, ${ago(60)}::timestamptz, NULL)`;
    await sql`INSERT INTO usage_events (occurred_at, account_key, surface, tier, model_tier, tokens_in, tokens_out, usd_estimated, wall_ms, bytes_read)
      VALUES (${ago(0.2)}::timestamptz, 'acct-1', 'webhook', 'pro', 'pro', 1000, 250, 0.012, 450, 4096)`;
    await sql`INSERT INTO api_calls (api_key_id, repo_url, tier, status_code, issues_found, duration_ms, created_at)
      VALUES ('key-1', 'acme/app', 'free', 200, 0, 120, ${ago(0.1)}::timestamptz)`;

    const tmpRoot = path.join(sandbox, 'tmp');
    const oldGt = path.join(tmpRoot, 'gt-stale-work');
    const freshGt = path.join(tmpRoot, 'gt-fresh-work');
    const foreign = path.join(tmpRoot, 'other-stale');
    fs.mkdirSync(oldGt, { recursive: true });
    fs.writeFileSync(path.join(oldGt, 'a.txt'), 'x'.repeat(1024));
    fs.mkdirSync(freshGt);
    fs.mkdirSync(foreign);
    const oldTime = new Date(now.getTime() - 3 * DAY_MS);
    fs.utimesSync(oldGt, oldTime, oldTime);
    fs.utimesSync(freshGt, new Date(now.getTime() - 60_000), new Date(now.getTime() - 60_000));
    fs.utimesSync(foreign, oldTime, oldTime);

    const telFile = path.join(sandbox, 'mcp-telemetry.jsonl');
    fs.writeFileSync(telFile, '{"event":"scan","ok":true}\n'.repeat(30));

    const slimArgs = { sql, now, tmpDir: tmpRoot, telemetryFiles: [telFile], telemetryMaxBytes: 128, telemetryMaxBackups: 2 };
    const dry = await slimHotRows({ ...slimArgs, dryRun: true });
    assert.equal(dry.status, 'PASSED');
    assert.equal(dry.scanQueue.slimmed, 1);
    assert.equal(fs.existsSync(oldGt), true);
    assert.equal(fs.existsSync(`${telFile}.1.gz`), false);

    const live = await slimHotRows({ ...slimArgs, dryRun: false });
    assert.equal(live.status, 'PASSED');
    assert.equal(live.scanQueue.slimmed, 1);
    assert.ok(live.scanQueue.savedBytes > live.scanQueue.slimBytes * 3, 'expected >75% result_json reduction');
    assert.equal(live.dailyRollup.bucketCount, 2);
    assert.deepEqual(live.tmpSweep.removed, ['gt-stale-work']);
    assert.deepEqual([fs.existsSync(oldGt), fs.existsSync(freshGt), fs.existsSync(foreign), fs.existsSync(`${telFile}.1.gz`)], [false, true, true, true]);

    const [row40] = await sql`SELECT result_json FROM scan_queue WHERE event_id = 'evt-slim-40d'`;
    const [row05] = await sql`SELECT result_json FROM scan_queue WHERE event_id = 'evt-keep-5d'`;
    assert.deepEqual([row40.result_json.slimVersion, row40.result_json.verdict, row40.result_json.blockingCount, 'rawFiles' in row40.result_json], [1, 'BLOCKED', 2, false]);
    assert.equal(row05.result_json.slimVersion, undefined);
    assert.ok(row05.result_json.rawFiles, 'recent <30d row must stay full');

    const again = await slimHotRows({ ...slimArgs, dryRun: false });
    assert.deepEqual([again.status, again.scanQueue.checked, again.scanQueue.slimmed], ['PASSED', 0, 0]);
  });

  it('GT-4.1 + throttling: purges >14d scan_queue, expired sessions & support on PG16, protects <8d rows, throttles repeat ticks', async (t) => {
    if (skipIfNoPg(t)) return;
    const now = new Date('2026-12-06T12:00:00.000Z');
    const ago = (days) => new Date(now.getTime() - days * DAY_MS).toISOString();

    await sql`INSERT INTO scan_queue (event_id, repository, sha, status, created_at, completed_at) VALUES
      ('evt-keep-10d', 'acme/app', 'sha10', 'done', ${ago(11)}::timestamptz, ${ago(10)}::timestamptz),
      ('evt-purge-20d', 'acme/app', 'sha20', 'done', ${ago(21)}::timestamptz, ${ago(20)}::timestamptz)`;
    await sql`INSERT INTO admin_sessions (jti, subject, kind, expires_at) VALUES
      ('jti-old', 'admin', 'session', ${ago(10)}::timestamptz), ('jti-new', 'admin', 'session', ${ago(1)}::timestamptz)`;
    await sql`INSERT INTO support_conversations (id, channel, updated_at) VALUES
      ('conv-old', 'web', ${ago(45)}::timestamptz), ('conv-new', 'web', ${ago(5)}::timestamptz)`;
    await sql`INSERT INTO support_messages (conversation_id, role, content, created_at) VALUES
      ('conv-old', 'user', 'hi', ${ago(45)}::timestamptz), ('conv-new', 'user', 'hello', ${ago(5)}::timestamptz)`;

    const env = { GATETEST_SUPPORT_RETENTION_DAYS: '30', GATETEST_TELEMETRY_DIR: path.join(sandbox, 'tel-empty') };
    const first = await runMaintenanceTick({ sql, env, now, slimOpts: { tmpDir: path.join(sandbox, 'tmp') } });
    assert.deepEqual([first.ran, first.status, first.retention.status, first.support.state, first.support.purged], [true, 'PASSED', 'PASSED', 'purged', 1]);
    assert.deepEqual((await sql`SELECT event_id FROM scan_queue ORDER BY event_id`).map((r) => r.event_id), ['evt-keep-10d', 'evt-keep-5d', 'evt-queued']);
    assert.deepEqual((await sql`SELECT jti FROM admin_sessions ORDER BY jti`).map((r) => r.jti), ['jti-new']);
    assert.deepEqual((await sql`SELECT id FROM support_conversations ORDER BY id`).map((r) => r.id), ['conv-new']);
    assert.equal((await sql`SELECT last_status FROM maintenance_runs WHERE job = ${MAINTENANCE_JOB}`)[0].last_status, 'ok');

    const throttled = await runMaintenanceTick({ sql, env, now: new Date(now.getTime() + 60_000), slimOpts: { tmpDir: path.join(sandbox, 'tmp') } });
    assert.deepEqual([throttled.ran, throttled.status], [false, 'SKIPPED']);

    const nextDay = await runMaintenanceTick({ sql, env, now: new Date(now.getTime() + 25 * 3600_000), slimOpts: { tmpDir: path.join(sandbox, 'tmp') } });
    assert.deepEqual([nextDay.ran, nextDay.status], [true, 'PASSED']);

    const cliDry = await runCli(['--dry-run'], { ...env, DATABASE_URL: pg.url, GATETEST_DB_DRIVER: 'pg' });
    assert.deepEqual([cliDry.exitCode, cliDry.report.status, cliDry.report.dryRun], [0, 'PASSED', true]);
  });
});
