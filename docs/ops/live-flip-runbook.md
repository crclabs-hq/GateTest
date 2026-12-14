# Incorporation-Day Live-Flip Runbook

One-page Day-1 checklist for moving GateTest from pre-incorporation standby to live commercial sales, gated by the strictly read-only preflight verifier `scripts/ops/verify-live-flip-readiness.js` and the three Boss Rules in `AGENTS.md`.

## Boss Rules (Owner-Only Stop-Gates)

No agent may execute any of the three irreversible cutover actions below without explicit Owner approval:

1. **Boss Rule 1 — Live Money & Billing Cutover:** Unpausing live checkout (`GATETEST_SALES_PAUSED=0`) or modifying live Stripe products, prices, webhooks, or billing configuration.
2. **Boss Rule 2 — Live Production DNS, Live Secrets & Public Registry Publishing:** Production DNS changes (`gatetest.io`), live secret creation/rotation (`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`), and public publishing to npm, VS Code Marketplace, WordPress.org, or GHCR.
3. **Boss Rule 3 — Final Legal Policy Copy:** Updating `website/app/legal/` terms, privacy, refund, or DPA copy (requires Owner and legal sign-off).

`scripts/ops/verify-live-flip-readiness.js` is **strictly read-only**: it never writes files, never mutates Stripe, never modifies DNS or env vars, and never prints any API key.

---

## Exit Codes (Three-State Honesty)

| Exit | Verdict | Meaning |
|---|---|---|
| `0` | `PASSED` | All 5 gates passed — ready for Owner cutover. |
| `1` | `BLOCKED` | One or more gates have concrete blockers — do not flip live. |
| `2` | `NOT CHECKED` | Zero blockers, but at least one gate was skipped or unreachable (for example `--live-stripe` or `--prod-url` omitted). |

---

## Day-1 Sequence (Incorporation to First Live Checkout)

### 1. Baseline Preflight (Offline, Zero Network)

Run locally before touching any live system to see every remaining repo blocker:

```bash
node scripts/ops/verify-live-flip-readiness.js
node scripts/ops/verify-live-flip-readiness.js --json
```

Expected pre-incorporation output: `legal-entity` (`BLOCKED` until NZBN + incorporated entity + postal address land), `catalog-live-prices` (`BLOCKED` until live `price_` IDs are populated), `compiled-dist` (`BLOCKED` until `build:dist` compiled artifacts replace raw source), `stripe-live-api` (`NOT CHECKED` without `--live-stripe`), and `prod-status` (`NOT CHECKED` without `--prod-url`).

### 2. Legal Entity, Registered Address & NZBN (Boss Rule 3)

Once the New Zealand company is incorporated and legal counsel signs off:

1. Update `website/app/legal/_facts.js` with the incorporated `LEGAL_ENTITY`, registered `POSTAL_ADDRESS`, and 13-digit `NZBN`, removing any pre-incorporation markers.
2. Surface `F.NZBN` in `website/app/legal/terms/terms-content.ts`, `website/app/legal/privacy/privacy-content.ts`, and `website/app/legal/dpa/dpa-content.ts` (and update `tests/legal-entity-unregistered.test.js` in the same Owner-authorized legal PR).

### 3. Live Stripe Account, Products, Prices & Webhook (Boss Rule 1 & 2)

1. Complete NZ company verification in Stripe Dashboard so `charges_enabled` is `true` and set Public Details website (`https://gatetest.io`) and Terms of Service URL (`https://gatetest.io/legal/terms`).
2. Create live Stripe products (tax code `txcd_10103001`) and live USD tax-exclusive prices (`tax_behavior: "exclusive"`) matching every `sale === "checkout"` SKU in `website/app/lib/product-catalog.ts`, then record each real `stripePriceIds.live` (`price_...`) in `website/app/lib/product-catalog.ts`.
3. Create the live webhook endpoint `https://gatetest.io/api/stripe-webhook` subscribed to at minimum `checkout.session.completed`, `customer.subscription.updated`, and `customer.subscription.deleted`.

### 4. Compiled Proprietary Distribution (Boss Rule 2)

Verify proprietary licensing (`package.json`, `LICENSE`), compiled `build:dist` output, and release readiness via `scripts/release/npm-release.js` before any public registry publish:

```bash
node scripts/release/npm-release.js audit --json
```

### 5. Full Read-Only Live Verification (All 5 Gates)

Using a read-only restricted live key (`rk_live_...` with read access to Account, Prices, Products, and Webhook Endpoints) or live secret key in the Owner's shell only:

```bash
STRIPE_SECRET_KEY=rk_live_... node scripts/ops/verify-live-flip-readiness.js \
  --live-stripe \
  --prod-url https://gatetest.io \
  --json
```

Proceed to the cutover **only** when exit code is `0` (`verdict: "PASSED"` across all 5 checks).

### 6. Production Cutover & Post-Flip Check (Boss Rule 1 & 2)

1. On the production host, rotate `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` to live values and set `GATETEST_SALES_PAUSED=0` (Owner-executed).
2. Restart the web service and immediately re-run Step 5 to confirm `/api/status` (`ready: true`, `healthy: true`) and `/legal/terms` return HTTP `200`.
3. Execute one real live checkout smoke transaction, confirm entitlement fulfilment and receipt, then refund via Stripe Dashboard.

---

## Verification Tests

Run the unit and control-pair test suite:

```bash
node --test tests/verify-live-flip-readiness.test.js
```
