/**
 * Admin authentication endpoint.
 *
 *   POST /api/admin/auth   → { password } → 200 + Set-Cookie  | 401 | 429
 *   DELETE /api/admin/auth → revokes THIS session and clears its cookie (logout)
 *
 * Password is compared in constant time against the `GATETEST_ADMIN_PASSWORD`
 * environment variable. On success we record a session in admin_sessions and
 * set an httpOnly, SameSite=Lax cookie that names it (app/lib/admin-session.ts),
 * so logout revokes that one session and no other (GT-3.4). If the session
 * cannot be recorded the sign-in is refused (503): no row, no session.
 *
 * Brute-force protection (Manifest #20):
 *   - Per-IP lockout backed by Neon. After 5 failures in a 15-minute
 *     rolling window, the IP is locked for 30 minutes (returns 429).
 *   - Successful login clears the IP's failure counter.
 *   - Every attempt is recorded to admin_auth_audit for /admin/health
 *     visibility.
 *   - Graceful degradation: if DATABASE_URL is unset / DB query throws,
 *     the route falls back to the legacy jitter-only behaviour rather
 *     than locking everyone out.
 */

import { NextRequest, NextResponse } from "next/server";
import { verifyAdminPassword, buildAdminClearCookieHeader } from "@/app/lib/admin-auth";
import {
  issueAdminSession,
  buildAdminSessionCookieHeader,
  buildAdminSessionClearCookieHeader,
  revokeCurrentAdminSession,
} from "@/app/lib/admin-session";
import { clientIp, clientKey } from "@lib/client-ip";
import {
  checkLockout,
  recordFailure,
  recordSuccess,
  recordLockedRejection,
  LOCKOUT_MS,
} from "@/app/lib/admin-lockout";
import { csrfOk } from "@/app/lib/password-auth-http";
import { buildFreshClearCookieHeader } from "@/app/lib/secrets/step-up";

export async function POST(req: NextRequest) {
  let body: { password?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  }

  const password = (body.password || "").toString();

  if (!password) {
    return NextResponse.json({ error: "Password required" }, { status: 400 });
  }

  if (!process.env.GATETEST_ADMIN_PASSWORD) {
    // Fail loudly so a misconfigured deployment cannot silently allow access.
    return NextResponse.json(
      { error: "Admin access is not configured on this server" },
      { status: 503 },
    );
  }

  // `key` is what the lockout counts (IPv4, or the IPv6 /64 so one client
  // cannot rotate addresses); `ip` is the full address the audit row keeps.
  const key = clientKey(req);
  const ip = clientIp(req);
  const userAgent = req.headers.get("user-agent");

  // Pre-flight lockout check. If the IP is already locked, return 429
  // without even comparing the password (cheaper than the constant-time
  // HMAC + adds no signal to the attacker beyond "still locked").
  const lockoutState = await checkLockout(key);
  if (lockoutState.locked) {
    await recordLockedRejection(ip, userAgent);
    const retryAfterSec = lockoutState.lockedUntil
      ? Math.max(1, Math.ceil((lockoutState.lockedUntil.getTime() - Date.now()) / 1000))
      : Math.ceil(LOCKOUT_MS / 1000);
    return NextResponse.json(
      {
        error: "Too many failed attempts. Try again later.",
        retryAfterSeconds: retryAfterSec,
      },
      {
        status: 429,
        headers: { "Retry-After": String(retryAfterSec) },
      },
    );
  }

  if (!verifyAdminPassword(password)) {
    // Random jitter to blunt timing side-channels (kept from the prior
    // implementation — runs in parallel with the lockout DB write).
    const jitter = 1500 + Math.floor(Math.random() * 1000);
    await Promise.all([
      new Promise((r) => setTimeout(r, jitter)),
      recordFailure(key, userAgent, ip),
    ]);
    return NextResponse.json({ error: "Invalid password" }, { status: 401 });
  }

  // Success — clear failure counter, write audit row.
  await recordSuccess(key, userAgent, ip);

  const session = await issueAdminSession("admin", "password");
  if (!session) {
    return NextResponse.json(
      { error: "Sessions are unavailable right now, try again shortly" },
      { status: 503, headers: { "cache-control": "no-store" } },
    );
  }
  const response = NextResponse.json({ ok: true });
  response.headers.set("Set-Cookie", buildAdminSessionCookieHeader(session.token));
  return response;
}

// Logout is cookie-authenticated, so it must come from this site (GT-3.4).
// POST above is exempt on purpose: it is the login, authenticated by the
// password in the body (not a cookie), and scripts/ops/admin-screenshots.js
// calls it server-to-server with no Origin header.
export async function DELETE(req: NextRequest) {
  if (!csrfOk(req)) {
    return NextResponse.json({ error: "cross_origin" }, { status: 403, headers: { "cache-control": "no-store" } });
  }
  // Revoke first, clear the cookie either way: a cookie we cannot revoke
  // (store down) is still removed from this browser, and `revoked` says which.
  const revoked = await revokeCurrentAdminSession(req.cookies);
  const response = NextResponse.json({ ok: true, revoked });
  response.headers.append("Set-Cookie", buildAdminSessionClearCookieHeader());
  response.headers.append("Set-Cookie", buildAdminClearCookieHeader());
  response.headers.append("Set-Cookie", buildFreshClearCookieHeader());
  return response;
}
