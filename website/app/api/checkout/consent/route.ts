/**
 * POST /api/checkout/consent (GT-C.7): logs the clickwrap consent and returns the receipt id the
 * checkout route requires before it creates a Stripe Checkout Session. Fail closed: a missing box,
 * a stale terms version or an unreadable store answers 4xx/503 with no receipt.
 */
import { NextRequest, NextResponse } from "next/server";
import { TIERS } from "@/app/lib/checkout-tiers";
import { salesPaused, salesPausedBody } from "@/app/lib/sales-pause";
import { getDb } from "@/app/lib/db";
import { clientIp } from "@lib/client-ip";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const receipts = require("@/app/lib/consent-receipt");

export async function POST(req: NextRequest) {
  if (salesPaused()) {
    return NextResponse.json(salesPausedBody(), { status: 503, headers: { "Cache-Control": "no-store" } });
  }
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body", code: "invalid_request" }, { status: 400 });
  }
  const tier = typeof body.tier === "string" ? body.tier : "";
  if (!TIERS[tier] && tier !== receipts.NO_SLOP_TIER) {
    return NextResponse.json({ error: "Invalid tier", code: "invalid_request" }, { status: 400 });
  }
  const verdict = receipts.validateConsentInput(body);
  if (!verdict.ok) {
    return NextResponse.json({ error: "Consent is required to continue", code: "consent_required", missing: verdict.errors }, { status: 400 });
  }
  try {
    const tenantId = receipts.tenantIdForCheckout(tier, body);
    const resolved = clientIp(req);
    const ip = resolved === "unknown" ? null : resolved;
    const { receiptId } = await receipts.recordConsentReceipt(getDb(), {
      tenantId, tier, input: body, ip, userAgent: req.headers.get("user-agent"),
    });
    return NextResponse.json({ consentReceiptId: receiptId }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err ? (err as { code?: string }).code : undefined;
    if (code === "consent_required") {
      return NextResponse.json({ error: "Consent is required to continue", code: "consent_required" }, { status: 400 });
    }
    console.error("[GateTest] consent receipt not logged:", code || "error");
    return NextResponse.json({ error: "Consent could not be recorded. Please try again.", code: "consent_unavailable" }, { status: 503 });
  }
}
