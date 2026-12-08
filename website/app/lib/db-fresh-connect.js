'use strict';

/**
 * Fresh-connection probe for the deep health db check.
 *
 * A pooled query rides a connection that was opened earlier, so it stays green
 * while the server refuses every NEW connection (measured 2026-12-05: four hours
 * of `could not open shared memory segment` with db reading ok). This opens one
 * short-lived client OUTSIDE the pool, runs `select 1`, and closes it in finally.
 * Nothing is kept between calls. Neon (HTTP) URLs have no pool to be stale, so
 * the caller skips this for them (`driverFor`).
 */

const { redactText } = require('../../../src/core/redact');

const CONNECT_TIMEOUT_MS = 3000;

/** The error text with credentials, hosts and addresses removed, bounded in length. */
function redactDbError(err, url) {
  let text = err && err.message ? String(err.message) : String(err);
  const secrets = [];
  try {
    const u = new URL(url);
    for (const s of [u.password, u.username, u.hostname, decodeURIComponent(u.password || '')]) if (s) secrets.push(s);
  } catch { /* an unparseable URL has nothing to strip */ }
  for (const s of secrets) text = text.split(s).join('[redacted]');
  text = text.replace(/postgres(?:ql)?:\/\/\S+/gi, '[redacted]').replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, '[redacted]');
  text = redactText(text);
  text = text.replace(/\s+/g, ' ').trim();
  return text.slice(0, 160) || 'unknown error';
}

/**
 * Resolve `{ ok: true }` or `{ ok: false, message }`. Never throws.
 * `Client` is injectable for tests; production uses `pg`.
 */
async function probeFreshConnection(url, { Client, timeoutMs = CONNECT_TIMEOUT_MS } = {}) {
  let client;
  try {
    const ClientCtor = Client || require('pg').Client;
    client = new ClientCtor({ connectionString: url, connectionTimeoutMillis: timeoutMs, statement_timeout: timeoutMs, application_name: 'gatetest-health-probe' });
    client.on('error', () => {});
    await client.connect();
    await client.query('select 1');
    return { ok: true };
  } catch (err) {
    return { ok: false, message: redactDbError(err, url) };
  } finally {
    if (client) {
      try { await client.end(); } catch { /* the probe result is already decided */ }
    }
  }
}

module.exports = { probeFreshConnection, redactDbError, CONNECT_TIMEOUT_MS };
