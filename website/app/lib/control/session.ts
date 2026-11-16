/**
 * Console sessions (ADR-008 section 2.4). Cookie `gt_console`; the legacy
 * admin cookie is never read here except by the login bridge.
 *
 *   12 h absolute, 30 min idle, bound to the user-agent hash and the client
 *   IP /24, always Secure, SameSite=Strict, rotated on a role change.
 *
 * The cookie carries a random token; the row id is sha256(token), so a copy
 * of the table is not a set of working cookies. Time is passed in, never
 * read from a module-level clock.
 */

import crypto from "crypto";
import {
  empty, logFailure, notChecked, ok, sha256Hex,
  type ReadResult, type Role, type Row, type Sql,
} from "./contracts";
import { isRole } from "./roles";

export const CONSOLE_COOKIE = "gt_console";
export const ABSOLUTE_MS = 12 * 60 * 60 * 1000;
export const IDLE_MS = 30 * 60 * 1000;

export interface SessionInfo { id: string; login: string; role: Role; createdAt: Date; expiresAt: Date }
export interface Binding { ua: string; ip: string; now: Date }

/** The IPv4 /24 (first three octets), the IPv6 first 48 bits, or "unknown". */
export function ipPrefix(ip: string): string {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return ip.split(".").slice(0, 3).join(".");
  if (ip.includes(":")) return ip.split(":").slice(0, 3).join(":");
  return "unknown";
}

export function uaHash(ua: string): string {
  return sha256Hex(ua || "");
}

export function sessionIdOf(token: string): string {
  return sha256Hex(token);
}

/** Set-Cookie for a session: always Secure, never readable by script, never sent cross-site. */
export function cookieHeader(token: string): string {
  return `${CONSOLE_COOKIE}=${token}; Max-Age=${ABSOLUTE_MS / 1000}; Path=/; HttpOnly; Secure; SameSite=Strict`;
}

export function clearCookieHeader(): string {
  return `${CONSOLE_COOKIE}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Strict`;
}

/** Open a session. The token is returned once and never stored. */
export async function createSession(
  sql: Sql,
  who: { login: string; role: Role },
  b: Binding,
): Promise<ReadResult<{ token: string; id: string; expiresAt: Date }>> {
  const token = crypto.randomBytes(32).toString("base64url");
  const id = sessionIdOf(token);
  const expiresAt = new Date(b.now.getTime() + ABSOLUTE_MS);
  try {
    await sql`INSERT INTO control_sessions (id, login, role, ua_hash, ip24, created_at, last_seen_at, expires_at)
      VALUES (${id}, ${who.login.toLowerCase()}, ${who.role}, ${uaHash(b.ua)}, ${ipPrefix(b.ip)},
        ${b.now.toISOString()}, ${b.now.toISOString()}, ${expiresAt.toISOString()})`;
    return ok({ token, id, expiresAt });
  } catch (err) {
    return notChecked(logFailure("session_not_recorded", err));
  }
}

function refusal(row: Row, b: Binding): string | null {
  if (row.revoked_at) return "session revoked";
  if (b.now >= new Date(String(row.expires_at))) return "session expired";
  if (b.now.getTime() - new Date(String(row.last_seen_at)).getTime() > IDLE_MS) return "session idle too long";
  if (row.ua_hash !== uaHash(b.ua)) return "user-agent changed";
  if (row.ip24 !== ipPrefix(b.ip)) return "network changed";
  return null;
}

/** Look a cookie token up. `touch:false` leaves the idle clock alone (streams and polls are not activity). `empty` carries why the session is not usable; `not_checked` means the store failed. */
export async function loadSession(
  sql: Sql,
  token: string,
  b: Binding,
  opts: { touch?: boolean } = {},
): Promise<ReadResult<SessionInfo>> {
  if (!token) return empty("no session cookie");
  const id = sessionIdOf(token);
  try {
    const rows = await sql`SELECT id, login, role, ua_hash, ip24, created_at, last_seen_at, expires_at, revoked_at
      FROM control_sessions WHERE id = ${id}`;
    const row = rows[0];
    if (!row) return empty("unknown session");
    const why = refusal(row, b);
    if (why) return empty(why);
    if (!isRole(row.role)) return empty("session has an invalid role");
    if (opts.touch !== false) await sql`UPDATE control_sessions SET last_seen_at = ${b.now.toISOString()} WHERE id = ${id} AND revoked_at IS NULL`;
    return ok({
      id, login: String(row.login), role: row.role,
      createdAt: new Date(String(row.created_at)), expiresAt: new Date(String(row.expires_at)),
    });
  } catch (err) {
    return notChecked(logFailure("sessions_unavailable", err));
  }
}

/** The revoke statement as a lazy query (the session.revoke action runs it in its audited batch). */
export function revokeQuery(sql: Sql, id: string, now: Date) {
  return sql`UPDATE control_sessions SET revoked_at = ${now.toISOString()} WHERE id = ${id} AND revoked_at IS NULL`;
}

/** New role, new cookie: the old session is revoked and a fresh one opened for the same binding. */
export async function rotateSession(
  sql: Sql,
  oldId: string,
  who: { login: string; role: Role },
  b: Binding,
): Promise<ReadResult<{ token: string; id: string; expiresAt: Date }>> {
  const fresh = await createSession(sql, who, b);
  if (fresh.state !== "ok") return fresh;
  try {
    await revokeQuery(sql, oldId, b.now);
    return fresh;
  } catch (err) {
    return notChecked(logFailure("old_session_not_revoked", err));
  }
}
