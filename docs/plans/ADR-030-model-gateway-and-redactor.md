# ADR-030: One model gateway and one redactor

**Status:** PROPOSED, 2026-11-22. Design only; nothing in this PR changes code. Every stage below is pre-authorized routine work inside the approved architecture (no new dependency, no pricing, no DNS, no deploy decision), except where a stage says "Craig" (only the npm release in stage 4).
**Plan item:** `GT-S.17` in `docs/plans/build-plan.json` (open; "One redactor (src/core/redact.js) and one ai-gateway in front of every model call...", source ADR-015 section 4). This ADR is the design GT-S.17 lacked; section 8 proposes its split.
**Number:** 030. 029 is taken by an open PR (`ADR-029-complete-or-amber.md`, seen on two remote refs); the highest number on `merjax/main` is 028; across every remote ref the names 025 to 029 exist and nothing above 029 (the exact check is in 1.7).
**Builds on:** ADR-015 section 3.3 (names `src/core/redact.js` and an `ai-gateway`, one sentence, no design), ADR-007 (secrets stay in GateTest's own vault), `docs/DOCTRINE.md` section 4 (one definition, imported).
**Rewrites:** the CLAUDE.md sentence that states the gateway as an existing fact (section 7).

## Decision

1. The rule in CLAUDE.md ("Every model call goes through the one gateway and the one redactor; a direct provider call is a test failure") is **not true today**: there is no gateway and no single redactor (section 1). It is a target. This ADR designs it and makes it true in stages, with a mechanical guard whose allow-list only shrinks (section 4).
2. The gateway is one file in the **engine**, `src/core/ai-gateway.js`, shipped in the npm package. The website imports it; the website keeps no copy (section 2.2).
3. Every prompt is built with an API in which repository- or visitor-derived text can only enter as an `untrusted(label, value)` value (section 2.3). A field cannot be interpolated raw.
4. The redactor is one file, `src/core/redact.js`, over one pattern table (the secrets module's). It sits in front of every prompt, every log line, every telemetry record, every Sentry event, every fix-PR body and every transcript export (section 2.5).
5. A server-key call without a meter does not compile into a request: the gateway refuses it with a closed error code. A customer-key or CLI-user-key call is never counted against our ledger.
6. `tests/model-calls-through-gateway.test.js` fails on any provider call outside the gateway, with a ratchet allow-list that holds all 23 current call sites on day one and may only shrink (section 4).

## 1. What is true today (measured 2026-11-22 on `merjax/main` at `59095eef`, worktree read-only)

### 1.1 The grep (reproducible)

```
# Provider call sites: every file that loads the one transport-config module (23)
git grep -lE "require\(.*anthropic-config" -- website/app lib src bin scripts packages ':!tests'
# Same set found three other ways (all agree on the 23 transport sites):
git grep -nE "api\.anthropic\.com|/v1/messages|x-api-key|anthropic-version|@anthropic-ai/sdk|new Anthropic" -- website/app lib src bin scripts packages ':!tests' ':!docs' ':!*.md'
# Model constants and literals outside the model-selection file:
git grep -nE "['\"\`]claude-[a-z0-9.-]+['\"\`]" -- website/app lib src bin scripts packages ':!tests' ':!*.md' | grep -v engine-models.js
```

Findings: **23 files** load `anthropic-config` (a builder reported "about fifteen"; the real number is higher). 22 call the model; 1 (`website/app/lib/secrets/liveness.js:101`) does a key-validity `GET /v1/models` that carries a key. No SDK import exists anywhere (`@anthropic-ai/sdk` appears only as a string in scanner rules). `packages/` and `scripts/` contain **no** direct call (`scripts/ai-ci-fixer.js` goes through `lib/ai-ci-fixer-claude.js`; `packages/mcp-remote` does not call the provider). `website/app/api/scan/ci-fix/route.ts` dispatches a workflow, it does not call the model (it books spend). The paid fix route has one transport (`anthropicCall`, `route.ts:773`) behind many generators (`askClaudeForReview`, `askClaudeForArchitecture`, `askClaudeForTest` and others), so it is one site, not many.

### 1.2 Inventory: every model call site

Key: **S** = our server key (vault), **C** = the customer's own key sent per request (BYOK), **U** = the CLI/MCP/CI user's own key from `ANTHROPIC_API_KEY`. "Wrapped" = the prompt reaches `wrapUntrusted` from `prompt-injection-guard.js`; "screened" = output passes `scanOutputForLeaks` or a leak screen; "metered" = the file references `server-spend-guard.js`, `budget-tracker.js` or the usage ledger (a reference in the file, not proof the cap holds). Counts of references come from `grep -c`; cells I did not read to the end say "unverified".

| # | File:line | Key | Model | Untrusted text in prompt; wrapped? | Output screened | Spend metered / capped | What it logs or throws on error |
|---|---|---|---|---|---|---|---|
| 1 | `bin/gatetest-mcp.mjs:1214` | U | `CHEAP_MODEL`, or the user's allow-listed choice | explain path: finding text, wrapped by `lib/nuclear-diagnoser.js`; fix path: source, not wrapped | explain path only (`nuclear-diagnoser.js:218`) | none (user's bill) | throws `AI provider API error <status>: <200 chars of response JSON>` (`:1228`) |
| 2 | `lib/ai-ci-fixer-claude.js:191` | U (the repo's CI secret) | `CHEAP_MODEL` | CI log + files; wrapped (7 guard references) | yes (`:130`) | input capped (`MAX_INPUT_CHARS`), output capped at 4096; no ledger | throws `AI provider API <status>: <200 chars>` (`:207`); retries with Retry-After |
| 3 | `src/core/ai-fix-engine.js:102` | U (`:193`, `:400`) | `CHEAP_MODEL` | source + finding; not wrapped (0 references) | no | none | unverified |
| 4 | `src/core/bidirectional-test-gate.js:48` | U | `CHEAP_MODEL` | source + tests; not wrapped | no | none | unverified (test output truncated to 600 chars at `:99`) |
| 5 | `src/core/cli-fix-orchestrator.js:75` | U (`:286`) | `CHEAP_MODEL` or `--model` | source + failures; not wrapped | no | 1 reference (a per-run cap, unverified) | unverified |
| 6 | `src/core/doctor.js:77` | U | literal `'claude-sonnet-5'` (`:85`, outside `engine-models`) | none (fixed ping) | n/a | none | 3 `console` calls |
| 7 | `src/modules/agentic.js:265` | U | `CHEAP_MODEL` | file lists, history; 1 guard-word reference, wrapping unverified | no | none | not checked reason on failure (`:92`) |
| 8 | `src/modules/ai-review.js:276` | U | `CHEAP_MODEL` | **source files**; not wrapped (ADR-015 section 1 says the same) | no | none | suggestion text only |
| 9 | `src/modules/architecture-drift.js:51` | U | `CHEAP_MODEL` | docs + diff; not wrapped | no | none | unverified |
| 10 | `src/modules/fake-fix-detector.js:1247` | U | literals `MODEL_SONNET` (`:33`) and `MODEL_HAIKU` (`:40`), outside `engine-models` | diff; 1 guard-word reference, wrapping unverified | no | none | unverified |
| 11 | `src/modules/intent-verification.js:49` | U | `CHEAP_MODEL` | commit message + diff; not wrapped | no | none | unverified |
| 12 | `src/modules/regression-predictor.js:50` | U | `CHEAP_MODEL` | git history; not wrapped | no | none | unverified |
| 13 | `website/app/api/admin/health/route.ts:208` | S | `CHEAP_MODEL` | none (fixed probe) | n/a | check `:195`, record `:220` | unverified |
| 14 | `website/app/api/scan/fix/route.ts:800` (`anthropicCall`, `:773`) | S, or C (`apiKeyOverride`, `:808`) | `modelForTier`, user choice, `CHEAP_MODEL`; refusal fallback | **repo files, issues, conventions**; 0 guard references in the route on `main` (the generators it calls wrap: row group below) | the five generators screen; the fix output itself does not on `main` (a branch, `fix/fix-path-screening`, adds `website/app/lib/fix-path-screening.js`, unmerged) | tier caps via `budget-tracker` (10 references), `bookFixSpend`, `withPaidRun`; BYOK lifts the USD cap, keeps the token cap | 13 `console` calls; `errSnippet = JSON.stringify(res.data).slice(0, 200)` (`:964`, `:1156`, `:1190`); own 6-attempt retry (`:838`) |
| 15 | `website/app/api/scan/guidance/route.ts:227` | S | `CHEAP_MODEL` | scan issue text; not wrapped | no | check `:320`, record `:340` | unverified |
| 16 | `website/app/api/scan/server-fix/route.ts:381` | S | `CHEAP_MODEL` | repo content; not wrapped | no | check `:459`, record `:475` | throws `AI provider error <status>: <200 chars>` (`:417`) |
| 17 | `website/app/api/watches/tick/route.ts:107` | S | `CHEAP_MODEL` | scan findings; not wrapped | no | check `:439`, record `:458`; automatic-caller header | 2 `console` calls |
| 18 | `website/app/lib/heal/diagnose.js:207` | S (from an `env` argument) | `CHEAP_MODEL` | Sentry error text; wrapped (3 references) | no | none in the file; the caller path (`medic/budget.js`, `medic/propose.js:106`) books it; whether the Sentry webhook path books it is **unverified** | returns `{ ok: false, reason }` |
| 19 | `website/app/lib/hn-reply-assistant/drafter.js:176` | S | `CHEAP_MODEL` | third-party comment text; not wrapped | no | check `:171`, record `:207` | throws if no key |
| 20 | `website/app/lib/scan-modules/ai.ts:97` | S | `CHEAP_MODEL` | repo files; not wrapped | no | check `:168`; records `:200` only when the run is not a paid run (paid runs ride `withPaidRun`) | skipped with a stated reason |
| 21 | `website/app/lib/support/model.js:169` | S | `SUPPORT_MODEL`, escalation model | visitor message; wrapped (8 references) | unverified | the support gates in `support/budget.js` (check and record) | truncates to a stated length (`:104`) |
| 22 | `website/app/lib/try-fix.js:322` | C (`opts.anthropicApiKey`) | caller's model; price table with model literals at `:46-48` | source + finding; not wrapped | no | none (customer's bill) | `reason: api-error:<status> <200 chars>` (`:349`) |
| 23 | `website/app/lib/secrets/liveness.js:101` | S candidate key under test | none (`GET /v1/models`) | none | n/a | none | unverified |

Generators behind row 14 (`website/app/lib/`): `pair-review.js`, `architecture-annotator.js`, `executive-summary.js`, `cross-finding-correlator.js`, `nuclear-diagnoser.js`, plus the copy `lib/nuclear-diagnoser.js`. Each imports `wrapUntrusted` and `scanOutputForLeaks` (`grep -ln scanOutputForLeaks`). They receive the model call as an injected function; they are consumers of the transport, not call sites. `src/core/direct-repair.js:403` builds a prompt from `finding.detail` and file content without a wrapper and calls an injected `claudeFn`; the injected function is a call site already counted above.

**By category.** Provider call sites: 23. By key: server key only 8 (rows 13, 15, 16, 17, 18, 19, 20, 21), mixed server or customer 1 (14), customer's own key only 1 (22), CLI/MCP/CI user's key 12 (1-12), key probe 1 (23). By surface: engine and CLI 12, website 11. Wrapped: 4 of 22 model sites wholly (2, 18, 21, and the explain path of 1) plus the five generators behind 14. Output screened: 2 sites plus the five generators. Metered in-file: 8 of the 9 sites that can use the server key (the ninth, 18, is booked by its caller, unverified for the Sentry path). Model literals outside `engine-models.js`: `doctor.js:85`, `fake-fix-detector.js:33,40`, `try-fix.js:46-48` (a price table), `flywheel-playback-engine.js:386` (a default id; not a call site, unverified). `budget-tracker.js` carries the price table in both `src/core` and `website/app/lib`.

### 1.3 Duplicated definitions (doctrine 4 says one)

| What | Copies | Kept in step by |
|---|---|---|
| `anthropic-config.js` (host, version, headers, endpoint) | `src/core/` and `website/app/lib/` (differ in the header comment only) | `tests/anthropic-config.test.js` ("byte-identical apart from the header comment") |
| `engine-models.js` | `src/core/`, `website/app/lib/` | a twin test (unverified which) |
| `budget-tracker.js` | `src/core/`, `website/app/lib/` | `tests/budget-tracker-engine-twin.test.js` |
| `prompt-injection-guard.js` | `lib/`, `website/app/lib/` (`cmp`: byte-identical) | `scripts/sync-lib.js` (mirrors website to `lib/`; `tests/tarball-requires.test.js` fails if `lib/` is stale) |

### 1.4 Redaction and truncation today (every form found)

`grep` for functions or constants named `redact*`, `scrub*`, `mask*`, `sanitiz*` (`git grep -nE "function [a-zA-Z_]*(redact|scrub|mask|sanitiz)"` over the six trees), then read by name. The ones that act on credentials or log text:

1. `src/modules/secrets.js:526` `redactSecrets`: over the module's own pattern table (`buildSecretPatterns`, exported `:1848`). Replaces matches with `[REDACTED <type>]`.
2. `scripts/lib/chatlog.js:287` `redactSecrets`: a **private** list (ADR-015 section 1 measured the same). Transcripts under `docs/handoff/CHATLOG_*` pass through this one, not the table.
3. `website/app/lib/feedback-redact.js` plus `feedback-redact-keyed.js`: 15 or more passes (vendor tokens, bearer, database userinfo, opaque runs, PEM, card data, keyed values, cookie pairs). Used by feedback, support chat, tickets, admin report. It is the most complete redactor in the repo and it is a website file the engine cannot import.
4. `website/app/lib/sentry-scrubber.js`: key-name based scrub of events, frames, requests, breadcrumbs.
5. `website/app/lib/scan-telemetry-sanitize.js` `sanitizeRecord`: allow-list record for the scan flywheel (a closed record, the right shape).
6. `website/app/lib/public-status.js:98` `redactIfLeaky`.
7. `lib/prompt-injection-guard.js` `LEAK_PATTERNS`: a fourth credential-shape list, used for output screening.
8. `scripts/migrate/lib/pg-tools.js:60` `redactor(secrets)`; `src/core/license-client.js:21` `maskKey`; `website/app/lib/admin-github-profiles.ts:52` `redact`; `src/core/fix-proof.js:203` `scrubLocalPaths`; `src/core/suite-env.js:18` `scrubbedSuiteEnv`.
9. On a local branch: `website/app/lib/fix-path-screening.js` (`fix/fix-path-screening`: wrapper builders plus an output screen over `credential-formats.js`) and `website/app/lib/not-checked-reason.js` (`fix/web-scan-result-honest`: a closed log record). Both unmerged; this ADR imports their ideas, it does not duplicate them (section 2.4, 2.5).

Pattern lists for credential shapes exist in at least five places (1, 2, 3, 7, and the branch's `credential-formats.js`); I did not diff their contents. **No prompt is redacted on its way out**: `ai-review.js` sends file contents straight to the provider (rows 3-12, 15-16, 20 do the same).

Truncation before logging is ad hoc: a 200-character slice of the provider's response body in five places (rows 1, 2, 14, 16, 22), 600 characters of test output (row 4), a stated length in row 21. A provider error body can echo part of a key ("invalid x-api-key" is matched by `src/modules/unit-tests.js:26`), so a 200-character slice is not a redaction.

### 1.5 The spend guard

`website/app/lib/server-spend-guard.js` (`checkServerSpend`, `recordServerSpend`, `withPaidRun`, `bookFixSpend`) is referenced from 17 website files. The ceiling is enforced **only when `GATETEST_DAILY_API_BUDGET_USD` is set**; unset means no ceiling (CLAUDE.md Meter 3 rule 9, open decision `decision-daily-ai-ceiling`). That stays Craig's. The gap this ADR closes is structural: whether a call is metered depends on each author remembering, in each file.

### 1.6 What the website can already import

102 files under `website/app` reference `src/core` (`git grep -l "src/core" -- website/app | wc -l`), for example `website/app/api/platform-status/route.ts:13` (`../../../../src/core/patch-sla`) and `website/app/lib/adoption-events.js:61` (`../../../src/core/install-id.js`). `website/next.config.ts:126` sets `outputFileTracingRoot: repoRoot`, so the build already traces files outside `website/`. The twin files above exist because of an older rule ("src/ is CommonJS and cannot import from website/"), which is the wrong direction: the website importing `src/core` works today, in production. `site-url.js` solved the two-package problem with a twin and a drift test (`tests/site-url.test.js:118`); that was the tool at hand, not a requirement.

### 1.7 Prior decisions and ADR number

- `docs/HISTORY.md` has no gateway or redactor decision beyond the deployment-doctrine paragraph about the **Tallrig platform's** bun gateway (a different thing: the platform's front door; see open question 1).
- `build-plan.json` `GT-S.17` is open and has no design. ADR-015 section 4 stage 3 lists its files: `redact.js`, `ai-gateway`, `chatlog.js`, `ai-review.js`, `scan-telemetry.js`, `sentry-scrubber.js`; its test name `tests/ai-calls-through-gateway.test.js` (this ADR uses `model-calls-through-gateway.test.js`, section 4; ADR-015 is not yet implemented so no file is renamed).
- Existing partial guard: `tests/anthropic-config.test.js:164` fails on a host or API-version string literal outside the two config files, a regex over raw text. It cannot see a call that takes its URL from `anthropicApiUrl()`, which is how 23 files reach the provider.
- ADR check: `git fetch merjax`; `git for-each-ref --format='%(refname)' refs/remotes | while read r; do git ls-tree -r --name-only $r -- docs/plans | grep -oE 'ADR-0(2[5-9]|[3-9][0-9])[^/]*'; done | sort | uniq -c` returned 025, 026, 027, 028 and 029 only. Branch grep for "gateway" under `docs/plans` hit only older ADRs about the platform's gateway (the full-ref `git grep` ran past two minutes; the per-ref `ls-tree` listing above is what I relied on, and ADR text for 029 itself I did not read: it is an open PR).

## 2. Target state

### 2.1 Layout

| File | Owns |
|---|---|
| `src/core/ai-gateway.js` | `callModel`, key kinds, model resolution, retries, timeouts, refusal fallback, closed error codes, customer messages, the log record |
| `src/core/ai-prompt.js` | `untrusted()`, `trusted\`...\``, `buildPrompt`; absorbs `prompt-injection-guard.js` (preamble, wrapper, inner-delimiter neutraliser) |
| `src/core/ai-output-screen.js` | the screening hook and the credential-format screen (adopts the branch's `fix-path-screening` work once merged; one definition) |
| `src/core/redact.js` | the one redactor (2.5) |
| `src/core/anthropic-config.js` | stays, as the gateway's transport config; only the gateway may import it (guard, section 4) |
| `src/core/engine-models.js`, `src/core/budget-tracker.js` | stay; become single copies (2.2) |

The name "model gateway" is used in code and docs so it cannot be confused with the Tallrig platform's gateway or with `ANTHROPIC_BASE_URL`, which stays as the customer's own egress override (a corporate proxy sits behind the gateway, not instead of it).

### 2.2 Engine-owned, website imports (no copy)

The gateway has no website dependency, so the npm package ships it unchanged (`src/` and `bin/` ship; `tests/tarball-requires.test.js` proves every required file is in the tarball). The website imports `src/core/ai-gateway.js` by relative path, the way 102 website files already import `src/core`. What the website adds is an **adapter**, not a copy: `website/app/lib/ai-gateway-meter.js` implements the meter interface over `server-spend-guard.js` (Postgres) and supplies the server key from the vault. The gateway never reads a database and never reads the environment for a server key.

The twins retire: `website/app/lib/anthropic-config.js`, `engine-models.js`, `budget-tracker.js` become re-exports of the one engine file for one release (so the 68 non-test references to those names do not all move at once), then are deleted; `lib/prompt-injection-guard.js` and `scripts/sync-lib.js`'s entry for it go once the engine file is the only home. A generated copy with a drift test (the `site-url` method) is **not** needed unless stage 1's `next build` or the tarball test shows the import does not trace; if it does fail, the fallback is a generated copy under the existing `sync-lib` pattern with the same drift test, and this ADR is amended with the measurement.

### 2.3 Untrusted text: an API in which a raw field does not fit

```
const p = buildPrompt`Review this change.\n${untrusted('diff', diff)}\n${untrusted('commit message', msg)}`;
```

- `buildPrompt` is a tagged template. Literal parts are trusted (they are source text a developer typed). **Every interpolation must be a value made by `untrusted()` or `trusted()`**; a plain string, number or object throws a `TypeError` naming the position. That is what makes an unwrapped field hard to write: the natural mistake (`${diff}`) fails the first time the code runs, in a test, not in production.
- `untrusted(label, value)` strips control characters from the label, neutralises inner delimiters (the existing `neutraliseInnerDelimiters`), caps length per field, and the gateway prepends the existing anti-injection preamble once per request.
- `trusted(value)` exists for values a developer controls at build time (module names, enum values); its use is greppable.
- Callers that today pass a pre-built prompt string (`_callClaude(apiKey, prompt)` in rows 7-12) change to pass a built prompt object; `callModel` rejects a bare string with `bad_request`. This is the migration's real work (22 sites); no shortcut accepts strings.
- What this does not stop: a developer wrapping something that is not untrusted in `trusted()`, or untrusted data reaching the model through a tool the model calls. The guard test (section 4) counts `trusted(` calls with a non-literal argument so a reviewer sees them.

### 2.4 Output screening

`callModel({ screen })` takes `'credential'` (default for every call: the credential-format screen over the same pattern table, on the model's text) or `'fix'` (credential screen plus the comparison with our own secret-named environment values, for text that will be written to a customer's repository). A screened-out result returns `{ ok: false, code: 'output_screened' }`, never the text. A credential already present in the original input is kept, as `fix-path-screening` does today. The hook is `screen(text, ctx) -> { ok } | { ok: false, reason }` so a caller can add a stricter screen but never a weaker one. The gateway does not parse code or run tests; verification of a fix stays with its caller.

### 2.5 The one redactor

`src/core/redact.js` exports:

- `redactText(text)`: replaces every match of `buildSecretPatterns()` (the table in `src/modules/secrets.js`, imported, never copied) with `[REDACTED <type>]`. It is the existing `redactSecrets`, moved so a non-scanner caller does not load the scanner module; `secrets.js` re-imports it, so the scanner and the gateway cannot disagree.
- `redactPrompt(text)` returns `{ text, restore }`: credential matches become stable tokens `[REDACTED:<type>:<n>]` and `restore(output)` puts the original values back into the model's output, **after** screening and only for tokens that were in the input. This is needed because whole-file fix paths ask the model to return the complete file; replacing a secret with a placeholder and writing the placeholder back would corrupt the customer's file. It is the highest-risk element of the design (section 6, risk 1).
- `logRecord(fields)`: the closed record. Allowed fields: `event`, `code`, `route`, `model`, `status`, `ms`, `inTok`, `outTok`, `requestId`, `keyKind`, `ceiling` (`set` or `not_set`). Any other field is dropped; any string value passes through `redactText` and is cut to 200 characters. A provider response body is never a field. Row 14's `errSnippet` and the five 200-character slices retire.
- `redactTranscript(text)`: `redactText` plus the keyed-value, bearer, PEM and database-userinfo passes folded in from `feedback-redact.js` (the passes the shared table lacks). Folding is staged (stage 5) and measured against that file's tests before it replaces it.

Where it sits: every prompt (in `callModel`, input side); every log line the gateway and the six error paths in 1.4 write; `scan-telemetry.js` (already a closed record; it gains `redactText` on free-text fields); `sentry-scrubber.js` (key-name scrub stays, values pass `redactText`); fix-PR bodies (`pr-composer.js`, `medic/propose.js`); `scripts/lib/chatlog.js` and every committed transcript (its private list retires); `public-status.js` `redactIfLeaky`. What stays separate: card-data masking (`redactCardData`) is a payments concern with its own tests and keeps its own home, calling `redactText` for the token shapes.

### 2.6 What the gateway owns, in one place

| Concern | Rule |
|---|---|
| Model selection | `engine-models.js` is the only source of model ids and the allow-list (`resolveModelChoice`, `ALLOWED_FIX_MODELS`, `modelForTier`); a model literal in a call site is a guard failure. The 4 literals in 1.2 move there. |
| Key source | `keyKind: 'server' | 'byok' | 'cli'`. `server`: the key is passed in by the website adapter, never read from `process.env` by the gateway; a meter is mandatory (no meter, code `config_invalid`). `byok`: per-request, never stored, logged or echoed, not counted against the ledger, tier token cap kept (VERSION "Hybrid AI layer"). `cli`: `process.env.ANTHROPIC_API_KEY`, the user's bill, no ledger. |
| Metering and ceiling | `meter.check()` before, `meter.record(usage)` after, both inside `callModel`. Ceiling unset is reported as `ceiling: not_set` in the log record on every call. The gateway adds no ceiling and does not change the "unset means none" decision. A failed ledger read returns `not_checked` (`ceiling_ledger_unreadable`), as the guard does today. |
| Timeouts and retries | One policy: per-request timeout, a total deadline, up to 3 retries on network error, 429 and 5xx with jitter honouring `Retry-After`, no retry on 4xx or a refusal. Replaces three private policies (`ai-ci-fixer-claude.js`, row 14's 6 attempts, none elsewhere). The numbers are chosen in stage 1 from the existing constants (`CLAUDE_TIMEOUT_MS`), not invented here. |
| Refusal fallback | `needsRefusalFallback` (`engine-models.js`) decides; the gateway retries once on the configured fallback model and logs `code: 'refused_fallback'`. |
| Closed error codes | `no_key`, `config_invalid`, `bad_request`, `auth`, `rate_limited`, `provider_unavailable`, `timeout`, `refused`, `output_screened`, `budget_exceeded`, `ceiling_reached`, `ceiling_ledger_unreadable`. `callModel` never throws a provider error; it returns `{ ok: false, code, message }` (three-state: ok, not ok, **not checked** for the two ceiling codes and `no_key`; doctrine 1). |
| Customer messages | `message` comes from one table keyed by code, written without any vendor or model name ("the AI service", "AI review did not run: ..."). The raw provider text goes only into the redacted, capped log record. `tests/public-copy-vendor-neutral.test.js` extends over the table. |
| Credentials in prompts | `redactPrompt` on every outgoing request (2.5). |

### 2.7 What stays outside the gateway

The key-validity probe (row 23) is a gateway call of kind `probe` that sends no prompt and returns only `valid` or a closed code. Merjax's own `merjax_*` AI tools and the Tallrig platform's mail and AI APIs are separate services, not model calls made by this code. The scanner's `prompt-safety` and `claude-compliance` modules name provider hosts and SDKs as **data they look for in customers' code**; the guard test excludes them by the one rule that comments and rule tables are not call sites (section 4). Test doubles that inject a fake `fetch` into `callModel` stay in tests.

## 3. Testing the gateway itself (what each stage proves)

- Unit: a planted `sk-ant-` value inside an `untrusted()` field and inside a trusted literal never appears in the captured provider request body (proof for GT-S.17); the same value appears again in the output of a whole-file fix after `restore` only if it was in the input; the closed log record drops an unknown field and redacts a planted value in a known one; `buildPrompt` throws on a raw interpolation; `callModel` returns `no_key`, `ceiling_reached` and `output_screened` without any network call (the transport is an injected fake).
- Control pair for the wrapper: `${untrusted('f', x)}` passes; `${x}` throws. For the redactor: a credential shape redacts; an identifier named `api_key_hint`, a published example key (`PUBLISHED_EXAMPLE_CREDENTIALS`), and a 40-character commit hash do not.
- Doctrine 14: before stage 2, time `redactPrompt` on a 1 MB prompt on the box class that serves (unmeasured today); the budget is under 2 percent of a typical call's wall-clock, with the measurement recorded in the stage PR.

## 4. The mechanical guard and the ratchet

`tests/model-calls-through-gateway.test.js` (detector in `tests/helpers/model-call-detector.js`, with its own test) fails on any of these **tokens**, found by a small lexer that drops comments and treats template and string literals as values, not text (doctrine 5: segments and tokens, not substrings; the existing `tests/test-path-canonical.test.js` word-list approach is the model):

1. a `require`/`import` specifier whose final path **segment** is `anthropic-config` or `anthropic-config.js`, or whose package name is one of the provider SDKs, outside `src/core/ai-gateway.js`;
2. a string literal that parses as a URL (or a bare host) whose hostname labels equal the provider host's labels (so `notapi.<host>.example` does not match and `.github`-style prefixes cannot);
3. an object property name or header key `x-api-key` or `anthropic-version`;
4. a string literal equal to the route `/v1/messages` (whole value, not substring);
5. a read of `process.env.ANTHROPIC_API_KEY` outside the gateway, `bin/` argument handling that passes it to `callModel`, `doctor.js`'s presence check and the vault's env catalogue (a short, named list);
6. a string literal matching a model id from `engine-models.js`'s catalogue outside that file and the price tables.

The scan covers `website/app`, `lib`, `src`, `bin`, `scripts`, `packages`, excluding `tests/`, `docs/`, the scanner's own rule tables (`src/modules/prompt-safety.js`, `claude-compliance.js`, `ai-hallucination.js`) named in one list, and the walk-excludes home (`src/core/walk-excludes.js`).

**Control pair (doctrine 3), in `tests/model-call-detector.test.js`, fixtures written to a `makeTempDir`:** fires on `fetch(apiUrl('/v1/messages'), { headers: { 'x-api-key': k } })`, on an import of the config module, and on a literal provider URL; stays quiet on the same host in a comment, on `notapi.<host>.example`, on a property named `x-api-key-hint`, on a string `'/v1/messages-archive'`, and on the gateway file itself. A probe that reports silence needs its own positive control: the test first runs the detector over a fixture that must fire, and fails if it does not.

**Ratchet.** `tests/fixtures/model-call-allowlist.json` lists each file that still violates, with `reason` and the stage that removes it. Day one it holds the 23 call-site files from 1.1. The test fails if (a) a violating file is not listed, (b) a listed file no longer violates (stale entry: remove it in the same PR), or (c) `entries.length` is above the file's `max`. `max` is lowered in the same PR as each migration. Raising it is visible in the PR diff; the merge gate also runs `git diff <merge-base> -- tests/fixtures/model-call-allowlist.json` and fails on any added entry (a one-line step in `.gluecron/workflows/ci.yml`, proposed in stage 1; the gate file is outside this ADR's authority to edit today). At the last stage the file is deleted and the test has no exceptions.

## 5. Staged execution

Each stage is one PR (or a few, one cause each), shippable alone, reverted by reverting the PR (production pull-deploys `main` within about 2 minutes, `docs/deploy/PULL-DEPLOY.md`). Order is by risk: server-key callers that run unattended first (they spend our money), then the paid path, then customer-key code, then redaction on the remaining paths. No stage needs a new dependency (the redactor, lexer and tagged templates are Node standard library), a Stripe change, DNS or a deploy decision.

| Stage | Ships | Files (new, unless marked) | Tests | Retires | Rollback |
|---|---|---|---|---|---|
| 1 | The gateway, prompt API, screen hook and redactor, **no callers**; the guard with all 23 files allow-listed (`max: 23`); the merge-gate diff step; the import-from-website proof (`next build` plus `tarball-requires` with one throwaway import) | `src/core/ai-gateway.js`, `ai-prompt.js`, `ai-output-screen.js`, `redact.js`; `src/modules/secrets.js` imports `redact.js` (edit); the guard test, detector, fixture | the gateway unit tests of section 3; detector control pair | nothing yet | revert; behaviour unchanged |
| 2 | Unattended and low-volume server-key callers: `watches/tick`, `heal/diagnose`, `hn-reply-assistant/drafter`, `admin/health`, `scan/guidance`, `scan/server-fix`, `scan-modules/ai`, `support/model` (rows 13, 15-21). Adds `website/app/lib/ai-gateway-meter.js` | edits to those 8 files; the adapter | each route's existing test plus a "meter is mandatory" test; heal's Sentry path booked (closes the row 18 unverified) | 8 allow-list entries; 5 truncation sites; the support and heal private retry and error shapes | revert the PR |
| 3 | The paid fix path and BYOK: `scan/fix` (`anthropicCall` and its 6-attempt retry become one `callModel` with `keyKind` `server` or `byok`), `try-fix.js`; output screen on `fix`; adopt `fix-path-screening` if merged, else land the screen here as `ai-output-screen.js` | `scan/fix/route.ts`, `try-fix.js` | the fix route's tests; a paid-run test that `restore` leaves a file with a credential intact; the fix evals (unmeasured today: record the baseline in the PR); `GITHUB_ACTIONS=true` run | 2 entries; row 14's retry and `errSnippet` | revert (this is the paid customer path: it ships alone, off-peak, and watch `/api/platform-status` and the usage ledger for 24 h) |
| 4 | Engine, CLI, MCP, CI fixer (rows 1-12; 12 sites, `keyKind: 'cli'`), `buildPrompt` everywhere, `redactPrompt` on every prompt | the 12 files | each module's tests; the determinism check (`scripts/determinism-check.js`: a module's file set is unchanged, but run it); corpus unaffected (no rule change) | 12 entries; the engine twin of `anthropic-config`'s direct imports; the model literals | revert; **the npm release of these is Craig's call** (the repo already waits on him for releases), so `main` carries the change and the next published CLI does |
| 5 | The redactor on the remaining paths: `chatlog.js`, `sentry-scrubber.js`, `scan-telemetry.js`, `pr-composer.js`, `medic/propose.js`, `public-status.js`; fold `feedback-redact`'s passes into `redactTranscript` | those files | each existing test unchanged; a planted credential in a transcript, a Sentry event and a PR body is redacted | `chatlog.js`'s private list; `LEAK_PATTERNS` becomes a view of the table; 3 of the 5 pattern lists | revert |
| 6 | Ratchet to zero: delete the allow-list and the website twins (`anthropic-config`, `engine-models`, `budget-tracker`, the `prompt-injection-guard` pair and its `sync-lib` entry); CLAUDE.md and DOCTRINE wording flips to fact (section 7) | deletions, doc edits | the guard with no exceptions | the twins and their drift tests | revert |

**Cost and wall-clock (doctrine 14).** Provider spend: unchanged. The gateway does not change prompts except to wrap and redact them (a few percent more characters per prompt for delimiters, unmeasured). Latency: one redaction pass per request, on the order of milliseconds against a call that takes seconds, **to be measured in stage 1 before stage 2 starts** (section 3). Build: one more file in the trace; `next build` time to be compared before and after stage 1. Review effort: stages 2 to 4 are roughly 22 call-site rewrites; each is small and mechanical but each changes a prompt-building line, so each PR carries its control pair.

**Dual-host and BYOK.** Nothing here touches the `HostBridge` or any GitHub or Merjax API. BYOK is preserved exactly: per-request key, never stored, never counted, tier token cap kept.

**No new dependency.** If stage 1 shows a lexer for the guard is better taken from the TypeScript compiler API (already approved, used for ADR-015's taint work), that is reuse of an approved dependency, not a new one.

## 6. Risks

1. **Redacting the prompt changes what the model sees.** A review of a file that contains a secret now sees a placeholder, so a model-found "hardcoded key" finding might become less specific; a fix that asks the model to return a whole file would write the placeholder back. Control: `restore` (2.5), the staged fix evals in stage 3, and the secrets module (deterministic) stays the owner of credential findings. If the evals show a loss, redaction for the review path becomes opt-out per call with a reason, recorded as a Known Issue, and the guard keeps the log and transcript paths mandatory.
2. **The paid fix route is the most valuable path and the largest file** (`scan/fix/route.ts`, over 1,400 lines by its line references). Stage 3 changes the transport only; its prompt builders move in stage 3b if the diff is large. A bug here is a paid customer's failed fix, so it ships alone.
3. **The meter becomes mandatory.** A server-key caller that never booked spend (row 18's Sentry path, unverified) will now book it, so the daily ceiling, once set, starts including it. That is the intended effect and is stated in the stage 2 PR.
4. **A lexer can be evaded** by building the host at runtime. The guard says so in its header; the second line of defence is the `ANTHROPIC_API_KEY` read rule (token 5) and the egress being one env-configurable base URL, not a literal.
5. **Twin retirement can break the npm package** if `next build` or the tarball does not trace the import. Stage 1 proves it with a throwaway import before any real caller moves.

## 7. Rules rewritten by the implementing PRs (not edited here)

- **CLAUDE.md, ZERO-TRUST SECURITY INVARIANTS**, the bullet "No secret reaches a log...": replace "Every model call goes through the one gateway and the one redactor; a direct provider call is a test failure" with: "Target, enforced by `tests/model-calls-through-gateway.test.js` with an allow-list that only shrinks (23 call sites on `<date of stage 1>`, N on `<date>`): every model call goes through `src/core/ai-gateway.js` and every log, transcript, telemetry record and prompt through `src/core/redact.js`. A direct provider call outside the allow-list is a test failure." Stage 6 deletes the allow-list and drops "Target".
- **CLAUDE.md, "Email, comms, storage, AI gateway: the Tallrig platform APIs"**: say "Email, comms and storage" and name the model gateway as GateTest's own, so the word stops meaning two things (open question 1).
- **CLAUDE.md, Meter 3 rule 9** ("Every server-key call site is metered and capped"): add "metering is enforced by the gateway (a server-key call without a meter returns `config_invalid`); the ceiling still binds only when the variable is set" (stage 2).
- **docs/DOCTRINE.md section 4**: add rows "Who calls the model, with which key, under which meter?" -> `src/core/ai-gateway.js`; "What is a secret, and how is it removed from text?" -> `src/core/redact.js`; "How does untrusted text enter a prompt?" -> `src/core/ai-prompt.js`.
- **docs/plans/ADR-015-security-first-gate.md** section 3.3 and stage 3: point at this ADR and the renamed test file.
- **docs/ARCHITECTURE.md**: key-files table gains the four new files (stage 1).

## 8. Proposed ledger items (build-plan.json is not edited in this PR)

`GT-S.17` stays as the umbrella; split into `GT-S.17a` stage 1 (gateway, prompt API, redactor, guard, `max: 23`); `GT-S.17b` stage 2 (8 server-key callers); `GT-S.17c` stage 3 (paid fix path, BYOK, output screen); `GT-S.17d` stage 4 (12 engine sites; npm release is Craig's); `GT-S.17e` stage 5 (redactor on logs, transcripts, telemetry, Sentry, PR bodies); `GT-S.17f` stage 6 (zero allow-list, twins deleted, rule wording flipped). Proof for each: the allow-list `max` after the stage and the planted-credential test result.

## 9. Alternatives rejected

- **Keep `anthropic-config` as the choke point and add a lint.** It already centralises host and version and is imported by all 23 sites; it centralises nothing that matters (key kind, meter, wrapper, screen, redaction, errors). A lint over it would pass every current defect.
- **A hosted proxy service (our own, or the Tallrig platform's AI API) in front of the provider.** A network hop and an extra thing to run; the engine ships in customers' CI and on their laptops where no such service exists; ADR-007 forbids a link into Tallrig for GateTest's keys. `ANTHROPIC_BASE_URL` already lets a customer add a proxy behind the gateway.
- **The provider's official SDK as the gateway.** A new dependency (Boss Rule 2), a second place that decides retries and headers, and it would not enforce wrapping, metering or redaction by itself.
- **A twin of the gateway in `website/` with a drift test (the `site-url` method).** The website already imports `src/core` in 102 files; a twin adds a file that can drift and forgo the one-definition rule. Kept only as the stage 1 fallback if the build refuses the import.
- **Redact with a lint, not a function** ("never log a response"). A rule that depends on every author is the defect being fixed.
- **Wrapper by convention** (keep `wrapUntrusted` as an optional helper). That is the status quo: 4 of 22 sites wrap.
- **Move the spend guard into the engine.** It is a Postgres store; the engine runs offline. The meter interface keeps the ledger in the website and the call path in the engine.
- **One big bang PR.** The paid fix route and 22 prompt builders in one PR would be unreviewable and un-revertable by cause.
- **Not an ADR: a patch.** Adding `redactText` to the five 200-character slices is a patch for one symptom (a key echoed in an error); it leaves the 18 unwrapped prompts, the unmetered-by-convention callers and the four pattern lists. ENGINEERING_STANDARD section 9 rule 1 says fix the class.

## 10. Steps that need Craig's hands

None to design or to execute stages 1, 2, 3, 5 and 6: they are routine code inside the approved architecture and the build plan. Two things are his, and neither blocks a stage:
- Stage 4 changes the shipped CLI and MCP package: publishing it is his release decision (the repo has asked for his go for each release).
- Setting `GATETEST_DAILY_API_BUDGET_USD` (open decision `decision-daily-ai-ceiling`, proposed 10 dollars a day) is independent: with the gateway the ceiling covers every server-key call, but it still binds only when set.
No entry is added to `docs/ops/blocking-on-craig.json` (nothing here is waiting on him).

## 11. Open questions

1. **The word "gateway".** CLAUDE.md also lists "AI gateway: the Tallrig platform APIs". Is that platform service meant to be a model egress GateTest should use (ADR-007 says no secrets link, but a model proxy is not a secret store), or only mail, comms and storage? This ADR assumes the platform AI API is not used for model calls and renames ours to "model gateway".
2. **Fold `feedback-redact` into `redact.js`, or keep it?** Folding gives one redactor and the engine gains its passes; it is also the riskiest rewrite of a tested file. The ADR schedules it last (stage 5) and measures first; confirm that order.
3. **Kill switch for stage 3.** The plan rolls back by revert (about 2 minutes to production). A temporary `GATETEST_GATEWAY_LEGACY=1` path on the paid route would keep the old code for a week; the ADR rejects it as a flag that becomes debt unless the owner wants it.
4. **Redact the review path or not** (risk 1): decided by the stage 3 and 4 eval numbers, not by this ADR.
5. **Where the merge-base diff step lives** (`ci.yml` of the merge gate): a gate file edit; flag it to whoever owns the gate.

## 12. What was not verified

- Cells marked "unverified" in 1.2 (error handling of rows 3-5, 7, 9-13, 15, 23; wrapping of rows 7, 10; screening of row 21; whether the Sentry webhook books heal spend, row 18).
- That the content of the five credential-pattern lists differs (I counted them from definitions, I did not diff them).
- That `website/next.config.ts` traces `src/core/ai-gateway.js` and that `tests/tarball-requires.test.js` accepts it: proven only by 102 existing website imports of `src/core`, not by a build run in this PR.
- The latency and build-time cost of the redactor (unmeasured; stage 1 measures it).
- The fix evals' current baseline (no measurement taken).
- The line count of `scan/fix/route.ts` (read from line references up to 1,413, not counted).
- ADR-029's content (an open PR; only its filename was seen).
- `flywheel-playback-engine.js:386` (a model-id default): not read; assumed not a call site.
