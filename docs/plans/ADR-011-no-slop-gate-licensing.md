# ADR-011: The No-Slop Gate is a paid product, key-gated everywhere

**Status:** ACCEPTED by Craig, 2026-11-04 ("no slop should be in the paid section only right? its a big problem we can make money from"; chose "key-gated everywhere" and **$49/mo per org**). Design and the code ship in the PRs listed in §6; Stripe product configuration is not needed (inline recurring `price_data`, the Continuous pattern).
**Records:** pricing decision under Boss Rule 3 (Craig), the first *licensed module* in the engine, and the rule change in §5.

## 1. What is true today (measured 2026-11-04)

| Fact | Evidence |
|---|---|
| Module 124 `noSlop` (ten whole-repo rules) and the `no-slop` suite ship in PR #7968 and sit in `standard` (the CLI default), `full` and `nuclear` | `src/core/config.js` suites; `docs/MODULES.md` module 124 |
| The engine ships in the npm package (`src/`, `bin/`), so every module runs locally for free; the only paid surfaces are hosted scans, fix PRs, Continuous and the hosted MCP endpoint | CLAUDE.md PRICING; `packages/mcp-server`; `GATED_TOOLS` empty in `bin/gatetest-mcp.mjs` |
| The free public-repo PR comment runs the `deterministic` tier = the `full` suite minus model-powered modules, so it would give No-Slop findings away | `website/app/lib/scan-engine-dispatch.ts`; `website/app/lib/public-pr-comment.js` |
| A GateTest API key exists already: `gtmcp_` keys (70 chars) issued by the MCP subscription after Stripe checkout, delivered by e-mail, validated by `/api/v1` routes (401 without one) | `website/app/lib/mcp-subscription-store.js`; `website/app/api/v1/gates/forensic-scan/route.ts` |
| `GATETEST_ADMIN=1` softens a BLOCKED gate (opt-in, loud); `.gatetest.json` `owner`/`admin` keys do not soften anything (KI #107) | `src/core/runner.js` ~1730; `src/core/admin-override.js` |
| The `banned-line` rule (added lines only, error, confidence 1) and the CI step on our own merge gate are on `feat/no-slop-ci-gate` | `src/modules/no-slop-diff.js`; `.gluecron/workflows/ci.yml` |

## 2. Decision

1. **`noSlop` is the first licensed module.** A licensed module runs only when the run holds an entitlement for it; otherwise it reports **not checked** ("No-Slop Gate needs a GateTest key: gatetest.io/pricing"), never a pass, never an error, and the exit code is unaffected (Doctrine §1: three states, the third printed).
2. **Entitlement sources, one resolver (`src/core/licensed-modules.js`):**
   - `GATETEST_API_KEY` in the environment, verified once per run against `POST {apiBaseUrl}/api/v1/license/verify` (timeout 5 s; a network failure is *not checked*, never a pass). The response lists entitlements (`no-slop`), the org and the expiry.
   - A hosted run: the dispatcher passes `licensedModules` from the scan's tier (Full, Scan+Fix, Forensic, Continuous → `['noSlop']`; Quick and the free public-repo PR comment → `[]`). No network call.
   - First party: `.gatetest.json` `owner` equal to the owner `src/core/admin-override.js` recognises (one definition, imported). This is what lets our own merge gate and the precision corpus run the module. It does not soften the gate (that is still `GATETEST_ADMIN=1`, separately).
3. **Suites:** `noSlop` leaves `standard` (back to 48); stays in `full` (91) and `nuclear` (99); the `no-slop` suite keeps its 13 modules, of which `noSlop` itself needs the entitlement. The pre-merge banned-pattern gate therefore reads: `GATETEST_API_KEY=… gatetest --suite no-slop --diff`.
4. **The product: "No-Slop Gate", $49/mo per org** (Craig 2026-11-04), org-flat like Continuous. Stripe subscription checkout with inline recurring `price_data` (no dashboard price ID), the subscription issues a GateTest API key with entitlement `no-slop`, delivered by e-mail like the MCP key; lifecycle synced by the existing `customer.subscription.updated/deleted` webhooks. Also included in every Full, Scan+Fix and Forensic hosted scan and in Continuous (the entitlement comes from the tier, item 2).
5. **Free public-repo PR comments exclude licensed modules** and the footer says what the No-Slop Gate would have added ("N No-Slop findings held back — $49/mo", only when N > 0; silent when clean).
6. **Honesty about local gating:** the engine is open JavaScript in the npm package, so local key-gating is a product boundary, not a cryptographic one. The enforced boundary is hosted: the free public-PR path and Quick never carry the entitlement, and `/api/v1/license/verify` is the only verifier. The ADR says this so nobody later "hardens" the CLI with obfuscation.

## 3. What each stage retires or changes

| Surface | Change |
|---|---|
| `src/core/config.js` | `noSlop` out of `standard`; counts regenerate (standard 48) |
| `src/core/runner.js` | licensed-module check before a module runs; not-checked summary |
| `src/core/registry.js` / `licensed-modules.js` | `LICENSED_MODULES = { noSlop: 'no-slop' }` — the one home |
| `website/app/api/v1/license/verify` | new; key → entitlements |
| `website/app/lib/no-slop-gate-store.js` + checkout + webhook | new SKU, key issuance, e-mail |
| `website/app/lib/scan-engine-dispatch.ts`, `scan-worker.js` | pass `licensedModules` by tier |
| `website/app/lib/public-pr-comment.js`, `github-callback.js` | hold back licensed findings; upsell footer |
| Pricing page, CLAUDE.md PRICING, listing, `docs/MODULES.md`, capability register row 38 | the SKU on every surface in the same commit (Sync Rule) |

## 4. Alternatives rejected

- **Hosted-paid only, local free** (the MCP rule "free on your machine, paid on ours"): rejected by Craig for this module — the CI gate *is* the product, and the GitHub Action runs locally.
- **Obfuscating or compiling the engine**: rejected (§2.6); it would not stop anyone and would break the open-source trust the free tiers depend on.
- **A separate "licence file"**: rejected; one key family (`GATETEST_API_KEY`) already exists and is what the hosted MCP uses.

## 4a. Complimentary estate keys (Craig 2026-11-05)

An operator can issue a complimentary `gtns_` key for an estate product (first: Zoobicon) without Stripe. Admin only: `/admin` -> API Keys -> "Estate keys" (`POST /api/admin/estate-keys`, admin session, same-origin and step-up). The row lives in the same `no_slop_gate_subscriptions` table with `source = 'complimentary'`, so `/api/v1/license/verify` answers it exactly like a paid key (entitlement `no-slop`); revoking it makes it invalid. The key is shown once; only its hash is stored; every issue and revoke is written to the hash-chained admin audit trail. No tier or price is touched.

## 5. Rules rewritten in this PR

- CLAUDE.md PRICING gains the row **No-Slop Gate $49/mo** and the sentence "licensed modules run locally only with a paid key; without one they report not checked". The MCP tier's "free where it runs on your machine" stays true for MCP; it is no longer a general rule for every module.
- CLAUDE.md VERSION notes `noSlop` left `standard` (48 again) on 2026-11-04 for licensing, the same day it entered (dated, not rewritten).

## 6. Execution

- PR A (engine): resolver, runner hook, suites, docs, tests, corpus/CI entitlement via `owner`.
- PR B (website product): verify endpoint, SKU, store, checkout, webhook, e-mail, pricing card, dashboard line.
- PR C (hosted entitlement + free path): dispatcher tier → `licensedModules`; public-PR hold-back and footer.
- Craig's hands: none for Stripe (inline price_data); the pricing-page tagline if he wants one beyond the factual card.
