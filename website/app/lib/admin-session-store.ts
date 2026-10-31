/**
 * Server-side record of admin sessions (GT-3.4 part 2).
 *
 * A signed cookie alone cannot be revoked: whoever holds a copy keeps access
 * until it expires. Every admin session therefore has a row here, keyed by the
 * random `jti` the cookie carries, and the cookie is honoured only while its
 * row exists, is unexpired and is not revoked. State lives in Postgres only
 * (Forbidden #2); every query is parameterised.
 *
 *   admin_sessions(jti, subject, kind, created_at, expires_at, revoked_at)
 *
 * Three-state answer (Doctrine #1): a lookup says "active", "inactive" (no row,
 * revoked or expired) or "not_checked" (no database, or the query threw). The
 * caller treats "not_checked" as NOT admin: a database outage must never grant
 * admin, and it is logged so the outage is visible.
 */

import crypto from "crypto";
import { getDb } from "./db";

export type AdminSessionKind = "github" | "password";
export type SessionState = "active" | "inactive" | "not_checked";

let _schemaReady: Promise<boolean> | null = null;

/** Idempotent schema init, same inline pattern as admin-lockout.ts. */
async function ensureSchema(): Promise<boolean> {
  if (_schemaReady) return _schemaReady;
  _schemaReady = (async () => {
    try {
      const sql = getDb();
      await sql`CREATE TABLE IF NOT EXISTS admin_sessions (
        jti        TEXT PRIMARY KEY,
        subject    TEXT NOT NULL,
        kind       TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        expires_at TIMESTAMPTZ NOT NULL,
        revoked_at TIMESTAMPTZ
      )`;
      await sql`CREATE INDEX IF NOT EXISTS admin_sessions_subject_idx ON admin_sessions(subject)`;
      return true;
    } catch (err) { // error-ok — reported as not_checked by every caller
      _schemaReady = null;
      console.warn("[admin-session-store] schema init failed:", (err as Error)?.message);
      return false;
    }
  })();
  return _schemaReady;
}

function notChecked(why: string): void {
  console.warn(`[admin-session-store] not checked: ${why}`);
}

/** A fresh, unguessable session id. */
export function newSessionId(): string {
  return crypto.randomBytes(24).toString("base64url");
}

/**
 * Record a new session. Returns its jti, or null when it could not be stored
 * (the caller must then refuse to sign the user in).
 */
export async function createAdminSession(
  subject: string,
  kind: AdminSessionKind,
  expiresAt: Date,
): Promise<string | null> {
  if (!process.env.DATABASE_URL) { notChecked("DATABASE_URL unset, cannot create session"); return null; }
  try {
    if (!(await ensureSchema())) return null;
    const jti = newSessionId();
    const sql = getDb();
    await sql`INSERT INTO admin_sessions (jti, subject, kind, expires_at)
              VALUES (${jti}, ${subject}, ${kind}, ${expiresAt.toISOString()})`;
    return jti;
  } catch (err) { // error-ok — surfaced to the caller as null
    notChecked(`create failed: ${(err as Error)?.message}`);
    return null;
  }
}

/** Is this jti, for this subject, a live session? */
export async function adminSessionState(jti: string, subject: string): Promise<SessionState> {
  if (!process.env.DATABASE_URL) { notChecked("DATABASE_URL unset"); return "not_checked"; }
  try {
    if (!(await ensureSchema())) return "not_checked";
    const sql = getDb();
    const rows = await sql`SELECT 1 AS ok FROM admin_sessions
      WHERE jti = ${jti} AND subject = ${subject} AND revoked_at IS NULL AND expires_at > NOW()
      LIMIT 1`;
    return rows.length > 0 ? "active" : "inactive";
  } catch (err) { // error-ok — a failed lookup is "not checked", never admin
    notChecked(`lookup failed: ${(err as Error)?.message}`);
    return "not_checked";
  }
}

/** Revoke exactly one session. Returns false when it could not be recorded. */
export async function revokeAdminSession(jti: string): Promise<boolean> {
  if (!process.env.DATABASE_URL) { notChecked("DATABASE_URL unset, cannot revoke"); return false; }
  try {
    if (!(await ensureSchema())) return false;
    const sql = getDb();
    await sql`UPDATE admin_sessions SET revoked_at = NOW() WHERE jti = ${jti} AND revoked_at IS NULL`;
    return true;
  } catch (err) { // error-ok — reported to the caller
    notChecked(`revoke failed: ${(err as Error)?.message}`);
    return false;
  }
}

/** Revoke every live admin session ("sign out everywhere"). Returns the count, or null if not recorded. */
export async function revokeAllAdminSessions(): Promise<number | null> {
  if (!process.env.DATABASE_URL) { notChecked("DATABASE_URL unset, cannot revoke all"); return null; }
  try {
    if (!(await ensureSchema())) return null;
    const sql = getDb();
    const rows = await sql`UPDATE admin_sessions SET revoked_at = NOW() WHERE revoked_at IS NULL RETURNING jti`;
    return rows.length;
  } catch (err) { // error-ok — reported to the caller
    notChecked(`revoke-all failed: ${(err as Error)?.message}`);
    return null;
  }
}
