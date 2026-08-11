/**
 * Public config-readiness probe — GET /api/status
 *
 * The "why isn't the site going?" endpoint. Unlike /api/admin/health (which
 * needs an admin session + makes real network calls, so it's useless when auth
 * itself is misconfigured), this endpoint:
 *   - needs NO auth, NO database, NO session, NO network — it can't hang and
 *     works even when everything else is broken;
 *   - returns ONLY booleans and variable NAMES — never a secret value, never a
 *     key, never a connection string.
 *
 * It answers one question: is the deployed environment configured well enough
 * for the core user flows (scan, auth, payment) to work? If `ready` is false,
 * `missing` lists exactly which required vars to set in the Vercel dashboard.
 *
 * Info exposure is limited to "is variable X currently set" — non-sensitive and
 * transient. If you want it locked down later, set GATETEST_STATUS_TOKEN and
 * pass ?token=... (enforced below only when that var is set).
 */

import { NextRequest, NextResponse } from "next/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// Vars whose absence BREAKS a core user flow (scan / auth / payment).
const REQUIRED: Array<{ name: string; why: string }> = [
  { name: "ANTHROPIC_API_KEY", why: "AI review, auto-fix, and the watch cron all throw without it" },
  { name: "DATABASE_URL", why: "no scan results, sessions, customers, or API keys persist" },
  { name: "SESSION_SECRET", why: "customer + admin login (OAuth) fails to encrypt sessions" },
  { name: "STRIPE_SECRET_KEY", why: "checkout / payment cannot be created" },
  { name: "NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY", why: "Stripe.js won't load on the checkout page" },
  { name: "NEXT_PUBLIC_BASE_URL", why: "redirect + callback URLs resolve wrong" },
];

// Vars whose absence DEGRADES a feature but doesn't break the core flow.
const IMPORTANT: Array<{ name: string; why: string }> = [
  { name: "STRIPE_WEBHOOK_SECRET", why: "Stripe webhooks can't be verified (subscription lifecycle)" },
  { name: "GITHUB_CLIENT_ID", why: "customer 'Sign in with GitHub' disabled" },
  { name: "GITHUB_CLIENT_SECRET", why: "pairs with GITHUB_CLIENT_ID" },
  { name: "GOOGLE_CLIENT_ID", why: "customer 'Continue with Google' returns 503 (login modal button dead)" },
  { name: "GOOGLE_CLIENT_SECRET", why: "pairs with GOOGLE_CLIENT_ID — needed for the Google token exchange" },
  { name: "GATETEST_ADMIN_PASSWORD", why: "admin console password login disabled ('Admin access is not configured')" },
  { name: "CRON_SECRET", why: "background cron jobs (watch tick, scan worker) exit early in prod" },
  { name: "RESEND_API_KEY", why: "MCP $29/mo API-key emails can't send — subscriber pays, key never arrives (webhook 500s until set)" },
];

// Purely optional integrations.
const OPTIONAL = [
  "GLUECRON_BASE_URL", "GLUECRON_API_TOKEN",
  "SLACK_WEBHOOK_URL",
  "GITLAB_CLIENT_ID", "GITLAB_CLIENT_SECRET",
  "SENTRY_AUTH_TOKEN", "DATADOG_API_KEY", "ROLLBAR_READ_TOKEN",
  "GATETEST_FIX_MODEL", "CONTINUOUS_AI_BUDGET_USD",
];

function isSet(name: string): boolean {
  const v = process.env[name];
  return typeof v === "string" && v.trim().length > 0;
}

export async function GET(req: NextRequest) {
  // ── Detail is now gated; the summary stays public ──────────────────────
  //
  // The lock used to be opt-IN (`if (gate)`), and GATETEST_STATUS_TOKEN has
  // never been set — so every field below was world-readable. Verified live on
  // 2026-08-11: https://gatetest.io/api/status returned 200 to an
  // unauthenticated caller listing GOOGLE_CLIENT_SECRET, RESEND_API_KEY,
  // VAPRON_API_TOKEN and VAPRON_DISPATCH_SECRET as unset, each with prose
  // explaining what breaks without it — plus a note that GATETEST_PRIVATE_KEY
  // "contains documentation filler … the example was pasted instead of the
  // real value".
  //
  // The header above promises "ONLY booleans and variable NAMES — non-sensitive
  // and transient". The `why` strings broke that promise: "cron jobs exit early
  // in prod", "admin console password login disabled", "subscriber pays, key
  // never arrives" is not a variable name, it is a list of which doors are open
  // and what happens behind each one.
  //
  // Rather than 403 the whole endpoint — which would remove the "why isn't the
  // site going?" answer at exactly the moment a fresh deploy needs it — the
  // response is now tiered:
  //
  //   authorized  → full detail, unchanged
  //   anonymous   → ready + counts only. Enough to answer "is this configured?"
  //                 without naming a single variable.
  //
  // Fails toward the SUMMARY, never toward detail: an unset token yields the
  // safe view, so forgetting to configure it cannot re-open the leak.
  const gate = process.env.GATETEST_STATUS_TOKEN;
  const presented = new URL(req.url).searchParams.get("token") || "";
  const authorized = Boolean(gate) && presented === gate;

  const missing = REQUIRED.filter((v) => !isSet(v.name));
  const importantMissing = IMPORTANT.filter((v) => !isSet(v.name));
  const optionalMissing = OPTIONAL.filter((n) => !isSet(n));

  // Stripe mode — a live site running test keys means payments silently fail on
  // real cards (ROADMAP #3). This is a common "not going" cause.
  const stripeKey = process.env.STRIPE_SECRET_KEY || "";
  const stripeMode = stripeKey.startsWith("sk_live_")
    ? "live"
    : stripeKey.startsWith("sk_test_")
      ? "test"
      : stripeKey
        ? "unknown"
        : "unset";
  const inProduction =
    process.env.VERCEL_ENV === "production" || process.env.NODE_ENV === "production";
  const stripeWarning =
    inProduction && stripeMode === "test"
      ? "Stripe is in TEST mode in production — real customer cards will fail. Swap to sk_live_ keys."
      : null;

  const ready = missing.length === 0;

  // Counts only — safe for anyone. Says whether the deploy is configured
  // without saying which specific protection is missing.
  const summary = {
    required_set: REQUIRED.length - missing.length,
    required_total: REQUIRED.length,
    important_set: IMPORTANT.length - importantMissing.length,
    important_total: IMPORTANT.length,
  };

  if (!authorized) {
    return NextResponse.json(
      {
        ready,
        summary,
        environment: process.env.VERCEL_ENV || process.env.NODE_ENV || "unknown",
        detail: "restricted",
        note:
          "Set GATETEST_STATUS_TOKEN and call with ?token=… for the per-variable breakdown. " +
          "Names and reasons are withheld because together they describe which protections are currently off.",
        generated_at: new Date().toISOString(),
      },
      { status: ready ? 200 : 503 },
    );
  }

  return NextResponse.json(
    {
      ready,
      // The headline: what to fix, by name, no values.
      missing_required: missing.map((v) => ({ name: v.name, why: v.why })),
      missing_important: importantMissing.map((v) => ({ name: v.name, why: v.why })),
      missing_optional: optionalMissing,
      stripe: { mode: stripeMode, warning: stripeWarning },
      environment: process.env.VERCEL_ENV || process.env.NODE_ENV || "unknown",
      summary,
      note: "Booleans + variable names only — no secret values are ever returned.",
      generated_at: new Date().toISOString(),
    },
    { status: ready ? 200 : 503 },
  );
}
