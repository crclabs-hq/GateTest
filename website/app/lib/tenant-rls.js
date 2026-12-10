'use strict';

/**
 * Canonical per-transaction PostgreSQL tenant RLS helper (GT-F.124).
 * Sets `app.tenant_id` and `app.rls_enforce` with `is_local = true` inside
 * `sql.transaction((tx) => [...])` so pooled connections reset on COMMIT/ROLLBACK.
 * Works on both `pg` Pool (`db-driver.js`) and `@neondatabase/serverless`.
 */

const TENANT_SCOPE_REQUIRED = 'TENANT_SCOPE_REQUIRED';
const MAX_TENANT_ID_LENGTH = 320;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

class TenantScopeError extends Error {
  /** @param {string} message @param {string} [code] */
  constructor(message, code = TENANT_SCOPE_REQUIRED) {
    super(message);
    this.name = 'TenantScopeError';
    this.code = code;
  }
}

/** @param {unknown} tenantId @returns {string} */
function normalizeTenantId(tenantId) {
  if (typeof tenantId !== 'string') throw new TenantScopeError('Tenant scope requires a non-empty string tenantId.');
  if (CONTROL_CHAR_RE.test(tenantId)) throw new TenantScopeError('Tenant identifier must not contain control characters.');
  const normalized = tenantId.trim().toLowerCase();
  if (!normalized) throw new TenantScopeError('Tenant identifier must not be empty.');
  if (normalized.length > MAX_TENANT_ID_LENGTH) {
    throw new TenantScopeError(`Tenant identifier exceeds maximum length of ${MAX_TENANT_ID_LENGTH} characters.`);
  }
  return normalized;
}

/** @param {Function} tx @param {string} tenantId @param {{ strict?: boolean }} [opts] @returns {any} */
function tenantScopeSetQuery(tx, tenantId, opts = {}) {
  if (typeof tx !== 'function') throw new TenantScopeError('tenantScopeSetQuery requires a tagged-template transaction client.');
  const normalized = normalizeTenantId(tenantId);
  const enforce = opts && opts.strict === false ? 'staged' : 'strict';
  return tx`SELECT set_config('app.tenant_id', ${normalized}, true), set_config('app.rls_enforce', ${enforce}, true)`;
}

function pickTransactionOptions(opts) {
  if (!opts || typeof opts !== 'object') return undefined;
  const txOpts = {};
  let hasAny = false;
  for (const key of ['isolationLevel', 'readOnly', 'deferrable']) {
    if (opts[key] !== undefined) { txOpts[key] = opts[key]; hasAny = true; }
  }
  return hasAny ? txOpts : undefined;
}

/**
 * @param {any} sql
 * @param {string} tenantId
 * @param {(tx: any) => any[]} buildQueries
 * @param {{ strict?: boolean, isolationLevel?: string, readOnly?: boolean, deferrable?: boolean }} [opts]
 * @returns {Promise<any[]>}
 */
async function withTenantTransaction(sql, tenantId, buildQueries, opts = {}) {
  if (!sql || typeof sql.transaction !== 'function') {
    throw new TenantScopeError('withTenantTransaction requires a SQL client exposing .transaction().');
  }
  if (typeof buildQueries !== 'function') throw new TypeError('withTenantTransaction requires a buildQueries(tx) callback.');
  const normalized = normalizeTenantId(tenantId);
  const txOpts = pickTransactionOptions(opts);
  const runBatch = (tx) => {
    const queries = buildQueries(tx);
    if (!Array.isArray(queries)) throw new TypeError('withTenantTransaction buildQueries(tx) must return an array of queries.');
    return [tenantScopeSetQuery(tx, normalized, opts), ...queries];
  };
  const results = txOpts ? await sql.transaction(runBatch, txOpts) : await sql.transaction(runBatch);
  return Array.isArray(results) ? results.slice(1) : [];
}

/**
 * @param {any} sql
 * @param {string} tenantId
 * @param {(tx: any) => any} buildSingleQuery
 * @param {{ strict?: boolean, isolationLevel?: string, readOnly?: boolean, deferrable?: boolean }} [opts]
 * @returns {Promise<any>}
 */
async function withTenantQuery(sql, tenantId, buildSingleQuery, opts = {}) {
  if (typeof buildSingleQuery !== 'function') throw new TypeError('withTenantQuery requires a buildSingleQuery(tx) callback.');
  const [result] = await withTenantTransaction(sql, tenantId, (tx) => [buildSingleQuery(tx)], opts);
  return result;
}

module.exports = {
  TENANT_SCOPE_REQUIRED,
  MAX_TENANT_ID_LENGTH,
  TenantScopeError,
  normalizeTenantId,
  tenantScopeSetQuery,
  withTenantTransaction,
  withTenantQuery,
};
