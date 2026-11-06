'use strict';

/**
 * The two-method adapter the migration runner is written against (ADR-003).
 *
 * `fromSql(sql)` wraps the client every store already gets from db-driver.js
 * (`createSql`, the same one `getDb()` returns): `sql.query` for reads and
 * `sql.transaction` for an all-or-nothing batch. Both drivers (Neon HTTP and the
 * pg Pool) honour that surface, so the runner needs no driver of its own and
 * no new dependency.
 */

const { createSql } = require('../db-driver');

function fromSql(sql) {
  return {
    async query(text, params = []) {
      return sql.query(text, params);
    },
    async transaction(statements) {
      await sql.transaction(statements.map((s) => sql.query(s.text, s.params || [])));
    },
  };
}

/** The adapter for `url`; throws when there is no URL or it is not a postgres:// URL. */
function fromUrl(url, env = process.env) {
  return fromSql(createSql(url, {}, env));
}

module.exports = { fromSql, fromUrl };
