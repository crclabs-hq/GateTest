/**
 * No-Slop Gate checkout: POST /api/no-slop-gate/checkout
 *
 * Body: { "owner": "acme" | "github.com/acme" | "https://github.com/acme/repo", "email"?: "you@example.com" }
 * 200 { checkoutUrl, sessionId } | 400 invalid input | 429 rate limit | 503 sales paused or payments off
 *
 * A Stripe subscription (inline recurring price, charged up front) covering
 * every repository under the owner. The session is built and created in
 * lib/no-slop-gate-checkout.js, which is gated by the sales pause like the
 * main checkout route; this file adds the first-line pause check and the
 * rate limit. The webhook (api/stripe-webhook) issues the key and e-mails it.
 */

import { NextRequest, NextResponse } from "next/server";
import { dbLimiter } from "@/app/lib/db-rate-limit";
import { salesPaused, salesPausedBody } from "@/app/lib/sales-pause";
import { getDb } from "@/app/lib/db";
import { createNoSlopCheckoutSession } from "@/app/lib/no-slop-gate-checkout";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const _checkoutLimiter = dbLimiter({ namespace: "no-slop-checkout", preset: "checkout", failMode: "open" });

const NO_STORE = { "Cache-Control": "no-store" };

export async function POST(req: NextRequest) {
  // First line, before the body, the rate limiter or Stripe: while sales are
  // paused no Checkout Session can be created by any caller.
  if (salesPaused()) {
    return NextResponse.json(salesPausedBody(), { status: 503, headers: NO_STORE });
  }
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400, headers: NO_STORE });
  }
  const rl = await _checkoutLimiter.guard(req);
  if (!rl.allowed) {
    return NextResponse.json(rl.body, { status: rl.status ?? 429, headers: rl.headers as Record<string, string> });
  }
  // GT-C.7: the session is created only against a logged consent receipt (fail closed).
  const receiptId = body && typeof body === "object" ? (body as { consentReceiptId?: unknown }).consentReceiptId : undefined;
  const out = await createNoSlopCheckoutSession(body, { consent: { sql: getDb(), receiptId } });
  return NextResponse.json(out.body, { status: out.status, headers: NO_STORE });
}
