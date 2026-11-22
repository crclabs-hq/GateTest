'use strict';

/**
 * requireSchema(minVersion): what a store asks instead of creating its own tables
 * (ADR-003 stage 3). One ledger read per process, cached only when it says ok.
 *
 *   { ok: true }
 *   { ok: false, state: 'not_checked', reason: 'schema at N, needs M' | 'ledger unreadable: ...' }
 *
 * It never runs DDL and never throws (Doctrine 1: a store that cannot tell must say so, not
 * guess). A failure is remembered for RETRY_MS so a database that is down is asked once per
 * interval, not once per request; after that it is asked again.
 *
 * assertSchema(minVersion) is the one-line form for a store whose honest shape for a database
 * problem is to throw: it throws SchemaNotCheckedError (code 'schema_not_checked'), never returns
 * quietly. The default adapter reads DATABASE_URL through the same driver every store uses.
 */

const { fromUrl } = require('./adapter');
const { loggedFailure } = require('../api-error');

const RETRY_MS = 5000;
const LEDGER_SQL = 'SELECT COALESCE(MAX(version), 0)::int AS version FROM schema_migrations';
const UNDEFINED_TABLE = '42P01';
const DEFAULT_KEY = Symbol('default-adapter');

let defaultOverride = null;
let defaultAdapter = null;
const state = new Map();

class SchemaNotCheckedError extends Error {
  constructor(reason) {
    super(`schema not checked: ${reason}`);
    this.name = 'SchemaNotCheckedError';
    this.code = 'schema_not_checked';
    this.state = 'not_checked';
    this.reason = reason;
  }
}

function adapterFor(opts) {
  if (opts.adapter) return opts.adapter;
  if (defaultOverride) return defaultOverride;
  if (!defaultAdapter) {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error('DATABASE_URL is not set');
    defaultAdapter = fromUrl(url);
  }
  return defaultAdapter;
}

async function readVersion(adapter) {
  try {
    const rows = await adapter.query(LEDGER_SQL, []);
    return { version: Number(rows && rows[0] ? rows[0].version : 0) || 0 };
  } catch (err) {
    if (err && err.code === UNDEFINED_TABLE) return { version: 0 };
    return { error: loggedFailure('require-schema', err, 'the schema version could not be read') };
  }
}

const notChecked = (reason) => ({ ok: false, state: 'not_checked', reason });

/** @returns {Promise<{ok: true} | {ok: false, state: 'not_checked', reason: string}>} */
async function requireSchema(minVersion, opts = {}) {
  try {
    const now = (opts.now || Date.now)();
    const key = opts.adapter || (defaultOverride ? defaultOverride : DEFAULT_KEY);
    const seen = state.get(key) || {};
    if (seen.version !== undefined && seen.version >= minVersion) return { ok: true };
    // A remembered failure answers only a question at least as strict as the one that failed: a store asking
    // for an older version (the table itself) is not refused because another store's newer column is missing.
    if (seen.failure && now - seen.failedAt < RETRY_MS && minVersion >= seen.failedMin) return seen.failure;
    const read = await readVersion(adapterFor(opts));
    if (read.error === undefined && read.version >= minVersion) {
      state.set(key, { ...seen, version: read.version });
      return { ok: true };
    }
    const failure = notChecked(read.error === undefined
      ? `schema at ${read.version}, needs ${minVersion}`
      : `ledger unreadable: ${read.error}`);
    state.set(key, { ...seen, ...(read.error === undefined ? { version: read.version } : {}), failure, failedAt: now, failedMin: minVersion });
    return failure;
  } catch (err) {
    return notChecked(`ledger unreadable: ${err && err.message ? err.message : String(err)}`);
  }
}

/** Resolve when the schema is at `minVersion`; otherwise throw SchemaNotCheckedError. */
async function assertSchema(minVersion, opts) {
  const r = await requireSchema(minVersion, opts);
  if (!r.ok) throw new SchemaNotCheckedError(r.reason);
}

/** Tests only: route the default adapter to a fake (null restores) and forget what was cached. */
function useAdapterForTests(adapter) {
  defaultOverride = adapter || null;
  defaultAdapter = null;
  state.clear();
}

/**
 * The reason a response body may carry for a schema refusal: its fixed vocabulary ("schema at N, needs M")
 * or "schema ledger unreadable". A ledger read's own text (a driver message) is never returned to a caller.
 */
function publicSchemaReason(err) {
  const reason = err && typeof err === 'object' ? err.reason : undefined;
  return typeof reason === 'string' && /^schema at \d+, needs \d+$/.test(reason) ? reason : 'schema ledger unreadable';
}

module.exports = { requireSchema, assertSchema, publicSchemaReason, SchemaNotCheckedError, useAdapterForTests, RETRY_MS };
