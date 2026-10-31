/**
 * Step-up rate limit (Mission Control S0): 5 failures per 15 minutes per
 * (login, ip) lock that pair out for 24 hours. Postgres-backed; when the
 * database cannot answer the answer is "refused" (fail closed).
 */

import { createHash } from "node:crypto";
import { q } from "./db";

export const MAX_FAILURES = 5;
export const WINDOW_MINUTES = 15;
export const LOCKOUT_HOURS = 24;

export type RateVerdict = { ok: true } | { ok: false; reason: "locked" | "rate_unavailable" };

function ipHash(ip: string): string {
  return createHash("sha256").update(`gatetest-stepup-ip:v1:${ip}`).digest("hex");
}

/** Call BEFORE checking a factor. The attempt after the 5th failure is refused and starts the lockout. */
export async function checkAllowed(login: string, ip: string): Promise<RateVerdict> {
  if (!login) return { ok: false, reason: "rate_unavailable" };
  const h = ipHash(ip || "unknown");
  try {
    const locked = await q(
      `SELECT 1 AS locked FROM control_stepup_lockouts WHERE login = $1 AND ip_hash = $2 AND locked_until > now()`,
      [login, h],
    );
    if (locked.length > 0) return { ok: false, reason: "locked" };
    const recent = await q(
      `SELECT COUNT(*)::int AS n FROM control_stepup_attempts
       WHERE login = $1 AND ip_hash = $2 AND failed_at > now() - ($3 || ' minutes')::interval`,
      [login, h, String(WINDOW_MINUTES)],
    );
    if (Number(recent[0]?.n ?? 0) < MAX_FAILURES) return { ok: true };
    await q(
      `INSERT INTO control_stepup_lockouts (login, ip_hash, locked_until)
       VALUES ($1, $2, now() + ($3 || ' hours')::interval)
       ON CONFLICT (login, ip_hash) DO UPDATE SET locked_until = EXCLUDED.locked_until`,
      [login, h, String(LOCKOUT_HOURS)],
    );
    return { ok: false, reason: "locked" };
  } catch {
    return { ok: false, reason: "rate_unavailable" };
  }
}

/** Record one failed factor check. Returns false when it could not be recorded (caller must still refuse). */
export async function recordFailure(login: string, ip: string): Promise<boolean> {
  try {
    await q(`INSERT INTO control_stepup_attempts (login, ip_hash) VALUES ($1, $2)`, [login, ipHash(ip || "unknown")]);
    return true;
  } catch {
    return false;
  }
}
