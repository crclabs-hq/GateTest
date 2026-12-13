'use strict';

/**
 * The forward-only migration runner (ADR-003 stage 1).
 *
 * runMigrations(adapter, dir) applies website/migrations/schema/NNNN_name.sql in
 * order, once each, recorded in schema_migrations. It never imports a driver:
 * the adapter (./adapter.js, or a fake in a test) is the whole interface.
 *
 *   adapter.query(text, params)       -> rows
 *   adapter.transaction(statements[]) -> void; statement = { text, params }, all or nothing
 *
 * Each file is ONE transaction: pg_advisory_xact_lock first, its blocks, then the
 * ledger INSERT. The lock is transaction-scoped on purpose (a session lock is
 * silently useless on a driver with no session). The primary key on version is the
 * real guard: a runner that raced past the ledger read fails its own INSERT, rolls
 * its DDL back and reports "applied by a peer".
 *
 * Three states (Doctrine 1): 'applied', 'current', or 'not_checked' with the reason
 * named. A caller must exit non-zero for not_checked.
 *
 * File format: blocks are separated by a line `--#`. A line `--# no-transaction`
 * marks a file that needs a session (CREATE INDEX CONCURRENTLY): it is refused as
 * not_checked here, never faked inside a transaction.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const LOCK_KEY = 80003001; // ADR-003 / GT-4.3 unified advisory lock for all schema + Mission Control migrations
const FILE = /^(\d{4})_([a-z0-9_]+)\.sql$/;
const SEPARATOR = /^--#[ \t]*(.*)$/gm;
const UNIQUE_VIOLATION = '23505';

class MigrationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'MigrationError';
    this.code = code;
  }
}

/** SHA-256 of the file with line endings normalised, so a CRLF checkout agrees with LF. */
function checksumOf(content) {
  return crypto.createHash('sha256').update(content.replace(/\r\n/g, '\n')).digest('hex');
}

/** The statements of one file and whether it needs a session. */
function parseBlocks(content) {
  const text = content.replace(/\r\n/g, '\n');
  const noTransaction = [...text.matchAll(SEPARATOR)].some((m) => /\bno-transaction\b/.test(m[1]));
  const blocks = text.split(SEPARATOR).filter((_, i) => i % 2 === 0)
    .map((b) => b.trim())
    .filter((b) => b.split('\n').some((l) => l.trim() !== '' && !l.trim().startsWith('--')));
  return { blocks, noTransaction };
}

/** Migration files in order. Throws MigrationError for an unreadable, empty, duplicated or gapped directory. */
function listMigrations(dir) {
  let names;
  try {
    names = fs.readdirSync(dir).filter((f) => FILE.test(f)).sort();
  } catch (err) {
    throw new MigrationError('directory_unreadable', `migrations directory unreadable: ${err.message}`);
  }
  if (names.length === 0) throw new MigrationError('no_files', `no migration files in ${dir}`);
  const seen = new Map();
  const files = names.map((file) => {
    const [, v] = FILE.exec(file);
    const version = Number(v);
    if (seen.has(version)) throw new MigrationError('duplicate_version', `version ${v} is used by both ${seen.get(version)} and ${file}`);
    seen.set(version, file);
    const content = fs.readFileSync(path.join(dir, file), 'utf8');
    return { version, name: file.replace(/\.sql$/, ''), file, checksum: checksumOf(content), ...parseBlocks(content) };
  });
  files.forEach((f, i) => {
    if (f.version !== i + 1) throw new MigrationError('gap', `migration versions must run 1, 2, 3 with no gap: expected ${String(i + 1).padStart(4, '0')}, found ${f.file}`);
  });
  return files;
}

const lock = () => ({ text: `SELECT pg_advisory_xact_lock(${LOCK_KEY})`, params: [] });

async function ensureLedger(adapter) {
  await adapter.transaction([lock(), {
    text: `CREATE TABLE IF NOT EXISTS schema_migrations (
      version    INT PRIMARY KEY,
      name       TEXT NOT NULL,
      checksum   TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    params: [],
  }]);
}

async function readLedger(adapter) {
  const rows = await adapter.query('SELECT version, name, checksum FROM schema_migrations ORDER BY version', []);
  return new Map(rows.map((r) => [Number(r.version), { name: String(r.name), checksum: String(r.checksum) }]));
}

/** Applied files whose content changed, by name. */
function driftOf(files, ledger) {
  return files.filter((f) => ledger.has(f.version) && ledger.get(f.version).checksum !== f.checksum)
    .map((f) => `${f.name} changed after it was applied (checksum drift): add a new migration instead of editing history`);
}

async function applyOne(adapter, f) {
  await adapter.transaction([
    lock(),
    ...f.blocks.map((text) => ({ text, params: [] })),
    { text: 'INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)', params: [f.version, f.name, f.checksum] },
  ]);
}

/** Apply one file; a lost race (the peer's ledger row exists with our checksum) is success. */
async function applyOrPeer(adapter, f) {
  try {
    await applyOne(adapter, f);
    return 'applied';
  } catch (err) {
    if (!err || err.code !== UNIQUE_VIOLATION) throw err;
    const row = (await readLedger(adapter)).get(f.version);
    if (row && row.checksum === f.checksum) return 'peer';
    throw err;
  }
}

const result = (status, applied, notChecked, extra = {}) => ({
  status, applied, current: status !== 'not_checked' && notChecked.length === 0, notChecked, peer: [], ...extra,
});

async function applyPending(adapter, pending) {
  const applied = [];
  const peer = [];
  for (const f of pending) {
    if (f.noTransaction) return result('not_checked', applied, [`${f.name} needs a session (--# no-transaction), which this adapter does not offer`], { peer });
    let outcome;
    try {
      outcome = await applyOrPeer(adapter, f);
    } catch (err) {
      err.migration = f.name;
      err.applied = applied;
      throw err;
    }
    (outcome === 'applied' ? applied : peer).push(f.name);
  }
  return result(applied.length > 0 ? 'applied' : 'current', applied, [], { peer });
}

/**
 * Bring the database to the head of `dir`. Never throws for an environmental problem:
 * it answers not_checked with the reason, so a caller cannot read silence as success.
 */
async function runMigrations(adapter, dir) {
  let files;
  try {
    files = listMigrations(dir);
  } catch (err) {
    return result('not_checked', [], [err.message], { code: err.code || 'unreadable' });
  }
  let ledger;
  try {
    await ensureLedger(adapter);
    ledger = await readLedger(adapter);
  } catch (err) {
    return result('not_checked', [], [`database ledger unreadable: ${err.message}`], { code: 'ledger_unreadable' });
  }
  const drift = driftOf(files, ledger);
  if (drift.length > 0) return result('not_checked', [], drift, { code: 'checksum_drift' });
  try {
    return await applyPending(adapter, files.filter((f) => !ledger.has(f.version)));
  } catch (err) {
    return result('not_checked', Array.isArray(err.applied) ? err.applied : [], [`migration ${err.migration || 'unknown'} failed and was rolled back: ${err.message}`], { code: 'apply_failed' });
  }
}

const UNDEFINED_TABLE = '42P01';

/**
 * What runMigrations WOULD do, with no write of any kind (the deploy's `migrate`
 * step and /api/platform-status use it). Three states:
 *   'current'     every file is in the ledger with its checksum
 *   'pending'     the ledger is healthy; `pending` names the files still to apply
 *   'not_checked' the directory or ledger is unreadable, or an applied file drifted
 * A database with no schema_migrations table yet is a fresh database: current 0,
 * everything pending (never the ledger CREATE the apply path owns).
 */
async function planMigrations(adapter, dir) {
  const base = { current: 0, latest: 0, pending: [], notChecked: [] };
  let files;
  try {
    files = listMigrations(dir);
  } catch (err) {
    return { ...base, status: 'not_checked', code: err.code || 'unreadable', notChecked: [err.message] };
  }
  base.latest = files[files.length - 1].version;
  let ledger;
  try {
    ledger = await readLedger(adapter);
  } catch (err) {
    if (!err || err.code !== UNDEFINED_TABLE) {
      return { ...base, status: 'not_checked', code: 'ledger_unreadable', notChecked: [`database ledger unreadable: ${err && err.message}`] };
    }
    ledger = new Map();
  }
  const drift = driftOf(files, ledger);
  if (drift.length > 0) return { ...base, status: 'not_checked', code: 'checksum_drift', notChecked: drift };
  const pending = files.filter((f) => !ledger.has(f.version));
  const current = Math.max(0, ...ledger.keys());
  return { ...base, current, pending: pending.map((f) => f.name), status: pending.length > 0 ? 'pending' : 'current' };
}

module.exports = { runMigrations, planMigrations, listMigrations, parseBlocks, checksumOf, MigrationError, LOCK_KEY };
