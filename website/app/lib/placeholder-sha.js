'use strict';

// One definition of the placeholder commit digest for API-submitted scans.
// An API request has no pushed commit, but scan_queue.sha is NOT NULL and
// indexed with repository, so the row gets a stable 40-hex value derived from
// what was asked for. It is an identifier, never a security boundary
// (idempotency is event_id); SHA-256 truncated to 40 hex keeps the column's
// commit-shaped width without using a weak hash.
const crypto = require('node:crypto');

function placeholderSha(input) {
  return crypto.createHash('sha256').update(String(input)).digest('hex').slice(0, 40);
}

module.exports = { placeholderSha };
