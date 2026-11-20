'use strict';

/**
 * The console migration runner, in plain JavaScript, one home (ADR-015 section 8.4).
 *
 * `scripts/db-migrate.js --console` (the deploy) and `lib/control/migrate.ts` (the typed
 * wrapper) both call this file; neither has its own copy of the apply loop, the hash or the
 * comparison. It imports no TypeScript, so a plain `node` can run it.
 *
 * It is written against the two-method adapter of `lib/migrate/adapter.js`:
 *   adapter.query(text, params)       -> rows
 *   adapter.transaction(statements[]) -> void; statement = { text, params }, all or nothing
 *
 * Files are website/migrations/NNNN_name.sql, sorted by name (gaps allowed), each recorded in
 * control_migrations(name, sha256) with the hash of the file's RAW bytes. An applied file whose
 * hash changed is REFUSED and nothing is applied (a migration is edited by adding a new file).
 *
 * Each file is ONE transaction: bounded timeouts, pg_advisory_xact_lock, its statements, then
 * its ledger row. The lock is transaction-scoped on purpose (a session lock is useless on a
 * driver with no session) and is released by the commit or the rollback, so an error cannot
 * leave it held, and two deploys cannot interleave inside a file. Files are still idempotent
 * because two runners can both pass the ledger read before the first commits.
 *
 * File format: statements are separated by a line holding only "--;;" so a dollar-quoted
 * function body stays in one piece.
 */

const fs = require('node:fs');
const path = require('node:path');
const { sha256Hex } = require('./hash');

const LOCK_KEY = 80008001; // ADR-008, migrations; distinct from the schema runner's 80003001
const FILE = /^\d{4}_[a-z0-9_]+\.sql$/;
const SEPARATOR = /^--;;[ \t]*$/m;

// Bounds on one migration transaction. lock_timeout covers the advisory lock and any table lock:
// a competing deploy holds it for one small file (well under a second), so 10 s means "something
// is wrong" and the deploy stops with exit 21 instead of waiting for ever. statement_timeout
// bounds each statement: every console file is small CREATE ... IF NOT EXISTS work on tables the
// product does not read, so 60 s is far above normal and still ends a hang inside one deploy.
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

/** The statements of one migration file, in order, without the separators. */
function statementsOf(content) {
  return content.split(SEPARATOR).map((s) => s.trim()).filter((s) => s.length > 0);
}

/**
 * The console migration files of `dir`, sorted, each with its raw-bytes hash.
 * { ok: true, files: [{ name, content, sha }] } or { ok: false, code, reason }.
 */
/** @param {string} dir @param {Log} [log] */
function listFiles(dir, log = noLog) {
  let names;
  try {
    names = fs.readdirSync(dir).filter((f) => FILE.test(f)).sort();
  } catch (err) {
    return { ok: false, code: 'migrations_directory_unreadable', reason: log('migrations_directory_unreadable', err) };
  }
  if (names.length === 0) return { ok: false, code: 'no_migration_files', reason: 'no_migration_files' };
  try {
    const files = names.map((name) => {
      const bytes = fs.readFileSync(path.join(dir, name));
      return { name, content: bytes.toString('utf8'), sha: sha256Hex(bytes) };
    });
    return { ok: true, files };
  } catch (err) {
    return { ok: false, code: 'migrations_directory_unreadable', reason: log('migrations_directory_unreadable', err) };
  }
}

/** Ledger rows against the build's files: which applied files changed, which are pending, and the last applied one. */
function compare(files, rows) {
  const done = new Map(rows.map((r) => [String(r.name), String(r.sha256)]));
  const changed = files.filter((f) => done.has(f.name) && done.get(f.name) !== f.sha).map((f) => f.name);
  const pending = files.filter((f) => !done.has(f.name));
  const applied = files.filter((f) => done.has(f.name));
  return { changed, pending, current: applied.length ? applied[applied.length - 1].name : 'none' };
}

const oneLine = (err) => String((err && err.message) || err).split('\n')[0].slice(0, 200);
const isMissingTable = (err) => Boolean(err) && (err.code === '42P01' || /does not exist/.test(String(err.message)));

/**
 * The read-only plan (the deploy's `--console --plan`). It never creates the ledger.
 * `to_regclass` tells a missing ledger (every file pending) from an unreadable one (NOT CHECKED).
 */
/** @param {ReadAdapter} adapter @param {string} dir @param {Log} [log] @returns {Promise<Plan>} */
async function plan(adapter, dir, log = noLog) {
  const listed = listFiles(dir, log);
  if (!listed.ok) return stopped(listed.code, [listed.reason]);
  const { files } = listed;
  const latest = files[files.length - 1].name;
  let present;
  try {
    const r = await adapter.query("SELECT to_regclass('public.control_migrations') IS NOT NULL AS present", []);
    present = r && r[0] ? r[0].present : undefined;
  } catch (err) {
    log('console_ledger_unreadable', err);
    return stopped('ledger_unreadable', [`the console ledger could not be read: ${oneLine(err)}`], { latest });
  }
  if (present !== true && present !== false) return stopped('ledger_unreadable', ['the console ledger check returned no answer'], { latest });
  let rows = [];
  if (present) {
    try {
      rows = await adapter.query('SELECT name, sha256 FROM control_migrations', []);
    } catch (err) {
      log('console_ledger_unreadable', err);
      return stopped('ledger_unreadable', [`the console ledger could not be read: ${oneLine(err)}`], { latest });
    }
  }
  const c = compare(files, rows);
  if (c.changed.length > 0) {
    return stopped('checksum_changed', c.changed.map((n) => `${n} changed after it was applied: add a new migration instead`), { latest, current: c.current });
  }
  return {
    status: c.pending.length === 0 ? 'current' : 'pending', ledger: present ? 'present' : 'missing',
    current: c.current, latest, applied: files.length - c.pending.length, total: files.length, pending: c.pending.map((f) => f.name), changed: [], notChecked: [],
  };
}

/** @returns {Plan} */
function stopped(code, notChecked, extra = {}) {
  return { status: 'not_checked', code, ledger: 'unknown', current: 'none', latest: 'none', applied: 0, total: 0, pending: [], changed: [], notChecked, ...extra };
}

const timeouts = () => ({
  text: 'SELECT set_config($1, $2, true), set_config($3, $4, true)',
  params: ['lock_timeout', LOCK_TIMEOUT, 'statement_timeout', STATEMENT_TIMEOUT],
});
const lock = () => ({ text: 'SELECT pg_advisory_xact_lock($1)', params: [LOCK_KEY] });
const LEDGER_DDL = `CREATE TABLE IF NOT EXISTS control_migrations (
      name       TEXT PRIMARY KEY,
      sha256     TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`;

/** One file as one transaction: bounds, lock, its statements, then its ledger row. */
function fileStatements(f) {
  return [
    timeouts(), lock(),
    ...statementsOf(f.content).map((text) => ({ text, params: [] })),
    { text: 'INSERT INTO control_migrations (name, sha256) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING', params: [f.name, f.sha] },
  ];
}

/**
 * Apply every pending file, in order. Returns { status: 'applied' | 'current' | 'not_checked',
 * applied, reason, notChecked }. A changed applied file or a failed file stops it; files applied
 * before the failure stay (each was its own committed transaction).
 */
/** @param {Adapter} adapter @param {string} dir @param {Log} [log] @returns {Promise<{status: string, code?: string, reason?: string, notChecked: string[], applied: string[]}>} */
async function apply(adapter, dir, log = noLog) {
  const listed = listFiles(dir, log);
  if (!listed.ok) return { status: 'not_checked', code: listed.code, reason: listed.reason, notChecked: [listed.reason], applied: [] };
  const applied = [];
  const fail = (code, reason, detail) => ({ status: 'not_checked', code, reason, notChecked: [detail || reason], applied });
  try {
    await adapter.transaction([timeouts(), lock(), { text: LEDGER_DDL, params: [] }]);
    const rows = await adapter.query('SELECT name, sha256 FROM control_migrations', []);
    const c = compare(listed.files, rows);
    if (c.changed.length > 0) {
      const msgs = c.changed.map((n) => `${n} changed after it was applied: add a new migration instead`);
      return { status: 'not_checked', code: 'checksum_changed', reason: msgs[0], notChecked: msgs, applied };
    }
    for (const f of c.pending) {
      try {
        await adapter.transaction(fileStatements(f));
      } catch (err) {
        const code = log('migration_failed', err);
        return fail('apply_failed', code, `migration ${f.name} failed and was rolled back: ${oneLine(err)}`);
      }
      applied.push(f.name);
    }
    return { status: applied.length ? 'applied' : 'current', applied, notChecked: [] };
  } catch (err) {
    const code = log('migration_failed', err);
    return fail('ledger_failed', code, `the console ledger could not be prepared or read: ${oneLine(err)}`);
  }
}

/**
 * The request-time question: is the console ledger at this build's files? One SELECT, no lock,
 * no DDL, bounded by `timeoutMs`. `cache` ({ key }) is owned by the caller and is set only when
 * the answer is ok (applied migrations never un-apply); a not_checked is asked again every time.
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
      rows = await Promise.race([adapter.query('SELECT name, sha256 FROM control_migrations', []), timeout]);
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

/** The default migrations directory: website/migrations when the cwd is website/, else under the repo root (tests). */
function defaultDir() {
  const cwd = process.cwd();
  return [path.join(cwd, 'migrations'), path.join(cwd, 'website', 'migrations')].find((d) => fs.existsSync(d)) || path.join(cwd, 'migrations');
}

const processCache = { key: null }; // the build's file digest, set only when a check was ok

/**
 * checkState over a client that is only a tagged template (the HTTP, Pool and test clients all
 * are). This is the check every request path asks: the ticks, the stores' default guard, the
 * sign-in. Cached per process only when ok.
 */
/** @param {Tagged} tagged @param {{dir?: string, timeoutMs?: number, log?: Log}} [opts] */
function consoleSchemaState(tagged, { dir = defaultDir(), timeoutMs, log } = {}) {
  const adapter = { query: async (text) => tagged(templateOf(text)) };
  return checkState(adapter, dir, { timeoutMs, cache: processCache, log });
}

/** Test seam: forget the per-process ok cache. */
function resetCache() { processCache.key = null; }

module.exports = {
  statementsOf, listFiles, compare, plan, apply, checkState, consoleSchemaState, resetCache, templateOf, defaultDir,
  LOCK_KEY, LOCK_TIMEOUT, STATEMENT_TIMEOUT,
};
