/**
 * POST /api/account/cancel — self-serve cancel for the signed-in account.
 *
 * Sets cancel_at_period_end on every active paid subscription the VERIFIED session
 * e-mail owns (Stripe is the source of truth; access continues to the period end and
 * the store status follows via the lifecycle webhooks). The session cookie is the
 * credential, so the write is same-origin only (csrfOk, fail closed). The account
 * area has no step-up flow (that is admin-only, lib/secrets/step-up-flow.js), so a
 * cancel that keeps access to the period end, and is undone in Stripe, does not use one.
 * No body is read: the subscription ids come from the database, never the request.
 */
import { NextRequest, NextResponse } from "next/server";
import { csrfOk } from "@/app/lib/password-auth-http";
import { getDb } from "@/app/lib/db";
import { emailNotVerified, sessionAccount } from "@/app/lib/verified-account";
import { publicError } from "@/app/lib/api-error";

const { cancelAtPeriodEnd } = require("./cancel-core.js") as {
  cancelAtPeriodEnd: (sql: unknown, email: string, stripe: unknown) => Promise<{ state: string; subscriptions: unknown[] }>;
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
    const result = await cancelAtPeriodEnd(getDb(), account.email, defaultStripeRequest);
    const status = result.state === "failed" ? 502 : 200;
    return NextResponse.json({ ok: result.state === "cancelling" || result.state === "none", ...result }, { status, headers: NO_STORE });
  } catch (err) {
    return NextResponse.json(publicError(err, "cancel_unavailable", "account/cancel"), { status: 503, headers: NO_STORE });
  }
}
