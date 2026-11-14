/**
 * Cookie-reading wrappers over verified-account-core.js (the rule and its reasons
 * live there). A route that scopes anything by the customer's e-mail calls
 * one of these and never reads `session.e` itself.
 */

import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { CUSTOMER_COOKIE_NAME, verifyCustomerSession } from "./customer-session";
import { accountOfSession, EMAIL_NOT_VERIFIED, ledgerEmailFromAccount } from "./verified-account-core.js";

export type SessionAccount =
  | { state: "signed_out" }
  | { state: "unverified"; login: string | null; accessToken: string | null }
  | { state: "verified"; email: string; login: string | null; accessToken: string | null };

export { EMAIL_NOT_VERIFIED, ledgerEmailFromAccount };

/** The account a raw cookie value names under `secret`. */
export function accountFromToken(token: string | undefined | null, secret: string): SessionAccount {
  return accountOfSession(secret ? verifyCustomerSession(token, secret) : null) as SessionAccount;
}

/** The account of the current request's cookie (server components and route handlers). */
export async function sessionAccount(): Promise<SessionAccount> {
  const store = await cookies();
  return accountFromToken(store.get(CUSTOMER_COOKIE_NAME)?.value, process.env.SESSION_SECRET || "");
}

/**
 * The 403 a route answers for an unverified session. `extra` carries a
 * route's own fields (`state` for the claim route); `code` is always the
 * fixed EMAIL_NOT_VERIFIED.
 */
export function emailNotVerified(extra: Record<string, unknown> = {}): NextResponse {
  return NextResponse.json(
    { error: EMAIL_NOT_VERIFIED, code: EMAIL_NOT_VERIFIED, ...extra },
    { status: 403, headers: { "Cache-Control": "no-store" } },
  );
}
