# GT-C.4: Stripe Sandbox Catalog Sync Double-Run Proof

Live Stripe Sandbox verification for `scripts/stripe/sandbox-catalog-sync.js` against the canonical product catalog (`website/app/lib/product-catalog.ts`).

- **Measured:** 2026-12-13 UTC
- **Base commit:** `1478efae7167bd8c858a5d7a5ee25aef56736608`
- **Secret source:** `~/.gatetest-secrets/stripe-sandbox.env` (mode `0600`, loaded in subshell; no secret values logged)
- **Mode:** Stripe Sandbox only (`livemode: false` verified across every returned product and price)

## 1. Unit tests

Command:

```bash
node scripts/run-tests.js --timeout 60000 tests/stripe-sandbox-catalog-sync.test.js tests/sandbox-catalog-idempotency.test.js
```

Result: `2` files, `12` tests, `12` pass, `0` fail, `0` skipped (`SUITE: PASSED`).

## 2. Live-key refusal negative control

Command:

```bash
STRIPE_SECRET_KEY=<live-key-test-value> node scripts/stripe/sandbox-catalog-sync.js --dry-run
```

Observed output (exit code `2`, zero network calls made):

```text
ERROR: refusing a live Stripe key: this script only touches Sandbox
```

## 3. Double-run idempotency proof (Stripe Sandbox)

Command executed twice consecutively with the Sandbox key loaded from `~/.gatetest-secrets/stripe-sandbox.env`:

```bash
node scripts/stripe/sandbox-catalog-sync.js --dry-run
node scripts/stripe/sandbox-catalog-sync.js
node scripts/stripe/sandbox-catalog-sync.js
```

Raw scrubbed output:

```text
=== DRY RUN ===
DRY RUN: 0 change(s) against Stripe Sandbox
DRY_EXIT=0
=== RUN 1 (2026-12-13T11:39:06Z) ===
SYNCED: 0 change(s) against Stripe Sandbox
RUN1_EXIT=0
=== RUN 2 (2026-12-13T11:39:08Z) ===
SYNCED: 0 change(s) against Stripe Sandbox
RUN2_EXIT=0
```

## 4. Sandbox catalog verification summary

Read-only verification against Stripe Sandbox `/v1/products?active=true` and `/v1/prices?active=true` immediately after Run 2:

| Metric | Measured Value |
| :--- | :--- |
| Catalog total SKUs (`ALL_SKUS`) | `20` (`19` keyed + `sovereign-appliance` contact-only) |
| Catalog keyed SKUs (`stripeLookupKey`) | `19` |
| Stripe Sandbox active products | `19` |
| Stripe Sandbox active prices | `30` (all `19` keyed lookup keys present & matched) |
| Expected product tax code (`STRIPE_TAX_CODE`) | `txcd_10103001` |
| Missing SKUs | `0` |
| Products with mismatched `tax_code` | `0` |
| Keyed prices with mismatched `tax_behavior` (`exclusive`) | `0` |
| Stray active products | `0` |
| Any object with `livemode: true` | `false` |

Verified keyed SKU IDs (`19`):
`starter`, `growth`, `scale`, `enterprise`, `web_scan`, `wp_health`, `quick`, `full`, `scan_fix`, `nuclear`, `continuous`, `mcp`, `no-slop-gate`, `agency-wp`, `appsec-cloud`, `sovereign-compliance`, `tech-dd-license`, `mergers-dataroom`, `ma-bundle`.
