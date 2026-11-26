/**
 * Customer Google OAuth callback.
 *
 * GET /api/auth/google/callback?code=...&state=...
 * Exchanges code for token, fetches Google user profile, creates session.
 * Failures land on /login?error=google_<code> (the page shows the copy;
 * anonymous /dashboard is gated, so an error there was never seen).
 */

import { NextRequest, NextResponse } from "next/server";
import { cookies } from "next/headers";
import {
  getGoogleOAuthConfig,
  signCustomerSession,
  CUSTOMER_COOKIE_NAME,
  CUSTOMER_MAX_AGE_SECONDS,
} from "../../../../lib/customer-session";
import { loginErrorPath, safeNext } from "../../../../lib/session-gate";
import { CLAIM_COOKIE, saveClaimOnSignIn } from "../../../../lib/scan-claim-server";
import { isAdminEmail } from "../../../../lib/admin-allowlist";
import { issueAdminSession, buildAdminSessionCookieHeader } from "../../../../lib/admin-session";

export async function GET(req: NextRequest) {
  const url = new URL(req.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const baseUrl = process.env.NEXT_PUBLIC_BASE_URL || url.origin;

  const cookieStore = await cookies();
  const storedState = cookieStore.get("goog_oauth_state")?.value;
  cookieStore.delete("goog_oauth_state");
  // Where /login?next=… wanted to go; re-validated here, the cookie is client-held.
  const next = safeNext(cookieStore.get("goog_oauth_next")?.value);
  const landing = next ?? "/dashboard";
  cookieStore.delete("goog_oauth_next");
  // A failure keeps `next`, so trying again still lands where the visitor began.
  const fail = (code: string) => NextResponse.redirect(`${baseUrl}${loginErrorPath(code, next)}`);

  if (!code || !state || state !== storedState) {
    return fail("google_invalid_state");
  }

  const status = getGoogleOAuthConfig();
  if (!status.ok || !status.config) {
    return fail("google_not_configured");
  }

  const { clientId, clientSecret, redirectUri, sessionSecret } = status.config;

  // Exchange code for access token
  let accessToken: string;
  try {
    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        code,
        grant_type: "authorization_code",
        redirect_uri: redirectUri,
      }).toString(),
    });
    const tokenData = await tokenRes.json();
    accessToken = tokenData.access_token;
    if (!accessToken) {
      return fail("google_token_failed");
    }
  } catch {
    return fail("google_token_failed");
  }

  // Fetch Google user profile
  let login: string;
  let email: string;
  let emailVerified: boolean;
  try {
    const userRes = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const user = await userRes.json();
    email = user.email || "";
    // v2 userinfo names it `verified_email`; the OIDC endpoint `email_verified`.
    // Exactly `true` counts — the admin allowlist by email depends on it.
    emailVerified = Boolean(email) && (user.verified_email === true || user.email_verified === true);
    // Use email prefix as login identifier (Google has no "username")
    login = user.name || email.split("@")[0] || user.id || "";

    if (!login) {
      return fail("google_user_failed");
    }
  } catch {
    return fail("google_user_failed");
  }

  const token = signCustomerSession(login, email, sessionSecret, undefined, emailVerified);
  const isProduction = process.env.NODE_ENV === "production";

  // Scope-isolated admin session: only when signing in explicitly for /admin
  // with a provider-verified allowlisted email do we mint a dedicated,
  // Postgres-backed revocable admin session cookie. Customer cookies alone
  // never grant /admin access.
  const wantsAdmin = Boolean(next && (next === "/admin" || next.startsWith("/admin/")));
  let adminCookieHeader: string | null = null;
  let adminSessionUnavailable = false;
  if (wantsAdmin && isAdminEmail(email, emailVerified)) {
    const adminIssued = await issueAdminSession(email.trim().toLowerCase(), "email");
    if (adminIssued) adminCookieHeader = buildAdminSessionCookieHeader(adminIssued.token);
    else adminSessionUnavailable = true;
  }

  // "Save this scan" (lib/scan-claim.js): the pending claim becomes a row
  // for this account; the landing page checks whether it landed.
  const claimCookie = cookieStore.get(CLAIM_COOKIE)?.value;
  const claimResult = await saveClaimOnSignIn(claimCookie, email, emailVerified, sessionSecret);
  // Through cookieStore, like the OAuth cookies above: a Max-Age=0 header
  // appended to the response is re-serialised by Next without its Max-Age,
  // which leaves an empty cookie behind instead of removing it.
  // An unverified address saved nothing: the claim stays pending for a verified sign-in.
  if (claimCookie && claimResult !== "unverified") cookieStore.delete(CLAIM_COOKIE);

  const response = NextResponse.redirect(`${baseUrl}${landing}`);
  if (adminSessionUnavailable) {
    response.headers.set("Location", `${baseUrl}/admin?error=admin_session_unavailable`);
  }
  response.headers.append(
    "Set-Cookie",
    [
      `${CUSTOMER_COOKIE_NAME}=${token}`,
      `Max-Age=${CUSTOMER_MAX_AGE_SECONDS}`,
      "Path=/",
      "HttpOnly",
      "SameSite=Lax",
      ...(isProduction ? ["Secure"] : []),
    ].join("; ")
  );
  if (adminCookieHeader) {
    response.headers.append("Set-Cookie", adminCookieHeader);
  }

  return response;
}
