# Account Data Export and Period-End Cancellation Proof (GT-C.12)

This document records the verification evidence for **GT-C.12**:
1. One-click full account data export (`JSON`, `SARIF 2.1.0`, `PDF`) via `GET /api/account/export?format=json|sarif|pdf`.
2. Self-serve cancellation via `POST /api/account/cancel` through Stripe's hosted Billing Portal, taking effect at the end of the current billing period rather than revoking access early.

## 1. Stripe Sandbox Billing Portal Configuration Proof

Verified read-only against Stripe Sandbox (`GET /v1/billing_portal/configurations?limit=10`) on 2026-12-13 using `website/app/lib/billing-portal.js` (`defaultStripeRequest`) and `website/app/lib/account-cancel-policy.js` (`verifyPortalCancelConfig`):

- **Default active configuration ID:** `bpc_1UbDzD1UF3rSKNpd9eQccZ0J`
- **`is_default`:** `true`
- **`active`:** `true`
- **`features.subscription_cancel.enabled`:** `true`
- **`features.subscription_cancel.mode`:** `at_period_end`
- **`features.subscription_cancel.proration_behavior`:** `none`
- **Validator verdict (`verifyPortalCancelConfig`):** `PASSED` (`reason: at_period_end_enforced`)

### Reproducible read-only check (Sandbox key only; prints no secrets)

```bash
node -e '
const fs = require("fs"), path = require("path");
const envPath = path.join(process.env.HOME, ".gatetest-secrets", "stripe-sandbox.env");
for (const l of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
  const m = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(l);
  if (m) process.env[m[1]] = m[2].replace(/^["'\'']|["'\'']$/g, "");
}
const { defaultStripeRequest } = require("./website/app/lib/billing-portal.js");
const { verifyPortalCancelConfig } = require("./website/app/lib/account-cancel-policy.js");
defaultStripeRequest("GET", "/v1/billing_portal/configurations?limit=10").then((cfgs) => {
  const verdict = verifyPortalCancelConfig(cfgs);
  console.log(JSON.stringify({ configCount: (cfgs.data || []).length, verdict }, null, 2));
  if (!verdict.ok) process.exit(1);
});
'
```

## 2. Period-End Webhook Lifecycle Contract

When a signed-in, verified customer cancels inside the Stripe Billing Portal (`mode: at_period_end`):

1. **At cancellation click (`customer.subscription.updated` with `status: active`, `cancel_at_period_end: true`):**
   - `website/app/lib/stripe-webhook-events.js` keeps subscription status `active` across `continuous_subscriptions`, `mcp_subscriptions`, `no_slop_gate_subscriptions`, and `account_entitlements` (via `website/app/lib/pack-lapse.js`).
   - `website/app/lib/account-cancel-policy.js` (`evaluatePeriodEndState`) keeps `entitled: true`, supports both classic `current_period_end` and `2025-03-31.basil` item-level `items.data[*].current_period_end`, and formats honest period-end status copy (`Cancels on YYYY-MM-DD (active until period end)`).
   - `website/app/account/page.tsx` and `website/app/account/data/AccountCancelAction.tsx` surface active subscription status alongside the self-serve Billing Portal control.
2. **At period end (`customer.subscription.deleted`):**
   - `website/app/lib/stripe-webhook-events.js` records `canceled` in `stripe_subscription_lifecycle` and revokes entitlements across `continuous_subscriptions`, `mcp_subscriptions`, `no_slop_gate_subscriptions` (setting `cancelled_at`), and subscription-bound rows in `account_entitlements`.
   - One-time pack purchases (`stripe_subscription_id IS NULL`) and other tenants remain untouched.
   - Older out-of-order `active` events are ignored as `stale_lifecycle_event` and cannot revive a canceled subscription.

## 3. Full Data Export Contract

- `website/app/account/data/AccountDataActions.tsx` exposes one-click `JSON`, `SARIF`, and `PDF` downloads backed by `website/app/api/account/export/route.ts` and `src/core/export-account.js`.
- Every query runs inside `withTenantTransaction` (`NOBYPASSRLS`) and filters on the verified session e-mail (`LOWER(customer_email) = $email`).
- Unauthenticated requests receive `401`; unverified sessions receive `403`; invalid formats receive `400`.

## 4. Automated Control-Pair Verification

Run the real PostgreSQL 16 and unit control-pair suites:

```bash
TMPDIR=/tmp GATETEST_REQUIRE_PG=1 node scripts/run-tests.js --timeout 60000 \
  tests/gt-c12-period-end-cancel-and-export.test.js \
  tests/account-cancel.test.js \
  tests/account-export.test.js
```
