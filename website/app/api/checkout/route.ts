/**
 * Stripe Checkout API — Creates a per-scan payment session (charge upfront).
 *
 * Flow:
 * 1. Customer selects a scan tier and provides repo URL
 * 2. This route creates a Stripe Checkout Session — charge captures at checkout
 * 3. Customer completes payment → Stripe charges the card immediately
 * 4. GateTest runs the scan (and AI fix on Scan + Fix and Forensic tiers)
 * 5. If a scan fails to start or crashes mid-way, support handles the
 *    exception (re-run or credit at our discretion) — NOT an automatic refund.
 *
 * Per Craig's call (2026-05-18): the previous hold-then-capture model
 * invited "didn't deliver" chargeback abuse. Standard SaaS (Vercel,
 * GitHub, Linear, Stripe itself) charges upfront and treats refunds
 * as discretionary exceptions, not entitlements.
 *
 * Environment variables:
 *   STRIPE_SECRET_KEY — Stripe secret key (sk_live_... or sk_test_...)
 *   (No publishable key: the session is created here and the customer is
 *   redirected to Stripe-hosted Checkout — no Stripe.js on the client.)
 */

import { NextRequest, NextResponse } from "next/server";
import https from "https";
// Next.js App Router route files only allow a restricted export set (GET,
// POST, dynamic, runtime, etc.) — TIERS/ScanTier live in a standalone
// zero-dependency module instead of being re-exported from here, both so
// this file stays a valid route AND so plain CJS consumers (see
// stripe-checkout.js) can require() the tier data without pulling in
// next/server (which isn't resolvable outside the Next.js build).
import { TIERS } from "@/app/lib/checkout-tiers";
import { formatCents } from "@/app/lib/format-price";
import { SITE_URL } from "@/app/lib/site-url";
import { trackFunnel } from "@/app/lib/adoption-track";
// Sales pause (Craig 2026-10-01) — the one switch that stops checkout.
import { salesPaused, salesPausedBody } from "@/app/lib/sales-pause";
import { dbLimiter } from "@/app/lib/db-rate-limit";
import { publicError } from "@/app/lib/api-error";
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

  let input: { tier?: string; repoUrl?: string; url?: string; consentReceiptId?: string; sku?: string; skus?: unknown };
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

  // GT-C.6: a pack or bundle SKU. The account is the signed-in customer's login from the
  // session cookie, never from the body; no session means a visible 401 and no Stripe call.
  if (Array.isArray(input.skus) || (typeof input.sku === "string" && input.sku)) {
    // Loaded here, on the pack path only, so the scan-tier path imports nothing new.
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { CUSTOMER_COOKIE_NAME } = require("@/app/lib/customer-session");
    const { accountFromToken } = require("@/app/lib/verified-account");
    const { buildPackCheckoutParams, buildCartCheckoutParams } = require("@/app/lib/pack-checkout");
    /* eslint-enable @typescript-eslint/no-require-imports */
    const who = accountFromToken(req.cookies.get(CUSTOMER_COOKIE_NAME)?.value, process.env.SESSION_SECRET || "");
    const account = who.state === "signed_out" ? "" : who.login || "";
    // GT-C.8: a cart ({ skus: [...] }) is one session; only SKU ids come from the body.
    const built = Array.isArray(input.skus)
      ? buildCartCheckoutParams({ skus: input.skus, account, baseUrl: BASE_URL })
      : buildPackCheckoutParams({ skuId: input.sku, account, baseUrl: BASE_URL });
    if (!built.ok) return NextResponse.json({ error: built.error, code: built.code || "invalid_request" }, { status: built.status });
    try {
      const packSession = await stripeRequest("POST", "/v1/checkout/sessions", built.params);
      if (packSession.error || !packSession.url) {
        return NextResponse.json({ error: "Checkout failed. Please try again or contact support." }, { status: 502 });
      }
      return NextResponse.json({ checkoutUrl: packSession.url, sessionId: packSession.id });
    } catch (err) {
      console.error("[GateTest] Pack checkout failed:", err instanceof Error ? err.message : "unknown");
      return NextResponse.json({ error: "Checkout failed. Please try again or contact support." }, { status: 500 });
    }
  }

  const tier = TIERS[input.tier || ""];
  if (!tier) {
    return NextResponse.json(
      { error: `Invalid tier. Options: ${Object.keys(TIERS).join(", ")}`, code: "invalid_request" },
      { status: 400 }
    );
  }

  // URL tiers (web_scan / wp_health) take a live website URL; the MCP tier
  // is key-based (no target at all); every other tier needs a repo URL.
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
    // The PARSED host and exactly /owner/repo (repo-url.js), the same reader the
    // paid scan uses: text that merely contains a host name is refused here, not
    // paid for and then failed by the worker.
    if (!input.repoUrl || !parseHostedRepoUrl(input.repoUrl)) {
      return NextResponse.json(
        { error: "A valid Merjax or GitHub repository URL is required" },
        { status: 400 }
      );
    }
  }

  // URL tiers return the customer to the scanner page they came from —
  // the page reads session_id + url from the query and re-runs the scan
  // with the paid session attached (full-report-auth verifies it
  // server-side before lifting the paywall).
  const returnPath = input.tier === "wp_health" ? "/wp" : "/web";
  const urlTierSuccess = `${BASE_URL}${returnPath}?session_id={CHECKOUT_SESSION_ID}&url=${encodeURIComponent(targetSiteUrl)}`;

  try {
    // Create Stripe Checkout Session — charge captures at checkout (no
    // manual capture / hold-then-charge). Refunds are discretionary, not
    // an automatic-on-failure mechanism.
    //
    // Two commercial shapes share this endpoint:
    //   one-time  (mode=payment)      — per-scan tiers, metadata on the PI
    //   recurring (mode=subscription) — Continuous $49/mo; subscription mode
    //     forbids payment_intent_data, so metadata rides on the session and
    //     on subscription_data (→ lands on the Subscription object, which
    //     the stripe-webhook lifecycle handlers read).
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
          // Subscriptions have no scan to start — the success page shows what
          // happens next (key by email / every-push scanning) instead of
          // handing off to /scan/status, which failed for them (2026-08-18).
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
          success_url:
            tier.target === "url"
              ? urlTierSuccess
              : `${BASE_URL}/checkout/success?session_id={CHECKOUT_SESSION_ID}`,
          cancel_url: `${BASE_URL}${tier.target === "url" ? returnPath : "/checkout/cancel"}`,
        });

    // The one place a session is created: it runs only after a logged, unconsumed,
    // tier- and tenant-matching consent receipt is claimed, and carries
    // consent_collection terms_of_service=required and tax_id_collection.
    const session = await consentReceipts.createCheckoutSessionWithConsent(getDb(), {
      tenantId: consentReceipts.tenantIdForCheckout(input.tier || "", input),
      tier: input.tier || "",
      receiptId: input.consentReceiptId,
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

    // GT-D.1: the last funnel step (playground -> claim -> checkout), booked once
    // per Stripe session with the channel the visitor arrived by. Observability
    // only: it reads nothing from the payment and changes nothing about it.
    await trackFunnel(req, "checkout", { kind: "checkout", id: session.id });

    return NextResponse.json({
      checkoutUrl: session.url,
      sessionId: session.id,
    });
  } catch (err) {
    const refusal = consentReceipts.consentRefusalBody(err);
    if (refusal) return NextResponse.json({ ...refusal }, { status: 400, headers: { "Cache-Control": "no-store" } });
    // Never leak Stripe API internals / stack traces to the browser.
    // Log server-side with full context; return a generic user-facing message.
    const message = err instanceof Error ? err.message : "Unknown error";
    console.error("[GateTest] Checkout failed:", message);
    return NextResponse.json(
      { error: "Checkout failed. Please try again or contact support." },
      { status: 500 }
    );
  }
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
