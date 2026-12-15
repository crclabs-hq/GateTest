'use strict';

/**
 * Mission Control migration bridge over the single canonical schema runner (GT-4.3 / ADR-003 stage 4).
 *
 * All product and Mission Control migrations live in `website/migrations/schema/NNNN_name.sql`
 * and are tracked in the single `schema_migrations` ledger owned by `website/app/lib/migrate/runner.js`.
 * This file contains zero DDL and no parallel `control_migrations` ledger:
 *   - `apply()` delegates to `runMigrations()` with per-transaction `lock_timeout` and `statement_timeout`.
 *   - `plan()` delegates to `planMigrations()` (strictly read-only, never writes or creates tables).
 *   - `checkState()` / `consoleSchemaState()` performs one bounded read of `schema_migrations`
 *     and caches only `ok` answers per process.
 *
 * Plain CommonJS (no TypeScript imports) so `node scripts/db-migrate.js --console [--plan]` runs directly.
 */

const fs = require('node:fs');
const path = require('node:path');
const { runMigrations, planMigrations, listMigrations, parseBlocks, LOCK_KEY } = require('../migrate/runner');

const LEGACY_SEP = /^--;;[ \t]*$/m;

// Bounds on one migration transaction applied through the console entry point.
const LOCK_TIMEOUT = '10s';
const STATEMENT_TIMEOUT = '60s';

/** @typedef {(code: string, err?: unknown) => string} Log */
/** @typedef {{ text: string, params: unknown[] }} Statement */
/** @typedef {{ query: (text: string, params: unknown[]) => PromiseLike<unknown> }} ReadAdapter */
/** @typedef {ReadAdapter & { transaction: (statements: Statement[]) => PromiseLike<unknown> }} Adapter */
/** @typedef {(strings: TemplateStringsArray, ...values: unknown[]) => PromiseLike<unknown>} Tagged */
/** @type {Log} */
const noLog = (code) => code;

/**
 * @typedef {object} Plan
 * @property {'current' | 'pending' | 'not_checked'} status
 * @property {string} [code]  why it is not_checked
 * @property {string} ledger
 * @property {string} current  the last applied file, or none
 * @property {string} latest
 * @property {number} applied
 * @property {number} total
 * @property {string[]} pending
 * @property {string[]} changed
 * @property {string[]} notChecked
 */

/** The statements of one migration file, in order, without separators (`--#` or legacy `--;;`). */
function statementsOf(content) {
  if (LEGACY_SEP.test(content)) {
    return content.split(LEGACY_SEP).map((s) => s.trim()).filter((s) => s.length > 0);
  }
  return parseBlocks(content).blocks;
}

/** The canonical schema migrations directory: website/migrations/schema. */
function defaultDir() {
  const cwd = process.cwd();
  return [
    path.join(cwd, 'migrations', 'schema'),
    path.join(cwd, 'website', 'migrations', 'schema'),
  ].find((d) => fs.existsSync(d)) || path.join(cwd, 'migrations', 'schema');
}

/** Resolve legacy `website/migrations` callers transparently to `website/migrations/schema`. */
function resolveDir(dir) {
  if (!dir) return defaultDir();
  const sub = path.join(dir, 'schema');
  try {
    if (fs.existsSync(path.join(sub, '0001_baseline.sql'))) return sub;
  } catch { /* error-ok — fall back to caller-supplied dir */ }
  return dir;
}

const mapListCode = (code) => (
  code === 'directory_unreadable' ? 'migrations_directory_unreadable'
    : code === 'no_files' ? 'no_migration_files'
      : code || 'migrations_directory_unreadable'
);

/**
 * The migration files of `dir`, sorted by version, with canonical runner checksums.
 * { ok: true, files: [{ version, name, baseName, sha, blocks, noTransaction }] } or { ok: false, code, reason }.
 */
/** @param {string} dir @param {Log} [log] */
function listFiles(dir, log = noLog) {
  const resolved = resolveDir(dir);
  try {
    const migrations = listMigrations(resolved);
    const files = migrations.map((m) => ({
      version: m.version,
      name: m.file,
      baseName: m.name,
      sha: m.checksum,
      blocks: m.blocks,
      noTransaction: m.noTransaction,
    }));
    return { ok: true, dir: resolved, files };
  } catch (err) {
    const code = mapListCode(err && err.code);
    const reason = code === 'no_migration_files' ? 'no_migration_files' : log(code, err);
    return { ok: false, code, reason };
  }
}

/** Ledger rows (`schema_migrations`) against the build's files: changed, pending, and current file. */
function compare(files, rows) {
  const byVersion = new Map();
  const byName = new Map();
  for (const r of rows) {
    const hash = String(r.checksum !== undefined ? r.checksum : (r.sha256 !== undefined ? r.sha256 : ''));
    if (r.version !== undefined && r.version !== null) byVersion.set(Number(r.version), hash);
    if (r.name !== undefined && r.name !== null) byName.set(String(r.name), hash);
  }
  const hashFor = (f) => {
    if (f.version !== undefined && byVersion.has(f.version)) return byVersion.get(f.version);
    if (f.baseName && byName.has(f.baseName)) return byName.get(f.baseName);
    return byName.get(f.name);
  };
  const has = (f) => hashFor(f) !== undefined;
  const changed = files.filter((f) => has(f) && hashFor(f) !== f.sha).map((f) => f.name);
  const pending = files.filter((f) => !has(f));
  const applied = files.filter((f) => has(f));
  return { changed, pending, current: applied.length ? applied[applied.length - 1].name : 'none' };
}

const isMissingTable = (err) => Boolean(err) && (
  err.code === '42P01'
  || (!err.code && /relation\s+"?(?:public\.)?schema_migrations"?\s+does not exist/i.test(String(err.message)))
);
const withSqlExt = (name) => (name.endsWith('.sql') ? name : `${name}.sql`);

/** @returns {Plan} */
function stopped(code, notChecked, extra = {}) {
  return { status: 'not_checked', code, ledger: 'unknown', current: 'none', latest: 'none', applied: 0, total: 0, pending: [], changed: [], notChecked, ...extra };
}

/**
 * The read-only plan (`scripts/db-migrate.js --console --plan` and `/api/platform-status`).
 * Delegates to `planMigrations` on `schema_migrations`; never writes or creates tables.
 */
/** @param {ReadAdapter} adapter @param {string} dir @param {Log} [log] @returns {Promise<Plan>} */
async function plan(adapter, dir, log = noLog) {
  const listed = listFiles(dir, log);
  if (!listed.ok) return stopped(listed.code, [listed.reason]);
  const { files } = listed;
  const latest = files[files.length - 1].name;
  const byVersion = new Map(files.map((f) => [f.version, f.name]));
  let ledgerMissing = false;
  let lastErr;
  const observed = {
    async query(text, params) {
      try {
        return await adapter.query(text, params);
      } catch (err) {
        lastErr = err;
        if (isMissingTable(err)) {
          ledgerMissing = true;
          if (!err.code) throw Object.assign(new Error(err.message), { code: '42P01', cause: err });
        }
        throw err;
      }
    },
  };
  const p = await planMigrations(observed, listed.dir);
  if (p.status === 'not_checked') {
    if (p.code === 'checksum_drift') return stopped('checksum_changed', p.notChecked, { latest });
    log('console_ledger_unreadable', lastErr);
    return stopped('ledger_unreadable', p.notChecked, { latest });
  }
  const pending = p.pending.map(withSqlExt);
  const pendingSet = new Set(pending);
  const appliedFiles = files.filter((f) => !pendingSet.has(f.name));
  const current = byVersion.get(p.current) || (appliedFiles.length ? appliedFiles[appliedFiles.length - 1].name : 'none');
  return {
    status: p.status,
    ledger: ledgerMissing ? 'missing' : 'present',
    current,
    latest,
    applied: files.length - pending.length,
    total: files.length,
    pending,
    changed: [],
    notChecked: [],
  };
}

const timeouts = () => ({
  text: 'SELECT set_config($1, $2, true), set_config($3, $4, true)',
  params: ['lock_timeout', LOCK_TIMEOUT, 'statement_timeout', STATEMENT_TIMEOUT],
});

/** Wrap an adapter so every runner transaction carries bounded lock_timeout and statement_timeout. */
function withBounds(adapter) {
  return {
    query: (text, params) => adapter.query(text, params),
    transaction: (statements) => adapter.transaction([timeouts(), ...statements]),
  };
}

/**
 * Apply every pending migration via the canonical schema runner (`schema_migrations`).
 * No inline DDL lives here; `runner.js` is the single ledger owner.
 */
/** @param {Adapter} adapter @param {string} dir @param {Log} [log] @returns {Promise<{status: string, code?: string, reason?: string, notChecked: string[], applied: string[]}>} */
async function apply(adapter, dir, log = noLog) {
  const listed = listFiles(dir, log);
  if (!listed.ok) return { status: 'not_checked', code: listed.code, reason: listed.reason, notChecked: [listed.reason], applied: [] };
  const r = await runMigrations(withBounds(adapter), listed.dir);
  const applied = r.applied.map(withSqlExt);
  if (r.status === 'not_checked') {
    if (r.code === 'checksum_drift') {
      return { status: 'not_checked', code: 'checksum_changed', reason: r.notChecked[0], notChecked: r.notChecked, applied };
    }
    const reason = log('migration_failed', new Error(r.notChecked[0] || r.code || 'migration_failed'));
    const code = r.code === 'ledger_unreadable' ? 'ledger_failed' : (r.code || 'apply_failed');
    return { status: 'not_checked', code, reason, notChecked: r.notChecked, applied };
  }
  return { status: applied.length ? 'applied' : 'current', applied, notChecked: [] };
}

/**
 * Request-time check: is `schema_migrations` at this build's files? One SELECT, no lock,
 * no DDL, bounded by `timeoutMs`. `cache` ({ key }) is set only when ok; not_checked is retried.
 */
/** @param {ReadAdapter} adapter @param {string} dir @param {{timeoutMs?: number, cache?: {key: string | null}, log?: Log}} [opts] */
async function checkState(adapter, dir, { timeoutMs = 1000, cache = { key: null }, log = noLog } = {}) {
  let timer;
  try {
    const listed = listFiles(dir, log);
    if (!listed.ok) return { state: 'not_checked', reason: listed.code === 'no_migration_files' ? 'no_migration_files' : 'ledger unreadable' };
    const { files } = listed;
    const key = files.map((f) => `${f.name}:${f.sha}`).join('|');
    if (cache.key === key) return { state: 'ok' };
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), timeoutMs); });
    let rows;
    try {
      rows = await Promise.race([adapter.query('SELECT version, name, checksum FROM schema_migrations ORDER BY version', []), timeout]);
    } catch (err) {
      return { state: 'not_checked', reason: isMissingTable(err) ? 'ledger missing' : 'ledger unreadable' };
    }
    const c = compare(files, rows);
    if (c.changed.length > 0) return { state: 'not_checked', reason: `${c.changed[0]} changed` };
    if (c.pending.length > 0) return { state: 'not_checked', reason: `${c.pending.length} pending (first ${c.pending[0].name})` };
    cache.key = key;
    return { state: 'ok' };
  } catch (err) {
    log('console_schema_unreadable', err);
    return { state: 'not_checked', reason: 'ledger unreadable' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** The text split at its $n placeholders: the tagged-template form of a numbered-placeholder statement. */
function templateOf(text) {
  const parts = text.split(/\$\d+/);
  return Object.assign(parts, { raw: parts });
}

const processCache = { key: null };

/** Request-path check over a tagged-template SQL client. Cached per process only when ok. */
/** @param {Tagged} tagged @param {{dir?: string, timeoutMs?: number, log?: Log}} [opts] */
function consoleSchemaState(tagged, { dir = defaultDir(), timeoutMs, log } = {}) {
  const adapter = { query: async (text) => tagged(templateOf(text)) };
  return checkState(adapter, dir, { timeoutMs, cache: processCache, log });
}

/** Test seam: forget the per-process ok cache. */
function resetCache() { processCache.key = null; }

module.exports = {
  statementsOf, listFiles, compare, plan, apply, checkState, consoleSchemaState, resetCache, templateOf, defaultDir, resolveDir, withBounds,
  LOCK_KEY, LOCK_TIMEOUT, STATEMENT_TIMEOUT,
};
