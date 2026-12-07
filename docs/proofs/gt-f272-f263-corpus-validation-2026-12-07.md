# GT-F.272 & GT-F.263 Real-World Corpus Validation Proof (2026-12-07)

**Plan Items:** `GT-F.272` (`moneyFloat` display-only `cents / 100` shapes) and `GT-F.263` (Sazvy recall/FP changed rules) | **Machine-Readable Proof:** `docs/proofs/gt-f272-f263-corpus-validation-2026-12-07.json` | **Holdout Overlap:** `0` against `reliability-corpus/holdout/list.json`.

## 1. GT-F.272 — `moneyFloat` on 9 Real Public Commerce/Payment OSS Repos

Scanned **1,374** files across **9** public third-party JS/TS commerce and payment repositories (disjoint from both `reliability-corpus/real-world.json` and `reliability-corpus/holdout/list.json`): `unparsedFiles = 0`, `blockingTotal = 24`, `truePositives = 24`, `falsePositives = 0` (**100.0%** precision), and **8/8** display-only `/ 100` expressions suppressed without false blocks.

| Repository | Pinned SHA | Files | Unparsed | Blocking | TP | FP | Display `/ 100` Quiet |
|---|---|---:|---:|---:|---:|---:|---:|
| `vercel/nextjs-subscription-payments` | `bdd08132` | 57 | 0 | 0 | 0 | 0 | 2 (`Intl.NumberFormat.format`) |
| `vercel/commerce` | `f7521d57` | 66 | 0 | 0 | 0 | 0 | 0 (clean control) |
| `stripe-samples/accept-a-payment` | `a4359162` | 149 | 0 | 0 | 0 | 0 | 3 (`Intl.NumberFormat.format`) |
| `stripe-samples/checkout-one-time-payments` | `c834ba3a` | 21 | 0 | 2 | 2 | 0 | 0 (real stored float + `quantity * amount`) |
| `stripe-samples/checkout-single-subscription` | `19f81b67` | 17 | 0 | 0 | 0 | 0 | 0 (clean control) |
| `bdcorps/stripe-subscriptions-nodejs` | `d4d9a4ef` | 9 | 0 | 0 | 0 | 0 | 0 (clean control) |
| `atareshawty/SpendingTracker` | `bbce73c8` | 26 | 0 | 5 | 5 | 0 | 3 (`numeral(x.cost / 100).format(...)`) |
| `stripe/stripe-node` | `f4d501c7` | 352 | 0 | 0 | 0 | 0 | 0 (1 test-path warning only) |
| `juice-shop/juice-shop` | `bbcf2697` | 677 | 0 | 17 | 17 | 0 | 0 (16 float math + 1 `parseFloat`) |

## 2. GT-F.263 — 20-Repo Real-World Precision Corpus Ceiling Verification

Executed `scripts/real-world-precision.js` across all 20 pinned repositories in `reliability-corpus/real-world.json` (5 shards, full suite):

- **19/20** repositories within ceiling/floor (`django` 18 <= 19, `prisma` 3 <= 5, `hono` 6 <= 6, `NodeGoat` 41 >= 41 recall floor, all zero-ceiling repos except `express` are at 0).
- **NodeGoat recall floor:** **41 blocking** (floor 41), **19/19** planted vulnerabilities firing on their own line.
- **Changed-rule regressions:** **0** across all 7 changed modules (`moneyFloat`, `syntax`, `deadCode`, `deployContract`, `accessibility`, `codeQuality`, `nPlusOne`). On `express`, the single blocking finding is an unrelated pre-existing `lint:eslint` finding at `lib/view.js:202` (`changedRulesBlocking = 0`).
- **Unparsed target checks:** `2` (`fastify` and `trpc` each emit `typescript-strict:extends-not-checked` for un-installed external `tsconfig` bases).

## 3. Real-World False Positives Discovered and Fixed

1. **`src/core/syntax-ts-parse.js` (`GT-F.263`):** `vercel/nextjs-subscription-payments` (`EmailSignIn.tsx:72`) triggered a false `Unterminated string literal.` on `Don't` inside `{allowPassword && (<><p><Link>...</Link></p></>)}` because `jsxDepth` and `jsxExprDepths` were flat counters. Replaced with a unified nested `jsx`/`expr` stack (0 hits across all 9 OSS repos and all 1,774 first-party files).
2. **`src/modules/money-float-minor-units.js` (`GT-F.272`):** `atareshawty/SpendingTracker` (`src/js/app.js:28,136,147`) triggered 3 false positives on `numeral(x.cost / 100).format(moneyFormatString)`. Extended `FORMATTED_HUNDREDTH_RE` with `format(` while strengthening O(n) `isNumericCoercionWrap` to keep firing when wrapped in `Number(...)`, `parseFloat(...)`, or unary `+`.
