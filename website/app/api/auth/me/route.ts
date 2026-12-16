/**
 * GET /api/auth/me — return current customer session info.
 * Returns { login, email, admin } if authenticated, 401 if not. `admin` is
 * true when this same request would be let into /admin
 * (getAdminLoginFromCookiesAsync — e.g. a provider-verified email on the admin
 * allowlist), so the dashboard can link there; it grants nothing itself.
 *
 * `?optional=1` is for public pages that only want to know whether someone
 * is signed in: an anonymous visitor gets 200 { authenticated: false }
 * instead of a 401. Every anonymous visitor to /scan/status logged a red
 * "401 (Unauthorized)" console error (2026-10-04 browser walk). Gated pages
 * keep the 401 they redirect on.
 */

import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import {
  getOAuthConfig,
  verifyCustomerSession,
  CUSTOMER_COOKIE_NAME,
} from "../../../lib/customer-session";
import { getAdminLoginFromCookiesAsync } from "../../../lib/admin-session";

export const dynamic = "force-dynamic";

const PRIVATE_NO_STORE = "private, no-store";

async function buildAuthMeResponse(request: Request): Promise<NextResponse> {
  const optional = new URL(request.url).searchParams.get("optional") === "1";
  const status = getOAuthConfig();
  if (!status.ok || !status.config) {
    // Sign-in is not set up on this box: nobody is signed in.
    if (optional) return NextResponse.json({ authenticated: false });
    return NextResponse.json({ error: "Not configured" }, { status: 503 });
  }

  const cookieStore = await cookies();
  const token = cookieStore.get(CUSTOMER_COOKIE_NAME)?.value;
  const session = verifyCustomerSession(token, status.config.sessionSecret);

  if (!session) {
    if (optional) return NextResponse.json({ authenticated: false });
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  }

  const admin = Boolean(await getAdminLoginFromCookiesAsync(cookieStore));
  return NextResponse.json({ login: session.u, email: session.e, admin });
}

export async function GET(request: Request) {
  const response = await buildAuthMeResponse(request);
  response.headers.set("Cache-Control", PRIVATE_NO_STORE);
  response.headers.set("Vary", "Cookie");
  return response;
}
