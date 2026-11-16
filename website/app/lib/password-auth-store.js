'use strict';
/**
 * Password sign-in — the database side of password-auth-core.js, on the
 * Neon tagged-template client (app/lib/db.ts getDb()).
 *
 * The tables (customers and its password columns, auth_tokens,
 * auth_login_failures) are owned by website/migrations/schema (ADR-003); this
 * store runs no DDL. A database behind the baseline, or a ledger it cannot
 * read, throws schema_not_checked before any statement is sent, and the flows
 * in password-auth-core.js answer 503 not_checked: never "bad credentials",
 * never an account, never a token, never a skipped login-failure counter.
 */

const { assertSchema } = require('./migrate/require-schema');

async function ensureSchema() {
  await assertSchema(1);
}

// The ledger answer is cached by requireSchema itself (ok forever, failure for 5 s).
function ensureSchemaOnce() {
  return ensureSchema();
}

const iso = (ms) => new Date(ms).toISOString();

function rowToCustomer(r) {
  if (!r) return null;
  return {
    id: r.id,
    email: r.email,
    github_login: r.github_login || null,
    password_hash: r.password_hash || null,
    email_verified_at: r.email_verified_at || null,
  };
}

/**
 * Build the store interface password-auth-core.js expects, over one Neon
 * `sql` tagged-template function.
 */
function createStore(sql) {
  return {
    ensureSchema: () => ensureSchemaOnce(sql),

    async findCustomerByEmail(email) {
      await ensureSchemaOnce(sql);
      const rows = await sql`SELECT id, email, github_login, password_hash, email_verified_at
        FROM customers WHERE LOWER(email) = ${email} LIMIT 1`;
      return rowToCustomer(rows && rows[0]);
    },

    async ensureCustomer(email) {
      await ensureSchemaOnce(sql);
      const existing = await this.findCustomerByEmail(email);
      if (existing) return existing;
      const id = require('node:crypto').randomUUID();
      await sql`INSERT INTO customers (id, email) VALUES (${id}, ${email})
        ON CONFLICT (email) DO NOTHING`;
      return (await this.findCustomerByEmail(email)) || { id, email, github_login: null, password_hash: null, email_verified_at: null };
    },

    async setPassword(customerId, hash, { verifiedAt, now }) {
      await ensureSchemaOnce(sql);
      const verified = verifiedAt ? iso(verifiedAt) : null;
      await sql`UPDATE customers
        SET password_hash = ${hash},
            password_updated_at = ${iso(now)},
            email_verified_at = COALESCE(email_verified_at, ${verified}::timestamptz)
        WHERE id = ${customerId}`;
    },

    async insertToken({ id, customerId, kind, tokenHash, payload, expiresAt, now }) {
      await ensureSchemaOnce(sql);
      await sql`INSERT INTO auth_tokens (id, customer_id, kind, token_hash, payload, expires_at, created_at)
        VALUES (${id}, ${customerId}, ${kind}, ${tokenHash}, ${payload || null}, ${iso(expiresAt)}, ${iso(now)})`;
    },

    async findToken(kind, tokenHash) {
      await ensureSchemaOnce(sql);
      const rows = await sql`SELECT t.id, t.customer_id, t.kind, t.payload, t.expires_at, t.used_at,
          c.email, c.github_login
        FROM auth_tokens t JOIN customers c ON c.id = t.customer_id
        WHERE t.kind = ${kind} AND t.token_hash = ${tokenHash} LIMIT 1`;
      return rows && rows[0] ? rows[0] : null;
    },

    async consumeToken(id, now) {
      await ensureSchemaOnce(sql);
      await sql`UPDATE auth_tokens SET used_at = ${iso(now)} WHERE id = ${id} AND used_at IS NULL`;
    },

    async invalidateTokens(customerId, kind, now) {
      await ensureSchemaOnce(sql);
      await sql`UPDATE auth_tokens SET used_at = ${iso(now)}
        WHERE customer_id = ${customerId} AND kind = ${kind} AND used_at IS NULL`;
    },

    async countFailures(key, sinceMs) {
      await ensureSchemaOnce(sql);
      const rows = await sql`SELECT COUNT(*)::int AS n FROM auth_login_failures
        WHERE scope_key = ${key} AND attempted_at > ${iso(sinceMs)}`;
      return rows && rows[0] ? Number(rows[0].n) || 0 : 0;
    },

    async recordFailure(key, now) {
      await ensureSchemaOnce(sql);
      await sql`INSERT INTO auth_login_failures (scope_key, attempted_at) VALUES (${key}, ${iso(now)})`;
      // Opportunistic prune of this key's rows that have aged out of every window.
      await sql`DELETE FROM auth_login_failures WHERE scope_key = ${key} AND attempted_at < ${iso(now - 24 * 60 * 60 * 1000)}`;
    },

    async clearFailures(key) {
      await ensureSchemaOnce(sql);
      await sql`DELETE FROM auth_login_failures WHERE scope_key = ${key}`;
    },
  };
}

module.exports = { ensureSchema, createStore };
