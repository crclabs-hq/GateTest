'use strict';

/**
 * Sovereign 10-Minute CISO Demo Fixture — Intentional Vulnerable API Handlers.
 * Contains:
 *   1. Multi-line SQL injection (req.query.id -> sql -> db.query)
 *   2. Cross-tenant data leak (db.findMany missing tenantId filter)
 */

async function getUserById(req, db) {
  const id = req.query.id;
  const sql = 'SELECT * FROM users WHERE id = ' + id;
  return db.query(sql);
}

async function listActiveUsers(db) {
  return db.findMany({ where: { active: true } });
}

module.exports = {
  getUserById,
  listActiveUsers,
};
