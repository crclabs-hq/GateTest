'use strict';

const { assertSchema } = require('../migrate/require-schema');

/**
 * GateTest Ops app — database schema. ONE definition of the tables the app
 * API owns. Everything the app needs to remember between requests lives in
 * Postgres (Forbidden #2: no in-memory state on serverless).
 *
 *   ops_app_pairing_codes  one row per minted pairing code. Only the sha256 of
 *                          the code is stored; used_at makes it single use.
 *   ops_app_devices        a paired phone: its P-256 public key (for signed
 *                          actions), the sha256 of its bearer token (never the
 *                          token), and its push token. revoked_at kills it.
 *   ops_app_nonces         every signed request's nonce, kept until it can no
 *                          longer be replayed (the timestamp window).
 *   ops_app_audit          one row per attempted action and pairing attempt.
 *   ops_app_alert_state    when each alert condition was last pushed (dedupe).
 */

/** The tables are owned by website/migrations/schema (ADR-003); a database behind it throws schema_not_checked. */
async function ensureSchema(_sql) {
  await assertSchema(1);
}

module.exports = { ensureSchema };
