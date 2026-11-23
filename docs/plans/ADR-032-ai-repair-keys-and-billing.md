# ADR-032: How customers pay for and power AI repair: their own key first, a managed allowance with prepaid top-ups second, one provider

**Status:** PROPOSED, 2026-11-22. Design only: the PR that adds this file changes no code, test, rule, pricing table or owner document. Writing it needs no authorization. Almost every execution stage touches a Boss Rule item (pricing 3, Stripe 6, public copy 8, money and customer data 9, one new bootstrap secret on the box) and waits for Craig; the stages that do not are marked in section 9.
**Owner's position (Craig, 2026-11-22), designed around, not argued with:** bring-your-own-key is expected to be the biggest draw, above all for enterprise, who do not want another AI account or bill per tool; one AI provider only, Anthropic, with no multi-vendor mix, because when a repair goes wrong the customer could blame our tool while the cause was a weaker model, and he trusts no other provider; customers with no Anthropic account need a managed option where GateTest supplies the AI and charges for it, and he asked what percentage to add and what other companies do; reports and every surface must look elegant and enterprise-grade.
**Plan items:** none yet. The proposed list is section 9; the orchestrator adds items when `docs/plans/build-plan.json` is next edited.
**Builds on, and does not redesign:** ADR-030 (one model gateway and one redactor, open PR 9945; every stage here that calls a model goes through that gateway), ADR-007 (GateTest's own vault; the crypto here copies its envelope design), ADR-003 (migrations), ADR-016 (principals and permissions, open PRs 8573 to 8575; customer step-up depends on it), ADR-029 (not checked is never green), CLAUDE.md Usage Doctrine Meter 3 and the zero-trust invariants.
**Numbering:** 032. Measured 2026-11-22 after `git fetch merjax`: `merjax/main` holds up to 029; `merjax/docs/adr-model-gateway` carries `ADR-030-model-gateway-and-redactor.md` (PR 9945); `merjax/docs/adr-free-first-scan` carries `ADR-031-free-first-scan.md`; no remote ref carries a 032 under `docs/plans/`.
**Rules this ADR proposes to rewrite (not rewritten here, Craig's call):** the vendor-neutral public copy rule (section 7) and the CLAUDE.md sentence that calls Opus 4.8 "the Fable refusal fallback" (section 1, fact 9).

## Decision

1. **BYOK is the first-class path and carries no platform fee.** A customer who brings a key pays the tier price and nothing else to us. Their key lifts our USD cap; our token cap, time budget and safety screens stay.
2. **Two BYOK forms.** The per-request key (exists today, API-only) stays. An organisation-level stored key is added for teams and enterprise: encrypted at rest in the organisation's own scope, step-up to add or remove, validated on entry, never logged, never in telemetry, never in a prompt, with seven named states.
3. **Managed AI is a bundled allowance plus prepaid top-ups, never a post-paid percentage bill.** Each tier keeps the AI allowance it already includes. When the allowance runs out the customer can buy a fixed prepaid pack, priced at **provider list price plus 30 percent**, shown as a plain pack price. There is no overage invoice and no automatic reload unless the customer switches it on with a monthly limit.
4. **One provider.** Every AI repair runs on Anthropic's models: direct, or (a later stage) the same models through the customer's own Amazon Bedrock or Google Vertex AI account. The second-provider consensus leg that exists today (fact 11) is retired or rebuilt on two models from the one provider; that is an owner decision listed in section 12.
5. **A repair that cannot run says so.** Provider outage, model refusal, an exhausted key, an empty allowance: each ends in a named not-checked state on the scan page, the PR and the report. Nothing is silently skipped and nothing is shown as a pass.
6. **Every AI repair leaves a repair record** (model that served it, prompt hash, tokens, gates passed) on the fix PR and in the signed report.

## 1. What is true today (measured 2026-11-22 on `merjax/main` at `5d74d05e8`, read in a clean worktree)

| # | Fact | Evidence |
|---|---|---|
| 1 | **CLI and local MCP are BYOK always.** The fix and explain tools read `ANTHROPIC_API_KEY` from the user's environment and return a plain error when it is missing. `GATED_TOOLS` is an empty set, so every local tool is free. | `bin/gatetest-mcp.mjs:170`, `:1205-1207`, `:1244-1249`, `:1321-1326`; tool text "Spend rides your own ANTHROPIC_API_KEY" `:474`, `:534` |
| 2 | **The website fix route accepts a per-request key.** `anthropicApiKey` in the request body, shape-checked against `/^sk-ant-/` only (no liveness call), put on the request's budget tracker as `apiKeyOverride`, used as the `x-api-key` header in preference to the server key, and dropped when the request ends. The comment contract: never stored, logged or echoed. | `website/app/api/scan/fix/route.ts:1247-1253`, `:1352-1361`, `:1483`, `:761` |
| 3 | **No page sends that field.** A grep of `website/app`, `lib`, `src`, `bin`, `packages`, `vscode-extension` finds `anthropicApiKey` only in the route and in `website/app/lib/try-fix.js` (a server-side option). BYOK on the website is reachable only by calling the API directly. | `grep -rn anthropicApiKey` |
| 4 | **No stored customer key exists.** The vault under `website/app/lib/secrets/` is the operator's vault for GateTest's own secrets: AES-256-GCM, 12-byte IV, the secret name and key version bound into the authenticated data, a dedicated master key, admin step-up (password, authenticator code or recovery code, 15-minute cookie, attempts counted in Postgres). It has no tenant column. It already probes one provider key for liveness with `GET /v1/models` and three answers: alive, dead, cannot-tell. | `secrets/crypto.js:1-45`, `secrets/step-up.js:1-40`, `secrets/liveness.js:95-101` |
| 5 | **What BYOK lifts today.** `createTrackerForTier(tier, { byok: true })` sets `maxUsd` to `Infinity` and keeps the tier token cap. Spend is still counted and written to `usage_events` with `key_owner = 'byok'`. | `website/app/lib/budget-tracker.js:281-297`; `route.ts:2200-2226`; `usage-ledger.js:20`, `:69`, `:250` |
| 6 | **Per-scan caps on our key.** USD: Quick 1.50, Full 5, Scan+Fix 30, Forensic 60; unknown tier 12. Tokens: 250,000 / 750,000 / 1,500,000 / 3,500,000; unknown 300,000. Each has an env override. The tracker is in-process and per request; it aborts before the next call once a cap is crossed, so the overshoot is one call. | `budget-tracker.js:89-90`, `:238-250` |
| 7 | **Prices the tracker uses, per million tokens:** Sonnet 5 at 3 in / 15 out ("sticker, not the intro rate"), Fable 5 at 10 / 50, Opus 5 and Opus 4.8 at 5 / 25. An unknown model id is priced at the dearest known rate. The provider reference read today lists Sonnet 5 at 2 / 10 and Fable 5 at 10 / 50, so the tracker over-counts Sonnet by half, which stops a scan early and never late. | `budget-tracker.js:52-70`; provider table cached 2026-11-03 in the API reference used this session |
| 8 | **Models.** Paid fix tiers (`scan_fix`, `nuclear`, `forensic`) use `claude-fable-5`; everything else `claude-sonnet-5`. A user may choose from four allow-listed ids. `GATETEST_FIX_MODEL` flips the paid tiers off Fable with no code change. | `website/app/lib/engine-models.js:42-44`, `:55`, `:62-79`; twin `src/core/engine-models.js` |
| 9 | **There is no refusal fallback.** `FALLBACK_MODEL` (`claude-opus-4-8`) is "DECLARED, NOT WIRED". On a Fable refusal (HTTP 200, empty content) `validateFixOutput` rejects the output and that one finding falls to the advisory section: skipped, not retried. Wiring a retry "is Craig's call" because it spends a second call. CLAUDE.md VERSION still says "Opus 4.8 as the Fable refusal fallback"; that sentence does not match the code. | `engine-models.js:14-29` (KI #78); `route.ts:835-842`, `:1018-1021` |
| 10 | **Fable needs 30-day retention.** The code comment records that Fable is unavailable under zero data retention and that our organisation was confirmed on 30-day retention on 2026-07-07. The provider reference adds that a zero-retention organisation gets `400 invalid_request_error`. Nothing in the route detects that case for a customer's key. | `engine-models.js:34-38` |
| 11 | **A second provider is in the code today.** The Forensic "consensus" option runs the fix on our provider and on GPT-4o in parallel when `OPENAI_API_KEY` is set (Craig-authorized 2026-06-02). ADR-030 counts it as one of 26 direct call sites. It conflicts with the 2026-11-22 one-provider position. | `route.ts:1254-1260`; ADR-030 section 1.1 (`website/app/lib/openai-client.ts:28`) |
| 12 | **The daily ceiling on automatic server-key spend is off.** `GATETEST_DAILY_API_BUDGET_USD` unset means no ceiling. The paid fix route is deliberately outside that guard and relies on fact 6. | `website/app/lib/server-spend-guard.js:16-18`, `:81-89` |
| 13 | **Continuous has a monthly AI allowance.** `continuous_ai_ledger` (`subscription_id`, `month`, `spent_usd`, `ai_scans`), default 10 USD a month from `CONTINUOUS_AI_BUDGET_USD`, shared across the organisation. There is no top-up: at the allowance AI review stops. | `website/app/lib/continuous-subscription-store.js:20-48`, `:229-241`; `website/migrations/schema/0001_baseline.sql:201-209` |
| 14 | **What a fix costs us in practice: not measured.** The repo holds caps and estimates, no measured distribution. The estimates are in comments: "Scan+Fix 199 → 30 cap (~85%)", Continuous "typical ≈ 2-5, worst 12-15". The real numbers are in production `usage_events` (`surface = 'hosted-fix'`, `usd_estimated`, `key_owner`), which this session did not query. Stage 0 measures them before any price is published. | `budget-tracker.js:222-226`; `continuous-subscription-store.js:28-32` |
| 15 | **The fix PR carries no repair record.** `pr-composer.js` has no model, token or prompt field. The budget summary block does print spend, and on a BYOK run it prints the words "on your own Anthropic key", which names the vendor in customer-facing output; that file is outside the vendor-neutral guard's scope list. | `grep -n -i "model\|tokens\|prompt" website/app/lib/pr-composer.js` (no hits); `website/app/lib/budget-summary.js:186` |
| 16 | **The vendor-neutral guard already admits key plumbing everywhere:** `ANTHROPIC_API_KEY`, `console.anthropic.com`, `api.anthropic.com` and `sk-ant-` are removed before the forbidden-word check on every surface, the website included. The bare words (the vendor, the model families) fail on any scoped file. | `tests/helpers/vendor-names.js:12-23`; `tests/public-copy-vendor-neutral.test.js:1-52`, `:126-166` |
| 17 | **The transport takes a base URL but one auth shape.** `ANTHROPIC_BASE_URL` can point at a gateway; headers are the direct API's `x-api-key`. There is no Bedrock or Vertex code. | `website/app/lib/anthropic-config.js:16`, `:42-105`; `grep -rli "bedrock\|vertex"` returns only that file's comments |

Not verified this session: production values of any env var; the live Stripe account's country and fee schedule; whether any customer has ever used the per-request key (the ledger would say).

## 2. Market research (every figure read 2026-11-22; anything not confirmed on a vendor's own page is marked unverified)

| Company | BYOK | Managed AI price | Markup over provider list | Source |
|---|---|---|---|---|
| Cursor | Yes, not on the lowest plan. Providers not listed on the page (unverified). | Plans with included usage, then prepaid credit. The page fetched lists Plus 8, Premium 30, Super 100, Ultra 200 USD a month; several third-party guides list Pro 20, Pro+ 60, Ultra 200. Plan names and prices are **unverified** because the two disagree. | Third-party models "at the model's API list price". Teams and Enterprise add a "Cursor Token Rate of $0.25 per million tokens", which also applies to BYOK usage. | https://cursor.com/docs/models-and-pricing |
| GitHub Copilot | Yes for organisations and enterprises: Anthropic, AWS Bedrock, Google AI Studio, Microsoft Foundry, OpenAI, OpenAI-compatible, xAI. "Usage through BYOK is billed directly by your chosen provider and does not count against GitHub Copilot request quotas." (read through search summaries of the two pages, not fetched whole) | Since 2026-06-01, AI Credits: "1 AI credit = $0.01 USD". Pro 10 USD with 15 USD of credits, Pro+ 39 with 70, Max 100 with 200; more credits at 0.01 each with a budget. Legacy annual plans: 0.04 USD per extra premium request. Business 19 and Enterprise 39 per user are from third parties (unverified). | Not stated. Whether a credit buys tokens at list price is **unverified**. | https://github.com/features/copilot/plans ; https://docs.github.com/en/copilot/concepts/billing/copilot-requests ; https://docs.github.com/en/copilot/how-tos/administer-copilot/manage-for-enterprise/enable-custom-models ; https://github.blog/changelog/2025-11-20-enterprise-bring-your-own-key-byok-for-github-copilot-is-now-in-public-preview/ |
| Sourcegraph Amp | Yes on every tier; Teams adds shared BYOK. | Prepaid credits, no subscription needed. "Purchased credits expire twelve months after purchase." | "For individuals and non-enterprise workspaces, Amp does not add a markup to providers' API prices." Enterprise is custom; a third-party review reports pass-through plus 50 percent (**unverified**). | https://ampcode.com/docs/pricing |
| Sourcegraph Cody | Not confirmed. | Enterprise only, reported from 16,000 USD a year with pooled credits (third-party trackers; **unverified** on Sourcegraph's own page). | Not public. | https://usagepricing.com/blueprint/sourcegraph-cody (third party) |
| Zed | Yes, free, including on the 0 USD plan: Anthropic, Amazon Bedrock, Google AI, OpenAI and others. | Pro 10 USD a month with "$5 of tokens included"; Business 30 per seat; spending cap. | "Zed Pro bills at API list price +10% for hosted usage." | https://zed.dev/pricing |
| Windsurf (pricing now at devin.ai) | Not stated on the page (**unverified**; an older third-party article says individual plans could bring a key for some models). | Pro 20, Max 200, Teams 80 USD a month; allowances refresh daily and weekly. | Extra usage "is consumed at API pricing"; no markup stated. | https://devin.ai/pricing |
| Cline | Yes. | Extension free; enterprise custom. | "Purchase and Model Inference at Cost or BYOK." The words "no markup" do not appear. | https://cline.bot/pricing |
| Roo Code | Yes. | `roocode.com/pricing` now redirects to `roomote.dev`: free to self-host, "You pay your hosting, sandbox, and inference providers directly". A search summary of the earlier Roo Code Cloud page said no markup and a 99 USD a month team plan (**unverified**, page gone). | None stated. | https://roomote.dev/ |
| OpenRouter | Yes. No fee up to "$25,000 per month" of list-price usage, then "5% of what the same model and provider would normally cost". | Prepaid credits. | "We pass through the pricing of the underlying model providers without any markup." The charge is on the purchase: "5.5% ($0.80 minimum) fee when you purchase credits". Unused credits refundable within 24 hours, "the platform fees are non-refundable"; credits may expire after a year. | https://openrouter.ai/docs/faq |
| Vercel AI Gateway | Yes, paid tier. "With BYOK, AI Gateway adds no markup to inference." A failed BYOK request falls back to Vercel's keys and is charged to credits by default; with fallback off the fee is "$0.20 per 1,000 requests". Budgets exclude BYOK spend. | Prepaid credits, optional auto top-up. | "AI Gateway charges no markup and no platform fee on tokens." The customer pays payment processing fees. | https://vercel.com/docs/ai-gateway/pricing |
| Snyk | None found (**unverified**). | Team "starting at $25/month" for up to 10 developers; Enterprise priced in credits, "1 credit = $1". Whether AI fix is included, and any limit, is not on the plans page (**unverified**). | Not applicable: no token pricing. | https://snyk.io/plans/ |
| SonarQube | Server (Enterprise, Data Center): the customer's own Azure OpenAI endpoint and key, or a self-hosted model, which is "not subject to Sonar's limits". Cloud: not stated. | AI CodeFix is included in "SonarQube Cloud Team and Enterprise plans" with a monthly allocation whose size is not published. No separate price. | Not applicable. | https://docs.sonarsource.com/sonarqube-cloud/ai-capabilities/ai-codefix ; https://docs.sonarsource.com/sonarqube-server/2026.4/instance-administration/ai-features/enable-ai-codefix |
| Semgrep | Yes, but it does not remove the charge: "your provider bills you directly for model usage" and AI analysis and Autofix still use the standard credits. | Credits per contributor per month: Team 20, Enterprise 50. Autofix costs 20 credits a finding. More credits "in increments of 10,000"; price not published. At zero, Autofix stops. Seat price "starting at $30 / month per contributor" is from a search summary of the pricing page (**unverified**). | Not applicable: opaque credits. | https://docs.semgrep.dev/usage-and-billing/overview |
| CodeRabbit | Not mentioned. Enterprise offers self-hosting. | Per seat a month: Essentials 30 (24 annual), Team 60 (48), Advanced 90 (72). Past the included reviews: "$0.25 per reviewed file"; agent "$0.40 per agent minute"; admin spending cap. | Not applicable. | https://www.coderabbit.ai/pricing |
| Qodo | Enterprise only: "BYOK (bring your own LLM keys)". | Pro Team 30 USD for 2,000 pooled credits, "$0.015/credit", monthly, no commitment. | Not applicable: opaque credits. | https://www.qodo.ai/pricing/ |

### Patterns

1. **Developer tools sell tokens at or near list price.** Seen: 0 percent (Amp below enterprise, Vercel, Cline "at cost", Cursor individual plans), 5.5 percent charged once on the credit purchase (OpenRouter), 10 percent (Zed), a flat 0.25 USD per million tokens (Cursor teams, which is 2.5 percent of a 10 USD input token and 0.5 percent of a 50 USD output token). The only figure above that is a third-party report of 50 percent for Amp enterprise, unverified. **The range actually confirmed on vendor pages is 0 to 10 percent.**
2. **They can afford that because the customer pays for every token, failed attempts included,** and the seat or plan fee is the real revenue.
3. **Security and review tools do not sell tokens at all.** Snyk, Sonar, Semgrep, CodeRabbit and Qodo bundle AI into the seat price with an allowance, in opaque credits, and stop or charge per unit at the limit. None publishes a markup.
4. **Prepaid is the norm for usage beyond the plan** (Amp, OpenRouter, Vercel, Cursor, Copilot budgets). Spending caps are standard. Credits commonly expire at twelve months.
5. **BYOK is usually free of platform fees** (Zed, Copilot, Vercel by default, OpenRouter below 25,000 USD a month). The exceptions charge for the platform's own work on each request (Cursor teams, Semgrep).
6. **Enterprise buyers are offered their cloud account as the route** (Copilot and Zed both list Amazon Bedrock).

## 3. BYOK design

### 3.1 The three forms

| Form | Who | Where the key lives | Status |
|---|---|---|---|
| Environment key | CLI, local MCP, the Action in the customer's CI | The customer's machine or CI secret | Exists (fact 1). No change. |
| Per-request key | An API caller of the hosted fix route; a new field on the fix screen | Request memory only | Exists as an API field (facts 2, 3). Stage 2 gives it a screen and a liveness check. |
| Organisation key | Teams and enterprise on hosted scans, Continuous, the hosted MCP endpoint | Our database, encrypted, in the organisation's scope | New. Stages 3 and 4. |

### 3.2 The organisation key store

- **Table** `org_provider_keys` (migration under ADR-003): `org_key` (the same organisation identity Continuous uses: host and owner), `provider` (one value today), `route` (`direct`; later `bedrock`, `vertex`), `ciphertext`, `iv`, `tag`, `key_version`, `fingerprint` (last four characters plus a one-way hash, for display and duplicate detection), `state`, `state_checked_at`, `restrictions` (JSON: models the key cannot use), `created_by`, `created_at`, `revoked_at`. One active row per organisation and route. Every query takes `org_key` as a bound parameter; a test greps for a query on this table without it (the tenant-scoping invariant).
- **Crypto.** The envelope in `secrets/crypto.js`, reused as a function, not copied: AES-256-GCM, fresh IV per write, and authenticated data binding the organisation, the provider and the key version, so a ciphertext moved to another organisation's row fails to decrypt. **A separate master key**, `GATETEST_TENANT_KEYS_MASTER_KEY`, so that reading the operator vault never yields customers' keys and the two rotate independently. It joins the bootstrap set in the box env file and `secrets/reserved.js` (Craig's hands, keyboard to file, never through chat).
- **No reveal.** The operator vault can reveal a secret to an admin after step-up. This store has no reveal path at all, for the customer or for us: a key is written, used server-side, replaced or deleted. The admin console shows state and fingerprint only.
- **Add, replace, remove need step-up.** The customer re-proves a factor within 15 minutes, bound to their session, with attempts counted in Postgres, as `secrets/step-up.js` does for admins. The customer principal and its factors come from ADR-016 (in flight); until those merge, Stage 3 ships behind a flag for organisations whose owner signs in through the git host and re-authorizes there. Every add, replace, remove and failed attempt is written to the audit log and e-mailed to the organisation's owner.
- **Use.** A worker that runs a scan for the organisation decrypts the key into memory for that run, hands it to the ADR-030 gateway as a customer-key call (never metered against our ledger, per ADR-030 decision 5), and drops it. The key never enters `scan_queue` rows, job payloads, logs, Sentry events, telemetry, prompts, PR bodies or reports. The gateway's redactor already treats the `sk-ant-` shape as a secret; a planted-key test proves each sink (section 8).
- **Precedence** when more than one is present: per-request key, then organisation key, then managed allowance. The run's record says which paid.

### 3.3 Validation and states

On entry, and again whenever a call fails, the key is checked with the cheapest calls that answer the question: `GET /v1/models` (free; proves the key is accepted and lists the models it can use), then one request with `max_tokens: 1` on the cheapest model (a fraction of a cent on the customer's account, shown on the screen before they confirm; proves the account can actually spend).

| State | How we know | What the customer sees | What happens to a run |
|---|---|---|---|
| Valid | Both checks pass | "Connected. Last checked <time>." | AI repair runs on their key |
| Valid, restricted | Key works but a model answers 400 or 404 (for example a zero-retention organisation asking for the deepest model) | "Connected. The deepest repair model is not available on this account; repairs use the next model." | Runs on the best allowed model; the repair record names it |
| Invalid | 401 on first entry | "This key was not accepted. Check it was copied whole." | Key is not saved |
| Revoked | 401 on a key that was valid before | "This key stopped being accepted on <date>. Replace it." Owner is e-mailed once | AI repair is **not checked: key revoked**; nothing falls back to our key |
| Out of credit | 402 `billing_error`, or a 429 that names a spend cap | "Your AI account has no credit or reached its spend limit." Owner is e-mailed once | Not checked: provider account out of credit |
| Rate-limited | 429 with a retry time | "Your AI account is rate-limited; we retried and stopped." | Bounded retries inside the time budget, then not checked for the findings left |
| Cannot tell | Timeout, 5xx, 529 | "We could not reach the AI provider to check this key. Checked again at the next scan." | State unchanged; run proceeds and reports what it gets |

**We never fall back from a customer's key to our own without their written choice.** Vercel does that by default and bills the customer's credits; for us it would send their code under our account and retention terms, which they did not agree to. An organisation that has both a key and a managed balance may switch on "use my managed allowance when my key cannot be used"; default off.

### 3.4 What BYOK lifts and what stays

| Control | Our key | Customer's key |
|---|---|---|
| Per-scan USD cap (fact 6) | Enforced | Lifted (their money). An optional per-scan and per-month limit they set themselves is offered on the key screen and enforced by the same tracker. |
| Per-scan token cap | Enforced | **Stays.** It is the runaway guard against a hostile repository or a retry loop. Enterprise may raise it by contract. |
| Time budget, invocation limit | Enforced | Stay |
| Prompt-injection wrapping, output screening, fix validation, tests, re-scan | Enforced | Stay. The quality bar does not depend on who pays. |
| Model allow-list | Enforced | Stays. One provider, four allowed ids; a customer cannot point us at another vendor or an arbitrary endpoint. |
| Usage ledger | Row with `key_owner = 'gatetest'` | Row with `key_owner = 'byok'`, so the customer sees one usage view whoever paid |

### 3.5 Advice we give the customer on the key screen and in the security page

Create a dedicated workspace for GateTest in the provider console; create the key inside that workspace so it cannot touch other workloads; set a monthly spend limit on the workspace; name the key so it is recognisable in their audit log; rotate on staff changes; remove it here before deleting it there so runs stop cleanly. If their organisation uses zero data retention, the deepest model is not available to them and repairs run on the next one (fact 10).

### 3.6 Platform fee on BYOK

**None.** The tier price pays for the engine, the verification gates, the PR and the report. Reasons: the confirmed market is free BYOK (pattern 5); a fee on the customer's own spend would need us to meter and bill their tokens, which recreates the bill-shock problem BYOK exists to avoid; and it is the draw Craig named. Whether a BYOK run should cost less than the same tier on our key is question 3 in section 13; the recommendation is no discount, since the included allowance is a cap and not a cost we always incur.

### 3.7 Later stage: the same models through the customer's cloud account

Many enterprises buy these models through Amazon Bedrock or Google Vertex AI under an existing cloud commitment. It stays one provider's models; only the route changes. What it takes:

1. **ADR-030's gateway first.** With 26 direct call sites a second route is not safe to add. After it, a route is one adapter behind one interface.
2. **Two adapters.** Bedrock: its Messages endpoint, AWS request signing, model ids with an `anthropic.` prefix, a required region. Vertex: Google credentials, a project and region, bare model ids. Neither accepts our `x-api-key` header or the `GET /v1/models` probe, so validation there is the one-token request only.
3. **Credentials that are not long-lived keys.** Bedrock: the customer creates an IAM role that trusts our AWS principal with an external id we issue, limited to invoking the listed models; we store the role ARN and region, not a secret, and assume the role per run. Vertex: workload identity federation to a service account limited to prediction. Both need GateTest to hold a cloud identity of its own (a new account with each cloud: Boss Rule 7).
4. **Dependencies.** Request signing and token exchange can be written against Node's `crypto` and `fetch` with no new package, at the cost of owning that code; the vendors' SDKs would be a Boss Rule 2 ask. The ADR for that stage decides.
5. **Behaviour differences to design around.** Server-side refusal fallback is not available on either route, so the retry in 5.1 runs client-side there. Feature and model availability lags the direct API; which of our four allowed models each route offers in which region was **not verified** this session. Prices are set by the cloud vendor, so the tracker needs a per-route price table (observability only, since the customer pays).
6. **Sales motion.** This is an Enterprise (contact) feature, built when a named customer needs it, not before.

## 4. Managed AI for customers without a key

### 4.1 Shape

| Part | What it is |
|---|---|
| Included allowance | What exists: each tier's per-scan AI cap (Quick 1.50, Full 5, Scan+Fix 30, Forensic 60 USD of provider cost) and Continuous's 10 USD a month. No change to amounts. They are shown to the customer for the first time as "AI allowance", used and remaining. |
| Prepaid top-up | New. Fixed packs bought through Stripe Checkout, credited to the organisation's balance, spent only after the included allowance is used. One-time payment, the same inline `price_data` pattern the tiers use. |
| At zero | AI repair stops for the findings left and reports **not checked: AI allowance used**, with the count of findings not attempted and one button to top up and resume. Deterministic scanning is never affected. |
| Auto top-up | Off by default. If switched on: one pack, at a balance threshold, with a customer-set monthly limit, an e-mail on every charge, and step-up to enable. |
| Expiry | Twelve months after purchase (the same as Amp and OpenRouter), with e-mails at 60 and 14 days. |
| Refunds | Unused balance from a pack is refundable on request within 30 days of purchase. A run that delivered no fix is credited back automatically (4.3). Both keep a paying customer from having a reason to dispute a charge. |

### 4.2 Percentage bill against allowance-plus-prepaid

| | Percentage over provider cost, billed after use | Bundled allowance plus prepaid packs (recommended) |
|---|---|---|
| Can the customer be surprised by the amount? | Yes. A large repository or a retry storm becomes an invoice. | No. The most they can spend is what they already paid. |
| Refund and chargeback exposure | High: the dispute is about an amount they never approved. A lost dispute also costs a fee (NZ$25 on the NZ schedule read today). | Low: the amount was chosen and paid up front; the only question is unused balance, which we refund. |
| Our exposure to a customer who does not pay | Real: we have already paid the provider. | None: provider spend never exceeds collected money. |
| Billing machinery | Metered Stripe billing, invoices, dunning, tax on variable amounts. | One Checkout session per pack and an append-only ledger. |
| Matches what is live | No | Yes: every tier is charged up front today (CLAUDE.md Quality Bar 5, Craig 2026-05-18). |
| Reads as enterprise-grade | A variable AI line item is what enterprise buyers ask to avoid | A fixed allowance with a visible meter and a cap |
| Weakness | None that matters here | Breakage looks unfriendly if balances expire silently, hence the warnings and the refund window |

Post-paid percentage billing is rejected for self-serve. It remains available by contract for an Enterprise customer on invoice terms who asks for it.

### 4.3 The number: provider list price plus 30 percent, shown as a pack price

| Pack | Customer pays | AI usage credited (at provider list price) |
|---|---|---|
| Small | 26 USD | 20 USD |
| Standard | 65 USD | 50 USD |
| Large | 130 USD | 100 USD |

The customer never sees a percentage or a token price; they see a pack, a balance in dollars and what each run used. Usage is counted at provider list price from one price table (which Stage 0 corrects, fact 7), for every call a run makes, attempts that failed validation included. That is how the tier caps already count and how every vendor in section 2 counts. Two things keep that from producing a dispute: **a run that ends with no fix delivered is credited back in full, automatically, with a ledger line saying so**; and the estimate shown before a run starts ("up to about 12 USD of your 50 USD balance") is the cap the run is held to.

### 4.4 Unit economics

Per 100 USD of provider cost billed to the customer. Assumptions, each to be replaced by a measured value in Stage 0: card processing at 3.5 percent plus NZ$0.30 (the NZ schedule's international-card rate read today at https://stripe.com/nz/pricing; domestic is 2.65 percent; a further 2 percent applies if currency conversion is needed; which applies to GateTest's account is **unverified**), taken as 3.8 percent of revenue on a 65 USD pack; support at 3 percent of revenue (estimate); no-fix credit-backs at 5 percent of provider spend (estimate); a pessimistic case in which we absorb all failed-attempt spend at 15 percent (estimate). Breakage and the cost of our own engineers are left out.

| Markup | Revenue | Provider cost | Processing 3.8% | Support 3% | **A: attempts billed** | **B: A plus no-fix credit-back (recommended policy)** | **C: we absorb every failed attempt** |
|---|---|---|---|---|---|---|---|
| 10% | 110.00 | 100.00 | 4.18 | 3.30 | +2.52 (2.3%) | −2.48 (−2.3%) | −12.48 (−11.3%) |
| 20% | 120.00 | 100.00 | 4.56 | 3.60 | +11.84 (9.9%) | +6.84 (5.7%) | −3.16 (−2.6%) |
| **30%** | 130.00 | 100.00 | 4.94 | 3.90 | +21.16 (16.3%) | **+16.16 (12.4%)** | +6.16 (4.7%) |
| 50% | 150.00 | 100.00 | 5.70 | 4.50 | +39.80 (26.5%) | +34.80 (23.2%) | +24.80 (16.5%) |

If currency conversion applies, subtract a further 2 percent of revenue from every cell (2.20, 2.40, 2.60, 3.00).

Reading it: 10 percent, the top of the confirmed market, loses money as soon as we credit back anything, because those vendors do not carry our outcome promise. 20 percent works only while failures stay low. **30 percent is the lowest figure that stays positive in all three cases**, and at the recommended policy it leaves about 12 percent, which is a cost-recovery margin, not a profit centre. 50 percent is defensible on margin but is five times the highest confirmed market figure and would be the first thing a comparison article quotes. The product's margin is in the tier price (the worst-case AI cost of a Scan+Fix is 30 of 199 USD); the top-up only has to never lose money and never start an argument.

### 4.5 Ledger

`ai_credit_ledger`, append-only, in the organisation's scope: `org_key`, `delta_micros`, `kind` (`purchase`, `usage`, `credit_back`, `refund`, `expiry`, `grant`), `scan_id`, `stripe_event_id`, `idempotency_key` (unique), `created_at`. Balance is the sum; no mutable balance column. A purchase row is written only by the verified `checkout.session.completed` webhook through the existing Stripe event ledger, so a replayed event cannot credit twice. Before a run the worker reserves the run's cap in one transaction that locks the organisation's balance (two concurrent scans cannot both spend the last dollar); after the run it settles to actual usage. All of this is Postgres, no in-memory state (Forbidden 2). The tracker's per-request USD cap becomes `min(tier cap remaining + reserved balance, hard ceiling)`.

## 5. One provider: the consequences, stated plainly

### 5.1 Refusal

Today a refusal by the deepest model skips that one fix (fact 9). Target: the gateway retries that one finding once on `FALLBACK_MODEL`, the same provider's previous deep model, using the provider's server-side fallback parameter where the model supports it and a client-side retry elsewhere. On a customer's key the retry is on by default and can be switched off. On our key it adds at most one extra call per refused finding inside the same cap; it needs Craig's yes because the code comment reserved that decision for him. If the fallback also declines, the finding is reported **not repaired: the AI declined this change**, stays in the report as an open finding with its manual guidance, and is never counted as fixed. The repair record shows which model served each fix. The CLAUDE.md sentence is corrected in the PR that wires this, to whatever is then true.

### 5.2 Outage or overload

There is no second vendor to route to, by decision. Behaviour: bounded retries with backoff inside the scan's time budget; then every finding not yet attempted is **not checked: AI repair was not available** with the time and the provider's status; the deterministic scan result, the gate verdict and the report are delivered as normal; the scan page offers "run AI repair again" at no charge for 7 days, and a managed-allowance run that delivered nothing is credited back (4.3). A paid Scan+Fix or Forensic whose repair stage could not run is the case Craig's refund bar is about: the free re-run is automatic and the customer is told so on the page and by e-mail, in the same wording ADR-029 uses for an incomplete paid scan. `/api/platform-status` and the status page show the AI provider's reachability as its own line (the admin health probe already measures it).

### 5.3 Zero data retention

A customer organisation on zero data retention cannot use the deepest model. Their key lands in the state "valid, restricted" (3.3) on first use, repairs run on the next allowed model, and the report says which. Our own account must stay on 30-day retention for the paid tiers to keep that model; if that ever changes, `GATETEST_FIX_MODEL` moves the tiers and the pricing page's depth claim moves in the same commit (Sync Rule). The privacy page states the retention that applies on each route: on our key, the provider's standard terms under our account; on the customer's key, whatever their own account is set to.

### 5.4 One vendor's price or terms change

Accepted risk of the decision. Mitigations inside it: one price table checked against the provider's published prices by a scheduled job that reports drift (not a silent edit); allowances denominated in dollars of usage, so a price cut gives the customer more repairs and a rise gives fewer, visibly; and the Bedrock and Vertex routes as a second way to reach the same models.

## 6. Accountability: the repair record

For every AI-generated change, written once by the gateway and stored with the scan:

| Field | Source |
|---|---|
| Finding id, rule id, file | The stored scan |
| Model requested; model that served (`response.model`); whether a fallback ran | Gateway |
| Route and key owner (`managed`, `byok-request`, `byok-org`; later `bedrock`, `vertex`) | Gateway |
| Provider request id | Response header; lets a BYOK customer find the call in their own console |
| Prompt template id and version; SHA-256 of the rendered prompt | Gateway. The hash, never the prompt: the prompt contains their code. |
| Input and output tokens; cost at list price | Provider `usage` |
| Gates and results: output validation, syntax check, tests run and passed, re-scan of the changed file, pair-review verdict where the tier has one | Fix pipeline |
| Engine version, timestamps | Runtime |

Where it appears: a **Repair record** table at the foot of the fix PR (one row per changed file, collapsed by default); the same data under `repairs[]` in the JSON report, inside the signed envelope, so `gatetest verify-report` proves it was not edited afterwards; a "How this fix was produced" panel on the scan page. When a customer says the tool broke their repository, support can answer from evidence: which model produced the change, that it was the deepest tier or why not, which tests it passed before the PR was opened, and that a person merged it. The record also marks plainly that the PR is a proposal: GateTest never merges it.

Model ids in that table name the vendor's models, which the copy rule forbids today. Section 7 covers it.

## 7. The copy conflict and the smallest rule change

**The conflict.** CLAUDE.md: "never name an AI vendor or model in anything a customer can read", enforced by `tests/public-copy-vendor-neutral.test.js`. But a key field must say whose key to paste, and a repair record must say which model ran.

**What already passes.** `sk-ant-`, `console.anthropic.com` and the env var name are allowed everywhere (fact 16). A field labelled "AI provider API key" with the placeholder `sk-ant-…` and a link to `console.anthropic.com` is legal today. It is also evasive: an enterprise security reviewer should not have to decode a hostname to learn where their code goes.

**Proposed rule, one sentence replacing the current one:** *Marketing and product copy stay vendor-neutral; the AI provider and its model ids are named only where the customer needs the fact to act or to audit: the key-entry screen and its help text, the security and data-handling documentation, the repair record on the fix PR and in the signed report, and (as today) the legal pages.*

Files that would change (none changed in this PR):

| File | Change |
|---|---|
| `CLAUDE.md` (VERSION, "Hybrid AI layer", last sentence) | The sentence above |
| `tests/public-copy-vendor-neutral.test.js` | Header gains the two new allowed cases with their reasons; `FILE_ALLOW` gains exact entries for the new key-entry component and help page; the repair-record renderer is admitted for model id tokens only, the way `MODEL_VALUE_TOKENS` admits `--model` values; a new assertion that the provider's name appears in exactly the listed files and nowhere else under `website/app` (a ratchet, so the exception cannot spread) |
| `tests/helpers/vendor-names.js` | No change to `FORBIDDEN`; a named export for the model id pattern the repair record may print |
| `tests/onboarding-copy-guard.test.js` | Only if the key screen is reachable from onboarding: the same file-level entry |
| `website/app/lib/budget-summary.js:186` | Already prints the vendor's name on a BYOK run (fact 15). Either it moves inside the repair record block under the new rule or it is reworded; today it is an unguarded leak and is fixed whichever way Craig decides |
| New: key settings page and component, `/docs` help page, `/security` data-handling section | The only website files allowed to name the provider |
| `website/app/legal/_facts.js` | Sub-processor entry already names the provider; gains the sentence that on a customer's key the customer's own account terms apply |

If Craig prefers no change at all, the fallback is the legal-today wording above plus a repair record that prints the depth names (`standard`, `deep`) with the model id available only inside the signed JSON. It works; it is less candid.

## 8. Customer-visible states, surfaces, Stripe, tests

### 8.1 Every state a customer can see

Key: not connected; checking; valid; valid, restricted; invalid; revoked; out of credit; rate-limited; cannot tell (3.3). Managed balance: allowance available; allowance low (under 20 percent); allowance used with top-up offered; payment pending (a delayed payment method); payment failed; balance expiring soon; balance expired; auto top-up on with its limit; auto top-up stopped at the monthly limit. Per run: repair running with a live meter; repaired and verified; repaired, tests not available in this repository (said, not hidden); not repaired, the AI declined; not checked, provider unavailable, re-run offered; not checked, allowance used; not checked, key problem (with which); stopped at the token cap with the count of findings left. Each has designed copy, an empty state and a next action. None is a spinner without a timeout, and none is green unless the fix passed its gates (ADR-029).

Design bar: the key and balance screens follow `DESIGN.md`; the balance is one meter and one number, not a table of tokens; the repair record is a quiet collapsed table; the report's AI page reads like an audit exhibit. Reviewed against the enterprise-grade bar before any stage ships.

### 8.2 Sync Rule surfaces

| Surface | Change |
|---|---|
| Engine (`src/`, `bin/`) | Repair record in the JSON report schema and signature; `--doctor` check that a stored or environment key is valid (customer-facing prerequisite, `src/core/doctor.js`); no module count change |
| Website | Pricing page (allowance per tier, top-up packs, "bring your own key at no extra charge"), checkout tier descriptions, key settings page, balance page, scan page states, `/docs` and `/security`, legal facts. Counts and prices imported from one data file, not typed |
| Marketplace listing | The BYOK and allowance sentences. `integrations/marketplace/listing.md` sits under `integrations/`, which needs Craig's authorization before it is touched |
| Marketplace App config | No new GitHub permission, event or URL. `src/core/github-app-permissions.js` unchanged |

### 8.3 Stripe impact (Boss Rules 3 and 6)

Three one-time products for the packs through the existing Checkout path with inline `price_data` and metadata `{ kind: 'ai_topup', org_key, pack }`; the purchase is credited only on the verified webhook; the delayed-payment events already on the blocking list (`stripe-live-delayed-payment-events`) are a prerequisite, or packs are limited to cards; refunds of unused balance go through the dashboard and a `refund` ledger row written by the `charge.refunded` webhook; a dispute freezes the organisation's managed balance until resolved. Auto top-up needs a saved payment method (a setup intent) and is the last stage for that reason. No change to tier prices, subscription products or the webhook URL. Tax treatment of prepaid credit in New Zealand is **unverified** and is a question for Craig's accountant before launch.

### 8.4 Tests to add

1. `tests/org-provider-key-store.test.js`: round trip; a ciphertext moved to another organisation fails; wrong master key throws; no function returns plaintext to a caller outside the gateway; every query binds `org_key`.
2. `tests/org-provider-key-states.test.js`: each provider answer (200, 400 on the deep model, 401 first time, 401 after valid, 402, 429 with and without a spend-cap body, 529, timeout) maps to exactly one state, with a control pair for each.
3. `tests/byok-never-leaks.test.js`: a planted key run through a full fix with every sink captured (logs, Sentry payload, telemetry record, usage row, queue row, PR body, JSON report, error responses); the key and its fingerprint's source bytes appear in none.
4. `tests/byok-no-silent-fallback.test.js`: a revoked customer key never results in a call on the server key unless the organisation's switch is on.
5. `tests/ai-credit-ledger.test.js` and a heavy Postgres twin: replayed Stripe event credits once; two concurrent reservations cannot overdraw; credit-back on a no-fix run; expiry; refund.
6. `tests/managed-allowance-states.test.js`: zero balance yields not checked with the count left, never a pass and never an error status.
7. `tests/repair-record.test.js`: every committed fix has a record; the record is inside the signed envelope; editing one field breaks `verify-report`; the prompt text itself is absent.
8. `tests/refusal-fallback.test.js`: refusal retries once on the fallback model; a double refusal is "not repaired", never "fixed"; the retry respects the cap.
9. `tests/price-table-one-home.test.js`: the engine and website price tables are equal (exists as the twin test) and equal to the checked-in provider price snapshot with its date.
10. The vendor-neutral ratchet in section 7, once the rule is decided.
11. Website E2E: add a key, see each state, remove it; buy a pack with a test card (4242…), run, see the meter move, hit zero, top up, resume.

## 9. Staged execution (each stage its own PR; nothing here is executed by this ADR)

| Stage | What | Retires | Needs Craig |
|---|---|---|---|
| 0 | Measure: query `usage_events` for hosted-fix cost per tier (median, p90, share of runs at the cap, share with no fix delivered, BYOK count). Correct the Sonnet price in both tracker twins against a dated provider snapshot. Record results in this ADR. | The estimates in section 4.4 | No (read-only query on the box is an ops call; the price correction is routine) |
| 1 | Repair record on the PR and in the signed report, printing depth names until the copy rule is decided. Fix the vendor name in `budget-summary.js`. | The unguarded leak (fact 15) | Only for the copy rule (question 6) |
| 2 | Per-request key: a field on the fix screen, liveness check before the run, the state table, the customer-set spend limit. | Shape-check-only validation (fact 2) | Copy (Boss Rule 8) |
| 3 | Organisation key store, migration, step-up, audit, e-mails; hosted scans and Continuous use it. Behind a flag until ADR-016's principals merge. | Nothing; additive | The new master key on the box; go for storing customer credentials (Boss Rule 9) |
| 4 | Hosted MCP endpoint and the Action read the organisation key; `--doctor` check. | Per-surface key handling | No |
| 5 | Allowance made visible: tier allowance and Continuous allowance shown as a meter everywhere; not-checked states for an exhausted allowance. No new money. | Silent stop at the cap | Copy |
| 6 | Prepaid packs: ledger, reservation, Checkout, webhook, credit-back, refund path, expiry e-mails. | The dead end at the cap | Pricing, Stripe, public copy (Boss Rules 3, 6, 8) |
| 7 | Refusal fallback wired in the gateway; CLAUDE.md sentence corrected. | Fact 9's mismatch | Yes for our key (spend) |
| 8 | Consensus leg: retired, or rebuilt on two models from the one provider. | The second provider (fact 11) | Yes (question 7) |
| 9 | Auto top-up with a monthly limit. | Manual top-up for teams that want it | Stripe (saved payment methods) |
| 10 | Bedrock and Vertex routes, by their own ADR, when a named enterprise customer needs one. | Nothing | New cloud accounts, possibly dependencies |

Stages 1 to 4 depend on ADR-030's gateway for the redaction and customer-key guarantees; where it has not landed, the stage adds its call through the existing single transport in the fix route and is listed in ADR-030's ratchet. **Rollback:** every stage is behind a flag and additive; switching a flag off returns to today's behaviour. Stored keys are deleted, not orphaned, if Stage 3 is withdrawn, with an e-mail to each owner. Prepaid balances are money owed: withdrawing Stage 6 means refunding every balance, so it ships only when Craig is sure.

## 10. Cost (estimates)

- Build: stages 1 to 5 about eight builder work packages; stage 6 about five including the heavy Postgres tests and E2E; stage 7 one; stage 9 two. Each with an independent review.
- Running cost: none new for BYOK (their spend). Key validation costs the customer a fraction of a cent on entry. Managed top-ups are funded before they are spent. The refusal retry on our key is bounded by the existing caps.
- Money at risk: credit-backs and refunds, bounded by what was collected; chargebacks at NZ$25 each on the schedule read today.
- Not costed: tax advice on prepaid credit; cloud accounts for stage 10.

## 11. Alternatives rejected

| Alternative | Why not |
|---|---|
| Several AI vendors, routed or mixed | Craig's decision and reason: if a repair goes wrong the customer blames our tool while the cause may be a weaker model, and he trusts no other provider. Engineering agrees: one model family means one set of prompts tuned, one refusal behaviour, one price table and a repair record that means the same thing every time. The cost, no vendor failover, is stated in 5.2 and accepted. |
| Customer points us at any OpenAI-compatible endpoint or a router such as OpenRouter | The same objection by another door: we could no longer say which model produced a fix, and their key for a router is a key for many vendors. |
| Percentage over cost, billed after use | Bill shock, disputes, unpaid provider spend (4.2). |
| Sell tokens at list price with no markup, as Amp and Vercel do | Loses money on every pack once processing fees are paid (4.4, 0 percent is below the 10 percent row). Those vendors earn on seats or hosting; our top-up has to stand on its own. |
| Opaque credits ("2,000 credits"), as Qodo and Semgrep do | Hides the price. A dollar balance is easier to trust and to audit, and it survives a model change without a conversion table. |
| A platform fee on BYOK | Against the confirmed market and against the reason BYOK is the draw (3.6). |
| Store the customer's key in the operator vault | No tenant scope, a reveal path, and one master key for both (fact 4). |
| Fall back to our key when the customer's fails | Sends their code under our account without consent (3.3). |
| Make BYOK the only option | Leaves out the customers Craig named, those with no provider account. |
| Unlimited AI inside the tier price | Unbounded cost on a hostile or huge repository; the caps exist because of exactly that. |

## 12. Steps that need Craig's hands (to be added to `docs/ops/blocking-on-craig.json` by the orchestrator; this PR does not edit owner documents, as ADR-029 did not)

1. Answer the questions in section 13.
2. Generate `GATETEST_TENANT_KEYS_MASTER_KEY` on the box and put it in the bootstrap env file (keyboard to file).
3. Approve the pricing-table rows for the packs and the allowance wording (Boss Rule 3), and the public copy (Boss Rule 8).
4. Stripe: confirm packs through the existing Checkout path; add the delayed-payment events already waiting on him, or approve cards only for packs; later, enable saved payment methods for auto top-up.
5. Authorize the `integrations/marketplace/listing.md` edit (protected directory).
6. Ask his accountant how prepaid AI credit is taxed and recognised.
7. Confirm our provider account stays on 30-day retention, and create a dedicated workspace with a spend limit for the managed allowance so it is separable from our other usage.
8. For stage 10, when it comes: AWS and Google Cloud identities for GateTest.

## 13. Open questions for Craig, each with a recommended answer

1. **What do we add on managed AI?** Recommended: 30 percent over provider list price, sold as prepaid packs (26, 65, 130 USD for 20, 50, 100 USD of usage). The market's confirmed range is 0 to 10 percent, but those sellers bill every failed attempt and promise nothing; 30 is the lowest figure that never loses money with our no-fix credit-back.
2. **Bill after use, or prepaid?** Recommended: prepaid only for self-serve. Nobody can be surprised by a bill they already paid.
3. **Does a customer who brings a key pay less for the tier?** Recommended: no. Same tier price, no platform fee, and their key removes our dollar cap, so they get more, not a discount.
4. **Do we store organisation keys at all, or per-request only?** Recommended: store them, encrypted under a separate master key, with no reveal path. Continuous scanning and enterprise cannot work with a key pasted per request.
5. **May we retry a refused fix once on the previous deep model on our own key?** Recommended: yes. It stays inside the existing per-scan cap, and without it a paid customer silently gets fewer fixes.
6. **May the key screen, the security page and the repair record name the provider and the model?** Recommended: yes, there and nowhere else, with a test that keeps it there.
7. **The Forensic consensus option uses a second vendor today. Keep it?** Recommended: no. Rebuild it as two models from the one provider, or retire it; it contradicts the one-provider decision.
8. **Do unused top-ups expire?** Recommended: at twelve months, with two warnings, and a 30-day refund window on unused balance.
9. **Do we offer automatic top-up?** Recommended: later, off by default, with a monthly limit the customer sets.
10. **Bedrock and Vertex now or later?** Recommended: later, when a named enterprise customer asks, and after the model gateway lands.
11. **Should we set the daily ceiling on our own automatic AI spend now?** Recommended: yes, at the 10 USD a day already proposed (`decision-daily-ai-ceiling`). Selling managed AI while our own automatic spend has no ceiling is the wrong way round.

## 14. Could not verify

- What an AI repair actually costs us per tier (fact 14); the share of runs that deliver no fix; whether anyone has used the per-request key. Stage 0.
- GateTest's Stripe account country and which card fee and conversion rules apply; tax treatment of prepaid credit.
- Cursor's current plan names and prices (the vendor page and third-party guides disagree) and its BYOK provider list; Bugbot's price.
- Copilot: whether an AI credit buys tokens at provider list price; Business and Enterprise seat prices; the BYOK pages were read through search summaries.
- Amp's enterprise markup (third party only); Cody's price (third party only).
- Windsurf's current BYOK position; Roo Code Cloud's current pricing (page redirected).
- Snyk: whether AI fix is included in Team, any limit, any BYOK. Semgrep: the seat price and the price of extra credits. Sonar: the size of the monthly allocation; BYOK on SonarQube Cloud.
- Which of our four allowed models Amazon Bedrock and Vertex AI offer, in which regions, and at what price.
- Whether the provider's server-side refusal fallback is available for `claude-fable-5` specifically (the reference names later versions).
- The exact response body of an out-of-credit error on a customer key; the state table uses the documented 402 `billing_error` and the spend-cap 429 and must be confirmed with a test account before Stage 2 ships.
- Whether `budget-summary.js:186` reaches a customer's PR in practice (the line is in a markdown table builder; the render path was not traced).
