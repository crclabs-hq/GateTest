/** POST /api/checkout/consent (GT-C.7): logs the clickwrap consent, returns the receipt id checkout requires. Fails closed (4xx/503, no receipt). */
import { NextRequest, NextResponse } from "next/server";
import { TIERS } from "@/app/lib/checkout-tiers";
import { salesPaused, salesPausedBody } from "@/app/lib/sales-pause";
import { getDb } from "@/app/lib/db";
import { clientIp } from "@lib/client-ip";
import { csrfOk } from "@/app/lib/password-auth-http";
const receipts = require("@/app/lib/consent-receipt");
const { accountConsentTenant, refusalBody, normalizeAccountScope } = require("../../../../../src/core/account-entitlements");
const { CUSTOMER_COOKIE_NAME } = require("@/app/lib/customer-session");
const { accountFromToken } = require("@/app/lib/verified-account");
const { recordConsentAccepted } = require("@/app/lib/scan-evidence-hooks") as {
  recordConsentAccepted: (sql: unknown, o: Record<string, unknown>) => Promise<unknown>;
};

export async function POST(req: NextRequest) {
  if (salesPaused()) return NextResponse.json(salesPausedBody(), { status: 503, headers: { "Cache-Control": "no-store" } });
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body", code: "invalid_request" }, { status: 400 });
  }
  // GT-C.6/C.8: a pack, suite, org plan, or cart logs its receipt under the signed-in account (tier = SKU/tier or "cart").
  const sku = typeof body.sku === "string" ? body.sku : "";
  const rawTier = typeof body.tier === "string" ? body.tier : "";
  const tierInfo = !sku && Object.prototype.hasOwnProperty.call(TIERS, rawTier) ? TIERS[rawTier] : null;
  const accountSkuId = sku || (tierInfo?.target === "account" ? (tierInfo.skuId || rawTier) : "");
  const isCart = !sku && rawTier === "cart";
  if ((accountSkuId || isCart) && !csrfOk(req)) return NextResponse.json({ error: "Cross-site request refused", code: "invalid_request" }, { status: 403 });
  const sessionCookie = req.cookies?.get?.(CUSTOMER_COOKIE_NAME)?.value;
  const who = sessionCookie ? accountFromToken(sessionCookie, process.env.SESSION_SECRET || "") : null;
  const account = who?.state === "signed_out" ? "" : who?.login || "";
  const acct = accountSkuId ? accountConsentTenant({ skuId: accountSkuId, account, catalog: require("@/app/lib/product-catalog") }) : null;
  if (acct && !acct.ok) return NextResponse.json(refusalBody(acct), { status: acct.status });
  const cartScope = isCart ? normalizeAccountScope(account) : null;
  if (isCart && !cartScope) return NextResponse.json({ error: "Sign in to your GateTest account to do this: purchases and credits are recorded against your account.", code: "sign_in_required" }, { status: 401 });
  const tier = sku || rawTier;
  if (!acct && !cartScope && !tierInfo && tier !== receipts.NO_SLOP_TIER) {
    return NextResponse.json({ error: "Invalid tier", code: "invalid_request" }, { status: 400 });
  }
  const verdict = receipts.validateConsentInput(body);
  if (!verdict.ok) {
    return NextResponse.json({ error: "Consent is required to continue", code: "consent_required", missing: verdict.errors }, { status: 400 });
  }
  try {
    const tenantId = acct ? acct.tenantId : cartScope ? `checkout:${cartScope}` : receipts.tenantIdForCheckout(tier, body);
    const resolved = clientIp(req);
    const ip = resolved === "unknown" ? null : resolved;
    const sql = getDb();
    const userAgent = req.headers.get("user-agent");
    const { receiptId } = await receipts.recordConsentReceipt(sql, {
      tenantId, tier, input: body, ip, userAgent,
    });
    await recordConsentAccepted(sql, { receiptId, tier, input: body, account: who, req, ip, userAgent });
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
