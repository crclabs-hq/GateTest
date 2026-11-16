/**
 * POST /api/admin/auth/revoke-all — sign out everywhere (GT-3.4).
 *
 * Marks every live admin session revoked in admin_sessions, this browser's
 * included, so a stolen or forgotten cookie stops working at once. Admin
 * only and same-origin (the gate with `mutating: true`).
 *   200 { ok: true, revoked: <count> }
 *   503 { error: "not_recorded" }   — the store could not be written: nothing
 *       is claimed revoked (Doctrine #1), so run it again.
 */

import { NextRequest, NextResponse } from "next/server";
import { requireAdminRouteAsync } from "@/app/lib/admin-guard";
import { revokeAllAdminSessions } from "@/app/lib/admin-session-store";
import { buildAdminSessionClearCookieHeader } from "@/app/lib/admin-session";
import { buildFreshClearCookieHeader } from "@/app/lib/secrets/step-up";

export async function POST(req: NextRequest) {
  const refused = await requireAdminRouteAsync(req, { mutating: true, fresh: true });
  if (refused) return refused;
  const revoked = await revokeAllAdminSessions();
  if (revoked === null) {
    return NextResponse.json({ error: "not_recorded" }, { status: 503, headers: { "cache-control": "no-store" } });
  }
  const response = NextResponse.json({ ok: true, revoked }, { headers: { "cache-control": "no-store" } });
  response.headers.append("Set-Cookie", buildAdminSessionClearCookieHeader());
  response.headers.append("Set-Cookie", buildFreshClearCookieHeader());
  return response;
}
