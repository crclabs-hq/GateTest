'use strict';

/**
 * The one SQL client factory (GT-4.4, ADR-001 stage 3).
 *
 * `createSql(url)` answers the interface the whole codebase uses from
 * `@neondatabase/serverless`'s `neon()` and nothing else:
 *
 *   sql`SELECT ${x}`                    tagged template -> rows (array of objects)
 *   sql`... ${sql.unsafe(raw)} ...`     raw fragment embedded in a template
 *   sql.query(text, params, opts?)      -> rows, or the full result with { fullResults: true }
 *   sql.transaction([q1, q2], opts?)    one all-or-nothing batch -> array of results
 *   sql.transaction((tx) => [..])       the callback form
 *
 * The URL picks the driver, so leaving Neon is a DATABASE_URL flip and the
 * flip back is the same edit:
 *   - a Neon host (neon.tech, neon.build) or the test shim host -> `neon()`
 *   - anything else (the box's own loopback PostgreSQL) -> a `pg` Pool
 * GATETEST_DB_DRIVER=neon|pg overrides the choice. A URL that is not a
 * postgres:// URL, or an unknown override, throws: never a silent default.
 *
 * Values come back as Neon returns them (int4 number, int8/numeric string,
 * jsonb object, timestamptz Date, arrays parsed, NULL null) because both
 * drivers use the same pg-types parsers; tests/heavy/db-driver-parity-pg.test.js
 * holds that equal, column type by column type.
 *
 * Statelessness (Forbidden #2): the only thing kept between requests is the
 * connection pool, one per URL, shared through globalThis so a second copy of
 * this module (a separate server bundle) reuses it instead of opening another.
 * A pool is a resource, not request state: no query, row or session lives in
 * it. It is bounded (GATETEST_DB_POOL_MAX), connects with a timeout, and
 * every statement runs under a statement_timeout, so a stuck query cannot
 * hold a connection forever.
 */

const NEON_HOST = /(^|\.)(neon\.(tech|build)|gt-neon-shim\.test)$/;
const DRIVERS = ['neon', 'pg'];
const POOLS_KEY = Symbol.for('gatetest.db.pools');

const DEFAULTS = { poolMax: 10, connectTimeoutMs: 10000, idleMs: 30000, statementTimeoutMs: 30000 };

/** The positive integer in env `name`, else `fallback`; a set but invalid value throws. */
function intFromEnv(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} must be a positive integer, got "${raw}"`);
  return n;
}

/** Which driver serves `url`: 'neon' or 'pg'. Throws on anything it cannot serve. */
function driverFor(url, env = process.env) {
  const forced = env.GATETEST_DB_DRIVER;
  if (forced !== undefined && forced !== '') {
    if (!DRIVERS.includes(forced)) throw new Error(`GATETEST_DB_DRIVER must be one of ${DRIVERS.join(', ')}, got "${forced}"`);
    return forced;
  }
  let u;
  try {
    u = new URL(url);
  } catch {
    throw new Error('DATABASE_URL is not a valid connection URL');
  }
  if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:') {
    throw new Error(`DATABASE_URL must be a postgres:// URL, got "${u.protocol}//"`);
  }
  return NEON_HOST.test(u.hostname) ? 'neon' : 'pg';
}

/** An embeddable raw SQL fragment, as Neon's `sql.unsafe(raw)` returns. */
class UnsafeRawSql {
  constructor(sql) { this.sql = sql; }
}

/**
 * A lazy query, like Neon's: nothing runs until it is awaited, or until
 * `sql.transaction` collects its text and values into one batch.
 */
class PgQuery {
  constructor(run, text, params, opts) {
    this.run = run;
    this.text = text;
    this.params = params;
    this.opts = opts;
    this.promise = null;
  }

  execute() {
    if (!this.promise) this.promise = this.run(this.text, this.params, this.opts);
    return this.promise;
  }

  then(onOk, onErr) { return this.execute().then(onOk, onErr); }

  catch(onErr) { return this.execute().catch(onErr); }

  finally(fn) { return this.execute().finally(fn); }
}

/** The text and values of a tagged template, raw fragments inlined, the rest $n. */
function compile(strings, values) {
  let text = strings[0];
  const params = [];
  values.forEach((v, i) => {
    if (v instanceof UnsafeRawSql) {
      text += v.sql;
    } else {
      params.push(v);
      text += `$${params.length}`;
    }
    text += strings[i + 1];
  });
  return { text, params };
}

/** Rows, or with fullResults the result object Neon returns. */
function shape(result, opts) {
  if (!opts.fullResults) return result.rows;
  return { command: result.command, rowCount: result.rowCount, rows: result.rows, fields: result.fields, rowAsArray: Boolean(opts.arrayMode) };
}

/** Rows as arrays (Neon's arrayMode) need the driver told, so it is a query option. */
function queryConfig(text, params, opts) {
  return opts.arrayMode ? { text, values: params, rowMode: 'array' } : { text, values: params };
}

function poolFor(url, env) {
  const pools = (globalThis[POOLS_KEY] = globalThis[POOLS_KEY] || new Map());
  if (pools.has(url)) return pools.get(url);
  // eslint-disable-next-line global-require
  const { Pool } = require('pg');
  const pool = new Pool({
    connectionString: url,
    max: intFromEnv(env, 'GATETEST_DB_POOL_MAX', DEFAULTS.poolMax),
    connectionTimeoutMillis: intFromEnv(env, 'GATETEST_DB_CONNECT_TIMEOUT_MS', DEFAULTS.connectTimeoutMs),
    idleTimeoutMillis: intFromEnv(env, 'GATETEST_DB_IDLE_TIMEOUT_MS', DEFAULTS.idleMs),
    statement_timeout: intFromEnv(env, 'GATETEST_DB_STATEMENT_TIMEOUT_MS', DEFAULTS.statementTimeoutMs),
    application_name: 'gatetest-web',
  });
  // An idle client dying (server restart) emits 'error' with no listener and would
  // crash the process; say so on stderr and let the pool drop the client.
  pool.on('error', (err) => {
    process.stderr.write(`[db] idle connection error (the pool drops it): ${err && err.message ? err.message : err}\n`);
  });
  pools.set(url, pool);
  return pool;
}

/** Close and forget every pool this process opened (shutdown, tests). */
async function closePools() {
  const pools = globalThis[POOLS_KEY];
  if (!pools) return;
  const all = [...pools.values()];
  pools.clear();
  await Promise.all(all.map((p) => p.end()));
}

function beginText(opts) {
  const parts = ['BEGIN'];
  if (opts.isolationLevel) parts.push(`ISOLATION LEVEL ${String(opts.isolationLevel).replace(/[^A-Za-z ]/g, '')}`);
  if (opts.readOnly) parts.push('READ ONLY');
  if (opts.deferrable) parts.push('DEFERRABLE');
  return parts.join(' ');
}

/** The Neon-shaped client over one `pg` Pool. */
function pgSql(url, env, defaults = {}) {
  const pool = poolFor(url, env);
  const run = async (text, params, opts) => shape(await pool.query(queryConfig(text, params, opts)), opts);
  const make = (text, params, opts) => new PgQuery(run, text, params, { ...defaults, ...opts });

  const sql = (strings, ...values) => {
    if (typeof strings === 'string') {
      throw new Error('This function can now be called only as a tagged-template; use sql.query(text, params) for a parameterised string');
    }
    const { text, params } = compile(strings, values);
    return make(text, params, {});
  };
  sql.query = (text, params = [], opts = {}) => make(text, params, opts);
  sql.unsafe = (raw) => new UnsafeRawSql(raw);
  sql.transaction = async (queriesOrFn, opts = {}) => {
    const queries = typeof queriesOrFn === 'function' ? queriesOrFn(sql) : queriesOrFn;
    for (const q of queries) {
      if (!(q instanceof PgQuery)) throw new Error('sql.transaction takes queries made by this client (sql`...` or sql.query(...))');
    }
    const client = await pool.connect();
    let broken = false;
    try {
      await client.query(beginText(opts));
      // One client queues and runs its queries in order, so the whole batch is sent
      // without a round trip per statement (as Neon's one-request transaction is).
      // Promise.all rejects with the first statement that fails, the real cause:
      // the ones queued behind it only fail as "transaction aborted".
      const results = await Promise.all(queries.map((q) => {
        const o = { ...q.opts, ...opts };
        return client.query(queryConfig(q.text, q.params, o)).then((r) => shape(r, o));
      }));
      await client.query('COMMIT');
      return results;
    } catch (err) {
      // The original error is the one the caller needs; a client that cannot roll back is discarded.
      try { await client.query('ROLLBACK'); } catch { broken = true; /* error-ok — see above */ }
      throw err;
    } finally {
      client.release(broken);
    }
  };
  return sql;
}

/**
 * The client for `url`. `options` are Neon's per-client { arrayMode, fullResults }
 * and are honoured by both drivers.
 */
function createSql(url, options = {}, env = process.env) {
  if (!url) throw new Error('DATABASE_URL is not set. Add it to your environment variables.');
  if (driverFor(url, env) === 'pg') return pgSql(url, env, options);
  // eslint-disable-next-line global-require
  const { neon } = require('@neondatabase/serverless');
  return neon(url, options);
}

module.exports = { createSql, driverFor, closePools, NEON_HOST, UnsafeRawSql };
