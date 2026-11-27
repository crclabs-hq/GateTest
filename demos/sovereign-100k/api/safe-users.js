'use strict';

/**
 * Sovereign 10-Minute CISO Demo Fixture — Clean Negative Control API Handlers.
 * Parameterized SQL query + explicit tenantId isolation filter.
 * MUST produce 0 findings across JS taint and custom AST invariants.
 */

async function getUserByIdSafe(req, db) {
  const id = Number(req.query.id);
  return db.query('SELECT * FROM users WHERE id = $1 AND tenant_id = $2', [id, req.tenantId]);
}

async function listActiveUsersSafe(db, tenantId) {
  return db.findMany({ where: { active: true, tenantId } });
}

module.exports = {
  getUserByIdSafe,
  listActiveUsersSafe,
};
