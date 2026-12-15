/**
 * Stripe Checkout API: creates a per-scan payment session (charge upfront, Craig 2026-05-18: no
 * hold-then-capture). A failed scan is a support exception (re-run or credit), never an automatic refund.
 * Needs STRIPE_SECRET_KEY; no publishable key (the customer is redirected to Stripe-hosted Checkout).
 */

import { NextRequest, NextResponse } from "next/server";
import https from "https";
// Route files may export only a restricted set, so TIERS lives in a standalone module that plain CJS
// consumers (stripe-checkout.js) can require() without next/server.
import { TIERS } from "@/app/lib/checkout-tiers";
import { formatCents } from "@/app/lib/format-price";
import { SITE_URL } from "@/app/lib/site-url";
import { trackFunnel } from "@/app/lib/adoption-track";
// Sales pause (Craig 2026-10-01) — the one switch that stops checkout.
import { salesPaused, salesPausedBody } from "@/app/lib/sales-pause";
import { dbLimiter } from "@/app/lib/db-rate-limit";
import { publicError } from "@/app/lib/api-error";
import { csrfOk } from "@/app/lib/password-auth-http";
import { getDb } from "@/app/lib/db";
// GT-C.7: no Checkout Session without a logged consent receipt (fail closed).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const consentReceipts = require("@/app/lib/consent-receipt") as {
  tenantIdForCheckout: (tier: string, input: unknown) => string;
  createCheckoutSessionWithConsent: (
    sql: unknown,
    args: { tenantId: string; tier: string; receiptId: unknown; createSession: (extra: Record<string, string>) => Promise<Record<string, unknown>> },
  ) => Promise<Record<string, unknown>>;
  withConsentParams: (p: URLSearchParams, extra: Record<string, string>) => URLSearchParams;
  consentRefusalBody: (err: unknown) => { error: string; code: string } | null;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { parseHostedRepoUrl } = require("@/app/lib/repo-url") as {
  parseHostedRepoUrl: (u: unknown) => { host: "gluecron" | "github"; owner: string; repo: string } | null;
};

const accountEntitlements = require("../../../../src/core/account-entitlements");
const { buildCartCheckoutParams, ownedRecurringRefusal, claimPackCheckout } = require("@/app/lib/pack-checkout");
const { CUSTOMER_COOKIE_NAME } = require("@/app/lib/customer-session");
const { accountFromToken } = require("@/app/lib/verified-account");
const productCatalog = require("@/app/lib/product-catalog");

const _checkoutLimiter = dbLimiter({ namespace: "checkout", preset: "checkout", failMode: "open" });

const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY;
const BASE_URL = SITE_URL;

function stripeRequest(
  method: string,
  path: string,
  body?: string
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const options: https.RequestOptions = {
      hostname: "api.stripe.com",
      port: 443,
      path,
      method,
      headers: {
        Authorization: `Bearer ${STRIPE_SECRET_KEY}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
    };

    if (body) {
      options.headers = {
        ...options.headers,
        "Content-Length": String(Buffer.byteLength(body)),
      };
    }

    const req = https.request(options, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf-8");
        try {
          resolve(JSON.parse(raw));
        } catch {
          reject(new Error(`Stripe API error: ${raw}`));
        }
      });
    });
    req.on("error", reject);
    req.setTimeout(30000, () => {
      req.destroy();
      reject(new Error("Stripe request timed out"));
    });
    if (body) req.write(body);
    req.end();
  });
}

export async function POST(req: NextRequest) {
  // First line, before the body, the rate limiter or Stripe: while sales are
  // paused no Checkout Session can be created by any caller.
  if (salesPaused()) {
    return NextResponse.json(salesPausedBody(), { status: 503, headers: { "Cache-Control": "no-store" } });
  }
  if (!STRIPE_SECRET_KEY) {
    return NextResponse.json(
      { error: "Payments not configured yet", code: "checkout_failed" },
      { status: 503 }
    );
  }

  let input: { tier?: string; repoUrl?: string; url?: string; sku?: string; skus?: unknown; consentReceiptId?: string };
  try {
    input = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid request body", code: "invalid_request" }, { status: 400 });
  }

  // Rate-limit AFTER body parsing, BEFORE any Stripe API call.
  const _rlCheckout = await _checkoutLimiter.guard(req);
  if (!_rlCheckout.allowed) {
    return NextResponse.json(_rlCheckout.body, {
      status: _rlCheckout.status ?? 429,
      headers: _rlCheckout.headers as Record<string, string>,
    });
  }

  // GT-C.6: pack or bundle SKU; GT-C.8: a cart ({ skus: [...] }) is one session. The account is the signed-in login
  // (never the body); only SKU ids come from the body; the same consent gate applies to both.
  if (Array.isArray(input.skus) || (typeof input.sku === "string" && input.sku)) {
    if (!csrfOk(req)) return NextResponse.json({ error: "Cross-site request refused", code: "invalid_request" }, { status: 403 });
    const who = accountFromToken(req.cookies.get(CUSTOMER_COOKIE_NAME)?.value, process.env.SESSION_SECRET || "");
    const account = who.state === "signed_out" ? "" : who.login || "";
    if (Array.isArray(input.skus)) {
      const cart = buildCartCheckoutParams({ skus: input.skus, account, baseUrl: BASE_URL, catalog: productCatalog });
      if (!cart.ok) return NextResponse.json(cart.body, { status: cart.status });
      const owned = await ownedRecurringRefusal({ skuIds: input.skus, scope: cart.scope, sql: getDb(), catalog: productCatalog });
      if (owned) return NextResponse.json(owned.body, { status: owned.status });
      return claimedSession(req, input.skus as string[], cart.scope, "cart", cart.params, input.consentReceiptId);
    }
    const built = accountEntitlements.buildAccountSkuCheckoutParams({ skuId: input.sku, account, baseUrl: BASE_URL, catalog: productCatalog });
    if (!built.ok) return NextResponse.json(accountEntitlements.refusalBody(built), { status: built.status });
    if (built.kind === "org-subscription") {
      return gatedSession(req, () => `checkout:${built.scope}`, String(input.sku), new URLSearchParams(built.params), input.consentReceiptId);
    }
    const ownedSku = await ownedRecurringRefusal({ skuIds: [input.sku], scope: built.scope, sql: getDb(), catalog: productCatalog });
    if (ownedSku) return NextResponse.json(ownedSku.body, { status: ownedSku.status });
    return claimedSession(req, [input.sku as string], built.scope, String(input.sku), built.params, input.consentReceiptId);
  }

  const tier = TIERS[input.tier || ""];
  if (!tier) {
    return NextResponse.json(
      { error: `Invalid tier. Options: ${Object.keys(TIERS).join(", ")}`, code: "invalid_request" },
      { status: 400 }
    );
  }

  // GT-C.6: account-scoped tiers (org plans and pack suites) require CSRF + signed-in customer session.
  if (tier.target === "account") {
    if (!csrfOk(req)) return NextResponse.json({ error: "Cross-site request refused", code: "invalid_request" }, { status: 403 });
    const who = accountFromToken(req.cookies.get(CUSTOMER_COOKIE_NAME)?.value, process.env.SESSION_SECRET || "");
    const account = who.state === "signed_out" ? "" : who.login || "";
    const skuId = tier.skuId || input.tier || "";
    const built = accountEntitlements.buildAccountSkuCheckoutParams({ skuId, account, baseUrl: BASE_URL, catalog: productCatalog });
    if (!built.ok) return NextResponse.json(accountEntitlements.refusalBody(built), { status: built.status });
    if (built.kind === "org-subscription") {
      return gatedSession(req, () => `checkout:${built.scope}`, input.tier || "", new URLSearchParams(built.params), input.consentReceiptId);
    }
    const ownedSku = await ownedRecurringRefusal({ skuIds: [skuId], scope: built.scope, sql: getDb(), catalog: productCatalog });
    if (ownedSku) return NextResponse.json(ownedSku.body, { status: ownedSku.status });
    return claimedSession(req, [skuId], built.scope, input.tier || "", built.params, input.consentReceiptId);
  }

  // URL tiers take a live website URL; the MCP tier has no target; every other tier needs a repo URL.
  let targetSiteUrl = "";
  if (tier.target === "url") {
    const raw = (input.url || "").trim();
    let parsedUrl: URL | null = null;
    try {
      parsedUrl = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    } catch {
      parsedUrl = null;
    }
    if (!parsedUrl || !/^https?:$/.test(parsedUrl.protocol) || !parsedUrl.hostname.includes(".")) {
      return NextResponse.json(
        { error: "A valid website URL is required (e.g. https://yoursite.com)" },
        { status: 400 }
      );
    }
    targetSiteUrl = `${parsedUrl.protocol}//${parsedUrl.host}${parsedUrl.pathname === "/" ? "" : parsedUrl.pathname}`;
  } else if (input.tier !== "mcp") {
    // The PARSED host and exactly /owner/repo (repo-url.js), the paid scan's own reader.
    if (!input.repoUrl || !parseHostedRepoUrl(input.repoUrl)) {
      return NextResponse.json(
        { error: "A valid Merjax or GitHub repository URL is required" },
        { status: 400 }
      );
    }
  }

  // URL tiers return to the scanner page, which re-runs the scan with the paid session attached.
  const returnPath = input.tier === "wp_health" ? "/wp" : "/web";
  const urlTierSuccess = `${BASE_URL}${returnPath}?session_id={CHECKOUT_SESSION_ID}&url=${encodeURIComponent(targetSiteUrl)}`;

  // Charge captures at checkout (no hold-then-charge). One-time tiers carry metadata on the PI;
  // subscription mode forbids payment_intent_data, so it rides on the session and subscription_data.
  const params = tier.recurring
    ? new URLSearchParams({
        mode: "subscription",
        "metadata[tier]": input.tier || "",
        "metadata[repo_url]": input.repoUrl || "",
        "metadata[modules]": tier.modules,
        "subscription_data[metadata][tier]": input.tier || "",
        "subscription_data[metadata][repo_url]": input.repoUrl || "",
        "line_items[0][price_data][currency]": "usd",
        "line_items[0][price_data][unit_amount]": String(tier.priceInCents),
        "line_items[0][price_data][recurring][interval]": "month",
        "line_items[0][price_data][product_data][name]": `GateTest ${tier.name}`,
        "line_items[0][price_data][product_data][description]": tier.description,
        "line_items[0][quantity]": "1",
        // Subscriptions have no scan to start: the success page says what happens next (2026-08-18).
        success_url: `${BASE_URL}/checkout/success?session_id={CHECKOUT_SESSION_ID}&kind=subscription&tier=${encodeURIComponent(input.tier || "")}`,
        cancel_url: `${BASE_URL}/checkout/cancel`,
      })
    : new URLSearchParams({
        mode: "payment",
        "payment_intent_data[metadata][tier]": input.tier || "",
        "payment_intent_data[metadata][repo_url]": input.repoUrl || "",
        "payment_intent_data[metadata][target_url]": targetSiteUrl,
        "payment_intent_data[metadata][modules]": tier.modules,
        "metadata[tier]": input.tier || "",
        "metadata[repo_url]": input.repoUrl || "",
        "metadata[target_url]": targetSiteUrl,
        "metadata[modules]": tier.modules,
        "line_items[0][price_data][currency]": "usd",
        "line_items[0][price_data][unit_amount]": String(tier.priceInCents),
        "line_items[0][price_data][product_data][name]": `GateTest ${tier.name}`,
        "line_items[0][price_data][product_data][description]": tier.description,
        "line_items[0][quantity]": "1",
        success_url: tier.target === "url" ? urlTierSuccess : `${BASE_URL}/checkout/success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${BASE_URL}${tier.target === "url" ? returnPath : "/checkout/cancel"}`,
      });
  return gatedSession(req, () => consentReceipts.tenantIdForCheckout(input.tier || "", input), input.tier || "", params, input.consentReceiptId);
}

// GET — return available tiers
export async function GET() {
  return NextResponse.json({
    tiers: Object.entries(TIERS).map(([key, tier]) => ({
      id: key,
      name: tier.name,
      price: formatCents(tier.priceInCents),
      priceInCents: tier.priceInCents,
      modules: tier.modules,
      description: tier.description,
    })),
    salesPaused: salesPaused(),
    paymentModel: "per-scan-upfront",
    note: "Scan tiers are one-time payments charged at checkout — no auto-renew. The Continuous and MCP tiers are monthly subscriptions (cancel anytime). Refunds discretionary — contact support if a scan fails to start or crashes mid-way.",
  });
}

/** The one place a Checkout Session is created: only after a matching consent receipt is claimed (terms + tax id collection). */
// One open pack checkout per (account, pack): the claim lives in Postgres, the session expires before it does, and a
// session that was not made gives the claim back.
async function claimedSession(req: NextRequest, skuIds: string[], scope: string, tier: string, params: string, receiptId: unknown) {
  const claim = await claimPackCheckout({ skuIds, scope, sql: getDb(), catalog: productCatalog });
  if (claim.refusal) return NextResponse.json(claim.refusal.body, { status: claim.refusal.status });
  const p = new URLSearchParams(params);
  if (claim.expiresAt) p.set("expires_at", String(claim.expiresAt));
  try {
    const res = await gatedSession(req, () => `checkout:${scope}`, tier, p, receiptId);
    if (res.status >= 400) await claim.release();
    return res;
  } catch (err) { await claim.release(); throw err; }
}

async function gatedSession(req: NextRequest, tenantId: () => string, tier: string, params: URLSearchParams, receiptId: unknown) {
  try {
    const session = await consentReceipts.createCheckoutSessionWithConsent(getDb(), {
      tenantId: tenantId(),
      tier,
      receiptId,
      createSession: (extra) =>
        stripeRequest("POST", "/v1/checkout/sessions", consentReceipts.withConsentParams(params, extra).toString()),
    });

    if (session.error) {
      // The provider's own message stays in the server log; the browser gets the authored sentence.
      return NextResponse.json(
        // Logged: the provider's error type, code and message only (never the rest of its response).
        publicError(new Error(["type", "code", "message"].map((k) => (session.error as Record<string, string>)[k]).filter(Boolean).join(" ") || "provider error"), "checkout_failed", "stripe session"),
        { status: 400 }
      );
    }

    // GT-D.1: last funnel step, booked once per Stripe session (observability only).
    await trackFunnel(req, "checkout", { kind: "checkout", id: session.id });

    return NextResponse.json({
      checkoutUrl: session.url,
      sessionId: session.id,
    });
  } catch (err) {
    const refusal = consentReceipts.consentRefusalBody(err);
    if (refusal) return NextResponse.json({ ...refusal }, { status: 400, headers: { "Cache-Control": "no-store" } });
    // Log server-side; never leak Stripe internals to the browser.
    console.error("[GateTest] Checkout failed:", err instanceof Error ? err.message : "Unknown error");
    return NextResponse.json({ error: "Checkout failed. Please try again or contact support." }, { status: 500 });
  }
}
