'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('assert').strict;
const fs = require('fs');
const path = require('path');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');
const {
  computeMigrationChecksum,
  discoverSchemaMigrations,
  planPendingMigrations,
  auditInlineDdlSprawl,
} = require('../src/core/schema-migration-runner');

const REAL_SCHEMA_DIR = path.join(__dirname, '..', 'website', 'migrations', 'schema');
const createdDirs = [];

function createFixtureDir(files) {
  const dir = makeTempDir('gt-4-3-mig-');
  createdDirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), content, 'utf8');
  }
  return dir;
}

afterEach(() => {
  for (const dir of createdDirs.splice(0)) removeTempDir(dir);
});

describe('discoverSchemaMigrations (GT-4.3)', () => {
  it('validates the real repository website/migrations/schema/ files', () => {
    const res = discoverSchemaMigrations(REAL_SCHEMA_DIR);
    assert.equal(res.status, 'PASSED');
    assert.deepEqual(res.violations, []);
    assert.ok(res.migrations.length >= 11, `expected >= 11 real migrations, got ${res.migrations.length}`);
    assert.equal(res.migrations[0].filename, '0001_baseline.sql');
    res.migrations.forEach((m, idx) => {
      assert.equal(m.version, idx + 1);
      assert.match(m.sha256, /^[0-9a-f]{64}$/);
    });
  });

  it('normalizes CRLF/LF checksums and returns strictly ordered migrations for clean fixtures', () => {
    assert.equal(computeMigrationChecksum('SELECT 1;\n'), computeMigrationChecksum('SELECT 1;\r\n'));
    const dir = createFixtureDir({
      '0002_second.sql': 'ALTER TABLE demo ADD COLUMN note TEXT;\n',
      '0001_first.sql': 'CREATE TABLE demo (id INT);\r\n',
    });
    const res = discoverSchemaMigrations(dir);
    assert.equal(res.status, 'PASSED');
    assert.deepEqual(res.migrations.map((m) => m.filename), ['0001_first.sql', '0002_second.sql']);
  });

  it('blocks duplicate versions, gaps, bad filenames, empty SQL, and empty directories', () => {
    const dup = discoverSchemaMigrations(createFixtureDir({ '0001_a.sql': 'SELECT 1;\n', '0001_b.sql': 'SELECT 2;\n' }));
    assert.equal(dup.status, 'BLOCKED');
    assert.ok(dup.violations.some((v) => v.code === 'duplicate_version' && v.version === 1));

    const gap = discoverSchemaMigrations(createFixtureDir({ '0001_a.sql': 'SELECT 1;\n', '0003_c.sql': 'SELECT 3;\n' }));
    assert.equal(gap.status, 'BLOCKED');
    assert.ok(gap.violations.some((v) => v.code === 'version_gap' && v.expectedVersion === 2));

    const badName = discoverSchemaMigrations(createFixtureDir({ '0001_ok.sql': 'SELECT 1;\n', 'bad-name.sql': 'SELECT 2;\n' }));
    assert.equal(badName.status, 'BLOCKED');
    assert.ok(badName.violations.some((v) => v.code === 'invalid_filename' && v.filename === 'bad-name.sql'));

    const emptySql = discoverSchemaMigrations(createFixtureDir({ '0001_comments_only.sql': '-- only comments\n/* nothing */\n' }));
    assert.equal(emptySql.status, 'BLOCKED');
    assert.ok(emptySql.violations.some((v) => v.code === 'empty_migration'));

    const emptyDir = discoverSchemaMigrations(createFixtureDir({}));
    assert.equal(emptyDir.status, 'BLOCKED');
    assert.ok(emptyDir.violations.some((v) => v.code === 'empty_directory'));
  });

  it('returns NOT CHECKED for unreadable or missing directories', () => {
    const missing = discoverSchemaMigrations(path.join(REAL_SCHEMA_DIR, '__does_not_exist__'));
    assert.equal(missing.status, 'NOT CHECKED');
    assert.equal(missing.violations[0].code, 'unreadable_dir');
    assert.equal(discoverSchemaMigrations(null).status, 'NOT CHECKED');
  });
});

describe('planPendingMigrations (GT-4.3)', () => {
  it('plans ordered pending migrations for fresh, partial, and up-to-date databases', () => {
    const discovered = discoverSchemaMigrations(createFixtureDir({
      '0001_init.sql': 'CREATE TABLE t1 (id INT);\n',
      '0002_idx.sql': 'CREATE INDEX t1_idx ON t1 (id);\n',
      '0003_col.sql': 'ALTER TABLE t1 ADD COLUMN name TEXT;\n',
    }));
    const fresh = planPendingMigrations({ discovered, appliedRecords: [] });
    assert.equal(fresh.status, 'PASSED');
    assert.equal(fresh.upToDate, false);
    assert.deepEqual(fresh.pending.map((m) => m.version), [1, 2, 3]);

    const partial = planPendingMigrations({
      discovered,
      appliedRecords: [{ version: 1, filename: '0001_init.sql', sha256: discovered.migrations[0].sha256, appliedAt: '2026-12-01T00:00:00Z' }],
    });
    assert.equal(partial.status, 'PASSED');
    assert.equal(partial.currentVersion, 1);
    assert.equal(partial.targetVersion, 3);
    assert.deepEqual(partial.pending.map((m) => m.version), [2, 3]);

    const allApplied = discovered.migrations.map((m) => ({
      version: m.version, filename: m.filename, sha256: m.sha256, appliedAt: '2026-12-01T00:00:00Z',
    }));
    const current = planPendingMigrations({ discovered, appliedRecords: allApplied });
    assert.equal(current.status, 'PASSED');
    assert.equal(current.upToDate, true);
    assert.deepEqual(current.pending, []);
  });

  it('blocks checksum drift, missing applied migrations, and out-of-order insertions', () => {
    const discovered = discoverSchemaMigrations(createFixtureDir({
      '0001_init.sql': 'CREATE TABLE t1 (id INT, edited BOOLEAN);\n',
      '0002_idx.sql': 'CREATE INDEX t1_idx ON t1 (id);\n',
    }));
    const drifted = planPendingMigrations({
      discovered,
      appliedRecords: [{ version: 1, filename: '0001_init.sql', sha256: '0'.repeat(64), appliedAt: '2026-11-01T00:00:00Z' }],
    });
    assert.equal(drifted.status, 'BLOCKED');
    assert.deepEqual(drifted.pending, []);
    assert.equal(drifted.drifted.length, 1);
    assert.equal(drifted.drifted[0].version, 1);
    assert.equal(drifted.drifted[0].expectedSha256, '0'.repeat(64));

    const missing = planPendingMigrations({
      discovered,
      appliedRecords: [
        { version: 1, filename: '0001_init.sql', sha256: discovered.migrations[0].sha256, appliedAt: '2026-11-01T00:00:00Z' },
        { version: 2, filename: '0002_idx.sql', sha256: discovered.migrations[1].sha256, appliedAt: '2026-11-02T00:00:00Z' },
        { version: 3, filename: '0003_deleted.sql', sha256: 'a'.repeat(64), appliedAt: '2026-11-03T00:00:00Z' },
      ],
    });
    assert.equal(missing.status, 'BLOCKED');
    assert.equal(missing.missing.length, 1);
    assert.equal(missing.missing[0].version, 3);

    const outOfOrder = planPendingMigrations({
      discovered: [
        { version: 1, filename: '0001_a.sql', sha256: '1'.repeat(64) },
        { version: 2, filename: '0002_b.sql', sha256: '2'.repeat(64) },
        { version: 3, filename: '0003_c.sql', sha256: '3'.repeat(64) },
      ],
      appliedRecords: [
        { version: 1, filename: '0001_a.sql', sha256: '1'.repeat(64), appliedAt: '2026-11-01T00:00:00Z' },
        { version: 3, filename: '0003_c.sql', sha256: '3'.repeat(64), appliedAt: '2026-11-03T00:00:00Z' },
      ],
    });
    assert.equal(outOfOrder.status, 'BLOCKED');
    assert.ok(outOfOrder.violations.some((v) => v.code === 'out_of_order_pending' && v.version === 2));
  });

  it('propagates NOT CHECKED when discovery failed or appliedRecords is invalid', () => {
    const unreadable = discoverSchemaMigrations('/nonexistent/gt-4-3/path');
    assert.equal(planPendingMigrations({ discovered: unreadable, appliedRecords: [] }).status, 'NOT CHECKED');
    assert.equal(planPendingMigrations({ discovered: [], appliedRecords: null }).status, 'NOT CHECKED');
  });
});

describe('auditInlineDdlSprawl (GT-4.3 control pair)', () => {
  it('blocks scattered CREATE TABLE IF NOT EXISTS statements outside website/migrations/', () => {
    const res = auditInlineDdlSprawl([
      { path: 'website/app/lib/leaky-store.js', content: 'const q = `CREATE TABLE IF NOT EXISTS leaky_events (id INT)`;\n' },
      { path: 'website/app/lib/multiline.ts', content: 'const ok = 1;\nconst ddl = `\n  create table\n  if not exists multi_tbl (id INT)\n`;\n' },
    ]);
    assert.equal(res.status, 'BLOCKED');
    assert.equal(res.sprawlSites.length, 2);
    assert.equal(res.sprawlSites[0].path, 'website/app/lib/leaky-store.js');
    assert.equal(res.sprawlSites[0].line, 1);
    assert.equal(res.sprawlSites[0].table, 'leaky_events');
    assert.equal(res.sprawlSites[1].line, 3);
    assert.equal(res.sprawlSites[1].table, 'multi_tbl');
  });

  it('stays quiet on canonical migrations, comments, and clean stores, and returns NOT CHECKED on bad input', () => {
    const clean = auditInlineDdlSprawl([
      { path: 'website/migrations/schema/0001_baseline.sql', content: 'CREATE TABLE IF NOT EXISTS ok_tbl (id INT);\n' },
      { path: 'website/app/lib/comments.js', content: '// CREATE TABLE IF NOT EXISTS c1 (id INT)\n/* CREATE TABLE IF NOT EXISTS c2 (id INT) */\nconst x = 1; // CREATE TABLE IF NOT EXISTS c3 (id INT)\nconst sql = `\n  -- CREATE TABLE IF NOT EXISTS c4 (id INT)\n  SELECT 1\n`;\n' },
      { path: 'website/app/lib/clean-store.ts', content: 'export async function load(db) { return db.query("SELECT id FROM scan_queue"); }\n' },
    ]);
    assert.equal(clean.status, 'PASSED');
    assert.deepEqual(clean.sprawlSites, []);
    assert.equal(clean.scannedCount, 2);
    assert.equal(auditInlineDdlSprawl(null).status, 'NOT CHECKED');
    assert.equal(auditInlineDdlSprawl([{ path: 'a.js', content: null }]).status, 'NOT CHECKED');
  });
});
