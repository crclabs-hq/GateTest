'use strict';

// =============================================================================
// GT-F.260 (KI 195): partial index on scan_queue(started_at DESC) WHERE started_at IS NOT NULL
// Fast migration-contract + control-pair checks (no PostgreSQL required).
// The 50k-row real-PostgreSQL EXPLAIN control pair lives in
// tests/heavy/scan-queue-started-at-index-pg.test.js.
// =============================================================================

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runMigrations, listMigrations } = require('../website/app/lib/migrate/runner');
const SqlMigrationsModule = require('../src/modules/sql-migrations');
const { diffConfig } = require('./helpers/migration-diff');

const ROOT = path.resolve(__dirname, '..');
const SCHEMA_DIR = path.join(ROOT, 'website', 'migrations', 'schema');
const MIGRATION_NAME = '0014_scan_queue_started_at_partial_index';
const MIGRATION_VERSION = 14;
const MIGRATION_FILE = path.join(SCHEMA_DIR, `${MIGRATION_NAME}.sql`);
const STORE_FILE = path.join(ROOT, 'website', 'app', 'lib', 'scan-queue-store.js');

const tmpDirs = [];
function makeTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function fakeAdapter() {
  const ledger = new Map();
  const txs = [];
  return {
    txs,
    ledger,
    async query(text) {
      if (/FROM schema_migrations/.test(text)) {
        return [...ledger.entries()].map(([version, v]) => ({ version, ...v }));
      }
      return [];
    },
    async transaction(statements) {
      txs.push(statements);
      const ins = statements.find((s) => /INSERT INTO schema_migrations/.test(s.text));
      if (ins) ledger.set(ins.params[0], { name: ins.params[1], checksum: ins.params[2] });
    },
  };
}

describe('GT-F.260: migration 0014 partial index on scan_queue(started_at)', () => {
  it('is registered sequentially in website/migrations/schema/ as a single transactional DDL block', () => {
    const files = listMigrations(SCHEMA_DIR);
    const m = files.find((f) => f.name === MIGRATION_NAME);
    assert.ok(m, `expected ${MIGRATION_NAME}.sql in website/migrations/schema/`);
    assert.equal(m.version, MIGRATION_VERSION);
    assert.deepEqual(
      files.map((f) => f.version),
      Array.from({ length: files.length }, (_, i) => i + 1),
      'schema migrations must be strictly sequential with no duplicate or gapped versions',
    );
    assert.equal(m.noTransaction, false, 'runner wraps each file in a transaction; CONCURRENTLY is disallowed');
    assert.equal(m.blocks.length, 1);
    assert.match(
      m.blocks[0],
      /^CREATE INDEX IF NOT EXISTS idx_scan_queue_started_at ON scan_queue \(started_at DESC\) WHERE started_at IS NOT NULL$/i,
    );
  });

  it('control: a duplicate migration version in schema/ is rejected as duplicate_version / not_checked', async () => {
    const dupDir = makeTmp('gt-f260-dup-');
    for (const f of fs.readdirSync(SCHEMA_DIR).filter((n) => /^\d{4}_.*\.sql$/.test(n))) {
      fs.copyFileSync(path.join(SCHEMA_DIR, f), path.join(dupDir, f));
    }
    fs.copyFileSync(MIGRATION_FILE, path.join(dupDir, '0012_scan_queue_started_at_partial_index.sql'));
    assert.throws(
      () => listMigrations(dupDir),
      (err) => err && err.code === 'duplicate_version' && /version 0012/.test(err.message),
    );
    const res = await runMigrations(fakeAdapter(), dupDir);
    assert.equal(res.status, 'not_checked');
    assert.equal(res.code, 'duplicate_version');
  });

  it('matches the fairness CTE predicate and sort order in scan-queue-store.js', () => {
    const storeSrc = fs.readFileSync(STORE_FILE, 'utf8');
    assert.match(storeSrc, /WHERE q\.started_at IS NOT NULL\s+ORDER BY q\.started_at DESC/i);
    assert.doesNotMatch(storeSrc, /CREATE INDEX/i, 'DDL belongs in website/migrations/schema/, never inline in the store');
  });

  it('applies cleanly on top of 0001..0013 via runMigrations and is idempotent on rerun', async () => {
    const preDir = makeTmp('gt-f260-pre-');
    for (const f of fs.readdirSync(SCHEMA_DIR).filter((n) => /^\d{4}_/.test(n) && Number(n.slice(0, 4)) < MIGRATION_VERSION)) {
      fs.copyFileSync(path.join(SCHEMA_DIR, f), path.join(preDir, f));
    }
    const adapter = fakeAdapter();
    const first = await runMigrations(adapter, preDir);
    assert.equal(first.status, 'applied');
    assert.equal(first.applied.length, MIGRATION_VERSION - 1);

    fs.copyFileSync(MIGRATION_FILE, path.join(preDir, `${MIGRATION_NAME}.sql`));
    const upgrade = await runMigrations(adapter, preDir);
    assert.equal(upgrade.status, 'applied');
    assert.deepEqual(upgrade.applied, [MIGRATION_NAME]);
    assert.equal(adapter.ledger.get(MIGRATION_VERSION).name, MIGRATION_NAME);

    const second = await runMigrations(adapter, preDir);
    assert.equal(second.status, 'current');
    assert.deepEqual(second.applied, []);
  });

  it('control pair: sql-migrations reports 0 errors on migration 0014 and catches a planted CONCURRENTLY-in-transaction error', async () => {
    const runSql = async (root) => {
      const result = { checks: [], addCheck(name, passed, details = {}) { this.checks.push({ name, passed, ...details }); } };
      await new SqlMigrationsModule().run(result, diffConfig(root));
      return result;
    };

    const cleanRoot = makeTmp('gt-f260-sql-ok-');
    const migDir = path.join(cleanRoot, 'website', 'migrations', 'schema');
    fs.mkdirSync(migDir, { recursive: true });
    fs.copyFileSync(MIGRATION_FILE, path.join(migDir, `${MIGRATION_NAME}.sql`));
    const okRes = await runSql(cleanRoot);
    const okErrors = okRes.checks.filter((c) => c.severity === 'error');
    assert.deepEqual(okErrors, [], `unexpected sql-migrations errors: ${JSON.stringify(okErrors)}`);

    const badRoot = makeTmp('gt-f260-sql-bad-');
    const badDir = path.join(badRoot, 'website', 'migrations', 'schema');
    fs.mkdirSync(badDir, { recursive: true });
    fs.writeFileSync(
      path.join(badDir, `${MIGRATION_NAME}.sql`),
      'BEGIN;\nCREATE INDEX CONCURRENTLY idx_scan_queue_started_at ON scan_queue (started_at DESC) WHERE started_at IS NOT NULL;\nCOMMIT;\n',
    );
    const badRes = await runSql(badRoot);
    const badErrors = badRes.checks.filter((c) => c.severity === 'error');
    assert.ok(badErrors.length >= 1, 'control: CONCURRENTLY inside BEGIN must be flagged as an error');
  });
});
