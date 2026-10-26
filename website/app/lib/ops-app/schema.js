'use strict';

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

async function ensureSchema(sql) {
  await sql`CREATE TABLE IF NOT EXISTS ops_app_pairing_codes (
    code_hash TEXT PRIMARY KEY,
    created_by TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ
  )`;
  await sql`CREATE TABLE IF NOT EXISTS ops_app_devices (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    public_key TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    token_expires_at TIMESTAMPTZ NOT NULL,
    last_seen_at TIMESTAMPTZ,
    revoked_at TIMESTAMPTZ,
    apns_token TEXT,
    apns_environment TEXT
  )`;
  await sql`CREATE TABLE IF NOT EXISTS ops_app_nonces (
    device_id TEXT NOT NULL,
    nonce TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (device_id, nonce)
  )`;
  await sql`CREATE TABLE IF NOT EXISTS ops_app_audit (
    id BIGSERIAL PRIMARY KEY,
    at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    device_id TEXT,
    action TEXT NOT NULL,
    target TEXT,
    outcome TEXT NOT NULL,
    detail TEXT
  )`;
  await sql`CREATE INDEX IF NOT EXISTS idx_ops_app_audit_at ON ops_app_audit (at DESC)`;
  await sql`CREATE TABLE IF NOT EXISTS ops_app_alert_state (
    alert_key TEXT PRIMARY KEY,
    last_sent_at TIMESTAMPTZ NOT NULL
  )`;
}

module.exports = { ensureSchema };
