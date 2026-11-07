/**
 * Admin auth lockout + audit log (Manifest item #20).
 *
 * Hardens /api/admin/auth against brute-force by tracking per-IP failure
 * counts in Neon. After N failed attempts within a sliding window, the
 * IP is locked out for a configurable cooldown.
 *
 * Also records successful logins to an audit table so suspicious access
 * patterns surface in /admin/health.
 *
 * Serverless-safe: every call is a single Postgres query via the
 * neon serverless driver (no in-memory state).
 *
 * FAILS CLOSED (2026-11-07, ADR-003 stage 3b; the old text here said the
 * opposite and was the defect):
 *   When the lockout state cannot be read or written (no DATABASE_URL, the
 *   schema is behind, the query throws) checkLockout / recordFailure answer
 *   `checked: false` and the login route refuses the attempt with a 503
 *   WITHOUT comparing the password. A database fault must never remove
 *   brute-force protection. No session can be issued without the database
 *   anyway (admin-session-store), so nothing that worked is lost.
 *
 * Schema: owned by website/migrations/schema (ADR-003). This module creates
 * nothing; a database behind the baseline throws schema_not_checked.
 * Columns (see 0001_baseline.sql):
 *   admin_auth_attempts(
 *     ip               TEXT PRIMARY KEY,
 *     failed_count     INTEGER NOT NULL DEFAULT 0,
 *     first_failure_at TIMESTAMPTZ,
 *     last_attempt_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 *     locked_until     TIMESTAMPTZ
 *   )
 *   admin_auth_audit(
 *     id          BIGSERIAL PRIMARY KEY,
 *     ts          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 *     ip          TEXT,
 *     result      TEXT NOT NULL,  -- 'success' | 'fail' | 'locked'
 *     user_agent  TEXT
 *   )
 */

import { getDb } from "./db";

// ---------------------------------------------------------------------------
// Tunables (Bible: pre-authorized to change without Boss Rule)
// ---------------------------------------------------------------------------

const MAX_FAILURES_BEFORE_LOCKOUT = 5;
const WINDOW_MS = 15 * 60 * 1000;        // 15-minute rolling window
export const LOCKOUT_MS = 30 * 60 * 1000;       // 30-minute cooldown

// ---------------------------------------------------------------------------
// Schema: owned by website/migrations/schema (ADR-003); a database behind it throws schema_not_checked.
// ---------------------------------------------------------------------------

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { assertSchema } = require("./migrate/require-schema") as {
  assertSchema: (minVersion: number) => Promise<void>;
};

async function ensureSchema(): Promise<void> {
  await assertSchema(1);
}

// The lockout is keyed on lib/client-ip.js clientKey() (the IPv4 address or
// the IPv6 /64 — one subscriber's whole allocation), and the audit rows carry
// clientIp() (the full address). Both come from the call site: the one
// definition of the client address. (Until 2026-10-25 this file had its own
// reader that took the FIRST forwarding-header entry, which the client
// writes: anyone could dodge the lockout, or lock an admin's address out,
// with one typed header.) The `ip` column of admin_auth_attempts therefore
// holds a key — `2001:db8:1:2::/64` for IPv6 — not always an address.

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface LockoutState {
  locked: boolean;
  lockedUntil: Date | null;
  failedCount: number;
  /** false: the state could not be read or written; the caller must refuse the attempt. */
  checked: boolean;
  /** Why it was not checked: the schema is behind (an honest "not checked"), or any other database fault. */
  unchecked?: "schema_not_checked" | "unavailable";
}

const OK = (locked: boolean, lockedUntil: Date | null, failedCount: number): LockoutState =>
  ({ locked, lockedUntil, failedCount, checked: true });

/** Fail closed: unknown state is a refusal, never a pass. */
function unchecked(err?: unknown): LockoutState {
  const code = (err as { code?: string } | null)?.code;
  return {
    locked: false,
    lockedUntil: null,
    failedCount: 0,
    checked: false,
    unchecked: code === "schema_not_checked" ? "schema_not_checked" : "unavailable",
  };
}

/**
 * Returns the current lockout state for the given IP.
 *
 * Fails closed: `checked: false` when the DB is unavailable or the schema is behind.
 */
export async function checkLockout(ip: string): Promise<LockoutState> {
  if (!process.env.DATABASE_URL) {
    return unchecked();
  }
  try {
    await ensureSchema();
    const sql = getDb();
    const rows = (await sql`
      SELECT failed_count, locked_until
      FROM admin_auth_attempts
      WHERE ip = ${ip}
    `) as Array<{ failed_count: number; locked_until: string | null }>;
    if (rows.length === 0) {
      return OK(false, null, 0);
    }
    const row = rows[0];
    const lockedUntil = row.locked_until ? new Date(row.locked_until) : null;
    const locked = !!lockedUntil && lockedUntil.getTime() > Date.now();
    return OK(locked, lockedUntil, row.failed_count);
  } catch (err) { // error-ok — fails closed: the caller refuses the attempt on checked:false
    // eslint-disable-next-line no-console
    console.warn("[admin-lockout] checkLockout not checked (failing closed):", (err as Error)?.message);
    return unchecked(err);
  }
}

/**
 * Record a failed login attempt. If the failure pushes the count past
 * MAX_FAILURES_BEFORE_LOCKOUT within WINDOW_MS, the IP is locked for
 * LOCKOUT_MS.
 *
 * @returns the new lockout state after the failure is recorded.
 */
export async function recordFailure(ip: string, userAgent: string | null, auditIp: string = ip): Promise<LockoutState> {
  if (!process.env.DATABASE_URL) {
    return unchecked();
  }
  try {
    await ensureSchema();
    const sql = getDb();

    const windowStart = new Date(Date.now() - WINDOW_MS);
    const lockoutUntil = new Date(Date.now() + LOCKOUT_MS);

    // Upsert + window-reset in one query. If first_failure_at is older
    // than the window, reset the counter; otherwise increment it. Lock
    // if the new count exceeds the threshold.
    const rows = (await sql`
      INSERT INTO admin_auth_attempts (ip, failed_count, first_failure_at, last_attempt_at)
      VALUES (${ip}, 1, NOW(), NOW())
      ON CONFLICT (ip) DO UPDATE SET
        failed_count = CASE
          WHEN admin_auth_attempts.first_failure_at < ${windowStart.toISOString()}
            THEN 1
          ELSE admin_auth_attempts.failed_count + 1
        END,
        first_failure_at = CASE
          WHEN admin_auth_attempts.first_failure_at < ${windowStart.toISOString()}
            THEN NOW()
          ELSE admin_auth_attempts.first_failure_at
        END,
        last_attempt_at = NOW(),
        locked_until = CASE
          WHEN (CASE
                  WHEN admin_auth_attempts.first_failure_at < ${windowStart.toISOString()}
                    THEN 1
                  ELSE admin_auth_attempts.failed_count + 1
                END) >= ${MAX_FAILURES_BEFORE_LOCKOUT}
            THEN ${lockoutUntil.toISOString()}::TIMESTAMPTZ
          ELSE admin_auth_attempts.locked_until
        END
      RETURNING failed_count, locked_until
    `) as Array<{ failed_count: number; locked_until: string | null }>;

    await sql`
      INSERT INTO admin_auth_audit (ip, result, user_agent)
      VALUES (${auditIp}, 'fail', ${userAgent})
    `;

    if (rows.length === 0) {
      return OK(false, null, 1);
    }
    const row = rows[0];
    const lockedUntilDate = row.locked_until ? new Date(row.locked_until) : null;
    const isLocked = !!lockedUntilDate && lockedUntilDate.getTime() > Date.now();
    return OK(isLocked, lockedUntilDate, row.failed_count);
  } catch (err) { // error-ok — fails closed: the caller refuses on checked:false
    // eslint-disable-next-line no-console
    console.warn("[admin-lockout] recordFailure not checked (failing closed):", (err as Error)?.message);
    return unchecked(err);
  }
}

/**
 * Record a successful login. Clears the failure counter for the IP and
 * adds an audit row.
 */
export async function recordSuccess(ip: string, userAgent: string | null, auditIp: string = ip): Promise<void> {
  if (!process.env.DATABASE_URL) return;
  try {
    await ensureSchema();
    const sql = getDb();
    await sql`DELETE FROM admin_auth_attempts WHERE ip = ${ip}`;
    await sql`
      INSERT INTO admin_auth_audit (ip, result, user_agent)
      VALUES (${auditIp}, 'success', ${userAgent})
    `;
  } catch (err) { // error-ok — log-and-continue is intentional; failure here must not block the caller
    // eslint-disable-next-line no-console
    console.warn("[admin-lockout] recordSuccess failed:", (err as Error)?.message);
  }
}

/**
 * Record a rejected-because-locked attempt (for visibility into who's
 * trying after they're locked out).
 */
export async function recordLockedRejection(ip: string, userAgent: string | null): Promise<void> {
  if (!process.env.DATABASE_URL) return;
  try {
    await ensureSchema();
    const sql = getDb();
    await sql`
      INSERT INTO admin_auth_audit (ip, result, user_agent)
      VALUES (${ip}, 'locked', ${userAgent})
    `;
  } catch (err) { // error-ok — log-and-continue is intentional; failure here must not block the caller
    // eslint-disable-next-line no-console
    console.warn("[admin-lockout] recordLockedRejection failed:", (err as Error)?.message);
  }
}

/**
 * For /admin dashboard — recent audit log entries.
 */
interface AuditEntry {
  ts: Date;
  ip: string | null;
  result: string;
  userAgent: string | null;
}

export async function recentAudit(limit = 100): Promise<AuditEntry[]> {
  if (!process.env.DATABASE_URL) return [];
  try {
    await ensureSchema();
    const sql = getDb();
    const cap = Math.max(1, Math.min(1000, Math.floor(limit)));
    const rows = (await sql`
      SELECT ts, ip, result, user_agent
      FROM admin_auth_audit
      ORDER BY ts DESC
      LIMIT ${cap}
    `) as Array<{ ts: string; ip: string | null; result: string; user_agent: string | null }>;
    return rows.map((r) => ({
      ts: new Date(r.ts),
      ip: r.ip,
      result: r.result,
      userAgent: r.user_agent,
    }));
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn("[admin-lockout] recentAudit failed:", (err as Error)?.message);
    return [];
  }
}
