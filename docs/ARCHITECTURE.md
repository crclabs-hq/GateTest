# GateTest Architecture

Stack, module system, stateless control-plane rules, project tree, key-files reference, env vars.

> Split out of CLAUDE.md (the Bible) 2026-07-07 to keep every session's context lean.
> The Bible holds rules + current truth; this file holds the detail. Nothing was deleted.

## THE AGGRESSIVE STACK

Every tool here was chosen because it is the **best in its class right now.** If something better emerges, we replace it without sentiment.

### Core Engine
| Layer | Choice | Why |
|---|---|---|
| **Runtime** | Node.js 20+ | Zero dependencies, runs anywhere |
| **Language** | JavaScript (core) + TypeScript (website) | Fast iteration, universal |
| **Architecture** | Module system extending BaseModule | Every check is a self-contained module |
| **Runner** | EventEmitter-based with severity levels | error/warning/info, parallel execution, auto-fix |
| **Reporters** | 5 formats (Console, JSON, HTML, SARIF, JUnit) | Covers every CI/CD system |

### Website & Frontend
| Layer | Choice | Why |
|---|---|---|
| **Framework** | Next.js 16 (App Router) | Latest, fastest; built on the box and served by a systemd unit behind the host's one reverse proxy (see CLAUDE.md, Deployment Doctrine), not a serverless platform |
| **Styling** | Tailwind CSS 4 | Utility-first, dark theme, zero unused CSS |
| **UI components** | shadcn/ui + Radix UI (Craig-authorized 2026-08-12 — "should be available to us for any coding session to help with output/polish") | Pre-approved under Boss Rule #2. Base wired up: `cn()` in `website/app/lib/cn.ts`, `website/components.json`, and the four base deps. **`shadcn init` was deliberately NOT run** — its default tokens redefine `--muted` and `--accent`, which mean different things here (482 + 486 call sites). Read **`docs/UI-COMPONENTS.md`** before running `shadcn add`. |
| **Hosting** | **Tallrig** (Craig's platform — named Vapron until 2026-09-14; 2026-07-14 cutover, re-confirmed "zero old services" 2026-07-23) | Deploy per `docs/deploy/VAPRON-DEPLOY.md` (file keeps its pre-rename name). Vercel is RETIRED for production — its GitHub integration may still build PR previews until Craig disconnects it. |
| **Domain** | gatetest.io | Secured |
| **Database driver** | `@neondatabase/serverless` (Neon hosts) and `pg` 8.23.1, node-postgres (the box's own PostgreSQL), chosen by `DATABASE_URL` in `website/app/lib/db-driver.js` (GT-4.4) | `pg` approved by Craig 2026-11-02 ("box 161 will be destroyed we need to create own very small database"; decides D-G). One client factory, Neon's calling convention either way; `GATETEST_DB_DRIVER=neon\|pg` overrides the URL; pool bounds `GATETEST_DB_POOL_MAX` (10), `GATETEST_DB_CONNECT_TIMEOUT_MS` (10000), `GATETEST_DB_IDLE_TIMEOUT_MS` (30000), `GATETEST_DB_STATEMENT_TIMEOUT_MS` (30000). The pool is a resource, not request state. Reversible: flip the URL back |

### Payments
| Layer | Choice | Why |
|---|---|---|
| **Billing** | Stripe | Per-scan upfront charge — one-time payment at checkout |
| **Model** | Per-scan payment | Charged at checkout; no subscription; non-delivery handled by support (re-run or credit at our discretion). Hold-then-capture deprecated 2026-05-18 per Craig — invited chargeback abuse. |

### AI Layer
| Layer | Choice | Why |
|---|---|---|
| **AI Code Review** | Claude API (Anthropic) | Best reasoning, finds real bugs not patterns |
| **Model** | Hybrid + user-selectable (Craig 2026-07-07 hybrid; 2026-07-10 Sonnet 5 + picker + BYOK) | `FIX_MODEL` claude-fable-5 on paid fix tiers (scan_fix/nuclear/forensic), `CHEAP_MODEL` claude-sonnet-5 everywhere else, `FALLBACK_MODEL` claude-opus-4-8 as Fable's refusal fallback. Single source of truth: `src/core/engine-models.js` + `website/app/lib/engine-models.js` (twins, parity-tested). Users may pick per call from the `ALLOWED_FIX_MODELS` allow-list (sonnet/opus/fable): CLI `--model`, MCP `model` arg, website `model` field. Precedence: explicit choice > `GATETEST_FIX_MODEL` env > per-tier default. Per-tier USD caps in `budget-tracker.js:capsForTier()` (Quick $1.50, Full $5, Scan+Fix $30, Forensic $60). |
| **BYOK** | User's own `ANTHROPIC_API_KEY` | CLI + MCP always run on the user's own key (calls go machine → api.anthropic.com; user controls spend). Website fix route accepts optional `anthropicApiKey` (sk-ant-*, per-request only, never stored/logged/echoed); BYOK trackers lift the USD cap (customer's budget) but keep the tier token cap as runaway protection. |

### GitHub Integration
| Layer | Choice | Why |
|---|---|---|
| **GitHub App** | GateTestHQ | Auto-scan on push/PR, commit statuses, PR comments |
| **Auth** | JWT (RS256) from .pem private key | Standard GitHub App auth |
| **Access** | Resilient bridge with retry, circuit breaker, multi-strategy | Never fails on 503 |

---

## THE AGGRESSIVE ARCHITECTURE

### Scan Flow (Direct — No Webhooks)
```
Customer pays → Redirect to /scan/status → Page calls /api/scan/run →
Scan reads repo via GitHub API → Runs all module checks → Returns result →
Updates Stripe metadata → Captures payment → Customer sees results
```
**ONE call. ONE response. No polling. No webhooks. No shared state.**

### GitHub App Flow
```
Developer pushes code → GitHub sends webhook → /api/webhook receives →
JWT auth → Read repo via API → Run checks → Post commit status + PR comment
```

### Module Architecture
```
BaseModule (abstract)
  └── Every module extends this
  └── run(result, config) → adds checks with severity
  └── Registered in src/core/registry.js
  └── Added to suites in src/core/config.js
```

### Licensed modules (ADR-011)

A module listed in `LICENSED_MODULES` (`src/core/licensed-modules.js`, module id to entitlement; today `noSlop` to `no-slop`) runs only when the run holds the entitlement. `resolveEntitlements` resolves once per run, in this order: a hosted dispatcher grant (`licensedModules` in the runner options, no network; a hosted run never takes the owner key or the environment key), the first-party `.gatetest.json` `owner` (`FIRST_PARTY_OWNER` in `src/core/admin-override.js`), then `GATETEST_API_KEY` verified by `src/core/license-client.js` against `POST /api/v1/license/verify` (5 s timeout). Anything else, including an unreachable verifier, is `not checked` and is recorded through the existing not-checked path (a passing info check marked `notChecked`, the module filed `skipped`); the exit code is unaffected. The key is read from the environment only, never from `.gatetest.json`, and is never logged. Local gating is a product boundary, not a cryptographic one (the engine is open JavaScript); the enforced boundary is hosted.

**A failed check's message is authored; the raw error is its `diagnostic`.** A check that could not run says what could not be checked in one plain sentence (no vendor or model name, no exception text) in `message`; the caught error's text goes in the separate string field `diagnostic` on the same check, capped at 500 characters. One definition builds it, `src/core/diagnostic.js` (`failureDetails(sentence, err, extra)`, `diagnosticText(err)`, `splitDiagnostics(entries)` for a details list with one raw error per entry; `BaseModule#_notChecked(result, reason, err)` takes the error as its third argument). The CLI console and the JSON report carry `diagnostic` (the CLI runs on the user's own machine, where the raw reason is what they debug with); a hosted serializer drops it, and it is never merged into `message`, `details` or `suggestion`. The console (control characters stripped by `printableDiagnostic`, because the text can come from a hostile site) and the JSON report are the two places it is shown; the HTML, SARIF, JUnit, annotations, check-run, GitLab, compact, PR-comment and MCP outputs read `message` only and deliberately drop it, because they are shared or customer-facing and the raw text can carry runtime internals, vendor names or a third party's content. `tests/module-error-text-diagnostic.test.js` walks `src/modules` and fails on a caught error's text in one of those slots; its allow list names each exception and why.

### Stateless control-plane rules (the Vercel-era "Serverless Rules", superseded 2026-10-23)
The serverless checklist was contradicted by the system as built — every
hosted scan runs through `scan_queue` and the worker tick (see HOSTED SCAN
PATH below), not inside the request. `docs/plans/ADR-001-production-architecture.md`
replaces it with the queue + worker contract and a sandboxed execution plane.
What survives, true of any horizontally-scaled control plane:
- **NO in-memory state between requests** — sessions, queue, locks live in Postgres/Redis
- **NO long-running work inside a request** — enqueue, answer, let the worker run it
- **NO shared memory between processes** — use external storage
- **Stripe metadata is the persistence layer** for checkout state
- **Nothing assumes one process or one host**

---

## PROJECT ARCHITECTURE (BUILT — DO NOT RECREATE)

```
GateTest/
├── CLAUDE.md               ← THIS FILE — THE BIBLE
├── MARKETING.md            ← Positioning, pricing, website copy
├── package.json            ← CLI tool (name: @gatetest/cli, bin: gatetest) — published to npm under the @gatetest org scope (renamed from `gatetest` 2026-06-23, commit 9987a49)
├── bin/gatetest.js         ← CLI entry point (20+ flags)
├── src/
│   ├── index.js            ← Main library entry
│   ├── core/               ← Config, runner, registry, cache, CI gen, GitHub bridge
│   ├── modules/            ← 121 REGISTERED MODULES (128 .js files in this directory — 8 are shared helpers/base classes, not standalone scanners; verify with `node bin/gatetest.js --list | grep -cE '^  [a-zA-Z]'`). This directory has grown steadily since launch — see docs/MODULES.md for the full current breakdown by category rather than an enumerated count here, which drifts every time a module is added and was found stale (claiming 53) during the 2026-07-20 audit.
│   ├── reporters/          ← Console, JSON, HTML, SARIF, JUnit
│   ├── scanners/           ← Continuous scanner
│   └── hooks/              ← Pre-commit, pre-push
├── tests/                  ← 200+ tests (MUST ALL PASS)
└── website/                ← gatetest.io (Next.js 16 + Tailwind 4)
    └── app/
        ├── page.tsx                 ← Main page
        ├── layout.tsx               ← Root layout
        ├── globals.css              ← Dark theme, animations
        ├── api/checkout/            ← Stripe checkout
        ├── api/scan/run/            ← Direct scan execution
        ├── api/scan/status/         ← Scan status reader
        ├── api/stripe-webhook/      ← Stripe webhook (backup)
        ├── api/webhook/             ← GitHub App webhook
        ├── api/github/callback/     ← GitHub App install callback
        ├── scan/status/             ← Live scan page
        ├── checkout/success/        ← Post-checkout redirect
        ├── checkout/cancel/         ← Checkout cancelled
        ├── github/setup/            ← GitHub App install page
        ├── github/installed/        ← Post-install success
        ├── legal/terms/             ← Terms of Service
        ├── legal/privacy/           ← Privacy Policy
        ├── legal/refunds/           ← Refund Policy
        └── components/              ← 13 React components
```

---

## KEY FILES — READ BEFORE MODIFYING

| File | What it controls | Read before... |
|------|-----------------|---------------|
| `MARKETING.md` | All marketing copy, pricing | Any website change |
| `website/app/lib/usage-ledger.js` | The customer usage meter's ledger (`usage_events`), its identity rule (hashed customer e-mail), the best-effort writer every hosted path calls, and the `GET /api/v1/usage` logic — see USAGE LEDGER below | Adding a surface, a writer, or a column to what a customer sees about their own usage |
| `src/index.js` | All public exports, reporter wiring | Adding exports |
| `src/core/runner.js` | Severity, auto-fix, diff-mode, gate | Changing how checks work |
| `src/core/config.js` | Thresholds, suite definitions | Changing what modules run |
| `src/core/registry.js` | Module registration | Adding new modules |
| `src/core/site-url.js` | **The canonical public origin for the engine/CLI/MCP/reporters.** Exports `siteUrl` / `siteHost` / `badgeUrl` / `apiBaseUrl` / `botUserAgent` / `FIXTURE_EMAIL` / `SUPPORT_EMAIL`. Never write a domain literal — import from here | Emitting ANY absolute URL, bot User-Agent, or probe address |
| `website/app/lib/site-url.js` | Same contract for the Next app. Separate file because it must read `NEXT_PUBLIC_BASE_URL` as a static member expression so Next inlines it into CLIENT bundles, and because the npm package ships `src/`+`bin/` without `website/`. `tests/site-url.test.js` fails if the two drift | Touching canonicals, OG URLs, Stripe returns, OAuth redirects, sitemap, robots |
| `src/core/memory.js` | Persistent codebase memory — the compounding moat | Changing memory schema or persistence |
| `src/modules/memory.js` | Surfaces memory, runs FIRST, enriches `config._memory` | Before any module that consumes memory |
| `src/modules/agentic.js` | AI agent that investigates memory-informed hypotheses | Changing agentic prompts / flow |
| `src/core/universal-checker.js` | Pattern engine + `LANGUAGE_SPECS` for Python/Go/Rust/Java/Ruby/PHP/C#/Kotlin/Swift | Adding language support, changing detection patterns |
| `src/modules/dependencies.js` | Polyglot dependency hygiene scanner — npm/pip/Pipenv/Poetry/go.mod/Cargo/Bundler/Composer/Maven/Gradle. Flags wildcards, `latest` pins, deprecated packages, missing lockfiles, git-without-rev. Zero network calls | Adding a new ecosystem or deprecation entry |
| `src/modules/dockerfile.js` | Dockerfile security + hygiene scanner — root user, :latest tags, curl\|sh, apt hygiene, pip cache, chmod 777, ADD URLs, secrets baked into layers | Adding a new Dockerfile pattern or hardening rule |
| `src/modules/ci-security.js` | CI workflow security — GH Actions pinning (SHA > tag > branch), pwn-request, shell injection via `${{ github.event.* }}`, secret-echo, missing `permissions:`, Bible-forbidden soft-fail of the gate | Adding a new CI/CD platform or hardening rule |
| `src/modules/shell.js` | Shell script hardening scanner — curl\|sh, unsafe `rm -rf $VAR`, `eval` injection, hardcoded secrets, missing `set -euo pipefail`, `#!/bin/sh` using bashisms, backtick command substitution | Adding a new shell-script rule or ecosystem |
| `src/modules/sql-migrations.js` | SQL migration safety — DROP COLUMN/TABLE, ADD COLUMN NOT NULL w/o default, SET NOT NULL, CREATE/DROP INDEX without CONCURRENTLY, CONCURRENTLY inside BEGIN, RENAME during rolling deploy, ALTER TYPE rewrites, ADD CONSTRAINT w/o NOT VALID, TRUNCATE | Adding a new migration-ecosystem hook or unsafe-pattern rule |
| `src/modules/terraform.js` | Terraform / IaC security — public S3 ACL, 0.0.0.0/0 on SSH/RDP/DB ports, RDS/EBS/EFS unencrypted, IAM Principal="*" wildcards, hardcoded AWS keys, user_data `curl\|sh`, long-lived IAM users, missing cost-allocation tags | Adding new AWS/GCP/Azure resource rules or a Pulumi/CDK backend |
| `src/modules/kubernetes.js` | Kubernetes manifest security + reliability — privileged, hostNetwork/PID/IPC, allowPrivilegeEscalation, runAsUser:0, :latest images, docker.sock mount, dangerous capabilities, LoadBalancer open to world, inline secrets in env, missing resources.limits, missing readiness/liveness probes | Adding new K8s resource kinds or Pod Security Standards rules |
| `src/modules/prompt-safety.js` | Prompt / LLM safety — browser-bundled `NEXT_PUBLIC_*_API_KEY` / `VITE_*_SECRET`, openai/anthropic calls with no `max_tokens` (cost DoS), prompt templates interpolating user input without a delimiter (injection surface), deprecated models (claude-v1, claude-2.0, text-davinci-*, palm-2), `temperature >= 1.5` | Adding new AI SDKs or prompt-injection heuristics |
| `src/modules/dead-code.js` | Dead code — unused JS/TS/Python exports, orphaned files (nothing imports them), 10+ line commented-out code blocks; respects Next.js route conventions (page/layout/route, robots, sitemap, opengraph-image) and segment config (`dynamic`, `revalidate`, `runtime`, `maxDuration`) | Adding entry-point conventions or framework-reserved export names |
| `src/modules/secret-rotation.js` | Secret rotation — credential-shaped strings dated via `git log --format=%at` (error > 90 days, warning > 30 days), `.env` ↔ `.env.example` drift, placeholder values in `.env.example` that still match a real credential shape. Detects AKIA/ASIA, GitHub PAT/OAuth/server/fine-grained, Stripe live/restricted, Slack, Google, Anthropic, private keys, JWTs | Adding credential shapes or rotation windows |
| `src/modules/web-headers.js` | Web headers + CORS — reads next.config.{js,mjs,ts}, vercel.json, netlify.toml, _headers, nginx.conf, and Express/Fastify source. Flags CSP `unsafe-eval` (error) / `unsafe-inline` (warning), wildcard CORS origin + credentials:true (error), HSTS max-age below 180 days, missing CSP / HSTS / X-Frame-Options (or CSP frame-ancestors) / X-Content-Type-Options | Adding server-side header APIs or deploy targets |
| `src/modules/typescript-strictness.js` | TypeScript strictness — walks `tsconfig.json` / `tsconfig.*.json` (JSONC-aware, string-safe comment stripper), flags `strict: false` (error), `noImplicitAny: false` (error), `skipLibCheck: true` / `strictNullChecks: false` / `strictFunctionTypes: false` (warning); scans `.ts`/`.tsx`/`.mts`/`.cts` sources for `@ts-nocheck` (error), unreasoned `@ts-ignore` / `@ts-expect-error` (warning), exported signatures with `: any`, and `as any` casts. `*.test.ts`/`*.spec.ts` and `*.d.ts` are allowed to use `any`; `tsconfig.test.json` is allowed to relax strictness | Adding new suppression directives or tsconfig flags |
| `src/modules/flaky-tests.js` | Flaky-test detector — scans `*.test.*` / `*.spec.*` and files under `tests/`, `__tests__/`, `spec/`. Flags committed `.only` / `fit` / `fdescribe` (error), `.skip` / `xit` / `xtest` (warning, string-aware so diff-fixtures don't false-positive), `.todo` with no issue link (info), `Math.random()` (warning), `Date.now()` / `new Date()` with no `useFakeTimers` in the file (warning), real `fetch`/`axios`/`http.request` calls with no `nock`/`msw`/`vi.mock` (warning), `setTimeout`/`setInterval` without fake timers (warning), `process.env.X = ...` without a matching `afterEach` restore or `delete` (warning), test titles containing "flaky"/"intermittent"/"sometimes" (warning) | Adding new test-framework shapes or mock libraries |
| `src/modules/error-swallow.js` | Error-swallow detector — walks `.js`/`.jsx`/`.mjs`/`.cjs`/`.ts`/`.tsx`/`.mts`/`.cts`. Flags empty `catch {}` blocks (error / warning in tests), catch blocks that only `console.log`/`logger.error` without re-throwing or calling `next(err)` (error), `.catch(() => {})` / `.catch(() => null)` / `.catch(noop)` (error), `process.on('uncaughtException' | 'unhandledRejection')` handlers that neither re-throw nor `process.exit` (warning), Node-callback `(err, ...) => {}` whose body never references `err` (warning), fire-and-forget statement-level calls to promise-returning methods (`.save()`, `.commit()`, `.send()`, `.fetch()`, etc.) with no `await` / `.then(...)` / `.catch(...)` (warning, skipped in test files) | Adding new promise-returning method names or swallow patterns |
| `src/modules/n-plus-one.js` | N+1 query detector — ORM-agnostic, line-heuristic. Builds a loop-range map (string-aware brace + paren matching) for block-form `for`/`while`/`do` and callback-form `.map`/`.forEach`/`.filter`/`.reduce`/`.some`/`.every`/`.flatMap`. Inside each loop body, looks for `await` (or `.then(`) + a query-shaped call across Prisma (`prisma.<model>.find*/create/update/delete/upsert/count/aggregate/groupBy`, `$queryRaw`), Sequelize (`Model.findOne/findAll/findByPk/...`, `sequelize.query`), TypeORM (`.manager.save/find/...`, `getRepository`, `repo.findOne/findOneBy/...`), Mongoose (`Model.findOne/find/create/updateOne/...`), Knex (`knex(...)`, `db('t').where/select/first`), node-pg/MySQL (`client.query`, `pool.execute`, `db.query`), Drizzle (`db.select().from(...)`). Recognises `await Promise.all(arr.map(async () => ...))` as batched-ok and emits info instead of error | Adding new ORM shapes or loop openers |
| `src/modules/retry-hygiene.js` | Retry-hygiene scanner — finds retry-shaped loops (`while (...)` / `for (...)` bodies that contain an HTTP call or a literal sleep) across `fetch`/`axios`/`got`/`node-http`/`needle`/`superagent`. Flags `while (true)` / `for (;;)` without a `break` or max-attempts marker (error: unbounded-loop), literal `setTimeout`/`sleep`/`delay`/`new Promise(..setTimeout)` with no `attempt`-based multiplier (warning: no-backoff), literal sleeps with no `Math.random()`/`crypto.randomInt()` jitter (warning: no-jitter), retry blocks referencing 4xx status without a `throw`/`return`/`break` bail-out guard (warning: retry-on-4xx). Recognises `async-retry`/`p-retry`/`retry`/`cockatiel`/`opossum` as library-backed retry and emits info-level `library-ok` | Adding new HTTP clients, retry libraries, or sleep primitives |
| `src/modules/race-condition.js` | Race-condition / check-then-act detector — walks JS/TS sources looking for TOCTOU patterns: `fs.exists*`/`fs.stat`/`fs.access` followed within 15 lines by a destructive fs op (`unlink`/`rm`/`rename`/`chmod`/`chown`/`copyFile`/`truncate`) on the same path expression (error, warning inside test files); `fs.stat` followed by ANY mutating fs op (broader: symlink-race vector). Prisma/Sequelize/Mongoose/TypeORM `findFirst`/`findUnique`/`findOne` followed by `create`/`update`/`upsert`/`save`/`delete` on the same model with no visible `$transaction` / `FOR UPDATE` / `ON CONFLICT` / upsert / `P2002`/`23505`/`ER_DUP_ENTRY` handler (warning: get-or-create lost-update). Argument-matching on the first param of the mutate call avoids cross-function false-positives; idempotent `if (!exists) mkdirSync(.., { recursive: true })` setup is not flagged | Adding new TOCTOU shapes, ORM model surfaces, or tx markers |
| `src/modules/resource-leak.js` | Resource-leak detector — walks JS/TS and flags unclosed `fs.createReadStream`/`createWriteStream` (error), `fs.open`/`fs.promises.open` file handles (warning), `new WebSocket`/`EventSource`/`ReconnectingWebSocket`, `net.createConnection`/`createServer` (warning). setInterval: bare calls with discarded return value (error) and captured handles that are never `clearInterval(...)`-ed (warning). Recognises `stream.pipeline(x, ...)` / `stream.finished(x, ...)` as cleanup, plus escape paths through `return`/`module.exports`/`export`/property-assignment (`this.timers = ...`) and array push/set/add — so legitimate handle-storage patterns don't false-positive. Block-comment / JSDoc aware | Adding new resource-acquiring APIs or escape-path shapes |
| `src/modules/ssrf.js` | SSRF / URL-validation gap detector — tracks taint from `req.body`/`req.query`/`req.params`/`req.headers`/`ctx.request`/`event.body` to HTTP client calls (`fetch`/`axios`/`got`/`http.request`/`https.request`/`needle`/`superagent`/`request`/`undici`/`ky`). Flags: inline tainted URLs (error), tainted variables handed to the client without intermediate validation (error), hardcoded metadata-service endpoints (AWS 169.254.169.254, GCP metadata.google.internal, Azure metadata.azure.com, Alibaba 100.100.100.200) (error), suspicious-named variables (`webhookUrl`, `callbackUrl`, `redirectUrl`, `imageUrl`, `targetUrl`, etc.) with no visible validation (warning). Suppresses on `validateUrl`/`isValidUrl`/`allowedHosts.includes`/`new URL(x).hostname` guards. Records info-level `library-ok` for `ssrf-req-filter` / `request-filtering-agent` / `safe-url` / `ssrfcheck` imports | Adding new HTTP clients, taint sources, validators, or cloud metadata endpoints |
| `src/modules/hardcoded-url.js` | Hardcoded-URL / localhost / private-IP leak detector — walks JS/TS sources and flags string-embedded URLs pointing at `localhost`/`127.0.0.1`/`0.0.0.0` (error), RFC1918 ranges (10/8, 172.16/12, 192.168/16) (error), link-local 169.254/16 (error), internal TLDs (`.internal`/`.local`/`.lan`/`.corp`) and staging subdomains (`staging.`/`dev.`/`qa.`/`uat.`) (warning), non-TLS `http://` external URLs (warning). Suppresses on: test/e2e/stories/fixture paths (downgrades to info), files matching `playwright.config.*` / `vitest.config.*` / etc., URLs used as filter patterns (`.startsWith`/`.includes`/`.match`/`===`/`new RegExp`), the env-fallback pattern (`process.env.X \|\| "http://..."`), dev-context variable names (`DEV_URL`/`LOCAL_URL`), `NODE_ENV !== 'production'` guards on the current or preceding 3 lines, and doc-example URLs (example.com, etc.). Block-comment / line-comment aware | Adding new URL shapes, dev-guard patterns, or doc allowlist entries |
| `src/modules/env-vars.js` | Env-vars contract scanner — cross-references declared env vars (`.env.example`/`.env.*.example`/`vercel.json`/`netlify.toml`/`docker-compose*.yml`/`.github/workflows/*.yml`) against actual reads in JS/TS (`process.env.X` / `process.env["X"]`), Python (`os.environ["X"]` / `os.environ.get("X")` / `os.getenv("X")`) and Go (`os.Getenv("X")` / `os.LookupEnv("X")`). Flags: referenced-but-not-declared (error: `missing-from-example`), declared-but-unreferenced (warning: `unused-in-code`), `NEXT_PUBLIC_*` / `VITE_*` / `REACT_APP_*` client-bundled keys (info: `client-exposed`). Runtime-allowlisted keys (`NODE_ENV`, `PORT`, `CI`, `VERCEL_*`, `GITHUB_*`, `AWS_*`, `PATH`, etc.) never flag. Test paths, dev-config files (`playwright.config.*`/`vitest.config.*`/`jest.config.*`/`cypress.config.*`), JSDoc block comments, line comments, and Python `"""` docstrings are skipped | Adding new declaration sources, new language grammars, or runtime-allowlist entries |
| `src/modules/async-iteration.js` | Async-iteration detector — flags `.reduce(async ...)` / `.reduceRight(async ...)` (error: silent-serialisation + Promise accumulator), `.filter(async ...)` / `.some(async ...)` / `.every(async ...)` / `.find*(async ...)` (error: Promise-truthy predicate), `.forEach(async ...)` (warning: enclosing function returns before inner awaits), and `.map(async ...)` / `.flatMap(async ...)` not wrapped in `Promise.all` / `Promise.allSettled` / `Promise.any` / `Promise.race` and not chained with `.then`/`.catch`/`.finally` (warning: unwrapped-map). String, line-comment, and block-comment contexts are skipped; test-path hits downgrade error → warning; `// async-iteration-ok` on the same or preceding line suppresses. Paren-depth walk backwards from the call site detects whether `.map` is inside a Promise combinator argument, avoiding false-positives on `Promise.all(arr.map(...))` | Adding new iterator methods, Promise combinators, or suppression markers |
| `src/modules/openapi-drift.js` | OpenAPI ↔ code drift detector — walks `openapi.{yaml,yml,json}` / `swagger.*` / `api-spec/*` and builds a (method, path) set. Walks JS/TS source and harvests routes from Express/Connect (`app.get`/`router.post`/etc.), Fastify (`fastify.get` + `fastify.route({ method, url })` object form), Koa + koa-router, Hono, and Next.js App Router (`app/api/**/route.{ts,js}` with exported `GET`/`POST`/`PATCH`/`PUT`/`DELETE`/`OPTIONS`/`HEAD` functions). Normalises Express-style `:id` to OpenAPI-style `{id}` and fuzzy-matches `{id}` ~= `{userId}` so param-name differences don't false-positive. Flags: code route missing from spec (error: `undocumented-route`), spec path with no matching handler (warning: `spec-ghost-route`). Test paths are excluded from code-harvest. Module is a no-op when no spec file is present | Adding new framework route shapes, new spec file conventions, or new method forms |
| `src/modules/cron-expression.js` | Cron-expression validator — harvests cron strings from `.github/workflows/*.yml` (GitHub Actions `schedule: [{ cron: "..." }]`), Kubernetes `CronJob` `spec.schedule`, `vercel.json` `crons[].schedule`, and source-code call sites: node-cron `cron.schedule('...')`, croner `new Cron('...')`, node-schedule `schedule.scheduleJob('...')`, APScheduler `CronTrigger.from_crontab('...')` (Python), Spring `@Scheduled(cron = "...")` (Java/Kotlin). Validates: field count (5 standard / 6 with seconds / predefined alias — error), per-field value ranges (minute 0-59, hour 0-23, DoM 1-31, month 1-12/JAN-DEC, DoW 0-7/SUN-SAT — error), step/range/list syntax, Quartz extensions (L/W/#), and impossible dates (Feb 30/31, Apr/Jun/Sep/Nov 31 — error, silent-killer). Warns on `* * * * *` every-minute cron and typo aliases (`@weely`). Test paths downgrade error → warning. `# cron-ok` / `// cron-ok` suppresses | Adding new cron harvest sources (Temporal schedules, Celery beat, AWS EventBridge cron), extended syntax (`?`/`L`/`W`/`#`), or alias lists |
| `src/modules/datetime-bug.js` | Datetime / timezone bug detector — walks JS/TS and Python sources for the five classic clock bugs: Python `datetime.now()` with no `tz=` argument (warning: naive datetime — CI and prod use different timezones; advice, not a gate, since 2026-09-14), Python `datetime.utcnow()` (warning: deprecated in 3.12+, still returns naive), JS `new Date(yyyy, 1-12, dd)` (warning: months are 0-indexed — ambiguous between `Feb` bug and `Dec` correct-by-accident), JS `Date.UTC(yyyy, 1-12, dd)` (warning: same 0-vs-1 trap), `moment()` without a `.tz(...)` call on the same line (warning: silently uses local time, library in legacy mode since 2020). Block-comment, line-comment, Python `#` comments and triple-quoted docstrings are stripped before matching. Test paths downgrade warning → info. A Python finding drops to info when the value is formatted on the same line (`.strftime(`), the file imports an aware-time toolkit (`django.utils.timezone`, `zoneinfo`, `pytz`, `dateutil.tz`, `pendulum`), or the project ships its own `timezone.py`. `// datetime-ok` / `# datetime-ok` on same or preceding line suppresses | Adding new clock-bug shapes (Luxon naive `DateTime.local()`, date-fns `startOfDay` without tz, Java `java.util.Date`, Go `time.Now()` without `Location`), or extending suppression markers |
| `src/modules/import-cycle.js` | Import-cycle / circular-dependency detector — walks JS/TS sources (`.js`/`.jsx`/`.mjs`/`.cjs`/`.ts`/`.tsx`/`.mts`/`.cts`), builds an import graph from top-level `import ... from './x'`, `export { ... } from './x'`, top-level `require('./x')` (indent-0 only — lazy in-function requires are correctly ignored), resolves relative specifiers through extension-retry and `./x/index.<ext>` fallback, then runs iterative Tarjan's SCC algorithm to find every strongly-connected component of size ≥ 2. Reports: cycle of 2+ files (error: runtime TDZ / undefined-import bug), self-loop (error: file imports itself), summary (info). Skips: type-only imports (`import type` / `export type` / `import { type X }` — erased at build time), bare-package specifiers (`react`, `lodash` — external, cannot form cycles with local files). Test paths downgrade error → warning. `// import-cycle-ok` on the import line suppresses that edge | Adding new import forms (dynamic `import(...)` with string literal, tagged templates), TypeScript path-alias resolution via `tsconfig.json` paths, or new suppression markers |
| `src/modules/tls-security.js` | TLS / cert-validation-bypass detector — walks JS/TS and Python sources for the pattern that ships MITM-vulnerable code to prod: a developer disables TLS validation once for staging self-signed certs, forgets to re-enable. Nine rule classes: (1) JS `rejectUnauthorized: false` in https.Agent / tls options (error: `js-reject-unauthorized`). (2) JS `process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"` global nuclear disable in both dot-form and bracket-form `process.env["..."] = "0"` — regex requires `process.env.` prefix so prose references don't FP (error: `js-env-bypass`). (3) JS `strictSSL: false` in request / superagent / got family (error: `js-strict-ssl`). (4) JS `insecure: true` (error: `js-insecure-flag`). (5) Python `verify=False` / `verify_ssl=False` / `ssl=False` as a kwarg — regex requires `[,(]` prefix to ensure it's an argument, not a type annotation (error: `py-verify-false`). (6) Python `ssl._create_unverified_context()` (error: `py-unverified-context`). (7) Python `.check_hostname = False` (error: `py-check-hostname-false`). (8) Python `ssl.CERT_NONE` / `cert_reqs='CERT_NONE'` (error: `py-cert-none`). (9) Python `urllib3.disable_warnings(InsecureRequestWarning)` (warning: `py-disable-warnings`). Two-phase JS line scan: env-bypass rule runs on block-stripped line (preserves `"0"` literal); all other rules run on fully string-stripped line (handles multi-line backtick templates). Python-side strips block/line/hash/triple-quoted-docstring comments. Test paths downgrade error → warning and warning → info. `// tls-ok` / `# tls-ok` on same or preceding line suppresses | Adding new bypass shapes (Go `tls.Config{InsecureSkipVerify: true}`, Java `TrustAllCerts`, .NET `ServerCertificateValidationCallback`), hostname-spoofing detection, cert-pinning enforcement, or cert-expiry scanning gluecron:allow-static-scan — this row documents the TLS detector's own patterns; it is a table cell, not code |
| `src/modules/cookie-security.js` | Cookie / session-security config detector — walks JS/TS and Python sources for the misconfigurations that turn XSS into session takeover and let cookies ride over plain HTTP. Six rule classes: (1) JS `httpOnly: false` in cookie / session options (error: `js-httponly-false`) — cookie readable from `document.cookie`. (2) JS `secure: false` in cookie / session options (warning: `js-secure-false`) — cookie rides over plain HTTP. (3) JS `secret: '<known-weak>'` where the value is an obvious placeholder (`changeme`, `secret`, `default`, `password`, `keyboard cat`, `test`, `mysecret`, `sessionsecret`, `session-secret`, `abcd1234`, `foo`, `bar`, `change[_-]?me`, `your[_-]?secret[_-]?here`, `replace[_-]?me`, case-insensitive) (error: `js-weak-secret`). (4) Python `SESSION_COOKIE_SECURE = False` / `CSRF_COOKIE_SECURE = False` (warning: `py-cookie-secure-false`). (5) Python `SESSION_COOKIE_HTTPONLY = False` / `CSRF_COOKIE_HTTPONLY = False` (error: `py-cookie-httponly-false`). (6) Python `httponly=False` kwarg on `response.set_cookie` / Starlette / FastAPI cookie helpers — regex requires `[,(]` prefix to ensure it's an argument (error: `py-fastapi-httponly-false`). Two-phase JS line scan: weak-secret rule runs on block-stripped line (preserves the string literal value for capture and reporting); other rules run on fully string-stripped line to avoid doc-string FPs. Python-side strips block/line/hash/triple-quoted-docstring comments. Test paths downgrade error → warning and warning → info. `// cookie-ok` / `# cookie-ok` on same or preceding line suppresses | Adding new cookie-setter libraries (cookie-session, iron-session specific shapes), Go `http.Cookie{Secure: false, HttpOnly: false}`, Java `Cookie.setHttpOnly(false)`, or stronger weak-secret heuristics (entropy-based detection) |
| `src/modules/claude-compliance.js` | AI-output compliance auditor — pairs with `aiHallucination` (invented packages/methods) and `fakeFixDetector` (symptom patches) to form the AI-code-rot triad. Five rule classes: (1) mock-data-in-prod — `John Doe`/`Jane Doe`, `john@example.com`/`jane@example.com`/`test@test.com`/`foo@bar.com`, `Lorem ipsum`, `555-0xxx` phone, `123 Main St`, `password123`/`changeme`, Stripe-test card `4242…` in non-test paths (warning). (2) not-implemented stubs — `throw new Error("not implemented" \| "TODO" \| "unimplemented" \| "stub")`, Python `raise NotImplementedError`, `// TODO: implement` / `// FIXME: implement` (error, info in tests). (3) WHAT-not-WHY comment noise — density signal on AI-scaffold comment shapes (`// Loop through`, `// Check if`, `// Initialize the`, `// Create a new`, `// Function to`, `// Get/Set/Return the`, `// Step N:`); flags at ≥3 hits AND ≥3/200 lines (warning). (4) `: any` / `as any` density — > 5 per 100 lines of TS/TSX (warning — file gave up on types). (5) `@ts-ignore` / `@ts-nocheck` / `@ts-expect-error` density — ≥ 3 per file (warning). Test / fixture / story / mock paths downgrade severity. `// claude-ok` / `# claude-ok` suppresses. `.md`/`.mdx`/`.rst`/`.txt` skipped; minified bundles skipped. Findings feed the memory module's fix-pattern flywheel so every Claude-rot fix sharpens the next scan | Adding new mock-data shapes, new AI comment idioms, language-specific stub patterns (Go `panic("not implemented")`, Rust `unimplemented!()`), or tuning density thresholds |
| `src/modules/feature-flag.js` | Feature-flag hygiene detector — walks JS/TS and Python sources for stale flags collapsed into compile-time constants. Three rule classes: (1) always-true conditional — `if (true)` / `if (1)` / `if (!false)` / `if (!0)` in JS/TS (error: `always-true-if`) and `if True:` / `if 1:` / `if not False:` in Python (error: `py-always-true-if`) — flag flipped permanently on, conditional forgotten. (2) always-false conditional — `if (false)` / `if (0)` / `if (!true)` / `if (!1)` (warning: `always-false-if`) and `if False:` / `if 0:` / `if not True:` (warning: `py-always-false-if`) — dead branch. (3) flag-named const bound to literal — JS `const FEATURE_X = true;` / `const ENABLE_Y = false;` in SCREAMING_SNAKE FEATURE_/ENABLE_/DISABLE_/FLAG_/USE_/SHOW_/HIDE_ prefix (warning: `stale-const`), Python module-level `FEATURE_X = True` (warning: `py-stale-const`). Deliberately restricts const-rule to `const` (not `let`/`var`) to avoid FP on `let hasErrored = false;` local mutable state. String-state tracker blanks out content of single/double/backtick strings so `if (false)` inside docstrings and multi-line prompt template literals does not trigger. Block-comment and line-comment stripped before matching. Minified files (`.min.js`, `.bundle.js`, `.prod.js`) skipped entirely. Test paths downgrade error → warning and warning → info. `// flag-ok` / `# flag-ok` on same or preceding line suppresses | Adding flag-API-vendor-specific detection (LaunchDarkly / Unleash / Split.io / Flagsmith / Optimizely / ConfigCat call-site patterns), stale-flag-age tracking (git blame), or duplicate-flag-string detection across files |
| `src/modules/log-pii.js` | Logging-hygiene / PII-in-logs detector — walks JS/TS and Python sources for the compliance-violation bug that ships in every codebase: `console.log(password)`, `logger.info(req.body)`, `log.debug(JSON.stringify(user))`. Four rule classes: (1) logger call (`console.{log,debug,info,warn,error}`, `logger.*`, `log.*`, winston/pino/bunyan/morgan/fastify.log) with a BARE sensitive identifier argument — password, passwd, pwd, token, apiKey, secret, credential, authorization, accessToken, refreshToken, idToken, jwt, bearer, cookie, session, ssn, creditCard, cardNumber, cvv, cvc, pin, privateKey (error: `sensitive-arg`, error on JS, `py-print-sensitive` on Python). (2) logger call with a BARE object-dump identifier — req, request, body, payload, user, member, account, profile, customer, headers, cookies, authHeader, session, formData (warning: `object-dump` on JS, `py-object-dump` on Python). (3) logger call with `JSON.stringify(x)` where `x` is sensitive or object-dump (warning: `stringify-dump`). (4) template-string interpolation `\`...${x}...\`` where `x` is a BARE sensitive/object identifier — the closing `}` must be directly after the identifier, so `${auth.type}` (safe label access) is correctly NOT flagged (error: `sensitive-interp` / warning: `object-interp`). Block-comment / line-comment / Python `#` and triple-quoted docstrings stripped before matching. Test paths downgrade error → warning and warning → info. `// log-safe` / `# log-safe` on same or preceding line suppresses | Adding new logger libraries, new sensitive-identifier names (pgp, ssh-key, mfa, otp), tuning the object-dump identifier list, or extending suppression markers |
| `src/modules/money-float.js` | Money / currency float-safety detector — walks JS/TS and Python sources for the "store-money-in-float" anti-pattern that causes `$0.01 * 1_000_000 = $9999.99...` accumulation drift and regulator-attention-grade rounding fraud. Flags: JS money-named variable (`price`, `total`, `amount`, `tax`, `fee`, `subtotal`, `balance`, `discount`, `usd`/`eur`/`gbp`/`jpy`/`cad`/`aud`/`nzd`/etc.) assigned from `parseFloat(...)` / `Number(...)` (error: `js-parse-float`), class/object property form `this.amount = parseFloat(...)` (error: `js-parse-float-prop`), Python money-named variable assigned from `float(...)` (error: `py-float-cast`), and JS `.toFixed(0)` / `.toFixed(1)` on any money-named receiver (warning: `insufficient-precision` — sub-cent rounding bug). Safe-harbour: if the file imports a known decimal library (decimal.js / big.js / bignumber.js / dinero.js / currency.js / money-math / cashify / `new Decimal()` / `new Big()` / `new BigNumber()` / `Dinero()`) or the Python `decimal` stdlib (`from decimal import Decimal`, `import decimal`), the float-cast rules don't fire. Block-comment, line-comment, Python `#` and triple-quoted docstrings stripped before matching. Test paths downgrade error → warning. `// money-float-ok` / `# money-float-ok` on same or preceding line suppresses | Adding new currency codes, money-named identifiers, decimal-safe libraries, or language backends (Go `float64` on money, Java `double`) |
| `src/modules/redos.js` | ReDoS / catastrophic-regex detector — walks JS/TS/Python sources and extracts regex patterns from literal form (`/pattern/flags`), constructor form (`new RegExp("...")` / `RegExp("...")`), and Python `re.compile` / `re.match` / `re.search` (both `r"..."` raw and `"..."` regular). Constructor-form patterns are unescaped one level so `"\\d+"` is analysed as `\d+`. Tests for three shape-based rules: nested quantifier where the inner element can match empty or has its own quantifier (error: catastrophic backtracking, `(a+)+`, `(.*)*`, `(?:[abc]+)*`), alternation with overlapping branches inside a quantified group (error: `(a|a)*`, `(\d|\d+)*`), and greedy `.*`/`.+` with unanchored polynomial backtracking (warning). Plus one data-flow rule: `new RegExp(req.*.*)` / `RegExp(userInput)` etc. — user-controlled regex construction (error, CWE-1333 injection). Line / block / Python hash comments are stripped before extraction. Test paths downgrade error → warning. `// redos-ok` on same or preceding line suppresses | Adding new regex-source forms (tagged templates, .sregex), new catastrophic shapes, new taint sources |
| `src/modules/pr-size.js` | PR-size enforcer — resolves a git diff against a base ref (config.against, or auto-detect via staged / working-tree / HEAD~1), parses `git diff --numstat` output (with fallback to unified-diff bodies, including numstat rename shapes `old => new` and `src/{a => b}/file`) and enforces four independent limits: total files (soft 50 / hard 100 — warning / error), total lines added+removed (soft 500 / hard 1000), per-file lines (soft 300 / hard 500), and top-level directory sprawl (warning at >3, catches mixed-concern PRs). Auto-excludes lockfiles (package-lock, yarn.lock, pnpm-lock, Gemfile.lock, Cargo.lock, poetry.lock, composer.lock, go.sum, mix.lock, flake.lock), build output (`dist/`, `build/`, `out/`, `.next/`, `coverage/`, `node_modules/`, `vendor/`, `target/`, `bin/`), minified/bundled files (`*.min.*`, `*.bundle.*`), snapshot tests (`*.snap`), and source-maps (`*.map`). Summary line always fires (info). No-op outside a git repo or when no diff is available | Adding new exclusion patterns, new thresholds, or a new diff-parse form |
| `src/modules/homoglyph.js` | Homoglyph / Unicode-lookalike detector — flags bidirectional-override / isolate characters (U+202A..U+202E, U+2066..U+2069) as Trojan Source attack shape (error, CVE-2021-42574), Cyrillic / Greek letters embedded inside otherwise-Latin identifiers (error: supply-chain / code-review bypass vector; covers `а` U+0430, `е` U+0435, `о` U+043E, `р` U+0440, `с` U+0441, `х` U+0445, `у` U+0443, `ѕ` U+0455, Greek `ο` U+03BF, `ρ` U+03C1, etc.), zero-width chars U+200B/U+200C/U+200D/U+2060/U+FEFF mid-file (warning: identifier-shadow vector), and other non-printable control chars (warning). Identifier scan uses a string-and-comment stripper so translation-string contents don't false-positive. Locale paths (`locales/`, `i18n/`, `lang/`, `translations/`, `intl/`, `l10n/`), locale extensions (`.po`/`.pot`/`.xliff`/`.arb`/`.mo`), and doc extensions (`.md`/`.mdx`/`.rst`) are exempt. BOM on the first byte of the first line is allowed | Adding new lookalike letters, locale-path patterns, or control-char allowlist |
| `src/core/host-bridge.js` | Abstract `HostBridge` base, bridge registry (`createBridge`/`registerBridge`), canonical commit-status vocabulary, shared PR/MR markdown formatter | Before adding a new host integration or touching cross-host logic |
| `src/core/github-bridge.js` | Concrete `GitHubBridge` extending `HostBridge` — GitHub-specific REST calls, circuit breaker, retry, JWT auth | Anything GitHub-specific; prefer `HostBridge` for cross-host work |
| `bin/gatetest.js` | CLI flags, help text, watch mode | Adding CLI features |
| `website/app/api/scan/run/route.ts` | The actual scan execution | Changing scan logic |
| `website/app/scan/status/page.tsx` | Live scan page | Changing scan UX |
| `website/app/api/checkout/route.ts` | Stripe checkout creation | Changing payment flow |
| `website/app/page.tsx` | How website sections compose | Changing page structure |
| `website/app/globals.css` | Dark theme, animations | Changing visual style |
| `integrations/github-actions/gatetest-gate.yml` | CI gate shipped to protected platforms | Any change to protection workflow |
| `integrations/husky/pre-push` | Local pre-push gate for protected platforms | Any change to local enforcement |
| `integrations/scripts/install.sh` | One-command installer into a protected repo | Any change to install flow |
| `tests/integrations.test.js` | Tripwire that prevents silent removal of protection | DO NOT modify without Craig auth |
| `src/modules/base-module.js` | `_collectFiles` (the ONE file walk — honours `--diff`, excludes, `_respectsIncremental`), `_isTestPath` / exported `TEST_PATH_RE` | Adding a walk or a test-path test anywhere — don't; import these |
| `src/core/ssrf-guard.js` + `src/core/guarded-fetch.js` | **The one SSRF boundary for a URL a customer or a scanned repo supplied.** `ssrf-guard` is the validator (scheme, hostname shape, DNS, every resolved address against private / loopback / link-local / metadata / IPv6 ranges, strict IPv4 parse; fails closed) plus the connect-time `guardedLookup` / `literalHostBlockReason` / `NODE_EGRESS_GUARD` for node:http fetchers. `guarded-fetch` (shim `website/app/lib/guarded-fetch.js`) follows redirects itself and re-runs the validator on EVERY hop (hop cap 5, http(s) only, credentials dropped when a redirect leaves the origin). `fetch(url, { redirect: 'follow' })` on such a URL is a bug. A module reaches a private address only when the runner set `hosted === false` (`BaseModule#_egress`); undefined is guarded. Known gap: fetch-based paths have no connect-time pin (resolve-then-connect window), needs an undici Agent | Fetching ANY URL a customer, a repo config or a page supplied |
| `src/core/route-grammar.js` | One answer to "is this file an HTTP handler / is session middleware in play" across Express, Fastify, Hono, Koa, Nest, Next, CJS+ESM | Any module that gates a rule on "this looks like an API" |
| `src/core/scan-scope.js` | Illustration / harness directory definitions shared by every module | Downgrading or skipping by directory |
| `src/core/ignore-file.js` | `.gatetestignore` grammar, matcher, and `suggestLine` (the exact line offered beside a finding, verified against the matcher) | Changing suppression or the hint |
| `src/core/report-provenance.js` | Report provenance, findings digest (shared with the determinism gate), HMAC signature, `verifyReport` | Changing the JSON report or `gatetest verify-report` |
| `src/core/ci-run-url.js` | The Actions run URL / `gatetest replay` command printed under a blocked gate | Changing CI-facing output |
| `src/reporters/sarif-reporter.js` | SARIF level = the level the GATE used; security-severity banded by effective level; suppressed findings dropped | Anything Code Scanning will show |
| `website/app/lib/changed-lines.js` | Line-level PR attribution (Myers diff, edit cap) — `inDiff` vs `inChangedFile` | Changing what "in this change" means |
| `website/app/lib/github-callback.js` | The PR comment: ranked findings, attribution tags, "not checked" disclosure, the `@gatetest ignore` reply | Any change to what a reviewer reads |
| `scripts/real-world-precision.js` + `reliability-corpus/real-world.json` | The precision gate: pinned third-party repos, ceilings that only ratchet down, `--write-json` for `/precision` | Any rule change — run it |
| `scripts/determinism-check.js` | Same tree, same findings; `fingerprint` shared with provenance | Any runner / walker / module file-set change — run it |
| `scripts/generate-build-info.js` | Build stamp + per-page git dates for `/compare/*` (`pageUpdated`) | Adding a page that must carry a date |

---

## ENVIRONMENT VARIABLES (production host — Tallrig; see `docs/deploy/VAPRON-DEPLOY.md`)

**Where values live (ADR-007, 2026-10-31):** GateTest's own encrypted vault, edited at `/admin/secrets`, is the single source of truth for runtime secrets; it renders `platform.env`, the web unit's last `EnvironmentFile=`. Tallrig and Merjax (formerly Gluecron) hold none and nothing is pulled from them. Load order for the web unit: `.env.local` (bootstrap only) → legacy `tallrig.env` (migration shim, absent once `scripts/deploy/import-tallrig-env.js` has run) → `platform.env`. Runbook: `docs/ops/secrets-panel.md`; decision: `docs/plans/ADR-007-secrets-platform-separation.md`.

**Migration numbers (2026-11-17):** versions in `website/migrations/schema/` follow landing order, not plan order. The next PR to land takes the next free number, and every PR that adds a migration re-checks its number against `main` right before it is armed. The runner (`website/app/lib/migrate/runner.js`, `listMigrations`, lines 72 and 78) refuses a duplicate version and a gap, so a clash fails the PR's CI on the head merged onto main and the merge-train batch, never silently. Do not reserve numbers in plans. `tests/db-migrate-runner.test.js` lists the real directory and asserts it is clean.

| Variable | Purpose |
|----------|---------|
| `STRIPE_SECRET_KEY` | Stripe API (sk_live_... or sk_test_...). No publishable key is read anywhere — checkout is Stripe-hosted (server-created session + redirect), so there is no Stripe.js on the client |
| `NEXT_PUBLIC_BASE_URL` | **The one variable that decides the domain** (default `https://gatetest.io`). Every canonical, OG URL, sitemap entry, IndexNow submission, Stripe return, OAuth redirect, badge snippet and bot User-Agent derives from it. Inlined at BUILD time — changing it needs a rebuild, not a restart |
| `GATETEST_PUBLIC_BASE_URL` | Server-side alias for the above; lower precedence. Set both to the same value |
| `GATETEST_ENGINE_WORKER_HEAP_MB` | Hosted engine only. `--max-old-space-size` of one engine CHILD PROCESS, a positive integer in MB, default 512 (`website/app/lib/scan-memory-budget.js`, the one home of the box's memory budget). The hosted engine runs in a spawned process (`runFullEngineInChild`, `engine-child.js`), never in a worker thread and never in the web process: on Node 22 a single large allocation overshoots a thread's heap limit and V8 aborts the whole web process (KI 221). **Protocol:** the parent writes the files to the job's own temp directory and sends ONE JSON line (a path, no file text) on the child's stdin, which then stays open (closing it ends the child); the child answers on fd 3, one bounded JSON line per message (a line over 1 MiB kills the child: Node's IPC channel cannot bound a message before it parses it); its result is a file in that directory, capped at 16 MB and trimmed in a stated order (details beyond 50 per module, findings beyond 200, run notes; said in `engineMeta.resultTruncated` and the coverage note), which the parent `lstat`s (a FIFO or link is refused), opens `O_NOFOLLOW and O_NONBLOCK`, reads at most cap+1 bytes of, bounds by structural tokens (0.11 per byte, 1M) before parsing, and shape-checks. The child gets an explicit minimal environment (`engineChildEnv`), stderr capped at 64 KB, a memory heartbeat, its own process group (killed at settle, so a grandchild holding a pipe dies with the scan), `oom_score_adj` 500, and ignores SIGTERM. **Every way a child can fail to answer is not checked with a reason and the engine is never run in the web process:** `engine:out-of-memory` (V8 banner, or a SIGKILL/abort with the cgroup's `oom_kill` counter up or the last heartbeat at 60% of the limit; an operator's kill -9 is `crashed`), `engine:timeout`, `engine:result-too-large` (terminal for the queue) and `engine:memory-budget` (deferred), `engine:could-not-start`, `engine:crashed` (retried by the queue's normal attempts). While the process is shutting down an abnormal end does not settle: the shutdown gives the attempt back. **The plan** (`scan-memory-live.js`) is made at every scan start from the process's OWN cgroup (`/proc/self/cgroup`, `memory.max` and `memory.high` up the path) and the web process's RSS: two children when two fit under 92% of `memory.high`, else one, else the scan waits or defers; `/api/platform-status` `memory` shows it and `unitApplied`. Arithmetic for the old and the new unit: docs/deploy/PULL-DEPLOY.md, "The unit file". Pinned by `tests/scan-oom-isolation.test.js` |
| `GATETEST_HOSTED_PARALLEL` | Hosted engine only, opt-in, default OFF (serial). A positive integer (max 32) runs the hosted scan's modules through the runner's bounded parallel pool with that concurrency. Measured 2026-11-20 on one worker thread: no speedup (serial 64.5 s, c2 72.2 s, c4 70.0 s), so it stays off until modules run on more than one thread. Code: `hostedParallelOptions` in `website/app/lib/cli-engine-runner.js` |
| `GATETEST_BADGE_ORIGIN` | Origin for NEWLY generated badge/embed snippets only. Leave unset — tracks the base URL. Cannot migrate badges already pasted into customers' READMEs |
| `GATETEST_SUPPORT_EMAIL` | Public support mailbox (default `support@gatetest.io` — mail moved to gatetest.io on 2026-09-11 once Resend verified the domain and MX delivered; the mailboxes that exist are `admin@`, `support@`, `billing@` — there is no `hello@`) |
| `STRIPE_WEBHOOK_SECRET` | Stripe webhook signing |
| `GLUECRON_BASE_URL` | Merjax deployment URL (default https://gluecron.com) |
| `GLUECRON_API_TOKEN` | Merjax PAT (scope: `repo`, format `glc_<64hex>`) |
| `ANTHROPIC_API_KEY` | Claude API for AI review |
| (no second provider) | GateTest calls one model provider, Anthropic (owner, 2026-11-22). The Forensic "consensus" option and its second-provider client (`OPENAI_API_KEY`) were retired: a request that sets `consensus` is answered with `consensus.skipped` and "consensus is not available". `tests/one-ai-provider.test.js` fails if another provider's host, SDK import or key name reappears in runtime code. |
| `GATETEST_ADMIN_PASSWORD` | Admin console password for `/admin` (bypasses Stripe) |
| `CONTINUOUS_AI_BUDGET_USD` | Monthly Claude AI-review allowance per Continuous subscription (default 10) |
| `GITHUB_CLIENT_ID` | GitHub OAuth App client ID — enables customer "Sign in with GitHub" at `/dashboard` |
| `GITHUB_CLIENT_SECRET` | GitHub OAuth App client secret — pairs with GITHUB_CLIENT_ID |
| `GOOGLE_CLIENT_ID` | Google OAuth Client ID — enables customer "Continue with Google" sign-in at `/dashboard` via `/api/auth/google` |
| `GOOGLE_CLIENT_SECRET` | Google OAuth Client secret — pairs with GOOGLE_CLIENT_ID; redirect URI `{NEXT_PUBLIC_BASE_URL}/api/auth/google/callback` must be registered in Google Cloud Console |
| `GLUECRON_OAUTH_CLIENT_ID` | Gluecron OAuth app client ID — enables customer "Sign in with Gluecron" on `/login` via `/api/auth/gluecron` (PKCE S256, scope `read:user`). Register the app at gluecron.com/settings/applications/new with redirect URI `{NEXT_PUBLIC_BASE_URL}/api/auth/gluecron/callback`. The button is absent until this is set |
| `GLUECRON_OAUTH_CLIENT_SECRET` | Optional — with it the token exchange uses client_secret_post + PKCE; without it GateTest is a public client with PKCE only (both accepted by Merjax) |
| `GLUECRON_OAUTH_BASE_URL` | Optional — where Gluecron's OAuth server lives. Falls back to `GLUECRON_BASE_URL`, then `https://gluecron.com`. Endpoints are discovered from `/.well-known/oauth-authorization-server` once per process (5 s), fixed URLs if unreachable (`website/app/lib/gluecron-oauth.js`) |
| `SESSION_SECRET` | Random 40+ char secret — AES-256-GCM encrypts customer session cookies |
| `SLACK_WEBHOOK_URL` | Default Slack Incoming Webhook URL — scan results posted here when no per-request webhook provided |
| `SLACK_SIGNING_SECRET` | Slack App Basic Information → Signing Secret — verifies `/gatetest` slash command requests |
| `GATETEST_INTERNAL_API_KEY` | Optional Bearer token for the Slack slash-command route when calling `/api/v1/scan` internally |
| `RESEND_API_KEY` | Resend.com API key — weekly digest emails to Continuous subscribers (sender is `DEFAULT_FROM` in `website/app/lib/digest-mailer.js`). Optional: if not set, email delivery is silently skipped; Slack digests still fire via `SLACK_WEBHOOK_URL`. |
| `RESEND_FROM` | Override the From address for digest emails (default: `DEFAULT_FROM` in `website/app/lib/digest-mailer.js`) |
| `GATETEST_API_KEY` | *(MCP server env, not Vercel)* Premium MCP subscription key (`gtmcp_<64hex>`, 70 chars). Set in the MCP server's environment. Unlocks premium tools in `bin/gatetest-mcp.mjs`. Free tools work without it. |
| `CRON_SECRET` | Cron-endpoint auth — the box's systemd timers send `Authorization: Bearer <value>` to `/api/scan/worker/tick` (~2 min) and `/api/watches/tick` (~5 min). **Both endpoints fail closed without it (KI #57e), and the only drivers are the box's systemd timers and queue-drain service (`scripts/deploy/systemd/`, KI #41).** |
| `GLUECRON_API_TOKEN` (estate sweep) | The nightly estate sweep (ADR-012) reads each registry repo's head with this token and POSTs `/api/estate/sweep` (`CRON_SECRET`-authed) from `gatetest-estate-sweep.timer`, 03:30 UTC. The repo list is `website/app/data/estate-repos.json`; estate scans feed the flywheel with `source=estate` (customer scans do not). |
| `GATETEST_APP_ID` | GitHub App ID for the dual-host GitHub Marketplace distribution flow — backs the JWT (RS256) auth described above. |
| `GATETEST_PRIVATE_KEY` | GitHub App private key (`.pem`) — pairs with `GATETEST_APP_ID` for JWT signing. |
| `GATETEST_WEBHOOK_SECRET` | GitHub App webhook payload signature verification. |
| `GATETEST_APP_TRUST` / `GATETEST_APP_TRUSTED_REPOS` | Standalone App server (`npm run app`), operator-only: every scan runs `GATETEST_TRUST=untrusted` unless `GATETEST_APP_TRUST=trusted` (all repos) or the repo is listed (`owner/name,...`) in `GATETEST_APP_TRUSTED_REPOS`. Never derived from the scanned tree or the webhook. A trusted scan runs the repository's own tests, lint and custom modules with the server's environment (minus the four App secrets), so list only repositories whose every contributor is trusted with that environment. |
| `GATETEST_APP_GIT_BASE` | Standalone App server clone host (default `https://github.com`); a test seam for local bare repos. |
| `GATETEST_REPORT_SIGNING_KEY` | Optional (≥16 chars). When set, every JSON report's `provenance` block (engine, runtime, modules ran/skipped/deferred, suppression state, SHA-256 of the canonical findings) is HMAC-SHA256 signed; `gatetest verify-report <file>` checks the signature and that the findings still match the digest. Unset → the report says `signature.unsigned` explicitly. Engine-side, not website-only: set it wherever reports are produced for an auditor. |
| `GATETEST_GITHUB_TOKEN` | Fallback GitHub token used where the App installation token isn't available. |
| `GIT_HOST` | `HostBridge` selector — `github` or `gluecron`, see the STRATEGIC DIRECTION section of CLAUDE.md. |
| `GITLAB_CLIENT_ID` / `GITLAB_CLIENT_SECRET` | GitLab OAuth App credentials (parallel to the GitHub OAuth pair above). |
| `GITHUB_OAUTH_REDIRECT_URI` | Explicit override for the GitHub OAuth callback URL when it can't be derived from `NEXT_PUBLIC_BASE_URL`. |
| `GATETEST_ADMIN_USERNAMES` | Comma-separated allowlist of admin usernames for `/admin` (pairs with `GATETEST_ADMIN_PASSWORD`). |
| `GATETEST_ADMIN_EMAILS` | Comma-separated admin email addresses. A customer sign-in (Google, GitHub, Merjax, email + password) whose provider-verified address is listed is the admin. An entry with `@` in `GATETEST_ADMIN_USERNAMES` counts the same way (`website/app/lib/admin-allowlist.ts`). |
| `GLUECRON_API_URL` / `GLUECRON_TOKEN` | Fallback aliases for `GLUECRON_BASE_URL` / `GLUECRON_API_TOKEN` above — read by `integrations/gluecron/client.ts` (the `HostBridge` abstraction), NOT by `website/app/lib/gluecron-client.ts` (a different, similarly-named file the website route uses directly). Both files exist; don't assume one covers the other when auditing this connection — confirmed 2026-07-20 after an initial audit pass wrongly flagged these as dead by checking only the website-side file. |

---



## HOSTED SCAN PATH (2026-08-18 — read before touching any /api/scan/* route)

Every hosted scan — `/api/scan/run`, the worker tick behind the GitHub App /
Merjax webhooks, the Stripe `checkout.session.completed` job, `/api/v1/scan`
— goes through TWO shared pieces, and only those:

| Piece | File | Rule |
|---|---|---|
| Repo loading | `website/app/lib/gluecron-client.ts` → `loadRepoFiles()` (uses `repo-snapshot.js`) | ONE archive download (credentialed → anonymous → per-blob API fallback). Default cap 4,000 text files for engine tiers, 60 for the in-memory quick tier. Never re-add a "read 50 files through the Contents API" loop. |
| Engine choice | `website/app/lib/scan-engine-dispatch.ts` → `runEngineForTier()` | quick/quick_shadow → in-memory `runTier` (23 TS modules, the free funnel); **deterministic** / full / scan_fix → CLI engine `full` suite via `cli-engine-runner.js`; nuclear → `nuclear` suite. `deterministic` = full engine with the Anthropic-calling modules skipped (`AI_ENGINE_MODULES`, asserted against `src/` by `tests/helpers/ai-module-names.js`). |

The worker's default tier is `deterministic` (was `quick`), it scans the
pushed SHA (`runScan(repoUrl, tier, { ref })`), and responses carry
`coverage { filesAnalysed, filesInRepo, truncated, engine }` so a customer can
see how much of the repo the engine actually saw. `tests/scan-engine-dispatch.test.js`
fails the suite if any path bypasses the dispatcher.
The dispatcher derives `licensedModules` from the scan's tier (`website/app/lib/licensed-entitlement.js`); Quick and the free public-repo PR path carry none, and the comment and status page say so.

**Why:** until 2026-08-18 only `/api/scan/run` bridged to the real engine; the
worker/Stripe/v1 paths ran the 23-module in-memory re-implementation on a
50-file sample at HEAD, and even `/api/scan/run` read 50 files with 12
extensions — a $399 Forensic scan of a 2,000-file repo analysed ~2.5% of it.

### The paid fix worklist (Craig 2026-11-22; `website/app/lib/paid-fix-worklist.js`)

`/api/scan/fix` fixes only findings that belong to the stored scan the customer paid for. For a
paid checkout session (not the admin path, not a hosted-MCP key) the route, after the payment and
the repository binding and **before the single-use claim and any model call**:

1. reads the `scans` row of the session (`SELECT repo_url, status, results FROM scans WHERE session_id`, the row
   `/api/scan/status` reads; Stripe metadata holds counts only, so it can never supply findings);
2. refuses unless that row's repository equals the repository the session was bought for (403 `scan_other_repo`);
3. builds the worklist from the stored findings (`issue-extractor.ts`, one identity `findingIdOf(module, file, line, message)`,
   listed beside each stored finding by `/api/scan/status`). `findingIds` narrows it; no selection fixes all of it;
4. refuses an id not in the stored scan, per item and named in the answer (`refusedFindings`); with nothing valid left
   it answers 400 `no_valid_findings`: nothing claimed, nothing charged, no model call;
5. answers 503 `not_checked` (`Retry-After`) when the row is missing, unfinished or unreadable: it never falls back to the client's list;
6. for one release still accepts an old client's `issues` list: the text is ignored, each item is matched by (module, file, line)
   to the stored finding, which is what is fixed, and the answer carries `legacyIssueList`.

7. reads **nothing else about findings or files from the client**: `issues`, `originalFindingsByModule` and
   `originalFileContents` are replaced (worklist, the stored scan's own detail lines, and none, so the hydrator reads the
   repository itself). Admin and hosted-MCP callers keep supplying their own.

`tests/paid-fix-stored-findings.test.js` pins it, with the model's network edge stubbed and asserted untouched on every refusal.

**Diff scope and the bounded-neighbour scope (ADR-020).** A pull-request scan checks the changed files plus
their one-hop neighbours (`src/core/diff-scope.js` `expandOneHop`). When that set is over the limit
(`diffScopeLimit`, `min(150, 25% of files)`) it is no longer abandoned for a whole-repository run, which
nothing could attribute to the change: every changed file stays and the nearest neighbours fill the rest
(ranked by how many changed files each is tied to, then path, so the same input gives the same set). The
scope is declared, never hidden: `engineMeta.diffScope` carries `kind: 'bounded-neighbours'`,
`neighboursChecked` and `neighboursTotal`, and its sentence reads "M of N one-hop neighbours checked
(nearest by import distance)" on the PR comment, the commit status text and the Merjax callback. A bounded
scope is a defined scan scope, the same kind of thing as the one-hop set, not a partial scan: every module
ran over a stated file set, so it posts the normal verdict (`failed` for a blocker in a changed file,
`passed` otherwise). The "partial never posts success" rule (#9773) stays for scans where modules did not
complete; `error` stays for a changed set that is truly unknown.

---

## SCAN TELEMETRY: WHAT IS SENT

One record per scan (`src/core/scan-telemetry.js`, ingest `POST /api/telemetry/scan`): built-in module and suite names, integer counts, gate status, duration, source and surface, a random per-scan id, and per-rule `{ id, fired, silenced }`. Never code, paths, finding text, repository names or anything else read from the scanned tree.

- **Rule ids are CLASS ids.** A finding's identity can embed the scanned repository (`dependencies:wildcard:bundler:solid_queue`); the record carries its class (`dependencies:wildcard:bundler`). One definition: `classRuleId` in `src/core/rule-identity.js`, the longest prefix listed in `src/core/rule-class-ids.json`. `scripts/generate-rule-class-ids.js` reads that list off the id literals in `src/`; an id with no listed prefix is dropped. After adding or renaming a rule id run `node scripts/generate-rule-class-ids.js --write` (`tests/rule-class-id.test.js` fails on a stale list).
- **Every exit applies it** (and leaves out custom modules, and sends a custom suite as `custom`): the recorder (so the local buffer), the uploader (lines an older version buffered), the server (`scan-telemetry-sanitize.js` refuses an id that is not a class id, `rulesRefused`), and the `/noise` aggregates (rows an older client stored).
- **Fields are an allow-list.** `src/core/telemetry-record.js` rebuilds the record and each module row field by field; source, surface, suite and gate status come from fixed sets. The recorder, the uploader and the server read that one file.
- **A pooled class is no rule.** A bare root (`secrets`) or a prefix of other ids stands for several rules (`isPooledClass`): never a field demotion, never on `/noise` (counted there as `pooled`).
- **No list, nothing sent.** If `rule-class-ids.json` is missing or does not parse, scans run as usual and demotion uses exact full ids; the recorder and uploader send nothing and keep the buffer, and the ingest and noise routes answer 503 "rule class list not checked".

## USAGE LEDGER (2026-09-16 — the customer's usage meter; the Fifty, move 51)

Until 2026-09-16 a customer could see nothing about their own usage: no ledger,
no dashboard view, no CLI command. The foundation is one append-only table and
one read API; the dashboard page, `gatetest usage`, the editor status bar and
ceiling alerts are the follow-ups (move 51 in `docs/THE-FIFTY.md`).

| Piece | File | Rule |
|---|---|---|
| Store | `website/app/lib/usage-ledger.js` | Table `usage_events` — `id, occurred_at, account_key, surface, repo, suite, modules_run, findings_total, findings_blocking, ai_calls, tokens_in, tokens_out, usd_estimated, key_owner, model_tier, scan_id, tier`. Schema is created idempotently on first use (`CREATE TABLE IF NOT EXISTS` + `CREATE INDEX IF NOT EXISTS` + `ADD COLUMN IF NOT EXISTS`), the same pattern as `continuous-subscription-store.js`; the caller injects the `sql` tagged template (`getDb()` in routes, a recorder in tests). No new env var — it rides `DATABASE_URL`. |
| Identity | `accountKeyForEmail` / `resolveAccountKey` / `accountKeysForApiKey` | **`account_key` is `em:<sha256(salt\|lower(email))>`** — the customer's e-mail is the one identity every surface shares (`api_keys.customer_email`, `mcp_subscriptions.customer_email`, `continuous_subscriptions.customer_email`, the OAuth session `payload.e`, the Stripe checkout `customer_details.email`), so keying on it gives one view across web, hosted fix, push and REST; hashing keeps PII out of the table. When no e-mail is known the row is still written under a namespaced fallback (`stripe:<cus>`, `apikey:<id>`, `checkout:<cs>`, `org:<host>/<owner>`). The read side queries every key the caller owns and nothing else. |
| Writers | `/api/scan/fix/route.ts` (surface `hosted-fix`, tracker tokens + price-table USD, `key_owner` from the BYOK flag, written once after `budgetSummary` and once on the 402 budget-exceeded path) · `/api/scan/run/route.ts` and `scan-executor.ts` `runScanJob` (surface `web`; `ai_calls` 0 for deterministic scans, the AI module's `costUsd`/`tokensIn`/`tokensOut` when it ran) · `scan-worker.js` via the injected `usageStore` (surface `push`, Continuous subscriber e-mail → Stripe customer → repo org) | **Best-effort by contract.** `recordUsageIfConfigured` never throws: no `DATABASE_URL` → no-op; any failure → one `console.warn`, the customer's scan/fix result is untouched. Rows carry `owner/name` only (`redactRepo`), never a URL, token or key. BYOK rows keep the same tokens and estimated USD as GateTest-paid rows, flagged `key_owner='byok'`. `model_tier` is `standard` / `deep`, never a model id. |
| Read API | `GET /api/v1/usage` (`website/app/api/v1/usage/route.ts`) | Authenticated exactly like `POST /api/v1/scans` (`authenticateApiKey`; 401 missing/invalid, 403 revoked). Query `from` / `to` (ISO; default last 30 days, max 366). Returns `{ summary, series, bySurface, recent, nextCursor }` — totals incl. `usdGatetestPaid` / `usdByok`, a gap-filled per-UTC-day series, per-surface breakdown, newest-first events. The framework-free logic is `handleUsageRequest`; `summarizeUsage` / `listUsage` (keyset pagination on `id`) are the primitives. |
| Tests | `tests/usage-ledger.test.js` | recorder-backed: row written, aggregation (tokens / USD / per surface / per day, BYOK flagged), pagination, the writer swallowing a ledger error, 401 with no DB touched, and source contracts pinning the route wiring. |

Surfaces: `web`, `action`, `mcp`, `cli`, `vscode`, `hosted-fix` (Craig's six) plus
`push` (webhook scans drained by the worker) and `api` (`POST /api/v1/scans`) so
hosted work the customer did is never hidden from their meter. The local
surfaces (`action`, `mcp`, `cli`, `vscode`) have no writer yet — they run on the
customer's machine and will report through the existing telemetry upload when
the follow-ups land.
