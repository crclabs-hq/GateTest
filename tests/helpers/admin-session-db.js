'use strict';
/**
 * An in-memory stand-in for the Postgres tagged-template client, understanding
 * exactly the statements website/app/lib/admin-session-store.ts issues against
 * admin_sessions. Used to run the REAL store, session and guard modules without
 * a database (tests/admin-session-revocation.test.js and the admin harnesses).
 *
 *   const db = fakeAdminSessionDb();
 *   const store = loadTs(.../admin-session-store.ts, { './db': db.module });
 *   db.fail = true   // every query throws: the "database unreadable" case
 *
 * `db.queries` records { text, values } per call so a test can prove values
 * travel as parameters, never spliced into the statement text.
 */

const ledger = require('./schema-ledger');

/**
 * Creating the fake also installs a CURRENT migration ledger (ADR-003 stage 3: the store asks
 * assertSchema(1) and runs no DDL). `db.behind()` makes the ledger say the schema is behind.
 */
function fakeAdminSessionDb() {
  ledger.at(1);
  const state = { rows: [], queries: [], fail: false, behind: () => ledger.at(0), current: () => ledger.at(1), unreadable: () => ledger.unreadable(), release: () => ledger.reset() };
  const sql = async (strings, ...values) => {
    const text = strings.join('?').replace(/\s+/g, ' ').trim();
    state.queries.push({ text, values });
    if (state.fail) throw new Error('db down');
    if (/^INSERT INTO admin_sessions/.test(text)) {
      const [jti, subject, kind, expiresAt] = values;
      state.rows.push({ jti, subject, kind, expires_at: new Date(expiresAt), revoked_at: null });
      return [];
    }
    if (/^SELECT 1 AS ok FROM admin_sessions/.test(text)) {
      const [jti, subject] = values;
      return state.rows
        .filter((r) => r.jti === jti && r.subject === subject && !r.revoked_at && r.expires_at > new Date())
        .map(() => ({ ok: 1 }));
    }
    if (/^UPDATE admin_sessions SET revoked_at = NOW\(\) WHERE jti = \?/.test(text)) {
      for (const r of state.rows) if (r.jti === values[0] && !r.revoked_at) r.revoked_at = new Date();
      return [];
    }
    if (/^UPDATE admin_sessions SET revoked_at = NOW\(\) WHERE revoked_at IS NULL RETURNING jti/.test(text)) {
      const hit = state.rows.filter((r) => !r.revoked_at);
      for (const r of hit) r.revoked_at = new Date();
      return hit.map((r) => ({ jti: r.jti }));
    }
    throw new Error('fakeAdminSessionDb: unexpected statement: ' + text);
  };
  state.module = { getDb: () => sql };
  return state;
}

module.exports = { fakeAdminSessionDb };
