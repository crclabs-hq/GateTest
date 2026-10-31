'use strict';
/**
 * Postgres adapter for the secrets store, on the Neon tagged-template client
 * (app/lib/db.ts getDb()). Schema is applied the way every other store in
 * app/lib does it: idempotent CREATE TABLE IF NOT EXISTS before the first
 * query in a process, memoised, retried after a failure.
 */

async function ensureSchema(sql) {
  await sql`CREATE TABLE IF NOT EXISTS platform_secrets (
    name TEXT PRIMARY KEY,
    ciphertext TEXT NOT NULL,
    iv TEXT NOT NULL,
    tag TEXT NOT NULL,
    key_version TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_by TEXT,
    last_verified_at TIMESTAMPTZ,
    liveness TEXT
  )`;
  await sql`CREATE TABLE IF NOT EXISTS platform_secret_audit (
    id BIGSERIAL PRIMARY KEY,
    at TIMESTAMPTZ NOT NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    name TEXT,
    ip TEXT,
    outcome TEXT NOT NULL,
    detail TEXT,
    prev_hash TEXT NOT NULL UNIQUE,
    hash TEXT NOT NULL
  )`;
  await sql`CREATE TABLE IF NOT EXISTS admin_step_up_attempts (
    id BIGSERIAL PRIMARY KEY,
    scope_key TEXT NOT NULL,
    attempted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`;
  await sql`CREATE INDEX IF NOT EXISTS idx_admin_step_up_key_time ON admin_step_up_attempts(scope_key, attempted_at)`;
  // One-time claims (a used code, an escalation marker) are unique by key so two instances cannot both win.
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_admin_step_up_claims ON admin_step_up_attempts(scope_key)
    WHERE scope_key LIKE 'used:%' OR scope_key LIKE 'esc:%'`;
  // Additive (2026-10-31): the previous versions of a secret, same envelope, same name-bound AAD.
  await sql`CREATE TABLE IF NOT EXISTS platform_secret_history (
    id BIGSERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    ciphertext TEXT NOT NULL,
    iv TEXT NOT NULL,
    tag TEXT NOT NULL,
    key_version TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    replaced_at TIMESTAMPTZ NOT NULL,
    replaced_by TEXT,
    UNIQUE (name, iv)
  )`;
  await sql`CREATE INDEX IF NOT EXISTS idx_platform_secret_history_name ON platform_secret_history(name, id DESC)`;
}

const iso = (v) => (v ? new Date(v).toISOString() : null);

function toSecret(r) {
  return {
    name: r.name,
    ciphertext: r.ciphertext,
    iv: r.iv,
    tag: r.tag,
    keyVersion: r.key_version,
    fingerprint: r.fingerprint,
    updatedAt: iso(r.updated_at),
    updatedBy: r.updated_by || null,
    lastVerifiedAt: iso(r.last_verified_at),
    liveness: r.liveness || null,
  };
}

function toHistory(r) {
  return {
    id: Number(r.id),
    name: r.name,
    ciphertext: r.ciphertext,
    iv: r.iv,
    tag: r.tag,
    keyVersion: r.key_version,
    fingerprint: r.fingerprint,
    replacedAt: iso(r.replaced_at),
    replacedBy: r.replaced_by || null,
  };
}

function toAudit(r) {
  return {
    id: Number(r.id),
    at: iso(r.at),
    actor: r.actor,
    action: r.action,
    name: r.name,
    ip: r.ip,
    outcome: r.outcome,
    detail: r.detail,
    prevHash: r.prev_hash,
    hash: r.hash,
  };
}

function createPgAdapter(sql) {
  let ready = null;
  const schema = () => {
    if (!ready) ready = ensureSchema(sql).catch((err) => { ready = null; throw err; });
    return ready;
  };
  return {
    ensureSchema: schema,
    async listSecrets() {
      await schema();
      return (await sql`SELECT * FROM platform_secrets ORDER BY name`).map(toSecret);
    },
    async getSecret(name) {
      await schema();
      const rows = await sql`SELECT * FROM platform_secrets WHERE name = ${name} LIMIT 1`;
      return rows[0] ? toSecret(rows[0]) : null;
    },
    async upsertSecret(s) {
      await schema();
      await sql`INSERT INTO platform_secrets (name, ciphertext, iv, tag, key_version, fingerprint, updated_at, updated_by)
        VALUES (${s.name}, ${s.ciphertext}, ${s.iv}, ${s.tag}, ${s.keyVersion}, ${s.fingerprint}, ${s.updatedAt}, ${s.updatedBy})
        ON CONFLICT (name) DO UPDATE SET ciphertext = EXCLUDED.ciphertext, iv = EXCLUDED.iv, tag = EXCLUDED.tag,
          key_version = EXCLUDED.key_version, fingerprint = EXCLUDED.fingerprint, updated_at = EXCLUDED.updated_at,
          updated_by = EXCLUDED.updated_by,
          last_verified_at = CASE WHEN platform_secrets.fingerprint = EXCLUDED.fingerprint THEN platform_secrets.last_verified_at END,
          liveness = CASE WHEN platform_secrets.fingerprint = EXCLUDED.fingerprint THEN platform_secrets.liveness END`;
    },
    async deleteSecret(name) {
      await schema();
      const rows = await sql`DELETE FROM platform_secrets WHERE name = ${name} RETURNING name`;
      return rows.length > 0;
    },
    /**
     * The upsert and its audit row as ONE statement (a data-modifying CTE), so
     * Postgres commits both or neither on any client — the Neon HTTP driver
     * included, which has no interactive transaction. A prev_hash collision
     * (23505) aborts the upsert too, and appendAudit re-runs the pair on the
     * new tail. Same column rules as upsertSecret.
     */
    async upsertSecretAudited(s, r) {
      await schema();
      const rows = await sql`WITH changed AS (
          INSERT INTO platform_secrets (name, ciphertext, iv, tag, key_version, fingerprint, updated_at, updated_by)
          VALUES (${s.name}, ${s.ciphertext}, ${s.iv}, ${s.tag}, ${s.keyVersion}, ${s.fingerprint}, ${s.updatedAt}, ${s.updatedBy})
          ON CONFLICT (name) DO UPDATE SET ciphertext = EXCLUDED.ciphertext, iv = EXCLUDED.iv, tag = EXCLUDED.tag,
            key_version = EXCLUDED.key_version, fingerprint = EXCLUDED.fingerprint, updated_at = EXCLUDED.updated_at,
            updated_by = EXCLUDED.updated_by,
            last_verified_at = CASE WHEN platform_secrets.fingerprint = EXCLUDED.fingerprint THEN platform_secrets.last_verified_at END,
            liveness = CASE WHEN platform_secrets.fingerprint = EXCLUDED.fingerprint THEN platform_secrets.liveness END
          RETURNING name)
        INSERT INTO platform_secret_audit (at, actor, action, name, ip, outcome, detail, prev_hash, hash)
        SELECT ${r.at}::timestamptz, ${r.actor}::text, ${r.action}::text, ${r.name}::text, ${r.ip}::text,
          ${r.outcome}::text, ${r.detail}::text, ${r.prevHash}::text, ${r.hash}::text FROM changed
        RETURNING id`;
      return rows.length > 0;
    },
    /**
     * The delete and its audit row as ONE statement: the audit row is written
     * only if a row was deleted, and a failed audit insert undoes the delete.
     * false = nothing was there and NOTHING was written (the caller audits that).
     */
    async deleteSecretAudited(name, r) {
      await schema();
      const rows = await sql`WITH gone AS (DELETE FROM platform_secrets WHERE name = ${name} RETURNING name)
        INSERT INTO platform_secret_audit (at, actor, action, name, ip, outcome, detail, prev_hash, hash)
        SELECT ${r.at}::timestamptz, ${r.actor}::text, ${r.action}::text, ${r.name}::text, ${r.ip}::text,
          ${r.outcome}::text, ${r.detail}::text, ${r.prevHash}::text, ${r.hash}::text FROM gone
        RETURNING id`;
      return rows.length > 0;
    },
    /** Re-encrypt one row only if it still carries the key version the sweep read. */
    async replaceCipher(name, fromVersion, c) {
      await schema();
      const rows = await sql`UPDATE platform_secrets SET ciphertext = ${c.ciphertext}, iv = ${c.iv}, tag = ${c.tag}, key_version = ${c.keyVersion}
        WHERE name = ${name} AND key_version = ${fromVersion} RETURNING name`;
      return rows.length > 0;
    },
    /**
     * The master-key sweep's re-encrypt and its audit row as ONE statement,
     * like upsertSecretAudited: the audit row is written only if a row moved,
     * and a prev_hash collision (23505) aborts the UPDATE too, so
     * appendAudit re-runs the pair on the new tail. false = the row no longer
     * carried `fromVersion` and NOTHING was written (the caller audits that).
     */
    async replaceCipherAudited(name, fromVersion, c, r) {
      await schema();
      const rows = await sql`WITH moved AS (
          UPDATE platform_secrets SET ciphertext = ${c.ciphertext}, iv = ${c.iv}, tag = ${c.tag}, key_version = ${c.keyVersion}
          WHERE name = ${name} AND key_version = ${fromVersion} RETURNING name)
        INSERT INTO platform_secret_audit (at, actor, action, name, ip, outcome, detail, prev_hash, hash)
        SELECT ${r.at}::timestamptz, ${r.actor}::text, ${r.action}::text, ${r.name}::text, ${r.ip}::text,
          ${r.outcome}::text, ${r.detail}::text, ${r.prevHash}::text, ${r.hash}::text FROM moved
        RETURNING id`;
      return rows.length > 0;
    },
    async setLiveness(name, liveness, atIso) {
      await schema();
      const rows = await sql`UPDATE platform_secrets SET liveness = ${liveness}, last_verified_at = ${atIso}
        WHERE name = ${name} RETURNING name`;
      return rows.length > 0;
    },
    async lastAudit() {
      await schema();
      const rows = await sql`SELECT hash FROM platform_secret_audit ORDER BY id DESC LIMIT 1`;
      return rows[0] || null;
    },
    async insertAudit(r) {
      await schema();
      await sql`INSERT INTO platform_secret_audit (at, actor, action, name, ip, outcome, detail, prev_hash, hash)
        VALUES (${r.at}, ${r.actor}, ${r.action}, ${r.name}, ${r.ip}, ${r.outcome}, ${r.detail}, ${r.prevHash}, ${r.hash})`;
    },
    async listAudit(limit) {
      await schema();
      const n = Math.max(1, Math.min(500, Number(limit) || 50));
      return (await sql`SELECT * FROM platform_secret_audit ORDER BY id DESC LIMIT ${n}`).map(toAudit);
    },
    async allAudit() {
      await schema();
      return (await sql`SELECT * FROM platform_secret_audit ORDER BY id ASC`).map(toAudit);
    },
    async countStepUp(key, sinceIso) {
      await schema();
      const rows = await sql`SELECT COUNT(*)::int AS n FROM admin_step_up_attempts WHERE scope_key = ${key} AND attempted_at > ${sinceIso}`;
      return rows[0] ? Number(rows[0].n) : 0;
    },
    /** Ascending timestamps (ISO) of `key` rows newer than `sinceIso`. */
    async listStepUp(key, sinceIso, limit) {
      await schema();
      const n = Math.max(1, Math.min(2000, Number(limit) || 200));
      const rows = await sql`SELECT attempted_at FROM admin_step_up_attempts WHERE scope_key = ${key} AND attempted_at > ${sinceIso}
        ORDER BY attempted_at ASC LIMIT ${n}`;
      return rows.map((r) => iso(r.attempted_at));
    },
    /** @returns {Promise<number>} the new row's id. Old rows are swept (recovery-code claims are kept for good). */
    async recordStepUp(key, atIso) {
      await schema();
      const rows = await sql`INSERT INTO admin_step_up_attempts (scope_key, attempted_at) VALUES (${key}, ${atIso}) RETURNING id`;
      await sql`DELETE FROM admin_step_up_attempts WHERE attempted_at < NOW() - INTERVAL '3 days' AND scope_key NOT LIKE 'used:recovery:%'`;
      return Number(rows[0].id);
    },
    async removeStepUp(id) {
      await schema();
      await sql`DELETE FROM admin_step_up_attempts WHERE id = ${id}`;
    },
    /** true = this call took the claim (first use); false = already taken. */
    async claimStepUp(key, atIso) {
      await schema();
      const rows = await sql`INSERT INTO admin_step_up_attempts (scope_key, attempted_at) VALUES (${key}, ${atIso})
        ON CONFLICT (scope_key) WHERE scope_key LIKE 'used:%' OR scope_key LIKE 'esc:%' DO NOTHING RETURNING id`;
      return rows.length > 0;
    },
    /** When the admin session `jti` was created (a recent sign-in), or null. */
    async sessionCreatedAt(jti) {
      await schema();
      const rows = await sql`SELECT created_at FROM admin_sessions WHERE jti = ${jti} AND revoked_at IS NULL AND expires_at > NOW() LIMIT 1`;
      return rows[0] ? iso(rows[0].created_at) : null;
    },
    async listAuditFor(name, limit) {
      await schema();
      const n = Math.max(1, Math.min(500, Number(limit) || 50));
      return (await sql`SELECT * FROM platform_secret_audit WHERE name = ${name} ORDER BY id DESC LIMIT ${n}`).map(toAudit);
    },
    /** Keep the row being replaced; the same bytes twice (same name + iv) are one version. */
    async pushHistory(row, by, atIso) {
      await schema();
      await sql`INSERT INTO platform_secret_history (name, ciphertext, iv, tag, key_version, fingerprint, replaced_at, replaced_by)
        VALUES (${row.name}, ${row.ciphertext}, ${row.iv}, ${row.tag}, ${row.keyVersion}, ${row.fingerprint}, ${atIso}, ${by})
        ON CONFLICT (name, iv) DO NOTHING`;
    },
    async pruneHistory(name, keep) {
      await schema();
      await sql`DELETE FROM platform_secret_history WHERE name = ${name}
        AND id NOT IN (SELECT id FROM platform_secret_history WHERE name = ${name} ORDER BY id DESC LIMIT ${keep})`;
    },
    async listHistory(name, limit) {
      await schema();
      const n = Math.max(1, Math.min(100, Number(limit) || 10));
      return (await sql`SELECT * FROM platform_secret_history WHERE name = ${name} ORDER BY id DESC LIMIT ${n}`).map(toHistory);
    },
    async getHistory(name, id) {
      await schema();
      const rows = await sql`SELECT * FROM platform_secret_history WHERE name = ${name} AND id = ${id} LIMIT 1`;
      return rows[0] ? toHistory(rows[0]) : null;
    },
    async allHistory() {
      await schema();
      return (await sql`SELECT * FROM platform_secret_history ORDER BY id ASC`).map(toHistory);
    },
    /** Re-encrypt one history row only if it still carries the key version the sweep read. */
    async replaceHistoryCipher(id, fromVersion, c) {
      await schema();
      const rows = await sql`UPDATE platform_secret_history SET ciphertext = ${c.ciphertext}, iv = ${c.iv}, tag = ${c.tag}, key_version = ${c.keyVersion}
        WHERE id = ${id} AND key_version = ${fromVersion} RETURNING id`;
      return rows.length > 0;
    },
  };
}

module.exports = { createPgAdapter, ensureSchema };
