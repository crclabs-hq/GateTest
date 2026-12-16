/**
 * Customer logout — clear session cookie.
 *
 * POST /api/auth/logout → clears customer cookie, redirects to home.
 */

import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { csrfOk } from "@/app/lib/password-auth-http";
import { buildCustomerSessionClearCookieHeader } from "../../../lib/customer-session";

const PRIVATE_NO_STORE = "private, no-store";

export async function POST(req: NextRequest) {
  // The cookie is SameSite=Lax; a cross-site page must not be able to sign a customer out.
  if (!csrfOk(req)) {
    const denied = NextResponse.json({ error: "cross_origin" }, { status: 403 });
    denied.headers.set("Cache-Control", PRIVATE_NO_STORE);
    denied.headers.set("Vary", "Cookie");
    return denied;
  }
  const response = NextResponse.json({ ok: true });
  response.headers.set("Cache-Control", PRIVATE_NO_STORE);
  response.headers.set("Vary", "Cookie");
  response.headers.set("Set-Cookie", buildCustomerSessionClearCookieHeader());
  return response;
}
