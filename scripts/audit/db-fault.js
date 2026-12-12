'use strict';

/**
 * Why the auditor could not read the database, as a fixed phrase and nothing else.
 * A driver error can carry the connection string, the host or a role name, and probes copy
 * err.message into their report reason; so a connection-level failure is rethrown here
 * with only DB_UNREADABLE and one fixed kind. A single query's own error (syntax, missing
 * table, a statement timeout) on a working connection is NOT a connection fault: the
 * caller keeps it, minus the URL, and it never counts toward blindness (blind.js).
 */

const DB_UNREADABLE = 'database connection unreadable';

const NET = {
  ECONNREFUSED: 'refused', ENOTFOUND: 'unreachable', EAI_AGAIN: 'unreachable', EHOSTUNREACH: 'unreachable',
  ENETUNREACH: 'unreachable', ETIMEDOUT: 'timeout', ECONNRESET: 'dropped', EPIPE: 'dropped', ENOENT: 'unreachable',
};

/** @returns {string|null} the fixed kind when `err` is a failure to connect or authenticate, else null */
function connectionFault(err) {
  const code = err && err.code ? String(err.code) : '';
  const msg = err && err.message ? String(err.message) : '';
  if (NET[code]) return NET[code];
  if (code.startsWith('28')) return 'auth';
  if (code.startsWith('08') || code === '3D000' || code === '57P01' || code === '57P02' || code === '57P03') return 'refused';
  if (/password authentication|no pg_hba|SASL|role .* does not exist|database .* does not exist/i.test(msg)) return 'auth';
  if (/connection terminated|connection timeout|timeout exceeded when trying to connect|ECONNREFUSED|server closed the connection/i.test(msg)) return 'timeout';
  return null;
}

/** The error to throw: a connection fault becomes the fixed phrase; any other message loses the URL. */
function sanitize(err, url) {
  const kind = connectionFault(err);
  if (kind) return new Error(`${DB_UNREADABLE}: ${kind}`);
  const msg = err && err.message ? String(err.message) : String(err);
  return new Error(url ? msg.split(url).join('[redacted]') : msg);
}

module.exports = { DB_UNREADABLE, connectionFault, sanitize };
