/**
 * GET  /api/control/session  the current console actor (three-state refusals).
 * POST /api/control/session  the login bridge: mints a gt_console session from
 *      a valid LEGACY admin session (GitHub login on the allowlist, or the
 *      break-glass password). A customer-email admin is not bridged (ADR-008
 *      section 2.4). Same-origin only; refused when the audit key is missing,
 *      because a login with no audit row is an unaudited login.
 */

import { NextRequest, NextResponse } from "next/server";
import { clientIp } from "@lib/client-ip";
import { getAdminAllowlist } from "@/app/lib/admin-allowlist";
import { getAdminSessionLoginAsync } from "@/app/lib/admin-session";
import { append, auditKey } from "@/app/lib/control/audit";
import { refuse, requireActor, sameOrigin } from "@/app/lib/control/authz";
import { controlSql, sha256Hex, type Role } from "@/app/lib/control/contracts";
import { consoleSchemaState } from "@/app/lib/control/migrate";
import { limitSignin } from "@/app/lib/control/rate";
import { resolveRole } from "@/app/lib/control/roles";
import { cookieHeader, createSession } from "@/app/lib/control/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE = { "cache-control": "no-store" } as const;

export async function GET(req: NextRequest) {
  const auth = await requireActor(req, { role: "viewer", mutating: false, touch: false });
  if (!auth.ok) return auth.response;
  const { login, role, sessionId } = auth.actor;
  return NextResponse.json({ state: "ok", data: { login, role, sessionId } }, { headers: NO_STORE });
}

/** The break-glass password session reads "admin" and is owner; any other login needs a role row. */
async function roleFor(sql: NonNullable<ReturnType<typeof controlSql>>, login: string) {
  const isPassword = login === "admin" && Boolean(process.env.GATETEST_ADMIN_PASSWORD)
    && !getAdminAllowlist().logins.includes("admin");
  return isPassword ? { state: "ok" as const, data: "owner" as Role } : resolveRole(sql, login);
}

/** The login of a valid legacy admin session (GitHub allowlist or break-glass password), else null. */
async function requireLegacyAdminLogin(req: NextRequest): Promise<string | null> {
  return getAdminSessionLoginAsync(req.cookies);
}

export async function POST(req: NextRequest) {
  if (!sameOrigin(req)) return refuse(403, "cross_origin");
  const limited = await limitSignin(req);
  if (limited) return limited;
  const login = await requireLegacyAdminLogin(req);
  if (!login) return refuse(401, "unauthorized", "no valid admin session to bridge from");
  const sql = controlSql();
  if (!sql) return refuse(503, "not_checked", "database is not configured");
  if (!auditKey()) return refuse(503, "not_checked", "CONTROL_AUDIT_KEY is not set: console login refused");
  // The deploy applies the console migrations; a sign-in only asks (ADR-015 section 8.4).
  const migrated = await consoleSchemaState(sql);
  if (migrated.state !== "ok") return refuse(503, "not_checked", `console schema not applied by the deploy: ${migrated.reason}`);
  const role = await roleFor(sql, login);
  if (role.state === "not_checked") return refuse(503, "not_checked", role.reason);
  if (role.state === "empty" || !role.data) return refuse(403, "forbidden", "this login has no console role");
  const now = new Date();
  const ua = req.headers.get("user-agent") || "";
  const ip = clientIp(req);
  const made = await createSession(sql, { login, role: role.data }, { ua, ip, now });
  if (made.state !== "ok" || !made.data) return refuse(503, "not_checked", made.reason);
  const logged = await append(sql, {
    at: now.toISOString(), actor: login, role: role.data, ip, ua, action: "session.login",
    inputSha256: sha256Hex(""), before: null, after: { sessionId: made.data.id },
  });
  if (logged.state !== "ok") return refuse(503, "audit_failed", logged.reason);
  return NextResponse.json(
    { state: "ok", data: { login, role: role.data } },
    { headers: { ...NO_STORE, "set-cookie": cookieHeader(made.data.token) } },
  );
}
