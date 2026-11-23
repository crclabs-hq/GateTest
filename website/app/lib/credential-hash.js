'use strict';
/**
 * The one definition of how a customer-issued credential is stored: its SHA-256 hex digest.
 * gt_live_ (api-key.ts), gtmcp_ (mcp-subscription-store.js) and gtns_ (no-slop-gate-store.js) keys
 * all go through hashCredential, so a lookup and a write can never disagree on the form.
 * Migration 0011 backfills gtmcp_ rows with the same digest in SQL (encode(sha256(...), 'hex'));
 * tests/heavy/mcp-key-hash-pg.test.js proves the two agree on a real PostgreSQL.
 *
 * The keys are 256-bit random, so an unsalted fast hash is sufficient: there is nothing to
 * brute-force, and an indexed equality lookup needs a deterministic digest.
 */
const crypto = require('crypto');

/** The only form a key takes in the database. */
function hashCredential(key) {
  return crypto.createHash('sha256').update(String(key), 'utf8').digest('hex');
}

/** The first `length` characters of a key, for display and support (never enough to use it). */
function credentialPrefix(key, length = 10) {
  return String(key).slice(0, length);
}

module.exports = { hashCredential, credentialPrefix };
