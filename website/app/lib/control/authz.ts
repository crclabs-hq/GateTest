/**
 * THE one console admin check (ADR-008 section 2.1).
 *
 *   const auth = await requireActor(req, { role: "operator", mutating: true, stepUp: "session.revoke" });
 *   if (!auth.ok) return auth.response;
 *
 * Order: same-origin (writes), then the gt_console session (absolute, idle,
 * UA and IP/24 binding), then the role. A store failure is 503 not_checked and
 * grants nothing. `stepUp` only records the action name on the actor: the
 * grant is bound to the request body, so the executor consumes it.
 */

import { NextResponse } from "next/server";
import { clientIp } from "@lib/client-ip";
import { checkSameOrigin } from "../password-auth-policy.js";
import { siteUrl } from "../site-url.js";
import { controlSql, type Actor, type Role, type Sql } from "./contracts";
import { atLeast } from "./roles";
import { CONSOLE_COOKIE, loadSession } from "./session";

/** `touch:false` for reads that are not user activity (the stream, the session poll): they must not reset the idle clock. */
export interface AuthzOptions { role: Role; mutating: boolean; stepUp?: string; touch?: boolean }
export interface AuthzDeps { sql?: Sql | null; now?: Date }
export type AuthResult = { ok: true; actor: Actor; sql: Sql } | { ok: false; response: NextResponse };

const NO_STORE = { "cache-control": "no-store" } as const;

export function refuse(status: number, error: string, reason?: string): NextResponse {
  return NextResponse.json({ error, ...(reason ? { reason } : {}) }, { status, headers: NO_STORE });
}

export function sameOrigin(req: Request): boolean {
  const h = req.headers;
  return checkSameOrigin(
    {
      origin: h.get("origin"),
      secFetchSite: h.get("sec-fetch-site"),
      host: h.get("host"),
      forwardedHost: h.get("x-forwarded-host"),
      forwardedProto: h.get("x-forwarded-proto"),
    },
    siteUrl(),
  ).ok;
}

/** One cookie from a Cookie header ("" when absent). Takes a plain Request so step-up routes can call requireActor too. */
export function cookieValue(header: string | null, name: string): string {
  for (const part of (header || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return "";
}

export async function requireActor(
  req: Request,
  opts: AuthzOptions,
  deps: AuthzDeps = {},
): Promise<AuthResult> {
  if (opts.mutating && !sameOrigin(req)) return { ok: false, response: refuse(403, "cross_origin") };
  const sql = deps.sql === undefined ? controlSql() : deps.sql;
  if (!sql) return { ok: false, response: refuse(503, "not_checked", "database is not configured") };
  const ua = req.headers.get("user-agent") || "";
  const ip = clientIp(req);
  const token = cookieValue(req.headers.get("cookie"), CONSOLE_COOKIE);
  const found = await loadSession(sql, token, { ua, ip, now: deps.now ?? new Date() }, { touch: opts.touch });
  if (found.state === "not_checked") return { ok: false, response: refuse(503, "not_checked", found.reason) };
  if (found.state === "empty" || !found.data) return { ok: false, response: refuse(401, "unauthorized", found.reason) };
  if (!atLeast(found.data.role, opts.role)) return { ok: false, response: refuse(403, "forbidden", `requires ${opts.role}`) };
  const actor: Actor = { login: found.data.login, role: found.data.role, sessionId: found.data.id, ip, ua, stepUp: opts.stepUp };
  return { ok: true, actor, sql };
}
