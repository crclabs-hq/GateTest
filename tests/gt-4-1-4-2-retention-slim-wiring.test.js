'use strict';
/**
 * Control-pair + real PostgreSQL 16 integration tests for GT-4.1 + GT-4.2 production wiring:
 * retention policy scheduled purge (8-day scan_queue floor + gated support purge) and hot-row slimming.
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
const {
  MAINTENANCE_JOB, MERJAX_SUPERSEDE_LOOKBACK_DAYS, SCAN_QUEUE_SLIM_AGE_DAYS,
  RETENTION_MAINTENANCE_CLASSES, slimHotRows, runMaintenanceTick,
} = require('../website/app/lib/maintenance-tick');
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
  it('enforces >= 8-day scan_queue floor, excludes support_messages from generic purge, and slims < 14d purge window', () => {
    assert.equal(MERJAX_SUPERSEDE_LOOKBACK_DAYS, 7);
    assert.ok(SCAN_QUEUE_MIN_DAYS >= MERJAX_SUPERSEDE_LOOKBACK_DAYS + 1);
    assert.ok(SCAN_QUEUE_SLIM_AGE_DAYS >= SCAN_QUEUE_MIN_DAYS && SCAN_QUEUE_SLIM_AGE_DAYS < RETENTION_POLICY.scan_queue_finished.days);
    assert.equal(RETENTION_MAINTENANCE_CLASSES.includes('support_messages_archived'), false);
    const now = '2026-12-06T00:00:00.000Z';
    for (const badDays of [0, 1, 7]) {
      const blocked = planRetentionPurge({
        now, policy: { ...RETENTION_POLICY, scan_queue_finished: { ...RETENTION_POLICY.scan_queue_finished, days: badDays } },
      });
      assert.equal(blocked.status, 'BLOCKED', `expected ${badDays}d to be BLOCKED`);
      assert.ok(blocked.violations.some((v) => v.includes('8d')));
    }
    assert.equal(planRetentionPurge({ now, policy: { ...RETENTION_POLICY, scan_queue_finished: { ...RETENTION_POLICY.scan_queue_finished, days: 8 } } }).status, 'PASSED');
    assert.equal(legalFacts.AUDIT_LOG_YEARS, RETENTION_POLICY.audit_logs.days / 365);
    assert.equal(legalFacts.ADMIN_SESSION_DAYS, RETENTION_POLICY.admin_sessions_expired.days);
  });

  it('fails closed (NOT CHECKED, never throws) on missing DB, malformed rollup rows, or invalid options', async () => {
    assert.deepEqual([await runMaintenanceTick({ sql: null }), await runMaintenanceTick({ sql: async () => [], now: 'bad' })].map((r) => [r.ran, r.status]), [[false, 'NOT CHECKED'], [false, 'NOT CHECKED']]);
    const failed = await runMaintenanceTick({ sql: async () => { throw new Error('db refused'); } });
    assert.deepEqual([failed.ran, failed.status], [false, 'NOT CHECKED']);
    assert.equal((await slimHotRows({ sql: null })).status, 'NOT CHECKED');
    assert.equal((await slimHotRows({ sql: async () => [], ageDays: 0 })).status, 'NOT CHECKED');
    assert.equal((await slimHotRows({ sql: async () => [], batchSize: 0 })).status, 'NOT CHECKED');
    const badRollup = await slimHotRows({ sql: async (t) => (t.includes('scan_queue') ? [] : { unexpected: true }), telemetryFiles: [] });
    assert.deepEqual([badRollup.status, badRollup.dailyRollup.status], ['NOT CHECKED', 'NOT CHECKED']);
  });

  it('wires maintenance-tick into /api/scan/worker/tick and CLI defaults to safe dry-run', async () => {
    const routeSrc = fs.readFileSync(path.join(ROOT, 'website', 'app', 'api', 'scan', 'worker', 'tick', 'route.ts'), 'utf8');
    assert.match(routeSrc, /@\/app\/lib\/maintenance-tick/);
    assert.match(routeSrc, /runMaintenanceTick\(/);
    assert.match(routeSrc, /heartbeat,\s*jobs,\s*maintenance/);
    assert.equal(parseArgs([]).dryRun, true);
    assert.deepEqual([parseArgs(['--live', '--max-rows=250']).dryRun, parseArgs(['--live', '--max-rows=250']).maxRows], [false, 250]);
    const noUrl = await runCli([], {});
    assert.deepEqual([noUrl.exitCode, noUrl.report.status], [2, 'NOT CHECKED']);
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

  it('GT-4.2 + GT-4.1 end-to-end on PG16: 10d scan_queue slimmed (8..14d window), 20d purged, <8d preserved, 120d support kept when unset', async (t) => {
    if (skipIfNoPg(t)) return;
    const now = new Date('2026-12-06T12:00:00.000Z');
    const ago = (days) => new Date(now.getTime() - days * DAY_MS).toISOString();

    await sql`INSERT INTO scan_queue (event_id, repository, sha, status, result_json, created_at, completed_at) VALUES
      ('evt-keep-5d',   'acme/app', 'sha05', 'done', ${JSON.stringify(makeVerboseResult('05d'))}::jsonb, ${ago(6)}::timestamptz,  ${ago(5)}::timestamptz),
      ('evt-slim-10d',  'acme/app', 'sha10', 'done', ${JSON.stringify(makeVerboseResult('10d'))}::jsonb, ${ago(11)}::timestamptz, ${ago(10)}::timestamptz),
      ('evt-purge-20d', 'acme/app', 'sha20', 'done', ${JSON.stringify(makeVerboseResult('20d'))}::jsonb, ${ago(21)}::timestamptz, ${ago(20)}::timestamptz),
      ('evt-queued',    'acme/app', 'shaq0', 'queued', NULL, ${ago(60)}::timestamptz, NULL)`;
    await sql`INSERT INTO usage_events (occurred_at, account_key, surface, tier, model_tier, tokens_in, tokens_out, usd_estimated, wall_ms, bytes_read)
      VALUES (${ago(0.2)}::timestamptz, 'acct-1', 'webhook', 'pro', 'pro', 1000, 250, 0.012, 450, 4096)`;
    await sql`INSERT INTO api_calls (api_key_id, repo_url, tier, status_code, issues_found, duration_ms, created_at)
      VALUES ('key-1', 'acme/app', 'free', 200, 0, 120, ${ago(0.1)}::timestamptz)`;
    await sql`INSERT INTO admin_sessions (jti, subject, kind, expires_at) VALUES
      ('jti-old', 'admin', 'session', ${ago(10)}::timestamptz), ('jti-new', 'admin', 'session', ${ago(1)}::timestamptz)`;
    await sql`INSERT INTO support_conversations (id, channel, updated_at) VALUES
      ('conv-120d', 'web', ${ago(120)}::timestamptz), ('conv-new', 'web', ${ago(5)}::timestamptz)`;
    await sql`INSERT INTO support_messages (conversation_id, role, content, created_at) VALUES
      ('conv-120d', 'user', 'keep-when-unset', ${ago(120)}::timestamptz), ('conv-new', 'user', 'hello', ${ago(5)}::timestamptz)`;

    const tmpRoot = path.join(sandbox, 'tmp');
    const oldGt = path.join(tmpRoot, 'gt-stale-work');
    const freshGt = path.join(tmpRoot, 'gt-fresh-work');
    fs.mkdirSync(oldGt, { recursive: true });
    fs.writeFileSync(path.join(oldGt, 'a.txt'), 'x'.repeat(1024));
    fs.mkdirSync(freshGt);
    const oldTime = new Date(now.getTime() - 3 * DAY_MS);
    fs.utimesSync(oldGt, oldTime, oldTime);
    fs.utimesSync(freshGt, new Date(now.getTime() - 60_000), new Date(now.getTime() - 60_000));
    const telFile = path.join(sandbox, 'mcp-telemetry.jsonl');
    fs.writeFileSync(telFile, '{"event":"scan","ok":true}\n'.repeat(30));

    const slimOpts = { tmpDir: tmpRoot, telemetryFiles: [telFile], telemetryMaxBytes: 128, telemetryMaxBackups: 2 };
    const envUnset = { GATETEST_TELEMETRY_DIR: path.join(sandbox, 'tel-empty') };

    // Dry-run must NOT write maintenance_runs or mutate DB/disk.
    const dry = await runMaintenanceTick({ sql, env: envUnset, now, dryRun: true, slimOpts });
    assert.deepEqual([dry.ran, dry.status], [true, 'PASSED']);
    assert.equal((await sql`SELECT job FROM maintenance_runs WHERE job = ${MAINTENANCE_JOB}`).length, 0);
    assert.equal(fs.existsSync(oldGt), true);

    // Live run with GATETEST_SUPPORT_RETENTION_DAYS unset: 120d support_messages MUST survive!
    const live = await runMaintenanceTick({ sql, env: envUnset, now, slimOpts });
    assert.deepEqual([live.ran, live.status, live.retention.status, live.support.state], [true, 'PASSED', 'PASSED', 'not_configured']);
    assert.deepEqual((await sql`SELECT event_id FROM scan_queue ORDER BY event_id`).map((r) => r.event_id), ['evt-keep-5d', 'evt-queued', 'evt-slim-10d']);
    const [row10] = await sql`SELECT result_json FROM scan_queue WHERE event_id = 'evt-slim-10d'`;
    const [row05] = await sql`SELECT result_json FROM scan_queue WHERE event_id = 'evt-keep-5d'`;
    assert.deepEqual([row10.result_json.slimVersion, row10.result_json.verdict, 'rawFiles' in row10.result_json], [1, 'BLOCKED', false]);
    assert.ok(live.hotRowSlim.scanQueue.savedBytes > live.hotRowSlim.scanQueue.slimBytes * 3);
    assert.equal(row05.result_json.slimVersion, undefined);
    assert.ok(row05.result_json.rawFiles, '<8d row must keep full result_json');
    assert.equal(live.hotRowSlim.dailyRollup.bucketCount, 2);
    assert.deepEqual([fs.existsSync(oldGt), fs.existsSync(freshGt), fs.existsSync(`${telFile}.1.gz`)], [false, true, true]);
    assert.deepEqual((await sql`SELECT jti FROM admin_sessions ORDER BY jti`).map((r) => r.jti), ['jti-new']);
    assert.deepEqual((await sql`SELECT conversation_id FROM support_messages ORDER BY conversation_id`).map((r) => r.conversation_id), ['conv-120d', 'conv-new']);
    assert.equal((await sql`SELECT last_status FROM maintenance_runs WHERE job = ${MAINTENANCE_JOB}`)[0].last_status, 'ok');

    // Repeat within 24h is throttled.
    const throttled = await runMaintenanceTick({ sql, env: envUnset, now: new Date(now.getTime() + 60_000), slimOpts });
    assert.deepEqual([throttled.ran, throttled.status], [false, 'SKIPPED']);

    // Next day with misconfigured GATETEST_SUPPORT_RETENTION_DAYS -> NOT CHECKED (never PASSED), marker recorded 'error'.
    const badEnv = { ...envUnset, GATETEST_SUPPORT_RETENTION_DAYS: '0' };
    const misconf = await runMaintenanceTick({ sql, env: badEnv, now: new Date(now.getTime() + 25 * 3600_000), slimOpts });
    assert.deepEqual([misconf.ran, misconf.status, misconf.support.state], [true, 'NOT CHECKED', 'misconfigured']);
    assert.equal((await sql`SELECT last_status FROM maintenance_runs WHERE job = ${MAINTENANCE_JOB}`)[0].last_status, 'error');

    // 2 hours later (after 1h error retry) with valid 30d window -> conv-120d purged, conv-new kept.
    const okEnv = { ...envUnset, GATETEST_SUPPORT_RETENTION_DAYS: '30' };
    const retried = await runMaintenanceTick({ sql, env: okEnv, now: new Date(now.getTime() + 27 * 3600_000), slimOpts });
    assert.deepEqual([retried.ran, retried.status, retried.support.state, retried.support.purged], [true, 'PASSED', 'purged', 1]);
    assert.deepEqual((await sql`SELECT id FROM support_conversations ORDER BY id`).map((r) => r.id), ['conv-new']);

    // CLI --tables=audit_logs honors scope (skips support purge & hot-row slimming).
    const cliScoped = await runCli(['--dry-run', '--tables=audit_logs'], { ...okEnv, DATABASE_URL: pg.url, GATETEST_DB_DRIVER: 'pg' });
    assert.deepEqual([cliScoped.exitCode, cliScoped.report.status, cliScoped.report.support.state, cliScoped.report.hotRowSlim.status], [0, 'PASSED', 'skipped', 'SKIPPED']);
  });
});
