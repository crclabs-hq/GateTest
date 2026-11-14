/**
 * Customer GitHub OAuth callback.
 *
 * GET /api/auth/callback?code=...&state=...
 * Exchanges code for token, fetches user profile, creates session, then
 * saves the scan the visitor pressed "Save this scan" on (a pending claim
 * cookie, lib/scan-claim.js) to that account and lands on `next`. A failure
 * goes back to /login with its code AND `next`, so trying again still
 * returns to the result.
 */

import { NextRequest, NextResponse } from "next/server";
import { cookies } from "next/headers";
import {
  getOAuthConfig,
  signCustomerSession,
  githubSessionEmail,
  CUSTOMER_COOKIE_NAME,
  CUSTOMER_MAX_AGE_SECONDS,
} from "../../../lib/customer-session";
import { loginErrorPath, safeNext } from "../../../lib/session-gate";
import { CLAIM_COOKIE, saveClaimOnSignIn } from "../../../lib/scan-claim-server";

export async function GET(req: NextRequest) {
  const url = new URL(req.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const baseUrl = process.env.NEXT_PUBLIC_BASE_URL || url.origin;

  const cookieStore = await cookies();
  const storedState = cookieStore.get("gh_oauth_state")?.value;

  // Clear state cookie
  cookieStore.delete("gh_oauth_state");
  // Where /login?next=… wanted to go; re-validated here, the cookie is client-held.
  const next = safeNext(cookieStore.get("gh_oauth_next")?.value);
  const landing = next ?? "/dashboard";
  cookieStore.delete("gh_oauth_next");
  const fail = (code: string) => NextResponse.redirect(`${baseUrl}${loginErrorPath(code, next)}`);

  if (!code || !state || state !== storedState) {
    return fail("invalid_state");
  }

  const status = getOAuthConfig();
  if (!status.ok || !status.config) {
    return fail("not_configured");
  }

  const { clientId, clientSecret, sessionSecret } = status.config;

  // Exchange code for access token
  let accessToken: string;
  try {
    const tokenRes = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        client_id: clientId,
        client_secret: clientSecret,
        code,
      }),
    });
    const tokenData = await tokenRes.json();
    accessToken = tokenData.access_token;
    if (!accessToken) {
      return fail("token_failed");
    }
  } catch {
    return fail("token_failed");
  }

  // Fetch user profile
  let login: string;
  let email: string;
  let emailVerified: boolean;
  try {
    const userRes = await fetch("https://api.github.com/user", {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const user = await userRes.json();
    login = user.login;

    // /user/emails (scope user:email) says whether the address is verified —
    // the admin allowlist by email needs that. It is always read now; a
    // failure there is only fatal when there is no public email to fall back
    // on (as before, when it was read only in that case).
    const profileEmail = typeof user.email === "string" ? user.email : "";
    let emails: unknown = null;
    try {
      const emailsRes = await fetch("https://api.github.com/user/emails", {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      emails = await emailsRes.json();
    } catch {
      emails = null;
    }
    if (!profileEmail && !Array.isArray(emails)) {
      return fail("user_failed");
    }
    const picked = githubSessionEmail(profileEmail, emails);
    email = picked.email;
    emailVerified = picked.verified;

    if (!login) {
      return fail("user_failed");
    }
  } catch {
    return fail("user_failed");
  }

  // Create session — include the OAuth access token so server-side
  // routes (scan/fix, etc.) can act on the customer's behalf without
  // re-prompting for a PAT. The token is AES-256-GCM encrypted inside
  // the cookie payload; httpOnly prevents browser-script access; never
  // logged.
  const token = signCustomerSession(login, email, sessionSecret, accessToken, emailVerified);
  const isProduction = process.env.NODE_ENV === "production";

  // "Save this scan": the pending claim becomes a scans row for this
  // account. The landing page asks /api/scans/claim whether it landed, so a
  // failed write is shown there as "not saved", never as saved.
  const claimCookie = cookieStore.get(CLAIM_COOKIE)?.value;
  const claimResult = await saveClaimOnSignIn(claimCookie, email, emailVerified, sessionSecret);
  // Through cookieStore, like the OAuth cookies above: a Max-Age=0 header
  // appended to the response is re-serialised by Next without its Max-Age,
  // which leaves an empty cookie behind instead of removing it.
  // An unverified address saved nothing: the claim stays pending for a verified sign-in.
  if (claimCookie && claimResult !== "unverified") cookieStore.delete(CLAIM_COOKIE);

  const response = NextResponse.redirect(`${baseUrl}${landing}`);
  response.headers.set(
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

  return response;
}
