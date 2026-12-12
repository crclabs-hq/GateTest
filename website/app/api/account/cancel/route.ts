/**
 * POST /api/account/cancel — self-serve cancel for the signed-in account, through the
 * existing Stripe billing portal (no new Stripe call). Opens a portal session for each
 * Stripe customer the VERIFIED session e-mail owns and returns the hosted-portal URL to
 * that session; the customer cancels there and the lifecycle webhooks sync the store.
 * The session cookie is the credential, so the write is same-origin only (csrfOk, fail
 * closed). No body is read: customer ids come from the database, never the request.
 */
import { NextRequest, NextResponse } from "next/server";
import { csrfOk } from "@/app/lib/password-auth-http";
import { getDb } from "@/app/lib/db";
import { emailNotVerified, sessionAccount } from "@/app/lib/verified-account";
import { publicError } from "@/app/lib/api-error";
import { siteUrl } from "@/app/lib/site-url";

const { openCancelPortal } = require("./cancel-core.js") as {
  openCancelPortal: (sql: unknown, email: string, stripe: unknown, baseUrl: string, accountScope?: string | null) => Promise<{ state: string; portals: unknown[] }>;
};
const { defaultStripeRequest } = require("@/app/lib/billing-portal") as { defaultStripeRequest: unknown };

export const dynamic = "force-dynamic";
const NO_STORE = { "cache-control": "no-store" };

export async function POST(req: NextRequest) {
  if (!csrfOk(req)) return NextResponse.json({ error: "cross_origin" }, { status: 403, headers: NO_STORE });
  const account = await sessionAccount();
  if (account.state === "signed_out") return NextResponse.json({ error: "Sign in to manage your subscription" }, { status: 401, headers: NO_STORE });
  if (account.state === "unverified") return emailNotVerified();
  try {
    const result = await openCancelPortal(getDb(), account.email, defaultStripeRequest, siteUrl(), account.login);
    const status = result.state === "failed" ? 502 : 200;
    return NextResponse.json({ ok: result.state === "portal" || result.state === "none", ...result }, { status, headers: NO_STORE });
  } catch (err) {
    return NextResponse.json(publicError(err, "cancel_unavailable", "account/cancel"), { status: 503, headers: NO_STORE });
  }
}
