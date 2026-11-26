/**
 * Admin authentication helpers.
 *
 * Design:
 *   - Password lives in env var `GATETEST_ADMIN_PASSWORD` — never shipped to client.
 *   - A browser signs in with the password and gets a per-session cookie
 *     (`gatetest_admin_session`, lib/admin-session.ts) that names a row in
 *     admin_sessions, so logout and "sign out everywhere" revoke it (GT-3.4).
 *     The old `gt_admin` cookie was an HMAC of the password: identical for
 *     every login, valid until the password changed, impossible to revoke. It is
 *     no longer issued or accepted; logout still clears a leftover copy.
 *   - Server-to-server callers (the watchdog tick) keep the `X-Admin-Token`
 *     header: the same HMAC, derived from the env password, sent where a
 *     cross-site page cannot send a custom header. Rotating the password
 *     invalidates it.
 *
 * Security notes:
 *   - Uses `crypto.timingSafeEqual` for constant-time comparison.
 *   - Cookie is httpOnly + secure (production) + sameSite=lax.
 *   - If `GATETEST_ADMIN_PASSWORD` is unset, all auth attempts fail — never
 *     accidentally open.
 */

import { createHmac, timingSafeEqual } from "crypto";
import type { NextRequest } from "next/server";
import { getAdminSessionLoginAsync } from "./admin-session";

const COOKIE_NAME = "gt_admin";
const HMAC_PAYLOAD = "gatetest-admin-v1";

/**
 * Deterministic token derived from the admin password. Anyone who knows the
 * password (i.e. the server, via env var) can reproduce it.
 */
function deriveToken(password: string): string {
  return createHmac("sha256", password).update(HMAC_PAYLOAD).digest("hex");
}

/**
 * Constant-time string comparison that tolerates differing lengths by first
 * padding to the same length. Returns false if either input is empty.
 */
function safeEqual(a: string, b: string): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Verify a user-supplied password against the env var.
 */
export function verifyAdminPassword(password: string): boolean {
  const expected = process.env.GATETEST_ADMIN_PASSWORD || "";
  if (!expected) return false;
  return safeEqual(password, expected);
}

/**
 * Set-Cookie header that clears a leftover legacy `gt_admin` cookie.
 */
export function buildAdminClearCookieHeader(): string {
  const parts = [`${COOKIE_NAME}=`, "Max-Age=0", "Path=/", "HttpOnly", "SameSite=Lax"];
  if (process.env.NODE_ENV === "production") parts.push("Secure");
  return parts.join("; ");
}

/**
 * Check whether a request carries a valid admin cookie OR a valid
 * X-Admin-Token header (for server-to-server internal calls such as
 * the watchdog tick calling /api/scan/run without browser cookies).
 * Says WHICH credential matched: the header cannot be sent cross-site without
 * a CORS preflight, the cookie can be ridden by any page the admin visits.
 */
export async function adminCredentialKindAsync(req: NextRequest): Promise<"token" | "cookie" | null> {
  // Header path — server-to-server internal calls (watchdog tick → scan/run)
  const expectedPassword = process.env.GATETEST_ADMIN_PASSWORD || "";
  if (expectedPassword) {
    const headerValue = req.headers.get("x-admin-token") || "";
    if (headerValue && safeEqual(headerValue, deriveToken(expectedPassword))) return "token";
  }
  // Cookie path — the browser admin session, live in admin_sessions
  return (await getAdminSessionLoginAsync(req.cookies)) ? "cookie" : null;
}

/**
 * Cookie-or-token admin check for READ-ONLY callers. Mutating routes must use
 * isAdminRequestSameOriginAsync (lib/admin-auth-origin.ts) so a cross-site page
 * cannot ride the admin's cookie (GT-F.111).
 */
export async function isAdminRequestAsync(req: NextRequest): Promise<boolean> {
  return await adminCredentialKindAsync(req) !== null;
}

/**
 * Derive the admin token for use in server-to-server internal calls.
 * Pass the result as the `X-Admin-Token` request header.
 */
export function deriveAdminToken(): string {
  const password = process.env.GATETEST_ADMIN_PASSWORD || "";
  if (!password) return "";
  return deriveToken(password);
}
