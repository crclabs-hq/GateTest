/**
 * POST /api/account/packs/add-on { sku } (GT-C.8): add a recurring pack to the signed-in
 * account's existing pack subscription with proration. The account is read from the signed
 * session cookie only; the subscription is looked up from the account's own entitlements.
 */
import { NextRequest, NextResponse } from "next/server";
import { csrfOk } from "@/app/lib/password-auth-http";
import { salesPaused, salesPausedBody } from "@/app/lib/sales-pause";
import { getDb } from "@/app/lib/db";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const H = { "Cache-Control": "no-store" };

export async function POST(req: NextRequest) {
  if (salesPaused()) return NextResponse.json(salesPausedBody(), { status: 503, headers: H });
  if (!csrfOk(req)) return NextResponse.json({ error: "Cross-site request refused.", code: "invalid_request" }, { status: 403, headers: H });
  const { CUSTOMER_COOKIE_NAME } = require("@/app/lib/customer-session");
  const { accountFromToken, emailNotVerified } = require("@/app/lib/verified-account");
  const { addPackToSubscription } = require("@/app/lib/pack-addon");
  const { defaultStripeRequest } = require("@/app/lib/billing-portal");
  const who = accountFromToken(req.cookies.get(CUSTOMER_COOKIE_NAME)?.value, process.env.SESSION_SECRET || "");
  if (who.state === "signed_out") return NextResponse.json({ error: "Sign in to add a pack.", code: "sign_in_required" }, { status: 401, headers: H });
  if (who.state === "unverified") return emailNotVerified();
  if (!who.login) return NextResponse.json({ error: "Sign in to add a pack.", code: "sign_in_required" }, { status: 401, headers: H });
  let body: { sku?: unknown; subscriptionId?: unknown };
  try { body = await req.json(); } catch { return NextResponse.json({ error: "Invalid request body", code: "invalid_request" }, { status: 400, headers: H }); }
  const r = await addPackToSubscription({ sku: body.sku, account: who.login, customerEmail: who.email, subscriptionId: body.subscriptionId, sql: getDb(), stripeRequest: defaultStripeRequest });
  return NextResponse.json(r.body, { status: r.status, headers: H });
}
