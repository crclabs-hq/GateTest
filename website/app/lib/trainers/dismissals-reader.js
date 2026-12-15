'use strict';
/**
 * The confidence-calibrator's read of finding_dismissals (GT-F.9 / KI #143).
 *
 * Returns the same shape as finding-feedback-store.ts statsByRule() without
 * loading TypeScript modules, supporting both:
 *   - Neon hosts (`NEON_HOST`): SQL-over-HTTP via `fetch` (no driver required)
 *   - Box-local / non-Neon PostgreSQL (`postgres://` / `postgresql://`): native
 *     `pg` Client with bounded connect/statement timeouts and guaranteed `end()`
 *     cleanup in `finally`.
 *
 * Fail-closed: invalid DSNs, non-postgres schemes, missing `pg` driver, HTTP
 * errors, or PG connection/query failures throw a plain Error that the
 * calibrator records as NOT CHECKED — never an empty list. No in-memory state
 * or pooled sockets are kept between calls.
 */

const path = require('node:path');
const { NEON_HOST, driverFor } = require('../db-driver');

const PG_CONNECT_TIMEOUT_MS = 10000;
const PG_STATEMENT_TIMEOUT_MS = 30000;

const RULE_SQL = `SELECT rule, COUNT(*)::int AS total_dismissals,
  COUNT(DISTINCT scan_id)::int AS unique_scans, COUNT(DISTINCT ip)::int AS unique_ips,
  MIN(ts) AS first_seen_at, MAX(ts) AS last_seen_at
  FROM finding_dismissals WHERE ts >= $1 GROUP BY rule
  ORDER BY total_dismissals DESC LIMIT $2`;
const REASON_SQL = `SELECT rule, reason, COUNT(*)::int AS n FROM finding_dismissals
  WHERE ts >= $1 GROUP BY rule, reason`;

function parsePostgresUrl(databaseUrl) {
  if (typeof databaseUrl !== 'string' || !databaseUrl.trim()) {
    throw new Error('DATABASE_URL is not a valid connection URL');
  }
  let u;
  try {
    u = new URL(databaseUrl);
  } catch {
    throw new Error('DATABASE_URL is not a valid connection URL');
  }
  if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:') {
    throw new Error(`DATABASE_URL must be a postgres:// URL, got "${u.protocol}//"`);
  }
  return u;
}

function neonEndpoint(databaseUrl) {
  let u;
  try {
    u = new URL(databaseUrl);
  } catch {
    throw new Error('DATABASE_URL is not a valid connection URL');
  }
  if (!NEON_HOST.test(u.hostname)) {
    throw new Error(`DATABASE_URL points at ${u.hostname}, which is not a Neon host, and this runner has no PostgreSQL driver to read it with`);
  }
  return `https://${u.hostname}/sql`;
}

function describePgError(err) {
  if (!err) return 'unknown PostgreSQL error';
  if (typeof err.message === 'string' && err.message.trim()) return err.message.trim();
  if (Array.isArray(err.errors) && err.errors.length > 0) {
    const first = err.errors.find((e) => e && typeof e.message === 'string' && e.message.trim());
    if (first) return first.message.trim();
  }
  if (err.code) return String(err.code);
  return String(err);
}

function isMissingTargetModule(err, moduleId) {
  if (!err || err.code !== 'MODULE_NOT_FOUND') return false;
  if (typeof err.message !== 'string' || !err.message) return true;
  return err.message.includes(`'${moduleId}'`);
}

function loadPgClientCtor(host, requireImpl = require) {
  const candidates = ['pg', path.resolve(__dirname, '../../../node_modules/pg')];
  for (const id of candidates) {
    try {
      const mod = requireImpl(id);
      if (mod && typeof mod.Client === 'function') return mod.Client;
      throw new Error(`PostgreSQL driver "${id}" exports no Client constructor`);
    } catch (err) {
      if (isMissingTargetModule(err, id)) continue;
      throw err;
    }
  }
  throw new Error(`DATABASE_URL points at ${host}, and the PostgreSQL driver ("pg") is not installed`);
}

async function queryNeon(fetchImpl, endpoint, databaseUrl, text, params) {
  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Neon-Connection-String': databaseUrl },
    body: JSON.stringify({ query: text, params }),
  });
  if (!res.ok) throw new Error(`the database answered HTTP ${res.status}`);
  const body = await res.json();
  if (!body || !Array.isArray(body.rows)) throw new Error('the database answered no rows list');
  return body.rows;
}

async function queryPg(createClient, databaseUrl, since, cap) {
  const client = createClient({
    connectionString: databaseUrl,
    connectionTimeoutMillis: PG_CONNECT_TIMEOUT_MS,
    statement_timeout: PG_STATEMENT_TIMEOUT_MS,
    application_name: 'gatetest-calibrator',
  });
  if (!client || typeof client.connect !== 'function' || typeof client.query !== 'function' || typeof client.end !== 'function') {
    throw new Error('PostgreSQL client is missing connect/query/end methods');
  }
  let socketErr = null;
  if (typeof client.on === 'function') {
    client.on('error', (err) => { socketErr = err; });
  }
  let primaryErr = null;
  try {
    await client.connect();
    const rulesRes = await client.query(RULE_SQL, [since, cap]);
    if (!rulesRes || !Array.isArray(rulesRes.rows)) throw new Error('the database answered no rows list');
    const reasonsRes = await client.query(REASON_SQL, [since]);
    if (!reasonsRes || !Array.isArray(reasonsRes.rows)) throw new Error('the database answered no rows list');
    return { rules: rulesRes.rows, reasons: reasonsRes.rows };
  } catch (err) {
    primaryErr = err instanceof Error && err.message && err.message.trim()
      ? err
      : Object.assign(new Error(describePgError(err || socketErr)), err && err.code ? { code: err.code } : {});
    throw primaryErr;
  } finally {
    try {
      await client.end();
    } catch (endErr) {
      if (!primaryErr && endErr) {
        process.stderr.write(`[dismissals-reader] client.end() failed after query: ${describePgError(endErr)}\n`);
      }
    }
  }
}

function formatStats(rules, reasons) {
  const byRule = new Map();
  for (const r of reasons) {
    const m = byRule.get(r.rule) || {};
    m[r.reason || 'unknown'] = r.n;
    byRule.set(r.rule, m);
  }
  return rules.map((r) => ({
    rule: r.rule,
    totalDismissals: r.total_dismissals,
    uniqueScans: r.unique_scans,
    uniqueIps: r.unique_ips,
    reasonBreakdown: byRule.get(r.rule) || {},
    firstSeenAt: r.first_seen_at ? new Date(r.first_seen_at) : null,
    lastSeenAt: r.last_seen_at ? new Date(r.last_seen_at) : null,
  }));
}

/**
 * @param {object} o
 * @param {string} o.databaseUrl
 * @param {function} [o.fetchImpl]        override Neon HTTP fetch (tests)
 * @param {function} [o.pgClientFactory]  override pg Client factory (tests)
 * @param {function} [o.pgRequire]        override require() for loading pg (tests)
 * @param {object}   [o.env]              override env for driverFor (tests)
 * @returns {function(number, number=): Promise<object[]>} statsByRule
 */
function makeStatsByRule({ databaseUrl, fetchImpl, pgClientFactory, pgRequire, env } = {}) {
  const parsedUrl = parsePostgresUrl(databaseUrl);
  const driver = driverFor(databaseUrl, env);

  if (driver === 'neon') {
    const endpoint = neonEndpoint(databaseUrl);
    const doFetch = fetchImpl || globalThis.fetch;
    if (typeof doFetch !== 'function') throw new Error('this Node has no fetch');
    return async function statsByRule(sinceDays = 90, ruleLimit = 200) {
      const since = new Date(Date.now() - sinceDays * 86_400_000).toISOString();
      const cap = Math.max(1, Math.min(1000, Math.floor(ruleLimit)));
      const rules = await queryNeon(doFetch, endpoint, databaseUrl, RULE_SQL, [since, cap]);
      const reasons = await queryNeon(doFetch, endpoint, databaseUrl, REASON_SQL, [since]);
      return formatStats(rules, reasons);
    };
  }

  let createClient;
  if (pgClientFactory !== undefined) {
    if (typeof pgClientFactory !== 'function') {
      throw new Error('pgClientFactory must be a function');
    }
    createClient = pgClientFactory;
  } else {
    const Client = loadPgClientCtor(parsedUrl.hostname || 'local socket', pgRequire);
    createClient = (config) => new Client(config);
  }

  return async function statsByRule(sinceDays = 90, ruleLimit = 200) {
    const since = new Date(Date.now() - sinceDays * 86_400_000).toISOString();
    const cap = Math.max(1, Math.min(1000, Math.floor(ruleLimit)));
    const { rules, reasons } = await queryPg(createClient, databaseUrl, since, cap);
    return formatStats(rules, reasons);
  };
}

module.exports = { makeStatsByRule, neonEndpoint, RULE_SQL, REASON_SQL };
