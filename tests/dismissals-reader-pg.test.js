'use strict';
/**
 * KI #143 / GT-F.9 — dismissals-reader native PostgreSQL + Neon HTTP control pairs.
 *
 * Proves:
 *   1. Valid box-local PostgreSQL DSNs (`127.0.0.1`, `localhost`, unix socket)
 *      execute parameterized RULE_SQL + REASON_SQL through `pg`, return the
 *      canonical statsByRule shape, and close the client in `finally`.
 *   2. Missing/invalid/non-postgres DSNs fail closed at reader creation time.
 *   3. Missing `pg` driver fails closed with an honest NOT CHECKED-compatible
 *      message naming the missing driver (never faking an empty list), while
 *      non-missing internal load errors propagate honestly.
 *   4. Query/connect errors (including empty-message AggregateError on Node 22)
 *      propagate cleanly AND still call `client.end()` in `finally`.
 *   5. Neon HTTP path and `neonEndpoint()` remain backwards-compatible.
 *   6. Real local PostgreSQL 16+ integration (when available; NOT CHECKED if
 *      absent; fails closed when GATETEST_REQUIRE_PG=1): negative control on
 *      missing table, checked zero on empty table, real grouped stats + reason
 *      breakdown + sinceDays filter + end-to-end confidence-calibrator run,
 *      and zero lingering `gatetest-calibrator` connections in pg_stat_activity.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const {
  makeStatsByRule,
  neonEndpoint,
  RULE_SQL,
  REASON_SQL,
} = require('../website/app/lib/trainers/dismissals-reader.js');
const CC = require('../website/app/lib/trainers/confidence-calibrator.js');
const { startLocalPg } = require('./helpers/pg-local');
const { runMigrations } = require('../website/app/lib/migrate/runner');
const { fromUrl } = require('../website/app/lib/migrate/adapter');
const { closePools } = require('../website/app/lib/db-driver');

const MIGRATIONS_DIR = path.join(__dirname, '..', 'website', 'migrations', 'schema');

describe('dismissals-reader — unit control pairs (KI #143 / GT-F.9)', () => {
  it('valid local PG read executes parameterized RULE_SQL and REASON_SQL, groups stats + reasonBreakdown, and closes client', async () => {
    const calls = [];
    let ended = 0;
    let passedConfig = null;
    const pgClientFactory = (config) => {
      passedConfig = config;
      return {
        on() {},
        async connect() { calls.push('connect'); },
        async query(sql, params) {
          calls.push({ sql, params });
          if (sql === RULE_SQL) {
            return {
              rows: [
                {
                  rule: 'security:eval',
                  total_dismissals: 6,
                  unique_scans: 5,
                  unique_ips: 4,
                  first_seen_at: new Date('2026-11-01T10:00:00Z'),
                  last_seen_at: new Date('2026-11-20T12:00:00Z'),
                },
                {
                  rule: 'noise:todo',
                  total_dismissals: 2,
                  unique_scans: 2,
                  unique_ips: 2,
                  first_seen_at: null,
                  last_seen_at: null,
                },
              ],
            };
          }
          if (sql === REASON_SQL) {
            return {
              rows: [
                { rule: 'security:eval', reason: 'false-positive', n: 5 },
                { rule: 'security:eval', reason: null, n: 1 },
                { rule: 'noise:todo', reason: 'intended', n: 2 },
              ],
            };
          }
          throw new Error(`unexpected SQL: ${sql}`);
        },
        async end() { ended += 1; calls.push('end'); },
      };
    };

    const statsByRule = makeStatsByRule({
      databaseUrl: 'postgresql://gt:pw@127.0.0.1:5432/gatetest',
      pgClientFactory,
      env: {},
    });
    const out = await statsByRule(30, 50);

    assert.equal(passedConfig.connectionString, 'postgresql://gt:pw@127.0.0.1:5432/gatetest');
    assert.equal(passedConfig.application_name, 'gatetest-calibrator');
    assert.ok(passedConfig.connectionTimeoutMillis > 0);
    assert.ok(passedConfig.statement_timeout > 0);
    assert.equal(ended, 1);
    assert.equal(calls[0], 'connect');
    assert.equal(calls[1].sql, RULE_SQL);
    assert.equal(calls[1].params.length, 2);
    assert.equal(calls[1].params[1], 50);
    assert.equal(calls[2].sql, REASON_SQL);
    assert.equal(calls[2].params.length, 1);
    assert.equal(calls[3], 'end');

    assert.equal(out.length, 2);
    assert.deepEqual(out[0], {
      rule: 'security:eval',
      totalDismissals: 6,
      uniqueScans: 5,
      uniqueIps: 4,
      reasonBreakdown: { 'false-positive': 5, unknown: 1 },
      firstSeenAt: new Date('2026-11-01T10:00:00Z'),
      lastSeenAt: new Date('2026-11-20T12:00:00Z'),
    });
    assert.deepEqual(out[1], {
      rule: 'noise:todo',
      totalDismissals: 2,
      uniqueScans: 2,
      uniqueIps: 2,
      reasonBreakdown: { intended: 2 },
      firstSeenAt: null,
      lastSeenAt: null,
    });
  });

  it('missing, invalid, or non-postgres DSN fails closed', () => {
    assert.throws(() => makeStatsByRule({ databaseUrl: '', env: {} }), /not a valid connection URL/);
    assert.throws(() => makeStatsByRule({ databaseUrl: 'not-a-url', env: {} }), /not a valid connection URL/);
    assert.throws(() => makeStatsByRule({ databaseUrl: 'http://127.0.0.1:5432/db', env: {} }), /must be a postgres:\/\/ URL/);
    assert.throws(() => makeStatsByRule({ databaseUrl: 'mysql://127.0.0.1:3306/db', env: {} }), /must be a postgres:\/\/ URL/);
    assert.throws(
      () => makeStatsByRule({ databaseUrl: 'postgres://u:p@127.0.0.1:5432/db', env: { GATETEST_DB_DRIVER: 'sqlite' } }),
      /GATETEST_DB_DRIVER must be one of neon, pg/,
    );
  });

  it('missing pg driver fails closed with honest NOT CHECKED-compatible message naming the missing driver', async () => {
    const missingPgRequire = (id) => {
      const err = new Error(`Cannot find module '${id}'`);
      err.code = 'MODULE_NOT_FOUND';
      throw err;
    };

    assert.throws(
      () => makeStatsByRule({ databaseUrl: 'postgres://u:secret@127.0.0.1:5432/gt', pgRequire: missingPgRequire, env: {} }),
      /127\.0\.0\.1.*PostgreSQL driver \("pg"\) is not installed/,
    );

    // End-to-end through confidence-calibrator: surfaces as NOT CHECKED, never a fake empty table or leaked password.
    const report = await CC.calibrate({
      env: { DATABASE_URL: 'postgres://u:supersecret@127.0.0.1:5432/gt' },
      pgRequire: missingPgRequire,
    });
    assert.equal(report.status, 'NOT CHECKED');
    assert.equal(report.rulesAnalysed, 0);
    assert.equal(report.notChecked.length, 1);
    assert.match(report.notChecked[0].reason, /PostgreSQL driver \("pg"\) is not installed/);
    assert.doesNotMatch(report.notChecked[0].reason, /supersecret/);

    // Control: a missing transitive dependency inside `pg` must propagate its real error, not claim `pg` is missing.
    const brokenTransitiveRequire = () => {
      const err = new Error("Cannot find module 'pg-protocol'");
      err.code = 'MODULE_NOT_FOUND';
      throw err;
    };
    assert.throws(
      () => makeStatsByRule({ databaseUrl: 'postgres://u:p@127.0.0.1:5432/gt', pgRequire: brokenTransitiveRequire, env: {} }),
      /pg-protocol/,
    );
  });

  it('always cleans up PG client in finally on query error and on empty-message AggregateError', async () => {
    let endCount = 0;
    const queryFails = makeStatsByRule({
      databaseUrl: 'postgres://u:p@localhost:5432/gt',
      env: {},
      pgClientFactory: () => ({
        async connect() {},
        async query() { throw new Error('relation "finding_dismissals" does not exist'); },
        async end() { endCount += 1; },
      }),
    });
    await assert.rejects(() => queryFails(90, 200), /finding_dismissals/);
    assert.equal(endCount, 1);

    // Node 22 dual-stack localhost ECONNREFUSED throws AggregateError with empty `.message`.
    let aggEndCount = 0;
    const aggFails = makeStatsByRule({
      databaseUrl: 'postgres://u:p@localhost:1/gt',
      env: {},
      pgClientFactory: () => ({
        async connect() {
          const e = new AggregateError([new Error('connect ECONNREFUSED ::1:1'), new Error('connect ECONNREFUSED 127.0.0.1:1')], '');
          e.code = 'ECONNREFUSED';
          throw e;
        },
        async query() { throw new Error('should not run'); },
        async end() { aggEndCount += 1; },
      }),
    });
    await assert.rejects(() => aggFails(90, 200), /connect ECONNREFUSED ::1:1/);
    assert.equal(aggEndCount, 1);
  });

  it('Neon HTTP path and neonEndpoint() remain backwards-compatible', async () => {
    assert.equal(neonEndpoint('postgres://u:p@ep-cool-123.us-east-2.aws.neon.tech/neondb'), 'https://ep-cool-123.us-east-2.aws.neon.tech/sql');
    assert.throws(() => neonEndpoint('not-a-url'), /not a valid connection URL/);
    assert.throws(() => neonEndpoint('postgres://u:p@127.0.0.1:5432/gt'), /127\.0\.0\.1, which is not a Neon host/);

    const fetched = [];
    const fetchImpl = async (url, init) => {
      fetched.push({ url, body: JSON.parse(init.body) });
      const rows = /GROUP BY rule, reason/.test(JSON.parse(init.body).query)
        ? [{ rule: 'sec:a', reason: 'false-positive', n: 3 }]
        : [{ rule: 'sec:a', total_dismissals: 3, unique_scans: 2, unique_ips: 3, first_seen_at: '2026-11-01T00:00:00Z', last_seen_at: '2026-11-02T00:00:00Z' }];
      return { ok: true, status: 200, json: async () => ({ rows }) };
    };
    const statsByRule = makeStatsByRule({
      databaseUrl: 'postgres://u:p@ep-cool-123.eu.neon.tech/db',
      fetchImpl,
      env: {},
    });
    const rows = await statsByRule(90, 100);
    assert.equal(fetched.length, 2);
    assert.equal(fetched[0].url, 'https://ep-cool-123.eu.neon.tech/sql');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].rule, 'sec:a');
    assert.deepEqual(rows[0].reasonBreakdown, { 'false-positive': 3 });
  });
});

// Real local PostgreSQL 16+ integration proof (no mocks).
const pg = startLocalPg();
const skip = pg.available ? false : `not checked: ${pg.reason}`;
if (skip) process.stdout.write(`# dismissals-reader-pg: ${skip}\n`);

const required = process.env.GATETEST_REQUIRE_PG === '1';
const pgSuite = !skip
  ? describe
  : (name) => (required
    ? it(name, () => { assert.fail(`GATETEST_REQUIRE_PG=1 but ${skip}`); })
    : it(name, { skip }, () => {}));

pgSuite('dismissals-reader — real box-local PostgreSQL integration control pairs', () => {
  after(async () => {
    await closePools();
    pg.stop();
  });

  it('negative control: missing finding_dismissals table fails closed as NOT CHECKED', async () => {
    const report = await CC.calibrate({ env: { DATABASE_URL: pg.url }, sinceDays: 90 });
    assert.equal(report.status, 'NOT CHECKED');
    assert.equal(report.rulesAnalysed, 0);
    assert.equal(report.notChecked.length, 1);
    assert.match(report.notChecked[0].reason, /finding_dismissals/);
  });

  describe('after real schema migrations', () => {
    before(async () => {
      const adapter = fromUrl(pg.url, { ...process.env, GATETEST_DB_DRIVER: 'pg' });
      const res = await runMigrations(adapter, MIGRATIONS_DIR);
      assert.equal(res.status, 'applied');
    });

    it('checked zero on empty finding_dismissals table', async () => {
      const report = await CC.calibrate({ env: { DATABASE_URL: pg.url }, sinceDays: 90 });
      assert.equal(report.status, 'PASSED');
      assert.deepEqual(report.notChecked, []);
      assert.equal(report.rulesAnalysed, 0);
      assert.equal(report.sampleCount, 0);
    });

    it('reads grouped rule stats, reasonBreakdown, respects sinceDays, calibrates end-to-end, and leaks zero connections', async () => {
      await pg.sql`INSERT INTO finding_dismissals (ts, scan_id, rule, reason, ip) VALUES
        (NOW() - INTERVAL '2 days', 's1', 'security:noisy-rule', 'false-positive', '10.0.0.1'),
        (NOW() - INTERVAL '2 days', 's2', 'security:noisy-rule', 'false-positive', '10.0.0.2'),
        (NOW() - INTERVAL '1 day',  's3', 'security:noisy-rule', 'false-positive', '10.0.0.3'),
        (NOW() - INTERVAL '1 day',  's3', 'security:noisy-rule', 'false-positive', '10.0.0.4'),
        (NOW() - INTERVAL '1 day',  's4', 'security:noisy-rule', NULL,             '10.0.0.4'),
        (NOW() - INTERVAL '3 days', 's5', 'style:minor',         'intended',       '10.0.0.5'),
        (NOW() - INTERVAL '120 days', 's-old', 'security:stale-rule', 'false-positive', '10.0.0.9')`;

      const statsByRule = makeStatsByRule({ databaseUrl: pg.url, env: {} });
      const stats = await statsByRule(90, 200);

      assert.equal(stats.length, 2, 'rows older than 90 days must be excluded');
      assert.equal(stats[0].rule, 'security:noisy-rule');
      assert.equal(stats[0].totalDismissals, 5);
      assert.equal(stats[0].uniqueScans, 4);
      assert.equal(stats[0].uniqueIps, 4);
      assert.deepEqual(stats[0].reasonBreakdown, { 'false-positive': 4, unknown: 1 });
      assert.ok(stats[0].firstSeenAt instanceof Date);
      assert.ok(stats[0].lastSeenAt instanceof Date);

      assert.equal(stats[1].rule, 'style:minor');
      assert.equal(stats[1].totalDismissals, 1);
      assert.deepEqual(stats[1].reasonBreakdown, { intended: 1 });

      // Full end-to-end confidence-calibrator run against the real box-local PostgreSQL server.
      const report = await CC.calibrate({ env: { DATABASE_URL: pg.url }, sinceDays: 90 });
      assert.equal(report.status, 'PASSED');
      assert.deepEqual(report.notChecked, []);
      assert.equal(report.rulesAnalysed, 2);
      assert.equal(report.sampleCount, 6);
      assert.equal(report.recommendations.length, 1);
      assert.equal(report.recommendations[0].rule, 'security:noisy-rule');
      assert.equal(report.recommendations[0].kind, 'downgrade-severity');
      assert.equal(report.recommendations[0].fpRatio, 0.8);
      assert.equal(report.recommendations[0].weight, 0.2);

      // Verify zero leaked connections left open on the real PostgreSQL server.
      const [active] = await pg.sql`SELECT COUNT(*)::int AS n FROM pg_stat_activity WHERE application_name = 'gatetest-calibrator'`;
      assert.equal(active.n, 0, 'dismissals-reader must close its PG client in finally');
    });
  });
});
