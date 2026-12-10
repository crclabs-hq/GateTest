/**
 * Stripe Webhook Handler — Acknowledges Stripe in <5s, runs scan async.
 *
 * PAYMENT MODEL (Craig 2026-05-18 — per-scan upfront):
 * - Customer pays at checkout. Charge captures immediately.
 * - This webhook fires on checkout.session.completed and kicks off the scan.
 * - Scan result is stamped on the payment intent metadata for support /
 *   chargeback-defence purposes. NO capture or cancel call — the money
 *   already moved at checkout.
 * - If a scan crashes, support handles the customer manually (re-run or
 *   credit at discretion). The previous auto-cancel-on-failure path
 *   created a chargeback-abuse vector.
 *
 * ARCHITECTURE (decoupled — historical 60s-timeout fix):
 * - Webhook receives checkout.session.completed
 * - Verifies signature (fail-closed per Bible Forbidden #15)
 * - Stamps the payment intent with a scan_job_id (Stripe metadata acts as
 *   the idempotency lock so retries don't double-run the scan)
 * - Schedules the scan via `after()` so the response returns immediately
 * - Returns 200 to Stripe within milliseconds
 */

import { NextRequest, NextResponse } from "next/server";
import { after } from "next/server";
import crypto from "crypto";
import https from "https";
import { runScanJob } from "../../lib/scan-executor";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { withPaidRun } = require("../../lib/server-spend-guard") as {
  withPaidRun: <T>(paid: boolean, fn: () => Promise<T>) => Promise<T>;
};
import { getDb } from "../../lib/db";
import { TIERS } from "../../lib/checkout-tiers.ts";

const STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || "";
// Signature check: the one home is lib/stripe-signature.js (timestamp tolerance, rotation, fail closed).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { verifyStripeSignature } = require("@/app/lib/stripe-signature") as {
  verifyStripeSignature: (payload: string, header: string, secrets: string) => { ok: boolean; reason?: string };
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const eventLedger = require("@/app/lib/stripe-event-ledger") as {
  claimEvent: (sql: unknown, e: { eventId: string; type: string }) => Promise<"claimed" | "duplicate" | "in_progress">;
  finishEvent: (sql: unknown, eventId: string, ok: boolean) => Promise<void>;
  recordLifecycle: (sql: unknown, e: { subscriptionId: string; status: string; at: number }) => Promise<boolean>;
  lifecycleOf: (sql: unknown, subscriptionId: string) => Promise<{ status: string; lastEventAt: number } | null>;
};

function stripeApi(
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
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf-8")));
        } catch {
          resolve({});
        }
      });
    });
    req.on("error", reject);
    req.setTimeout(10000, () => {
      req.destroy();
      reject(new Error("Stripe request timed out"));
    });
    if (body) req.write(body);
    req.end();
  });
}

/**
 * Derive a stable idempotency key from the checkout session id. Same session
 * id → same job id, regardless of how many times Stripe retries the webhook.
 */
function deriveJobId(sessionId: string): string {
  return crypto
    .createHash("sha256")
    .update(`gatetest-scan:${sessionId}`)
    .digest("hex")
    .slice(0, 32);
}

type StripeEvent = {
  id?: string;
  type?: string;
  created?: number;
  data?: { object?: Record<string, unknown> };
};

export async function POST(req: NextRequest) {
  try {
  const body = await req.text();
  const sig = req.headers.get("stripe-signature") || "";

  const verdict = verifyStripeSignature(body, sig, process.env.STRIPE_WEBHOOK_SECRET || "");
  if (!verdict.ok) {
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
  }

  let event: StripeEvent;
  try {
    event = JSON.parse(body);
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  // Process each Stripe event id at most once (migration 0004). A signed event with no id
  // cannot come from Stripe; it is processed without the ledger rather than refused.
  const eventId = typeof event.id === "string" ? event.id : "";
  if (!eventId) {
    console.warn("[GateTest] stripe webhook: signed event has no id, processing without the idempotency ledger", { type: event.type });
    return processEvent(event);
  }
  try {
    const claim = await eventLedger.claimEvent(getDb(), { eventId, type: event.type || "unknown" });
    if (claim === "duplicate") return NextResponse.json({ received: true, duplicate: true });
    if (claim === "in_progress") return NextResponse.json({ error: "event_in_progress" }, { status: 409 });
  } catch (err) {
    return ledgerFailure(err);
  }
  let res: Response | NextResponse;
  try {
    res = await processEvent(event);
  } catch (err) {
    await settle(eventId, false);
    throw err;
  }
  await settle(eventId, res.status < 400);
  return res;
  } catch (err) {
    if (err && (err as { code?: string }).code === "schema_not_checked") return ledgerFailure(err);
    console.error("[GateTest] Stripe webhook handler crashed:", err);
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}

/** The ledger cannot be read: answer 503 so Stripe retries rather than double-running or dropping the event. */
function ledgerFailure(err: unknown) {
  console.error("[GateTest] stripe event ledger unavailable (not checked)", {
    error: err instanceof Error ? err.message : "unknown",
  });
  return NextResponse.json({ error: "event_ledger_unavailable", state: "not_checked" }, { status: 503 });
}

async function settle(eventId: string, ok: boolean) {
  try {
    await eventLedger.finishEvent(getDb(), eventId, ok);
  } catch (err) { // error-ok — effects are idempotent, so a retry after a missed mark is safe; the log is what shows it
    console.error("[GateTest] could not record stripe event outcome", {
      eventPrefix: eventId.slice(0, 12) + "...",
      ok,
      error: err instanceof Error ? err.message : "unknown",
    });
  }
}

type StatusSetter = (sql: unknown, subscriptionId: string, status: string) => Promise<unknown>;

/**
 * After a completion's store write: true when the subscription is cancelled and the caller must
 * deliver nothing. The write itself returns 'canceled' for any cancellation committed before it
 * ran. A cancellation committed while it ran recorded its lifecycle row first and then updated a
 * store row that was not there yet; this re-read, after our row is committed, sees that lifecycle
 * row, so between the two statements every interleaving ends cancelled.
 */
async function supersededAfterWrite(
  row: { status?: string } | null,
  subscriptionId: string,
  completedAt: number,
  setStatus: StatusSetter,
): Promise<boolean> {
  let cancelled = Boolean(row && row.status === "canceled");
  if (!cancelled) {
    const known = await eventLedger.lifecycleOf(getDb(), subscriptionId);
    if (known && known.status === "canceled" && known.lastEventAt >= completedAt) {
      await setStatus(getDb(), subscriptionId, "canceled");
      cancelled = true;
    }
  }
  if (cancelled) {
    console.warn("[GateTest] checkout.session.completed superseded by a cancellation; nothing delivered", {
      subPrefix: subscriptionId.slice(0, 12) + "...",
    });
  }
  return cancelled;
}

async function processEvent(event: StripeEvent) {
  // Subscription lifecycle — keep local records in sync for both the
  // Continuous ($49/mo, repo-based) and MCP ($29/mo, key-based) tiers.
  // We try both stores; whichever has the matching sub ID updates its row.
  if (
    event.type === "customer.subscription.updated" ||
    event.type === "customer.subscription.deleted"
  ) {
    const sub = (event.data?.object || {}) as Record<string, unknown>;
    const subId = typeof sub.id === "string" ? sub.id : "";
    const stripeStatus = typeof sub.status === "string" ? sub.status : "";
    // Map Stripe's status vocabulary onto ours.
    const status =
      event.type === "customer.subscription.deleted"
        ? "canceled"
        : stripeStatus === "active" || stripeStatus === "trialing"
        ? "active"
        : stripeStatus === "past_due"
        ? "past_due"
        : "canceled";
    if (subId) {
      // Lifecycle ordering: an event older than the newest one recorded for this
      // subscription is acknowledged and ignored, so a delayed `updated` can never undo
      // a `deleted`. A ledger failure throws to the caller (503 / 500, Stripe retries).
      const eventAt = typeof event.created === "number" ? event.created : Math.floor(Date.now() / 1000);
      const fresh = await eventLedger.recordLifecycle(getDb(), { subscriptionId: subId, status, at: eventAt });
      if (!fresh) {
        console.warn("[GateTest] stale subscription lifecycle event ignored", {
          type: event.type,
          subPrefix: subId.slice(0, 12) + "...",
        });
        return NextResponse.json({ received: true, note: "stale_lifecycle_event" });
      }
      // Continuous store
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { setSubscriptionStatus } = require("@/app/lib/continuous-subscription-store");
        await setSubscriptionStatus(getDb(), subId, status);
      } catch (err) {
        console.error("[GateTest] continuous subscription status sync failed", {
          subPrefix: subId.slice(0, 12) + "...",
          status,
          error: err instanceof Error ? err.message : "unknown",
        });
      }
      // MCP store — silently no-ops if this sub is a Continuous sub (no row)
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { setMcpSubscriptionStatus } = require("@/app/lib/mcp-subscription-store");
        await setMcpSubscriptionStatus(getDb(), subId, status);
      } catch {
        // error-ok — No matching MCP row is expected and fine — not an error
      }
      // No-Slop Gate store — updates 0 rows for any other product's subscription.
      // A canceled status revokes the key. A store failure is logged and answered
      // 500 so Stripe retries: an unrecorded cancellation must not stay active.
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { setSubscriptionStatus: setNoSlopStatus } = require("@/app/lib/no-slop-gate-store");
        await setNoSlopStatus(getDb(), subId, status);
      } catch (err) {
        console.error("[GateTest] no-slop-gate subscription status sync failed", {
          subPrefix: subId.slice(0, 12) + "...",
          status,
          error: err instanceof Error ? err.message : "unknown",
        });
        return NextResponse.json({ error: "status_sync_failed" }, { status: 500 });
      }
      // GT-C.6: a canceled subscription revokes the packs it unlocked (500 so Stripe retries).
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      if (status === "canceled" && !(await require("@/app/lib/account-entitlements-fulfilment").revokeOnCancel(subId, getDb()))) return NextResponse.json({ error: "entitlement_revoke_failed" }, { status: 500 });
    }
    return NextResponse.json({ received: true });
  }

  const isAsyncResult =
    event.type === "checkout.session.async_payment_succeeded" ||
    event.type === "checkout.session.async_payment_failed";
  if (event.type !== "checkout.session.completed" && !isAsyncResult) {
    // Acknowledged (a 5xx would make Stripe retry something we do not act on) but never silent:
    // the type is logged so a money event that arrives unhandled is visible in the box logs.
    console.warn("[GateTest] stripe webhook: unhandled event type acknowledged, no action taken", {
      type: event.type || "unknown",
      eventPrefix: typeof event.id === "string" ? event.id.slice(0, 12) + "..." : null,
    });
    return NextResponse.json({ received: true, handled: false });
  }

  const session = (event.data?.object || {}) as Record<string, unknown>;
  // A delayed payment method (bank debit) completes the session BEFORE the money
  // arrives: only the session's own payment_status says it is paid.
  const sessionPaid = session.payment_status === "paid";
  const sessionId = typeof session.id === "string" ? session.id : "";
  const paymentIntentId =
    typeof session.payment_intent === "string" ? session.payment_intent : "";
  const sessionMetadata =
    (session.metadata as Record<string, string> | undefined) || {};

  // GT-C.6: one-time packs and bundles (M&A packs, ma-bundle) are mode=payment sessions carrying
  // metadata.product === "pack". They are fulfilled here, once the money has arrived, and never
  // fall through to the one-time scan path below. Subscription pack sessions are handled in the
  // subscription branch.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const packFulfilment = require("@/app/lib/account-entitlements-fulfilment");
  if (session.mode === "payment" && packFulfilment.isPackSession(session)) {
    if (!sessionPaid) return NextResponse.json({ received: true, note: "awaiting_payment" });
    const packedOnce = await packFulfilment.handlePackCheckout(session, getDb());
    return NextResponse.json(packedOnce.body, { status: packedOnce.status });
  }

  // Subscription session — two shapes:
  //   tier=mcp        → MCP ($29/mo, key-based, no repo URL)
  //   tier=continuous → Continuous ($49/mo, repo-based push gating)
  if (session.mode === "subscription") {
    // Subscription fulfilment is unchanged: it keeps acting on checkout.session.completed
    // only, and a delayed-payment result for a subscription is acknowledged, not acted on.
    if (isAsyncResult) return NextResponse.json({ received: true });
    const subscriptionId =
      typeof session.subscription === "string" ? session.subscription : "";
    const customerId =
      typeof session.customer === "string" ? session.customer : "";
    const subCustomerEmail: string | null =
      typeof session.customer_email === "string" && session.customer_email
        ? session.customer_email
        : typeof (session.customer_details as Record<string, unknown> | null)?.email === "string"
        ? (session.customer_details as Record<string, unknown>).email as string
        : null;
    const subTier = sessionMetadata.tier || "";

    // A completion must not move a subscription backwards. If a lifecycle event at or after
    // this completion already cancelled it, this one is late or replayed: ignore it. Otherwise
    // activate with the newest known state (e.g. past_due), not blindly 'active'.
    // This read only picks the status and the early answer. The guarantee is the store write
    // itself: it consults stripe_subscription_lifecycle in the same statement and returns
    // 'canceled' when a cancellation landed after this read (supersededAfterWrite below).
    let activationStatus = "active";
    const completedAt = typeof event.created === "number" ? event.created : Math.floor(Date.now() / 1000);
    if (subscriptionId) {
      const known = await eventLedger.lifecycleOf(getDb(), subscriptionId);
      if (known && known.lastEventAt >= completedAt) {
        if (known.status === "canceled") {
          console.warn("[GateTest] late checkout.session.completed for a cancelled subscription ignored", {
            subPrefix: subscriptionId.slice(0, 12) + "...",
          });
          return NextResponse.json({ received: true, note: "superseded_by_cancellation" });
        }
        activationStatus = known.status;
      }
    }

    // ── No-Slop Gate (monthly per org, key-based; ADR-011) ──────────────────
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { fulfilNoSlopCheckout, isNoSlopSession } = require("@/app/lib/no-slop-gate-fulfilment");
    if (isNoSlopSession(session)) {
      const fulfilled = await fulfilNoSlopCheckout({ session, sql: getDb() });
      return NextResponse.json(fulfilled.body, { status: fulfilled.status });
    }

    // GT-C.6: packs and bundles (metadata.product === "pack").
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    // Fulfilment (grant + licence) waits for the money: a delayed debit completes the session unpaid.
    if (packFulfilment.isPackSession(session) && session.payment_status !== "paid" && session.payment_status !== "no_payment_required") {
      return NextResponse.json({ received: true, note: "awaiting_payment" });
    }
    const packed = await packFulfilment.handlePackCheckout(session, getDb());
    if (packed) return NextResponse.json(packed.body, { status: packed.status });

    // ── MCP tier ────────────────────────────────────────────────────────────
    if (subTier === "mcp") {
      if (!subscriptionId) {
        console.error("[GateTest] MCP subscription session missing subscription ID", {
          sessionPrefix: sessionId ? sessionId.slice(0, 12) + "..." : null,
        });
        return NextResponse.json({ received: true, note: "missing_subscription_id" });
      }
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { generateApiKey, upsertMcpSubscription, setMcpSubscriptionStatus, markKeyEmailed } = require("@/app/lib/mcp-subscription-store");
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { getDb: getMcpDb } = require("@/app/lib/db");
      const apiKey = generateApiKey();
      let delivered = false;
      try {
        const row = await upsertMcpSubscription(getMcpDb(), {
          stripeSubscriptionId: subscriptionId,
          stripeCustomerId: customerId,
          apiKey,
          status: activationStatus,
          customerEmail: subCustomerEmail,
          notCancelledSince: completedAt,
        });
        if (await supersededAfterWrite(row, subscriptionId, completedAt, setMcpSubscriptionStatus)) {
          return NextResponse.json({ received: true, note: "superseded_by_cancellation" });
        }
        // Only the key's hash is stored. A row whose key has already been e-mailed keeps it (a replay
        // never rotates a delivered key, and cannot re-send one it no longer holds); before delivery
        // the new key replaced the undelivered one, so `apiKey` is the one to send.
        if (!row) throw new Error("upsert returned no row");
        delivered = Boolean(row.keyEmailedAt);
        if (!delivered && !row.keyIsCurrent) {
          return NextResponse.json({ received: true, subscription: true, tier: "mcp", note: "superseded" });
        }
      } catch (err) {
        console.error("[GateTest] MCP subscription record write failed", {
          subPrefix: subscriptionId.slice(0, 12) + "...",
          error: err instanceof Error ? err.message : "unknown",
        });
        // Do NOT ack — Stripe must retry so the customer gets their entitlement.
        return NextResponse.json({ error: "persist_failed" }, { status: 500 });
      }
      // The key exists only in this email (the database holds its hash) — delivery IS the
      // entitlement. If the email can't be sent (RESEND_API_KEY missing,
      // Resend down), do NOT ack: Stripe retries, and the retry's upsert replaces the
      // undelivered key with a new one that is sent. Silent failure
      // here means a customer paying $29/mo for nothing (Bible Forbidden #16).
      if (delivered) {
        return NextResponse.json({ received: true, subscription: true, tier: "mcp", note: "already_delivered" });
      }
      if (subCustomerEmail) {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { sendApiKeyEmail } = require("@/app/lib/digest-mailer");
        const emailResult: { ok: boolean; error?: string } = await sendApiKeyEmail({
          to: subCustomerEmail,
          apiKey,
        });
        if (!emailResult.ok) {
          console.error("[mcp-key-email] delivery failed — not acking so Stripe retries:", {
            subPrefix: subscriptionId.slice(0, 12) + "...",
            error: emailResult.error,
          });
          return NextResponse.json({ error: "key_email_failed" }, { status: 500 });
        }
        // The mail is out: record it, retrying a failed write (3 tries) so a replay cannot
        // replace a key the customer already holds.
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            await markKeyEmailed(getMcpDb(), subscriptionId);
            break;
          } catch (err) {
            console.error("[mcp-key-email] could not record key delivery", {
              subPrefix: subscriptionId.slice(0, 12) + "...",
              attempt,
              error: err instanceof Error ? err.message : "unknown",
            });
          }
        }
      } else {
        // No email on the session — nothing to retry into existence. Ack, but
        // loudly: only a hash is stored, so support issues a new key from the admin panel (rotate).
        console.error("[mcp-key-email] session has no customer email — key needs manual delivery", {
          subPrefix: subscriptionId.slice(0, 12) + "...",
        });
      }
      return NextResponse.json({ received: true, subscription: true, tier: "mcp" });
    }

    // ── Continuous tier ─────────────────────────────────────────────────────
    const subRepoUrl = sessionMetadata.repo_url || "";
    if (!subscriptionId || !subRepoUrl) {
      console.error("[GateTest] subscription session missing data", {
        sessionPrefix: sessionId ? sessionId.slice(0, 12) + "..." : null,
        subscriptionPresent: Boolean(subscriptionId),
        repoUrlPresent: Boolean(subRepoUrl),
      });
      return NextResponse.json({ received: true, note: "missing_subscription_metadata" });
    }
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { upsertSubscription, setSubscriptionStatus } = require("@/app/lib/continuous-subscription-store");
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { getDb } = require("@/app/lib/db");
      const row = await upsertSubscription(getDb(), {
        stripeSubscriptionId: subscriptionId,
        stripeCustomerId: customerId,
        repoUrl: subRepoUrl,
        status: activationStatus,
        customerEmail: subCustomerEmail,
        notCancelledSince: completedAt,
      });
      if (await supersededAfterWrite(row, subscriptionId, completedAt, setSubscriptionStatus)) {
        return NextResponse.json({ received: true, note: "superseded_by_cancellation" });
      }
    } catch (err) {
      console.error("[GateTest] subscription record write failed", {
        subPrefix: subscriptionId.slice(0, 12) + "...",
        error: err instanceof Error ? err.message : "unknown",
      });
      return NextResponse.json({ error: "persist_failed" }, { status: 500 });
    }
    return NextResponse.json({ received: true, subscription: true });
  }

  // A delayed payment failed: no scan will ever run for this session, so a pending
  // row must not sit forever. No refund logic (nothing was captured).
  if (event.type === "checkout.session.async_payment_failed") {
    if (sessionId) {
      try {
        const sql = getDb();
        await sql`UPDATE scans SET status = 'failed', completed_at = NOW()
          WHERE session_id = ${sessionId} AND status = 'pending'`;
      } catch (dbErr) { // error-ok: logged; the 500 makes Stripe retry so the row is not left pending
        console.error("[GateTest] Could not mark scan failed after async payment failure:", dbErr);
        return NextResponse.json({ error: "status_sync_failed" }, { status: 500 });
      }
    }
    return NextResponse.json({ received: true, paymentFailed: true });
  }

  // A session that completed without being paid (a delayed method still in flight)
  // runs nothing: the scan starts on checkout.session.async_payment_succeeded. Answer
  // 200 so Stripe does not retry. Only the event's id and type are logged: never the
  // session id (a checkout credential) and never customer data (e-mail, name, address).
  if (!sessionPaid) {
    console.error("[GateTest] Checkout session completed unpaid; scan not started", { eventId: event.id, eventType: event.type });
    return NextResponse.json({ received: true, note: "awaiting_payment" });
  }

  let tier = sessionMetadata.tier || "";
  let repoUrl = sessionMetadata.repo_url || "";

  // Fallback to payment intent metadata if the checkout session didn't have it.
  if ((!tier || !repoUrl) && paymentIntentId && STRIPE_SECRET_KEY) {
    try {
      const pi = await stripeApi(
        "GET",
        `/v1/payment_intents/${paymentIntentId}`
      );
      const piMeta = (pi.metadata || {}) as Record<string, string>;
      tier = tier || piMeta.tier || "";
      repoUrl = repoUrl || piMeta.repo_url || "";
    } catch (err) { // error-ok — PI lookup is best-effort; proceed with session metadata
      console.error("[GateTest] PI metadata lookup failed:", err);
    }
  }

  if (!tier || !repoUrl || !paymentIntentId || !sessionId) {
    // Ack anyway so Stripe doesn't retry — missing metadata is not a
    // transient failure we can recover from. Log only a prefix of the
    // session/PI IDs (PII-safe — enough to correlate, not enough to
    // reconstruct a full Stripe reference).
    console.error("[GateTest] Missing scan metadata on webhook", {
      sessionPrefix: sessionId ? sessionId.slice(0, 12) + "..." : null,
      piPrefix: paymentIntentId ? paymentIntentId.slice(0, 12) + "..." : null,
      tierPresent: Boolean(tier),
      repoUrlPresent: Boolean(repoUrl),
    });
    return NextResponse.json({ received: true, note: "missing_metadata" });
  }

  const jobId = deriveJobId(sessionId);
  const scanId = crypto.randomUUID();

  // Extract customer email from the checkout session
  const customerEmail =
    typeof session.customer_email === "string"
      ? session.customer_email
      : (typeof session.customer_details === "object" &&
          session.customer_details !== null &&
          typeof (session.customer_details as Record<string, unknown>).email === "string"
            ? (session.customer_details as Record<string, unknown>).email as string
            : "");

  // Whole USD for the one-time tiers, from the one tier table (lib/checkout-tiers.ts); recurring tiers log 0.
  const tierPrices: Record<string, number> = Object.fromEntries(
    Object.entries(TIERS).filter(([, t]) => !t.recurring).map(([key, t]) => [key, Math.trunc(t.priceInCents / 100)]),
  );
  const tierPriceUsd = tierPrices[tier] || 0;

  // Write scan + customer records to the database
  try {
    const sql = getDb();
    const stripeCustomerId = typeof session.customer === "string" ? session.customer : null;

    // Upsert customer if we have an email
    if (customerEmail) {
      const customerId = crypto.randomUUID();
      await sql`INSERT INTO customers (id, email, stripe_customer_id)
        VALUES (${customerId}, ${customerEmail}, ${stripeCustomerId})
        ON CONFLICT (email) DO UPDATE SET
          stripe_customer_id = COALESCE(EXCLUDED.stripe_customer_id, customers.stripe_customer_id)`;
    }

    // Create scan record
    const emailOrNull = customerEmail || null;
    await sql`INSERT INTO scans (id, session_id, payment_intent_id, customer_email, repo_url, tier, status, tier_price_usd)
      VALUES (${scanId}, ${sessionId}, ${paymentIntentId}, ${emailOrNull}, ${repoUrl}, ${tier}, 'pending', ${tierPriceUsd})
      ON CONFLICT (id) DO NOTHING`;
  } catch (dbErr) { // error-ok — DB write is best-effort; scan proceeds via Stripe metadata fallback
    // DB write is best-effort — scan still proceeds via Stripe metadata fallback
    console.error("[GateTest] DB write failed (webhook):", dbErr);
  }

  // Schedule the scan to run AFTER the response is sent. Vercel keeps the
  // invocation alive via waitUntil for up to the function's maxDuration, but
  // Stripe already has its 200 response so it won't retry.
  // This is a verified PAID run: the signature checked out, the event is
  // checkout.session.completed, and the session says it is paid (a session
  // that does not say so is unpaid). A paid scan's AI review is never gated
  // by, or booked on, the daily server-key ceiling (GT-3.3).
  after(async () => {
    try {
      const outcome = await withPaidRun(sessionPaid, () => runScanJob({
        jobId,
        sessionId,
        paymentIntentId,
        repoUrl,
        tier,
        scanId,
        customerEmail: customerEmail || undefined,
        tierPriceUsd,
        paid: sessionPaid,
      }));
      if (outcome.skipped) {
        // code-quality-ok — operational status log inside webhook after() handler
        console.log(`[GateTest] Scan job ${jobId} skipped: ${outcome.reason}`);
      } else {
        // code-quality-ok — operational status log inside webhook after() handler
        console.log(`[GateTest] Scan job ${jobId} finished: ${outcome.result?.status}`);
      }
    } catch (err) {
      // Per-scan upfront model (Craig 2026-05-18): the payment already
      // captured at checkout. If a scan job crashes mid-way, we mark it
      // failed in DB so support can re-run or credit the customer at
      // discretion. No automatic refund / cancel — that's the loophole
      // the old hold-then-charge model created.
      console.error("[GateTest] Scan job crashed:", err);
      try {
        const sql = getDb();
        await sql`UPDATE scans SET status = 'failed', completed_at = NOW()
          WHERE id = ${scanId}`;
      } catch (dbErr) { // error-ok: nothing upstream can act on this; the log is what support reads when a scan sits at 'pending'
        console.error(`[GateTest] Could not mark scan ${scanId} failed — it will stay 'pending' until support intervenes:`, dbErr);
      }
    }
  });

  return NextResponse.json({ received: true, jobId, scanId });
}
