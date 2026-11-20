'use strict';

/**
 * The one sha256 of the console (ADR-015 section 8.4). Plain JavaScript so the deploy's
 * `node scripts/db-migrate.js --console` can load it without a TypeScript loader;
 * `contracts.ts` re-exports it for every TypeScript caller.
 *
 * A string is hashed as UTF-8 and a Buffer as its bytes, so a migration file read as raw
 * bytes and the same file read as text give one answer. Line endings are NOT normalised:
 * every row already in `control_migrations` holds this hash, and the product schema runner's
 * `checksumOf` (which normalises) belongs to the other ledger.
 */

const crypto = require('node:crypto');

/** @param {string | Buffer} input */
function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

module.exports = { sha256Hex };
