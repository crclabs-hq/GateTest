// Fast tests for the migration runner (ADR-003 stage 1): ordering, gap and
// duplicate detection, the `--#` separator, checksum drift, the adapter contract
// against a fake driver, and the three-state output. The same behaviours on a
// real PostgreSQL are tests/heavy/db-migrate-pg.test.js.

'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { runMigrations, listMigrations, parseBlocks, checksumOf, LOCK_KEY } = require('../website/app/lib/migrate/runner');
const { fromSql } = require('../website/app/lib/migrate/adapter');
const { main, DEFAULT_DIR } = require('../scripts/db-migrate');

const dirs = [];
function migrations(files) {
  const dir = makeTempDir('gt-runner-');
  dirs.push(dir);
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
  return dir;
}
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

/** An in-memory stand-in that records every transaction and keeps the ledger. */
function fakeAdapter({ failOn, raceOn } = {}) {
  const ledger = new Map();
  const txs = [];
  return {
    ledger,
    txs,
    async query(text) {
      if (/FROM schema_migrations/.test(text)) return [...ledger].map(([version, v]) => ({ version, ...v }));
      return [];
    },
    async transaction(statements) {
      txs.push(statements);
      const insert = statements.find((s) => /INSERT INTO schema_migrations/.test(s.text));
      if (failOn && statements.some((s) => s.text.includes(failOn))) throw new Error('syntax error near boom');
      if (insert) {
        const [version, name, checksum] = insert.params;
        if (raceOn === version) {
          ledger.set(version, { name, checksum });
          throw Object.assign(new Error('duplicate key'), { code: '23505' });
        }
        ledger.set(version, { name, checksum });
      }
    },
  };
}

const TWO = { '0001_a.sql': 'CREATE TABLE IF NOT EXISTS a (id INT)\n--#\nCREATE INDEX IF NOT EXISTS a_i ON a (id)\n', '0002_b.sql': 'CREATE TABLE IF NOT EXISTS b (id INT)\n' };

describe('parseBlocks', () => {
  it('splits on a line --# and keeps each statement whole', () => {
    const { blocks } = parseBlocks('-- header\n--#\nCREATE TABLE a (\n  id INT\n)\n--#\nCREATE INDEX i ON a (id)\n');
    assert.equal(blocks.length, 2);
    assert.match(blocks[0], /^CREATE TABLE a \(\n {2}id INT\n\)$/);
  });
  it('drops comment-only blocks and flags --# no-transaction', () => {
    const r = parseBlocks('-- only a comment\n--# no-transaction\nCREATE INDEX CONCURRENTLY i ON a (id)\n');
    assert.equal(r.blocks.length, 1);
    assert.equal(r.noTransaction, true);
    assert.equal(parseBlocks('SELECT 1\n').noTransaction, false);
  });
  it('a CRLF checkout has the same checksum as LF', () => {
    assert.equal(checksumOf('a\r\nb\r\n'), checksumOf('a\nb\n'));
    assert.notEqual(checksumOf('a\nb\n'), checksumOf('a\nc\n'));
  });
});

describe('listMigrations', () => {
  it('returns files in version order', () => {
    const files = listMigrations(migrations({ '0002_b.sql': 'SELECT 2', '0001_a.sql': 'SELECT 1', 'README.md': 'x' }));
    assert.deepEqual(files.map((f) => f.name), ['0001_a', '0002_b']);
  });
  it('refuses a gap, naming the expected version', () => {
    assert.throws(() => listMigrations(migrations({ '0001_a.sql': 'SELECT 1', '0003_c.sql': 'SELECT 3' })), /expected 0002, found 0003_c\.sql/);
  });
  it('refuses a duplicate version, naming both files', () => {
    assert.throws(() => listMigrations(migrations({ '0001_a.sql': 'SELECT 1', '0001_b.sql': 'SELECT 2' })), /0001_a\.sql and 0001_b\.sql|0001_b\.sql and 0001_a\.sql/);
  });
  it('refuses an empty or missing directory', () => {
    assert.throws(() => listMigrations(migrations({})), /no migration files/);
    assert.throws(() => listMigrations(path.join(migrations({}), 'absent')), /unreadable/);
  });
  it('the shipped baseline directory is a valid migration tree starting at 0001', () => {
    const files = listMigrations(DEFAULT_DIR);
    assert.equal(files[0].name, '0001_baseline');
    assert.ok(files[0].blocks.length > 100);
    assert.equal(files[0].noTransaction, false);
  });
});

describe('runMigrations', () => {
  it('applies pending files in order, each as lock, blocks, ledger insert', async () => {
    const a = fakeAdapter();
    const r = await runMigrations(a, migrations(TWO));
    assert.equal(r.status, 'applied');
    assert.deepEqual(r.applied, ['0001_a', '0002_b']);
    const migrationTxs = a.txs.filter((t) => t.some((s) => /INSERT INTO schema_migrations/.test(s.text)));
    assert.equal(migrationTxs.length, 2);
    for (const t of migrationTxs) {
      assert.equal(t[0].text, `SELECT pg_advisory_xact_lock(${LOCK_KEY})`);
      assert.match(t[t.length - 1].text, /^INSERT INTO schema_migrations/);
    }
    assert.equal(migrationTxs[0].length, 4, 'lock + 2 blocks + insert');
  });

  it('a second run is current and applies nothing', async () => {
    const a = fakeAdapter();
    const dir = migrations(TWO);
    await runMigrations(a, dir);
    const before = a.txs.length;
    const r = await runMigrations(a, dir);
    assert.equal(r.status, 'current');
    assert.deepEqual(r.applied, []);
    assert.equal(a.txs.length - before, 1, 'only the ledger-ensure transaction');
  });

  it('refuses checksum drift by name and applies nothing after it', async () => {
    const a = fakeAdapter();
    const dir = migrations(TWO);
    await runMigrations(a, dir);
    fs.writeFileSync(path.join(dir, '0001_a.sql'), 'CREATE TABLE IF NOT EXISTS a (id BIGINT)\n');
    fs.writeFileSync(path.join(dir, '0003_c.sql'), 'SELECT 3\n');
    const r = await runMigrations(a, dir);
    assert.equal(r.status, 'not_checked');
    assert.equal(r.code, 'checksum_drift');
    assert.match(r.notChecked[0], /0001_a changed after it was applied/);
    assert.equal(a.ledger.has(3), false);
  });

  it('a failing migration is not_checked, not a pass, and writes no ledger row', async () => {
    const a = fakeAdapter({ failOn: 'boom' });
    const r = await runMigrations(a, migrations({ '0001_a.sql': 'CREATE TABLE IF NOT EXISTS ok (id INT)\n--#\nSELECT boom\n' }));
    assert.equal(r.status, 'not_checked');
    assert.equal(r.code, 'apply_failed');
    assert.equal(a.ledger.size, 0);
  });

  it('losing the race to a peer with the same checksum is success, reported as peer', async () => {
    const a = fakeAdapter({ raceOn: 1 });
    const r = await runMigrations(a, migrations({ '0001_a.sql': 'SELECT 1\n' }));
    assert.equal(r.status, 'current');
    assert.deepEqual(r.peer, ['0001_a']);
    assert.deepEqual(r.applied, []);
  });

  it('a unique violation from a peer with a DIFFERENT checksum is not_checked', async () => {
    const a = fakeAdapter({ raceOn: 1 });
    const origTx = a.transaction.bind(a);
    a.transaction = async (s) => { try { await origTx(s); } finally { if (a.ledger.has(1)) a.ledger.get(1).checksum = 'someone-else'; } };
    const r = await runMigrations(a, migrations({ '0001_a.sql': 'SELECT 1\n' }));
    assert.equal(r.status, 'not_checked');
  });

  it('an unreadable ledger or directory is not_checked with the reason', async () => {
    const broken = { async query() { throw new Error('connection refused'); }, async transaction() { throw new Error('connection refused'); } };
    const r = await runMigrations(broken, migrations(TWO));
    assert.equal(r.status, 'not_checked');
    assert.equal(r.code, 'ledger_unreadable');
    assert.match(r.notChecked[0], /connection refused/);
    const g = await runMigrations(fakeAdapter(), migrations({ '0001_a.sql': 'SELECT 1', '0004_x.sql': 'SELECT 1' }));
    assert.equal(g.code, 'gap');
  });

  it('a --# no-transaction file is refused as not_checked, never run in a transaction', async () => {
    const a = fakeAdapter();
    const r = await runMigrations(a, migrations({ '0001_a.sql': '--# no-transaction\nCREATE INDEX CONCURRENTLY i ON a (id)\n' }));
    assert.equal(r.status, 'not_checked');
    assert.match(r.notChecked[0], /needs a session/);
    assert.equal(a.ledger.size, 0);
  });
});

describe('adapter over the driver client (fake driver)', () => {
  function fakeSql() {
    const calls = { query: [], batches: [] };
    const sql = { query: (text, params) => { const q = { text, params }; calls.query.push(q); return q; }, transaction: async (qs) => { calls.batches.push(qs); } };
    return { sql, calls };
  }
  it('query is sql.query and transaction is one sql.transaction of sql.query objects', async () => {
    const { sql, calls } = fakeSql();
    sql.query = (text, params) => { calls.query.push({ text, params }); return Promise.resolve([{ ok: 1 }]); };
    const adapter = fromSql(sql);
    assert.deepEqual(await adapter.query('SELECT 1', []), [{ ok: 1 }]);
    await adapter.transaction([{ text: 'A', params: [] }, { text: 'B', params: [7] }, { text: 'C' }]);
    assert.equal(calls.batches.length, 1);
    assert.equal(calls.batches.length === 1 && calls.batches[0].length, 3, 'one batch, not three');
    assert.deepEqual(calls.query.slice(-3).map((q) => [q.text, q.params]), [['A', []], ['B', [7]], ['C', []]]);
  });
});

describe('db:migrate output (three states)', () => {
  it('no DATABASE_URL: NOT CHECKED, exit 2, never a quiet 0', async () => {
    const r = await main({}, DEFAULT_DIR);
    assert.equal(r.code, 2);
    assert.match(r.lines[0], /NOT CHECKED: DATABASE_URL is not set/);
  });
  it('unreachable database: NOT CHECKED, exit 1, with the reason', async () => {
    const broken = () => ({ async query() { throw new Error('ECONNREFUSED'); }, async transaction() { throw new Error('ECONNREFUSED'); } });
    const r = await main({ DATABASE_URL: 'postgres://x' }, DEFAULT_DIR, broken);
    assert.equal(r.code, 1);
    assert.match(r.lines.join('\n'), /NOT CHECKED[\s\S]*ECONNREFUSED/);
  });
  it('applied and current are exit 0 (control: same harness, working adapter)', async () => {
    const a = fakeAdapter();
    const dir = migrations(TWO);
    const first = await main({ DATABASE_URL: 'postgres://x' }, dir, () => a);
    assert.equal(first.code, 0);
    assert.match(first.lines[0], /APPLIED 2/);
    const second = await main({ DATABASE_URL: 'postgres://x' }, dir, () => a);
    assert.equal(second.code, 0);
    assert.match(second.lines[0], /CURRENT/);
  });
  it('checksum drift is exit 1 and names the file', async () => {
    const a = fakeAdapter();
    const dir = migrations(TWO);
    await main({ DATABASE_URL: 'postgres://x' }, dir, () => a);
    fs.writeFileSync(path.join(dir, '0002_b.sql'), 'SELECT 2\n');
    const r = await main({ DATABASE_URL: 'postgres://x' }, dir, () => a);
    assert.equal(r.code, 1);
    assert.match(r.lines.join('\n'), /0002_b changed after it was applied/);
  });
});
