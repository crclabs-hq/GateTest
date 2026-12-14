# Stripe Sandbox end-to-end proof (GT-C.28)

Proves every self-serve SKU (`sale === 'checkout'` in `website/app/lib/product-catalog.ts`, never a typed list) against **Stripe Sandbox**: purchase (real `/api/checkout`, hosted Checkout, test card 4242 4242 4242 4242), fulfilment (signed webhook delivered, row exists), delivery evidence (credit redeems into a queued scan at the purchased tier, or the subscription row is active), refund decision (support-handled: no automatic refund object may exist) and, for subscriptions, billing portal session plus cancel (`customer.subscription.deleted` revokes it).

Test keys only. A live key (`sk_live_`, `rk_live_`) is refused before any network call. Without a key every SKU reads **NOT CHECKED**, naming the missing variable, and the run exits 3 (never 0). Exit 0 only when every SKU PASSED; 1 on any FAILED.

## Where the key comes from
1. `STRIPE_SECRET_KEY` in your own shell environment, else
2. the file `~/.gatetest-secrets/stripe-sandbox.env` (written by `~/.gatetest-plan/set-stripe-sandbox-key.sh`), one line `STRIPE_SECRET_KEY=...`. It is parsed line by line, never sourced, and refused unless its mode is 600 or 400.

`sk_test_` and `rk_test_` are accepted. The key is never printed, logged or written to evidence, and the Stripe CLI receives it through its environment, not arguments. Type it into your own terminal or the script, never into chat.

## Commands
```
brew install stripe/stripe-cli/stripe     # once; then: stripe login   (Sandbox account)
brew install postgresql@17                # once; a throwaway local cluster is created under artifacts/
node scripts/e2e/stripe-sandbox-proof.js
```
The runner starts a loopback Postgres (port 54329), applies the migrations, takes the `whsec_` secret from `stripe listen --print-secret` into its own process environment, starts `stripe listen --forward-to http://127.0.0.1:3190/api/stripe-webhook`, starts the app with `GATETEST_SALES_PAUSED=0` (this process only; never on the box), runs `website/e2e/stripe-sandbox-skus.spec.ts` with video and trace, then stops everything it started by PID. Optional: `PROOF_SIGNING_SECRET` adds an HMAC to the evidence file. A missing Stripe CLI or Postgres is reported NOT CHECKED with the missing tool named.

## Output (all under `artifacts/`, gitignored, never committed)
- `artifacts/stripe-sandbox-proof/evidence-<timestamp>.json`: per SKU the checkout session id, state, per-step results and time, with a SHA-256 of the body.
- `artifacts/stripe-sandbox-proof/recording/`: Playwright video and trace per SKU. Before sharing a trace, search it for `sk_test_` and `rk_test_`.
- Sandbox subscriptions the run creates are cancelled by the spec itself.

## Verdicts (no PASSED without evidence)
`deliveryVerdict` in `scripts/e2e/stripe-sandbox-plan.js` is the one verdict function: PASSED needs database evidence (a `scans` row for the session, an active subscription row, or a credit redeemed into a queued scan at the purchased tier). Missing evidence is NOT CHECKED with a reason; an unknown SKU or fulfilment throws. `web_scan` and `wp_health` are URL-target tiers: Checkout carries no `repo_url`, so the webhook writes no `scans` row. Their delivery is the page the customer returns to (`/web` or `/wp`), which re-posts `{ url, sessionId }` to `/api/web/scan` or `/api/wp/scan`; the harness makes that same call, and PASSED needs the full (non-preview) report for the paid session while the same call without the session stays a preview. (`/api/scan/run` is the repository-tier route and needs a hosted repo URL; URL tiers never call it.) The scan route refuses loopback targets, so the harness scans the public `https://example.com` once per URL tier.
- The harness runs the app with `next dev --turbopack`: under webpack the engine's dynamic `require` cannot resolve (`Cannot find module .../src/index.js`) and the paid call answers 500. Turbopack needs `node_modules` inside the checkout (no symlink to another directory).
- `mcp` and `no-slop-gate` key delivery is read from the test-only capture mail provider (`MAIL_PROVIDER=capture`, a per-run `GATETEST_MAIL_CAPTURE_DIR`, both set by `scripts/e2e/stripe-sandbox-infra.js` for the app it starts; refused when `NODE_ENV=production`). The spec checks the expected key prefix and that `/api/v1/license/verify` accepts the key; the key value is never printed. Without the capture env the step reads NOT CHECKED with the specific gap.
- Every SKU first logs a clickwrap consent receipt through `POST /api/checkout/consent` (GT-C.7) before calling `/api/checkout` or `/api/no-slop-gate/checkout`.
- Prior pre-GT-C.7 run (2026-12-10, Stripe Sandbox test keys, capture mail provider): SUMMARY: 9 PASSED, 0 FAILED, 0 NOT CHECKED of 9. Evidence file sha256 `d28a210fe333314324c6dd201dfc37fefc3cff92acba1c12e9f6fec805264d34`; runner-embedded body hash `12b8fcf39e16efc929ec0a3a48ca23cf6dddf44615d5895aebcdb0094f61e65e`.
- Latest measured run on `merjax/main` (`6f44b6516cd9`, migrations `0001`..`0028`, 2026-12-13 UTC, Stripe Sandbox test keys, capture mail provider): `SUMMARY: 0 PASSED, 9 FAILED, 0 NOT CHECKED of 9` (exit `1`). Evidence file sha256 `dcef5ae9d762de3a89bf9436cc599fe06b91628e2369aaa2938c2b96dec5ff0b`; runner-embedded body hash `b1d10ced575207c187288838d2ea45922166586784e84db9319e58037a22acba`. Infra (loopback Postgres + migrations through `0028_entitlement_customer.sql`, `stripe listen`, `next dev --turbopack`, teardown) passed cleanly; the run exposed two real blockers introduced by GT-C.7 + GT-C.8 on `merjax/main`:
  1. **5/9 SKUs (`web_scan`, `wp_health`, `continuous`, `mcp`, `no-slop-gate`)**: `POST /api/checkout/consent` returned `200`, then Stripe Sandbox rejected `consent_collection[terms_of_service]=required` with `invalid_request_error`: Sandbox account `acct_1UQsdu1UF3rSKNpd` has no Terms of Service URL configured in Stripe Dashboard Public Details.
  2. **4/9 SKUs (`quick`, `full`, `scan_fix`, `nuclear`)**: `POST /api/checkout/consent` returned `400 Invalid tier` because `website/app/api/checkout/route.ts` claims a `tier="cart"` receipt for `{ skus: [...] }` checkouts while `website/app/api/checkout/consent/route.ts` (G1 zero-touch) rejects `tier="cart"`.
- Latest measured run (2026-12-14 UTC, `merjax/main` `e015f12a` + `#12178` `tier="cart"` + test-key-only `GATETEST_SANDBOX_SKIP_STRIPE_TOS=1` for unactivated Sandbox `acct_1UQsdu1UF3rSKNpd`, capture mail provider): **`SUMMARY: 9 PASSED, 0 FAILED, 0 NOT CHECKED of 9`** (exit `0`, 7.9 min). Runner-embedded body sha256 `70655f794084ff08ccc267e6377bc62ecdeafcab0e10abab9c708bf01827ef2f`. Every SKU (`web_scan`, `wp_health`, `quick`, `full`, `scan_fix`, `nuclear`, `continuous`, `mcp`, `no-slop-gate`) passed first-party clickwrap consent receipt, hosted Stripe Sandbox payment (`4242...`), signed webhook delivery, real product delivery (non-preview report unlock / credit redemption into queued scan / active subscription + captured `gtmcp_`/`gtns_` key email verification), Billing Portal + cancel revocation, and refund-policy check. Honest scope note: Stripe's own hosted Checkout ToS checkbox stays **NOT CHECKED** until company incorporation unlocks Stripe Dashboard Public Details (`consent_collection[terms_of_service]=required` remains unconditionally enforced on all live keys).
- Evidence lives under the gitignored `artifacts/stripe-sandbox-proof/` directory and is not committed.

`stop()` signals the app's whole process group by PID and confirms port 3190 is free.
