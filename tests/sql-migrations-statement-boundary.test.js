'use strict';

/**
 * Control-pair regression tests for SQL migration statement boundaries and `IS NOT NULL` predicates.
 *
 * Root cause: migration runners that delimit statements with comments (`--#`, `--> statement-breakpoint`,
 * `-- +goose StatementEnd`) or omit semicolons between top-level DDL statements previously bled across
 * statement boundaries inside `readAddColumn`, causing a later partial index `WHERE col IS NOT NULL` to
 * trigger a false `sql:add-notnull-no-default` on an earlier nullable `ALTER TABLE ... ADD COLUMN`.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const SqlMigrationsModule = require('../src/modules/sql-migrations');
const { analyzeSql } = require('../src/core/migration-history');
const { diffConfig } = require('./helpers/migration-diff');

const REPO_ROOT = path.resolve(__dirname, '..');

function makeResult() {
  return {
    checks: [],
    addCheck(name, passed, details = {}) {
      this.checks.push({ name, passed, ...details });
    },
  };
}

async function scanSql(tmp, sqlText, rel = 'migrations/0001_test.sql') {
  const abs = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, sqlText);
  const result = makeResult();
  await new SqlMigrationsModule().run(result, diffConfig(tmp, [rel]));
  return result.checks;
}

const byPrefix = (checks, prefix) => checks.filter((c) => !c.passed && c.name.startsWith(prefix));

describe('sqlMigrations — statement boundaries and IS NOT NULL control pairs', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-sql-bound-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('QUIET control 1: nullable ADD COLUMN followed by --# / --> statement-breakpoint / -- +goose StatementEnd and WHERE ... IS NOT NULL produces 0 add-notnull-no-default findings', async () => {
    const delimiters = [
      '--#',
      '--# no-transaction',
      '--> statement-breakpoint',
      '-- +goose StatementEnd',
      '-- +migrate StatementEnd',
      '', // no delimiter and no semicolon, just newline before CREATE UNIQUE INDEX
    ];
    for (const delim of delimiters) {
      const sql = [
        'ALTER TABLE scan_queue ADD COLUMN IF NOT EXISTS runtime_status TEXT, ADD COLUMN IF NOT EXISTS runtime_payload JSONB, ADD COLUMN IF NOT EXISTS runtime_completed_at TIMESTAMPTZ',
        delim,
        'CREATE INDEX IF NOT EXISTS idx_scans_status ON scans(status)',
        delim,
        'CREATE UNIQUE INDEX IF NOT EXISTS idx_adoption_events_subject ON adoption_events (event, subject) WHERE subject IS NOT NULL',
      ].filter((line) => line !== '' || delim === '').join('\n');

      const checks = await scanSql(tmp, sql, 'migrations/0001_delim.sql');
      assert.deepStrictEqual(
        byPrefix(checks, 'sql:add-notnull-no-default:'),
        [],
        `delimiter ${JSON.stringify(delim)} must not bleed into WHERE subject IS NOT NULL`,
      );
    }
  });

  it('QUIET control 2: scanning real website/migrations/schema/0001_baseline.sql produces 0 sql:add-notnull-no-default errors', async () => {
    const baselinePath = path.join(REPO_ROOT, 'website', 'migrations', 'schema', '0001_baseline.sql');
    const baselineSql = fs.readFileSync(baselinePath, 'utf8');

    const analysis = analyzeSql(baselineSql);
    const addNotNullEvents = analysis.destructive.filter((ev) => ev.rule === 'add-notnull-no-default' && !ev.excused);
    assert.deepStrictEqual(addNotNullEvents, [], 'baseline must have 0 unexcused add-notnull-no-default events');

    const checks = await scanSql(tmp, baselineSql, 'website/migrations/schema/0001_baseline.sql');
    assert.deepStrictEqual(
      byPrefix(checks, 'sql:add-notnull-no-default:'),
      [],
      'SqlMigrationsModule must report 0 add-notnull-no-default findings on real 0001_baseline.sql',
    );
  });

  it('FIRE control 1: true ADD COLUMN ... NOT NULL without DEFAULT after --# or --> statement-breakpoint still fires', async () => {
    for (const delim of ['--#', '--> statement-breakpoint', '-- +goose StatementEnd']) {
      const sql = [
        'CREATE INDEX IF NOT EXISTS idx_a ON t (a)',
        delim,
        'ALTER TABLE t ADD COLUMN c TEXT NOT NULL',
        delim,
        'CREATE INDEX IF NOT EXISTS idx_b ON t (b)',
      ].join('\n');

      const checks = await scanSql(tmp, sql, 'migrations/0002_fire_delim.sql');
      const hits = byPrefix(checks, 'sql:add-notnull-no-default:');
      assert.strictEqual(hits.length, 1, `expected 1 finding with delimiter ${delim}`);
      assert.strictEqual(hits[0].severity, 'error');
      assert.strictEqual(hits[0].line, 3);
    }
  });

  it('FIRE control 2: multi-column ALTER TABLE where 2nd ADD COLUMN has NOT NULL without DEFAULT still fires', async () => {
    const sql = 'ALTER TABLE t ADD COLUMN a TEXT, ADD COLUMN b TEXT NOT NULL';
    const checks = await scanSql(tmp, sql, 'migrations/0003_multi_add.sql');
    const hits = byPrefix(checks, 'sql:add-notnull-no-default:');
    assert.strictEqual(hits.length, 1);
    assert.strictEqual(hits[0].severity, 'error');
  });

  it('QUIET control 3: ADD COLUMN ... NOT NULL DEFAULT does not fire add-notnull-no-default', async () => {
    const sql = [
      "ALTER TABLE t ADD COLUMN c TEXT NOT NULL DEFAULT 'x'",
      '--#',
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_t_c ON t (c) WHERE c IS NOT NULL',
    ].join('\n');
    const checks = await scanSql(tmp, sql, 'migrations/0004_default.sql');
    assert.deepStrictEqual(byPrefix(checks, 'sql:add-notnull-no-default:'), []);
  });

  it('QUIET / FIRE control pair: CHECK (col IS NOT NULL ...) on a nullable column stays quiet, while CHECK (...) NOT NULL fires', async () => {
    const nullableWithCheck = "ALTER TABLE users ADD COLUMN verified_at TIMESTAMPTZ CHECK (verified_at IS NOT NULL OR status = 'pending');";
    assert.deepStrictEqual(
      byPrefix(await scanSql(tmp, nullableWithCheck, 'migrations/0005_check_quiet.sql'), 'sql:add-notnull-no-default:'),
      [],
    );

    const notNullWithCheck = "ALTER TABLE users ADD COLUMN handle TEXT CHECK (handle <> '') NOT NULL;";
    const hits = byPrefix(await scanSql(tmp, notNullWithCheck, 'migrations/0006_check_fire.sql'), 'sql:add-notnull-no-default:');
    assert.strictEqual(hits.length, 1);
    assert.strictEqual(hits[0].severity, 'error');
  });

  it('FIRE control 3: wrapped column clauses (WITH TIME ZONE, ON DELETE CASCADE) before NOT NULL still fire', async () => {
    const wrappedCases = [
      'ALTER TABLE events ADD COLUMN occurred_at TIMESTAMP\nWITH TIME ZONE NOT NULL;',
      'ALTER TABLE orders ADD COLUMN user_id INT REFERENCES users(id)\nON DELETE CASCADE NOT NULL;',
      'ALTER TABLE orders ADD COLUMN parent_id INT REFERENCES orders(id) ON\nDELETE SET NULL NOT NULL;',
    ];
    for (const sql of wrappedCases) {
      const hits = byPrefix(await scanSql(tmp, sql, 'migrations/0007_wrapped.sql'), 'sql:add-notnull-no-default:');
      assert.strictEqual(hits.length, 1, `must still fire on: ${sql}`);
    }
  });

  it('FIRE control 4: MySQL --1 non-comment recall stays intact alongside breakpoint comments', async () => {
    const checks = await scanSql(tmp, 'SELECT 1--1; DROP TABLE users;', 'migrations/0008_mysql_dash.sql');
    assert.strictEqual(byPrefix(checks, 'sql:drop-table:').length, 1);
  });
});
