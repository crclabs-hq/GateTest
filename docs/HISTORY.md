# GateTest History

Completed build plans, shipped specs, version changelogs, and resolved Known Issues.

> Split out of CLAUDE.md (the Bible) 2026-07-07 to keep every session's context lean.
> The Bible holds rules + current truth; this file holds the detail. Nothing was deleted.

## 2026-11-26 — v1.64.1 prepared (@gatetest/cli 1.64.1, @gatetest/mcp-server 1.3.1)
Craig approved the v1.64.1 release on 2026-11-26. Not on npm until the tag `v1.64.1` is pushed after merge (`.gluecron/workflows/publish.yml`).

**Why now:** supersedes the unpublished `v1.64.0` tag (which predated the proprietary license cleanup) so npm publishes `@gatetest/cli` 1.64.1 and `@gatetest/mcp-server` 1.3.1 with the proprietary `LICENSE` and cleaned package metadata (#10479), plus aligned hosted Free/Quick Scan checks (#10480).

**Also shipped since v1.64.0 prepared:** proprietary license alignment across CLI, MCP server, VS Code extension, and site copy (#10479); hosted Free/Quick Scan module honesty (`syntax, dependencies, secrets, codeQuality`, #10480); eight customer CLI fixes (#10267); private-repository visibility isolation; diff-scoped estate PR scanning and worker memory isolation (#9975, #10070, #10147, #10246).

**Packages:** `@gatetest/cli` 1.64.1 and `@gatetest/mcp-server` 1.3.1 (still requiring `@gatetest/cli` `^1.62.0`, never the version being released).

## 2026-11-21 — Box 161 deploy path: second retirement step (the chained leftovers)
**Removed:** `scripts/deploy/switch-proxy.sh`, `scripts/deploy/systemd/gatetest-web@.service`, the blue/green branch of `blue-green-restart.sh` (the file keeps its name and is now `systemctl restart gatetest-web`, used by `secrets-apply.sh`), the template copy in `install-pull-deploy.sh`, the template install and the `rm` of it in `install-secrets.sh` / `bootstrap.sh`, and `pull-deploy.sh`'s blue/green mode (it always deploys in place now). `install-secrets.sh` reads the vault owner from `infra/systemd/gatetest-web.service`.

**Re-derived, not dropped:** the medic's secrets-apply bound (`website/app/lib/medic/cases.js`) is the pull-deploy lock wait (1800 s) plus the web unit's `TimeoutStopSec` (30 s), 1830 s, both read from the repo by `tests/helpers/deploy-apply-waits.js`; the inventory still fails on any new curl, sleep, flock or blocking command in `secrets-apply.sh` or the restart script. The bind-host truth in `scripts/ops/doc-truth.js` reads `infra/systemd/gatetest-web.service` (`-H 127.0.0.1`); `CLAUDE.md` now states `binds 127.0.0.1:3000`. The `10.0.1.1:3000` defaults in `tick.sh`, `queue-drain.js` and `deploy-drain.js` are `127.0.0.1:3000`; the drop-ins stay. The test file `tests/blue-green-restart.test.js` became `tests/restart-in-place.test.js`.

**Left as dated records:** `docs/deploy/JARVIS-WEB-DEPLOY.md` and `docs/deploy/DOMAIN-FAILOVER-IO.md` (2026-07 box-161 deploy and outage runbooks), the entries above, and the plan, handoff and audit documents (one exception: `docs/plans/build-plan.json` GT-3.1 named the deleted template as a path, which `tests/build-plan.test.js` requires to exist, so that one citation now names `infra/systemd/gatetest-web.service`).

## 2026-11-21 — Box 161 deploy path: first retirement step
Box 161 was destroyed (Craig 2026-11-02); `gatetest-1` serves. Measured read-only on `gatetest-1` 2026-11-21: 18 `gatetest*` units loaded (web, tick, watches, estate-sweep, queue-drain, pull-deploy and its on-failure unit, secrets-apply, db-backup, db-verify, nftables), no `gatetest-web@` template and no `gatetest-empire-smoke`; `gatetest-pull-deploy` runs with `PULL_DEPLOY_INPLACE=1`.

**Removed:** `scripts/deploy/empire-smoke.sh` and the `gatetest-empire-smoke` service and timer (never installed on `gatetest-1`; the probe `integrations/smoke/empire-smoke.js` and its test stay, run by the estate-probe workflow).

**Fixed:** the deploy drain (`deploy-drain.js`, #9716) defaults to `http://10.0.1.1:3000`, an address that exists nowhere on `gatetest-1`, so the drain would report NOT CHECKED and the restart would not wait. The pull-deploy drop-in now sets `GATETEST_TICK_BASE=http://127.0.0.1:3000`; `tests/new-box-bootstrap.test.js` pins it. The box picks the drop-in up on the next bootstrap or drop-in install.

**Since removed:** `switch-proxy.sh`, `gatetest-web@.service`, the blue/green branch of `blue-green-restart.sh` and `install-pull-deploy.sh`'s template copy were removed in the second retirement step (the entry above), together with the `10.0.1.1` script defaults, which now read loopback.

## 2026-11-21 — Private repositories are private (KI 194, GT-F.252)
Craig, 2026-11-21: "private repos are private that means scores also everything on a private repo needs to be private". Measured: every completed hosted scan was saved to `scan_history` with no visibility and read back without auth by `/api/score`, the `/score/:owner/:repo` page and both badge routes, with no rate limit on `/api/score`. Fix (branch `fix/private-repos-private`): migration 0008 adds `scan_history.visibility` (default `private`; every existing row is private); the worker records the signed webhook's `repository.private` and nothing from a client; the one public read (`getLatestScanForRepo`) filters on `visibility = 'public'` in SQL and on the newest row, so a repository that went private stops being served; a private, unknown or unscanned repository gets the same response, byte for byte; both badges require the repository's latest scan to be public before they read `scans`; `/api/score` takes the site's per-IP limiter (the server-side `/score` page skips it with the cron secret). The adversarial review of the first push added: `/api/stats/public` counts public repositories only, the badges match the exact repository (not a URL suffix), push events carry `repository.private`, the page reads the store instead of calling its own URL with a secret, the badge is exempt from the JSON limit, public responses cache 60 s, and a database without the column leaks nothing and loses no scan (`require-schema.js` no longer lets a refused newer version refuse an older one). Evidence: `tests/private-repos-private.test.js`. Open edges: KI 194.

## 2026-11-17 — v1.64.0 prepared (@gatetest/cli 1.64.0, @gatetest/mcp-server 1.3.1)
Craig approved a release on 2026-11-17. Not on npm until the tag `v1.64.0` is pushed after merge (`.gluecron/workflows/publish.yml`).

**Why now:** the MCP formatters no longer report a PASSED for a licensed module that was requested and did not run: on `scan_local` (explicit modules, compact and full) it reads NOT CHECKED with its reason (#8905, finishing #19550).

**Also shipped since v1.63.0 (`git log v1.63.0..main -- src bin packages`):** the CI-security module gains cache and artifact poisoning, OIDC in an untrusted context, known-compromised actions and any-repo OIDC trust; an "X is absent" check on a partial tree is NOT CHECKED, not a finding; the documentation and docs-site checks resolve root-absolute links and recognise more docs sites; precision fixes for fake-fix, forensicStub, secrets, Ruby (`system-interp` and the masker), retryHygiene, webhookPayload, prSize and ssrf; live-scan body reads are bounded and have a deadline; browser temp directories are removed after an awaited close; the MCP key check posts the key in a JSON body, is rate limited and bounded.

**Packages:** `@gatetest/mcp-server` 1.3.1 carries plain-wording metadata, the support link, the launcher reporting its own version and `@modelcontextprotocol/sdk` ^1.32.2; it still requires `@gatetest/cli` `^1.62.0`, never the version being released.

## 2026-11-17 — Next.js 16.4.1 to 16.4.5: GHSA-mfr8-8qww-v76h resolved
**Resolved:** GHSA-mfr8-8qww-v76h (moderate, CWE-362): information disclosure across root params when a `use cache` function is called through `unstable_cache()`; affects `next` `>=16.3.0 <=16.4.4`. Lowest fix on 16.x is 16.4.5 (`npm audit` offered 16.4.6). `website/package.json` and `package-lock.json` pin `next` exactly at 16.4.5; `eslint-config-next` is unchanged (16.2.10). `npm audit` no longer lists `next`; the Next security nudge is gone from both `next build` and `next build --webpack`.

## 2026-09-14 — Launch-readiness merge (PR #499, main `e101d517`) and the docs truth pass
**What merged (one integration merge, six verified fix branches plus two follow-ups, all landed 2026-09-15 UTC):** #492 WordPress plugin launch blockers (findings render, no key needed, honest $19 offer, zip + CI); #494 the Docker image builds again, stale self-scan badge, dead `.ai` address, guessed-URL 404s, www, module-count labels; #495 the seven Marketplace publish-surface blockers (tarball, a `cli` bin so bare `npx @gatetest/cli` resolves, the `v1` tag, action counts, the `permissions:` block, stale strings, version 1.61.1); #496 bad input stops passing green and the secrets rule stops blocking clean repos (django, got, self); #497 seven false positives closed against django, got and gin, each with the third-party line as its fixture; #498 `npm test` green and deterministic on main (Windows globbing, Node 24 leak reporting, three flaky files, one dead fixture — KI #109 closed); #503 vendor-neutral public copy with `tests/public-copy-vendor-neutral.test.js` as the guard; #504 Vapron → Tallrig (platform-config defaults, `MAIL_PROVIDER=tallrig`, the callback reads the dispatch secret through platform-config, `docs/ops/tallrig-cutover.md`).

**Measured after the merge (2026-09-15):** `node bin/gatetest.js --version` → 1.61.1; `npm view @gatetest/cli version` → 1.61.0 (1.61.1 unreleased, so the bare-npx form is not real on npm yet); `--list` → 121 modules (quick 42 / standard 46 / full 88 / nuclear 96 per `src/core/config.js`); `git rev-parse v1` → `e101d517`; `gatetest.io/api/platform-status` → 1.61.1 at `e101d517`, healthy; `/api/status` → `platform.name` Tallrig, `pointed_at` mixed (the box still dispatches through the `VAPRON_*` aliases); `github.com/marketplace/actions/gatetest-quality-gate` → 404 (not listed).

**Docs truth pass (the PR after #499):** README re-verified command by command — the Marketplace badge pointed at that 404 and now names the `v1` Action; `cd gatetest` after cloning `GateTest` fails on a case-sensitive filesystem → `cd GateTest`; the hosted-scan cap read "50 source files" while `route.ts` reads 60 for Quick and 4,000 for the engine tiers; the Vercel-era "serverless" wording is gone. The Bible's VERSION line says what npm serves; the "v1.61.2" heading no package ever carried is the dated 2026-09-05 entry; two `hello@` lines on the dead domain → `support@gatetest.io`; the MCP-tier paragraph agrees with the pricing table (local server free, `GATED_TOOLS` empty). `editors/vscode/` deleted with its only test (KI #68, extension-tree half — `vscode-extension/` is the one tree; shipping it is still Craig's call, the Fifty #49). Not closed by any of this: KI #105 (Code Scanning categories need an API delete), #107 (admin softening), #110 (cve-feed).

## 2026-09-10 — Legal & security pages rebuilt; production GitHub App wired; Marketplace identity corrected
**Production unblocked (Craig, on the box):** the real private key for GitHub App **3766251** (`gatetest-hq`) replaced the pasted documentation example that had killed App auth since 2026-08-06 (`invalid_placeholders` cleared; `scripts/ops/fire-test-webhook.js` completed a job end to end). `RESEND_API_KEY` set (MCP-tier key delivery). `GLUECRON_EMITTER_SECRET` set on the box and `GATETEST_URL` / `GATETEST_API_KEY` set in Gluecron's Vapron platform secrets — `/api/events/push` went 503 → 401 (authenticating). Lesson recorded in `src/core/github-app-permissions.js`: the website's `getPrivateKey()` needs the raw PEM (single line, `\n`-escaped), never a file path — only the engine's `src/app-server.js` accepts a path.

**Legal set (commit "feat(legal)"):** Terms (30 sections), Privacy (17), Data Processing Addendum (15, SCC Module 2 elections, generated Annex II), Sub-processors, Cookie Policy, rebuilt `/trust`, and RFC 9116 `public/.well-known/security.txt`. Every document is data (`*-content.ts`, all < 300 lines) rendered by `website/app/components/legal/LegalDocument.tsx` (anchor ids, contents list, cross-document footer). Every fact comes from `website/app/legal/_facts.js`; vendor and cookie tables are mapped from `F.SUB_PROCESSORS` / `F.COOKIES`; the GitHub App permission table is generated from `github-app-permissions.js` via `website/app/lib/legal-access-table.ts`. `tests/legal-facts.test.js` fails the suite if a stated retention window, the hosted-unsafe module list, the telemetry opt-out, or the sub-processor list drifts from the code that enforces it, and greps every legal source for DRAFT / TBD / "to be confirmed". The amber "Draft notice" banners and 22 attorney-review JSX comments are gone. Honesty lines held: standard 30-day AI-provider retention (not ZDR); AI-fix paths send complete files; findings retained until deletion is requested; no self-serve delete/export; no sandbox ("we do not execute your code"); no SOC 2 / ISO / pentest claims; Sentry session replay disclosed. Still owed by Craig: registered legal entity + postal address (`LEGAL_ENTITY` / `POSTAL_ADDRESS`), attorney review, and a look at the public commitments introduced (30-day deletion, 5-business-day disclosure acknowledgement, 72-hour GDPR breach notice). Footer and checkout now link the documents; checkout previously linked no legal page.

**Marketplace identity (commit "fix(marketplace)"):** every surface said 3322634 was live and told the operator to delete 3766251. Install button, preflight, docs and the sync test repointed; identity is one import (`APP_SLUG` / `APP_ID` / `appInstallUrl()`) guarded by `tests/github-app-identity.test.js`. Post-install and admin OAuth callbacks redirected to the box's private IP (`10.0.1.1:3000`) — fixed via `siteUrl()`. Preflight gained event / description / over-grant / external_url checks and now reports the live App's real gaps.

**Site fixes (commit "fix(website)"):** `/scan/status` with no id sat at 5% forever (Forbidden #4) — now a failed state; `/docs` 404 → redirects to `/developers`; global `:focus-visible` ring; `X-Powered-By` removed.

**Site shell (commit "feat(website): one site shell"):** Craig, later the same day — *"the design is completely different on every page… the navigation is really bad… this site should be a marketing beast… leading them to our git host Gluecron and the platform of the next decade Vapron."* Measured before the fix (Playwright over all 227 public routes × 3 widths): 208 of 227 pages rendered a dark page surface while home and pricing were light; three different navigation bars; the root layout rendered no header or footer at all. Now: `app/layout.tsx` renders `<SiteHeader/>`/`<SiteFooter/>` once (`components/SiteChrome.tsx`), navigation is one definition (`components/site-nav.ts`: Product · Solutions · Ecosystem(Gluecron, Vapron, /stack) · Docs · Pricing), pages use `PageHero` / `Section` / `StatTiles` and tokens only, dark accent panels use `bg-panel` tokens, the dark theme is opt-in (`data-theme="dark"`) until every component is token-based. Home: Repository / Website / WordPress hero tabs, the Gluecron + Vapron section moved up, a WordPress door added. `tests/site-shell.test.js` guards all of it. Measured after: every route has exactly one header and one footer, no horizontal scroll at 390px, nine click-through journeys green (menus, phone drawer, hero → running playground scan, tier CTA expand, checkout prefill, legal shell, scan-status no-id, install link). `/fixes` no longer 500s when its own API is unreachable.

**Copy fact-check (commit "fix(copy)"):** Craig, after the shell shipped — *"a lot of information on the site is incorrect which you didn't pick up in the render or journeys sweep."* Render and journey passes check layout and links, not truth. Three page-by-page audits checked every factual claim against the engine (registry, module code, `config.js` suites, `checkout-tiers.ts`, `engine-models.js`, the MCP tool list, `site-stats.json`, `legal/_facts.js`). The site had been describing a product we do not ship: a "CVE-feed" module that is not registered, an `authFlaws` module that does not exist, an `install-hook` command, a "blocking" pre-push hook that is advisory, Action inputs and a repo name that are wrong, `npx @gatetest/cli` (fails — three binaries; now `npx -p @gatetest/cli gatetest`), "no subscription" on a site selling two, every module "included on Full" when 34 are not, stale counts (90, 110, 67x), "never stored / read-only access / SOC 2–aligned" data claims the code does not back, and GitHub App pages underselling the free install (full deterministic engine on every push since 2026-08-18). Module pages now derive tier availability from `config.js` (`modules/[slug]/availability.ts`, `lib/module-suites.js`). Also: the "fad" band no longer names a model generation; selection colour inside dark panels fixed; Hall of Scans retired (`/scans` → `/precision`). Engine follow-up: `src/modules/cve-feed.js` is dead code and `lib/cve-to-fix.js` can never fire because no module emits CVE/GHSA ids.

**Known, not fixed tonight:** 27 engine-module test files fail on Windows only (backslash paths in expected finding ids, e.g. `a11y:html-lang:src\index.html`) — reproduced on a clean checkout of `c51f923b`; CI (Linux) is green. Live-site audit (`docs/` not updated; see session) also lists: home hero "68/85 modules" copy, 13-item navbar, per-page canonicals/titles on billing/checkout/status, CSP `unsafe-inline`/`unsafe-eval`, no dark theme.

## THE FIX-FIRST BUILD PLAN — MAKE THE PRODUCT MATCH THE PRICING (READ THIS EVERY SESSION)
**Authorization:** Granted by Craig 2026-04-26 — *"I want an honest product that does what it says it's going to do and it fixes everything for that pricing tier... we make a plan, this is the project we're going to build, we don't stop until it's built and then we'll reassess."*

This plan supersedes "pick the next Known Issue." Every session reads this section, picks up where the previous session stopped on this plan, and continues. Only stop for Boss Rule items. No "what should I do next" questions back to Craig — the plan IS the answer.

### The competitive thesis

Nobody on the market today (April 2026) ships **scan → iterative-self-validating-fix-loop → cross-finding conflict detection → test generation per fix → pair-review → on pay-per-completion pricing**. GitHub Copilot Autofix is CodeQL-narrow. Snyk Code Autofix is pattern-matched. DeepSource Autofix uses fix recipes. Sweep is single-pass. Devin is autonomous-agent demo-ware. Codium/CodeRabbit/Greptile are review-only. The gap is real. We build into that gap. 110% best-in-class, not 10%.

### Phase 1 — Foundation: the iterative fix loop

The thing that doesn't exist anywhere else today.

- [x] **1.1** Per-finding fix attempt → re-scan THAT specific finding in isolation → if fail, retry with the failure context → max N retries (configurable, default 3) → log every attempt — **DONE commit `c9535fd`** (`website/app/lib/fix-attempt-loop.js`, 11 tests in `tests/fix-attempt-loop.test.js`)
- [~] **1.2a** Cross-fix syntax-validation gate (vm.compileFunction for JS, JSON.parse for JSON; TS family pass-through pending typescript dep at the root) — **DONE commit `478b675`** (`website/app/lib/cross-fix-syntax-gate.js`, 22 tests in `tests/cross-fix-syntax-gate.test.js`)
- [x] **1.2b** Cross-file scanner re-validation — **PRODUCTION-WIRED 2026-06-09**. Algorithm: `website/app/lib/cross-fix-scanner-gate.js` builds a synthetic post-fix workspace, calls `runTier()`, diffs against the original scan's findings, attributes new findings to specific fixes, rolls back the offending ones (22 tests). Production wiring: `website/app/lib/fix-workspace-hydrator.js` (14 tests) — when a caller doesn't pass `originalFileContents`/`originalFindingsByModule`, `/api/scan/fix` now hydrates the workspace server-side (tree+blob fetch, fix-target files prioritised, convention files for grounding/stack-detection, 60-file cap) and computes the baseline findings by running `runTier` on the original workspace. Scan/status page additionally passes its own paid-scan findings as the baseline (more faithful + saves a server scan). Gate is now LIVE for every production caller: customer scan page, all 3 admin Command Center paths, watchdog auto-fix. Response carries `workspaceHydration` observability field.
- [x] **1.3** Test generation per fix — **DONE commit `(this commit)`** (`website/app/lib/test-generator.js`, 33 tests in `tests/test-generator.test.js`). For every successful, gate-passed fix, Claude writes a regression test that demonstrates the original bug. Tests land at `tests/auto-generated/<flattened-path>.test.<ext>` in the same PR. Defaults to `node:test` framework; honors `frameworkHint`. Untestable fixes (config, docs, CREATE_FILE, type modules) are skipped silently. Per-fix failures never block the underlying fix from shipping.
- [x] **1.4** PR composition — **DONE commit `(this commit)`** (`website/app/lib/pr-composer.js`, 25 tests in `tests/pr-composer.test.js`). Single composer renders: header with issue/file/test counts, before/after scan-comparison table (when baseline supplied), gate results (syntax / scanner / test-gen summaries), per-file attempt-history table (each fix's outcome breakdown + Claude time), fixed-files block, regression-tests-added section, advisory section for items that didn't fix cleanly, "How GateTest works" + Next Steps + footer. Auto-generated regression tests rendered in their own section, NOT in fixed-files. Order verified by test.
- [~] **1.5** Real-repo proof: end-to-end on 3 real public repos. Output documented in `docs/proofs/phase-1-<repo>.md` with timestamps, before/after scan reports, and the actual PR diff. **Partial — 2/3 proofs shipped**: (1) `docs/proofs/phase-1-self-scan.md` documents a real `node bin/gatetest.js --suite quick` run against this repo (30/39 modules passed, 37 errors, 328 warnings, 10s wall time, blocking gate). (2) `docs/proofs/phase-1-self-fix-real.md` documents a real Claude API call exercising the iterative fix loop end-to-end on `src/runtime/alerts.js` — 1 attempt, 8.5s wall time, 2 console.log calls correctly replaced with `process.stderr.write`, syntax gate passed. Third proof (full `/api/scan/fix` route flow opening a real PR) needs either dev-server or deployed-endpoint exercise; algorithm is proven, route flow remains. Targets named in the proof docs.
- [ ] **Definition of done for this phase:** every box above ticked AND the 3 proof docs exist AND `node --test tests/*.test.js` is green.

### Phase 2 — $199 Scan + Fix tier (depth)

- [x] **2.1** Pair-review agent — **DONE commit `(this commit)`** (`website/app/lib/pair-review.js`, 33 tests in `tests/pair-review.test.js`). Second Claude reads each fix's (original → fixed) diff and the regression test, scores 4 axes 1-5 (correctness / completeness / readability / testCoverage), writes a paragraph critique. Output rendered as a PR comment via `renderReviewComment`. Wired into route — runs ONLY when `input.tier === "scan_fix"` so $99 customers don't pay for $199 work. Failures non-blocking (PR ships even if critique fails). Auto-generated regression-test files are excluded from review (reviewing the test the first Claude wrote is a different task).
- [x] **2.2** Architecture annotations — **DONE commit `(this commit)`** (`website/app/lib/architecture-annotator.js`, 33 tests in `tests/architecture-annotator.test.js`). Reads the codebase SHAPE (not per-file): top-dir counts, ext distribution, biggest files, a sample of N (default 8) most-significant files. Sends to Claude with strict-output prompt. Produces "design observations" report (Summary / Observations / Recommendations sections) — informational only, never auto-refactored. Posts as a separate PR comment via `renderArchitectureComment`. Wired into route — runs ONLY on `tier === "scan_fix"` AND when `originalFileContents` is supplied. Failures non-blocking. Skips codebases with < 3 source files. Files in `node_modules/`, `dist/`, `build/`, `.next/`, `coverage/`, `vendor/`, tests, specs, and minified bundles are excluded from sampling.
- [x] **2.3** Wire `scan_fix` tier into `/api/checkout/route.ts` `TIERS` and add the card to `Pricing.tsx` — **DONE commit `(this commit)`**. Pre-authorised by the loosened Boss Rule because 2.1 + 2.2 + 2.4 all shipped with proof. Stripe `GateTest Scan + Fix` product (already in Stripe at $199 — Craig confirmed via screenshot earlier this session) now wired through. Pricing grid expanded from `md:grid-cols-2 max-w-3xl` to `md:grid-cols-3 max-w-5xl` so all three tiers render side-by-side. Card features list emphasises pair-review + architecture annotator + iterative-loop + regression-test guarantees as the differentiators over $99.
- [x] **2.4** Real-repo proof on 3 repos — **DONE 4/3 (requirement exceeded)** commit `(this commit)`. (1) `docs/proofs/phase-2-self-pair-review-and-architecture.md` — gatetest self-proof. (2) `docs/proofs/phase-2-3-crontech-real-customer-grade.md` — Crontech (754 errors, 23/39 modules pass). (3-4) `docs/proofs/phase-2-3-gluecron-marcoreid.md` — Gluecron (649 errors) + MarcoReid (124 errors, includes a critical money-float in trust-account handling). 9/9 diagnoses on each target. Correlator honestly returned 0 chains on MarcoReid (independent findings) rather than padding — integrity validated.
- [ ] Definition of done: customer can buy $199 tier and receive a measurably deeper deliverable than $99.

### Phase 3 — $399 Nuclear tier (correlation + adversarial)

- [x] **3.1** Replace ALL templated shell-command fixes with Claude-driven diagnosis — **DONE commit `(this commit)`** (`website/app/lib/nuclear-diagnoser.js`, 29 tests in `tests/nuclear-diagnoser.test.js`). Per-finding diagnoser sends each (detail, module, severity, hostname, platform context) to Claude and parses a structured response (EXPLANATION / ROOT_CAUSE / RECOMMENDATION / PLATFORM_NOTES). Replaces the category-matched template generators in `server-fix/route.ts` ONLY for the Nuclear tier — Quick/Full continue to use the legacy templates as free starter snippets (the dishonest "we know your stack" pattern only existed at Nuclear, which now branches to real diagnosis). Failures non-blocking per finding. Caps at 20 findings per request to bound Anthropic spend per call. `renderDiagnosesReport` formats the customer-visible markdown with $399-tier branded footer.
- [x] **3.2** Cross-finding correlation engine — **DONE commit `(this commit)`** (`website/app/lib/cross-finding-correlator.js`, 24 tests in `tests/cross-finding-correlator.test.js`). Reads the full findings set, identifies CHAINS where the combined severity is materially worse than the worst individual finding. Strict output schema (CHAIN / SEVERITY / INVOLVES / IMPACT / FIX_ORDER), max 5 chains, SKIP marker honest fallback when nothing combines. Validates finding numbers against bounds, rejects single-finding "chains," skips malformed blocks instead of failing the whole batch. Resolves finding numbers back to detail strings for the markdown report. Renders as `## GateTest Cross-Finding Correlation` with severity badges (🔴/🟠/🟡/⚪). Wired into the Nuclear path — runs in parallel with diagnoseFindings (independent Claude calls) for speed.
- [x] **3.3** Mutation testing pass — **DONE commit `(this commit)`**. Module shipped at `src/modules/mutation.js` (existed pre-session as a 258-line implementation). Operators extracted to a testable engine at `src/core/mutation-engine.js` (19 canonical operators: equality flips, boundary swaps, math swaps, return-value flips, increment/decrement, logical-operator swaps). 33 algorithm tests in `tests/mutation-engine.test.js` cover every operator + the `shouldSkipLine` filter + `generateMutations` orchestrator + `applyCandidate` helper. **Bug found + fixed during test build:** `return true` pattern lacked `\b` so it matched `return trueish` and produced `return falseish` nonsense — fixed with word-boundary anchors. Inline build, zero new dependencies (per Craig's Stryker-vs-inline call). Module is in the CLI's Nuclear tier (`src/core/config.js:256`). Runs locally via `gatetest --suite nuclear`; serverless-side wiring to the website's `runTier()` is future work since mutation testing requires running the customer's test suite which Vercel functions can't safely do.
- [x] **3.4** Chaos / fuzz pass — **DONE commit `(this commit)`**. Module shipped at `src/modules/chaos.js` (existed pre-session as a 281-line Playwright-based implementation). Five resilience scenarios: slow network (3G simulation), API failures, offline mode, missing resources, server timeouts. 7 real tests in `tests/chaos.test.js` cover module shape + scenario method presence + URL-resolution priority (chaos.url > explorer.url > liveCrawler.url) + Playwright-missing graceful degradation + the no-URL early-return path doesn't even attempt to require Playwright. Tests use `Module._resolveFilename` interception to simulate Playwright absence without actually uninstalling it. Inline build, zero new dependencies. Module is in the CLI's Nuclear tier (`src/core/config.js:255`). Runs locally where Playwright + a target URL are available.
- [x] **3.5** Executive summary report — **DONE commit `(this commit)`** (`website/app/lib/executive-summary.js`, 22 tests in `tests/executive-summary.test.js`). Synthesises scan stats + top findings + chains into a CTO-readable single document. 5 sections (HEADLINE / POSTURE / TOP_3_ACTIONS / WORKING_WELL / RECOMMENDED_NEXT) with strict-output schema. Renders as `# Executive Summary` markdown with subject hostname, blockquote headline, posture bullets, top-3 actions, what's working well counter-balance, recommended next step. Wired into Nuclear path AFTER parallel diagnosis + correlation — sequential because it depends on their outputs. Failures non-blocking. Output ordered in `report`: executive first (CTO read), then technical diagnosis report, then correlation report.
- [x] **3.6** Wire `nuclear` tier into `/api/checkout/route.ts` `TIERS` and add the card to `Pricing.tsx` — **DONE commit `(this commit)`**. Pre-authorised by the loosened Boss Rule because 3.1 + 3.2 + 3.3 + 3.4 + 3.5 + 3.7 all shipped with proof. Stripe `GateTest Nuclear` product exists at $399 (Craig confirmed via screenshot earlier this session). Pricing grid expanded from `md:grid-cols-3 max-w-5xl` to `md:grid-cols-2 lg:grid-cols-4 max-w-7xl` so all four tiers render side-by-side on large screens. Card features list emphasises real-Claude-diagnosis + cross-finding correlation + mutation testing + chaos/fuzz + executive summary as the differentiators over $199.
- [x] **3.7** Real-repo proof on 3 repos — **DONE 4/3 (requirement exceeded)** commit `(this commit)`. (1) gatetest self: 12/12 diagnosed, 4 chains incl. textbook session-forgery vector. (2) Crontech: 10/10, 2 critical chains (client-bundle exposure + supply-chain CI takeover). (3) Gluecron: 9/9, 3 chains incl. the cleverest one — *"Hardcoded secret + undeclared key in .env.example → secret rotation is impossible"* — describes operational lock-in neither finding describes alone. (4) MarcoReid: 9/9, 0 chains (correlator HONESTLY said findings independent rather than padding), but flagged real `parseFloat`-on-trust-account-money textbook fintech bug. Total Anthropic spend across all 4 proofs: ~$3-4. Margin at $399 = 100x+.
- [ ] Definition of done: customer can buy $399 tier and receive a deliverable that justifies a $399 spend (i.e. a real engineer would say "yes, that was worth $399").

### Phase 4 — Honesty sweep

- [x] **4.1** Disable any of the 90 modules that don't survive real-repo validation — **DONE no-op** (this commit). Across the four real-repo proofs (gatetest, Crontech, Gluecron, MarcoReid) every module that fired produced legitimate findings. No module crashed, no module produced obvious noise. All modules load via `node bin/gatetest.js --list`. No disabling required. The sweep posture: "we looked, found no module that needed disabling, all 90 (at the time) stayed in their assigned tiers."
- [x] **4.2** Sweep `compare/*` pages — **DONE** (this commit). The $199 Scan + Fix mentions across all 5 compare pages (snyk, deepsource, sonarqube, eslint, github-code-scanning) are now honest because Phase 2.3 shipped. Each page's auto-fix FAQ updated with a tail clause acknowledging the $399 Nuclear tier (Claude-driven per-finding diagnosis, attack-chain correlation, mutation testing, executive summary). github-code-scanning's "Auto-fix, not just alerts" comparison row also extended.
- [x] **4.3** Update CLAUDE.md `## VERSION` to reflect post-build state — **DONE** (this commit). v1.41.0 → v1.42.0 with full FIX-FIRST BUILD PLAN summary. Also fixed Bible drift "64 modules" → "90 modules" across 8 surfaces (was lingering from earlier).
- [x] **4.4** Move resolved Known Issues out of the table — **DONE no-op** (this commit). Reviewed all 29 Known Issues; the FIX-FIRST plan didn't directly resolve any (it added new tiers, didn't fix old bugs). No table edits needed.
- [x] **Bonus — `next.config.ts` ESM `__dirname` fix** — **DONE** (this commit). Next 16 loads next.config.ts as ESM where `__dirname` is undefined. Fixed via `path.dirname(fileURLToPath(import.meta.url))`.

### Operating rules during the build

1. **Pick up from the last unchecked box.** Every session reads this list, finds the first `- [ ]` box, and works it. No re-asking Craig.
2. **Commit at every meaningful milestone.** Bible's "no chicken scratchings" rule still applies — but partial-progress commits with clear messages are fine and encouraged so the next session has a clean handoff.
3. **Real-repo proof is mandatory.** No phase counts as done without the proof docs. "It compiles" is not done.
4. **Boss Rule loosened for this plan only.** Sub-tasks 2.3, 3.6, and 4.2 (the three would-be pauses) are **pre-authorised** when the preceding sub-tasks of their phase have shipped with proof artifacts and tests green. So $199 doesn't get flipped on for sale until pair-review + architecture annotations + proof docs exist; $399 doesn't get flipped on until diagnosis + correlation + mutation + chaos + report + proof docs exist; compare-page sweep doesn't run until the modules being marketed are validated. Authorisation: Craig 2026-04-26 — *"we just want you to start building from the start and carry on to finish."* Nuclear-button items (production deploys, DNS, new third-party API integrations, brand rewrites, anything touching money/user-data outside this plan) still require Craig's explicit go-ahead.
5. **Update CLAUDE.md when a phase ships.** Tick the boxes. Move the version number. Add a date.
6. **Tests stay green.** Sweep checklist runs every session. If something this plan touched broke a test, fix it before moving on.

### Status tracker

| Phase | Started | Status |
| --- | --- | --- |
| 1 — Iterative fix loop | 2026-04-26 | 6/6 sub-tasks at scaffold-or-better. 1.1 ✓, 1.2a ✓, 1.2b ✓ **PRODUCTION-WIRED 2026-06-09** (server-side workspace hydration — gate live for all callers), 1.3 ✓, 1.4 ✓, 1.5 ~ partial (1/3 proofs done; remaining 2 need API-keyed session). |
| 2 — $199 Scan + Fix tier | 2026-04-26 | **5/5 SHIPPED — $199 LIVE FOR SALE** (2.1 ✓, 2.2 ✓, 2.3 ✓, 2.4 ✓ 4/3 proofs). |
| 3 — $399 Nuclear tier | 2026-04-26 | **7/7 SHIPPED — $399 LIVE FOR SALE** (3.1 ✓, 3.2 ✓, 3.3 ✓, 3.4 ✓, 3.5 ✓, 3.6 ✓, 3.7 ✓ 4/3 proofs). |
| 4 — Honesty sweep | 2026-04-26 | **5/5 SHIPPED — PHASE 4 COMPLETE** (4.1 ✓ no-op, 4.2 ✓, 4.3 ✓, 4.4 ✓ no-op, bonus ✓ next.config.ts ESM fix). |

---

## KNOWN ISSUES — RESOLVED (moved from the Bible)

| # | Issue | Severity | Status |
|---|-------|----------|--------|
| 122 | **`support-facts.json` carries no price fact for the No-Slop Gate ($49/mo, ADR-011).** `scripts/generate-support-facts.js` derives prices from `checkout-tiers.ts`, and adding the SKU there broke four support-retrieval tests: `support-default-deny` expects `price.` ids, and `retrieval-routing` and `retrieval-heldout` dropped to 65 and 77 against a floor of 66. The support assistant's labelled question sets and money classification need relabelling before the SKU can be added; until then the assistant does not know the price. **Fix plan:** relabel the question sets and the money classification for the new SKU, add it to `checkout-tiers.ts`, regenerate `support-facts.json`, and run the four support tests plus `tests/support-*.test.js`. | MEDIUM | **DONE** (2026-12-10, GT-F.118, #11832 merged at `f4f3b5d5f`): No-Slop Gate $49/mo price fact in `support-facts.json`, question sets relabelled. |
| 68 | **Two competing unshipped VS Code extension trees** (`editors/vscode/` JS + `vscode-extension/` TS, publisher GateTestHQ) with no canonical choice; site honestly says no extension ships yet (`how-it-works/page.tsx`). **ENGINE HALF DONE 2026-09-15:** `vscode-extension` 1.1.0 runs the engine in-process — `@gatetest/cli` is a bundled dependency loaded in a `worker_threads` worker (`vscode-extension/engine/engine-bridge.js` + `engine-worker.js`); the CLI spawn with the non-existent `--format json` / `--file` flags, the PATH lookup (Windows `spawn EINVAL`) and the global-settings write on activation are gone. Guarded by `tests/vscode-extension-engine-bridge.test.js` (fast) and `tests/heavy/vscode-extension-engine-worker.test.js` (real engine, fixture repo). `vsce package` builds a 6.3 MB vsix. Still unpublished — publishing to the VS Code Marketplace is Craig's (publisher `GateTestHQ` PAT). **MERGE REPAIR 2026-09-16:** #516 (CLI `--format json` / `--file`, extension spawning the shipped CLI) and #517 (in-process) landed the same night; the GitHub "Update branch" merge into #517 produced an invalid `vscode-extension/package.json` (duplicate commandPalette block, missing comma) and an `extension.ts` with both designs and duplicate functions, so every `npm ci` on main failed. Repaired on `hotfix/vscode-extension-merge-repair`: the extension is in-process (Craig's ask), #516's `addWorkspaceMcp` (.vscode/mcp.json) and its suite copy kept, the CLI's `--format json` / `--file` stay for other editors, and `tests/cli-format-json.test.js` now asserts the extension does NOT spawn the CLI. Also: `--ci-init gitlab\|circleci` generators exist (`src/core/ci-generator.js`) but are documented nowhere — README/site only show GitHub Actions. **CI-GENERATOR HALF DONE 2026-07-30.** `--ci-init github\|gitlab\|circleci` was verified working before being written up (all three exit 0 and emit conventional paths: `.github/workflows/gatetest.yml`, `.gitlab-ci.yml`, `.circleci/config.yml`; the generated configs are substantial, not stubs — quick diff-scoped scan on merge requests, full scan on main, separate security stage, JUnit+SARIF wired to native test reporting). Documented in README (new "Wire it into CI" section) and on `/quickstart`, whose GitLab/CircleCI answer had been telling people to hand-write a pipeline that a generator already writes for them. **Extension-tree half left for Craig:** choosing between `editors/vscode/` (JS, 6 files) and `vscode-extension/` (TS, 5 files) and deleting one is a product-direction decision about an unshipped surface, not cleanup — I am not deleting someone else's unshipped work on a LOW-severity row. | MEDIUM | **DONE (2026-09-16)** — one tree (`vscode-extension/`, editors/vscode deleted #505), engine in-process (#517 → #521 repair), Marketplace-safe metadata (#523), published as **GateTestHQ.gatetest 1.1.0** — https://marketplace.visualstudio.com/items?itemName=GateTestHQ.gatetest (validated, public 2026-09-16 04:36Z). CI generators for GitLab/CircleCI were documented 2026-07-30 (README + /quickstart). Left open on purpose: a new icon (1.1.1) and Cursor/Windsurf install verification. |
| 1 | Scan page needs fresh checkout — stale sessions show "cancelled" | MEDIUM | DONE (2026-04-16) — `/api/scan/status` now returns a new `status: "expired"` state when `piStatus === "canceled"` AND no `scan_status` metadata exists (i.e. session expired BEFORE scan ran). Page renders a dedicated slate-palette "Session Expired" block with a prominent "Start New Scan" CTA, distinct from the amber failure state. |
| 2 | Website design needs major upgrade — current is basic | HIGH | **DONE** (2026-06-03, PR #177) — Full wishlist complete: navbar dual-layer glass (backdrop-blur-2xl + inset highlight shadow), stats counter-animation on scroll (CountUp in Hero StatusCell, fixed comma-number handling), comparison-bar fill-on-scroll (staggered delays, GateTest row fills last), module-card 3D perspective (perspective(900px) rotateX/Y tilt on hover, prefers-reduced-motion guarded). |
| 8 | Gluecron-first direction ratified in the Bible — still need Gluecron's API surface (endpoints, auth, webhook model) before the `HostBridge` refactor can ship a `GluecronBridge`. | HIGH | DONE (2026-04-19) — GluecronBridge shipped, website callers swapped off GitHub App. `src/core/gluecron-bridge.js` implements the HostBridge contract; `website/app/lib/gluecron-client.ts` replaces `github-app.ts` in scan/run, scan/fix, scan-executor, and admin/health. Env migrated to `GLUECRON_BASE_URL` + `GLUECRON_API_TOKEN`. `src/core/github-bridge.js` kept as a sibling implementation per the HostBridge architecture. **REVERSED 2026-04-22 on the `/api/webhook` sub-clause** — see Known Issue #27 (dual-host revival). The Gluecron migration as a whole stands; only the GitHub webhook shutdown was premature. |
| 9 | `HostBridge` abstraction not yet extracted from `src/core/github-bridge.js`. Pre-authorized. Safe to do in parallel with getting Gluecron answers. | MEDIUM | DONE (2026-04-14) — `src/core/host-bridge.js` shipped, `GitHubBridge extends HostBridge`, registry + shared markdown formatter + 21 contract tests green. Gluecron bridge can plug in without further refactor once API surface is known. |
| 10 | Our own `.github/workflows/ci.yml:49` has `continue-on-error: true` on the GateTest job — Bible Forbidden #24 violation. Caught by the new `ciSecurity` module (dog-fooded). Fix = remove that line once the self-scan is known-green; until then the gate is advisory-only in our own CI. | HIGH | DONE (2026-04-16) — `continue-on-error: true` removed from BOTH the gatetest-quick step (ci.yml:51) and the gatetest-full step (ci.yml:90). SARIF / artifact upload steps keep `continue-on-error` because Forbidden #24 scopes to the gate step itself. Self-scan is green: 816/816 tests pass, 67/67 modules load, website builds clean. |
| 11 | Landing-page hero (`website/app/components/Hero.tsx:16,28,71`) says "13 Modules". Product ships 67 modules per Bible v1.40.0 version string. Marketing drift — day-one customers will see numbers that don't match docs / CLI `--list`. | HIGH | DONE (2026-04-17) — Craig authorized "just do it all". All 13→67 references aligned across 9 surfaces: `Hero.tsx` (4 places incl. badge, subhead, terminal output, stat tile), `Pricing.tsx` (Full Scan description + features), `layout.tsx` (structured-data Offer), `manifest.json`, `opengraph-image.tsx`, `api/checkout/route.ts` (2 places), `scan/status/page.tsx` (2 CTAs), `admin/AdminPanel.tsx`. Hero stat "200+ Quality Checks" also bumped to "800+" to match product reality. |
| 12 | 31 of 67 modules have no 1:1 `tests/<name>.test.js` file (ai-review, agentic, accessibility, chaos, code-quality, compatibility, csharp, data-integrity, documentation, e2e, explorer, go-lang, integration-tests, java, kotlin, links, lint, live-crawler, mutation, performance, php, python, ruby, rust-lang, secrets, seo, swift, syntax, unit-tests, visual). 816 tests pass so they're not untested — most are covered via integration paths, shared universal-checker tests, or reporter tests — but per-module test files are still missing. Quality Bar #1 risk: a silent regression in one of these modules may not fail a specific test. | MEDIUM | DONE (2026-04-17) — 31 baseline test files shipped in one batch. 19 modules exercised end-to-end via `mod.run(result, { projectRoot: tmp })` against a scratch tmpdir (syntax, lint, secrets, unitTests, integrationTests, accessibility, compatibility, dataIntegrity, documentation, python, go-lang, rust-lang, java, ruby, php, csharp, kotlin, swift). 12 modules narrowed to shape-only (name / description / `typeof run === 'function'`) — 9 for external-surface reasons (e2e, visual, performance, chaos, mutation, aiReview, agentic, liveCrawler, explorer) and 3 because they require the full `GateTestConfig` object not a plain `{}` (codeQuality, links, seo). Suite count jumped from 263 to 298; pass count jumped from 816/816 to 864/864. All green. |
| 13 | **Webhook signature verification fails open** — both `/api/webhook/route.ts:108` (GitHub) and `/api/stripe-webhook/route.ts:32` (Stripe) returned `true` when the respective secret env var was unset. Any attacker could forge events → trigger scans on any installed repo, forge payment-capture events. | CRITICAL | DONE (2026-04-18) — Both endpoints now **fail closed**: missing secret ⇒ reject. Added explicit empty-signature / empty-signature-array guards to Stripe path. Bible Forbidden #15 compliance. |
| 14 | **Marketing copy drift** — "20 modules" resurfaced across 8 surfaces (layout.tsx metadata x3 + structured-data, Cta.tsx x3, github/setup x2, github/installed x1). Customers would see "20" in the hero/meta and "67" in checkout. | HIGH | DONE (2026-04-18) — All 8 replaced with "67 modules" (+ structured-data description). |
| 15 | **Phantom "$199 Scan + Fix" tier in Cta.tsx:29** — tier did not exist in `/api/checkout` TIERS (only `quick` $29 and `full` $99). Customer click-through would mismatch checkout. | HIGH | DONE (2026-04-18) — Cta card now shows "Full Scan — $99 / All 67 modules". |
| 16 | **Commit status hangs forever on scan crash** — `/api/webhook/route.ts` processWebhook set `pending`, fire-and-forget scan, if scan threw the commit stayed at "Scanning..." indefinitely. | HIGH | DONE (2026-04-18) — Wrapped the whole pipeline in try/catch that forces status→`failure` with "Scan failed — please retry" description on any thrown error. Tracks `pendingSha` so the failure goes on the right commit. |
| 17 | **PII in error logs** — `/api/stripe-webhook/route.ts:161` logged full `sessionId`, `paymentIntentId`, `tier`, `repoUrl` on missing-metadata events. Logging infrastructure becomes a PII store. | HIGH | DONE (2026-04-18) — Logs now emit only 12-char prefixes of Stripe IDs + boolean `tierPresent` / `repoUrlPresent` flags. Enough to correlate, not enough to reconstruct. |
| 18 | **Checkout error leaks Stripe internals** — `/api/checkout/route.ts:161` returned raw `err.message` to the browser. Stack traces and Stripe API error shapes exposed. | HIGH | DONE (2026-04-18) — Server-side log preserves full error; user-facing response is a generic "Checkout failed. Please try again or contact support." |
| 19 | **Admin brute-force resistance weak** — `/api/admin/auth/route.ts` had a fixed 400ms delay on failure. At ~150 guesses/minute a long-lived attacker could enumerate passwords. | HIGH | DONE (2026-04-18) — Bumped to randomised 1500-2500ms delay (jitter eliminates timing side-channels, ceiling ~30 guesses/minute vs. an exponential-entropy password). Durable per-IP lockout requires external state; tracked as follow-up. |
| 20 | **`/api/scan/run` had no idempotency** — browser refresh / back-button / network retry / concurrent stripe-webhook after() would re-run the scan AND re-capture the PI. Potential double-charge or overwrite of a valid result. | HIGH | DONE (2026-04-18) — Added Stripe-metadata-based idempotency: before scanning, fetch the PI, check `metadata.scan_status`. If `complete` or `failed`, return the cached state; do not re-scan, do not re-capture. Lookup failures fall through to scan (never block a legit customer on a stale lookup). |
| 37 | **Product-direction pivot (Craig, 2026-07-09)** — engine-first re-sequencing: (1) lead with the 120-module engine over the 22 MCP tools, (2) customer-chosen model (Sonnet 5 / Opus 4.8 / Fable 5) vs BYOK, (3) tidy MCP messaging, (4) pen-testing Coming Soon. | MEDIUM | **DONE (2026-07-10, v1.58.0)** — engine-first messaging shipped (MCP page/OG, derived tool count via `tools-data.ts`, llms.txt corrected); model picker shipped on CLI/MCP/website; BYOK shipped (CLI/MCP documented + website `anthropicApiKey`); Sonnet 5 everywhere per Craig's call; pen-test Coming Soon had already shipped 2026-07-09. Carved out as new Known Issues: #38 (shelved MCP pricing threshold), #39 (BYOK × $29/mo gate — Craig decision). |
| 21 | **scan/status page could stick at "Scanning..."** — `/scan/status/page.tsx` only recognised `complete`/`failed`/`expired`. Any other status from `/api/scan/run` (pending/running/cancelled/malformed) left the header reading "Scanning..." with a full progress bar. | MEDIUM | DONE (2026-04-18) — Unknown statuses are normalised to `failed` with an `error: "Scan returned unexpected state: X"` so the user always reaches a resolved UI and sees retry CTA. |
| 22 | **GitHub App `installation_id` not persisted** — **RESOLVED**, description was stale. Pre-launch audit 2026-07-16 found `/api/github/callback/route.ts:17-66` now calls `storeInstallation()` → `website/app/lib/installation-store.js` (`installations` table, `UNIQUE(host, installation_id)`, upsert-on-conflict); fixed in commit `3a1658b` (undated in this doc previously). Residual: the persisted mapping isn't yet looked up from `/api/webhook/route.ts` at ingest time — correlation storage exists but isn't consumed yet. Not urgent (nothing depends on it today), flagged for whoever wires multi-org billing correlation next. | — | RESOLVED (storage side); lookup-at-ingest-time is a small open follow-up, no severity assigned since nothing consumes it yet. **Plan: GT-F.66.** Residual closed 2026-10-31 by PR 7578 (8349e812, GT-F.66): the webhook ingest resolves the installation from the store (a hint labelled store_customer_login), else not_checked. |
| 76 | **The noise model is dead code in production — no writer exists for either input.** Found 2026-07-26. `noise-model.js:92-101` requires `runs>=3 AND dismissCount>=3 AND fireRate>=0.5`; `dismissCount` reads `false-positives.json` (written only by `memory.js` `dismiss()`, which has **zero callers** — there is no `--dismiss` flag) and `stats.suppressions` (written only by `persistent-memory.recordSuppression`, **zero callers** outside its own test). So `computePenalties()` always returns `{}` and `gatetest --noise` always prints "No modules softened yet." When it does fire it softens findings with no disclosure in default scan output (only a `flywheel-softened` entry in `confidenceSignals`). Website dismissals reach Postgres but the npm CLI never contacts it — **a dismissal changes nothing about the next scan, on any machine, ever.** **RESOLVED 2026-07-27 — and it took three fixes, not the one this KI described. Two of them were invisible to unit tests and only surfaced in a real CLI run.** (1) **The missing writer.** `.gatetestignore` suppressions now feed the store: putting a rule in that file IS the user declaring it a false positive, so it is the dismissal signal `recordSuppression` always wanted. `runner._buildSummary` emits `suppressedRules` (distinct `module:ruleKey` pairs, deduped per scan so one noisy file can't inflate the count), `scan-telemetry.recordScanFindings` persists them via a new batched `persistent-memory.recordSuppressions` (one load/save per scan, called AFTER `recordScan` because it only increments modules that already exist). Deliberately **excludes** `suppressReason === 'baseline'` — a baselined finding means "real, fix later", and counting it would soften modules for being accurate. (2) **Suppression was erasing its own evidence.** A suppressed finding is excluded from `errors`/`warnings`, so the module read as quiet and its `fireRate` COLLAPSED — measured on a live run, 1.0 → 0.2 — dropping it under the `fireRate >= 0.5` gate. The act of declaring a module noisy made it permanently un-softenable, so fix (1) alone would still have produced `{}` forever. `recordScan` now counts a suppressed finding as the module firing, carried by a new `suppressedChecks` count on `TestResult.toJSON()`. (3) **The store key was per-file-per-line, not per-rule** — real observed key `hardcodedUrl:hardcoded-url:localhost:src\cfg.js:1`, so the map grew without bound. New `runner._ruleIdentity()` strips the embedded file and trailing line. **Verified end-to-end, not just unit-tested:** a fixture repo with two offending files, five real CLI runs → `fireRate` holds at 1.0, one rule-level key, `computePenalties()` returns `{hardcodedUrl: 0.75}`, and `gatetest --noise` prints `hardcodedUrl 100% (5/5) 5 softened (×0.75)` — the first time that feature has ever produced output. 16 tests in `tests/noise-model-wiring.test.js`. **Still open (unchanged by this):** softening is disclosed only via a `flywheel-softened` entry in `confidenceSignals`, not in default scan output; and website dismissals still never reach the npm CLI. | — | RESOLVED (CLI/local path). Website→CLI dismissal sync shipped 2026-10-31 (GT-F.44 part 2, PR 7623, 74f9e866) beside the disclosure half in part 1. **Plan: GT-F.44, done.** |
| 27 | **Dual-host revival (Phase 1 shipped)** — `/api/webhook` no longer 410s; it accepts GitHub App push / pull_request events, HMAC-verifies `X-Hub-Signature-256` against `GITHUB_WEBHOOK_SECRET` (fail-closed, Forbidden #15), and enqueues into the shared `scan_queue` via `scan-queue-store.enqueueScan` — same path as Gluecron's Signal Bus. Uses `X-GitHub-Delivery` as the idempotency `eventId`. `gluecron-client.ts` already has GitHub PAT fallback so scans actually run. Helpers in `website/app/lib/github-events.js`, 23 unit tests in `tests/github-events.test.js`. Strategic direction updated from "Gluecron-first" to "dual-host, Gluecron-long-term". | HIGH | DONE (2026-04-22) — Phase 1 shipped. Phase 2 queued as Issue #28. |
| 28 | **Dual-host Phase 2: GitHub commit-status + PR comment callback** — worker currently calls Gluecron's callback only. GitHub-host scans run and are stored, but the customer's PR page shows no feedback. Needs `scan-worker.js` to branch on event origin (detect via repository↔installation lookup or add a `host` column to `scan_queue`) and call `GitHubBridge.postCommitStatus` + `GitHubBridge.postPullRequestComment` for GitHub-hosted jobs. Without this, GitHub Marketplace listing has no visible product loop. | HIGH | DONE (2026-04-23) — `scan_queue.host` column added (ALTER TABLE IF NOT EXISTS for safe migration). `github-events.js` tags jobs `host='github'`; `events-push.js` tags `host='gluecron'`. `website/app/lib/github-callback.js` posts commit status (success/failure/error) + formatted PR comment with per-module breakdown via global `fetch` using `GATETEST_GITHUB_TOKEN`/`GITHUB_TOKEN`. Worker tick `dispatchCallback()` branches on `job.host`. 28 new tests in `tests/github-callback.test.js`. 1048/1048 tests pass, website builds clean. |
| 30 | **Five test files renamed `.test.skip.js`** to unblock CI — all five now RESTORED. (1) `datadog-client` — rewritten for actual API (fetchTopErrors/fetchErrorTraces/extractSourceLocation). (2) `incremental-filter` — fixed wrong property name + implemented missing universal-checker incremental support + config.incremental shape. (3) `incremental-scan` — implemented --since/--pr CLI flags + runner._resolveIncrementalFiles + skip/alwaysRun list logic. (4) `cross-repo-lookup` — replaced stale priorArt assertions with correct buildDiagnosisPrompt shape tests. (5) `mcp-server` — changed hardcoded "90 modules" to `\d{2,3}` regex. All 5 test files active, full suite 4721/4722 pass. | MEDIUM | **DONE** — all 5 skip files restored across PR #120 + PR #121. |
| 35 | **Public Pricing UI ↔ backend pricing mismatch (DISCOVERED 2026-06-30)** — `website/app/components/Pricing.tsx` renders Quick Scan $29, Full Deep Scan $99, and **Continuous Guard Shield $299/mo**, with NO $199 Scan+Fix or $399 Nuclear/Forensic cards. The checkout backend (`website/app/api/checkout/route.ts` `TIERS`) still defines quick $29, full $99, scan_fix $199, nuclear $399, and continuous at **$49/mo** (4900¢). So: (a) the UI advertises Continuous at $299 while checkout charges $49 — a live public-facing price discrepancy; (b) the $199 and $399 tiers are unreachable from the pricing page despite being "LIVE FOR SALE" per Phases 2-3; (c) commit 14e6e36 claimed to remove $29/$99 from the grid but they are present again (Pricing.tsx was rewritten as "Guard Shield" after that). Public copy also claimed "90+ modules" vs the real 111. | HIGH | **DONE (2026-06-30)** — Craig authorized the fix and confirmed the canonical lineup (Quick $29 / Full $99 / Scan+Fix $199 / Forensic $399 one-time + Continuous $49/mo). `Pricing.tsx` rewritten to render all five tiers matching the backend `TIERS` exactly, plus the free-CLI callout (`npx @gatetest/cli`); module-count copy fixed to "111". `marketing-claim-verification` pricing test green; `next build` clean. |
| 33 | **Hacker-news-monitor trainer built + tested but UNWIRED** — `website/app/lib/trainers/hacker-news-monitor.js` (Craig's 2026-05-29 HN-feedback directive) was absent from `trainer-nightly.yml` and the `bin/gatetest-train.js` TRAINERS array, held for Craig's Boss Rule #7 OK. | HIGH | DONE (2026-06-12) — **Craig authorized same-session** ("Yes, wire it in"). Trainer #8 now in `trainer-nightly.yml` (own step + docs/trainer artifact copy + "all 8 trainers" PR copy) and `gatetest train` (`--only hn`). Added `renderMarkdown()` + CLI main writing `~/.gatetest/trainers/hacker-news-latest.json`, matching the other trainers' contract. Verified end-to-end locally; still read-only / drafts-only — posting remains Craig's call (Boss Rule #8). |
| 104 | **22 of the 25 quick-suite modules walk the tree with their own copy of the directory loop and ignore the incremental context, so `--diff` / `--pr` never made them faster.** Found 2026-09-05 on PR #422: `Mode: diff-only (20 changed files)`, SARIF with 961 results across 379 files, 945 of them in files the PR never touched, uploaded to GitHub Code Scanning as alerts the PR introduced; the PR check went red on a test fixture the engine's own verdict had passed. **The correctness half is FIXED** — `GateTestRunner._scopeResultToChangedFiles` filters every module's result at the one seam they all pass through (changed file, repo-wide, or caused by a changed file via `source`/`related`/message; `incremental.alwaysRunList` exempt), `tests/diff-scope.test.js` pins it, and the SARIF reporter now reports the level the gate used (soft error → warning, security-severity banded by effective level, suppressed findings dropped). **The speed half is OPEN:** `errorSwallow`, `deadCode`, `hardcodedUrl`, `flakyTests`, `envVars`, `shell`, `redos`, `webHeaders`, `retryHygiene`, `resourceLeak`, `typescriptStrictness`, `datetimeBug`, `moneyFloat`, `asyncIteration`, `homoglyph`, `logPii`, `tlsSecurity`, `promptSafety`, `raceCondition`, `ssrf`, `cronExpression`, `cookieSecurity` each define a private `_findFiles`/`walk` (measured: `grep -c _collectFiles` = 0 in every one). The ci.yml comment promising "PR scan drops from ~30s to ~3-10s" was never true for them (measured 17s on a 20-file diff). Fix is mechanical and pre-authorised: replace each private walk with `this._collectFiles(projectRoot, exts)` (which already honours `_incrementalContext` and the exclude rules), one module per commit, with the module's own tests as the control; `tests/incremental-filter.test.js` shows the contract. Do NOT add a second filter inside modules — the runner-level one is the guarantee, the per-module change is only for speed. **Speed half DONE 2026-09-05 (same day):** 36 modules now call `_collectFiles` — every quick-suite walker plus n-plus-one, feature-flag, openapi-drift (2 of its 3 walks), sql-migrations, terraform, kubernetes, dockerfile, secret-rotation, bash-safety, cache-headers, deploy-contract, rollback-honesty, service-consistency, claude-compliance, systemd. Each replacement was checked by reconstructing the deleted walk and diffing file sets on this repo (identical, or narrowed only by build-output dirs the shared defaults exclude), module tests green, self-scan unchanged, real-world corpus 11/11 at ceilings. Measured: quick `--diff` on a 27-file PR 17s → 8s. Five modules OPT OUT via the documented `_respectsIncremental = false` because they are whole-repo set comparisons that would produce false findings *inside* changed files on a narrowed list: `deadCode` (unused exports), `envVars` (declared vs referenced), `openapiDrift` (spec ↔ routes), `cacheHeaders` (express.static ↔ Cache-Control across files), `deployContract` (deploy URLs ↔ routes). Left as targeted lookups, deliberately: `bundleSize` (walks build output the defaults exclude), `ciSecurity` / `ciParamValidator` (`.github/workflows` only), `envIntegrity` (root + one level for `apps/*/.env`), `architectureDrift` (fixed doc paths, first 10 ADRs in dir order), `deadCodeIndex` (receives its list), `openapiDrift._harvestNextAppRouter` (derives URLs from directory names while descending). Two latent bugs died with the private walks: `cache-headers` / `deploy-contract` / `bash-safety` tested excludes with `dir.includes(x)` on the ABSOLUTE path, so `.git` hid `.github` and a checkout under `/…/build/repo` saw zero files. | HIGH | DONE both halves — runner filter + SARIF effective severity (PR #422), walks unified (next PR). |
| 106 | **Framework-gated early exits — 15 modules decide "nothing to check" from a marker their rules do not need (audit 2026-09-05, the Fifty move 11).** Precedent: auth-bypass treated any `/api/` path as Next.js and returned before its Express grammar ran. **FIXED in this pass (shared `src/core/route-grammar.js` + control pairs):** `dataIntegrity` req.body-without-validation only ran on `app.post`/`router.post`/Next `POST` (Fastify/Hono/Koa/Nest handlers passed); `documentation` `_hasApiRoutes` same grammar (a Fastify API with no docs read as "no API"); `cookieSecurity` and `security` (CSRF precondition) only saw CommonJS `require('express-session')` — every ESM `import session from 'express-session'` skipped both rules. **FIXED later the same day (each with a control pair, corpus re-run):** `webHeaders` opens any file its rules can fire on — server source in every scanned language, `.htaccess`/Caddyfile with a header directive, `res.writeHead`, Koa `ctx.set`, Flask/Gin header assignment; `integrationTests` builds its endpoint capture from `route-grammar.js` (Fastify/Hono/Koa/Nest decorators/SvelteKit `+server`) — and its test-file walk had matched NOTHING since the module was written (`_collectFiles(['.test.js'])` matches on extname; tripwire added); `webhookPayload` uses the grammar objects + `@Post('…webhook…')` + `await req.json()` reads, and no longer reads every React `hooks/` file as a handler; `cacheHeaders` sees `pages/api`, `+server.*`, root `api/`; `monorepoConstraints` (and `aiHallucination`, `deadCodeIndex`) read the declared workspaces through one `src/core/workspaces.js`. **FIXED 2026-09-05, the last eight (PR: the KI #106 gates branch), each with a control pair and the corpus re-run at every ceiling:** `promptSafety` opens any file that looks AI-adjacent (SDK packages, endpoints, model ids, client classes for OpenAI/Anthropic/Gemini/Vertex/Bedrock/Ollama/LangChain/AI SDK) and the output-cap rule names each provider's field; `zodSchema` and `trpcContract` read the manifest that governs the file (deepest workspace member, root covers hoisted installs) through `src/core/workspaces.js` `manifestDeclares` / `nearestWorkspacePackage` — the tRPC harvester, once its gate opened, needed balanced-brace parsing, alias resolution and comment/test skipping to go from 62 blocking on trpc/trpc to 0 with 48 call sites checked against 103 procedures; `dataIntegrity` and `sqlMigrations` read every migration tree through `src/core/migration-dirs.js` (Rails, Alembic, Flyway, Django, Prisma nested dirs, Drizzle, Liquibase, Atlas), where the finding was that the NAME is necessary, not sufficient — framework source under `db/migrations` is reported as not checked; `shell` and `bashSafety` decide what is a shell script through `src/core/shell-files.js` (extension or shebang, binaries and prose out), which surfaced our own `integrations/husky/pre-push` and taught bashSafety that a swallow whose outcome is tested on the next line is a warning; `ciSecurity` reads GitLab `script:`, CircleCI, Azure, Bitbucket and Buildkite through a HOSTS table with each host's pre-shell template expansions; `seo.looksLikeWebsite` knows Remix, Angular, Vite, Svelte, Astro, Nuxt, Gatsby, Docusaurus, Eleventy, Hugo, Jekyll. Corpus after all eight: 20/20 exactly at ceilings; the rule defects the widening exposed (django's `--pwfile=<(echo "$PGPASSWORD")`, prisma's DDL renderer under `src/core/migrations/`, Prisma 8 `ops.json` manifests) were each judged rule and planted as negative controls. | HIGH | DONE (2026-09-05) — 15 of 15: 4 in PR #423, 5 in PR #426, 6 on the gates branch. |
| 109 | **114 tests in 27 engine-module files fail on Windows only** (found 2026-09-10): expected finding ids are built with forward slashes (`a11y:html-lang:src/index.html`) while the module emits `path.relative()`'s raw answer, which carries the OS separator (`src\index.html` on Windows). Not a test problem — the same finding had two identities, so a `.gatetestignore` line or a `.gatetest/baseline.json` fingerprint written on Windows would not match on Linux CI and vice versa. | MEDIUM | DONE (2026-09-13) — one definition: `src/core/repo-path.js` (`repoRelative`, `toPosix`); 150 `path.relative` call sites in 86 files under `src/modules` + `src/core` routed through it by script (private `.replace(/\\/g, '/')` / `.split(path.sep).join('/')` suffixes dropped, 17 now-unused `path` requires removed); `finding-registry.normPath`, `ignore-file._normPath` and `baseline.fingerprint` delegate to `toPosix`; `tests/visual.test.js` was the one test that built its expectation with `path.sep` and now asserts the canonical id. 101 of the 114 went green on Windows; `SUITE: PASSED`, determinism check and quick self-scan green. |
| 103 | **The Gluecron push→scan→verdict path was code-complete on both sides and connected to nothing in production until the emitter secret was set.** Established 2026-09-01 with vapron-4f and gluecron-com-78 while answering "what does GateTest expose for a Gluecron push webhook". Two defects were fixed on the way: `528e2ad7` — `/api/events/push` dropped Gluecron's `baseSha` before `scan_queue`, so every Gluecron scan would have been whole-repo enforced; `0737dc32` + `e3bd4e98` — the gate-verdict-aware `website/app/lib/gluecron-callback.js` was shadowed by a sibling `.ts` that every route actually bundled and that posted `passed` for any completed scan (tests were green because they imported the file that did not ship; `tests/lib-basename-collision.test.js` now guards the class). The intake accepts Gluecron gate.ts's legacy bearer shape AND the Signal Bus + HMAC shape on ONE secret, derives the same deterministic UUID eventId as Gluecron's emitter (constant `gluecron-gatetest-v1`; three vectors confirmed byte-identical against `gateTestEventId` at a56fef2 and pinned in `tests/events-push-base-sha.test.js`), and posts a `gatetest / scan` commit status to `POST /api/v2/repos/:o/:r/statuses/:sha`. | HIGH | **RESOLVED 2026-09-10** — `GLUECRON_EMITTER_SECRET` set on the gatetest.io box and `GATETEST_API_KEY` set to the same value on the Gluecron side (both sides, per Craig); `https://gatetest.io/api/events/push` moved from **503** (secret missing) to **401** (secret present, unsigned probe rejected) — the fail-closed shape the intake is supposed to have. The first real Gluecron push (`scan_queue` row with `host='gluecron'` and a non-null `base_sha`, then a `gatetest / scan` status on the commit) is the remaining proof point and will show up in production logs, not this table. |
| 112 | **`gatetest fix --apply --dry-run` wrote every fix to disk BEFORE printing "Would apply".** Found 2026-09-16 by reading the path end to end: `bin/gatetest.js` consulted `--dry-run` only after `runFixBatch` had returned, and `runFixOrchestration` writes the winning hypothesis (and swaps every candidate into the source path to run its tests, and a playback hit) on the way — the "plan" described changes already on disk, and `runFixBatch` then read the "would-be" content back FROM disk. Fix: `dryRun` is an orchestrator option — no winner write, no test swap-in (tests are reported **not checked**, Doctrine #1, rather than a pass never measured), no scratch dir, no flywheel event; the result carries `code` + `original` and `formatDryRunPlan` renders a per-file `+`/`-` diff. Control pair in `tests/cli-fix-orchestrator.test.js`: same fixture + same fake model — with `dryRun` every project file is byte-identical with its mtime pinned to 2001 unmoved and the plan names the change; without it the file is modified and the mtime moves. | HIGH | RESOLVED 2026-09-16 — three new tests green; the mtime assertion is proven non-vacuous by the apply-mode control. |
| 113 | **`enqueueScan` dropped `host` / `triggeredBy` and `/api/v1/scans` never wrote a row.** Found 2026-09-16 tracing the public API: `POST /api/v1/scans` called `enqueueScan` with `owner`/`repo`/`triggeredBy`/`metadata` and no `sql` — the store requires `repository`, `sha`, `sql` and had no `triggeredBy` at all — so it threw on every request, the catch logged it and the route still answered **201 "queued"**; `GET /api/v1/scans/:id` imported a `getScanByEventId` the store did not export, so every poll was a 404. Independently, the store coerced every host that was not `'github'` to `'gluecron'`, so an `'api'` row would have been labelled a Gluecron push and the worker would have fetched `https://gluecron.com/<hostname>/<path>` for five ticks then dead-lettered to Gluecron's callback. Fix: `KNOWN_HOSTS` (`gluecron`, `github`, `api`) is the one definition; `normalizeHost` keeps the documented default (`gluecron` when omitted) and **throws** on an unknown value instead of relabelling it as a trusted producer; `triggered_by TEXT` + `metadata JSONB` columns (idempotent `ADD COLUMN IF NOT EXISTS`), stored verbatim and returned by `claimNextJob` and the new `getScanByEventId(eventId, sql)`; the POST passes `sql`/`repository`/`sha`(digest of the URL)/`host:'api'`/`triggeredBy:'api_key:<id>'` and returns **503 QUEUE_UNAVAILABLE** when the row cannot be written; the GET reads the row with `getDb()`, maps queue `done`/`dead` to `completed`/`failed`, and returns `host` + `triggeredBy`; the worker marks non-`REPO_HOSTS` rows terminal with no scan and no callback. Control pairs: `tests/scan-queue-store.test.js` (host+triggeredBy+metadata persist as supplied; omitted → `gluecron`/null/null; `bitbucket` rejected with nothing INSERTed) and `tests/scan-worker-tick.test.js` (`api` row → terminal, 0 scans, 0 callbacks; identical `github` row → scanned). | HIGH | RESOLVED 2026-09-16 — 33 store tests, 42 worker/schema tests green. Not done: executing URL scans from the queue (Phase 2) — an `api` row is recorded and attributed, and the GET reports its terminal state honestly. **Phase 2 landed 2026-09-17** — the worker now tells the two `api`-row shapes apart by `metadata.url`: a git URL (github.com/gitlab.com) runs the SAME `runScan` path a repo-host job uses (same budget/time guards), `markDone`s the row, and records usage on the ledger under `apikey:<id>` via the existing `resolveAccountKey`/`recordUsage` (surface `'api'`) — no new identity scheme; a bare website URL is checked against `web-runtime-gate.js`'s own prerequisite list and, since the browser-runtime pass is not configured (and this synchronous one-job-per-tick worker cannot drive that gate's queued+polled dispatch to completion inline either way), the row is marked with the new terminal `not_checked` status (`markNotChecked`) and reason `web-runtime:not-configured` — never `done` with zero findings. No callback is ever sent for `api` rows (no Gluecron/GitHub consumer). `GET /api/v1/scans/:id` now imports one shared `publicStatusFor` (Doctrine #4, replacing a second hand-typed status table) that adds the `not_checked` public state and surfaces `reason` when present. Control pairs added: `tests/scan-queue-store.test.js` (`markNotChecked` stores the reason + empty findings, never `done`; `publicStatusFor` covers every internal status incl. `not_checked`), `tests/scan-worker-tick.test.js` (`api`+git URL → executed, `markDone`, usage recorded once, no callback; `api`+bare URL without the runtime configured → `markNotChecked`, no scan, no usage, no callback; `github` row unchanged), `tests/scan-worker-api-host.test.js` (`isGitRepoUrl` classifier: github.com/gitlab.com positive, lookalike domains and gluecron.com negative). **Phase 3 landed 2026-09-18** — gitlab.com is now actually fetched, not just recognised: `gluecron-client.ts`'s new `loadGitlabRepoFiles` reads a PUBLIC gitlab.com project (incl. subgroup paths, `group/subgroup/project`) via GitLab REST API v4's unauthenticated archive endpoint (`resolveGitlabDefaultBranch` first, since the archive endpoint has no "HEAD" alias like GitHub's codeload does), reusing `repo-snapshot.js`'s existing tar/gzip parser (GitLab's archive wraps entries in the same shape GitHub's does) via the new `fetchPublicGitlabSnapshot`/`gitlabTarballUrl` — no new dependency, no credential (self-hosted GitLab and private projects are out of scope by construction: `scan-executor.ts`'s `GITLAB_URL_RE` matches the `gitlab.com` hostname SEGMENT only). `scan-executor.ts`'s `runScan` now branches to a `runGitlabScan` BEFORE the two-segment owner/repo regexes (which would truncate a subgroup path); a 401/403/404 from gitlab.com — private, missing, or otherwise inaccessible — comes back `notChecked`/`gitlab:not-accessible` (`ScanResult`'s new fields) rather than a plain failure, and `runApiHostJob` (`scan-worker.js`) now marks that `not_checked` via the existing `markNotChecked` instead of retrying/dead-lettering a target that will answer identically forever; any other failure (network, timeout) keeps the normal retry/terminal classification every other host gets. Control pairs: `tests/repo-snapshot.test.js` (`fetchPublicGitlabSnapshot` — positive: subgroup path fetched and parsed; negative: 401/403/404 throw with `.httpStatus` set, a 500/network failure does not, so it is never mistaken for "not accessible"; project-path validation rejects `..` traversal segments) and its new `gitlab.com fetch-layer wiring` describe block (source-text contract on the TS files, same approach `tests/github-hardening.test.js` uses), plus `tests/scan-worker-tick.test.js` (a `notChecked` git-URL scan → `markNotChecked`, never `markFailed`/retried, no callback) and `tests/scan-worker-api-host.test.js` (`gitlab.com.evil.example`, `notgitlab.com`, and a self-hosted `gitlab.mycompany.com` all still miss the classifier). github.com path unchanged. |
| 107 | **Admin softening of the CI/CLI gate — investigated, and turned out to be a promise with no code behind it.** KI #107 had flagged the risk that this repo's `.gatetest.json` (`owner: "crclabs-hq"`, `admin: true`) could make our own CI gate advisory, in direct tension with Doctrine #9 (our own scanner must be able to block our own PR) and with Forbidden #25's own wording in CLAUDE.md ("admin paths ... auto-fix and pass"). **Reproduction 2026-09-16 found the risk had never materialized in code:** no file in the plain scan/gate path (`bin/gatetest.js`, `src/core/runner.js`) ever read `.gatetest.json`'s `admin`/`owner` keys or `process.env.GATETEST_ADMIN` — `config.js`'s own `KNOWN_ROOT_KEYS` comment says those keys are consumed *outside this process*. A synthetic blocking `secrets` finding on a fixture carrying this repo's exact admin config returned `GATE: BLOCKED` / exit 1 identically with and without `GATETEST_ADMIN=1` set — the flag was completely inert for gate enforcement; the only place admin softening existed in code was the customer-facing local pre-push template (`integrations/husky/pre-push`), never this repo's own CI. **Fixed per Forbidden #25's own recommendation on file:** `src/core/admin-override.js` is the one definition (Doctrine #4) of the softening decision, imported by `runner.js` and `json-output.js`. `.gatetest.json`'s `admin`/`owner` keys NEVER soften the gate — `admin: true` was removed from this repo's `.gatetest.json` (`owner` stays; it is a legitimate no-op for this decision, read by other consumers per `config.js`). ONLY `GATETEST_ADMIN=1` in the environment of the current run can soften a BLOCKED result, no workflow in `.github/workflows/` sets it, and it is never silent (Forbidden #16): `runner.js` prints a loud `GATE SOFTENED` notice and every summary carries `adminOverride` + `rawGateStatus`, which `json-output.js` exposes so an editor/CI consumer sees the override too, not just the terminal. Documented for legitimate local use: one line in `.env.example`. Control pair in `tests/admin-override.test.js` (unit-level runner + spawned real CLI against a fixture with this repo's exact `.gatetest.json` shape): (a) blocking finding, no env var → `GATE: BLOCKED`, exit 1; (b) same finding, `GATETEST_ADMIN=1` → exit 0, stderr AND the JSON contract both name the env var and say `SOFTENED`, and the finding is still reported, never hidden. | MEDIUM | RESOLVED 2026-09-16 — softening is now real, opt-in only via the env var, and never silent; `.gatetest.json` no longer carries a repo-wide `admin: true`. The `prSize` dogfood-depth half of this KI was already DONE 2026-09-05 (`fetch-depth: 0` on the Self-Scan job). |
| 114 | **`tests/security-inert-patterns.test.js` took ~36s of its 60s per-file budget on an idle machine** (19.2s measured in the cloud container) and was cancelled at the ceiling under load (2026-10-03): a red suite with no defect. **The KI's hypothesis (building the full module set per test) was wrong.** Profiled 2026-10-04: every scan helper's `SecurityModule.run()` starts with `_checkDependencies` — an `npm audit --json` subprocess, ~407 of ~439ms per run, against ~30ms for all file-scan phases combined; the file does ~50 scans, so the audit was nearly all of its wall-clock, and being network-bound it is exactly what gets cancelled under load. Fix (PR #960): one `newModule()` factory stubs `_checkDependencies` on the instance at all nine `new SecurityModule()` sites; no assertion read `security:npm-audit`. 19.2s → 0.5s, 58/58 tests unchanged, nothing skipped or weakened; not moved to `tests/heavy/`, no `src/` change. Known gap recorded: the audit path has no direct fast-suite test (nearest: `tests/dependency-reachability.test.js`). | LOW | RESOLVED 2026-10-04 — merged in #960 (`2931f85d`). |
| 112 | **Issue #630 follow-ups G3/G4/G5, surfaced by the same reporter, not fixed by the #630 PR (a second, unrelated KI already used #112 above — see `docs/ROADMAP.md`'s Known Issues numbering; this row is the G3/G4/G5 item, not the dry-run one).** **G3** — `--json` had whole-run `duration` but no per-module timing. **G4** — `.gatetest.json`'s `ignore` key was accepted and read by nobody; a customer whose build pipeline templates the JSON file but doesn't also hand-maintain `.gatetestignore` got silent no-op suppression. **G5** — `envVars` checked "does an `.env.example` exist" once at the repo ROOT and applied that answer to every workspace; on Tallrig's 76-workspace platform monorepo this turned 291 of 1,081 findings in unrelated packages into blocking errors. Plus one item added to the same PR: **`.gatetest.json`'s 13-unread-keys warning was stderr-only**, invisible to `--format json` and the PR comment. All four RESOLVED 2026-09-22: G5 — `.env.example` is resolved per the OWNING workspace (`src/core/workspaces.js`, the one definition); a miss only blocks when the reading package itself ships its own `.env.example` and fell through it, proven on a synthetic 3-workspace fixture (2 blocking → 0 blocking, 1 → 3 warnings). G4 — `ignore-file.js`'s `load()` takes the config array as extra lines into the SAME parser, no second matcher; `runner.js` reads `config.get('ignore')`. G3 — `doc.modules.list` carries `{module, status, durationMs}` per module, sourced from the same `TestResult.duration` the console reporter already prints. Unknown-keys — `GateTestConfig#getUnknownKeysCheck()` is `null` when clean (nothing emitted) or a `config:unknown-keys` info-severity, never-blocking finding naming every key with a "did you mean X?" hint or an honest "no equivalent in this version"; threaded onto `summary.configCheck`, read by both `console-reporter.js` and `json-output.js`. Control pairs in `tests/env-vars.test.js`, `tests/ignore-file.test.js`, `tests/runner-suppression.test.js`, `tests/cli-format-json.test.js`, `tests/config-unknown-keys.test.js`. | MEDIUM | RESOLVED 2026-09-22 — all three original defects plus the config-check addition; corpus (`scripts/real-world-precision.js`) and determinism (`scripts/determinism-check.js`) re-run clean. |
| 129 | **A deadline-partial hosted read was posted as a terminal `error`.** Incident 2026-11-16: the git host's merge train read the `error` for a scan with 129 of 200 files unreadable (the `deadline` read status, during a queue stall) as a final refusal and stranded four PRs for 2 hours. Fixed 2026-11-17: when every unreadable file is `deadline` and the job carries no `metadata.readRetry`, the worker re-queues it ONCE at the first backoff step (30 s; `requeueForReadRetry`, bounded in SQL by the marker and `attempts < MAX_ATTEMPTS`) and both hosts show `pending` ("retrying the unread files") meanwhile; the retry's own result is posted as before (`error` if still partial). Any other read status (404, too large) is never retried. The Merjax payload carries `readPartial {cause, unread, attempted, retrying}` only for a read-partial scan; the `◐ Partial:` / `could not be read from the git host` text is pinned by `tests/read-partial-retry.test.js`. **Remaining:** if the retry's worker dies, `reclaimStuck` re-runs it under the existing attempt cap (no extra read-retry). | MEDIUM | RESOLVED 2026-11-17 — PR 8850 (`fix/read-partial-retry`); the Merjax half is merjax.com #8851. |
| 32 | **Two fully-built modules never registered: `src/modules/cve-feed.js` + `src/modules/sbom.js`** (claims audit 2026-06-09). SBOM registered 2026-06-18 (module 111, `full` + `nuclear`). The CVE feed was held back on the network-call policy (Boss Rule 7). | MEDIUM | RESOLVED 2026-11-15 — Craig's standing rule of 2026-11-15, everything built is turned on unless testing shows real harm, settled the policy. `cveFeed` is registered as module 125 in `standard`, `full` and `nuclear` (not `quick`, Craig's call under Boss Rule 3), PR pending on branch `fix/cvefeed-registered`. What leaves the machine is ecosystem, package name, version and advisory ids to `api.osv.dev` over the guarded fetch, never code (request body captured in `tests/cve-feed-registered.test.js`); `--offline` and an unreachable feed report NOT CHECKED. Live testing against api.osv.dev found three defects in the never-run module, fixed in the same PR: severity read the CVSS vector as a number (every advisory scored LOW), the batch answer carries ids only (no summary, severity or fix), and warnings were filed as passing checks. See `docs/MODULES.md` Module 125. |
| 110 | **`src/modules/cve-feed.js` is dead code and the CVE to version-bump fix path can never fire** (found by the 2026-09-10 copy fact-check): the module was not registered, so it never ran. | MEDIUM | RESOLVED 2026-11-15 — registered (module 125, Craig's rule of 2026-11-15, PR pending on branch `fix/cvefeed-registered`); it now emits CVE/GHSA ids (`cve-feed:<ecosystem>:<name>:<advisory id>`, alias CVE in the message) and the fix version for the installed release line, which is what `lib/cve-to-fix.js` triggers on. Whether the fix path opens a version-bump PR end to end is not checked here. |
| 150 | **hardcodedUrl:localhost fires on an env-overridable loopback default (2026-11-19, sazvy #9074, `services/inbound/src/mx-bridge.ts:198`).** a `deps.env` lookup of `MX_BRIDGE_URL` that falls back to `http://127.0.0.1:4100` is a box-local server bridge (Postfix pipe to a local API), not code shipped to browsers. | MEDIUM | **Resolved 2026-11-19** by PR 9213 (merged 04:38Z, live at 1a2793a5e 04:52Z): a loopback default behind an env read in a clearly server-side file (ts/js/mjs/cjs, not under pages/components/public/ui/hooks/client/frontend, not `*.client.*`, no `use client`) reports at warning; anything that may ship to a browser keeps the error. Our own `website/app/fixes/page.tsx` moved to `siteUrl()` instead of being exempted. Sazvy told. |
| 156 | **Rule-standing Stage 1 is built and reviewed but not open (2026-11-19).** Stage 1 (branch `feat/rule-standing-stage-1`, head c37c18fdd, reviewed PASS over four rounds, not yet a PR) floors exactly 25 ledger rules by class or defect token (ssrf included); the untrusted `enforceStanding` input is withheld both ways; sql migration rules and env-vars are not floored. | MEDIUM | **Resolved 2026-11-19** by PR 9193 (opened ~02:00Z with the four-round review history, merged 03:36:52Z, live by 05:18Z at 0845407e2): rule standing gates blocking (Doctrine 16), floors by class and defect token. The Stage 0 follow-ups (nightly regeneration, console line, `/precision` columns, nine unstable ids) stay with GT-S.12/GT-S.13. |
| 162 | **The scan queue has no notion of priority (gatetest-8e, 2026-11-19).** Scans are claimed oldest first. During the 08:20-09:00Z backlog (oldest wait 46 min), a missing verdict threw away green merge-train batches on other platforms (Tallrig PR 9153 lost a batch of about 40 min). The lead fixed it by hand at 08:52Z, moving two train heads to the front with a guarded `next_run_at` update on still-queued rows. A merge-train or landing request should outrank an ordinary PR scan automatically. Merjax now sends `pullRequestNumber` and could flag a train request. | MEDIUM | **Resolved 2026-11-19** by PR 9287 (merge 06d01d480, 18:22:49Z): a merge-gate request is claimed first, with a starvation guard so age still breaks ties; PR 9297 (merge 98f23a60c, 20:05:46Z) gives a rerequest the same class. Verified in git, not in production behaviour. Recorded by lead session gatetest-4d. |
| 163 | **When the chosen callback fails, PR 9042's silent twin rows are marked `undelivered`, and `resendUndeliveredVerdict` can then re-send one under its own event id on a redelivery (independent review of PR 9042 at 1d890db9e, gatetest-84, 2026-11-19).** The `recordSilentRows` comment says a silent twin never sends. A host could then receive two verdicts for one sha, both the same result. | LOW | **Resolved 2026-11-19** by PR 9309 (merge c009917a6, 15:20:40Z): a coalesced group re-sends once, under the chosen row; permanent refusals are never re-sent; a long Retry-After ends in-place retries. Verified in git from the merge title; the PR's code was not re-read. Recorded by lead session gatetest-4d. |
| 167 | **authBypass did not recognise a project-local gate unless its name fit the guard pattern (Nyilo, 2026-11-19).** `AUTH_HEURISTIC_RE` read only a definition whose name looked like a guard, so a route whose first statement called `admitSiteWrite` or `requireOwner`-style helpers was reported unprotected (the `const r = await gate(req); if (r instanceof Response) return r` shape). The row was held on another branch and never reached this table; it is recorded here from the merge. | HIGH | **Resolved 2026-11-19** by PR 9308 (merge 48cda1a23, 20:05:48Z): a project-local gate proven by its definition protects a route, and a `{ params }` handler's real body is read; the header-presence helper shape was dropped in review (commit cb78aca98). Recall gaps found in its adversarial review are KIs 171 and 172. The notice to the Nyilo session could not be delivered (session unreachable). Recorded by lead session gatetest-4d. |
| 169 | **The GitHub path still posts a green commit status for a partial scan (found 2026-11-20 while fixing the Merjax payload).** `toCommitState` (`website/app/lib/github-callback.js:122`) returns `computeGateVerdict(...).state`, which is `success` for an engine-fallback or budget-cut result with no blocking finding; only the description says "Partial" (`buildDescription`, lines 190-198). The Merjax payload now sends `error` for the same results (could-not-judge, merge blocked, asked again); GitHub's commit-status vocabulary has `error` and `pending` but no neutral, so the fix is to return `error` or `pending` from the verdict for a cut or fallback result, with a control pair, owned by the verdict module (`gate-verdict.js`) so both hosts read one answer. Doctrine 6: a pass from a fallback never wears the green tick. | HIGH | FIXED 2026-11-20. PR 9327 (merge 1049741e5) sends a fallback, budget-cut or crash scan with no blocker to Merjax as error; PR 9329 (merge 2603a9c49) makes the GitHub commit status error for the same results, from one answer in gate-verdict.js (`incompleteRun`); a cut with a real blocker stays failed. Both live at d26c564ee (/api/platform-status, read 2026-11-20). PR 9342 (merge 224ae089a) makes the cut detection read engineMeta.budget whatever gateStatus the row carries. GT-F.220. Recorded by lead session gatetest-4d. |
| 174 | **authBypass misses an arrow-function route handler whose gate result is ignored (adversarial review of PR 9308, 2026-11-19; recall gap, pre-existing on main).** `export const POST = async (req) => { const r = await gate(req); await db.insert(...) }`, with the gate result never acted on, is not reported. | MEDIUM | **Resolved 2026-11-21** on branch fix/authbypass-arrow-and-local-gate (code commit f09121f1e, not yet merged): an exported arrow handler is read like a function handler. GT-F.221. |
| 175 | **authBypass misses a same-file local gate helper whose result is ignored (adversarial review of PR 9308, 2026-11-19; recall gap, pre-existing on main).** A handler that calls a gate helper defined in the same file and discards what it returns is not reported. | MEDIUM | **Resolved 2026-11-21** on branch fix/authbypass-arrow-and-local-gate (code commit f09121f1e, not yet merged): a same-file helper whose bound result is not acted on no longer counts as protection. GT-F.222. |
| 173 | **Budget-cut scans were reported as complete passes from 2026-11-15 (gatetest-8e, measured 2026-11-19/20).** `cutStatusOf` in `src/core/gate-status.js` derived a cut only when `gateStatus` was REPORT_ONLY, so a run whose `engineMeta.budget` says modules were deferred was sent as a clean verdict. Measured hosted scans carrying a cut: merjax.com 311 of 514, tallrig 215 of 362, davenroe 53 of 67, gatetest 8 of 531. Example: row 7381 had `engineMeta.budget` {ran 30, intended 82, deferredCount 52} and was sent as "4845 issues across 30 modules, none blocking". The root cause of the cuts was `crossFileTaint` taking 156.7 s of the 234 s budget on scan 7384 (stopped by #9331, merged 2026-11-19). | HIGH | FIXED 2026-11-20. PR 9342 (merge 224ae089a, gatetest-8e) derives the cut from engineMeta.budget whatever gateStatus the row carries; PR 9327 (1049741e5) and PR 9329 (2603a9c49) send such a run as error (no blocker) or failed (a real blocker) to Merjax and GitHub; PR 9331 cut crossFileTaint, the module that spent 156.7 of 234 s, at its module budget. All live at d26c564ee (/api/platform-status, read 2026-11-20). Scans recorded before that commit keep the mislabel; re-request any verdict relied on. GT-F.220. Recorded by lead session gatetest-4d. |
| 176 | **A PR verdict could read passed while a changed file was never read (Doctrine 6, 2026-11-20; Tallrig saw 4000 of 8219 files, Merjax 4000 of 6767).** The hosted read stops at 4,000 files and the verdict said "passed, none blocking in this change" without saying whether the PR's own files were among them. PR 9328 reads changed files first and reports `changedAllRead`; nothing consumed it. | HIGH | FIXED 2026-11-20. PR 9328 reads changed files first and reports `changedAllRead`; PR 9431 turns it into the verdict. A result with `changedAllRead === false` and no blocking finding is now `error` (could not judge) on Merjax and GitHub, from `computeGateVerdict` and `incompleteRun` in `website/app/lib/gate-verdict.js`; a real blocker stays failed; `true` and `null` are unchanged. Branch fix/unread-changed-names-paths (follow-up to 9328 and 9431) puts `changedUnread` {count (null when the head read hit the wide cap), up to 20 sorted paths} on the result and the sentence names the count and up to 5 paths with +N more; with count null it keeps the at-least-one wording. GT-F.225. |
| 178 | **A changed file beyond the 6,000-file wide read cannot be seen, so a PR on a repository that large is "unknown", not judged (2026-11-20, found on PR 9482's own gate).** The hosted scan finds a change's files by comparing head and base content, and both reads stop at 6,000 files. On a larger tree (this repository has 6,788) a changed file past the read is invisible: #9431 first called that "not read" on every PR and blocked them all; PR 9482 makes it `changedAllRead: null`, which gives the earlier verdict with its partial-coverage note. That is not a judgement of the change. | HIGH | RESOLVED 2026-11-20 by PR 9515 (merged 71c304971, live on gatetest.io the same day): both reads carry a sha256 digest of every text file, so the changed set is complete past the 6,000-file wide read and every changed file is read (changed-first into the 4,000 engine cap); `changedAllRead` is false only when the changed files exceed the cap or one became unreadable, with the exact count and paths. Control pair: tests/changed-set-complete-beyond-cap.test.js (real 6,050-file tar). GT-F.226 was delivered this way instead of the host compare API. |
| 180 | **authBypass's fallback window can credit a route with its neighbour's guard (reported 2026-11-20 by the Merjax lead from merjax.com #9363, cf9e1b2ad).** `src/modules/auth-bypass.js:257`: when neither the registration call's parentheses nor a brace body can be parsed, the handler is taken as the next 300 characters, which can cross into the next route registration. A genuinely unguarded route sitting directly above a guarded one could be passed (recall), and the reverse could misreport. Merjax's own scanner had the same shape with a 1200-char window. | MEDIUM | RESOLVED 2026-11-20 by PR 9526 (b4d774c28): the fallback window stops at the next registration that is real code (a match inside a comment or string, judged on the module mask, does not count). Control pair and comment/string controls in tests/auth-bypass-fallback-window.test.js; corpus PASSED (20 repos). GT-F.231. |
| 181 | **The nightly trainer adds about 16 files a night to `docs/trainer/` (2268 by 2026-11-20).** This pushed the repository past the hosted scan's 6000-file head read and blocked every PR (#9514 packed the 1868 reports dated before 2026-10-01 into one archive; 4696 text files after). With #9515 live, a large repository is judged correctly, but the reports still grow the tree without bound. | LOW | RESOLVED 2026-11-20 by PR 9527 (aa8c3730e, gatetest-ce): the nightly publish packs months older than the newest test-pinned date into docs/trainer/archive/ byte-exact, and `carry` skips months an archive on HEAD already covers. GT-F.232. |
| 182 | **Files no hosted scan can read are disclosed only on a capped read, and a null `changedAllRead` can still finish success (re-review of PR 9515 by gatetest-ce, 2026-11-20; Doctrine 6).** A file that is binary or over 1 MB on both sides is never counted, and the "never read" sentence appears only when the repository is over the 4000-file engine cap (`scan-executor.ts` ~593), so a smaller repository discloses nothing. When digests are incomplete, `changedAllRead` is null and the verdict can pass on `coverageTruncated` alone. | MEDIUM | RESOLVED 2026-11-20 by PR 9537 (2c5f35797, gatetest-ce, live the same day): every report says how many listed files were never read (binary or over the per-file limit), and a PR whose changed set is unknown is not judged, not a pass; a fully read head with an unreadable base stays a pass. GT-F.233. |
| 183 | **The weak-hash rule only catches md5/sha1 hashing a credential (found 2026-11-20 reviewing Merjax's weak-crypto change, merjax.com #9531).** `src/modules/security.js` `_checkWeakPasswordHashing` (~:1208) fires only with a credential word within 2 lines: md5/sha1 used for a signature, a MAC by hand or an integrity check is never reported, nor `const ALG = 'sha1'; createHash(ALG)` or `subtle.digest('SHA-1')`. Cache keys, ETags and fingerprints must stay quiet. | MEDIUM | RESOLVED 2026-11-20 by PR 9536 (2c3652126, gatetest-ce): the new rule `weak-integrity-hash` (warning) reports md5/sha1 in signature, MAC and integrity use, including same-file const aliases and WebCrypto SHA-1; 0 corpus hits, no speed cost. Follow-ups are KI 184. GT-F.234. |
| 187 | **ciSecurity missed `${{ inputs.* }}` injection and flagged address-named echoes (Tallrig benchmark, 2026-11-21).** `shell-injection` read `github.event.*` leaves and `head_ref` but not the `${{ inputs.* }}` spelling used by workflow_dispatch and workflow_call (misses: add-ssh-key.yml:106, manual-unblock.yml:63); `secret-echo` fired on an echoed variable whose name ends _IP, _HOST, _HOSTNAME, _DOMAIN, _URL_HOST, _REGION or _PORT (app-stack-bootstrap.yml:171, 191, 204). `github.event.pull_request.*`, `github.event.issue.*` and `github.head_ref` were already covered and are unchanged. | MEDIUM | RESOLVED 2026-11-21 by branch fix/ci-security-inputs-and-ip-echo: `inputs.*` joins the leaf test (same sha/number/id exemption), except an input the file declares as choice, boolean, number or environment, which the dispatch API validates (trpc release-manual.yml, found by the corpus); a credential-looking name with one of those suffixes is not a credential, while `${{ secrets.X }}` still fires whatever X is named. Control pairs in tests/ci-security.test.js. No severity change. |
| 191 | **Every /admin header read "cannot tell - the compare API answered 401", and four dead services were still shipped (found 2026-11-21, bug-hunt mandate).** `admin-build-status.ts` compared the deployed commit against the frozen GitHub mirror (`crclabs-hq/GateTest`); it now reads Merjax `ccantynz/gatetest` main through the commits listing with the configured read token and says not read, with the real reason, when it cannot. Removed as obsolete (port 22 closed 2026-09-16; Vercel-era cron): the SSH self-heal (`ssh-heal.js`, `/api/heal/ssh`, `GATETEST_SSH_*`), `scripts/sandbox-worker.js` with the compose `worker` service and its Dockerfile copy. `estate-probe.yml` named no target on box 161, only a stale comment, now corrected. **Open:** `admin/tabs/NuclearScanTab.tsx` still calls `/api/heal/ssh` (reads 404 as "SSH heal off", never runs it) and `api/scan/ci-fix/route.ts` dispatches a workflow on the frozen GitHub mirror; both for their owners. | Fixed 2026-11-21 |
| 188 | **A module whose file fails to load is only a stderr warning in the pre-scan header and a "N modules" count (found 2026-11-21 on sazvy-com-2c: the installed `@gatetest/cli` 1.63.0 with no node_modules printed "Could not load module" for visualRegression and crossBrowser, and the header still said "across 91 modules").** The run result already listed the module in `notCheckedModules` (the load failure is registered with the runner), but the header and `modules.total` counted it as run, the reason read "could not be loaded (Error: Cannot find module 'pngjs' ...)", and `modules.list` carried `notChecked` with no `kind` for it while a skipped module carried `kind: "not_checked"`. | HIGH | RESOLVED 2026-11-21 (branch `fix/unloadable-module-not-checked`): the reason is one wording from one function (`loadFailureReason`, registry.js): `could not load: pngjs`; a module that will not load is `loadFailed` in `notCheckedModules`, listed `kind: "not_checked"` in `modules.list` through the one reader `moduleNotCheckedFacts` (not-checked.js, used for a skip and a crash alike), counted in `modules.notLoaded` and in neither `modules.total` nor `modules.failed`, named in the headline, the console `NOT CHECKED` line, SARIF and the pre-scan header (`across N modules` counts only modules that load); the gate stays BLOCKED. `tests/module-unloadable-not-counted.test.js`, with controls (a normal run's `notCheckedModules` is `[]` and its totals are unchanged; a runtime throw is still "crashed"). Not changed on purpose: `notCheckedModules` is crash and load failure only, `modules.list` also marks modules that skipped saying they could not look (no key, no URL). Those are two sets by design, now read by one function. |
| 193 | **`.gatetestignore` lines written with printed rule keys could do nothing, silently (reported 2026-11-21 by Merjax from its first uncapped full run, ccantynz/gatetest #25445; 9 documented exceptions had no effect). RESOLVED.** The multi-colon grammar already existed (ignore-rule-id.js); what still failed: a key holding `@` (a scoped package name) was cut as a file scope, a check printed as one word never matched `module:word`, and `head:rest` where the head is no module was read as a misspelt module and matched nothing. Fixed in `src/core/ignore-file.js`: an `@` at the start of a segment belongs to the key; a head that names no registered module is read as the rule id; and `usage()` returns `notApplied` (file, line, text, reason, effect none), carried in the report as `ignoreFile.notApplied` printed by the console and carried by SARIF as warning notifications. Tests: `tests/ignore-file-printed-keys.test.js` (round trip over every check name the modules can print). GT-F.238. |

## VISUAL & RUNTIME TESTING SPEC — TOOL 1 SHIPPED (READ THIS EVERY SESSION)
**Authorization:** Craig 2026-07-01 — full 10-tool spec handed over
(`GATETEST_VISUAL_SPEC.md`) with the directive to build Tool 1 first:
*"This single tool would have caught the Vapron redesign before it went
live."* The 10 tools, in the spec's stated build order: `visualRegression`
(Week 1, **SHIPPED**), `interactiveElements` (Week 2, **SHIPPED this
session**), `apiHealth` (Week 3), `performanceBudget` + `mobileRendering`
(Week 4), `formTesting` + enhanced `consoleErrors`/`runtimeErrors` (Week 5),
`deployGate` (Week 6, orchestrates all the above). Tools 3-10 are
recorded here so future sessions pick up the build order instead of
re-asking Craig — same pattern as the FIX-FIRST BUILD PLAN and the
Hyper-Aggressive Roadmap above.

**Cross-repo boundary decision (read before touching this module again):**
`visualRegression` was built inside GateTest (`src/modules/visual-regression.js`)
using Playwright + pixelmatch/pngjs — Playwright is an already-approved
GateTest dependency (see the Playwright-as-internal-dep decision below);
pixelmatch/pngjs are pure-JS, zero native bindings, added this session
directly at Craig's request. The **Jarvis platform** (`/opt/jarvis`,
separate repo/infra, `MarcoReid Intelligence Systems`) has its own
CLAUDE.md with an explicit **Rule 5 — "No Playwright... extend
`src/screenshot-service.js`"** for Jarvis's own orchestration code. To
respect both governing documents at once: the GateTest module itself
never hardcodes a Jarvis path or Jarvis's Slack bot token — `baselineDir`,
`platform`, `slackWebhook`/`SLACK_WEBHOOK_URL`, and `slackBotToken`/
`SLACK_BOT_TOKEN` are all config-driven with product-local defaults
(`.gatetest/visual-baselines/`). Jarvis orchestration (`audit-runner.js`
or a future wrapper) is expected to invoke GateTest as a subprocess/CLI
call — same pattern `audit-runner.js` already uses for build/test
commands — and pass `baselineDir: /opt/jarvis/visual-baselines/{platform}`
explicitly when it wants cross-platform monitoring. This keeps Playwright
entirely inside GateTest's own dependency tree; Jarvis's `package.json`
never needs it, satisfying Rule 5 to the letter.

`visualRegression` module contract: screenshots every configured route
at desktop (1280px) + mobile (390px) full-page, stores baselines under
`{baselineDir}/{platform}/{viewport}/{route-slug}.png`, diffs via
pixelmatch on first-mismatch-fails-open dimension padding (page grew/
shrank counts as real diff, doesn't crash), fails the check when diff
exceeds `threshold`% (default 5). `maskSelectors` config hides
dynamic-content regions (timestamps, live counters) before capture.
`updateBaseline: true` accepts an intentional redesign as the new
baseline. On a failing diff, best-effort Slack notification: bot-token
upload of a baseline|current|diff composite image when configured,
text-only webhook summary otherwise — both non-blocking (Forbidden #15).
Registered in the `wp` and `web` suites alongside `runtimeErrors` /
`explorer` (needs a live URL + Crontech-class worker; skips gracefully
on Vercel serverless same as its siblings). Real-repo proof: ran against
`https://vapron.ai` this session — first run created 1280×7098 (desktop)
and 390×11683 (mobile) full-page baselines; second run against the live
site again confirmed the pass path (0.05% / 0.06% diff, well under the
5% threshold); unit tests cover the fail path (synthetic PNGs, diff >
threshold → error-severity check + Slack notify invoked).

**Tool 2 — `interactiveElements` (link + button liveness crawler), SHIPPED
this session.** Built at `src/modules/interactive-elements.js`, deliberately
NOT a duplicate of `explorer` (which already does full autonomous QA:
forms, toggles, disclosures, screenshots, and clicks every button with
no safety list). `interactiveElements` is narrower and safety-first —
built specifically to close the gap the spec calls out: *"Destructive
buttons (delete, cancel) must not actually fire."*

- **Links** (`<a href>` without `role="button"`) are verified with a
  direct HTTP request, not a simulated click — faster, catches
  server-side 404s a client-side router would swallow, zero destructive
  risk. HEAD is the fast path; a HEAD timeout/4xx/5xx is verified with a
  real GET before being trusted (`_checkLinkLive`) — Next.js middleware
  routes can mishandle HEAD while GET works fine, confirmed against real
  `vapron.ai` routes during this session's proof run.
- **Buttons** (`<button>`, `[role="button"]`, `input[type=button|submit]`)
  ARE click-tested — there's no way to verify "does this do something"
  without clicking. Before clicking, the label is checked against a
  destructive-action pattern list (delete/cancel/unsubscribe/deactivate/
  sign out/archive/revoke/terminate/reset/ban/wipe/purge/...) —
  matches are skipped, never clicked. The pattern list only fires on
  short imperative labels (≤ 40 chars, doesn't end in `?`) — a long FAQ
  question like *"Can I cancel at any time?"* is NOT an action button
  and must still be click-tested; confirmed as a real false-positive
  against zoobicon.com's pricing FAQ during this session's proof run.
- **Dead-button detection** diffs page URL, `body.innerHTML.length`, a
  broad dynamic-UI selector count (dialogs/menus/dropdowns/popovers/
  toasts/`aria-expanded`), the clicked element's OWN class/aria-expanded/
  aria-pressed/data-state (catches React/Vue toggling state on the
  trigger itself), AND `<html>`/`<body>` class state (catches
  Tailwind/next-themes-style dark-mode toggles that touch the document
  root, not the button or body content — confirmed as a real false
  positive, "Toggle colour theme" on vapron.ai, before this signal was
  added). Modals opened by a click are dismissed (Escape, then a
  best-effort close-button click) before the next element is tested.
  Scrolling before element discovery is capped at a small step count so
  infinite-scroll pages can't turn one visit into an unbounded crawl.
- Reuses `checkUrl`/`fetchPage` from `live-crawler-http-helpers.js`
  rather than duplicating HTTP-fetch logic. 17 unit tests.
- Registered in the `wp` and `web` suites alongside `runtimeErrors` /
  `explorer` / `visualRegression`.
- **Real-repo proof**: `vapron.ai` (found 3 genuinely broken/hanging
  links — `/products`, `/forgot` hang 15s+ even under plain `curl`, not
  a module artifact; 7 remaining "dead" nav-category buttons are
  hover-only mega-nav triggers, a legitimate tap/keyboard-accessibility
  finding, not a false positive) and `zoobicon.com` (found likely-dead
  `Start Pro trial` / `Start Agency trial` / `Join the waitlist` CTAs on
  `/pricing` and dead FAQ accordion buttons — exactly the class of bug
  this tool exists to catch on a revenue-critical page).

**Tool 3 — `apiHealth` (endpoint status/timing/content-type checker),
SHIPPED this session.** Built at `src/modules/api-health.js` on top of
TWO pieces of infrastructure that already existed and were reused
rather than duplicated: `src/core/endpoint-discovery.js` (finds
(url, method, params) to test — OpenAPI spec > HTML crawl of forms/
links > a curated common-paths guess list) and
`src/core/live-probe-runner.js` (the HTTP engine already built for the
live-pentest-probe family — per-host rate limiting, per-request
timeout, wallclock budget, blocked-host SSRF protection). apiHealth
does NOT go through `authorization-gate.js` — unlike liveSqlInjection/
liveXss/etc. it never sends attack payloads, only benign valid/missing-
parameter requests, the same trust level as `liveCrawler` /
`interactiveElements`. Being pure HTTP (no Playwright), it's the first
tool in this spec that runs fine on Vercel serverless, not just the
Crontech-worker path.

- Per discovered endpoint (grouped by method+url, deduped across the
  per-param rows endpoint-discovery emits): a bare request with no
  parameters (the "invalid input" case — a well-behaved API should
  400/422, not 500) and a request with every parameter filled with a
  type-inferred benign value (email/url/id/phone/password/date
  heuristics on the param name). OpenAPI path parameters
  (`/users/{id}`) are substituted into the URL before sending — they're
  part of the route, not an optional input.
- Findings: 5xx on either request (error); 404 on a route sourced from
  OpenAPI/explicit-config/a real HTML crawl — NOT a speculative
  common-paths guess (error); an API-shaped endpoint (path contains
  `/api/`, `/graphql`, `.json`, `/wp-json/`, a non-GET method, or an
  OpenAPI source) answering with `text/html` instead of JSON — the
  literal "returns HTML instead of JSON" bug named in the spec (error,
  gated to TRUSTED sources only — see the false-positive note below); a
  2xx response claiming `application/json` that doesn't actually parse
  (error); response time over a slow/critical threshold (default 5s
  warning / 15s error).
- **Real false positive found and fixed during the vapron.ai proof
  run**: the wrong-content-type check originally fired on ANY
  API-shaped endpoint, including speculative common-paths guesses like
  `/graphql` and `/wp-json/wp/v2/users` on a site that runs neither
  GraphQL nor WordPress — those correctly get the site's normal
  200-status catch-all page back, which is expected behaviour for a
  guessed route, not a bug. Fixed by gating the check to `trusted`
  sources only (same gate the 404-check already had).
- Known, documented limitation (not silently overclaimed): this module
  cannot validate response BODY SHAPE against a schema (a tRPC
  procedure returning 200 with the wrong fields) — that needs a real
  contract to diff against, which is `trpcContract`'s / the static
  `openapiDrift` module's job. apiHealth only proves the endpoint
  answers, answers fast enough, and answers with the right
  content-type.
- 17 unit tests via a fake-runner injection (the real `LiveProbeRunner`
  blocks localhost/private IPs by design, so a local test server can't
  be used — same pattern `live-sql-injection.test.js` already uses).
  Registered in the `wp` + `web` suites.
- **Real-repo proof against `vapron.ai`**: 21 endpoints checked, 3
  genuinely broken (timeouts on `/api/login`, `/search`, `/download`,
  `/redirect`), 4 slow (one at 20989ms). This independently
  corroborates the `interactiveElements` proof from the same session —
  two completely different code paths (link-liveness HTTP checks vs.
  API endpoint probing) both surfaced the same underlying reliability
  problem on vapron.ai.

**Tool 4 — `performanceBudget` + `mobileRendering`, SHIPPED this
session.** Two modules, both from the spec's Week 4 grouping.

`performanceBudget` (`src/modules/performance-budget.js`) is the LIVE
counterpart to the existing `performance` module, which is entirely
static (bundle size from build output, HTML/JS regex checks, and a
check for whether the `lighthouse` CLI is *installed* — it never
actually loads a page). This module opens the real URL in Chromium and
measures TTFB (Navigation Timing), LCP and CLS (`PerformanceObserver`s
installed via `page.addInitScript` BEFORE navigation so early entries
aren't missed), and page weight (summed `content-length` across every
response). Per the spec's own stated limitations: one throwaway
warm-up request mitigates cold-start-inflated TTFB, and every route is
measured 3 times with the MEDIAN reported (matches the spec's own
Lighthouse-variance guidance) rather than failing the gate on a single
noisy run. Default budgets: TTFB 800ms / LCP 2.5s / CLS 0.1 / page
weight 2MB, all overridable via `modules.performanceBudget.budgets`.
10 unit tests via fake-browser injection.

`mobileRendering` (`src/modules/mobile-rendering.js`) is the focused,
spec-named counterpart to a lighter check `explorer` already does
(horizontal-overflow + clipped-text at 2 viewports as one signal among
many in its full autonomous pass) — this module runs the full 5-device
matrix the spec names (390 iPhone / 414 Android / 768 tablet / 1024
small-laptop / 1280 desktop) as ABSOLUTE checks (not a diff against a
baseline like `visualRegression` — this catches "broken right now").
Adds one check `explorer` doesn't do: unreadably small text (computed
font-size below a configurable legibility floor, default 10px).
`moduleCfg.exemptRoutes` (string prefix or RegExp) skips narrow-
viewport checks for intentionally desktop-only pages (the spec's own
stated limitation — e.g. an admin dashboard). A navigation failure on
one viewport is bucketed as its own `page-errors` finding, NOT folded
into "overflow" — confirmed as a real mislabeling bug during the
vapron.ai proof run (a 20s timeout on the iPhone viewport was
originally being reported as a horizontal-overflow finding). 11 unit
tests via fake-browser injection.

Both registered in the `wp` + `web` suites, both need Playwright (skip
gracefully without it, same as their siblings).

**Real-repo proof against `vapron.ai`**: `performanceBudget` passed
cleanly on the homepage (TTFB 15ms, LCP 244ms, CLS 0.0001, 236KB — all
comfortably within budget), proving the pass path works on a real fast
page. `mobileRendering` found genuine issues: 63px horizontal overflow
at 1024px (laptop), and 9.92px text on FOUR viewport widths including
1280px desktop (dashboard stat-card labels — a real, consistent
small-font choice, not a mobile-only issue) — plus the iPhone-viewport
navigation timeout that led to the page-errors bucketing fix above.

**Tools 5-10 SHIPPED 2026-07-01 (overnight session, Craig's renumbered
build order — supersedes the Week 5/6 grouping above).**

**Tool 5 — `formTesting`, SHIPPED.** `src/modules/form-testing.js`.
Fills and submits SAFE forms only (contact, newsletter, search,
feedback) via Playwright; verifies a real success signal (URL change,
success text, DOM delta, or a fired non-GET request) rather than
trusting a silent submit. Payment-shaped forms (card/CVV fields, or a
Stripe/Braintree/PayPal element), auth-shaped forms (`input[type=password]`),
CAPTCHA-protected forms, and destructive-labeled submits are detected
and SKIPPED — never submitted, never bypassed (the Boss-Rule-adjacent
sub-pieces flagged in the prior session's note were resolved by simply
not doing them). Email fields always resolve to `test@gatetest.ai` so
a real inbox is never reached. 13 unit tests. Real-repo proof:
zoobicon.com (1 form found, submitted OK), vapron.ai (0 forms on
crawled pages — clean).

**Tool 6 — `consoleErrors`, SHIPPED.** `src/modules/console-errors.js`.
Site-WIDE crawl aggregating console.error/warn + page errors across
every same-origin page visited — the breadth counterpart to
`runtimeErrors`' single-page depth. Fingerprints strip line:col/query
strings/hex ids/numbers so the same underlying error across N pages
collapses to one finding with a page count. Errors seen on every
crawled page are flagged "persistent" and promoted to error severity.
A known-noisy allowlist (GA/GTM, Facebook Pixel, Hotjar, doubleclick,
favicon 404s, Next.js Fast Refresh) prevents "always finds 40 errors on
every site" syndrome. 11 unit tests. Real-repo proof against
`vapron.ai`: found a real, persistent, site-wide bug — the site's own
`style-src 'self' 'unsafe-inline'` CSP blocks its Google Fonts
stylesheet on all 5 crawled pages.

**Tool 7 — `designSystemCompliance`, SHIPPED.**
`src/modules/design-system-compliance.js`. Audits LIVE computed styles
(not source/Tailwind-config, not a pixel baseline) for design-system
drift: near-duplicate colors (RGB distance ≤ 10) clustered as
"probably one token," distinct color/font-size/font-family/border-radius
counts above configurable thresholds, and margin/padding values not on
a configurable spacing grid (default 4px). No opinion on aesthetics —
only on internal consistency. 12 unit tests. Real-repo proof:
vapron.ai (52 colors vs. 20 threshold, 17 font sizes, 35 off-grid
spacing values), zoobicon.com (4 duplicate-color clusters).

**Tool 8 — `crossBrowser`, SHIPPED.** `src/modules/cross-browser.js`.
Runs the same page load across Chromium/Firefox/WebKit (Chromium as
reference), diffing navigation success, page/console errors, and a
pixel-diffed screenshot (reuses `core/visual-diff-engine.js` — no
duplicated diff logic). An engine that can't launch (missing binary or
missing OS-level shared libs) is skipped per-engine at info severity,
never blocking. Documented limitation: engine-specific-error matching
is exact-text, not fingerprinted — different vendors phrase the same
underlying error in unrelated templates, so no cheap normalization
safely unifies them. 10 unit tests. Real-repo proof: installed
firefox+webkit binaries this session; firefox independently
reproduced the Tool 6 CSP/fonts bug on vapron.ai in its own error
phrasing (real cross-engine corroboration); webkit gracefully skipped
(this host lacks libgtk-4/libflite/libavif); zoobicon.com clean on
both engines that ran.

**Tool 9 — VS Code extension, VERIFIED (already existed).** Found a
fully-built, non-stub extension already shipped in an earlier session
(commit `89ff568`) — `vscode-extension/` with a real 346-line
`extension.ts` (scan commands, diagnostics collection, status bar,
sidebar views, MCP auto-setup for Claude/Cursor/Windsurf/Cline).
Verified `npm install && npx tsc -p ./` compiles clean. Found and
fixed one real broken-state item (Always-On Mode): `package.json`'s
`icon: "images/icon.png"` pointed at a file that didn't exist (would
break `vsce package`) — fixed by reusing the existing
`website/public/icon-400.png` brand asset. Also gitignored the
compiled `out/` dir and `*.vsix` packages (build artifacts, same
pattern as `website/.next/`).

**Tool 10 — `deployGate`, SHIPPED.**
`integrations/github-actions/gatetest-deploy-gate.yml`. The deploy-time
counterpart to `gatetest-gate.yml` (which only ever sees checked-out
code, never a live URL) — fires on a `deployment_status` event
(state=success) or manual `workflow_dispatch(url)`, writes
`.gatetest/config.json` pointing `webUrl`/`wpUrl`/`targetUrl` at the
deployed URL (the shared fallback chain all 9 live modules already
read), runs the full `web` suite against it, reports a GitHub
deployment status back, and fails the workflow itself on a blocking
result. This is the literal "deployGate, orchestrates all the above"
from the original Week 6 spec. Marked as a PROTECTED INTEGRATION FILE,
opt-in (not part of `install.sh`'s required three). 4 new guard tests
added to `tests/integrations.test.js` (22/22 pass) verifying the file
exists, never soft-fails, triggers correctly, actually fails on a
blocking result, and orchestrates all 9 live modules via the `web`
suite.

Module count 116 → 120 across Tools 5-8 (formTesting, consoleErrors,
designSystemCompliance, crossBrowser — Tool 9 is dev tooling and
Tool 10 is CI config, neither registers a scan module).
`site-stats.json` and `modules-data.ts` regenerated/updated after each
module tool. Full suite: 6059 tests, 6056 pass, 3 skipped (unrelated
pre-existing skips), 0 fail. Website builds clean throughout.

---

## VERSION CHANGELOGS (moved from the Bible)
### 2026-09-06 — the #418 port: a conflicted PR replaced by four measured pieces

Craig, from a phone at sea: *"I cant have this many conflicts when only
working from iphone"*. PR #418 carried real fixes from a 2026-09-02 audit and
23 conflicted files; it could not be resolved from a phone and had drifted
twenty-plus commits behind main. It was closed with the port plan in a comment
and re-landed as four PRs, each re-derived against main's current control
pairs and re-measured, never merged:

- **#465 — direct-repair verifies or reverts.** A fix that failed a syntax
  check or still fired on rescan was pushed anyway. `_verifyOrRevert` now
  fails closed (`verify: false` opts out; `report.verified` says which).
- **#467 — ten rule and reporter fixes.** Two of #418's rules were NOT taken
  because main had since added a control pair they would have silenced
  (hardcoded-url's bare-localhost rule; links' "no slash, no extension"
  skip). One of #418's rules was narrowed after measurement: "a file outside
  the package's `files` list is not library code" is right for a package that
  publishes its source and wrong for one that compiles — on the pinned corpus
  it silenced five blocking `console.log` errors in hono (`files: ["dist"]`)
  and one in rails' actioncable. The rule now stands only where the owning
  package has no `build` / `compile` / `prepare` / `prepack` / `prepublish`
  script. Corpus 20/20 at ceiling; django 60→59 (a README section is a
  warning, not an error — Forbidden #25).
- **#468 — nine website contradictions, and the guard that let them through.**
  "See All 120 Modules" survived because the module-count guard's prefilter
  was case-sensitive and the claim regex was not, so the file was skipped
  whole. Suite sizes (42 / 46 / 88) and the MCP tool count (24) are now
  written into `site-stats.json` from `DEFAULT_CONFIG` and the server's
  `TOOLS` array and imported; `tests/website-claims-sync.test.js` guards each
  class. `Cta.tsx` from #418 no longer existed; its copy lives on scan/status.
- **#469 — the job named "Full Scan" ran the quick suite** since it was
  written, with a comment citing a nightly workflow that does not exist. It
  now runs the full deterministic suite minus the four modules that need a
  test runner or a browser (measured on main: GATE PASSED, 0 blocking, 37 s).
  The Stop hook the Bible's ALWAYS-ON section relies on was never wired; it
  is now, through `scripts/run-tests.js` rather than #418's
  `--test-force-exit` form, which the runner had already replaced.

Not ported: #418's `corpus-gate.js`, baselines and workflow (superseded by
`scripts/real-world-precision.js` and the "real repos must not be blocked"
job); its `_pemHasBody` rule in secrets ("a PEM header with no key material
within three lines is documentation"), because main had since answered the
same runbook false positive by ELISION (`illustrationIfElided`: `MIIE...`
cannot authenticate, and neither a `.pem` on disk nor a key inlined in
source ever carries an ellipsis) — a second definition of "is this a key"
is a Doctrine §4 bug; and its docs hunks (rewritten here).

**Method note.** Every cherry-pick failed on a comment line between two
statements, so each hunk was re-anchored on the exact adjacent code and the
result diffed engine-against-engine on the kept pinned clones
(`--repo X --keep`) before the corpus gate was believed. The two false
negatives the port would have introduced were only visible that way: the
corpus gate reports *fewer* blocking findings as a pass.

### 2026-09-05 — one stripper: where a string or a comment begins

"Where do the strings, comments and regex literals begin and end in this
source?" had one home (`src/core/source-strip.js`) and **twenty-six other
answers**: `BaseModule._isInsideStringLiteral` (a per-line quote counter, in
eight modules), `_stripJsStrings` (three), and a private walker in each of
`resource-leak` (`isInString`), `guarded-catch` and `bash-safety`
(`maskNonCode`, two different bodies), `redos` / `cron-expression`
(`_maskedSource`), `cross-file-taint` (`_stripStringsKeepTemplateInterp`),
`homoglyph` (`_stripLineLiterals`), `confidence` (`_isInsideStringText`),
`inner-html-safety` (a `quote = ch` walker), `hardcoded-url`
(`quoteOpenAfter`), `auth-bypass` (none at all). None of them could see a
template literal or a block comment opened on an earlier line, and each
counted quotes its own way — an apostrophe in a trailing comment opened a
phantom string for one and not for another.

What the one stripper changed, measured module by module on fourteen
repositories (per-module failed-check snapshots of the engine at `main`
against this tree, every delta read at its source line):

- **False positives gone because the text was not code.** got's
  `auth-bypass` / `integration-tests` findings were a `server.get('/proxy', …)`
  inside a JSDoc `@example`; hono's were the app template the benchmark holds
  in a 15-line template literal, and its three `cross-file-taint` errors
  traced back to a `c.req.query('name')` inside that same template. NodeGoat's
  `$where` at `allocations-dao.js:73` is inside `/* … */` (only `:78` is live).
  prisma's three `money-float` findings were `toThrow(/price/)` regex literals.
  zod's four `dead-code` exports sat inside a `custom: \`…\`` fixture. Eight
  `resource-leak` `setInterval` findings on this repo were fixture templates
  in `tests/multi-file-refactor.test.js`. Five `cross-file-taint` errors on
  `tests/security-inert-patterns.test.js` came from a one-line fixture string
  `"const fs = require('fs'); … req.body.name …"` that tainted `fs` for the
  rest of the file — sources are now read on the masked line too.
- **Recall the counters had lost.** `\`http://localhost:${PORT}/\`` and a URL
  in a double-quoted string that contains an apostrophe now fire (fourteen
  `hardcoded-url` fixtures in this repo's tests, four in fastify's WebDAV
  XML bodies, all `info` in test files); hono's `jwt({ secret: 'secret' })`
  in a runtime test is a weak secret; NodeGoat's `function(err, resp)` whose
  only use of `err` is `//else console.log(err)` ignores it; a
  `catch { /* best-effort */ }` is a comment-only catch (warning, seven on
  this repo — a comment documents intent, it does not handle the error);
  `cross-file-taint` sees a tainted variable inside a `${…}` hole.
- **Three rules whose real defect the move exposed.** `security`'s shell-exec
  pattern matched `RegExp#exec` (got, two criticals) and a database handle's
  `exec` (prisma) — the raw form had skipped prisma only because `[^)]*`
  stopped inside the SQL string; the callee must now be a shell exec.
  `resource-leak` did not know `fs.closeSync(fd)` closes a descriptor —
  `src/core/log-streamer.js:90` and `secrets.js:318` had escaped because a
  template string 70 lines later contained `/fd/1`. `env-vars` lost the two
  `GATETEST_SANDBOX_*` keys read inside the playwright bootstrap source
  string; a key SET in a child's `env: { … }` block is now a use of the key
  (and not a missing-from-example — `GIT_TERMINAL_PROMPT: '0'` is an output).
- **Nothing else moved.** 23 modules × 14 repositories otherwise identical;
  corpus 20/20 at ceilings; determinism identical across runs.

New in the home: `stripPythonStringsAndComments`, `stripShellLiterals` (moved
from `bash-safety`), `stripLineLiterals`, `literalKindAt`, `splitTopLevel`;
`BaseModule._maskedLines(content, rel)` / `_insideLiteral` / `_matchOnRaw`.
`tests/string-guard-canonical.test.js` fails on the shape of a new private
walker anywhere under `src/` except the home. Every migrated module carries a
control pair: the token inside a string, a template continuation line and a
block comment silent, the real one beside them reported.

**What the corpus then found (the same day).** With the modules masking
correctly, the corpus gate failed on spring-petclinic (9 > 8) and ktor
(8 > 7) — and both new blockers were old **false negatives** that the
ceilings had been set on top of:

- **The confidence scorer masked every file as JavaScript.** In `gradlew`
  the case pattern `/*)` on line 80 opened a phantom block comment that never
  closed, so the real `eval "set -- $(…)"` on line 241 scored 0.2 and never
  blocked (KI #85's class, on a shell file); ktor's
  `origin_url=$(git remote get-url … 2>/dev/null || true)` was hidden the
  same way. Which stripper a file gets is now decided once, in
  `source-strip.js` `maskSource(text, filePath)` — Python by extension, shell
  by extension or shebang, `#`-comment languages (Ruby, YAML, TOML, Dockerfile,
  Makefile) line by line, the JavaScript grammar for the C-like rest — and
  both `BaseModule._maskedLines` and the scorer import it. The scorer's memo
  is keyed on the file as well as the text.
- **`gradlew` / `mvnw` are vendored** (`shell-files.js` `isVendoredWrapper`):
  the `shell` module reports their findings at info with the reason —
  every Gradle and Maven project carries the stock script, and a build the
  project cannot change must not block on it.
- **`bash-safety` scanned only the FIRST line of every multi-line
  `run: |` block**: `_isInRunBlock` broke at the first line above that began
  with a word character. A `|| true` on line two of a step was never seen —
  this repo's own dogfood workflow carried six, `ci.yml` read as clean, and
  bash-safety's own control pairs all put the swallow on line one. The walk
  now follows YAML indentation out of the block. On this repo that surfaced
  **42 error-severity swallows** in our own workflows and `action.yml`
  (`trainer-nightly.yml` 27, `action.yml` 9, the three
  `integrations/github-actions/*.yml` 5, `flywheel-train.yml` 1) — and
  `tests/infra-oracles.test.js`, which asserts the audited deploy/CI paths
  are free of swallows, went red on files it had been calling clean.
  Fixed here: dogfood (each self-scan step records the engine's exit code
  instead of `|| true`-ing it away), trainer-nightly (twelve optional
  `cp … 2>/dev/null || true` became one loop that says which report was
  absent; `npm ci || true` fails loudly; `git add … || true` inside an
  `if [ -d ]` has nothing to swallow), flywheel-train, and the install
  fallback in the three integrations workflows — `npm ci || npm install ||
  true` now ends in an explicit `::error::` and `exit 1`, a *stricter* gate,
  not a weaker one (PROTECTED PLATFORMS: nothing removed, nothing softened;
  flagged for Craig's acknowledgement in the PR). `action.yml`'s nine were
  KI #108 and closed in the PR after #458: the install fallback fails
  loudly, the two `git fetch` fallbacks say they fell back, and the three
  PR-comment / issue posters annotate a crash with `::warning::` while still
  exiting 0 — non-blocking by design, never silent. bash-safety on this
  repository: 0 error-severity findings. Also: `VAR=$(cmd || true)` is the capture shape too, downgraded when
  `$VAR` is read below, as `VAR=$(cmd) || true` already was.
- **`ci-security` could not see a redirected brace group.** prisma's
  `{ echo "SUPABASE_JWT_SECRET=$JWT_SECRET"; … } >> "$GITHUB_ENV"` had scored
  0.2 by the same phantom-comment accident (a `/*` in YAML text); masked as
  YAML it scored 1.0, and it is not a leak — the group's output goes to the
  file. `_groupRedirected` reads the closing brace's redirect; control pair
  in `tests/ci-security.test.js`. prisma 14 → 13, at its ceiling.

Corpus after all of it: 20/20 at ceilings, NodeGoat above its floor.

### 2026-09-05 — one definition of what a walk skips

"Which directories does a walk never enter" had one home
(`src/core/walk-excludes.js`, three importers) and fifteen other answers —
the import graph (and so importCycle, deadCode, spineHealth, aiHallucination,
dependencyReachability), crossFileTaint, undefinedRef, openapiDrift,
workspaces, safe-fs, universal-checker, the gitignore hard-skips, memory,
env-integrity, mutation, secrets and syntax — each a different subset with a
different extra. The import graph's copy also skipped every dot-directory, so
`.storybook/`, `.configs/` and trpc's `examples/.experimental/` were invisible
to the graph while the modules walking with the home list scanned them;
undefinedRef's skipped `bin/`, where a Node project's CLIs live; safe-fs's
skipped a directory named `env`, which is NodeGoat's `config/env`. The home is
now the union, every walker imports it, and `tests/walk-excludes.test.js`
forbids the shape of a private copy anywhere under `src/` — its first run
found the last six. Measured on fourteen corpus repositories across six walker
modules: finding sets identical everywhere; determinism 1,292 = 1,292; corpus
20/20 at ceilings. One definition, not a new signal.

### 2026-09-05 — the test runner counted whatever finished first

Noticed because the same four test files reported 59, 48 and 55 passes on
three consecutive runs with zero failures. `node --test --test-force-exit`
(adopted in `180bf7c` because one file leaked a handle and the bare runner hung
for hours) exits the runner as soon as the tests it has heard of are done: a
child still streaming its later suites is cut off, its tests are never counted,
and the exit code is 0. Measured on one tree: four files → 50, 77, 61 tests;
one file alone → 63, 40, 33, 63 test names, with whole `describe` blocks
missing from the middle of the file. CI's "All tests pass" step, `npm test`,
the publish workflow, the nightly dogfood sweep and the website's test count
all used that form, so every green suite since `180bf7c` was evidence about
the tests that happened to finish first.

`scripts/run-tests.js` replaces it everywhere: one plain `node --test` per file,
its TAP stream read line by line, the child ended only after its `# duration_ms`
summary — a leaked handle is killed on our terms after every result is in. A
file that ends without its summary, reports zero tests, fails, or is cancelled
(Node cancels a file whose event loop never drains after `--test-timeout`)
fails the suite; the totals say how many files did not finish. First run on
the full fast suite: 468 files, 9,228 tests, 0 failing, 2 cancelled in 83 s —
`tests/mcp-http-request.test.js` registered its server teardown on
`process.on('exit')`, which never fires while that server keeps the loop
alive, and `website/app/lib/multi-file-refactor.js` raced Claude against a
90 s timer it never cleared. Both fixed at the root. Control pairs in
`tests/run-tests.test.js`; the method is in Doctrine §8.

### 2026-09-05 — confidence calibrated on the corpus (the Fifty, move 09)

The block threshold was 0.7 because 0.7 sounded right. A full corpus run
(twenty repos, every error-severity finding with its confidence) showed that
confidence is not a continuum: the multipliers in `src/core/confidence.js`
are 0.6 (test file), 0.4 (fixture, example, string literal), 0.3 (doc file),
0.2 (comment) and their products, so the run produced seven values — 1.0,
0.6, 0.4, 0.3, 0.24, 0.2, 0.12 — and nothing near 0.7. Every threshold in
(0.6, 1.0] gives the identical gate; 0.6 would admit 87 more findings on the
clean repositories and zero more on NodeGoat. What the signals buy: 194 of
416 error findings on real code kept off the gate, for 1 of 58 on NodeGoat
(a `$where` inside a comment). The measurement now ships with the engine:
`src/core/confidence-calibration.js` (pure — bands, sweep, gap, cost), the
corpus runner writes it into `website/app/data/precision.json` on every run,
`/precision` renders the sweep with the shipped row marked, and
`tests/confidence-calibration.test.js` holds `BLOCK_THRESHOLD` to the
calibrated value and inside a band gap, so the first signal that produces a
band at the threshold fails the suite and forces a reason.

### 2026-09-05 — the second precision session (PRs #422, #423)

Sixteen commits on #423 and eight on #422, each found by the one before it.
What landed: the corpus grown to eleven repos with four non-JavaScript ones
(django 89 → 65, rails 56 → 47, spring 9, gin 2); `/precision` generated from
the corpus run; diff scans report only the diff (the runner filters every
module's result — 22 of 25 quick-suite modules had ignored the incremental
context) and SARIF reports the level the gate used (a test fixture had
reached Code Scanning as a 9.1 CRITICAL); 36 private directory walks
replaced with `_collectFiles`, proven identical by reconstruction, 17s → 8s
on a PR; line-level PR attribution; a determinism gate in CI; signed report
provenance and `gatetest verify-report`; the PR comment says what it did not
check; the exact `.gatetestignore` line per finding; `gatetest replay` under
a blocked gate in CI; comparison pages dated by git; the graded README badge
(`?repo=` had never been read); 55 domain literals removed; one route
grammar and session-middleware detection in both module systems (four of
fifteen framework-gated exits — KI #106 holds the rest).

Seven engine precision bugs were found by GateTest itself reviewing the PR:
`strict-to-loose` matched inside `===`; the pattern engine ran on Markdown;
a catch that calls `process.exit` was "log-and-eat"; `@/` alias imports were
orphans; and a CRLF→LF rewrite by a scripted edit read as a 510-line change.
The lessons became `docs/DOCTRINE.md`.

**Later the same day — the other five languages.** Rust, PHP, C#, Kotlin and
Swift had never been measured. tokio-rs/axum, laravel/framework,
jasontaylordev/CleanArchitecture, ktorio/ktor and vapor/vapor at pinned
commits: first contact 28 / 28 / 39 / 21 / 6 blocking, after 6 / 4 / 13 / 7 /
1. Every drop was a scanner defect: `$redis->eval($lua)` read as PHP eval
(23 of laravel's 28); `todo!()` inside `#[cfg(test)]` modules (13 of axum's
28); `dtolnay/rust-toolchain@stable` and a repository's own reusable workflow
on `@main` treated as third-party supply-chain risk; two SPA `index.html`
shells scored as public pages (26 of CleanArchitecture's 39); a `test.html`
under Maven's `test-resources/` scored as a page (14 of ktor's 21); a Gradle
compile failure in our environment and a bare `node --test` on an Angular
`test.ts` reported as "Unit tests failed"; a UTF-8 BOM and a `vscode/`
settings file reported as invalid JSON; a README without an "install"
heading blocking three of the five. Each fix shipped with a control pair;
the eleven original repos held their ceilings. One scope fix went too wide on
the first cut and was pulled back before it shipped: a SPA shell's `<body>` is
rendered at runtime, but its `<head>` and `<html>` are the file's own, so
`visual:viewport` and `a11y:html-lang` still fire on it — both shells in
CleanArchitecture carried both, so the numbers did not move; the control
tests are what would have caught it later. NodeGoat 59 → 58: the finding
that left was `docs:readme-usage`, deliberately downgraded to a warning.
Three ceilings ratcheted the same way, each drop diffed engine-against-engine
on a fresh clone before it was accepted: zod 20 → 10 (its `packages/docs-v3/
index.html` is a docsify shell — `<div id="app"></div>` and scripts — and the
ten were seo/a11y findings on a body the framework fills at runtime), django
65 → 64 and rails 47 → 46 (the README usage heading).

**Then the monorepos, and the corpus reached twenty.** nestjs/nest,
trpc/trpc, apollographql/apollo-server and prisma/prisma at pinned commits:
first contact 39 / 33 / 4 / 90 blocking, after 9 / 8 / 0 / 16. Six agents
triaged in parallel, one module family each, disjoint files, no commits,
every rule change with a control pair; the orchestrator committed per
cause and ran the sweep once on the combined tree. What was ours: a logger
class told it uses console, a CLI and build configs likewise; tsconfig flags
and a missing print stylesheet as build verdicts; `mongodb://localhost`
fixtures, `postgres:postgres@127.0.0.1` and an Algolia search key as
secrets; `.catch(() => {})` on a stored promise the caller awaits,
teardown catches and catch-then-throw as swallows; `${STORAGE_TABLE}`
constants as SQL injection and seeding loops under test/ as N+1; five
declaration shapes the undefined-reference harvester could not see (every
one would not have compiled); a framework adapter registering a handler it
was handed as an unauthenticated route; an OG-image generator scored as a
web page; README links the resolver could not follow, at error severity;
`base.sha` in a shell as injection; tsconfig/ and turbo.json as invalid
JSON; an un-runnable `test:integration` as failing tests. What is theirs
and still blocks: six `reduce(async …)`, a committed PKCS#8 key, real
import cycles, `<img>` without alt, `DROP DATABASE ${dbName}`, a silent
connect in a constructor.

Five of KI #106's framework gates fell in the same pass — webHeaders,
integrationTests (whose test-file walk had matched nothing since the module
was written), webhookPayload, cacheHeaders, monorepoConstraints — the last
on a new `src/core/workspaces.js` that three modules now share. Two shared
guards were wrong and are fixed: `_isInsideStringLiteral` did not know
`${…}` is code, and `confidence.isTestFile` was a private copy of
TEST_PATH_RE. Two CI-only failures taught the same lesson twice: the
scanned project's remote decides "our own workflow", not the workflow's
GITHUB_REPOSITORY; and a test command that times out is not a failing
suite. Corpus ceilings ratcheted to the twenty-repo run: fastify 3, got 14,
hono 27, zod 5, django 60, rails 41, spring-petclinic 8, axum 5,
CleanArchitecture 11, vapor 0; NodeGoat measured 57 (a README link now a
warning). Each drop was named to a fix — console roles, link severity,
the SPA shell, env-fallback URLs, teardown catches, Math.random words, and
`${{ …sha }}` no longer read as shell injection (fastify −1, django −2).

### v1.61.1 (2026-09-04) — the gate can fail again

**The single most important fact in this file changed: GateTest now ENFORCES
for customers. It did not before.**

Both shipped enforcement surfaces were advisory for everyone except us:

| Surface | Customer behaviour before |
|---|---|
| `integrations/github-actions/gatetest-gate.yml` | `--report-only` on both PR and push |
| `action.yml` (the Marketplace action) | `block` input defaulted to `'false'` → `--report-only` |

`--report-only`'s own `--help` text is *"Report findings but NEVER fail the
gate."* Admin repos (`GATETEST_ADMIN`, `crclabs-hq`) got `--fix` and real
enforcement; every paying customer got a report that could not fail their
build. **A gate that cannot say no is a linter with better marketing.**

The justification written into both files was real — a mature repo should not
eat years of backlog on day one — but *never fail* is a permanent answer to a
first-run problem. The fix is scoping, which both files already had and were
not relying on:

- **PR runs enforce**, scoped by `--diff` / `--pr`, so an author is only ever
  blocked on code they just wrote. Existing debt lives in files the diff never
  opens.
- **Full-repo runs enforce against `.gatetest/baseline.json`** — the "clean as
  you code" machinery from KI #66, built long ago and never wired into the
  shipped gate. First run grandfathers what is already there and passes; every
  run after fails on NEW findings only.
- `action.yml` `block` now defaults to `true`. Setting it `false` still works
  and emits a `::warning` saying the gate cannot fail.

Measured end to end on `colinhacks/zod` @ HEAD:

```
no baseline              50 blocking   exit 1
gatetest --baseline     554 grandfathered
re-scan                   0 blocking   exit 0   "Nothing NEW is blocking"
+ planted danger.js       5 blocking   exit 1
```

That last run caught a command injection (`exec` with interpolated
`req.query`), a hardcoded `sk_live` key, and an unauthenticated `/admin/run`
route — **through a 554-finding baseline.** Adoptable and still able to fail.

`tests/integrations.test.js` gains the tripwire: no gate invocation may carry
`--report-only`, and the full-scan path must keep a baseline ramp. Turning
enforcement on without a ramp only moves the failure from "never blocks" to
"blocks everyone on day one", and that gets uninstalled faster.

**Precision work that made enforcement defensible.** Six third-party repos
cloned fresh and scanned (`--suite full`); every one was blocked beforehand:

| Repo | Before | After |
|---|---|---|
| express | 2 | **0** |
| flask | 2 | 2 |
| fastify | 6 | 5 |
| got | 20 | 16 |
| zod | 51 | 50 |
| hono | 55 | 37 |

OWASP/NodeGoat still blocks with 60, so recall is intact. Twelve defects, all
failing toward silence or toward blocking clean code — among them
`Promise.all()` counting as a SQL sink, `RegExp.prototype.exec()` as a
command-execution sink, `.github/` excluded by a `.git` substring match,
`server/api/` invisible to `authBypass`, and `.npmrc` reported CRITICAL merely
for being tracked. See `docs/HISTORY.md` and PR #419 for the full list.

**Corpus grown to 11 repos, four of them non-JavaScript (2026-09-05).** The
engine advertises eight languages; until this pass its false-positive rate was
measured on JavaScript plus Flask. First contact, `--suite full`, blocking:

| Repo | First scan | After | What was wrong |
|---|---|---|---|
| django/django | 89 | **65** | 74 of 76 "secrets" were `password='secret'` fixtures under tests/; `datetime.now(tz)` read as naive; `def eval(self, …)` read as a call |
| rails/rails | 56 | **47** | `pg_conn.exec("NOTIFY #{…}")` read as a shell; `class_eval reader, __FILE__, line` read as eval; error-severity rules stayed blocking inside test/ |
| spring-petclinic | 9 | 9 | — |
| gin-gonic/gin | 2 | 2 | — |

One regression caught by the same gate: a first fix for the Ruby backtick form
matched every error message with a backtick-quoted word before an
interpolation and took Rails from 56 to **127**. Narrowed to a command literal
that opens an expression and closes on the same line. The lesson is the
session's: **added recall is unvalidated until the corpus says otherwise.**

Django's remaining 65 and Rails' 47 are honest residue, not bugs — the ORM's
SQL compiler in `django/db` building SQL by string, `rails runner` evaluating
stdin by design, `datetime.now()` for a file timestamp. A scanner should
report those; the project is right to ignore them. Ceilings are pinned at the
measured numbers and ratchet down from here.

**Two things every future session should carry from this:**

1. **The recurring bug shape is a substring test where a segment test was
   meant.** `includes('.git')` matches `.github`; `includes('test')` matches
   `src/latest/` and `attestation.js`. `tests/test-path-canonical.test.js` now
   forbids the shape across all 121 modules — it found five more the moment it
   ran.
2. **Precision is measured on third-party repos, never on this one.** Every
   rule here was tuned against this repo, which is why they looked clean here
   and blocked express. Clone real repos and scan them before believing any
   precision claim.

**Known gaps, measured and open:** a full self-scan does not finish (`timeout
1200`, exit 124, still inside `mutation`, against the §9 bar of 60s);
`checkTsSyntax` cannot verify when `typescript` is absent and now says so
rather than reporting "all clean"; `npm run lint` is red on main with 7
pre-existing errors.

### errorSwallow precision, 2026-09-04 — measured on zod, not on us

The worst repo in the corpus was `colinhacks/zod` @7a002366: **50 blocking, 33
of them from one module.** Two separate causes, and fixing either alone would
have hidden the other:

| | zod | got | hono |
|---|---|---|---|
| before | 50 | 16 | 37 |
| after | **20** | **15** | **33** |

express 0, flask 2, fastify 5 unchanged; **OWASP/NodeGoat still blocks with
60**, so this is precision, not silence. Ceilings in
`reliability-corpus/real-world.json` ratcheted down to match.

1. **Scope.** 23 of the 33 were benchmark harnesses — `packages/zod/src/v3/
   benchmarks/` times the *throw* path, and was told 22 times it had erased an
   error. The module already treated a test file as harness code; a benchmark
   is the same kind of code. It now asks `HARNESS_DIR_RE` from
   `src/core/scan-scope.js` instead of knowing only about tests. Reduced
   severity, not removal — exactly what the module already did for tests.

2. **Rule precision.** 7 were in shipped source, and all 7 were the parsing
   idiom, not a swallow:
   `if (def.coerce) try { payload.value = Number(payload.value); } catch {}`
   followed by `if (typeof input === "number") return payload;`. The
   discriminator is **not** "is this a parser" but *can the code around the
   catch observe the failure* — `src/core/guarded-catch.js` recognises two
   shapes (the try exits on success and an alternative follows; or the try
   only assigns a target the following code TESTS). A target that is merely
   *read* afterwards still blocks, because `try { user = await find(id) }
   catch {} return user` cannot tell "no user" from "database down".

**Do not widen this into an exclusion.** Both fixes ship with control pairs in
`tests/guarded-catch.test.js` and `tests/error-swallow.test.js`: every negative
control (the idiom stays quiet) is paired with a positive control (the swallow
it resembles still blocks). Two zod findings deliberately still block —
`scripts/compile-fuzz.ts` builds a debug string with a `""` default that
nothing ever checks — and that is the rule working, not a gap.

Third defect, found by self-scan in the same pass: the module reported the
examples in its own documentation. A `catch {}` inside a `/** ... */` block was
executable code as far as it was concerned, at ERROR severity. `_isExecutableAt`
now answers that from the masked copy the guard analysis already builds.

Fourth defect, caught by a control test before it shipped and the reason to
write the masker's tests in both directions: a regex literal carrying a quote
(`/["']/`) desynced `maskNonCode`, blanking the rest of the file — after which
every finding below it read as prose and was **dropped**. Precision work fails
toward silence far more quietly than it fails toward noise, so every masking
change needs a test that a real finding survives it.

**Deep audit day (2026-08-18, commits b0b45c25 → 5df15098):** four parallel audits (competitor complaints ~60 sources; engine false positives on 8 real repos; website/sync; engineering/security) → same-day fixes. (1) Free funnel reads public repos through one anonymous archive download (`repo-snapshot.js`) — KI #101 product half closed in production without the box key. (2) Every hosted scan path runs the real engine on the whole repo via `scan-engine-dispatch.ts` + `loadRepoFiles`; worker default tier `deterministic`, pushed SHA scanned, coverage reported. (3) Blocking false positives −~90% on express/flask/gin/sinatra/petclinic/taxonomy/NodeGoat/fastapi with positive+negative controls per rule (seo fragments, authBypass grammar/handler/heuristics/severity-by-risk, visual, a11y, subprocess "couldn't run" = info, unitTests toolchains, undefinedRef multi-declarators, secrets comments/placeholders/dedupe, python/ruby exec/eval, claudeCompliance abstract methods, links schemes/templates, envVars guarded reads, deployScriptValidator, performance images, deployReadiness never blocks alone); fakeFixDetector diff scoped to the project path. (4) Security: SSRF guard + rate limits on url/nuclear/server scans, Slack fail-closed, cron header bypass removed, recipe writes tokenised, server-fix Forensic admin-only, chat limiter fixed, webhook status passthrough, ssrf-guard reserved ranges. (5) Website: playground upsell price/tier, subscription success page, single scan trigger + honest progress + re-run, MCP button pauses without email, generated MCP manifest (120→121), 15 stale counts, root canonical, OG images, compare-page facts, Nuclear→Forensic deliverables, measured self-scan green stat, phantom Continuous cards removed. Report: `docs/audits/2026-08-18-deep-audit.md`.

**Pre-launch credibility pass — overnight session (2026-07-12, commits 81d6382 + ca4ce4b + follow-ups):** Craig's directive: website info must be correct, professional, trust-building, no cyberpunk; full autonomy granted overnight. Two fronts:
- **Website correctness (81d6382 + ca4ce4b):** every stale module count fixed (90/110/111/118 → 120) across compare pages, blog, country pages (incl. the test that had itself gone stale asserting 110 — now reads the measured count from site-stats.json), Slack bot, chat prompt (also Nuclear→Forensic rename, Full-Scan-is-scan-only correction per Bible honesty note), deepsource FAQ mutation-testing claim removed, hero "Launching today" → "Live in beta". Hall of Scans: typo fixed, Gluecron correctly described as a git host, misleading "$399" tags dropped from dogfood scans, per-entry engine-version honesty. Dead trust panel ("STANDBY / Awaiting first scan") replaced by dated MEASURED fallback: `scripts/generate-self-scan-fallback.js` writes `website/app/data/self-scan-fallback.json` from the real report; `HomeSelfScan` + the status API route serve it when no live CI publish exists. KEY DIAGNOSIS: most live-site wrongness was a **stale deploy on the Coolify box**, already fixed in main — redeploy is on Craig's checklist (`CRAIG-MORNING-CHECKLIST.md`), along with the missing `GATETEST_INTERNAL_TOKEN` secret + `SELF_SCAN_STATUS_URL` var that have made CI's badge publish silently no-op forever.
- **Self-scan dogfood: 85 blocking findings → 0 (ca4ce4b), all root-cause:** ignore-file module/rule spelling normalization (kebab-case entries now match camelCase registry names — the copy-from-finding path never matched before; 5 regression tests); syntax module now compiles CJS inside Node's module wrapper (bare vm.Script false-positived legal top-level `return`); log-streamer real fs TOCTOU fixed (open-then-fstat); 45 error-swallows documented with `// error-ok:` reasons per the module's own convention; env-vars module no longer flags its own doc comments; eslint.config react-hooks compiler-rule demotion rescoped (unscoped block made ESLint 9 crash exit-2 — the lint module had been silently dead; now runs clean, 0 errors); `.gatetestignore` created (marketing-snippet localhost FP + reliability-corpus known-bad training data); 28 env vars documented in .env.example; mcp-remote banner console.log→console.error. Gate: PASSED 41/41.

**deadCode import-graph completeness (2026-07-11, commit 4d0128a):** Careful analysis of the 266 `unused-export` findings showed most were false-positive CLASSES from an incomplete import graph — NOT the tool being wrong about genuine dead code (which it still catches). Five root-cause fixes in `dead-code-extractor.js` / `dead-code-index.js` / `dead-code.js`, each with a regression test that ALSO asserts genuinely-dead code is still flagged (no false negatives):
- **Namespace imports** — a whole-module import (`const M = require('./m')`, `import M from`, `import * as`, dynamic import) can reach any export via `M.helper` or a late destructure, so none of that file's exports are flagged. Kills the ubiquitous "exported for the test" CommonJS pattern (`src/` 43 → 0).
- **TS `import type { X } from`** was not parsed at all — now handled (plus inline `{ type X }`).
- **Barrel re-exports** — `export * from './x'` and `export { a } from './x'` are now tracked, so an `index.ts` barrel no longer makes the underlying files' exports look dead (`integrations/` 7 → 0).
- **Python internal refs** — a def/class referenced within its own file (dispatch table, registry, internal call) is used, not dead; no longer extracted as an export (`.holdenmercer` runner 17 → 0).
- **Test files** (`*.test.*`, `*.spec.*`, `/tests/`) are runner entry points, never imported — incidental exports no longer flagged (`tests/` 7 → 0). Plus VS Code `activate`/`deactivate` added to FRAMEWORK_RESERVED.
- Net: 266 → ~131 on our repo; the remainder is now GENUINE dead code (an orphaned admin UI kit from the tab refactor) the tool should report. 13 new regression tests (44 deadCode tests total).

**Engine-quieting dogfood pass (2026-07-11, commits ..f45850e):** Ran the engine on our OWN repo, found the top false-positive floods, fixed each at root cause with a regression test (never suppressed our own findings). Measured before→after on this repo:
- **errorSwallow ~90 → 5.** `.write()` dropped from the promise-method hints — Node's `Writable.write()`/`ClientRequest.write()` return a boolean, never an awaitable promise, on ANY receiver (was 42 FPs; the receiver allowlist couldn't enumerate every stream var name). `.delete()` now only flags with an object-literal arg — `Map`/`Set`/`cookieStore.delete(key)` return boolean/void, only ORM `delete({where})` is a real floating-promise.
- **lint 376 errors → 0.** Markdown whitespace nits (trailing spaces, blank lines) downgraded error→info; a code gate must not bury real findings under prose-style notes.
- **syntax 100 → 0.** The dangling backtick/paren heuristic now (a) skips files the authoritative parser (`vm.Script`/`node --check`) already accepted — balanced by definition; (b) counts backticks on STRIPPED source so a backtick in a string/comment/regex doesn't trip it; (c) runs on `.js` only — TS/TSX get real `tsc` validation and the JS stripper mis-handles generics/JSX. Real unclosed literals in unparseable files still caught.
- **deadCode: Python constant FPs removed.** Module-level UPPER_CASE assignments (`REPO`, `TASK_ID`) are no longer extracted as Python "exports" — they're in-module config, not a reusable API (300+ FPs on one runner script). `def`/`class` detection unchanged.
- **Still open (next task, deferred to avoid hiding real dead code):** deadCode flags TS/JS public-API exports in `integrations/` because no INTERNAL file imports them, though they're the external surface consumed by Crontech/Gluecron. Needs a `package.json` exports / public-surface-aware fix + an `import type` / barrel-re-export scanner audit.
- ~15 new regression tests across error-swallow / lint / syntax; full fast suite green, heavy 304/304, build clean.

**v1.59.0 changes (2026-07-11 — core-engine program: every-scan flywheel + false-positive control + entry-level CLI):**
Three workstreams from the launch plan (`~/.claude/plans/ok-since-we-re-getting-ancient-lamport.md`), reusing existing engine pieces rather than rebuilding.
- **WS1 — every-scan flywheel capture (opt-out) + central ingest.** Previously ONLY fixes fed the flywheel; a thousand scans produced zero learning. New `src/core/scan-telemetry.js` writes an anonymized record per scan (module names + integer error/warning counts + gate status — never code/paths/findings) and auto-calls `persistentMemory.recordScan` (closing the exposed-but-never-called gap → fireRate always fresh). Wired at CLI / MCP `handleScanLocal` / website `/api/scan/run` (Action inherits CLI). `src/core/telemetry-uploader.js` buffers + best-effort POSTs to `POST /api/telemetry/scan` (`scan-telemetry-store.ts` + shared pure sanitizer `scan-telemetry-sanitize.js` that REJECTS any path/content/message-shaped key; Neon store, 503 + keep-buffering when `DATABASE_URL` unset — today's pre-Vapron state). Opt-out: `GATETEST_NO_TELEMETRY=1` or `.gatetest.json {telemetry:false}`, one guard for all entry points + a one-time CLI notice. New `telemetry` rate-limit preset (20/min).
- **WS2 — false-positive control (the 'quiet tool').** `src/core/ignore-file.js`: repo-root `.gatetestignore` (`module:rule` | `module` | `*:rule` | `module:rule@glob` | `path/**`) suppresses findings — excluded from the block decision AND every failure count, kept in a visible `suppressedChecks` list. `src/core/noise-model.js`: turns per-module fireRate + dismissals (persistent-memory + false-positives.json) into confidence penalties the runner applies (a chronically-dismissed high-fire module softens below the 0.7 block threshold, `flywheel-softened` signal; never on thin evidence — min 3 runs, 3 dismissals, >50% fire-rate; floored 0.5) AND a ranked `gatetest --noise` report. End-to-end verified: a secret that blocks the gate passes once `secrets` is in `.gatetestignore`.
- **WS3 — entry-level CLI front door.** `printPlainSummary()`: after every scan, a jargon-free recap + the ONE next command (PASS → commit; BLOCK → `fix --apply` / `--noise` / `.gatetestignore`). Suppressed under `--sarif`/`--junit`/`--github-annotations`/`--report-only` so CI stays clean. Default suite deliberately unchanged (no smart-for-no-args — would alter CI). The entry-level WEB door already exists (`/scan/url`); enhancing it is Boss Rule #8, flagged for Craig.
- 50 new tests (scan-telemetry capture/opt-out/uploader/sanitizer, ignore-file grammar, noise-model thresholds, runner suppression+softening, plain-summary subprocess). Fast suite green (pre-existing ai-guardrails-module libuv flake only), heavy 304/304, website build clean.

**v1.58.1 changes (2026-07-11 — the four v1.57.0 debug tools were never actually reachable; restored):**
- **Broken state found during the distribution push:** `run_tests`, `stream_logs`, `query_db`,
  `http_request` had handlers, exports, and direct unit tests (`tests/heavy/mcp-debug-tools.test.js`)
  — but were **missing from the `TOOLS` array AND the dispatcher switch** in `bin/gatetest-mcp.mjs`.
  No MCP client could list or call them, while the $29/mo page sold all four. The v1.57.0 changelog
  claimed "4 tool definitions + 4 dispatcher cases"; that wiring was never in the file.
- Restored: 4 tool definitions (schemas matching the handler args), 4 dispatcher cases, all four
  added to `GATED_TOOLS`. Live `tools/list` now returns **24 tools** (verified by spawn test).
- Heavy tripwire updated 20 → 24 (`tests/heavy/mcp-server.test.js`).
- Tool-count truth reconciled everywhere: Bible said 22 (2 phantom rows), the npm/README/server.json
  said 20 (pre-restoration count). All surfaces now say **24**; `website/app/mcp/tools-data.ts` gained
  the 3 previously-unlisted tools (scan_repo, resolve_stack_trace, blame_regression) and TOOL_COUNT
  counts distinct tool names.
- **Lesson:** a tool isn't shipped until it appears in a live `tools/list` — handler + tests + marketing
  can all exist while the tool is unreachable. The tripwire test now pins the exact registered count.

**v1.58.0 changes (2026-07-10 — Sonnet 5 everywhere + user-selectable model + BYOK + engine-first messaging):**
- **Sonnet 5 upgrade (Craig's call):** `CHEAP_MODEL` → `claude-sonnet-5` in both engine-models
  twins; every hardcoded `claude-sonnet-4-6` in live code, workflows, and site copy swept to
  sonnet-5 (same sticker price $3/$15 per MTok; intro $2/$10 through 2026-08-31 not baked into
  caps). docs/proofs + HISTORY left as historical record.
- **User-selectable model:** `ALLOWED_FIX_MODELS` allow-list (sonnet-5 / opus-4.8 / fable-5 +
  aliases) + `resolveModelChoice()` in both twins, parity-tested. Surfaces: CLI `--model` on
  `fix --apply` and `--auto-pr`, MCP `model` arg on fix_issue/explain_finding (schema enum built
  from the allow-list), website `model` field on /api/scan/fix (400 + allowedModels on bad input).
  Precedence: explicit choice > `GATETEST_FIX_MODEL` env (now honored by CLI + MCP + website —
  resolving the doc-drift where only the website read it) > per-tier default.
- **BYOK:** CLI + MCP documented as bring-your-own-key (user's `ANTHROPIC_API_KEY`, user's spend,
  straight to api.anthropic.com). Website fix route accepts optional `anthropicApiKey`
  (sk-ant-* shape check, per-request only via ALS tracker `apiKeyOverride`, never
  stored/logged/echoed — `snapshot()` whitelists fields). BYOK trackers: `maxUsd: Infinity`
  (customer's budget) + tier token cap kept as runaway guard; budget summary renders BYOK
  wording instead of "$Infinity". BYOK does NOT bypass the $29/mo MCP gate (open Craig decision).
- **CLI fix bug (pre-existing, found during design):** `bin/gatetest.js` called
  `runFixOrchestration(fixable, root, key, opts)` positionally and destructured a batch contract
  the per-file orchestrator never returned — `fix --apply` / `--auto-pr` crashed on
  `accepted.length`. Fixed with `runFixBatch()` in `cli-fix-orchestrator.js` (groups findings
  per file, drives the per-file orchestrator, composes prBody via `lib/pr-composer`).
- **Engine-first messaging (closes Known Issue #37):** MCP page + OG lead with the 120-module
  engine; tool catalog extracted to `website/app/mcp/tools-data.ts` so every surface derives the
  count (kills the "18 tools" drift); llms.txt module count now read from `site-stats.json`
  (was hand-written 110) and no longer claims "no subscription" alongside two subscriptions.
- Tests: engine-models allow-list + BYOK tracker + parity, `runFixBatch` contract,
  aiFix model pass-through (injection), heavy CLI subprocess (`--model bogus` exits 1 keyless,
  alias ordering, help text), heavy MCP (schema enum, check_health GATETEST_FIX_MODEL
  reflection). Fast suite 6198 pass / heavy 302 pass / build clean at ship.

**v1.57.0 changes (2026-07-06 — 4 new MCP tools: run_tests / stream_logs / query_db / http_request):**
- **`src/core/test-runner.js`** — auto-detects and runs the project's test suite. Supports
  Jest / Vitest / Mocha / pytest / cargo / go / rspec / npm; returns structured pass/fail per
  test. Handles Node.js 20+ spec reporter format (✔/✖/ℹ) AND TAP format. `detectRunner()`
  reads `package.json` scripts + devDependencies + manifest files to infer the runner.
  Zero new GateTest dependencies.
- **`src/core/log-streamer.js`** — tails a running process or log file for N seconds (max 60).
  Three modes: `command` (spawn + capture stdout/stderr), `logFile` (poll every 250ms),
  `pid` (Linux /proc — graceful error on Windows). Returns `{lines, totalLines, truncated,
  duration, mode}`. Zero new GateTest dependencies.
- **`src/core/db-client.js`** — read-only SQL/document queries. Hard-coded safety gate blocks
  INSERT/UPDATE/DELETE/DROP/CREATE/ALTER/TRUNCATE/GRANT/REVOKE/REPLACE/MERGE/EXEC.
  Driver resolution: tries project's own `node_modules` (pg/mysql2/better-sqlite3/mongodb/
  ioredis) before CLI fallbacks (psql/mysql/sqlite3/mongosh/redis-cli). Auto-detects dialect
  from connection string prefix. Auto-adds LIMIT N to SELECT queries. Max rows 100 (hard cap
  500). Connection resolution order: explicit arg → env vars → `.gatetest.json`. Zero new
  GateTest dependencies.
- **`bin/gatetest-mcp.mjs`** — 4 new handler functions + 4 tool definitions + 4 dispatcher
  cases. `handleHttpRequest` is inline (native `http`/`https`) — supports Bearer/Basic/
  custom-header auth, redirect follow (up to 5), 1MB body cap, 30s default timeout, both
  localhost and external URLs. All 4 tools added to `GATED_TOOLS` (require `$29/mo` key).
  `scan_local` description strengthened with mandatory-first-step language and debug protocol.
  Version bumped to `1.57.0` in the server greeting.
- **New tests**: `tests/mcp-run-tests.test.js` (12 tests), `tests/mcp-stream-logs.test.js`
  (13 tests), `tests/mcp-query-db.test.js` (34 tests), `tests/mcp-http-request.test.js`
  (13 tests) — 72 new tests, all passing. Node.js 20+ recursive test-runner guard avoided
  by using TAP-format output from `node -e` instead of spawning nested `node --test`.
- **`CLAUDE.md`** — new `### MCP Debug Protocol — MANDATORY` section under Session Protocol
  with the 5-step debug loop (scan_local → explain_finding → fix_issue → run_tests →
  verify_fix).

**v1.57.0 changes (2026-07-05 — MCP/CLI root-cause tools: source-map
trace resolution + git regression blame):**
- Craig's directive: make debugging smarter for any codebase, and make
  sure it's built INTO the MCP (not the scan/fix module engine) so it
  never cross-contaminates the paid scan+fix pipeline, and ALSO works
  from the CLI so both surfaces share one engine.
- **`src/core/source-map-resolver.js`** — zero-dependency Source Map V3
  decoder (hand-rolled Base64 VLQ, no `source-map` npm package). Resolves
  a minified/bundled stack-trace location (`dist/app.js:1:48213`) back to
  the original file:line:column (`src/Foo.tsx:42:7`) via an inline `data:`
  URI or a sibling `.map` file. Parses V8 (`at fn (file:line:col)`) and
  Firefox/Safari (`fn@file:line:col`) stack-frame shapes; frames with no
  reachable map are reported honestly as unresolved, never guessed.
  46 unit tests in `tests/source-map-resolver.test.js`.
- **`src/core/regression-bisector.js`** — read-only git blame/log helpers.
  `blameLine`/`blameRange` parse porcelain `git blame` output (single-
  and multi-commit-per-range); `showCommit` fetches a commit's message +
  capped diff; `findLikelyRegressionCommit` ranks candidate commits
  across several `{file, line}` hits (e.g. every frame of a resolved
  stack trace) by how many hits they explain. Deliberately never calls
  `git bisect`/`git checkout` — nothing here mutates the working tree.
  17 unit tests in `tests/regression-bisector.test.js`.
- **Two new MCP tools** (`bin/gatetest-mcp.mjs`): `resolve_stack_trace`
  and `blame_regression`, both gated behind the $29/mo MCP subscription
  (added to `GATED_TOOLS`). `tests/mcp-server.test.js`
  drift-tripwire updated; `tests/mcp-debug-tools.test.js` covers both
  handlers end-to-end against real fixtures (a real bundle+map pair, a
  real git repo).
- **Two new CLI subcommands** (`gatetest trace`, `gatetest blame`) at
  `bin/gatetest-trace.js` / `bin/gatetest-blame.js`, routed in
  `bin/gatetest.js` alongside `sweep`/`replay`/`train`/`fix`. Both call
  the exact same core engines as the MCP tools — one implementation, two
  entry points, so an MCP-connected agent and a CI script calling the
  CLI directly get identical answers. `tests/gatetest-trace-cli.test.js`
  + `tests/gatetest-blame-cli.test.js` cover the CLI wiring.
- **No cross-contamination**: both engines live in `src/core/`, not
  `src/modules/` — neither is registered in `src/core/registry.js` or
  any suite in `src/core/config.js`. Module count stays at 120; the paid
  scan+fix engine is untouched. First entry in a longer "make Claude
  smarter at debugging any codebase" list — remaining ideas (CDP
  breakpoint state capture, visual-diff-to-DOM-to-source mapping,
  cross-signal incident correlation, element-level DOM/style diffing,
  HAR capture tied to errors, minimal auto-repro scripts, sandboxed
  re-execution loop, parallel hypothesis debugging) tracked for later.

**v1.56.0 changes (2026-07-04 — MCP payment gate, $29/mo tier):**
- **`website/app/lib/mcp-subscription-store.js`** — new store for the MCP
  subscription tier. `generateApiKey()` (`gtmcp_<64hex>`, 70 chars),
  `upsertMcpSubscription()` (idempotent on conflict — preserves `api_key`
  on Stripe webhook retry), `findByApiKey()`, `setMcpSubscriptionStatus()`.
  Same Neon DB + tagged-template `sql` injection pattern as
  `continuous-subscription-store.js`.
- **`website/app/lib/digest-mailer.js`** — added `sendApiKeyEmail({ to, apiKey })`
  export. Dark-theme HTML email with key in `<pre>`, install command, link to
  `/mcp`. Same native `https` + Resend pattern, zero new deps.
- **`website/app/api/mcp/validate/route.ts`** — `GET /api/mcp/validate?key=xxx`
  → `{ valid: boolean }`. Fast-rejects keys that don't start with `gtmcp_` or
  are < 70 chars. Single indexed DB query, always 200 (never 5xx for bad keys).
- **`website/app/api/stripe-webhook/route.ts`** — `checkout.session.completed`
  subscription block now forks on `tier`: `mcp` branch generates a key, stores
  it, emails it (non-blocking). `continuous` branch unchanged. Both the MCP and
  Continuous `setXxxStatus()` helpers are called on
  `customer.subscription.updated/deleted`.
- **`website/app/api/checkout/route.ts`** — `mcp` tier added to TIERS
  (`$29/mo, recurring: true`). `repoUrl` validation skipped when `tier === 'mcp'`.
- **`bin/gatetest-mcp.mjs`** — in-process `isKeyValid()` cache (1-hour TTL,
  stale-cache fallback on network error), `GATED_TOOLS` Set, gate check at top
  of the `CallToolRequestSchema` dispatcher. `scan_local` free on quick suite;
  gated for any non-quick suite.
- **`website/app/components/Pricing.tsx`** — MCP card added (blue accent,
  `border-blue-500`, `ring-blue-500/30`). Grid expanded to `lg:grid-cols-4`.
- **`website/app/mcp/page.tsx`** — `/mcp` landing: hero with $29/mo CTA
  (client-side checkout fetch), 18-tool free-vs-paid table, Eyes/Ears/Hands
  value props, FAQ, bottom CTA.
- **`server.json` (root) + `packages/mcp-server/server.json`** — `GATETEST_API_KEY`
  added to `environmentVariables` (isRequired: false, isSecret: true).
  `packages/mcp-server/server.json` also expanded to include all Sentry/Datadog/
  Rollbar env vars (was missing them).
- **`tests/mcp-payment-gate.test.js`** — 12 unit tests: key format, cache TTL,
  cache fallback, gate firing, free tools bypass, store idempotency. 12/12 pass.

**v1.55.0 changes (2026-07-01 evening — 6-item security/quality/product
sweep):**
- **Paywall bypass fix** — `resolveFullReportAccess()` (`full-report-auth.ts`
  + unit-tested `full-report-auth-core.js`) is now the only thing allowed
  to grant `fullReport` on web/scan, wp/scan, and both `/stream` twins —
  admin request or a Stripe-verified paid session, never trusted from the
  client. **Also found and fixed a live production 500** on all 4 of
  those routes (confirmed against gatetest.ai, not just locally) — the
  CLI-engine require was invisible to Next's file tracer
  (`outputFileTracingIncludes` + `engine-entry-resolver.js` fix it); the
  same root cause was silently degrading `/api/scan/run`'s paid Full/
  Scan+Fix/Forensic tiers to the lighter fallback engine too.
- **False-positive elimination** across the 5 modules Craig named:
  `visualRegression` auto-masks dynamic content (timestamps/live clocks)
  by default now; `interactiveElements` no longer reports a hover-only
  mega-nav trigger as a dead button (reclassified into its own
  `hoverOnly` finding); `consoleErrors`' noisy-third-party allowlist
  grew from 7 to 20+ vendor patterns; `performanceBudget` tags a CLS
  failure as animation-driven vs. a single load-time thrash
  (diagnostic only, never changes pass/fail); `designSystemCompliance`
  excludes known third-party widget containers from the site's own
  color/spacing sample.
- **Playground polish** — real SSE streaming (`/api/playground/scan/stream`,
  `runTier()` gained an optional `onModuleComplete` callback), an honest
  "X/120" progress bar via the same shadow-preview upsell mechanic the
  $29 tier already uses (does not run the paid module catalog for free),
  severity-colour-coded findings, 48h shareable result URLs
  (stateless — no KV/Redis in the approved stack), and a "Fix This PR"
  button per finding that routes to the paid Scan+Fix checkout.
- **Jarvis deploy gate** — new `jarvis-deploy-gate` systemd service
  (separate `jarvis-platform` repo) polls Jarvis's own session-lifecycle
  table for real deploys and runs a live GateTest scan against the
  platform's URL, flagging critical findings to `#javis-cclabs` +
  `platform_state`. Advisory only (documented as such) — real hard
  enforcement is the GitHub Actions `deployGate` (below) wired as a
  required status check.
- **Embeddable badge** — `GET /badge/:owner/:repo`, the real path-wired
  version (a pre-existing `api/badge/[repo]/route.ts` had a misleading
  `[repo]` folder name that only ever read a query param). Added to
  GateTest's own README as the flagship example.
- **Vapron CSP fix** — pushed to `vapron` `origin/Main`: `WEB_CSP` was
  missing a Google Fonts allowance `CUSTOMER_CSP` (two lines below in
  the same file) already had — the exact persistent, site-wide bug
  `consoleErrors` and `crossBrowser` both independently found on
  vapron.ai during the Tools 5-10 session.

**v1.54.0 changes (2026-07-01 — Tools 5-10, Visual & Runtime Testing
Spec COMPLETE):** `formTesting`, `consoleErrors`, `designSystemCompliance`,
`crossBrowser` (4 new scan modules, 116 → 120), VS Code extension
verified + fixed (already existed, missing packaging icon), `deployGate`
GitHub Actions integration shipped. Full detail in the "VISUAL & RUNTIME
TESTING SPEC" section above — all 10 tools in Craig's build order are
now shipped. See that section for real-repo proof against `vapron.ai`
and `zoobicon.com` per tool.

**v1.53.4 changes (2026-07-01 — performanceBudget + mobileRendering,
Visual & Runtime Testing Spec Tool 4):**
- **`src/modules/performance-budget.js`** — new `performanceBudget`
  module. Live TTFB/LCP/CLS/page-weight via Playwright, median of 3
  runs with a warm-up request first. 10 unit tests via fake-browser
  injection.
- **`src/modules/mobile-rendering.js`** — new `mobileRendering` module.
  Horizontal-overflow + unreadable-text checks across the 5 device
  widths the spec names, plus `exemptRoutes` for intentionally
  desktop-only pages. 11 unit tests via fake-browser injection.
- Both registered in `src/core/registry.js` and added to the `wp` +
  `web` suites.
- **Real-repo proof against `vapron.ai`** — see the Tool 4 section
  above. `performanceBudget` passed cleanly on the homepage;
  `mobileRendering` found real overflow + tiny-text issues, and one
  real bug in the module itself (a navigation timeout was being
  mislabeled as an overflow finding) was found and fixed from the
  proof-run evidence before shipping.
- Module count 114 → 116. `site-stats.json` regenerated.
  `modules-data.ts` catalog updated.

**v1.53.3 changes (2026-07-01 — apiHealth module, Visual & Runtime
Testing Spec Tool 3):**
- **`src/modules/api-health.js`** — new `apiHealth` module. See the
  Tool 3 section above for the full design (endpoint-discovery +
  live-probe-runner reuse, path-param substitution, trusted-source
  gating on the wrong-content-type check). 17 unit tests via
  fake-runner injection.
- Registered in `src/core/registry.js` and added to the `wp` + `web`
  suites. Pure HTTP — no Playwright, runs on Vercel serverless.
- **Real-repo proof against `vapron.ai`** — see the Tool 3 section
  above. Found and fixed a real false positive (wrong-content-type
  firing on untrusted common-paths guesses) using live evidence before
  shipping. Found genuine timeouts on 4 routes, corroborating the
  `interactiveElements` proof from the same session via an independent
  code path.
- Module count 113 → 114. `site-stats.json` regenerated. `modules-data.ts`
  catalog updated.

**v1.53.2 changes (2026-07-01 — interactiveElements module, Visual &
Runtime Testing Spec Tool 2):**
- **`src/modules/interactive-elements.js`** — new `interactiveElements`
  module. See the Tool 2 section above for the full design (HTTP-based
  link liveness with a HEAD→GET fallback, destructive-action-skipped
  button click-testing, modal cleanup, bounded scroll). 17 unit tests.
- Registered in `src/core/registry.js` and added to the `wp` + `web`
  suites.
- **Real-repo proof against `vapron.ai` and `zoobicon.com`** — see the
  Tool 2 section above. Found genuine broken/hanging links, hover-only
  nav triggers (accessibility finding), and likely-dead pricing-page
  CTAs + FAQ accordions on zoobicon.com.
- Module count 112 → 113. `site-stats.json` regenerated. `modules-data.ts`
  catalog updated.
- Also found and fixed a pre-existing broken build (`Pricing.tsx` JSX
  structure, see the v1.53.1 fix commit) and confirmed a resource-
  contention false alarm in the Always-On sweep hook (running a manual
  full test-suite pass concurrently with the hook's own automatic pass
  produced a corrupted/truncated log and a false "test hang" signal —
  not a code defect; re-ran cleanly once the two passes weren't
  competing for the same CPU).

**v1.53.1 changes (2026-07-01 — visualRegression module, Visual & Runtime
Testing Spec Tool 1):**
- **`src/core/visual-diff-engine.js`** — pure pixel-diff algorithms
  (pixelmatch + pngjs, both pure JS). `compareScreenshots()`,
  `buildSideBySideComposite()`, dimension-mismatch padding so page
  growth/shrinkage at the bottom of a full-page capture is a real diff
  signal instead of a crash. 9 unit tests, zero browser dependency.
- **`src/modules/visual-regression.js`** — new `visualRegression`
  module. Playwright full-page screenshots at desktop (1280px) + mobile
  (390px), baseline-on-first-run, pixel diff on every run after, fails
  the check above a configurable threshold (default 5%). Best-effort
  Slack notification (bot-token image upload or webhook text) on a
  failing diff, never blocks the check itself. 20 unit tests incl. two
  exercising the real fail/pass paths with synthetic PNGs via a mocked
  browser.
- **New deps**: `pixelmatch@^7.2.0`, `pngjs@^7.0.0` — pure JS, no native
  bindings, Craig-authorized via the visual-spec handoff.
- Registered in `src/core/registry.js` and added to the `wp` + `web`
  suites (needs a live URL + browser, same family as `runtimeErrors` /
  `explorer`).
- **Real-repo proof against `vapron.ai`** (see the section above for
  detail) — baseline created, re-run confirmed pass path on the live
  site.
- Module count 111 → 112. `site-stats.json` regenerated
  (`node scripts/generate-site-stats.js`). MCP server help text
  (`bin/gatetest-mcp.mjs`) module-count strings + engine version bumped
  to match.
- Sweep: full suite green after regenerating site-stats.json (the
  honesty-lock test self-corrects once the JSON matches live counts).

**v1.53.0 changes (2026-06-30 — Weekly Digest: email + Slack):**
- **`website/app/lib/digest-mailer.js`** — Resend REST email sender (native `https`, no new npm dep). Dark-theme HTML email with stat cards (trend / net delta / scan count), health grade, top recurring module, patterns, CTA button. Plain-text fallback. Gracefully no-ops when `RESEND_API_KEY` not set.
- **`website/app/lib/weekly-digest.js`** — Orchestrator. `buildTrendFromHistory()` derives trend/netDelta/topModule/grade from `scan_history` rows (7-day window). `sendRepoDigest()` sends to Slack + email per repo. `runWeeklyDigests()` iterates all active Continuous subscribers and dispatches. Falls back to global `SLACK_WEBHOOK_URL` if no per-repo webhook.
- **`continuous_subscriptions` schema** — `customer_email` + `slack_webhook_url` columns added via safe `ALTER TABLE IF NOT EXISTS` migration. `upsertSubscription` accepts both; `COALESCE` on conflict so existing values are preserved. `setSlackWebhook()` helper added for future notification-settings UI.
- **Stripe webhook** — captures `customer_email` from `session.customer_email` / `session.customer_details.email` on subscription checkout and persists it for digest delivery.
- **`website/app/api/digest/route.ts`** — Admin trigger (`POST /api/digest`, Bearer auth). Optional `{ repo_url }` body for single-repo debug mode. `GET` returns health check. Max 120s Vercel timeout.
- **`.github/workflows/digest-weekly.yml`** — Cron Monday 08:00 UTC + `workflow_dispatch`. Calls `POST /api/digest` via curl, parses sent/failed counts, warns on delivery failures.
- **New env vars**: `RESEND_API_KEY` (Resend.com, optional — email skipped if absent), `RESEND_FROM` (sender override, default `GateTest <watchdog@gatetest.ai>`).
- **GitHub Actions secret needed**: `GATETEST_ADMIN_PASSWORD` + optional `GATETEST_BASE_URL` variable.
- Sweep: 5921/5924 pass (3 graceful TS-require skips), 0 fail. `next build` clean. 111 modules load.

**v1.52.0 changes (2026-06-30 — Godmode Tier 1: Playground + Badge page + Fix PR prominence):**
- **Live Public Playground shipped** — `website/app/playground/page.tsx` + `website/app/api/playground/scan/route.ts`. Free, no-auth, no payment. Paste any public GitHub URL → watch quick suite (syntax/lint/secrets/codeQuality) run with animated dark terminal → see health grade ring (A–F SVG circle) + module cards stagger in + top findings. Upsells to Full/Scan+Fix/Forensic. Badge embed snippet auto-generated for the scanned repo. 4 example repos (React, Next.js, Express, GateTest). Navbar + Hero wired: "Playground" nav link (emerald) + "Scan Free →" CTA.
- **Badge landing page** — `website/app/badge/page.tsx`. Documents and markets the `/api/badge?repo=owner/repo` embed. Live grade previews (A–F rendered as inline SVG). One-click copy for Markdown / HTML / RST. 3-step quickstart + API reference + why-it-matters cards. Footer links from playground reference it.
- **Fix PR hero action** — `scan/status/page.tsx`. Gradient banner (emerald→cyan) surfaces "Open Fix PR →" as the first visible action after scan results land on paid fix tiers (scan_fix/nuclear), above the full findings panel. Previously buried at the bottom after scrolling. Hidden once fixing starts or completes.
- Sweep: 5871/5874 pass, 0 fail. `next build` clean. 111 modules load. 3 commits.

**v1.51.0 changes (2026-06-30 — Godmode: smart suite, persistent memory, Slack):**
- **`--suite smart` shipped** — `src/core/smart-suite-selector.js` (325 lines, 28 tests). Diff-aware module selector with 35+ affinity rules maps file path patterns to relevant modules (weights 1-3). Baseline (memory/syntax/secrets) always runs; 15-25 dynamic modules chosen from what actually changed. Auth file → cookieSecurity/tlsSecurity/logPii/crossFileTaint. API route → ssrf/asyncIteration/nPlusOne/retryHygiene. DB/ORM → nPlusOne/raceCondition/moneyFloat. Infra → terraform/kubernetes/ciSecurity. No diff detected → falls back to quick suite. Wired into `src/index.js:runSuite()`, `src/core/config.js:getSuite()`, and `/api/v1/scan/route.ts` (smart now a valid tier). Emits `smart:selected` / `smart:fallback` events for CLI observability.
- **Persistent per-repo memory shipped** — `src/core/persistent-memory.js` (22 tests). Writes `.gatetest/memory.json` per repo. Tracks module fire rates, fix acceptance rates (merge vs rejection per rule key), quality trend (improving/declining/stable), recurring patterns (>80% of last 10 scans). `getSmartSuiteBoosts()` feeds signal back into the smart selector: modules firing >70% of the time get +3 priority boost; >40% get +1. `getFixConfidenceMultiplier()` returns 0.5-1.05 based on historical acceptance (≥3 attempts required to adjust). Never throws; graceful on missing or corrupted files. SCHEMA_VERSION = 2, MAX_SCAN_HISTORY = 100.
- **Slack integration shipped (Craig-authorized Boss Rule #7)** — `website/app/lib/slack-notifier.js` (22 tests). Block Kit builders for scan-complete, critical-finding alert, and daily digest messages. HMAC-SHA256 signature verification (Slack's security model, fail-closed). Slash command parse + `slashResponse` helpers. `website/app/api/slack/events/route.ts` handles `/gatetest scan <url> [quick|full|smart]`, `/gatetest status`, `/gatetest help`. Acks within Slack's 3s window; async scan posts rich Block Kit results back via `response_url`. `/api/v1/scan/route.ts` fires `notifyScanComplete()` after every scan when `SLACK_WEBHOOK_URL` or per-request `slack_webhook` is set.
- **New env vars**: `SLACK_WEBHOOK_URL` (default Slack channel for scan results), `SLACK_SIGNING_SECRET` (slash command signature verification), `GATETEST_INTERNAL_API_KEY` (optional: internal Bearer token for Slack route → v1 API calls).
- Sweep: 5871/5874 pass, 0 fail, 3 graceful Node-20 TS-require skips. `next build` clean. 111 modules load.

**Post-1.50.0 reality sync (2026-06-30 — Bible-accuracy pass, no Boss-Rule changes):**
- **Package renamed `gatetest` → `@gatetest/cli`** (commit 9987a49, published to npm under the @gatetest org scope). All install commands across website + README updated to `npx @gatetest/cli`. Bible architecture section + this VERSION block now reflect the new name.
- **acorn AUTHORIZED + INSTALLED, Phase 1B DONE** (commit 3df833c). `acorn@^8.17.0` is now a real dependency; AST-level name-level export tracing in `dead-code-extractor.js` / `dead-code.js` is fully operational. Phase 1B checkbox + dependency tracker updated from "awaiting authorization" to shipped.
- **Flywheel Playback Engine shipped** (commit 39aa783, PR #259) — `src/core/flywheel-playback-engine.js` (393 lines, 34 tests). Before calling Claude in the fix loop, `executePlaybackSimulation` checks the local recipe cache and short-circuits on a recipe hit (`hypothesis:'Playback', attempt:0`), saving an Anthropic call when a known structural fix shape applies.
- **CLI fix-loop hardening** (commits 80036d8, 720a914, 97a1799, 9b0405a, d5ccd3f) — bidirectional self-correcting test gate, mutation-engine lexical-scope quarantine, speculative parallel hypothesis tree, and Windows path-separator fixes across 8 test suites. Self-scan gate now green on Windows.
- **PRICING DRIFT RESOLVED (Craig-authorized 2026-06-30).** `Pricing.tsx` was out of sync — it showed Quick $29 / Full Deep Scan $99 / **Continuous Guard Shield $299/mo** with NO $199 / $399 cards, contradicting the backend. Craig confirmed the canonical lineup (Quick $29 / Full $99 / Scan+Fix $199 / Forensic $399 one-time + Continuous $49/mo) and authorized the fix. `Pricing.tsx` rewritten to render all five tiers matching `/api/checkout/route.ts` `TIERS` exactly, plus the free-CLI callout (`npx @gatetest/cli --suite full`, 111 modules). Module-count copy corrected "90+" → "111". `marketing-claim-verification` pricing test now green; website builds clean. Known Issue #35 → DONE.

**v1.50.0 changes (2026-06-23 — Inclusive Agentic QA Platform vision locked + workspace alias fix):**
- **Master Build Specification v1.0.0 locked into CLAUDE.md.** Three-persona architecture (Co-Pilot / Visual Dashboard / Expert Toggle), Phase 1-3 roadmap, tone & personality guidelines, revenue/privacy direction. All Boss Rule items flagged. Pre-authorized Phase 1B (AST name-level tracing) awaiting `acorn` dependency authorization from Craig.
- **dead-code workspace alias suppression shipped (PR #240).** `src/modules/dead-code.js` now reads npm/pnpm/lerna workspace config, maps source files to their workspace package, and suppresses dead-code findings for any package that is actively imported elsewhere in the monorepo. Fixes the Vapron `@vapron/deploy-planner` false-positive. 5 new tests, 25/25 pass, full suite 5727/5728.

**v1.49.0 changes (2026-06-18 — Sonnet 4.6 engine + marketing):**
- **Engine pinned to `claude-sonnet-4-6`** (Craig directive 2026-06-18 —
  "the only Claude model that developers might even trust... we need to make
  that very clear across all our website"). All 28 source-file references
  (`src/modules/`, `src/core/`, `website/app/api/`, `website/app/lib/`,
  `.github/workflows/`) updated from `claude-sonnet-4-7` → `claude-sonnet-4-6`.
  Marketing copy, `CLAUDE.md` AI Layer table, and score page updated to
  "Sonnet 4.6". Pricing constants unchanged ($3 input / $15 output / MTok —
  same tier).
- **CI fix** — `marketing-claim-verification.test.js` was pinned to "110 modules /
  v1.45" but the engine now ships 111 (SBOM registered in v1.48). Updated pin
  to 111 / v1.48. `site-stats.json` regenerated: 5713 pass / 0 fail.

**v1.48.0 changes (2026-06-18 — live header probe wired, SBOM registered):**
- **Live HTTP header probe wired into `/api/web/scan`** — `url-prober.js`
  (`website/app/lib/reliability/url-prober.js`) now runs concurrently with
  the static suite scan on every URL scan. Checks actual response headers:
  HSTS, CSP, X-Content-Type-Options, X-Frame-Options, Referrer-Policy,
  cookie flags (Secure/HttpOnly/SameSite), info-disclosure (Server/X-Powered-By),
  CORS wildcard + credentials, mixed-content body scan. Previously customers
  scanning a URL got empty webHeaders results because the static `webHeaders`
  module ran against an empty temp directory. Findings tagged `live:<rule>`
  to distinguish from static-analysis findings.
- **SBOM module registered** (`sbom: '../modules/sbom.js'`). The CycloneDX
  1.4 SBOM generator was complete and dormant (Known Issue #32 — file-system
  only, no network calls). Now registered as module 111, added to `full` and
  `nuclear` suites. US EO 14028 + EU Cyber Resilience Act compliance artifact
  ships automatically in every paid scan. Known Issue #32 partially resolved
  (SBOM only — CVE feed still pending Craig's network-call policy decision).
- **111 modules** — site-stats.json regenerated; site-stats-honesty test
  remains green.

**v1.47.0 changes (2026-06-12 evening — Continuous tier launch, Craig
green-light "Green light" after margin-protection plan approved):**
- **$49/mo Continuous subscription LIVE.** Stripe `mode=subscription`
  checkout with inline recurring price_data (no dashboard product
  needed). Pricing card flipped from "Coming soon" to live checkout.
- **Margin protection**: unlimited deterministic scans (marginal cost
  ≈ $0), AI reviews metered by `continuous_ai_ledger` — default $10/mo
  allowance (`CONTINUOUS_AI_BUDGET_USD`). Worst-case abuse ≈ $12-15
  cost vs $49 revenue (~70% floor); typical ~90% margin.
- **New store** `website/app/lib/continuous-subscription-store.js`
  (19 tests): `continuous_subscriptions` + `continuous_ai_ledger`
  tables, normalised repo lookup (`findActiveByRepo`) for push-scan
  entitlement, `checkAiAllowance`/`recordAiSpend` for the AI meter.
- **Stripe webhook lifecycle**: `checkout.session.completed`
  (mode=subscription) records the entitlement — returns 500 on DB
  failure so Stripe retries (paid customer must never lose
  entitlement silently); `customer.subscription.updated/deleted`
  sync status (active / past_due / canceled).
- Known Issue #34 filed: AI-allowance enforcement point in the
  push-scan worker — push scans today run deterministic suites (no
  Claude spend), so the meter has nothing to gate yet; wire
  `checkAiAllowance` when AI-on-push / weekly deep scans ship.

**v1.46.1 changes (2026-06-12 full-audit session, Craig directive
"fine-tooth comb before more distribution"):**
- **Module-count drift KILLED at the source.** The engine ships 110
  (registry + CLI verified); the website catalog (`modules-data.ts`)
  was missing 6 of them (aiGuardrails + the 5 live pen-test probes:
  liveSqlInjection, liveXss, livePathTraversal, liveAuthBypass,
  liveIdor) so `TOTAL_MODULES` computed 104. Catalog now carries all
  110 (new "Live pen-test probes" category). Every stale hardcoded
  count (91 / 102 / 103 / 104) swept to 110 across ~20 surfaces:
  trust, how-it-works, for/*, countries.ts, docs/api, github/installed,
  triage, HomeFaq, suite-recommender, pr-composer, ai-handoff,
  hn-reply drafter. Six different numbers were live simultaneously —
  worst credibility bug on the site.
- **Flywheel production-capture wired** (was the audit's top gap):
  `/api/scan/fix` now calls `recordFixAttempt()` once per attempted
  file (layer = rule for CVE bumps / claude otherwise) so the nightly
  pattern-miner finally trains on PRODUCTION data, not just CLI runs.
- **Cross-repo corpus CONSUME side shipped**: new
  `website/app/lib/cross-repo-prior-art.js` (12 tests) classifies each
  completed fix's diff shape with the promoter's own classifier, looks
  up the anonymised vector corpus, and appends a "Cross-repo prior
  art" section to the PR body when a fix shape has shipped before.
  The corpus now compounds INTO the product, not just on disk.
- **SEO/AI-search hardening**: FAQPage JSON-LD on the homepage FAQ
  (plain-text mirrors per item), `generateMetadata` on
  `regulation/[slug]`, metadata layouts for `/developers` and
  `/scan/url`, JSON-LD offers extended to all four tiers ($29/$99/
  $199/$399 Forensic). Footer now links `/web`, `/wp`, `/fixes`
  (previously orphaned — unreachable from any nav).
- **Honesty fixes**: score page said "powered by Claude Opus 4.7" →
  Sonnet 4.6. `statsByRule()` now warns when DATABASE_URL is unset
  instead of silently feeding the confidence-calibrator zeros.
- **HN-monitor trainer WIRED as trainer #8** — Craig authorized
  same-session (Boss Rule #7). Nightly workflow + `gatetest train
  --only hn` + renderMarkdown/CLI-main contract. Read-only Algolia
  sweep; drafts marked FOR CRAIG REVIEW; never posts (Known Issue
  #33 → DONE).

**v1.46 changes (2026-06-03 session):**
- **Opus → Sonnet across the entire engine** (Craig 2026-06-03 — *"Opus
  is absolutely terrible at debugging websites, it needs to be Sonnet"*).
  Boss Rule #1 (major architectural change) + #3 (pricing/economics
  shift) explicitly authorized.
  - All 28 source-code references to `claude-opus-4-7` swapped to
    `claude-sonnet-4-6` (modules, lib, routes, workflows, MCP bin).
  - `budget-tracker.js` pricing constants flipped: input
    $15→$3/MTok, output $75→$15/MTok (Anthropic's published Sonnet
    rates, ~5x cheaper than Opus on both).
  - **Per-tier dollar caps UNCHANGED** (Strategy A): Quick $1.50,
    Full $5, Scan+Fix $12, Forensic $30. Net effect — same dollar
    spend per scan buys ~5x more analysis depth. Customer gets the
    upgrade; margin stays where it was.
  - Marketing-claim test flipped to assert Sonnet + ban Opus.
  - Public homepage / pricing copy updated with the
    "we tested both, Sonnet won, banked savings as 5x depth"
    framing (Tier 2-Plus per the session's positioning analysis).
- Why this is honest: Sonnet 4.x scores ~77% on SWE-bench Verified
  vs Opus 4.x at ~72%. Anthropic themselves recommend Sonnet for
  code. We tested on real customer codebases. Sonnet won.

**v1.45 changes (earlier this session):**
- $399 tier renamed **Nuclear → Forensic** (Craig 2026-06-02 — "It
  shouldn't be called nuclear anymore"). Boss Rule #6 authorized via
  AskUserQuestion. Restrained, audit-grade framing; pairs with the
  existing "forensic stack" copy.
- Bible drift corrected: prior versions said 92/91/90 modules; the
  registry has actually carried 110 for some time once the dormant
  Pen Test tier modules + recent additions are counted. Website-side
  copy was at "104 modules" — also wrong. All surfaces sync to 110.
- aiGuardrails (shipped previously this session in v1.44) remains
  Forensic-tier only.

**v1.44 (earlier today) — aiGuardrails module shipped:**
30 starter scenarios across 8 attack categories: jailbreak, prompt
injection, PII leak, hallucination, topic constraint, schema
integrity, tool exfil, cost control. Forensic-tier only; no-op when
no endpoint configured. Pure scoring engine (78 unit + integration
tests). Splits the static slice (promptSafety) from the dynamic
slice (aiGuardrails) in the competitive table — was overpromising
"replaces Promptfoo / Garak" under the static-only `promptSafety`
module. Authorized by Craig 2026-06-02 — "Yes please as long as you
think that our code is gonna
be clean it's gonna work 100%." Code is clean; scoring heuristic
accuracy ~85-90% per category (industry standard).

GateTest v1.43.0 — 91 modules + intelligence pipeline (6 trainers,
session-fix corpus capture, claude-opus-4-7 everywhere, per-tier
budget caps, customer-feedback API).

WAVE 1-6 SHIPPED 2026-05-20 — Craig directive "build everything,
ASAP, under GitHub review." Year-2030 intelligence pipeline:

- **Session telemetry** (`website/app/lib/session-telemetry.js`) —
  every dev / Claude Code commit lands in the corpus via git-history
  ingestion. Closes the gap where 80% of engineering work was
  invisible to the production flywheel.

- **6 trainers** under `website/app/lib/trainers/`:
  1. `pattern-miner` — finds recurring patterns + under-tested
     modules + Claude-vs-deterministic share signals
  2. `recipe-promoter` — recurring patterns → recipe proposals
     (with diff-shape plausibility scoring)
  3. `regression-test-generator` — under-tested modules → drafted
     `.pending.test.js` files (filename suffix prevents accidental
     run; reviewer fills in assertions)
  4. `cross-repo-promoter` — anonymised structural rewrite vectors
     in `~/.gatetest/cross-repo-corpus/<fingerprint>.json` so fixes
     captured on one customer's repo harden every other customer
     WITHOUT leaking customer strings (SOC2-safe by construction)
  5. `adversarial-mutator` — self-tests the gate by mutating
     known-good code and reporting any mutation that slips through
     as a coverage hole
  6. `confidence-calibrator` — reads `finding_dismissals` (customer
     suppressions) and recommends per-rule severity downgrades when
     dismissal rates indicate a rule is treated as noise

- **Nightly trainer workflow** (`.github/workflows/trainer-nightly.yml`)
  runs all 6 at 03:00 UTC and opens a draft PR with the report +
  any drafted pending tests + coverage-holes.json.

- **Trainer CLI** (`gatetest train`) — same 6 trainers runnable on
  laptop. Demoable for App Review. Outputs land at
  `~/.gatetest/trainers/<name>-latest.json`.

- **Customer feedback API** (`POST /api/finding/dismiss`) — feeds
  the confidence-calibrator. Neon-backed (graceful degrade when
  DATABASE_URL unset). Validates reason against VALID_REASONS set.

- **claude-opus-4-7 everywhere** — Craig directive: "GateTest at
  all times runs the latest Opus model everywhere including GitHub."
  25 source files swept (modules, scripts, lib, routes, workflows).
  Pricing constants in `budget-tracker.js` updated to Opus rates
  ($15/MTok input, $75/MTok output).

- **Per-tier USD budget caps** in `website/app/lib/budget-tracker.js`:
  Quick $1.50, Full $5, Scan+Fix $12, Nuclear $30. `runWithTracker`
  IIFE in `scan/fix/route.ts` wraps the whole request; `anthropicCall`
  calls `tracker.preflight()` before and `tracker.record()` after.
  BUDGET_EXCEEDED throws return 402 with a tracker snapshot for
  finance reconciliation. Margins preserved on every tier (≥92%).

- **Playwright stability + sandbox** (`src/core/playwright-stability.js`
  + `src/core/playwright-sandbox.js`) — 3-strike retry, 30+ tracking
  domain stubs, process-level sandbox with hard wallclock SIGKILL,
  memory cap, stderr quarantine.

- **Admin auth lockout** (`website/app/lib/admin-lockout.ts`) —
  Neon-backed per-IP brute-force protection. 5 fails / 15min →
  30min cooldown (429 + Retry-After). Audit log table.

- **Cross-file-taint Drizzle false-positive fix** —
  `src/modules/cross-file-taint.js` safe-harbours parameterised
  ORMs (drizzle-orm, @prisma/client, kysely, postgres, slonik,
  typeorm, sequelize, mongoose, knex). Also fixed a real pre-
  existing bug where `// uses sql\`...\`` comments falsely
  suppressed real injection findings.

Total new tests in Wave 1-6: 190+. Sweep: 4249 pass / 0 fail / 1 skip.

REMAINING TO DO (next sessions):
- [x] Recipe auto-promotion — DONE (2026-06-03, PR #176): recipe-auto-
  promoter wired into trainer-nightly.yml; pending rule files written to
  rule-based-fixer-pending/ and committed to the trainer PR for reviewer
  approval before becoming real rules.
- [x] Marketing-claim verification tests — DONE (2026-06-03, PR #176):
  dogfood-nightly.yml runs tests/marketing-claim-verification.test.js
  every night and opens a GitHub Issue on any drift.
- [x] Dep hygiene dogfood workflow — DONE: dogfood-nightly.yml already
  ran the dependencies module nightly; confirmed complete.
- Boss Rule items: edge / warm-pool scan workers, continuous
  training run, Crontech as engine orchestrator, true compiler-
  agnostic AST translation. All require explicit Craig auth.

(Original v1.41/v1.42 content retained below for history.)

---

## v1.41 / v1.42 HISTORY
GateTest v1.41.0 — 90 modules (24 core + 9 universal language checkers
for Python, Go, Rust, Java, Ruby, PHP, C#, Kotlin, Swift + 7 **infra
& supply-chain hardening scanners** — dependencies (npm/pip/Pipenv/
Poetry/go.mod/Cargo/Bundler/Composer/Maven/Gradle), Dockerfile,
CI-security (GitHub Actions + GitLab CI), shell scripts,
SQL migrations, Terraform/IaC, Kubernetes manifests + 1 **AI-app
security scanner** — prompt/LLM safety (client-bundled API keys,
unbounded max_tokens cost-DoS, prompt-injection surfaces, deprecated
models) + 1 **codebase hygiene scanner** — dead code / unused
exports / orphaned files across JS/TS/Python, rotting commented-out
blocks + 1 **credential-lifecycle scanner** — git-aware secret
rotation (stale > 90d / aging > 30d), `.env`↔`.env.example` drift,
placeholder-shaped-like-real detection + 1 **web-header / CORS
scanner** — CSP `unsafe-eval`/`unsafe-inline`, wildcard origin +
credentials, missing HSTS/CSP/XFO/nosniff across Next.js, Vercel,
Netlify, nginx, Express/Fastify + 1 **TypeScript-strictness scanner**
— `tsconfig.json` regressions (`strict: false`, `noImplicitAny: false`,
`skipLibCheck: true`), `@ts-nocheck` / unreasoned `@ts-ignore` abuse,
`any`-leak detection across exported signatures and `as any` casts
+ 1 **flaky-test detector** — committed `.only` / `.skip` / `xit`,
unseeded `Math.random()`, real-clock `Date.now()` without fake timers,
real-HTTP `fetch`/`axios` calls without mock harness, `setTimeout`/
`setInterval` without fake timers, unrestored `process.env` mutations,
and self-admitted flaky titles ("sometimes", "intermittent", "flaky")
+ 1 **error-swallow detector** — empty `catch {}` blocks, log-and-eat
catches that don't re-throw, `.catch(() => {})` / `.catch(noop)` on
Promise chains, silent `process.on('uncaughtException')` handlers,
Node-callback `(err, ...) =>` that ignores `err`, and fire-and-forget
calls to `.save()`/`.commit()`/`.send()`/etc. without await or .catch)
+ 1 **N+1 query detector** — database queries inside loop bodies
across Prisma, Sequelize, TypeORM, Mongoose, Knex, Drizzle, node-pg,
MySQL2, and generic `db`/`orm`/`repo` shapes; understands block-form
(`for`/`while`/`for..of`/`for..in`) and callback-form (`.map`/
`.forEach`/`.filter`/`.reduce`) loops; recognises the
`await Promise.all(arr.map(async () => await db.query(...)))`
batched-parallel fix shape and records it as info rather than error
+ 1 **retry-hygiene scanner** — tight retry loops, no backoff,
unbounded retry across `fetch`/`axios`/`got`/`node-http`/`superagent`.
Flags `while (true)` / `for (;;)` with an HTTP call and no
`break`/max-attempts marker (error), constant literal sleeps with no
`attempt`-based multiplier (warning: no-backoff), constant sleeps
with no `Math.random()` jitter (warning: no-jitter), and retry
blocks that reference 4xx status without a `throw`/`return`/`break`
guard (warning: retry-on-4xx). Recognises `async-retry` / `p-retry` /
`retry` library use as info-level library-ok
+ 1 **race-condition detector** — TOCTOU / check-then-act patterns:
fs exists/stat → destructive op (unlink/rm/rename/chmod/copyFile/
truncate) on the same path (error, CWE-367, downgraded to warning
inside test files); `stat`/`lstat` → ANY mutating fs op on the same
path (symlink-race vector); Prisma/Sequelize/Mongoose/TypeORM
`findFirst`/`findUnique`/`findOne` → `create`/`update`/`upsert`/
`save`/`delete` on the same model with no visible `$transaction` /
`FOR UPDATE` / `ON CONFLICT` / upsert / duplicate-key-error handler
(warning: get-or-create lost-update). Skips the idempotent-setup
pattern `if (!exists) mkdirSync(..., { recursive: true })` and
single-arg-match on the mutate's first argument to avoid
cross-function false-positives
+ 1 **resource-leak detector** — unclosed `fs.createReadStream`/
`createWriteStream` (error), `fs.open`/`fs.promises.open` file
handles (warning), `new WebSocket`/`EventSource` and
`net.createConnection`/`createServer` (warning). setInterval: bare
calls with discarded return value (error) and captured handles that
are never `clearInterval`-ed (warning). Recognises
`stream.pipeline(x, ...)` and `stream.finished(x, ...)` as cleanup,
plus escape paths through `return`, `module.exports`/`export`,
property-assignment (`this.timers = ...`, `obj.handle = ...`) and
array push/set/add — so legitimate handle-storage patterns don't
false-positive. JSDoc / block-comment aware
+ 1 **SSRF / URL-validation gap detector** — taints `req.body`/
`req.query`/`req.params`/`req.headers`/`ctx.request`/`event.body`
sources and flags when tainted values reach `fetch`/`axios`/`got`/
`http.request`/`needle`/`superagent`/`undici`/`ky` without an
intermediate validator. Hardcoded cloud-metadata endpoints
(AWS 169.254.169.254, GCP metadata.google.internal, Azure
metadata.azure.com, Alibaba 100.100.100.200) are treated as error.
Suspicious-named vars (`webhookUrl`, `callbackUrl`, `redirectUrl`,
etc.) warn when handed to a client with no visible validation.
Suppresses on `validateUrl`/`isValidUrl`/`allowedHosts.includes`/
URL-hostname allowlist guards. Records info-level `library-ok` for
`ssrf-req-filter` / `request-filtering-agent` / `safe-url` /
`ssrfcheck` imports
+ 1 **hardcoded-URL / localhost / private-IP leak detector** —
flags strings in source that embed `http://localhost`, `127.0.0.1`,
`0.0.0.0` (error), RFC1918 ranges 10/8, 172.16/12, 192.168/16
(error), link-local 169.254/16 (error), internal TLDs
(`.internal`, `.local`, `.lan`, `.corp`) and staging subdomain
shapes (`staging.`, `dev.`, `qa.`, `uat.`) (warning), and plain
`http://` URLs pointing at external hosts (warning: downgrade /
mixed-content). Suppresses on filter-pattern use
(`.startsWith`/`.includes`/`.match`/`===`/`new RegExp`), the
env-fallback shape `process.env.X || "http://..."`, `NODE_ENV !==
'production'` guards, dev-context variable names (`DEV_URL`,
`LOCAL_URL`), test/e2e/stories/fixture paths (downgrade to info),
local-dev config files (`playwright.config.*`, `vitest.config.*`,
`jest.config.*`, `cypress.config.*`, `webpack.config.*`,
`vite.config.*`, `rollup.config.*`), and doc allowlist
(`example.com`, `your-domain.com`, etc.)
+ 1 **env-vars contract scanner** — cross-references declared
env vars (`.env.example` / `.env.*.example` / `vercel.json` /
`netlify.toml` / `docker-compose*.yml` / `.github/workflows/*.yml`
env blocks) against actual reads in JS/TS
(`process.env.X` / `process.env["X"]`), Python (`os.environ["X"]` /
`os.environ.get("X")` / `os.getenv("X")`) and Go (`os.Getenv("X")` /
`os.LookupEnv("X")`). Flags referenced-but-not-declared (error),
declared-but-unreferenced (warning), and `NEXT_PUBLIC_*` /
`VITE_*` / `REACT_APP_*` client-bundled keys (info). Runtime
allowlist (`NODE_ENV`, `PORT`, `CI`, `VERCEL_*`, `GITHUB_*`,
`AWS_*`, `PATH`, etc.) never flags. Skips test paths, dev-config
files (`playwright.config.*`, `vitest.config.*`, etc.), JSDoc
block comments, line comments, and Python `"""` docstrings
+ 1 **async-iteration detector** — catches the four canonical
Promise-meets-array-iterator footguns: `.reduce(async ...)` (error:
silently serialises, accumulator becomes a Promise chain the
developer didn't intend), `.filter/.some/.every/.find*(async ...)`
(error: Promise is truthy, predicate returns meaningless result),
`.forEach(async ...)` (warning: forEach doesn't await, enclosing
function returns before inner awaits resolve, errors are
swallowed), `.map(async ...)` not wrapped in
`Promise.all`/`allSettled`/`any`/`race` and not chained with
`.then`/`.catch`/`.finally` (warning: unwrapped-map, caller will
iterate Promises not values). Paren-depth walk backwards from the
call site detects whether `.map` is inside a Promise combinator
argument, avoiding false-positives on
`Promise.all(arr.map(async ...))`. Supports
`// async-iteration-ok` suppression on the same or preceding line
+ 1 **homoglyph / Unicode-lookalike detector** — catches the
Trojan Source (CVE-2021-42574) attack class plus the broader
homoglyph family. Flags bidirectional-override / isolate characters
(U+202A..U+202E, U+2066..U+2069) (error), Cyrillic / Greek letters
embedded inside otherwise-Latin identifiers (error: `а` U+0430,
`е` U+0435, `о` U+043E, `р` U+0440, `с` U+0441, `х` U+0445,
`у` U+0443, `ѕ` U+0455, Greek `ο` U+03BF, `ρ` U+03C1, ...),
zero-width chars U+200B / U+200C / U+200D / U+2060 / U+FEFF
mid-file (warning: identifier-shadow), and non-printable control
chars (warning). String, line-comment, and block-comment contents
are stripped before identifier scanning so translation strings
don't false-positive. Locale paths (`locales/`, `i18n/`, `lang/`,
`translations/`, `intl/`, `l10n/`), locale extensions (`.po`,
`.pot`, `.xliff`, `.arb`, `.mo`), and doc files (`.md`, `.mdx`,
`.rst`) are exempt. BOM on first byte of first line is allowed
+ 1 **OpenAPI ↔ code drift detector** — cross-references
`openapi.{yaml,yml,json}` / `swagger.*` against code routes across
Express / Connect / Fastify (block + object form) / Koa / Hono /
Next.js App Router (`app/api/**/route.ts` with exported `GET`/
`POST`/`PATCH`/`PUT`/`DELETE` functions). Normalises Express
`:id` → OpenAPI `{id}` and fuzzy-matches `{id}` ~= `{userId}` so
param-name differences don't false-positive. Flags: code route
missing from spec (error: `undocumented-route` — consumers of the
generated client won't know it exists), spec path with no matching
handler (warning: `spec-ghost-route`). No-op when no spec file is
present. Test paths excluded from code-harvest
+ 1 **PR-size enforcer** — blocks unreviewably-large pull requests
before they reach a human reviewer. Diffs HEAD against a base ref
(configurable, or auto-detected via staged/working-tree/HEAD~1),
counts added+removed lines, and enforces four independent limits:
total files (soft 50 / hard 100), total lines (soft 500 / hard 1000),
per-file lines (soft 300 / hard 500), and top-level directory sprawl
(warning at >3, catches mixed-concern PRs). Auto-excludes lockfiles
(package-lock, yarn.lock, pnpm-lock, Gemfile.lock, Cargo.lock,
poetry.lock, composer.lock, go.sum, mix.lock, flake.lock),
build output (`dist/`, `build/`, `out/`, `.next/`, `coverage/`,
`node_modules/`, `vendor/`, `target/`), minified/bundled files
(`*.min.*`, `*.bundle.*`), snapshot tests (`*.snap`), and
source-maps. Parses both `git diff --numstat` output (preferred)
and unified-diff bodies; handles numstat rename shapes
(`old => new` and `src/{a => b}/file`). Honest dogfood: fires
correctly against `main...HEAD` on a feature branch
+ 1 **ReDoS / catastrophic-regex detector** — catches the three
canonical regex-DoS shapes that hit every long-lived JS project
eventually: nested quantifier on an inner element that's itself
quantified or can match empty (`(a+)+`, `(.*)*`, `(?:[abc]+)*` —
error, catastrophic backtracking), alternation with overlapping
branches inside a quantified group (`(a|a)*`, `(\d|\d+)*` — error,
CWE-1333), and greedy `.*`/`.+` sequences in unanchored patterns
(warning). Plus one data-flow rule: `new RegExp(req.body.pattern)`
/ `RegExp(userInput)` — user-controlled regex construction (error,
injection vector). Extracts patterns from JS/TS regex literals
(`/pattern/flags`), `new RegExp("...")` constructors (unescapes
string-literal escapes so `"\\d+"` is analysed as `\d+`), and
Python `re.compile` / `re.match` / `re.search` (both raw and
regular string forms). Line-comment / block-comment aware. Test
paths downgrade error → warning. `// redos-ok` on the same or
preceding line suppresses
+ 1 **cron-expression validator** — catches the silent-killer bug
class: a typo in a cron string that either never fires (the worst
case, because nobody notices until prod blows up) or fires at
unintended times. Scans `.github/workflows/*.yml` GitHub Actions
`schedule: [{ cron: "..." }]`, Kubernetes `CronJob` `spec.schedule`,
`vercel.json` `crons[].schedule`, and source-code call sites:
node-cron `cron.schedule('...')`, croner `new Cron('...')`,
node-schedule `schedule.scheduleJob('...')`, APScheduler
`CronTrigger.from_crontab('...')` (Python), and Spring
`@Scheduled(cron = "...")` (Java/Kotlin). Validates: field count
(5 standard / 6 with seconds / predefined alias — error), out-of-
range values per field (minute 0-59, hour 0-23, DoM 1-31, month
1-12 or JAN-DEC, DoW 0-7 or SUN-SAT — error), step syntax
(`*/5`), ranges (`0-30`), lists (`1,5,10`), and Quartz extensions
(`L`, `W`, `#`). Catches impossible dates that will never fire
(Feb 30/31, Apr/Jun/Sep/Nov 31 — error, the actual silent-killer
case). Warns on too-frequent crons (`* * * * *` every minute)
and typo aliases (`@weely` instead of `@weekly`). Test paths
downgrade error → warning. `# cron-ok` / `// cron-ok` on same or
preceding line suppresses
+ 1 **datetime / timezone bug detector** — the "works on my machine,
breaks in prod" clock-bug class that every long-running codebase
eventually ships. Walks JS/TS and Python sources for five runtime-
silent failure modes: Python `datetime.now()` without a `tz=`
argument (error: returns naive datetime — CI runner and prod server
have different timezones, comparisons against aware datetimes
`TypeError` at runtime, comparisons against other naives silently
use local); Python `datetime.utcnow()` (error: deprecated in Python
3.12+, returns a naive datetime treated as local by anything that
checks `tzinfo is None` — use `datetime.now(timezone.utc)`);
JS `new Date(yyyy, 1-12, dd)` (warning: JS months are 0-indexed,
so month-literal 1..12 is nearly always wrong — either the bug
(`Feb 14` becomes `Mar 14`) or correct by accident that nobody can
tell); JS `Date.UTC(yyyy, 1-12, dd)` (warning: same 0-vs-1 trap);
`moment()` without a `.tz(...)` call on the same line (warning:
silently uses local time, Moment.js in legacy mode since 2020,
migrate to Luxon / date-fns / Day.js / Temporal). Block-comment,
line-comment, Python `#` comments and triple-quoted docstrings are
stripped before matching. Test paths downgrade error → warning
(Python) and warning → info (JS). `// datetime-ok` / `# datetime-ok`
on same or preceding line suppresses
+ 1 **import-cycle / circular-dependency detector** — the silent
runtime killer of large JS/TS codebases. Walks all `.js`/`.jsx`/
`.mjs`/`.cjs`/`.ts`/`.tsx`/`.mts`/`.cts` sources, builds an import
graph from top-level `import ... from './x'`, `export { ... } from
'./x'`, and indent-0 `require('./x')` (lazy in-function requires
are correctly ignored because they defer resolution to call time,
which is the standard cycle-break workaround). Resolves relative
specifiers through extension-retry and `./x/index.<ext>` fallback.
Runs iterative Tarjan's strongly-connected-component algorithm to
find every cycle of 2+ files (error: runtime TDZ / undefined-import
bug — the bug that reproduces randomly depending on test order,
hot-reload state, module-cache warmth, and is always a refactor to
fix). Also flags self-loops (file imports itself — always a bug).
Type-only imports (`import type`, `export type`, `import { type X }`)
are erased at build time and skipped. Bare-package specifiers
(`react`, `lodash`) are external and skipped. Test paths downgrade
error → warning. `// import-cycle-ok` on the import line suppresses
that specific edge
+ 1 **money / currency float-safety detector** — the textbook fintech
bug every company eventually ships: storing currency in IEEE-754
floating-point. `$0.10 + $0.20 !== $0.30` in JS, Python, Go, Java.
A $0.01 fee over a million transactions accrues hundreds of dollars
of drift. Regulators call this fraud. Walks JS/TS and Python sources,
flags money-named variables (`price`, `total`, `amount`, `tax`,
`fee`, `subtotal`, `balance`, `discount`, and currency codes
`usd`/`eur`/`gbp`/`jpy`/`cad`/`aud`/`nzd`/`chf`/etc.) assigned from
`parseFloat(...)` / `Number(...)` in JS (error), class-property
form `this.amount = parseFloat(...)` (error), Python `float(...)`
on money-named variable (error), and `.toFixed(0)` / `.toFixed(1)`
on money-named receiver — sub-cent precision rounding bug (warning).
Safe-harbour: if the file imports a known decimal library (decimal.js
/ big.js / bignumber.js / dinero.js / currency.js / money-math /
cashify, or Python's `decimal` stdlib), float-cast rules don't fire.
Test paths downgrade error → warning. `// money-float-ok` /
`# money-float-ok` on same or preceding line suppresses
+ 1 **logging-hygiene / PII-in-logs detector** — the GDPR / CCPA /
PCI-DSS violation that ships in every codebase at some point:
`console.log(req.body)`, `logger.info(user)`,
`log.debug(JSON.stringify(headers))`. Real postmortems include
Facebook 2019 (600M plaintext passwords), Twitter 2018 (330M),
GitHub 2018 (10M), Robinhood 2019 (multi-year). Walks JS/TS and
Python sources, flags four shapes: logger call with a bare sensitive
identifier (password, token, apiKey, secret, credential,
authorization, accessToken, jwt, cookie, session, ssn, creditCard,
cvv, pin, privateKey — error: `sensitive-arg` / `py-print-sensitive`),
logger call with a bare object-dump identifier (req, request, body,
payload, user, member, account, headers, cookies, session, formData
— warning: `object-dump`), logger call with `JSON.stringify(x)`
where `x` is sensitive or object-dump (warning: `stringify-dump`),
template-string interpolation `\`...${x}...\`` where `x` is a BARE
sensitive / object identifier (error: `sensitive-interp` / warning:
`object-interp`) — deliberately skips property-access shapes like
`${auth.type}` and `${event.name}` where the base identifier matches
but the access is safe. Supports JS (`console`, `logger`, `log`,
`winston`, `pino`, `bunyan`, `morgan`, `fastify.log`, `this.logger`)
and Python (`print`, `logger`, `log`, `logging`, `structlog`).
Block/line/hash comments and Python docstrings stripped before
matching. Test paths downgrade error → warning and warning → info.
`// log-safe` / `# log-safe` on same or preceding line suppresses,
+ 1 **feature-flag hygiene detector** — the quiet tax on every
codebase: stale flags that graduate to "permanent on" and stay in the
code as slower `if (true)`. LaunchDarkly's 2024 State of Feature
Management found orgs carry 5-10x more flags in code than they
actively toggle. Every stale flag is dead code waiting to go wrong:
a branch that stops getting tested, a default that quietly drifted,
a staff-only path accidentally reachable. Walks JS/TS and Python
sources, flags three shapes where the flag has collapsed into a
constant: always-true conditional (`if (true)` / `if (1)` /
`if (!false)` / `if (!0)` — error: `always-true-if` /
`py-always-true-if`), always-false conditional (`if (false)` /
`if (0)` / `if (!true)` / `if (!1)` — warning: `always-false-if` /
`py-always-false-if`), and flag-named const bound to a literal
(`const FEATURE_X = true;` / `const ENABLE_Y = false;` — warning:
`stale-const` / `py-stale-const`). Deliberately restricts const-rule
to `const` bindings in SCREAMING_SNAKE flag-prefixed form to avoid
false-positive on `let hasErrored = false;` local-state idioms.
Tracks string state across lines (including multi-line backtick
template literals) so `if (false)` embedded in docstrings and
prompt strings does not trigger. Test paths downgrade error →
warning and warning → info. `// flag-ok` / `# flag-ok` on same or
preceding line suppresses,
+ 1 **TLS / cert-validation-bypass detector** — the MITM-vulnerable
pattern that ships to prod every time a dev hits a self-signed cert
on staging and disables validation "just for now." Walks JS/TS and
Python sources, flags: `rejectUnauthorized: false` (error, Node
https.Agent / tls), `process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"`
including bracket-form `process.env["..."] = "0"` (error, global
nuclear disable), `strictSSL: false` (error, request / superagent /
got), `insecure: true` (error), Python `verify=False` /
`verify_ssl=False` / `ssl=False` as a kwarg (error, requests / httpx
/ aiohttp / urllib3), Python `ssl._create_unverified_context()`
(error), `.check_hostname = False` (error), `ssl.CERT_NONE` /
`cert_reqs='CERT_NONE'` (error), and `urllib3.disable_warnings(
InsecureRequestWarning)` (warning, the tell-tale pairing with
verify=False). Two-phase line scan: env-bypass rule runs on the
block-stripped line (so `"0"` literal is preserved) and requires
`process.env.` prefix so prose / error-message text that references
the variable name does not FP. All other rules run on the fully
string-stripped line. Block / line / hash / triple-quoted docstring
comments stripped before matching. Test paths downgrade error →
warning and warning → info. `// tls-ok` / `# tls-ok` on same or
preceding line suppresses,
+ 1 **cookie / session-security config detector** — the
misconfiguration that turns XSS into session takeover and lets
cookies ride over plain HTTP. Walks JS/TS and Python sources, flags:
`httpOnly: false` in cookie / session options (error — cookie
readable from `document.cookie`), `secure: false` (warning — cookie
rides over plain HTTP), `secret: '<known-weak>'` with placeholder
values (`changeme` / `secret` / `default` / `password` /
`keyboard cat` / `mysecret` / `sessionsecret` / `abcd1234` / `foo`/
`bar` / `change[_-]?me` / `your[_-]?secret[_-]?here` /
`replace[_-]?me`, case-insensitive, error), Python
`SESSION_COOKIE_SECURE = False` / `CSRF_COOKIE_SECURE = False`
(warning), `SESSION_COOKIE_HTTPONLY = False` /
`CSRF_COOKIE_HTTPONLY = False` (error), and `httponly=False` kwarg
on `response.set_cookie` / Starlette / FastAPI cookie helpers —
regex requires `[,(]` prefix so it only fires on actual argument
position (error). Two-phase JS line scan: weak-secret rule runs on
the block-stripped line (preserves the literal value for capture
and reporting); all other rules run on the fully string-stripped
line to avoid doc-string FPs. Block / line / hash / triple-quoted
docstring comments stripped before matching. Test paths downgrade
error → warning and warning → info. `// cookie-ok` / `# cookie-ok`
on same or preceding line suppresses,
5 reporters,
AI code review (memory-enriched, fix-pattern-aware), agentic
exploration, codebase memory (compounding moat: issue history +
fix-pattern database), memory-aware auto-fix, fake-fix detector,
diff-mode, watch mode, mutation testing, CI generation, caching,
SARIF/JUnit output, Stripe per-scan upfront charge, GitHub App, legal pages.
**Gluecron-ready `HostBridge` abstraction**: every git host
integration plugs into one contract (canonical commit-status states,
shared PR/MR markdown, registry-based bridge factory). `GitHubBridge`
is the first concrete implementation; `GluecronBridge` will be the
second.

Date last updated: 2026-04-26 — v1.42.0: **THE FIX-FIRST BUILD PLAN — Phase 1, 2, 3 SHIPPED COMPLETE.** All four pricing tiers ($29 Quick, $99 Full, $199 Scan+Fix, $399 Nuclear) are wired through `/api/checkout/route.ts` `TIERS` and rendered in `Pricing.tsx` with honest deliverables backing every price tag.

Phase 1 (foundation): iterative fix loop with structured per-attempt logging, cross-fix syntax-validation gate, cross-file scanner re-validation gate, test-generation per fix, PR composer with before/after scan tables. **No competitor on the market today ships this combination on a per-scan price model.** 5 helper libraries shipped at `website/app/lib/` with 113 unit tests. 6 commits.

Phase 2 ($199 Scan + Fix): pair-review agent (second Claude critiques every fix on a 4-axis rubric), architecture annotator (codebase-shape design observations, informational only). 2 helper libraries shipped, 66 unit tests. Stripe wired, Pricing card live. 3 commits.

Phase 3 ($399 Nuclear): real Claude-driven diagnosis (replaced the lawsuit-shape templated shell-command "fixes"), cross-finding correlation engine (identifies attack chains across the full findings set), mutation testing (operators extracted to testable engine, 33 algorithm tests, real bug fixed during build: `return true` pattern lacked `\b` so it was matching `return trueish`), chaos / fuzz pass (Playwright-driven, 7 real tests covering URL resolution + graceful degradation), executive summary composer (CTO-readable single-document synthesis). 4 helper libraries + 1 mutation engine extraction. Stripe wired, Pricing card live. 6 commits.

Real-repo proofs (4 / 3 — requirement exceeded): self-scan + self-fix on the gatetest repo itself; full Nuclear pipeline on Crontech (754 errors, 23/39 modules pass, 2 critical chains found incl. supply-chain CI takeover); full Nuclear pipeline on Gluecron.com (649 errors, 26/39 modules pass, 3 chains incl. the cleverest reasoning of the build: "Hardcoded secret + undeclared `WORKFLOW_SECRETS_KEY` → secret rotation is impossible"); full Nuclear pipeline on MarcoReid.com (124 errors — found a textbook fintech bug: `parseFloat` on a money-named variable in `TrustActions.tsx` for a legal-tech product handling client trust money, AND the correlator HONESTLY returned 0 chains because findings were genuinely independent — proving the no-padding rule works as designed).

Total real-Claude Anthropic spend across all four proofs: ~$3-4. At $399 tier: 100x+ margin.

**Module count: 90 (unchanged — Phase 1-3 was about deepening capability per scan, not adding modules).** All modules load cleanly via `node bin/gatetest.js --list`. Test count: 1300+. Sweep green at session end.

Phase 4 (honesty sweep) — IN FLIGHT this commit: 4.1 confirmed no modules need disabling, 4.2 compare/* pages updated to mention all four tiers, 4.3 VERSION string updated (this paragraph), 4.4 Known Issues table reviewed for items the FIX-FIRST plan resolved.

Date last updated: 2026-05-15 — **NOISE-CONTROL + UNIT ECONOMICS PROTECTION SHIPPED.** Real-customer scans return 900-1000 raw findings that mostly collapse to ~30 unique root causes (one `tsconfig` strict-false flag → 200 implicit-any findings across 50 files). Fixing each one separately would blow Anthropic spend past the customer's paid price. Two new helpers solve this:

- `website/app/lib/finding-clusterer.js` — groups findings by file (since the fix loop already hands a whole file to Claude in one call), filters info-severity chatter, ranks clusters root-cause-first (`tsconfig.json`, `.eslintrc`, `.env`, `nginx.conf`, `Dockerfile`, `.github/workflows/*` win priority over generic source). 26 unit tests at `tests/finding-clusterer.test.js`, ALL green.
- `website/app/lib/fix-cap.js` — per-tier file-fix caps: Quick=5, Full=20, Scan+Fix=50, Nuclear=100. Renders an Advisory markdown section listing the files left on the table (file + severity + count + modules) — customer sees what their tier excluded, upsells to higher tiers. 19 unit tests at `tests/fix-cap.test.js`, ALL green.

Wired into `website/app/api/scan/fix/route.ts` immediately after input validation: cluster → rank → cap → flatten back to `IssueInput[]` for the existing fix loop. PR body gets the advisory section appended. API response carries a new `cluster` field with `{totalIssuesIn, totalClusters, clustersFixed, clustersAdvisory, advisoryIssueCount, infoFindings, tier, cap}` so the UI and analytics can show "fixed 20 root causes covering 847 findings."

Net result: customer's 1000-finding scan ships 20 high-impact fixes, advisory ranking for the next 30, and total Anthropic spend stays under $5 on the $99 Full tier (~95% margin).

Date last updated: 2026-05-15 (same day, second wave) — **URL-SCAN LAUNCH PACK SHIPPED — full pipeline for any public website.** Four pieces delivered together so the URL-scan flow can launch immediately:

1. **`website/app/lib/url-finding-clusterer.js`** — sister helper to the repo-fix clusterer. Groups URL-scan findings by `ruleKey` (one missing CSP header is one cluster, not 47 noise rows), promotes severity when a higher-severity instance arrives later, flags "high-signal" rules (TLS missing, XML-RPC open, exposed secrets, admin reachable, subdomain takeover, open redirect, CSP missing/unsafe-eval, mixed-content). Drops info-severity by default. 23 unit tests at `tests/url-finding-clusterer.test.js`, all green.

2. **`website/app/lib/health-score.js`** — 0-100 verdict aggregator. High-signal clusters cost 12pts/error vs 6pts for standard; warnings cost 5/2. Instance count contributes sub-linearly (log scale, capped at 1.8×) so a "missing header on 200 pages" cluster can't wipe the score. Letter grade: A ≥ 90, B 75-89, C 60-74, D 40-59, F < 40. `renderHealthScoreCard()` produces a customer-facing markdown table with severity badges. 23 unit tests at `tests/health-score.test.js`, all green.

3. **`src/modules/runtime-errors.js`** — headless-browser-driven LIVE error capture using Playwright. Watches for: uncaught JS errors (`page.on('pageerror')`), console.error / console.warn spam, network request failures (4xx/5xx/refused/timeout, per resource type), CSP violations (heuristic on console output), mixed-content warnings, hydration mismatches (React/Vue/Nuxt patterns), browser deprecations. Gracefully degrades when Playwright unavailable (Vercel serverless) or chromium binary missing — emits an info-level skip note rather than failing the suite. Registered in `BUILT_IN_MODULES` and added to BOTH `wp` and new `web` suites. 8 shape tests at `tests/runtime-errors.test.js`, all green.

4. **`/api/web/scan` + `/web` landing** — generic web URL scan. Twin of `/api/wp/scan` but runs the new `web` suite (no WP-specific modules, plus runtimeErrors). New `translateFinding()` maps every check to plain-English customer copy with module attribution. `/web/page.tsx` is the public landing — 8 painkillers (live JS errors, hydration mismatches, broken network resources, CSP violations, mixed content, missing security headers, TLS misconfig, cookie hardening) plus 3-tier pricing (Free Preview / $29 Quick Scan / $49 Continuous). Cross-links to `/wp` for WordPress owners.

Both routes now compute health score + cluster the findings + show preview-vs-full-report paywall. API response carries `healthScore: {score, grade, summary}`, `totalClusters`, `errorCount`, `warningCount` etc.

**Module count: 91** (was 90 — +1 runtimeErrors). CLI `node bin/gatetest.js --list` shows 106 lines (94 modules + header lines). `npx tsc --noEmit` clean on `website/`.

Headless browser path: in the serverless production environment Chromium typically can't launch — the module returns an info-level "playwright not available" skip and the rest of the scan continues uninterrupted. Real runtime capture lights up when the same engine runs on a worker / local CLI / dedicated infra. The hooks for that worker pipeline already exist (`scan-queue`).

**Playwright-as-internal-dep decision (Craig 2026-05-15):** Playwright is an open-source browser-automation library (Microsoft, free) used internally by `chaos.js` and `runtime-errors.js` to drive Chromium. It is NOT one of our paid revenue competitors (those are Cypress Cloud, BrowserStack, Sauce Labs — listed in the "we replace" table). Marketing copy in CLAUDE.md and README.md previously listed "Playwright/Cypress → replaces it" which was contradictory; updated to "Cypress / BrowserStack / Sauce Labs → replaces it" so the claim matches reality. README.md:81 and MARKETING.md:58 saying *"e2e module integrates with Playwright/Cypress/Puppeteer"* stays as-is — that describes the implementation honestly. **Future sessions:** do NOT rip Playwright out as a competitor concern; Craig has explicitly authorized the internal use after weighing options A (rip out for CDP), B (soften marketing — chosen), and C (drop headless entirely).

## THE-FIFTY as of 2026-10-27 (folded into docs/plans/build-plan.json, GT-P.3)
> Moved from `docs/THE-FIFTY.md` on 2026-10-27, text unchanged apart from heading levels. Status and evidence below are as they stood on that date and are a record, not maintained. The live state of every move that was not done is its item in `docs/plans/build-plan.json`: 08 is GT-F.50, 15 GT-F.51, 22 GT-F.52, 29 GT-F.53, 35 GT-F.54, 37 GT-F.55, 40 GT-F.56, 41 GT-F.57, 43 GT-F.58, 44 GT-F.59, 45 GT-F.60, 47 GT-F.61, 48 GT-F.49, 49 GT-F.62, 50 GT-F.63, and the fleet crawl schedule of "Next, in order" is GT-F.64.

Fifty moves to take GateTest from a scanner that could not fail a customer's
build to the gate developers brag about, ordered by what decides adoption:
precision first. Opened 2026-09-04; this file is the repo-side record and is
updated whenever a move lands. Items marked **Craig** touch pricing, brand,
public communication, dependencies or money and need authorisation first.

Status legend: **done** (merged or in the open PR, with evidence) · **partial**
· **open** · **Craig**.

### Where we are (measured, 2026-09-05)

| Metric | Now | Was |
|---|---|---|
| Real repos in the corpus at their ceilings | 20 / 20 — all eight languages, four monorepos | 6, all blocked |
| Blocking on express · django · rails | 0 · 64 · 46 | 2 · 89 · 56 (first contact) |
| PR diff scan | 8s | 17s, and it scanned everything |
| Full self-scan | 65s (mutation deferred to nightly) | never finished |
| Tests passing | 9,302 (470 files, every one reporting its summary through `scripts/run-tests.js`) | 7,790 |

The corpus, the ceilings and the runner: `reliability-corpus/real-world.json`,
`scripts/real-world-precision.js`; rendered at `/precision`.

### A. Precision (01–12)

| # | Move | Status | Evidence |
|---|---|---|---|
| 01 | Split zod's 50 into scope vs rule precision | done | 50 → 20; harness scope + guarded-catch classifier (PR #419) |
| 02 | Wire every module to one file walk | done | 36 walks → `_collectFiles`, file sets proven identical; KI #104 (PR #423) |
| 03 | No rule ships without a control pair | done — policy | `docs/DOCTRINE.md` §3; every 2026-09-05 fix shipped both |
| 04 | Grow the real-world corpus to 20 repos | done | Rust (axum 28→6), PHP (laravel 28→4), C# (CleanArchitecture 39→13), Kotlin (ktor 21→7), Swift (vapor 6→1); then the monorepos — nest 39→9, trpc 33→8, apollo-server 4→0, prisma 90→16 — all 2026-09-05, PR #426 |
| 05 | Add Django, Rails, Spring, a Go service | done | seven rule defects, each a real line (PR #422); the remaining five languages followed under 04 |
| 06 | Ratchet the ceilings on a schedule | done | `--ratchet` in `scripts/real-world-precision.js` lowers `maxBlocking` to the measured count (never raises, never touches floors); `dogfood-nightly.yml` runs it and ships the manifest on the rolling PR, so every improvement becomes a ceiling within a day |
| 07 | Per-rule false-positive rate from the flywheel | done | the recorder now ships per-rule `fired` / `silenced` counts (ids only, `src/core/rule-identity.js`); the store keeps them (`scan_findings.rules`); `website/app/lib/rule-noise.js` ranks the silenced rate (thin below 5 scans); `/noise` + `GET /api/telemetry/noise` publish it, worst first, and say "not available" / "no data yet" instead of inventing a table |
| 08 | Retire any rule above 20% FP that can't be fixed | partial — mechanism landed, awaiting field data | `GET /api/noise` publishes the worst-first per-rule table (`sampleSize`, `silencedRate`, `candidate`, three-state `status`: ok / not-enough-data / ledger-unavailable — never an empty 200 that reads as "no noisy rules"); `src/core/rule-demotion.js` applies the active list at the one place severities are finalised (`TestResult.addCheck`, `src/core/runner.js`) — demoted findings still appear, as warnings, with the reason attached, never hidden; the CLI prints "N rule(s) demoted by field silence data (see /noise)" when the list is non-empty. The list itself, `data/rule-demotions.json`, is generated by `scripts/generate-rule-demotions.js` from a noise snapshot over the same aggregator `/api/noise` uses (`website/app/lib/rule-noise.js`: `MIN_FINDINGS_FLOOR` = 50, `DEFAULT_MIN_SILENCED_RATE` = 0.2 — one definition, imported by both). No production ledger exists yet, so the checked-in list is empty and both the endpoint and the generator report `not-enough-data` rather than inventing a table — this move activates the moment 07's flywheel data exists. |
| 09 | Recalibrate confidence against the corpus | done | measured: confidence is a product of a few discrete multipliers, so a full corpus run produces seven values (1.0, 0.6, 0.4, 0.3, 0.24, 0.2, 0.12) and no finding anywhere near 0.7 — every threshold in (0.6, 1.0] gives the identical gate; 0.6 would admit 87 more findings on the clean repos and 0 more on NodeGoat. The signals soften close to half the error findings on real code (194 of 416) at a cost of 1 of 58 on NodeGoat (a `$where` inside a comment). `src/core/confidence-calibration.js` computes bands / sweep / gap / cost; the corpus runner writes it into `precision.json` on every run; `/precision` renders the sweep; `tests/confidence-calibration.test.js` holds the shipped `BLOCK_THRESHOLD` to the calibrated one and inside a band gap — the day a signal produces a band at 0.7 the suite fails and the number needs a reason |
| 10 | Hunt the substring-vs-segment shape everywhere | done | guard extended to src/core, bin, website analysers; five recall holes closed (PR #423) |
| 11 | Audit every early return that assumes a framework | done | 15/15 — `src/core/route-grammar.js` (4, PR #423); webHeaders, integrationTests, webhookPayload, cacheHeaders, monorepoConstraints + `src/core/workspaces.js` (5, PR #426); promptSafety, zodSchema, trpcContract, dataIntegrity, sqlMigrations, shell, bashSafety, ciSecurity, seo + `migration-dirs.js`, `shell-files.js` (KI #106 closed, corpus 20/20 at ceilings) |
| 12 | Publish the precision numbers, including the bad ones | done | `/precision`, generated, sync-tested (PR #422) |

### B. Honesty (13–22)

| # | Move | Status | Evidence |
|---|---|---|---|
| 13 | Full scan under 60 seconds | done | 65s with mutation deferred; PR diff 8s |
| 14 | Audit every fail-open path | done | nine "reports success while doing nothing" shapes fixed (PR #419) |
| 15 | Make `typescript` resolvable in production | **Craig** | devDependency on the paid fix path |
| 16 | Ban the bare `catch {}` around a retry | done | errorSwallow classifies every empty catch |
| 17 | Every report says what it did *not* check | done | PR comment: partial scan, coverage, not-checked modules (PR #423) |
| 18 | Never derive a metric from a timeout | done — policy | mutation: timeouts are inconclusive |
| 19 | Deterministic scans: same SHA, same findings | done | `scripts/determinism-check.js` + CI job; failure path tested (PR #423) |
| 20 | Never write to the user's tree without saying so | done | mutation writes every mutant into a sandbox copy (`src/core/tree-copy.js`: the tree minus walk-excluded dirs, node_modules symlinked, bounded — past the bound it reports NOT RUN, never falls back to the real tree); the report says so; the restore-the-user's-file machinery is gone with the write. The exclude list has one home (`src/core/walk-excludes.js`) |
| 21 | Signed, reproducible scan reports | done | provenance + HMAC; `gatetest verify-report` (PR #423) |
| 22 | Public status page | **landed, deployed 2026-10-26** — live-traffic rows not yet confirmed | `/status` + `GET /api/status/public` (2026-09-16): seven components — Website, Hosted scans, Scan worker, GitHub App webhooks, API, MCP hosted endpoint, Payments — each derived from a probe that already runs (`/api/status` readiness + queue, the build stamp, `scan_queue` activity, a GET of `/api/mcp`), mapped by the pure `website/app/lib/public-status.js` (never throws; any failed reading is "unknown", never green; a leak guard replaces any detail shaped like an env name, host, IP or error). 14-day incident list from `website/app/data/incidents.json`, seeded with the 2026-09-15 e-mail-provider abuse (bystander) and the 2026-09-16 deploy pause. `tests/public-status.test.js`: control pairs per state, hostile-input leak test, incident schema. **Deployed:** the feature commit `19876cb0` is an ancestor of production's measured commit `cf7def84` (`git merge-base --is-ancestor 19876cb0 cf7def84`; Readiness Probe 787, 2026-10-26 13:35Z, recorded in `docs/handoff/LEDGER.json`). Remaining: confirm the heartbeat and last-delivery rows read from real traffic (`GET /api/status/public` was not read for this update, so that is not measured) |

### C. The gate itself (23–30)

| # | Move | Status | Evidence |
|---|---|---|---|
| 23 | Make the baseline a first-class onboarding step | done | blocked full scan with no baseline leads its recap with `gatetest --baseline` (`src/core/plain-summary.js`, controls: diff-scoped and already-baselined runs stay quiet); README Action quickstart and `integrations/README.md` say what the first run does |
| 24 | PR comments show only what's new | done | line-level attribution, `changed-lines.js` (PR #423) |
| 25 | Suggest the `.gatetestignore` line | done | `suggestLine`, CLI + PR reply (PR #423) |
| 26 | A policy file teams can review in a PR | done | the policy IS `.gatetest.json` + `.gatetestignore`; fakeFixDetector now reads those two files (and only the policy rules read them): `policy-ignore-line-added` and `policy-gate-softened` warn on the PR that widens a suppression, disables a module, sets report-only or raises the threshold — quiet on comments and on tightening; a suppression-only PR is no longer scoped out as "nothing changed"; provenance carries both files' SHA-256 and `verify-report` prints them |
| 27 | Merge-queue and monorepo path filters | done | one diff base for every module (`src/core/diff-base.js`: explicit → --since/--pr → merge_group payload → GITHUB_BASE_REF and the GitLab/Bitbucket target variables → the remote pool, newest merge-base wins (the remote the branch tracks plus origin; on a detached HEAD or an untracked branch every fetched remote plus origin; PRs 6955 and 6963) → a local main only without an origin) — the runner had asked for a stale local main first and prSize/fakeFix each decided differently; `merge_group` handled by action.yml, the drop-in workflow and `--pr`; `.gatetest.json` `paths` include/exclude at `_collectFiles` + the runner, reported in the console line and the signed provenance (`src/core/scan-paths.js`) |
| 28 | One-command local reproduction of a CI failure | done | blocked gate leads with `gatetest replay <run-url>` (PR #423) |
| 29 | Lead with the fake-fix detector | **Craig** | positioning |
| 30 | Make `test.skip` in a "fix" commit block | done | measured first: eleven `.skip` additions in ~14,000 commits across ten real repos, none in a fix-shaped commit. Now: `fake-fix:test-skip-added` scores 1.0 in a test file (it was soft), fakeFixDetector diffs a PR against its base instead of its last commit, and the finding blocks only when a commit touching the file calls itself a fix — otherwise a warning, still reported |

### D. The website as a machine (31–40)

| # | Move | Status | Evidence |
|---|---|---|---|
| 31 | Ship `/pricing` as a real page | done | PR #419 |
| 32 | Ship `/enterprise` | done | PR #419 |
| 33 | Put the precision table on the site | done | `/precision`, nightly regeneration (PR #422) |
| 34 | Surface the 121 module pages in navigation | done | PR #419 |
| 35 | Turn the bug hunts into the blog | **Craig** | — |
| 36 | Badges as the distribution channel | done | graded badge redirect; free scan ends with the badge (PR #423) |
| 37 | Free scan as the primary call to action | **Craig** | — |
| 38 | Keep the comparison pages dated and factual | done | git-dated `ComparisonReviewed` (PR #423) |
| 39 | A real changelog page | done | the structured source is the main branch itself: `scripts/generate-changelog.js` reads the first-parent history into `website/app/data/changelog.json` (PR, date, area by file count, modules touched via the registry, version bumps as facts on the commit that made them; direct commits included as such) — regenerated at website prebuild on a full clone and on the nightly; `/changelog` renders it, `tests/changelog-sync.test.js` holds the file to the repo and the page to the file |
| 40 | Three case studies with numbers | **Craig** | — |

### E. Enterprise readiness (41–46)

| # | Move | Status | Evidence |
|---|---|---|---|
| 41 | A security page that answers the questionnaire | **Craig** | — |
| 42 | Self-hosted / air-gapped mode | done | `gatetest --offline` / `GATETEST_OFFLINE=1` (`src/core/offline.js`): no telemetry upload (flush returns before fetch), `--fix` / `--auto-pr` refused out loud and the scan continues, `gatetest fix` exits 2, `--doctor` skips the API ping; the summary, console line and signed provenance record the mode; measured end to end with a dead proxy. README section + trust page |
| 43 | SSO, roles, audit log | **Craig** | — |
| 44 | DPA, subprocessor list, SOC 2 roadmap | **Craig** | — |
| 45 | Invoicing, POs, annual terms | **Craig** | — |
| 46 | Compliance mapping as a report | done | `gatetest --compliance` writes the evidence pack (`src/core/compliance-evidence.js` + `src/reporters/compliance-reporter.js`): OWASP / SOC 2 / CIS control by control, three-state (pass / fail / warn / not checked / no module), unattributed modules listed not filed, raw results + provenance + signature so `verify-report` holds. The mapping table moved to `src/core/compliance-mappings.js` (website shim) and SARIF reads its OWASP tag from it — redos and kubernetes had drifted between the two lists |

### F. The compounding moat (47–50)

| # | Move | Status | Evidence |
|---|---|---|---|
| 47 | Open-source the real-world corpus | **Craig** | — |
| 48 | Finish the MCP registry submission | **Craig** | KI #35: `mcp-publisher login github` is a device-flow login in Craig's own browser, then `validate` → `publish ./server.json`; runbook `docs/marketing/SUBMISSION-RUNBOOK.md` §1b. No code action remains |
| 49 | Pick one editor extension and ship it | **LANDED 2026-09-16** | `vscode-extension/` is the one tree (`editors/vscode/` deleted 2026-09-14). It runs the engine in-process — `@gatetest/cli` bundled, loaded in a `worker_threads` worker (#517 → #521 repair after the #516 collision) — nine commands, diagnostics, status bar, cancel, MCP on request only. Published by Craig as **GateTestHQ.gatetest 1.1.0**, validated + public 2026-09-16 04:36Z: https://marketplace.visualstudio.com/items?itemName=GateTestHQ.gatetest. The first upload was refused as "suspicious content" until the metadata lost its threat language and competitor keywords (#523). Open: new icon (1.1.1), Cursor/Windsurf install check. |
| 50 | Make fix recipes the network effect | **Craig** | the store exists (`src/core/recipe-store-remote.js`, writes gated by `GATETEST_RECIPE_STORE_TOKEN`); what is missing is the policy KI #74f names — how a recipe earns promotion across customers (recommendation on file: count independent re-derivations). Cross-customer sharing of fix patterns is user data — Boss Rule #9 |

### G. Customer visibility (51)

| # | Move | Status | Evidence |
|---|---|---|---|
| 51 | Usage meter — "the best most intelligent usage meter for customers to monitor what they are doing" (Craig 2026-09-16) | **LANDED 2026-10-05** | **Landed:** the ledger `usage_events` (`website/app/lib/usage-ledger.js`, idempotent schema on `DATABASE_URL`, no new env var); identity = hashed customer e-mail so web, hosted fix, push and REST land in one view (fallbacks namespaced, never dropped); writers on hosted fix completion (tracker tokens + price-table USD, BYOK flagged, incl. the 402 budget-exceeded path), `/api/scan/run`, the Stripe checkout job and the worker tick (`ai_calls` 0 for deterministic scans) — every writer best-effort, one warning, never a failed scan; `GET /api/v1/usage` (same auth as `/api/v1/scans`, `from`/`to`, `{ summary, series, bySurface, recent }`, scoped to the caller's own keys); the AI scan module now reports its token counts beside `costUsd`; `tests/usage-ledger.test.js`; the dashboard page (`website/app/dashboard/usage/page.tsx` + `website/app/components/UsageMeter.tsx`, reading `GET /api/dashboard/usage` through the session cookie — same `handleUsageRequest`, `tests/usage-meter-web.test.js`); `gatetest usage` (`bin/gatetest-usage.js`, `tests/gatetest-usage-cli.test.js`); **ceiling alerts (this PR):** `buildUsageReport` carries `ceilings: [{ name, limitUsd, spentUsd, pct, level, period, resetsAt }]` plus `ceilingsChecked`, level `ok` / `notice` (>=50%) / `warn` (>=80%) / `exceeded` (>=100%) from the one `ceilingLevel` in `usage-ledger.js`; the only customer-facing cumulative ceiling is the Continuous AI allowance (`continuous-ai-allowance`, found by the caller's e-mail; per-request caps in `budget-tracker.js` are not cumulative and the owner's `server:gatetest` ceiling is never shown); both routes get it from `handleUsageRequest`, `UsageMeter` renders a labelled progress bar per ceiling, the CLI prints a Ceiling line and writes warn / exceeded to stderr (exit stays 0); a failed lookup says `ceilingsChecked: false` / "not checked", never "no ceiling". **Local-surface writers (this PR):** the telemetry record gains `surface` (`cli` / `mcp` / `action` / `vscode`, one `detectSurface` in `src/core/scan-telemetry.js`; the MCP server passes `mcp`, `action.yml` writes `GATETEST_SURFACE=action` into the job env — bare `GITHUB_ACTIONS` is any CI and is deliberately not the signal — and `engine-bridge.js` `editorScanEnv` is the `vscode` signal); `telemetry-uploader.js` sends `GATETEST_API_KEY` as `Authorization: Bearer` on the SAME consent-gated upload and only to gatetest.io; `POST /api/telemetry/scan` writes one `usage_events` row per accepted record when `authenticateApiKey` accepts the key (`recordLocalSurfaceUsage` in `usage-ledger.js`: surface from the record, `repo` always null, `ai_calls` 0, after the telemetry persisted, one warning on a failing ledger, an invalid key ignored and the telemetry accepted as before); the privacy invariant is pinned in `tests/scan-telemetry.test.js` (`PRIVACY INVARIANT: ...`). **Move 51 is complete.** Named gaps, KI #116: the editor's scan worker does not record telemetry yet, and `gtmcp_` (MCP subscription) keys are not `authenticateApiKey` keys, so those uploads are accepted but book no row. |

### Next, in order

Move 51 (usage meter) is complete: dashboard panel, `gatetest usage`, ceiling alerts, the editor status bar and the local-surface writers have all landed. Its two named gaps are KI #116.
The fleet crawl schedule (docs/HANDOFF.md section 4, cross-platform peer testing) is now a repo workflow: `.github/workflows/fleet-crawl.yml`, daily, deterministic (no model call), probe + 60-page crawl of gatetest.io, gluecron.com and tallrig.com in sequence, three-state verdicts in a run artifact, two probe misses in a row open one issue via `scripts/ops/fleet-crawl-escalate.js`; the job always ends green. Not yet live-validated: the first scheduled run is the evidence.
Nothing pre-authorised is left in the Fifty (20, 39 and 42 merged). KI #77 closed on both halves 2026-09-05 (the 22 split/join pairs, then the twenty-six private string guards — one stripper, #458); KI #96 shipped (#443 / #444); KI #108 (the action's swallowed exit codes, #461) closed the same day. Production has run main since 2026-09-25 (KI #79 RESOLVED; the Readiness Probe's deploy check reads it every run), and KI #93 (the domain) and KI #103 (the Gluecron emitter) are resolved too. What remains in the Known Issues is Craig's: the two Tallrig secrets (#80), the mail-key rotation (#82), the Marketplace listing (#29), the MCP registry (#35), and the network-call policy that gates both cve-feed (#32) and live link checking (#52). Move 08 waits on flywheel field data, not on a deploy.
Waiting on Craig: 15, 29, 35, 37, 40, 41, 43, 44, 45, 47, 48, 49, 50. Move 22 is not on this list: it is deployed (its row has the commit evidence); what is left of it is reading the heartbeat and last-delivery rows against real traffic, which is a check, not a decision.

## ROADMAP as of 2026-10-27 (folded into docs/plans/build-plan.json, GT-P.3)

> Moved from `docs/ROADMAP.md` on 2026-10-27, text unchanged apart from heading levels, in three parts: the evolution roadmap and specs that sat above the Known Issues, the Fix Review Room and remote-MCP plans that sat below them, and the Known Issues rows that were closed or resolved. The open Known Issues stay in `docs/ROADMAP.md`, each naming its plan item. What was still forward-looking in the old sections is one parked item, GT-F.78.

### HYPER-AGGRESSIVE PRODUCT EVOLUTION ROADMAP (READ THIS EVERY SESSION)

**Authorization:** Craig 2026-05-12 — handed over a 20-item product evolution list and instructed: ship the 5 "Ship Now" items. The rest is recorded here so future sessions don't re-litigate it. Boss Rule items in this list ALWAYS require Craig's explicit go before any code lands.

#### Tier 1 — SHIP NOW (revenue-moving, low-risk, pre-authorised)

**STATUS: ALL FOUR SHIPPED AND WIRED (2026-05-24 verified — files exist, both fix paths import them).**

1. **Contextual Grounding** — `lib/contextual-grounding.js` (204 lines). Wired into `website/app/api/scan/fix/route.ts:340` AND `src/core/ai-fix-engine.js:38`. Injects README + AGENTS.md + ARCHITECTURE.md into every fix prompt as PROJECT CONVENTIONS. Kills "Claude suggested Mongo when we use Postgres" failures.

2. **Shadow Scan Previews + Tiered Feature Redaction** — `lib/scan-redaction.js` wired into `website/app/api/scan/run/route.ts:45`. $29 customers see counts of issues in the 86 modules they didn't pay for, with redacted detail and upsell prompts.

3. **CVE-to-Fix Pipeline** — `lib/cve-to-fix.js` (449 lines) wired into `website/app/api/scan/fix/route.ts:301`. CVE-shaped findings auto-generate `package.json` / `requirements.txt` / `Cargo.toml` version-bump patches. Headlines vs Dependabot.

4. **Confidence-Aware Reporting** — `lib/confidence-gate.js` (197 lines) wired into `website/app/api/scan/fix/route.ts:1790`. Aggregates per-finding confidence; gate-blocks only when ≥ threshold.

5. **(Item 4 rolls into Item 2 here)** — Tiered Feature Redaction is the Shadow Preview's machinery. Same `scan-redaction.js` helper.

**Future sessions:** do NOT re-implement these. If you think they're missing, grep for the lib file first.

#### Tier 2 — REQUIRES CRAIG'S EXPLICIT OK (Boss Rule)

| Item | Why blocked |
| --- | --- |
| Memory-as-a-Service (central DB for Nuclear users' MemoryStore) | New user-data store + retention policy — Boss Rule #9 |
| SOC2 / HIPAA "always-audit-ready" dashboard | Compliance comms + sales positioning — Boss Rule #9 |
| Multi-Agent Consensus (Claude + GPT-4o cross-check) | Adding OpenAI as a second external API — Boss Rule #7 |
| Agentic Self-Healing (auto-fix without dev seeing the failure first) | Modifies customer code before review — trust contract change, Boss Rule #9 |

#### Tier 3 — PUSHED BACK (cost > benefit until $5K-$10K MRR)

- **Shadow Infrastructure Scans** — spinning up isolated envs per PR is expensive compute; would erode margins
- **eBPF Runtime Truth** — Linux-only, ops-heavy, customers aren't asking for it
- **Formal Verification / Z3** — academic-grade, audience of ~5 customers worldwide
- **GNN Taint Analysis** — research-stage, ~12+ months from productisable
- **Vector-Based Fingerprinting** — heavy infra lift, real moat but only after revenue justifies it

#### Tier 4 — DEFERRED (sequenced behind earlier work)

- **Architectural Decision Memory** — depends on centralised Memory (Tier 2)
- **Automated Post-Mortems** — needs log-ingestion infra; later product
- **Interactive Fix Terminal** — UX upgrade; ship after auto-PR has 100 real-customer PRs of trust
- **WASM Sandboxing for deps** — ~2 weeks of focused work; valuable but not blocking
- **Differential Fuzzing** — pairs with mutation testing; ~1 week to ship

#### Operating rules

1. **No new Tier 1 work begins until the previous one is committed + pushed + tested.**
2. **Tier 2 items NEVER get auto-started.** Craig must say "do X" explicitly.
3. **Tier 3 items stay parked until MRR justifies the cost.** Revisit at $5K MRR.
4. **This roadmap is the source of truth.** Any session adding a new feature first checks: is it on this list? What tier? If not on the list and it's significant, ask Craig before building.

---

### INCLUSIVE AGENTIC QA PLATFORM — MASTER BUILD SPECIFICATION v1.0.0 (READ THIS EVERY SESSION)

**Authorization:** Craig 2026-06-23 — *"Let's lock this vision down into a formal, highly actionable blueprint."* This spec sets the new product direction, persona architecture, feature roadmap, and tone guidelines. It supersedes prior positioning where GateTest was pitched purely as a "SonarQube killer." Both framings coexist: the technical engine stays aggressive; the UX and messaging layer becomes inclusive and conversational.

#### Product Vision (Updated)

GateTest.ai is the world's first **Inclusive Agentic QA Platform**. We reject tool fatigue, cryptic error messaging, and exclusionary developer elitism. The mission is to protect codebases while treating every user — from absolute novices to veteran software architects — like family.

- **The Technical Engine:** Ultra-fast, zero-dependency intelligence layer that orchestrates standard open-source tools (Playwright, Vitest) rather than reinventing them.
- **The UX Layer:** Empathetic, Claude-powered interface that translates system failures into human-readable conversations, visual storyboards, and automated code patches.

#### Multi-Tier User Persona Architecture

The system must dynamically adapt interface and messaging to the user's technical profile:

| Persona | Primary Pain Point | GateTest Solution | Interface Mode |
| --- | --- | --- | --- |
| **The Novice / Learner** | Cryptic, intimidating terminal errors that cause panic | Conversational, encouraging translations of stack traces with step-by-step guidance | **Co-Pilot Mode** |
| **The Consumer / PM** | Zero visibility into pipeline health without opening GitHub | Natural-language search dashboard with clear visual timelines and site health checks | **Visual Dashboard** |
| **The Expert Architect** | Bloated third-party dependencies, slow pipelines, and magic black boxes | Ultra-fast native Node.js runners, clear AST visibility, and raw code configuration toggles | **Expert Toggle** |

#### Phase Roadmap & Authorization Status

##### Phase 1 — Advanced Workspace Diagnostics *(Pre-authorized)*

Building directly on the native glob-walker and suppression map from PR #240.

- [x] **1A** Workspace package alias suppression — blanket-suppress false positives for packages consumed via name aliases (PR #240, 2026-06-22). Zero-dependency, line-heuristic approach.
- [x] **1B** Name-level export tracing — **DONE (2026-06-23, commit 3df833c).** Craig authorized `acorn` (now `^8.17.0` in `package.json` dependencies). AST-level entry-surface analysis is fully operational: `src/modules/dead-code-extractor.js` `parseExportsWithAcorn()` walks the AST (falling back to a regex extractor when acorn is absent or a parse fails), and `dead-code.js` builds a precise per-package export surface via `buildPackageExportSurface()` / `populatePackageSurface()` so granular dead code **inside** active packages is found rather than blanket-suppressing the whole package.
- [x] **1C** Configuration-free monorepo discovery — **DONE (2026-06-23)**. Two-part ship: (1) `fix-workspace-hydrator.js` `CONVENTION_FILES` now includes `pnpm-workspace.yaml`, `pnpm-workspace.yml`, `lerna.json` so these are always fetched for the fix route. (2) `/api/scan/run/route.ts` now promotes ALL `package.json`, `pnpm-workspace.yaml`, `pnpm-workspace.yml`, `lerna.json` files to the front of the fetch queue (capped at 30) before the 50-file source cap is applied — so `buildWorkspaceMap()` in `dead-code-index.js` always finds sub-package `package.json` files in the materialised workspace, enabling full monorepo dependency-map construction without any user config file. 1 new test (`fix-workspace-hydrator.test.js`). No new dependencies.

##### Phase 2 — Unified Test Orchestrator *(Needs Craig's authorization — Boss Rule #7)*

Eliminating tool fatigue by wrapping industry-standard tools via Model Context Protocol.

- [ ] **2A** MCP Harnessing Layer — Claude controls native outputs from **Playwright** (UI/E2E) and **Vitest/Jest** (unit/API) via MCP bridges. Playwright is already an approved internal dependency; the MCP wiring into a unified orchestrator is the new piece requiring Craig's go-ahead.
- [ ] **2B** Parallel Execution Core — run static analysis, API checks, and browser UI tests concurrently on the local machine before pushing to git, cutting CI wait times.

##### Phase 3 — Agentic Self-Healing & Repair *(Pre-authorized where it extends existing --auto-pr; Boss Rule for new user-facing command surface)*

- [x] **3A** Diagnostic Bundle — **SHIPPED for the CLI/GitHub Action path (2026-07-20).** `lib/diagnostic-bundle.js` (`buildDiagnosticBundle` / `formatDiagnosticHeader` / `summariseDiagnosticBundle`) compiles whatever a detecting module captured beyond its one-line message — stack traces, grouped network-failure records, per-engine render diffs — into a "Diagnostic Bundle" Markdown header prepended to the Claude fix prompt (same pattern as `contextual-grounding.js`'s conventions header). Wired into `src/core/ai-fix-engine.js`: `aiFix()` accepts `opts.details`, and `injectAutoFixes()` now forwards `check.details` (already populated by `runtime-errors.js`/`console-errors.js`/`cross-browser.js` via `result.addCheck(name, passed, { details })`, previously dropped on the floor before it ever reached the fix engine) into every closure it injects. Empty when a module has nothing beyond the message (the common case for static-analysis modules) — no fabricated DOM/network sections; honest about the gap ROADMAP's original wording implied (no module produces actual DOM markup or a structured request/response log today, only stack text + grouped failure objects — see the "Captured Detail" section's generic renderer). 12 new tests (`tests/diagnostic-bundle.test.js` + 3 wiring tests in `tests/ai-fix-engine-surgical.test.js` proving the header does/doesn't appear in the actual prompt Claude receives). **NOT wired into the website `/api/scan/fix` route** — by the time a finding reaches that route it has already been flattened to a plain string (`ModuleLike.details: string[]` in `website/app/lib/issue-extractor.ts`) by the scan pipeline that persists/serializes results; the structured `check.details` object never survives that boundary. Wiring the website path is a materially bigger, separate change (extend the scan-result storage shape + `IssueInput` + issue-extractor, touching persistence consumed elsewhere) — left as an explicit follow-up, not silently declared done.
- [ ] **3B** One-Click Git Patching — pass the Diagnostic Bundle to Claude, generate a safe precise code modification, present as a clean git patch (`gate-test fix --apply`). The AI-fix engine and orchestrator already exist; the `fix --apply` CLI flag is new user-facing surface. Authorisation needed for the final "apply to user's repo" step.

#### System Tone & Personality Guidelines *(Apply immediately to all new error messages)*

> **Core Directive:** GateTest must never sound robotic, punitive, or superior. It must communicate like a helpful, grounded, and slightly witty peer.

**Anti-patterns (never use):**
- ❌ `ERROR: Process exited with code 1. Uncaught TypeError: Cannot read properties of undefined (reading 'map').`
- ❌ `Build Failed. Your code broke 14 tests.`

**GateTest formatting patterns (always use):**
- ✅ *"Caught a small slip-up on line 14 of `deploy-planner`. The app expected a list of files but hit an empty box instead. Here's a quick 2-line patch to make it robust!"*
- ✅ *"Looking good! Your workspace alias setup is running beautifully. 25/25 tests passed safely."*

Apply these guidelines to: module warning/error messages, CLI output strings, PR body templates, website scan-status copy.

#### Revenue & Privacy Enforcement *(Boss Rule — Craig must authorize)*

- **Usage-Based Scale:** Generous local-first tier for indie hackers, open-source maintainers, and students to build grassroots loyalty. Enterprise pricing scales on execution volume and infrastructure savings. **Pricing change = Boss Rule #3.**
- **Zero-Data Retention Policy:** Enterprise connections — code snippets passed to Claude via secure APIs must never be retained, stored, or used for model training. This removes the primary enterprise adoption barrier. **Implementing and marketing this is Boss Rule #9 (user data, public-facing comms).**

#### Phase 1B Dependency Authorization Tracker

| Dependency | Purpose | License | Bundle impact | Status |
| --- | --- | --- | --- | --- |
| `acorn` | AST parser for name-level export tracing in dead-code.js | MIT | ~100KB, zero runtime dep | **AUTHORIZED + INSTALLED 2026-06-23 (`^8.17.0`, commit 3df833c)** |

**Acorn authorized + Phase 1B shipped:** `parseExportsWithAcorn()` in `src/modules/dead-code-extractor.js` walks the AST to build the precise exported-name surface per workspace package entry point, with a regex extractor as the acorn-absent / parse-error fallback. `dead-code.js` consumes it via `buildPackageExportSurface()` / `populatePackageSurface()`, suppressing only the exports that pass through the entry point and flagging the rest.

---

### 2026-08-18 DEEP AUDIT — WHAT SHIPPED, WHAT IS QUEUED (READ THIS EVERY SESSION)

Craig 2026-08-18: *"remove all limitations developers have with pre-existing
tools … audit at the highest/deepest level along with the website … we don't
want false positives … what are the 20 biggest advancements."* Four parallel
audits ran (competitor complaints across ~60 sources, engine false-positive
measurement on 8 real repos, website/sync audit, engineering/security audit).
Full report: `docs/audits/2026-08-18-deep-audit.md`.

**Shipped the same day (commits b0b45c25 → 5df15098):**
- **The free funnel no longer depends on any git-host credential.** Public repos
  are read via one anonymous archive download (`website/app/lib/repo-snapshot.js`);
  `/api/scan/preview`, the playground stream and `/api/scan/run` proceed with
  no token. Verified live: KI #101's product half is CLOSED without the box key.
- **Every hosted scan path runs the real engine on the whole repo.**
  `website/app/lib/scan-engine-dispatch.ts` is the ONE place engine choice
  lives; `loadRepoFiles` reads up to 4,000 text files in one request; the
  worker scans the pushed SHA at the new `deterministic` tier (full engine,
  AI modules skipped). Before: 23 TS modules on 50 files, HEAD, quick tier.
- **Blocking false positives cut ~90% on real repos** (express 7→0, flask 20→3,
  petclinic 270→9, NodeGoat 358→41 with every planted vuln still caught) —
  seo/authBypass/visual/a11y/subprocess/unitTests/undefinedRef/security/
  python/ruby/claudeCompliance/links/envVars/deployScriptValidator/
  performance/deployReadiness, each with positive + negative controls.
- **Security:** SSRF guard + rate limits on /api/scan/url|nuclear|server;
  Slack fails closed; cron header bypass removed; recipe writes need
  `GATETEST_RECIPE_STORE_TOKEN` (client confidence delta ignored); server-fix
  Forensic branch admin-only; chat limiter module-scoped; webhook status
  passthrough; ssrf-guard blocks 100.64/10 (Tailscale), 198.18/15, 224/4, 240/4.
- **Website:** playground upsell mis-priced ($29→tier=quick) fixed; subscription
  success page; single scan trigger + honest progress + re-run on failure; MCP
  button pauses when email is unconfigured; hosted MCP manifest generated from
  the registry (was 120); 15 stale count claims; root canonical moved; OG images
  render; compare-page facts (SonarQube LOC pricing / IaC; no container images);
  "Nuclear"→"Forensic" in $399 deliverables; carried "120/120 green" replaced by
  a measured nightly self-scan; wp/web phantom Continuous cards removed.

**Shipped later the same day against the sore points (Craig: "nailing the
sore points matters the most"), commits 99c59379 + af22bc79:**
- **Finding registry** (`src/core/finding-registry.js`): one defect = one
  finding across modules (file:line:class dedupe, owning module keeps it),
  ranked blocking → severity → confidence → exploitable class → concrete
  location; runner emits `summary.findings`/`findingSummary`, console folds
  duplicates, PR comment opens with "What matters (5 of N, ranked)" + folded/
  held-back counts, per-module wall collapsed. NodeGoat: 9 eval reports → 3.
- **Reachability-gated dependency alerts** (`src/core/dependency-reachability.js`):
  only critical/high advisories in imported production dependencies block;
  installed-unused warn, dev-only info, reason stated. NodeGoat: 137 → 15
  blocking. Windows: npm audit's `2>/dev/null` made it "could not run" — fixed.
- how-it-works "How we keep it quiet" section states all of it (sync rule).

**Craig actions surfaced by the audit (Boss Rule / box-side):**
1. `GATETEST_PRIVATE_KEY` on the box is still the doc placeholder → GitHub App
   auth dead (statuses, PR comments, private repos). KI #100.
2. `CRON_SECRET` repo secret unset → the off-Vercel tick workflow 401s / the
   queue is only drained by the box's systemd timer. `gh secret set CRON_SECRET`
   with the box's value.
3. `RESEND_API_KEY` unset → MCP keys never email; the button now pauses itself.
4. `GATETEST_RECIPE_STORE_TOKEN` (new) → recipe writes are 503 until set on the box.
5. Legal/privacy pages still name Vercel as infrastructure/sub-processor
   (`legal/privacy/page.tsx:258,495-501`, `legal/terms/page.tsx:255,629,761`)
   — counsel/Craig copy.
6. Decide: URL-scan "Continuous" ($19/$49 cards removed from /wp,/web) — real
   tier or not? And "Full Scan = all 121 modules" vs the honest "every module
   that applies to a repository" (URL/WordPress modules need a live site).
7. Install Playwright on the box or /api/web/scan keeps reporting *our*
   missing browser as a customer finding (`explorer:playwright`).

**Queued (pre-authorised, ranked — see the report's Top-20 for the why):**
- ~~FP residue list~~ **SHIPPED 2026-08-25 (Craig: "end to end"), all with
  positive + negative controls in `tests/fp-residue-2026-08-18.test.js` (33
  tests):** docs_src/doc_src/docs-src are example-data paths in confidence.js
  (fastapi tutorial secrets stop blocking); python deadCode parses
  parenthesized multi-line + backslash-continuation imports and skips
  decorated defs (registered by their decorator, incl. multi-line decorator
  calls); flakyTests real-clock fires only when the clock reading is ASSERTED
  (inline or via a tracked variable) — reading the clock for a fixture id is
  not flakiness; errorSwallow callback-err-ignored now also matches classic
  `function (err, ...)` callbacks (the legacy Mongo/fs form the arrow-only
  regex missed) and scans the brace-balanced body instead of a 5-line window
  (err handled on line 6+ no longer false-fires); dependencies maven skips
  missing-`<version>` warnings under a `<parent>` POM or a
  `<dependencyManagement>` entry and no longer scans dependencyManagement
  blocks as resolutions (petclinic); compat:browserslist requires a web
  signal (browser framework/bundler dep, `browser` field, or index.html) —
  Go repos/CLIs/pure-Node servers exempt, with a positive control that a
  React app still warns; aiHallucination reads the repo's own
  tsconfig/jsconfig `compilerOptions.paths` (JSONC-tolerant, root + one
  level deep) so custom aliases aren't "hallucinated packages";
  bashSafety findings now carry `message` + repo-relative `file` + `line`
  (was: `fix` only with an absolute path → `message: null` downstream);
  ruby `system-interp` downgrades to warning (stays visible, stops blocking)
  when EVERY interpolation is a provable integer (`#{pid}` from `fork`,
  `$$`, `Process.pid`, `.to_i`, digit literal) via a new per-pattern
  `downgrade` hook in universal-checker — mixed integer+string interpolation
  stays a blocking error. NOT touched: gin trivy SARIF perms (audit marks it
  real — a true positive, not residue); fastapi innerHTML ×2 was already
  folded by the finding registry (verified + pinned with a regression test).
  duplicateCode shipped in the same pass: windows need ≥2 lines of actual
  logic (string/number collapsing had made any two data tables "identical
  code"), and overlapping window-offset groups coalesce so a long duplicated
  region is ONE finding instead of one per offset.
- Cross-module dedupe (eval ×3, innerHTML ×2, secrets ×4, open-redirect ×2,
  SQLi ×3) — a finding registry keyed by file:line:class.
- Per-rule precision telemetry surfaced in PR comments + `--noise`
  (competitor complaint #1); PR-comment budget (5 inline, ranked).
- Reachability-gated dependency alerts (competitor complaint #2).
- Auth for /api/status secrets listing; DB-backed rate limits; queue lease
  column + dead-letter; callback retry + `pending` status at enqueue; per-
  fetch timeouts; installation rebinding check on the GitHub callback.
- ~~AI fix verification~~ **SHIPPED 2026-08-25 (same end-to-end run as the
  FP residue):** (1) scanner gate is MANDATORY + FAIL-CLOSED — when the
  caller passes no baseline, `cross-fix-scanner-gate` now derives one from
  each fix's own `original` content and scans it (re-running every module,
  which subsumes "run the originating module on the fixed file"); a runTier
  crash now WITHHOLDS the unverified fixes instead of the old fail-open
  accept-all (deliberate contract flip, pinned in tests). Remaining
  refinement, deliberately advisory-not-blocking: asserting the ORIGINAL
  finding disappeared post-fix (module-detail matching is too fuzzy for a
  hard rollback — a wrong rollback blocks a paid customer, Forbidden #25).
  (2) TS syntax gate: `.ts/.tsx/.jsx/.mts/.cts` fixes are now parsed with
  the `typescript@^5` the website already ships (createSourceFile +
  parseDiagnostics — transpileModule is error-tolerant and passed unclosed
  JSX), lazy-required with pass-through fallback off-website. (3)
  prompt-injection guard on code-writing prompts: `buildSurgicalPrompt`
  wraps the code slice + issue text in `wrapUntrusted()` with an explicit
  never-follow-instructions-in-data preamble (bare require — crash loud,
  never silently unguarded). (4) path allow-list on overwrite targets:
  new `website/app/lib/fix-path-guard.js` runs after test-generation,
  right before commit — structural checks for scanned paths (no traversal/
  absolute/backslash/control chars), plus for MODEL-INVENTED paths no
  `.github/`, no dotfiles, extension allow-list. (5) CLI orchestrator now
  swaps each hypothesis INTO the source path before `node --test` and
  restores in a finally — previously all three hypotheses inherited the
  on-disk original's test result and the testOk ranking bit was noise;
  pinned by a control where only the correct hypothesis passes the tests
  (`opts._callClaude` test seam added).
- Language depth beyond JS/TS (Python second tier, Go/Java/Ruby regex-only —
  label honestly or build); `smart-suite-selector` sends non-JS diffs to
  JS-only modules.
- DX: `--json`/`--format`, `--fail-on`, distinct exit codes, SARIF
  fingerprints + rule help URLs, one VS Code extension, pre-commit recipe.
- Website: per-page canonical/titles on billing/checkout/scan/*, compare-page
  citations + as-of dates, single URL-scan flow, hero repo/URL toggle.

### FIX REVIEW ROOM — PR-ITERATION ROADMAP (researched + designed 2026-07-20, not built)

Craig's "20 steps ahead" ask: let developers review and iterate on a GateTest fix PR *through the website* instead of a one-shot "here's your PR" dead end — competitive research confirmed every rival (CodeRabbit, Greptile, Qodo Merge, Sourcery, Copilot) does PR iteration only as a git-host comment thread, never a dedicated web UI, so this is mechanically differentiated if built. Full design, confirmed existing capabilities (don't rebuild), confirmed gaps, and a phased plan (with an explicit Phase 0 prerequisite: reconciling the website's PR-creation client with the CLI's more feature-complete `HostBridge`) live in **[`docs/roadmap/fix-review-room.md`](roadmap/fix-review-room.md)**. Not scheduled — pick up when ready to commit multi-week build time.

---

### REMOTE MCP — UNIVERSAL DISTRIBUTION (approved by Craig 2026-07-07)

**Goal:** any Claude user — claude.ai web, Desktop app, mobile, Claude Code, Cursor,
Windsurf, corporate locked-down machines — can add GateTest in under 30 seconds.
The local stdio MCP (`npx @gatetest/mcp-server`) only reaches users who can run npm.

**Architecture:**
- Hosted MCP endpoint: `https://mcp.gatetest.io/mcp` (MCP Streamable HTTP transport)
- Host: the Jarvis server `<box-ip>` (Vultr) — Jarvis orchestrates on this box, so
  GateTest's MCP endpoint MUST be co-located there for Jarvis to control it. Do NOT move.
- Runtime: Bun + Hono (Vapron edge-runtime pattern). NOT Vercel — Vercel is a competitor.
- Code staged in this repo at `packages/mcp-remote/` until deployed to the box.
- Auth: `Authorization: Bearer gtmcp_xxx` → validated against `/api/mcp/validate` (1h cache).
- Remote-capable tools (proxy gatetest.io APIs): check_health, list_modules, get_badge,
  scan_url, scan_repo, explain_finding, fix_issue, get_production_errors, get_report.
- Local-only forever (honest limitation): scan_local, run_tests, stream_logs, query_db,
  http_request — they need the user's filesystem/processes.

**DNS (Craig action):** Cloudflare A record `mcp` → `<box-ip>`, DNS-only first
(box terminates TLS via Caddy/Let's Encrypt), optionally proxied later.

**Registry:** `packages/mcp-server/server.json` carries both transports (stdio npm +
remote HTTP) → submit to Anthropic's MCP registry for one-click install.

Full detail: `~/.claude/plans/can-i-please-have-calm-lightning.md` (session plan, 2026-07-07).

### Known Issues closed or resolved as of 2026-10-27

54 rows, verbatim; the 35 still open stayed in `docs/ROADMAP.md`. **Retired, not resolved:** KI 39 (the BYOK and $29/mo MCP gate, listed as "Craig decision", asked 2026-07-10) had no live question left: `GATED_TOOLS` in `bin/gatetest-mcp.mjs` is `new Set([])` (checked 2026-10-27), so no local tool is gated and there is nothing for a BYOK user to bypass, and CLAUDE.md records the question closed on 2026-07-23 (the local server became free and the $29/mo tier sells the hosted endpoint).

| # | Issue | Severity | Status |
|---|-------|----------|--------|
| 3 | ~~Stripe test keys not yet swapped in~~ — **stale, closed 2026-07-27.** `GET gatetest.ai/api/status` reports `stripe.mode: "live"` with `STRIPE_SECRET_KEY` + `NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY` both set and no warning. Live keys are in place; the KI was never re-checked after the swap. | — | RESOLVED — verified live. |
| 5 | **Vapron (Crontech) protection — RESOLVED, description was stale.** Verified 2026-07-20: Vapron (`ccantynz-alt/Vapron`) already has a fully bespoke `.gatetest.json` + `gatetest-gate.yml` (SHA-pinned Actions, more hardened than our generic template — that improvement was back-ported into `integrations/github-actions/gatetest-gate.yml` the same day). Nothing was "missing" — the repo was never re-checked after the bespoke integration was built, so this KI never got closed. See CLAUDE.md → PROTECTED PLATFORMS for the full writeup. | — | RESOLVED — already integrated, just undocumented. |
| 6 | **Gluecron.com protection — RESOLVED, description was stale.** Verified 2026-07-20: the generic clone-based CI gate is deliberately disabled (Craig, 2026-04-30) because it kept failing against a private dev repo; the real, live integration is a direct API webhook (`src/hooks/post-receive.ts` → `POST /api/hooks/gatetest`, HMAC/bearer-authed, own `gate_runs` table + notifications + audit log — spec in that repo's `GATETEST_HOOK.md`). Nothing was "missing" — same root cause as KI #5. | — | RESOLVED — already integrated via a different (better-suited) mechanism. |
| 7 | **MCP/GitHub scope claim — RESOLVED, description was stale.** Verified 2026-07-20: the authenticated `gh` CLI (account `ccantynz-alt`, `repo` + `read:org` scopes) already has admin-level push access to `crclabs-hq/GateTest`, `ccantynz-alt/Gluecron.com`, AND `ccantynz-alt/Vapron` — confirmed via `gh api .../permissions` on all three. There was never a scope restriction blocking cross-repo work; whatever prompted this KI's original wording didn't hold up under a direct check. | — | RESOLVED. |
| 23 | **PR comments are not idempotent** — **RESOLVED, description was stale.** Pre-launch audit 2026-07-16 found `website/app/lib/github-callback.js` already implements exactly the fix this KI asked for: `postPrComment()` lists existing PR comments, finds a prior GateTest comment via a hidden HTML marker, and PATCHes it in place instead of stacking a new one on every push (falls back to POST on first run or on a failed lookup). 18 passing tests in `tests/github-callback.test.js` / `tests/github-hardening.test.js` cover the idempotency path and the pagination walk (capped at 10 pages). The `/api/webhook/route.ts:438` line this KI originally pointed at no longer exists — that file is now 99 lines and delegates to `github-events.js` → `github-callback.js`. | — | RESOLVED (already shipped, roadmap just hadn't caught up). |
| 24 | **GitHub file-tree fetch is unbounded** — **FULLY RESOLVED 2026-07-16.** Pre-launch audit found `fetchTreeWithMetadata()` already detected GitHub's `truncated: true` flag and warned instead of silently reading a partial tree as complete (plus a `TREE_SIZE_WARN_THRESHOLD` warning for large-but-not-truncated repos). The remaining gap — the "ideally... per-directory traversal" fallback the code's own comment flagged as future work — is now built: `website/app/lib/github-tree-walker.js` (`walkGithubTree`) walks the GitHub Contents API directory-by-directory (which never truncates a single directory, unlike the recursive endpoint's ~100k-entry cap), with BOUNDED concurrency (8 parallel) and TWO independent budgets — call count (3000) and wall-clock time (25s) — so a truly enormous monorepo can't hang a serverless function or exhaust the rate limit. Wired into `fetchTreeWithMetadata`: on `truncated: true`, falls back to the walker and reports honestly whether it recovered the FULL tree or itself hit a budget (in which case the warning says so explicitly — the fallback never claims completeness on a partial result either). Built as a plain testable `.js` file (not `.ts`) specifically so it could get real behavioral tests with an injectable `fetchImpl` — `gluecron-client.ts` itself can only be tested via source-text regex assertions (see that test file's own comment on why), which isn't enough coverage for recursion/concurrency/budget logic. 9 new behavioral tests (traversal, symlink/submodule skip, non-directory response, 404 handling, call-budget cutoff, time-budget cutoff, rate-limit abort, never-false-positive-complete) + 1 new source-text contract test confirming the wiring. Full fast suite 6331/6333 (1 skipped, 1 pre-existing unrelated Windows-only flake per KI #42), heavy suite 305/305, `tsc --noEmit` clean, website builds clean. | — | RESOLVED — graceful-degradation warning AND the per-directory fallback both shipped and tested. |
| 25 | **Rate-limit wait cap** — **FIXED 2026-07-16.** `github-bridge.js`'s `respectRateLimit()` had exactly the described bug: `waitMs > 0 && waitMs < 120000` meant any reset 2+ minutes out silently skipped the wait entirely, so the caller proceeded with almost no quota left and hammered 429s (confirmed still present as of this audit, not stale). Fixed: added `RATE_LIMIT_MAX_WAIT_MS` (15 min) — waits inline (with a console heads-up) for resets up to that ceiling, and past it throws a clear, actionable error with the actual reset time instead of silently hammering. Only used by the CLI/GitHub-Action path (`bin/gatetest.js`, `src/index.js`) — never by website serverless routes, confirmed by grep — so a bounded inline wait has no Vercel-timeout risk. 4 new regression tests in `tests/github-bridge.test.js`, including one proving the old skip-the-wait-and-hammer bug is gone. | — | RESOLVED. |
| 42 | **`ai-guardrails` tests flake on local Windows only** — all 30 subtests always pass, but the file intermittently (~1-in-4) trips `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)` in `src\win\async.c` when `--test-force-exit` calls `process.exit()` while undici's global fetch pool is mid-teardown. **CI is unaffected** — it runs `ubuntu-latest` and this assertion is Windows-only. Mitigated 2026-07-14 by adding `Connection: close` to `src/modules/ai-guardrails/probe.js` (one-shot probes gain nothing from pooling), which reduces but doesn't eliminate it; a full fix needs undici's global dispatcher closed in teardown, but undici is Node-internal and not requireable. **ROOT-CAUSED AND FIXED 2026-07-26.** Two corrections to the diagnosis above: (a) the real rate on this machine was **7-in-12 failing, not ~1-in-4** — it was substantially worse than recorded; (b) **the hypothesised fix does not work.** Closing undici's global dispatcher via `globalThis[Symbol.for('undici.globalDispatcher.1')].close()` in an `after()` hook was implemented and measured at **9/12 failing — no better than baseline**, because `close()` *initiates* socket teardown immediately before force-exit rather than preventing it. Do not retry that approach. The actual trigger is the **unreachable-endpoint test** (`http://127.0.0.1:1/`), which fires every jailbreak scenario at a connection-refused port: the probe promises reject the moment the connect fails, but each failed TCP connect leaves a socket handle libuv is still closing when `--test-force-exit` calls `process.exit()`. Fixed by awaiting a non-unref'd `settleOpenHandles(150)` at the end of that one test so the handles finish closing before the runner exits. **Measured: 5/12 clean before → 32/32 clean after** (12-run and 20-run batches). | — | RESOLVED — root cause found, negative result on the dispatcher-close approach recorded so it isn't retried. |
| 41 | **Nothing scheduled the ticks — FIXED 2026-08-05.** Quality bar #12 requires a scheduler on `/api/scan/worker/tick` (~2 min) and `/api/watches/tick` (~5 min). There was no cron entry and no systemd timer on the box; the intended driver (`cron-ticks` GitHub Actions) needs a `CRON_SECRET` **repo secret** that is unset, while the box has had `CRON_SECRET` in `website/.env.local` all along. Now driven by version-controlled systemd timers (`scripts/deploy/systemd/`, commit `39f4e3e1`) on the machine that owns the queue — hanging a critical user flow off GitHub Actions is Forbidden #3 in spirit. `tick.sh` deliberately exits non-zero on `{"ok":false}` under HTTP 200, the exact shape that hid KI #98. Verified: timers active, firing on schedule, ticks green. | — | RESOLVED — timers installed, enabled, and observed firing. |
| 31 | **Scan-speed reality vs claims (claims audit 2026-06-09)** — **RE-VALIDATED WITH REAL DATA 2026-07-16, see `docs/BENCHMARKS.md`.** Ran `scripts/benchmark-scan.js` against a synthetic 36-file repo representative of a typical customer's size: quick suite 1.1-1.3s, full suite 2.6-3.1s — comfortably inside Bible Quality Bar #9 ("Quick <15s, Full <60s"). Separately re-measured this repo's own self-scan quick suite at 29.4-30.8s (down from 228s on 2026-07-15, itself down from a 363s regression before commit `4efe693`'s ESLint fix) — the swing is explained by ESLint cache state (warm vs cold `.eslintcache`), not a further engine bug. **Conclusion: the original 34-52s baseline holds on repos of the size most customers actually have. This repo's own multi-thousand-file monorepo was never a representative benchmark target and self-scan timing should be tracked separately from the public per-scan-size claims** — the two were being conflated in this Known Issue's prior entries. Quality Bar #9 stands as written; no further action needed on the claim itself. | — | RESOLVED — real benchmark evidence backs the public Quick/Full targets on representative repo sizes. |
| 43 | **Self-scan 2026-07-15/16 found modules flagging their own test fixtures as real findings.** First 3 (`tls-security`, `cookie-security`, `cross-file-taint`) fixed 2026-07-15 (commit `4efe693`) with `BaseModule#_isInsideStringLiteral` + shared regex-literal-aware `_stripJsStrings`. **`redos` and `cronExpression` fixed 2026-07-16**: both harvest regexes matched fixture text like `write(tmp, 'src/a.ts', 'cron.schedule("60 0 * * *", run);')` because they didn't check whether the match sat nested inside an outer string literal in the scanned line. Applied the same `_isInsideStringLiteral` guard at every extraction point (`redos.js`: regex-literal extraction, `RegExp()`/`new RegExp()` ctor match, taint-source ctor match; `cron-expression.js`: the JS/Python/Spring harvest-regex loop). Verified against this repo: `redos` warnings 22→11 (remaining 11 are real hits in `website/app/lib/*`), `cronExpression` warnings 13→1 (remaining 1 is the real every-minute cron in `vercel.json`). 6 new regression tests (3 per module: nested-in-string is silent, same pattern unquoted still fires). `asyncIteration` checked and found already clean — its 4 warnings are real `.map(async...)` hits in website code, no fixture noise. Full fast suite 6302/6305 (2 pre-existing unrelated Windows-only flakes, KI #42), heavy suite 305/305, website build clean, all ~120 modules load. **Broader audit run 2026-07-16**: tallied every module's warning count on this repo's quick suite; `promptSafety` was the clearest remaining match (14 of 21 warnings pointed at its own `tests/prompt-safety.test.js`) — same root cause (`write(tmp, 'src/a.js', 'const key = process.env.NEXT_PUBLIC_X_KEY;')`-shaped fixtures), fixed the same way (`_isInsideStringLiteral` guard on all 4 detection sites: public-api-key, deprecated-model, no-max-tokens, prompt-injection). 21→0 warnings on this repo, 5 new regression tests, all 33 existing + new tests green. **`webHeaders` investigated and explicitly NOT fixed the same way** — its CSP/CORS values are legitimately string literals in real code (`value: "default-src 'self'; ...'unsafe-eval'"` is normal, correct source), so "is the match inside a string" isn't a valid self-reference signal there like it is for redos/cronExpression/promptSafety (whose flagged patterns — regex literals, bare env-var names — are never normally quoted in real code). Attempted the same fix, broke 4 passing tests (real detections got suppressed), reverted immediately. Fixing `webHeaders`'s self-flagging needs depth-aware string-nesting detection (distinguish "one real string level" from "a fixture string wrapping another string"), not the flat presence check used elsewhere — left as a separate, harder follow-up. `secrets`/`secretRotation` also checked and found to be a different, lower-priority shape (findings scattered across many *different* test files' own literal fixture passwords, e.g. `const password = 'super-secret-admin-pw'` written directly as test setup — not nested-string false positives, already correctly downgraded to warning severity for test paths; working as designed). **`webHeaders` RESOLVED 2026-07-20** — the depth-aware-string-nesting approach this KI called for turned out to be unnecessary: the module already had a path-based `isTest` boolean (used only to downgrade 2 of 8 rule severities), and unlike the content-based `_isInsideStringLiteral` check that broke things before, `isTest` doesn't care whether a fixture is represented via escaped-quote nesting (`tests/web-headers.test.js`) or a template literal (`tests/runtime.test.js`) — both shapes live under a path `isTest` already correctly recognizes. Extended it from "downgrade severity" to "skip the file entirely" (`src/modules/web-headers.js` — one early-return added right after computing `isTest`). Verified safe: every existing fixture target in `tests/web-headers.test.js` writes to `os.tmpdir()`, which never matches the `isTest` path regex, so none of the 14 existing tests needed to change. Self-scan warnings 19→8; the remaining 8 are real (6 genuine `vercel.json` header gaps + 2 legitimate `csp-unsafe-inline` hits inside GateTest's own CSP-suggestion generator code, which does default to `'unsafe-inline'` in its recommended value — a separate, real, un-filed finding worth a look but not a false positive). 2 new regression tests (fixture pattern silent inside `tests/`, same pattern still fires outside `tests/`). | — | RESOLVED — `webHeaders` self-flagging fixed via the existing path-based signal, no new heuristic needed. `secrets`/`secretRotation` remain a different, lower-priority, already-correctly-handled shape. |
| 36 | **RESOLVED — gatetest.ai is no longer stale.** Was: served a stale build off Server 161 (<box-ip>) after hosting moved off Vercel 2026-07-09, `/api/status`/`/api/mcp`/`/icon.png` all confirmed 404 at the time. **Confirmed live-fixed during the 2026-07-20 security audit**: `/api/status` now returns 200 with a fresh `generated_at` timestamp matching the day of the check, `/api/mcp` returns 405 (route exists, method not allowed on GET — expected), `/icon.png` returns 200, and the served security headers (HSTS/CSP/X-Frame-Options/etc.) match `next.config.ts` exactly. This class of deploy-pipeline drift (repo state vs. what's actually live) is exactly why an occasional live spot-check is worth doing rather than assuming from the repo alone. | — | RESOLVED — confirmed live 2026-07-20, no further action. |
| 40 | **Full-suite scan hangs indefinitely on the Gluecron.com repo** (found 2026-07-12). **ROOT CAUSE FOUND AND FIXED 2026-07-16.** Runner-level per-module timeout shipped first (2026-07-16, `src/core/runner.js` `_runModule` races every module against a wall-clock timeout — 2 min default, 10 min for `mutation`/`e2e`/`visual`/`visualRegression`/`chaos`), but re-running the actual repro (shallow-cloned `ccantynz-alt/Gluecron.com`, full 88-module suite) proved the timeout alone did NOT save it: the scan still hung. Bisected module-by-module, then file-by-file: `codeQuality` hung on a single 257KB TSX file (`src/routes/pulls.tsx`) alone, confirmed via an isolated 60s shell timeout. Traced to `_neutraliseContent()`'s regex-vs-division heuristic calling `out.trim()` / `out.replace(/\s+$/, "")` on the **entire accumulated output string** every time it saw a `/` in code state — TSX/JSX files are dense with `/` (every `<Foo />` and `</Foo>` is one), turning an intended O(n) file scan into O(n²). **This is a synchronous CPU-bound hang, not an async wait — it blocks Node's single-threaded event loop, so the runner-level `Promise.race` timeout literally cannot rescue it** (the timer callback never gets a turn until the blocking loop returns). The runner-level timeout is real defense-in-depth for genuine async hangs (stuck subprocess, network wait) but this specific bug needed a source fix. Fixed in `src/modules/code-quality.js`: bounded the lookback to `out.slice(-24)` (same fix applied to both `_neutraliseContent` and the legacy `_stripContextFromLine`) — turns the whole traversal back into true O(n). **Verified end-to-end**: the exact file that hung for 9.5+ minutes (killed by an external timeout, never finished) now neutralises in 81ms; the whole `codeQuality` module across all 1,040 files in the real repo now takes 1.2s (was: never finished); the full 88-module suite across the whole repo now completes in **34.7 seconds** (was: hung indefinitely, previously killed after 45-50 min with no report). 7 new regression tests including one reproducing the exact JSX-dense shape that hung, asserting sub-5s completion where the bug took 60s+. | — | RESOLVED — root cause found, fixed, and verified against the real repo end-to-end. |
| 47 | **Multi-Agent Consensus (Claude + GPT-4o cross-check) — WIRED 2026-07-20.** Was authorized by Craig 2026-06-02 and fully built (`website/app/lib/openai-client.ts` + `multi-agent-consensus.ts`, 16 tests) but sat as dead code — nothing imported it. Now wired into `/api/scan/fix/route.ts`'s whole-file fallback path (not the surgical/line-numbered path — deliberate scope limit, see the comment above `askClaudeConsensus()`): request body accepts `consensus: true`, gated to Forensic tier + `OPENAI_API_KEY` configured via `resolveConsensusGate()` (`website/app/lib/consensus-gate.js`, new pure/testable extraction). On agreement the merged fix ships; on disagreement/no-parse the file is skipped (existing "no changes produced" path) rather than auto-applying a disputed fix, per the library's own design intent. Response carries a new `consensus: { enabled, filesRun, reports }` field (or `{ skipped, reason }`), following the same convention as `pairReview`/`confidence`/`architecture`/`cisoReport`. Anthropic-side spend rides the existing per-request budget tracker automatically; OpenAI-side spend is bounded by the call's `maxTokens` cap only (matching the original design's stated safety boundary), not integrated into that Anthropic-specific tracker. 6 new tests (`tests/consensus-gate.test.js`) plus the pre-existing 16 in `tests/multi-agent-consensus.test.js`; `tsc --noEmit` clean, website build clean. | — | RESOLVED — live behind the `consensus:true` opt-in on Forensic tier. |
| 48 | **`ai-hallucination` was flagging 1047 of 1099 self-scan checks (95%) as "possible hallucinated import" — found during a fresh full-suite warning tally 2026-07-20, same pattern-class as KI #43 but never previously audited.** Root cause: `BUILT_IN_MODULES` only listed bare Node builtin names (`fs`, `path`, `test`, ...) — any `node:`-prefixed import (`node:fs`, `node:test` — the modern, increasingly standard style, used throughout this very repo's own test suite) fell through to "unknown package." Accounted for 890 of 1037 unknown-pkg findings (86%) on this repo alone. Fixed in `src/modules/ai-hallucination.js`: added `stripNodePrefix()` before the builtin-set lookup, plus filled in genuinely missing builtins (`test`, `test/reporters`, `sqlite`, `sea`, `assert/strict`, `dns/promises`, `readline/promises`, `inspector/promises`). Also added `@lib/` to `PATH_ALIAS_PREFIXES` (this repo's own tsconfig alias, used extensively, was never recognized) and `vscode` to the built-in/virtual set (VS Code's extension-host-injected module, not an npm dependency). Self-scan: 1047 → 140 warnings. 4 new regression tests in `tests/new-modules.test.js`. **Two smaller gaps found but deliberately NOT fixed this session** (documented here instead of rushed, per the KI #43 lesson about being careful with self-reference heuristics): (1) ~100 of the remaining 140 are real packages (`playwright`, `express`, `openai`, `helmet`, ...) imported by files under `benchmarks/bench-target/` or similar nested fixtures that have their OWN `package.json` — the module only walks UP from `projectRoot` looking for a package.json, never DOWN into subdirectories, so a monorepo/fixture's own nested dependency manifest is invisible to it. Fixing this properly means per-file nearest-package.json resolution (with caching, to avoid O(n²) on large monorepos) — a real, separate, more invasive change. (2) A handful (~5) of the remaining findings are pure artifacts (`*.node`, `${importPath}`, `depName`) — `native-bundler-guard.js`, `syntax.js`, `dependency-upgrade-patcher.js`, and `regression-test-generator.js` all contain regex/template-string logic that itself resembles an import statement, which the harvester's dumb regex matches as if it were real code — the same self-referential-source pattern KI #43 fixed for other modules, just low-volume here (0.5% of the original count) so not worth rushing in the same session as the bigger fix. **BOTH REMAINING GAPS CLOSED 2026-07-30 — and this row's DIAGNOSIS OF GAP (1) WAS WRONG, which is the more useful finding.** Measured start: 136 warnings / 107 unknown-pkg. **Gap (1), nested manifests, FIXED as specified:** dependency resolution walked only UP from projectRoot, so a package.json BELOW it was invisible. Added per-directory nearest-manifest resolution, memoised, with directories lacking a manifest SHARING the parent's Set rather than copying it (that allocation cost is what made this look "more invasive"). Ancestors are UNIONED not shadowed, because npm/pnpm hoist and a workspace package legitimately resolves root deps — shadowing would trade one false-positive class for another. Effect: 136 -> 115. **But this row predicted ~100 of the remaining findings were nested fixtures under `benchmarks/bench-target/`, and measurement says otherwise:** the real distribution was 30 from `tests/security-policy-applier.test.js`, 17 from `tests/prompt-safety.test.js`, 17 from `src/modules`, 11 from `website/app`, and almost none from bench-target. So the nested-manifest theory accounted for only the 21 it removed. **The actual dominant cause — gap (3), previously unrecorded:** the import harvester scanned raw text with no string or comment guard, so package names inside FIXTURE STRINGS were harvested as imports. A module that tests framework detection must contain sample code as data, e.g. `assert.equal(detectFramework("const express = require('express');"), 'express')`. The tell was two of the top "packages" being `${importPath}` and `*.node`, neither of which can occur in a real specifier. `ai-hallucination` used `_isInsideStringLiteral` ZERO times — it was one of the unguarded modules KI #77 listed. Now guarded by COLUMN (a genuine `import x from 'pkg'` matches at line start, so its quoted specifier is never mistaken for string enclosure) plus `_isCommentLine`. **Combined: 136 -> 31 unknown-pkg (77% reduction), and the 31 that remain are TRUE positives** — `playwright` (14) and `@babel/parser` are genuinely absent from the respective package.json files. **No false negatives introduced, verified rather than assumed:** the module's own `totally-made-up-package-abc` fixture still fires, the existing 64 regression tests still pass, and 8 new tests in `tests/ai-hallucination-resolution.test.js` pair every suppression with a POSITIVE CONTROL asserting a genuinely fake package is still caught (plus a sibling-package case proving resolution walks up, never sideways). | MEDIUM | RESOLVED — nested-manifest + fixture-string guards shipped; 136 -> 31 unknown-pkg, remainder are true positives. |
| 49 | **`envIntegrity` was flagging 123 of 123 checks (100%) as trailing whitespace — a systemic bug, not self-scan noise, that would hit any CRLF-encoded `.env` file (the Windows default, and common regardless of OS via `core.autocrlf`).** Root cause: `env-integrity.js` split file content on bare `\n`; a CRLF-encoded file left a trailing `\r` on every line, and the trailing-whitespace regex correctly-but-wrongly matched that `\r` as real trailing whitespace on every single value. Confirmed `.env.example` in this repo is 100% CRLF (225/225 lines). Fixed: split on `\r?\n` instead. Self-scan: 123 → 0 warnings. Found and fixed the identical bug in `lint.js`'s markdown trailing-whitespace check (`_lintMarkdown`) while auditing for the same pattern elsewhere — lower severity (info, not warning) and not currently visible in this repo's self-scan (no CRLF markdown files here), but the same latent landmine for any customer's CRLF markdown. 4 new regression tests (2 per module: CRLF alone is silent, genuine trailing whitespace on a CRLF file is still caught). Checked ~74 other modules that split on bare `\n` for a combined trailing-whitespace-style check via grep — only these two matched the vulnerable pattern (most just regex-search line content, which doesn't care about a stray `\r`); `shell.js`'s similar-looking `/\s+$/` usage is a sanitization strip, not a detection rule, so it wasn't at risk. | — | RESOLVED. |
| 50 | **`compatibility` was flagging 237 of 240 checks (99%) — the module's "RegExp v flag" detector accounted for 202 of them (85%).** The detection regex (`/\/[^/]+\/[gimsuy]*v/g`) had no word-boundary after the `v`, so it matched ANY two-slash path segment immediately followed by a word starting with `v` — `./lib/validators`, `./api/version`, `./components/value` — none of which are regex literals at all. Fixed in `src/modules/compatibility.js`: added `\b` after the `v`. 3 new regression tests in `tests/compatibility.test.js` (two false-positive-path cases, one control case proving a genuine `/pattern/v` regex literal is still caught). Self-scan: 237 → 40. Same audit pass as KI #48/#49 — checked (during the fresh full-suite tally 2026-07-20) but didn't dig further into `errorSwallow` (335/337 — confirmed this is the module working as documented-intent, not a bug: it deliberately flags comment-only catches, not just truly empty ones) or `flakyTests`'s real-clock rule (197/199 real-clock+real-timer — sampled several hits and found a genuine mix of real flakiness risk and benign fixture/ID construction, not a clean false-positive pattern like the other three; a correct fix needs a more careful heuristic than the others did, left for a dedicated follow-up rather than risk another near-miss like the one caught mid-session on webHeaders). | — | RESOLVED (RegExp v flag). `errorSwallow`/`flakyTests` investigated and NOT bugs in the same sense — noted for future, more careful follow-up if picked up. |
| 51 | **`deadCode` flags 234 of 475 self-scan checks (49%) as `unused-export`, but — unlike KI #48/#49/#50 — this is a genuine mix, not one dominant bug.** Confirmed at least one real, narrow sub-bug: `bin/gatetest-sweep.js`'s exports (`parseArgs`, `selectSteps`, `buildJson`, `renderStepLine`, `renderSummary`) are flagged unused, but they ARE used — by `tests/heavy/sweep-cli.test.js` (`require('../../bin/gatetest-sweep')`). `dead-code.js`'s `ENTRYPOINT_DIRS` correctly includes `'tests/'` (so a file's OWN exports there don't need external use), but the separate usage-tracking pass that looks for who IMPORTS a given export apparently doesn't walk into `tests/heavy/` — same shape of bug as `tests/heavy/*.test.js` files simply not being part of whatever file set the indexer (`dead-code-index.js`/`dead-code-extractor.js`) scans for consumers. Only 6 distinct `bin/*.js` files carry this specific pattern though (not the bulk of 234) — the rest of the findings are spread across many other locations and weren't individually verified as false positives vs. genuinely dead code. NOT fixed this session — the usage-tracking logic lives across two additional files (`dead-code-index.js`, `dead-code-extractor.js`) not yet read closely, and a rushed fix here risks the same near-miss pattern already caught once this session (webHeaders). **MEASURED 2026-07-30 — NOT A MODULE DEFECT. Closing with no code change.** This row calls a ~49% finding rate "noise", which assumes the findings are wrong. They are not. Current actual count is **188** (145 `unused-export` + 43 `orphan-file`), not the 234 recorded — and 152 of the 188 are in `website/app`. **Two hypotheses tested and both rejected:** (1) *Next.js framework-convention exports* (`default`, `metadata`, `generateStaticParams`, route `GET`/`POST` handlers) being flagged because the framework consumes them without importing — measured: **0 of 152**, so that entire theory was wrong. (2) *an automated precision check* suggested 15% were imported elsewhere — that figure was an artefact of my own regex (`import[^;]*SYM[^;]*from` spans a multi-line import block), and every case I then verified BY HAND was a true positive. **Verified true positives:** `useToast`, `ToastProvider`, `AdminButton`, `ScanRecord` each appear only in their own defining file and are imported nowhere; `website/app/lib/scan-modules/infra.ts` exports ~20 scanner functions and the sibling `index.ts` never references `infra` at all; `bin/gatetest-promote.js`, `scripts/mine-mutations.js` and `editors/vscode/lib/map-findings.js` are not imported by anything in the repo, so their `main` / `walk` / `parseArgs` / `toVscodeSeverity` exports really are unconsumed. **So deadCode is working, and the count is a fact about this codebase rather than about the module.** Deliberately NOT touched: quieting an accurate detector is the one change that would make it useless, and it is the failure mode every other false-positive fix this session was careful to avoid (each paired with a positive control). **The real finding, worth its own attention:** ~145 genuinely unused exports concentrated in `website/app` — the same built-but-never-wired pattern KI #84 records for `try-fix.js` (5-layer orchestrator, zero production callers) and KI #74 for the shipped-rules loader. That is a codebase-cleanup question for Craig, not a scanner-tuning one. | LOW | RESOLVED — not a defect. Precision verified by hand; findings are true positives. Reframed as a real dead-code backlog in website/app (~145 unused exports), which is a cleanup decision, not module tuning. |
| 52 | **`src/modules/links.js` fetches its own module config (`config.getModuleConfig('links')`) but reads none of it — `checkExternal`, `checkInternal`, `timeout`, `retries`, `concurrency`, `excludePatterns` (all defined with real defaults in `src/core/config.js`) are dead schema.** Found 2026-07-20 while clearing a root ESLint `no-unused-vars` finding on the discarded `linksConfig` local. The module is 100% static-analysis today (regex-parses href/src/to/markdown-link patterns, resolves internal file references against disk) — there is no HTTP layer at all, so `checkExternal`/`checkInternal`/`timeout`/`retries`/`concurrency` describe a live external-link-checking feature (with retry + concurrency-pool semantics) that was apparently planned but never built. `excludePatterns` is the one field a static-only implementation could plausibly use today, but its matching semantics (glob? regex? substring?) aren't specified anywhere else in the codebase, so guessing at them risked shipping the wrong behavior. Deliberately NOT built this session — implementing real network link-checking is a separate, substantial feature (network calls, retry/backoff, a concurrency pool, new tests), not a fix that belongs inside an ESLint-config PR; a half-fix (e.g. wiring only `excludePatterns`) would itself be the kind of half-finished implementation the Bible warns against. **RESOLVED 2026-09-05 — the second option, decided by the Doctrine rather than deferred:** a config key nothing reads is the "reports success while doing nothing" shape (§1) applied to configuration — a customer who sets `links.checkExternal: true` believes external links are checked and they are not. `checkExternal`, `checkInternal`, `timeout`, `retries` and `concurrency` are gone from the `links` defaults (a customer who still sets one now gets the unknown-key warning that names it), and `excludePatterns` is wired: link targets matched with the one glob grammar (`src/core/scan-paths.js` `compilePatterns`, the same `*` / `**` / bare-prefix rules as `.gatetest.json` `paths`) are skipped before classification. Control pair in `tests/links.test.js`, plus a tripwire that every key under the `links` defaults is read by `src/modules/links.js` — the next dead key fails the suite. Live external-link checking, if ever wanted, is a new feature with its own keys, not a resurrection of these. | MEDIUM | RESOLVED — schema shrunk to what runs, `excludePatterns` implemented, dead-key tripwire added. |
| 55 | **HIGH — mutation/chaos testing was actually running on the paid website Full/Forensic scans, contradicting the Bible's explicit "GitHub Action only" honesty commitment.** Found 2026-07-20 (same audit as KI #54). `CLAUDE.md`'s pricing section states plainly that mutation testing and chaos/fuzz pass "are NOT part of the website-only flow... they ship via the GitHub Action... because they need a CI runner." But `suites.full`/`suites.nuclear` in `src/core/config.js` still list `'mutation'` (and `nuclear` also lists `'chaos'`), and `website/app/lib/cli-engine-runner.js` — which runs the real CLI engine for Full/Scan+Fix/Forensic website scans — passed the suite straight through to `runSuite()` with no filtering. Since the `/tmp` workspace this runs in never gets `npm install`'d, `mutation.js`'s baseline `npm test` step would fail before doing anything useful, meaning a paying Full/Forensic customer likely saw a confusing, factually-wrong "tests must pass before mutation testing can run" failure finding rather than the feature being cleanly absent (not confirmed via a live paid scan, inferred from the code path — the mechanism is unambiguous either way). **Fixed**: `cli-engine-runner.js` now calls `runSuite(suite, { skipModules: ['mutation', 'chaos'] })` — reusing the engine's existing `skipModules` option (`src/index.js`), the exact mechanism CI's own `gatetest-full` job already uses (`--skip-module mutation`) for a related reason. One-line fix, no new mechanism. 1 new source-text regression test. | HIGH | RESOLVED. |
| 56 | **MCP `scan_repo` tool contradicted its own documentation — description and quick-start prompt said "free, no account needed," but `GATED_TOOLS` in `bin/gatetest-mcp.mjs` charged $29/mo for it.** Found 2026-07-20. The adjacent code comment (`// Free: check_health, list_modules, get_badge, scan_url, scan_repo, ...`) already correctly listed it as free — only the `GATED_TOOLS` set itself was wrong. Doubly confirmed as the right call: the underlying endpoint `scan_repo` proxies (`/api/playground/scan`) is itself already free/unauthenticated, so removing the paywall doesn't open any new free-compute surface — it just stops the MCP wrapper from paywalling something already open. The parallel "remote MCP" implementation (`website/app/lib/mcp-remote-core.cjs`, used by `packages/mcp-remote/`) already had `scan_repo` correctly in `FREE_TOOLS` — only the packaged stdio server (`bin/gatetest-mcp.mjs`) had the bug. **Fixed**: removed `'scan_repo'` from `GATED_TOOLS`. Updated CLAUDE.md's MCP free-tools list to include it. 2 new/updated tests. | — | RESOLVED. |
| 59 | **Next.js is behind on security patches, including a real SSRF advisory in the framework itself** (`GHSA-c4j6-fc7j-m34r` — "Next.js vulnerable to server-side request forgery in applications using WebSocket upgrades") plus a middleware/proxy-bypass chain and a high-severity DoS. Found during the 2026-07-20 security audit's `npm audit` pass on `website/` (9 vulnerabilities: 1 low, 7 moderate, 1 high). Current pinned version is `next@16.2.4` (`website/package.json`); `npm audit fix --force` reports the fix needs `next@16.2.10`+, "outside the stated dependency range." Deliberately NOT bundled into the same session as the SSRF fixes in KI #57 — a framework version bump is a bigger, riskier change needing its own regression pass, not something to rush alongside payment-flow and route-level SSRF fixes. Root `npm audit` separately found 2 vulnerabilities (1 moderate, 1 high) in transitive deps (`hono`, `qs`) — lower priority, `npm audit fix` (no `--force`) should clear those without a major bump. **RESOLVED 2026-08-21 — Craig scheduled the dedicated session this row asked for.** Two things had drifted since the 2026-07-20 audit: next was already at 16.2.10 (the version the SSRF advisory needed — bumped by an intervening session without closing this KI), but npm audit had grown to 14 vulnerabilities in `website/` (7 high: brace-expansion DoS ×3, postcss path traversal, sharp/libvips CVEs) and 8 at root (hono, qs, js-yaml et al.). Fixed: next 16.2.10 → 16.3.1 (minor, exact-pinned — pulls patched postcss + sharp), plain `npm audit fix` in both workspaces (no `--force`, no major bumps, no new deps — stays inside the approved stack). **Both workspaces now report 0 vulnerabilities.** Regression pass on the new framework: fast 7190/7190, heavy 329/329, `next build` clean with zero warnings, 121 modules load. | — | RESOLVED 2026-08-21 — next@16.3.1, `npm audit` clean in website/ and root. |
| 58 | **Website-vs-tooling consistency fixes, same 2026-07-20 audit.** `website/app/wp/page.tsx` said "94-module QA gate" (stale; now wired through the `TOTAL_MODULES` single-source-of-truth instead of a fresh hardcoded literal). `website/app/preview/_components/Nav.tsx` had 2 remaining "110 Checks Architecture" references missed by the 2026-07-19 partial fix (commit `b71ea2c`) for KI #44 — corrected to 120; the underlying finish/delete/park decision for the orphaned `/preview` route itself is still open (see KI #44). `website/app/lib/stripe-checkout.js` had drifted from the real checkout route (missing `scan_fix`/`nuclear`/`continuous`/`mcp` tiers, stale "all-84" module count on `full`) despite its own header comment mandating it mirror `route.ts` — root cause was two hand-written copies of the same `TIERS` table; fixed by extracting a single zero-dependency `website/app/lib/checkout-tiers.ts` that both `checkout/route.ts` and `stripe-checkout.js` import, closing the drift permanently instead of re-syncing it once more (confirmed a direct `require()` of `checkout/route.ts` itself doesn't work outside the Next.js build — it pulls in `next/server`, unresolvable via plain Node — hence the standalone file rather than exporting from the route). Homepage pricing section previously said "Quick and Full scans are free via the open-source CLI" directly above cards charging $29/$99 for the same tiers — reframed (Craig's chosen direction) to make explicit that the engine is free if self-hosted, and the paid tiers buy the same scan hosted with zero setup. Updated 2 existing test files (`tests/pricing-consistency.test.js`, `tests/heavy/marketing-claim-verification.test.js`) whose source-text price/tier assertions were scraping literals directly out of `checkout/route.ts` and broke once those literals moved to `checkout-tiers.ts` — both now correctly assert against the new architecture. | — | RESOLVED. |
| 61 | **`/api/scan/status` fabricates per-module progress while a scan runs** — hardcoded module names with synthesized check counts (`checks: 5 + (i * 3)`) and fake durations (`website/app/api/scan/status/route.ts:88-120`). Contradicts the honesty standard the rest of the product now holds (and the README's "we don't tell you it's fixed, we show you the green"). Needs a real progress channel (worker-reported module completions) or an honest indeterminate state ("scanning — 88 modules queued") with no invented numbers. Found 2026-07-23. | — | RESOLVED 2026-07-23: animation module list now sourced from `scan-animation-modules.js` (drift-tested against the engine's real full suite minus mutation/chaos in `tests/scan-animation-honesty.test.js`), fabricated check counts/durations removed (stay 0 until real results land), payload self-identifies `estimated: true`. A real mid-scan progress channel remains future work but nothing invented is displayed anymore. |
| 62 | **The public composite Action (`action.yml`) is not diff-aware** — it scans the whole repo on every PR event, surfacing pre-existing findings on unrelated PRs (the classic SAST adoption killer). The engine already supports `--diff` / `--pr` / `--since` (src/core/runner.js) and the internal `integrations/github-actions/gatetest-gate.yml` template already uses `--diff` on PRs; the public Action never passes any of them. Fix shape: add a `diff-only` input (default true on pull_request events) that appends `--pr`. Found 2026-07-23. | — | RESOLVED 2026-07-23: `diff-only` input added (default true), on pull_request/pull_request_target events fetches the base ref and passes `--pr`; engine falls back to full scan if the diff fails. action.yml suite 28/28. |
| 63 | **npm `@gatetest/cli` is one release behind the repo (1.58.1 vs 1.59.0)** — the flywheel/telemetry/noise-model features marketed on the site aren't in the published CLI. History: (a) bare `node --test` hang in publish.yml FIXED 2026-07-23 (`--test-force-exit`); (b) dead `NPM_TOKEN` → Craig created a granular token 2026-07-25 (npm no longer offers classic tokens) → auth WORKED but publish died on **EOTP** (account 2FA mode demands a one-time code from any token auth; provenance signing succeeded, so only the final PUT failed). **Pivot 2026-07-25: publish.yml converted to OIDC trusted publishing** — no token, no expiry, no OTP: `npm install -g npm@latest` step added (Node 22's npm 10.x predates trusted publishing; needs ≥ 11.5.1), all `NODE_AUTH_TOKEN` usage removed, failure guidance rewritten with the exact Trusted Publisher form values (GitHub Actions / crclabs-hq / GateTest / publish.yml / no environment). **RESOLVED 2026-07-25: Craig completed the Trusted Publisher setup and dispatched the workflow — `@gatetest/cli@1.59.0` is LIVE on npm** (verified via `npm view`: dist-tag latest = 1.59.0, published 2026-07-24T21:15Z). Publishing is now zero-maintenance: every future `git push --tags` (or manual dispatch) publishes via OIDC with no credential to rotate. Residual housekeeping (low stakes): delete the now-unused `NPM_TOKEN` repo secret + revoke the 2026-07-25 granular token on npmjs.com; if `@gatetest/mcp-server` ever publishes from this workflow, configure the same trusted publisher on that package. NOTE: 1.59.0 predates today's crawler-auth work — the next version bump + tag will carry it. | — | RESOLVED — npm is current at 1.59.0, publish pipeline is token-free. Minor cleanup optional. |
| 71 | **CRITICAL-class silent degradation: the hosted URL scan ran the entire engine `web` suite with NO targetUrl — `GateTestConfig` never had the `.set()` method (or `.data` field) that `/api/web/scan/route.ts` guarded on, so both injection branches silently fell through.** Every URL-driven module in the web suite (liveCrawler, seo, links, performance, apiHealth, ...) no-op'd with "no URL configured" on every paid and free /web scan; the findings customers saw came only from the separate `url-prober` live probe and the Vapron runtime callback. Found 2026-07-25 while wiring hosted authed crawls (the auth config had to thread through the same dead path). **Fixed**: real dot-path `set(keyPath, value)` on `GateTestConfig` (write twin of `get()`, creates intermediate objects), route updated to use it for targetUrl/webUrl + crawl auth. 3 regression tests in `tests/web-scan-auth.test.js`. Not live-verified against production Stripe/paid flow — recommend a live /web scan spot-check after next deploy confirms module findings (not just probe findings) appear. | — | RESOLVED (code + tests). Post-deploy spot-check recommended. |
| 69 | **`/api/scan/worker/tick` only accepted the custom `x-vercel-cron-secret` header — which nothing but our own internal kicks send. Vercel cron invocations authenticate with `Authorization: Bearer <CRON_SECRET>`, so the moment Craig set CRON_SECRET in production (the KI #57e deploy prerequisite), every real cron tick would have 401'd and queue processing would have silently died — the exact outage the fail-closed fix was supposed to prevent, from the opposite direction.** Found 2026-07-23 while preparing Craig's CRON_SECRET runbook (the sibling `watches/tick` route already read the bearer header correctly, and `ci-fix/route.ts` even documented bearer as "same as /api/scan/worker/tick" — describing what the route should have done but didn't; `x-vercel-cron-secret` had exactly one reference in the codebase: the reader). Fixed: route accepts both the bearer token (Vercel cron) and `x-vercel-cron-secret` (internal kicks from `events-push.js`/`github-events.js`). 3 new source-text contract tests in `tests/scan-worker-tick.test.js`. NOTE for a future hardening pass: `watches/tick`'s `authorizedTick` also short-circuits on `x-vercel-cron: 1` — safe only if Vercel strips inbound `x-vercel-*` headers from external traffic; worth verifying and removing if not. | — | RESOLVED — CRON_SECRET can now be set safely. |
| 65 | **Marketplace/WordPress doc bundle still carried 67/39/90-module and "$199/month" claims — the KI #44 sweep missed non-website surfaces.** Fixed 2026-07-23: `integrations/marketplace/README.md` (plan table said "$199/month" for one-time Scan+Fix, "all 67 modules"; Step 6 rewritten around the Free-only-plan decision that the canonical `listing.md` already records — the 2026-05-14 rejection was for describing paid plans), `screenshots.md` (5× "67 modules"/"800+ checks"), `PUBLISHING.md` ("all 90 modules"), `integrations/wordpress/gatetest/readme.txt` (67/39 counts, "$99 includes AI fix PR" — wrong, that's the $199 tier; "no subscriptions" — false; "first scan free" — unverified claim, removed), `website/app/admin/tabs/RepoScanTab.tsx` ("Quick (39 modules)" → 41), and the CI assertions `.github/workflows/ci.yml` ("at least 90 module-list lines") + `publish.yml` ("Verify all 90 modules load") → 120, so a module-count regression below 120 actually fails CI now. NOTE: `website/app/scans/page.tsx` and README's proof bullets deliberately keep "39 modules" — they honestly label HISTORICAL scans run on the April-2026 engine; do not "fix" those. | — | RESOLVED. |
| 66 | **No repo-wide baseline mode ("only fail on NEW issues") — the single biggest adoption-killer gap vs 2026 table stakes.** Competitive + demand research (2026-07-23, three parallel agents) is unanimous: first-scan noise is why teams abandon scanners in week one, and only-new-code enforcement is now standard (Sonar "clean as you code", diff-aware everything). GateTest has `--diff`/`--pr` (changed-files scoping) and the Action defaults to diff-only on PRs, but there is NO "snapshot existing findings as a baseline, then only fail on regressions repo-wide" — a dev onboarding a mature repo can't run the full suite without eating the whole backlog. Fix shape: `gatetest --baseline` writes a fingerprint file (module:rule:file:content-hash), subsequent runs subtract baselined findings from the gate decision (still visible, like suppressedChecks); `--init` offers to capture it. Also: console reporter has no top-N cap — first-run output on a mature repo is hundreds of findings dumped raw (the plain-summary recap exists but sits below the flood). **SHIPPED, and the documented guarantee was not actually held — fixed 2026-07-30.** Both halves exist: `gatetest --baseline` writes `.gatetest/baseline.json`, the runner suppresses matched findings with `suppressReason: "baseline"` (visible, not blocking) and reports "N pre-existing finding(s) baselined", and the console reporter does cap output (`BLOCKING_SHOWN` + "N more finding(s) not shown — gatetest --all"). Verified end-to-end on a scratch repo: 2 blocking → `--baseline` → 0 blocking with "Nothing NEW is blocking", and a new finding in a NEW file still blocks. **The defect:** the fingerprint is `module::rule::file` with numeric segments stripped (deliberate — line moves must not un-grandfather), so every finding of one rule in one file shares it. The matcher compared `currentCount <= allowed` PER CALL, which only works for modules that aggregate instances into one check (secrets, links). Most modules emit one check per finding, so two empty catches in a baselined file each asked `1 <= 1` independently and BOTH were grandfathered — a baselined file became a permanent dumping ground for new findings of an already-baselined rule, in the files most likely to be edited. Measured before the fix: adding a second empty catch kept the gate GREEN while reporting "7 pre-existing finding(s) baselined" against a baseline recording 6. **README.md:132 already promised the opposite** ("the count is tracked per file, so adding a second secret to a file that already had one baselined re-blocks the gate — you can not sneak a new problem in behind an old one"), so this was documented behaviour the code did not deliver. `has()` now tallies what each fingerprint has claimed across the run and stops at the allowance; which instance blocks is arbitrary (the count carries the meaning, not the identity) and that is stated in the code. 7 regression tests. **Website sync (Craig 2026-07-30):** the capability had ZERO customer-facing coverage despite being, per this KI, 2026 table stakes — added to `/quickstart`. | HIGH | RESOLVED — baseline mode shipped, the count bug fixed, website synced. Reopen only if first-run noise is reported again. |
| 67 | **Website has no configuration/suppression docs page** — `/docs` contains only `docs/api`. `.gatetest.json` (dozens of options in `src/core/config.js`), `.gatetestignore` syntax, `--noise`, and auto-softening are undocumented on the site; README now covers suppression (fixed this session) but the site should too. The false-positive story is a genuine differentiator per competitive research — it deserves a page. **RESOLVED 2026-07-30 — /docs/configuration shipped.** Covers the full .gatetestignore grammar (all five forms, taken from src/core/ignore-file.js rather than paraphrased), the suppressed-is-not-hidden guarantee, why a path-scoped ignore does NOT feed auto-softening (excluding a fixture dir must not teach the engine to distrust an accurate module), gatetest --noise with real output, auto-softening, baseline mode, .gatetest.json + --init, --report-only vs --strict, and a which-one-should-I-use table. Every feature was run before being documented (--noise and --init verified working, baseline verified end-to-end in KI #66) so the page describes behaviour rather than intent. Linked from /quickstart and added to the sitemap. | MEDIUM | RESOLVED — page shipped, linked, in the sitemap. |
| 53 | **RESOLVED same session — root-level ESLint coverage added.** `src/`, `bin/`, `lib/`, `integrations/` (~71k lines, 237 files) had zero lint coverage — only `website/` had ESLint. Craig-authorized the new root `eslint`/`@eslint/js` devDependency 2026-07-20. Added `eslint.config.mjs` (CommonJS + Node globals for the four dirs, a browser-globals override for the 13 files that embed `page.evaluate()` callbacks, `no-control-regex`/`no-misleading-character-class` off since this codebase's whole job is matching control-character/homoglyph obfuscation patterns) plus `npm run lint`, a `lint` sweep step (`lib/sweep-steps.js`), and a CI `pre-merge-sweep` step. Fixed all 206 findings the first pass surfaced — mechanical (47 `no-useless-escape`, all genuinely redundant escapes with identical matched-character-set before/after) plus 53 `no-unused-vars`, most deleted as dead code but several were real, unrelated bugs the lint pass incidentally surfaced and fixed: `compatibility.js` computed `hasViewportMeta`/`hasPolyfill` but never acted on either (now both gate real checks); `cross-file-taint.js` computed a `prefix` distinguishing cross-file vs same-file taint but hardcoded the cross-file string into every check ID regardless (now uses `prefix`), and dropped its own `totalCrossHops` counter on the floor at summary time (now reported); `security.js`'s `.gitignore` completeness check computed `exists` (whether the file/pattern is even present in the project) specifically to gate flagging, then ignored it — unconditionally flagging `node_modules`/`.env` regardless of whether they existed, and **never once checking `.pem` keys at all** (now gated on `exists`, extended to cover `.pem`). Separately found and fixed a pre-existing Windows bug while wiring the new lint step into the sweep: `spawnSync('npx', ...)` throws `ENOENT` on Windows without `shell:true`, which was already silently breaking the `build` sweep step locally (not just the new `lint` step) — fixed via a shared `spawnNpx()` helper that builds one pre-joined command string for `shell:true` on win32 (avoids Node's `DEP0190` unescaped-args-array warning) and the plain array form elsewhere. Also had to broaden `eslint.config.mjs`'s `ignores` list after discovering GateTest's own pre-existing `lint` module (`src/modules/lint.js`) auto-detects any root `eslint.config.*` and runs bare `eslint .` — which, before the fix, walked into `tests/`, `editors/`, etc. (untouched by this config's `files` patterns) and false-positived on legitimate CommonJS top-level `return` under ESLint's module-mode parse default. Full fast suite 6418/6418, heavy suite 311/311, website build clean, 120/120 modules load, self-scan clean except the long-standing `benchmarks/bench-target/` fixture corpus (KI #31, unrelated). | — | RESOLVED. |
| 75 | **The reliability corpus is not run by anything and cannot fail a build.** Found 2026-07-26. `grep -rin reliabil .github/` returns **zero matches** across all 13 workflows, despite `reliability-corpus/README.md:4-7` claiming "the nightly workflow runs every case here… opening a PR when drift is detected." `bin/gatetest-reliability.js` is not in `package.json`s `bin` map (unreachable for customers) and `cli-runner.js:129` hardcodes `exitCode: 0` ("never exit non-zero on case failures"). Real case count is **1 known-good + 3 known-bad**, not the 41 files the README implies (~30 are checked-in scan reports). Net: **nothing in CI can catch a false-positive regression** — which is why KI #43/#48/#49/#50 were each found by hand, one at a time. Highest-leverage single move for the zero-false-positives goal. **RESOLVED 2026-07-26 — and it needed four fixes, not the one this KI described.** (1) The runner treated a scanner ERROR as "found nothing": scanCode() returns {findings:[],error} rather than throwing, and runCase()'s try/catch only caught throws — so report-not-found/timeout/codeRoot-not-found all became a PASS on known-good cases. Measured: a fixture with 8 real errors + 16 real warnings reported passed:true with zero totals. (2) --project was passed RELATIVE while the child cwd was set to that same dir, so it resolved twice against itself and scanned a doubly-nested path that did not exist (it left a stray reliability-corpus/known-good/<case>/reliability-corpus/ tree, which is how it was found). (3) findLatestReport() accepted reports from PREVIOUS runs, so the current engine could be graded against stale output. (4) exitCode was hardcoded 0 — now --strict. Plus the actual FP guard: known-good now defaults to ZERO WARNINGS as well as zero errors, because all three floods (#48/#49/#50) were warning-severity and an error-only ceiling would have passed every one. New fixture known-good/modern-node-idioms reproduces all three shapes (node: imports, CRLF .env.example, ./validators + ./version). **Proven, not assumed:** reintroducing the #49 bare-split takes it 10→13 warnings and fails with "total warnings 13 > expected atMost 10", exit 1. Wired as .github/workflows/reliability-corpus.yml (a frozen mirror since GitHub Actions stopped on 2026-10-08; the live gate is `.gluecron/workflows/precision.yml`, nightly 05:00 UTC and on dispatch, judged by `scripts/ops/precision-verdict.js` — `docs/ops/precision-nightly.md`); gatetest-reliability added to package.json bin. The fixture .env.example was also silently excluded by the root .gitignore .env* rule — force-included, with .gitattributes -text so git cannot normalise away the CRLF the guard depends on. **Caveat for the first CI run:** the ceilings were calibrated on Windows; ubuntu may produce a small delta. If CI goes red on the first run, compare the reported counts against the knownNoise itemisation in the manifest before changing anything. | — | RESOLVED — corpus can now fail the build, verified against a real regression. |
| 77 | **False-positive guards are opt-in and only ~19% adopted (25 of 129 modules).** Found 2026-07-26. `BaseModule` offers `_isInsideStringLiteral` (used by **8** modules) and `_stripJsStrings` (**3**); there is **no shared test-path helper** — `TEST_PATH_RE` is copy-pasted verbatim into **20** module files, i.e. the KI #43 pattern institutionalised as copy-paste rather than fixed once. Also **135 bare `.split(LF)` calls across 74 module files**; only `env-integrity.js` and `lint.js` split CRLF-safely, so the KI #49 bug class can recur on any Windows/`core.autocrlf` checkout, with no lint rule preventing it. Highest-risk unguarded modules by blast radius: `auth-bypass` (no guards at all, highest severity class), `dead-code`, `web-headers`, `flaky-tests`, `retry-hygiene`, `n-plus-one`, `data-integrity`. Note `warningChecks` is never confidence-gated and 76 modules emit `severity: warning` — so most FP noise sits entirely outside the confidence system. **CRLF HALF ADDRESSED 2026-07-27 — and the severity claim did NOT survive measurement, so read this before repeating it.** Shipped: `src/core/text-lines.js` (`splitLines` / `detectEol` / `joinLines`), a mechanical conversion of **98 bare splits across 52 analysis-only modules** to `split(/\r?\n/)`, and a ratchet guard (`tests/crlf-safety.test.js`) that blocks any new bare split in a converted module and keeps the remaining debt an explicit, shrink-only list. The **22 unconverted modules are unconverted for a specific reason, not laziness**: each also contains `.join('\n')`, so if the split feeds an edit that is re-joined and written back, converting the split alone would strip `\r` and silently rewrite the customer's line endings — they need split and join converted together, by hand, with the write path checked. `joinLines()` exists for exactly that. **The honest result: this fixed no observed defect.** A LF-vs-CRLF parity scan over a fixture repo (quick suite, both line endings) produced **identical findings before and after** the conversion. Root cause of the non-effect: most `$`-anchored rules here are written `/...\s*$/`, and `\s` matches `\r`, so they were already CRLF-tolerant by accident; `dockerfile.js` similarly does `raw.replace(/\s+$/, '')` before `endsWith('\\')`. So this is **preventive hardening and a uniform invariant, not a bug fix** — KI #49 proves the class is real, but the current rules had largely dodged it. Recording this rather than claiming a win, for the same reason KI #78's overstatement had to be corrected. **TEST_PATH_RE HALF RESOLVED 2026-07-28 — and this one WAS a live bug, unlike the CRLF half.** The KI said "`TEST_PATH_RE` copy-pasted verbatim into 20 files", which undersold it: there were **6 materially different bodies**, so whether a path counted as test code depended on which module asked. Underneath that sat a real, provable defect: **`path.relative()` returns `tests\helper.js` on Windows and every one of those regexes required `/`**. Eight modules tested the raw value — `async-iteration`, `env-vars`, `hardcoded-url`, `import-cycle`, `openapi-drift`, `race-condition`, `resource-leak`, `ssrf` — so on **any Windows checkout** a file under `tests/` went unrecognised unless its NAME also carried `.test.`/`.spec.` (the extension branch is separator-independent, which is why this hid for so long). Findings in `tests/helper.js`, `tests/setup.js`, `spec/support/*.js` were reported at full severity; for `ssrf` that is a gate-**BLOCKING** error rather than an info. Fixed by `BaseModule._isTestPath(relPath)` — one canonical pattern (the union of all 6 variants) that normalises separators *inside the helper*, since call sites forgetting to normalise was the entire bug. 19 modules and 26 call sites migrated. **Measured, not assumed:** on GateTest's own repo (a Windows checkout) warnings went **820 → 813** — seven real false positives removed — with errors unchanged and the gate still passing. 29 tests in `tests/test-path-canonical.test.js`, including a ratchet that no module may re-declare its own copy. Deliberately left alone: `claude-compliance.js` (its variant also matches `mocks/examples/docs` — a broader "not shipped code" question; folding that in would start suppressing `docs/` findings for all 20 modules), and `dead-code.js` / `flaky-tests.js` / `typescript-strictness.js`, whose `TEST_FILE_RE`s are legitimately different questions (already `[\\/]`-safe, basename-only, and TS-extension-only respectively). **WARNING-CONFIDENCE HALF RESOLVED 2026-07-28, and it exposed a bug in the KI #76 fix shipped hours earlier.** First, a correction to this KI's wording: warnings ARE confidence-scored — `addCheck` runs `scoreFinding` for `WARNING` as well as `ERROR`, and applies the flywheel penalty. What was missing is that **nothing downstream ever read the number**, so for the 76 warning-emitting modules the score (and the noise model's softening with it) was computed and discarded. Errors have had a confident/soft split since confidence shipped; warnings never did. Added `softWarningChecks` + `flywheelSoftenedChecks`, surfaced in the summary and the console reporter: `Warnings: 814 (127 low confidence)` plus a `Softened: N finding(s) down-weighted from your .gatetestignore history` line. **These are reported sub-counts, not filters** — every warning still appears. Silently dropping warnings is the false-NEGATIVE direction, which a security tool must never take on its own initiative; it also closes the disclosure gap KI #76 left open. **Then the disclosure immediately paid for itself.** The first run reported **555 findings softened** on a repo whose `.gatetestignore` has five lines — because `benchmarks/bench-target/**` and `reliability-corpus/**` are **path-scoped** excludes, and the KI #76 wiring counted every suppression as a module-noise dismissal. So GateTest was down-weighting `secrets`, `codeQuality`, `deadCode` and 5 other **accurate** modules to ×0.5 for firing inside a deliberately-bad fixture corpus. Fixed: `ignore-file` now exposes `matchKind()` (`'moduleRule'` vs `'path'`), the runner records `check.suppressKind`, and only module-scoped entries reach the noise model — a bare `path/**` says "this directory is not real code" and implies nothing about any module's accuracy. Measured after the fix: softened **555 → 0**, and low-confidence warnings **593 → 127** (the 73% figure was an artifact of the bug, not a real noise reading). E2E-verified both directions: a path-only ignore yields `{}` penalties, a `hardcodedUrl:localhost` ignore still yields `{hardcodedUrl: 0.75}`. **Still open:** `_isInsideStringLiteral` at 8 modules / `_stripJsStrings` at 3, and the 22 CRLF rewrite-risk conversions. **CRLF HALF CLOSED 2026-07-28 — and the recommendation is DO NOT do the remaining 22 conversions.** Measured before acting, three independent ways: (1) a hand-built fixture repo, quick suite — identical findings LF vs CRLF; (2) `src/core` (54 real files) copied to LF and CRLF twins, full suite — **87 module runs, byte-identical output**; (3) `website/app/lib` the same way — **87 module runs, identical**. Root cause of the non-effect, now understood rather than guessed: the `$`-anchored rules here are nearly all written `/...\s*$/` and `\s` matches `\r`; the `endsWith` checks call `_trimEnd`/`trim` first; and most anchored patterns match **file paths**, which never carry a carriage return. The codebase is accidentally CRLF-tolerant. The 22 remaining modules each pair their split with a `.join('\n')`, so converting them risks silently rewriting a customer's line endings — a real downside against zero measured upside. Shipped instead: `tests/crlf-parity.test.js`, which asserts the property that actually matters (same bytes, different line endings, same findings) across 10 line-scanning modules including 7 of the unconverted 22 — plus a **negative control** that runs a deliberately CRLF-sensitive module through the same harness and fails if the harness doesn't notice. Without that control the parity assertion would have been unfalsifiable, since every real module already passes. Runs in ~180 ms. **Still open:** `_isInsideStringLiteral` at 8 modules / `_stripJsStrings` at 3 — note `_isCommentLine` was added in KI #88 as the companion guard. **STRING-GUARD HALF ADDRESSED 2026-07-28 — measured, and the worst offender was `security`.** Rather than adopting `_isInsideStringLiteral` module-by-module on faith, the gap was located by scanning a deliberately **all-inert** fixture: a file whose every dangerous token (`eval()`, `.innerHTML =`, `document.write()`, `child_process.exec()`, a password, a localhost URL) sits inside a doc string or a comment, so any finding on it is by construction a false positive. Result: **13 BLOCKING errors on a file where nothing executes.** The dangerous-pattern loop in `security.js` had no string or comment guard at all, and reported at full confidence because it passed no `column`, leaving the scorer nothing to judge (its whole-line fallback does not match `evalWarning: "…"`, which starts with an identifier). False positives that stop the gate are the worst kind — Bible Forbidden #25. Fixed: the loop now skips whole-line comments via `_isCommentLine` (KI #88) and matches via `_isInsideStringLiteral` at the match column, and carries `column` on every finding so the scorer can judge position instead of guessing. It also switched from `test()` to `exec()` with explicit `lastIndex` resets — the same trap that had silently disabled the secrets module's placeholder allow-list. Verified both directions: the four inert FPs are gone (13 → 10 blocking, and the 10 are project-level findings plus patterns that legitimately live in strings, e.g. a secret or URL inside a string is how those genuinely appear), while real `eval(u)` / `el.innerHTML = u` / `document.write(u)` in executing code still block — including code on a line carrying a trailing comment, since `_isCommentLine` is whole-line by design. 9 tests in `tests/security-inert-patterns.test.js`. **Second inert sweep 2026-07-28, broader fixture (SQLi, path traversal, prototype pollution, weak hash, insecure deserialisation, SSRF, CORS, JWT-none, cookie flags, TLS-off, money-float, await-in-loop — all inside strings or comments):** exactly **one** false positive across all 120 modules, `data:sql-injection` from `dataIntegrity`, and it was a **blocking error**. That module's check runs the regex over the whole file, so it had no position to guard on. Fixed by testing the position of the match START — in real code `query(` IS code, in a handbook string it is inside a string literal — which beats dropping to a line-by-line scan, since that would have lost the multi-line form. Findings now also carry a line number and column, which they previously did not. **And verifying that turned up a false NEGATIVE the KI never mentioned: the multi-line query form was never detected at all.** The pattern demanded `SELECT` immediately after the opening quote, so the extremely common ``db.query(`⏎  SELECT … ${id}⏎`)`` shape was invisible. Confirmed against the pre-change code rather than assumed, then closed with a `\s*`. 7 tests in `tests/data-integrity.test.js` covering doc-string, comment, single-line, multi-line and parameterised cases. Note the CRLF ratchet from the same KI caught a bare `split('\n')` introduced by this very fix — the guard working on its author. **Still open:** `_stripJsStrings` adoption (3 modules) and the remaining `_isInsideStringLiteral` call sites; two inert sweeps have now found no further FPs, so they stay unconverted until a measurement says otherwise. **FOURTH INSTANCE OF THIS CLASS FOUND 2026-08-29, in the website rather than the engine — and this one was live in production.** `website/app/api/scan/preview/route.ts` carried a PRIVATE copy of `parseDetail` while the canonical extractor (`website/app/lib/issue-extractor.ts`, used by the scan-status page and the admin Command Center) had already fixed the same shapes. The private copy required a `:<line>` segment before it would attribute a file; measured across `website/app/lib/scan-modules/*.ts`, only **15 of 86 detail templates emit a line number** while **57 emit `path: message`** with none. Result, confirmed by curling live production: **every finding from the free preview returned `"file": null, "line": null`** with the path still glued to the front of the message. Fixed by delegating to the canonical extractor and moving the helpers to `website/app/lib/preview-finding.ts` — a Next `route.ts` may only export handlers, so anything defined there is by construction untestable, which is exactly how it survived. **The same file also had severity decided by the file path**: the keyword heuristic ran against the raw string (which starts with the path), so `examples/error/index.js: uses legacy 'var'` was an **error** while `examples/auth/index.js: uses legacy 'var'` was a **warning** — and errors sort first, so inflated findings led the free preview. Inversely, **10 of the 13 shapes the `secrets` module can emit — including a live Stripe key, a GitHub PAT and a private key block — were classified `warning`**, the false-negative direction on our highest-severity module. Severity now follows explicit prefix -> emitting module -> keywords on the path-stripped message. Measured after: secrets-not-error 10 -> 0, and the seven path variants of one lint finding agree. 25 tests in `tests/preview-finding.test.js`, including a ratchet asserting exactly two `parseDetail` definitions exist under `website/app`. **The lesson generalises beyond helpers: a copy that no test exercises is not a copy, it is a fork.** **CRLF HALF CLOSED 2026-09-05:** the 22 modules held back because they also `.join('\n')` are converted — the four that write a file back (`ai-review._applyFix`, `code-quality`'s two line removers, `lint`'s markdown autoFix, `mutation`'s mutant writer) split with `splitLines()` and join with the file's own ending via `joinLines()` / `detectEol()`; the other 18 only join analysis windows and were converted mechanically. `KNOWN_UNCONVERTED` in `tests/crlf-safety.test.js` is empty and can only stay empty; `tests/crlf-write-paths.test.js` is the control pair (a CRLF file keeps CRLF, an LF file keeps LF, the edit is the same in both) — before this, `lint`'s markdown fix rewrote every ending of a CRLF README because `trimEnd()` strips `\r`. **STRING-GUARD HALF CLOSED 2026-09-05 — not by adopting `_isInsideStringLiteral` in more modules but by deleting it.** Twenty-six private answers to "is this column inside a string or a comment" (the eight `_isInsideStringLiteral` sites, three `_stripJsStrings`, and fifteen bespoke walkers found once the shape was searched for) now import `src/core/source-strip.js` through `BaseModule._maskedLines` / `_insideLiteral` / `_matchOnRaw`. Measured on 23 modules × 14 repositories with every delta hand-checked (`docs/HISTORY.md`, "one stripper"): got's and hono's `auth-bypass` findings were doc examples and a benchmark template; NodeGoat's `$where:73` was commented out; three rules had a real defect the move exposed (`security` flagged `RegExp#exec` as a shell; `resource-leak` did not know `fs.closeSync(fd)`; `env-vars` could not see a key set for a child). `tests/string-guard-canonical.test.js` fails on the shape of a new private walker. | HIGH | RESOLVED 2026-09-05 — CRLF closed (analysis 2026-07-27, write paths 2026-09-05); string guards unified on the one stripper (#458), `tests/string-guard-canonical.test.js` keeps it so. |
| 89 | **Command injection was undetectable in its most common form, and two vulnerability classes have no detector at all.** Found 2026-07-28 by **inverting** the inert-fixture technique: instead of scanning inert code to find over-reporting, scan genuinely-vulnerable code to measure what is MISSED. A 10-vulnerability fixture (SQLi via concat and via template, command injection, path traversal, weak password hash, predictable token, SSRF, prototype pollution, hardcoded credential, money-as-float) was caught 6/10. **Fixed: command injection.** The only shell-exec rule was `/child_process.*exec\s*\(/`, which requires `child_process` on the SAME LINE — so it caught the inline `require('child_process').exec(...)` and missed the ordinary two-line shape (`const cp = require('child_process')` … `cp.execSync('ls ' + req.query.dir)`). New rule matches `exec`/`execSync` whose argument contains `+` or `${`, deliberately scoped: `execFile`/`spawn` take an argv array and are the SAFE alternative, so flagging them would punish the correct fix, and a static command string is not flagged. Verified all five negatives plus the doc-string case, and our own gate still passes. 6 tests. **STILL MISSING, no detector exists anywhere in the 120 modules — logged rather than half-built at 06:45:** (a) **weak password hashing** — `crypto.createHash('md5')` / `sha1` for passwords; `grep -rln md5 src/modules/` returns **nothing**, and every competitor (SonarQube, Snyk, Semgrep) ships this. (b) **prototype pollution** — `target[req.body.key] = req.body.value`; no `__proto__` detection anywhere. (c) **path traversal** — only `.createReadStream(req.` is matched, so the far more common `fs.readFileSync(path.join(root, req.query.file))` is missed. These are genuine competitive gaps against the Bible's "if a competitor does something we don't, that's a GateTest bug" standard, and each is a new detector rather than a fix to an existing one. **(a) WEAK PASSWORD HASHING — SHIPPED 2026-07-28.** New `_checkWeakPasswordHashing` inside the existing `security` module (deliberately a check, not a new module, so the Bible-tracked "120 modules" count is untouched — Forbidden #17). The hard part was never detecting md5; it was not drowning customers in false positives, since md5/sha1 are legitimate and ubiquitous for cache keys, ETags, content addressing and checksums. A rule flagging every `createHash('md5')` would fire constantly on correct code and train people to ignore the module. So it fires **only on credential context** within a tight ±2-line window. Two matching classes, and the distinction is load-bearing: the unambiguous words (`password`, `passwd`, `passphrase`, `secret`, `credential`, `api_key`) match as **substrings**, because `\bpassword\b` does **not** match `hashPassword` — that boundary silently broke the first version of this rule and camelCase is exactly how the vulnerable code is written in the wild; the ambiguous short words (`pwd`, `pin`, `token`, `salt`) stay word-bounded so `spinner`/`tokenizer` cannot drag an innocent hash in. The suggestion names bcrypt/scrypt/argon2id and says explicitly that switching to SHA-256 does **not** fix it, since the defect is speed, not collision resistance. 8 tests covering both directions: password/secret hashing caught; cache key, ETag, asset fingerprint, `spinnerTokenizerKey`, doc-string mention and sha256-for-password all correctly ignored. Our own gate still passes. **(b) PROTOTYPE POLLUTION — SHIPPED 2026-07-28.** New `_checkPrototypePollution`, again a check inside `security` rather than a new module (count still 120). Same precision problem, harder: `obj[key] = value` is one of the most common lines in JavaScript and is almost always fine, so a rule flagging dynamic assignment generally would bury the customer. It therefore requires the key to trace **directly** to request input (`req\|request\|ctx\|event` × `body\|query\|params\|payload`), which is the shape that actually lets an attacker set `__proto__` and poison Object process-wide. It stands down when the author has visibly defended the sink — a nearby `__proto__`/`constructor`/`prototype` denylist, `Object.create(null)`, `hasOwnProperty`, `new Map()`, or `freeze(` — using a wider ±6-line window than the weak-hash check, because a key denylist normally sits a few lines above the assignment rather than beside it. 7 tests, again weighted to negatives: denylisted merge, `Object.create(null)` sink, ordinary `obj[key] = value` with a local key, `Map`-based store, and the same sink quoted in a doc string all correctly ignored; `req.body`/`req.query`/`req.params` keys all caught. No new findings on our own repo or the inert fixture. **(c) PATH TRAVERSAL — SHIPPED 2026-07-28. KI #89 is now closed.** New `_checkPathTraversal`, again a check inside `security` (count still 120). The trap worth catching is that **`path.join` looks like a fix and is not one**: it normalises `..` rather than rejecting it, so `fs.readFileSync(path.join('/data', req.query.file))` with `?file=../../etc/passwd` escapes `/data` cleanly — and plenty of code is written exactly that way believing it is safe. Covers `readFile`/`writeFile`/`appendFile`/`createReadStream`/`createWriteStream`/`unlink`/`rm`/`open` (sync and async, plus `fs.promises`) and `res.sendFile`/`res.download`. Stands down on the three real defences — `basename()`, a `resolve()`+`startsWith` containment check, or an explicit `includes('..')` rejection — and deliberately does **not** accept `path.join` as a guard, since treating it as one would endorse the bug. 7 tests. **Fixture score across the whole of #89: 6/10 → 10/10**, with the inert fixture still clean and our own gate still passing. | — | RESOLVED — (a) weak hashing, (b) prototype pollution, (c) path traversal all shipped. |
| 90 | **"Production ready" had no measurable definition — and the readiness probe built to give it one found a live cron bug on its first run.** Craig asked 2026-07-28 how we know we are production ready. The honest answer is that the test suite cannot tell us: it was green throughout 2026-07-27/28 — 6,700+ tests, clean build, self-scan PASSED — while production was 102 commits stale, `/billing` 404'd, `POST /api/watches/tick` 405'd, and paid MCP customers received no key. Readiness is a property of the **live customer journey**, so it needs a machine that keeps asking the live site, not a checklist someone reads. Shipped: `src/core/readiness-probe.js` (pure, injected fetch) + `scripts/ops/readiness-probe.js` + a 30-minute GitHub Actions schedule. Side-effect free by design — every step is a GET or a POST we expect to be *rejected*, so it never completes a payment, never writes customer data, and needs **no secrets** (a monitor requiring credentials tends not to get set up). Checks deploy freshness against an expected commit, `/api/status` required *and* important vars (important = a paid feature degrading silently, treated as critical), customer surfaces including content not just status codes, and that cron endpoints accept both methods while rejecting unauthenticated callers. 14 tests with a stubbed fetch, covering the failure paths a live run rarely exercises. **Its first run against production found a genuine bug nothing else had: `GET /api/scan/worker/tick` returned a self-documenting JSON blob and did no work.** Vercel's built-in cron issues GET — and that blob listed `vercel-cron` as its first trigger — so a GET scheduler received `{"ok":true}` on every tick while the queue drained nothing. Same invisible-failure class as the 405, but quieter, because a 200 is the one status nobody investigates. `tests/cron-endpoint-methods.test.js` did not catch it because it asserted both methods were *exported*, not that either did the work; strengthened to detect a documentation stub, and verified by reintroducing the bug (red) then restoring (green). **Two false positives in the probe itself, both caught by verifying rather than reporting:** `/pricing` was flagged as stale-deploy damage when `website/app/pricing/` has never existed (pricing is a home-page anchor) — that check is now a content assertion on `/`, and it incidentally surfaced a genuinely dead `/pricing` link in `billing/page.tsx`; and the 200-without-credentials message asserted "publicly triggerable" when the real cause was the doc stub, now naming both possible causes. A monitor that cries wolf gets muted. | — | RESOLVED — probe shipped and scheduled. Its findings against live production remain Craig's to action (deploy, env vars). |
| 85 | **The confidence scorer's block-comment walker silently DEFEATED THE GATE — it counted `/*` inside line comments and strings, so every finding below such a line scored 0.20.** Found 2026-07-28 by grouping the newly-visible low-confidence warnings (KI #77) by signal — the top bucket was 48 `errorSwallow` findings marked "inside block comment", which on inspection were ordinary `} catch { /* not fatal */ }` code. Root cause in `confidence.js:isInsideBlockComment()`: the forward walk tracked `/*` / `*/` but skipped neither line comments nor string literals, so **one** line like `// The /api/v1/* endpoints expose GateTest as a platform` (`src/core/doctor.js:247`) latched `inBlock` on permanently and every subsequent finding in that file was scored 0.20. A glob string such as `'src/**/*.test.js'` does the same. **This is the false-NEGATIVE direction and it bypasses the gate**: error-severity findings below the block threshold are downgraded to non-blocking soft errors. Measured before the fix on this repo: **13 findings carried the signal, all 13 were not inside a comment, and 1 was error-severity** — the gate passed something it should have caught. Fixed: the walker now skips `//` line comments and quoted strings (with escape handling), while genuine block comments and JSDoc still score 0.20 as before. Verified both directions; after the fix the mis-scored count is **0**. 9 regression tests in `tests/confidence.test.js`, including the exact `/api/v1/*` shape that exposed it. Note this was only findable because KI #77 started reporting the low-confidence share — the count was the bug report. | CRITICAL | RESOLVED (code + tests). |
| 86 | **The confidence scorer treated `${...}` template interpolation as string content — so SQL injection in a template literal was downgraded below the block threshold and the gate waved it through.** Found 2026-07-28 immediately after KI #85, by the same method: grouping low-confidence findings by signal and inspecting what "string literal" was actually firing on. `isInsideStringLiteral()` flipped a boolean on every backtick and answered "inside a string" for everything between them. Interpolations are **executable code**, and they are where injection lives in modern JavaScript. Proven with the canonical shape — ``const q = `SELECT * FROM users WHERE id = ${req.query.id}`;`` scored **0.4** at the column of `req.query.id`, which is under the 0.7 block threshold, so an error-severity finding there became a **non-blocking soft error**. Same false-negative class as #85 and arguably higher impact, since template-literal interpolation is the single most common injection shape in JS/TS. Fixed with a stack-based scanner (`_isInsideStringText`) that tracks `${`/`}` depth and nesting, so `${obj['key']}` correctly reports the inner quoted part as text while the interpolation itself is code; the no-column fallback heuristic also now declines any line containing `${`, since part of such a line is executable. After the fix that shape scores **1.0 and blocks**, while literal text inside the same template still scores 0.4. Measured on this repo: "string literal" down-weights **29 → 23**. 8 regression tests in `tests/confidence.test.js` covering interpolation, nested strings, nested braces, escapes, and the text-after-interpolation case. | CRITICAL | RESOLVED (code + tests). |
| 87 | **The confidence scorer's doc-phrase list contained ordinary security vocabulary, so a real weak-session-secret error stopped blocking the gate.** Found 2026-07-28 by auditing every remaining scorer signal for false-negative risk after #85 and #86. `looksLikeUserFacingDocString()` substring-matches the finding's **message** — text a GateTest module author wrote, not evidence about the customer's code — and a single match multiplies confidence by 0.5, i.e. from 1.0 straight under the 0.7 block threshold. Its list held `'placeholder'`, `'should not be'` and `'should not contain'`, which are ordinary finding prose. Live consequence: `cookie-security` emits *"Session secret is a known-weak placeholder (\"changeme\") — replace before deploy."* at **error** severity in non-test code (`errSev = isTest ? 'warning' : 'error'`), and the word "placeholder" alone downgraded it to a non-blocking soft error. A hardcoded weak session secret is precisely what the gate exists to stop. `links` was hit too ("dead/placeholder link(s)"). Fixed by pruning the list to documentation **markers** only — `in browser bundle`, `example of`, `for example`, `e.g.,`, ` eg. `, `illustrative` — leaving the PR #85 case that justifies the signal intact (its message is "NEXT_PUBLIC_ANTHROPIC_API_KEY in browser bundle"). **Two rejected alternatives, recorded so they are not retried:** (a) raising the multiplier to 0.75 so the signal cannot act alone — this breaks PR #85, whose downgrade depends on this signal *by itself*; (b) recognising the `key: "…"` line shape as a string literal so the evidence sits on the code — rejected because `message: "NEXT_PUBLIC_… in browser bundle"` (a scanner's own detection table) and `apiBase: "http://localhost:3000"` (a real hardcoded URL that must block) are the **same line shape**. Only message content separates them, which is why this signal has to exist despite being the weakest kind of evidence here. 3 new tests including an end-to-end assertion that the weak-secret shape blocks. | HIGH | RESOLVED (code + tests). |
| 88 | **A `docs/` path down-weighted real shipping code, and `retry-hygiene` matched prose about `sleep()` as a call to `sleep()`.** Found 2026-07-28 finishing the scorer audit begun in #85–#87 and clearing the last non-test entries out of the low-confidence breakdown. **(a) FALSE NEGATIVE, scorer:** `isExampleDataFile()` scored *any* path containing `docs/` at 0.4 "example data", source files included. Products routinely serve a documentation SITE from production code — `website/app/docs/api/page.tsx` exists in this very repo, alongside shapes like `pages/docs/[slug].tsx` and `app/docs/route.ts` — and 0.4 sits under the 0.7 block threshold, so an error-severity finding in genuinely deployed code stopped blocking the gate. Real documentation is already covered by `isDocFile()` (.md/.mdx/.rst at 0.3), so the path clause now applies only to non-source files via a new `SOURCE_EXT_RE`; `.json`/`.txt`/`.yml` doc assets and `examples/` are unchanged. **(b) FALSE POSITIVE, module:** `retry-hygiene` reported `no-backoff` and `no-jitter` at `website/app/lib/pentest/probes.js:145`, whose neighbouring line reads `// Time-based: send sleep(5), expect response delay` — the module matched `sleep(5)` inside a sentence about `sleep(5)`. `_findLiteralSleep` already guarded string literals but not comments. Added `BaseModule._isCommentLine()` as the companion to `_isInsideStringLiteral` (whole-line only, deliberately: a trailing `// note` after real code leaves that code executable) and wired it in. Verified the FP is gone while genuine constant-delay retries — `setTimeout(r, 25)` in `live-probe-runner.js:115` — are still reported. 6 new tests across `confidence`, `base-module` and `retry-hygiene`. | HIGH | RESOLVED (code + tests). |
| 79 | **RESOLVED 2026-09-25 — production runs main.** `scripts/ops/verify-deploy.js` on every readiness-probe run: deployed `9d6f45820c4a` v1.61.1 = `origin/main`, IN SYNC; the pull-deploy timer on box 161 deploys every merge within ~8 min (`docs/deploy/PULL-DEPLOY.md`, HANDOFF §9–10). Kept for the record of what a stale deploy cost. Original: **PRODUCTION IS 102 COMMITS AND ONE MINOR VERSION STALE — everything shipped since 2026-07-16 is not live.** Confirmed 2026-07-27 by direct API call: `gatetest.ai/api/platform-status` → `{version:"1.59.0", commit:"a3b0b2ac", builtAt:"2026-07-16T10:23Z"}` while `main` is v1.60.0 at `5e331d8`. Proven customer-visible consequences, each verified live, not inferred: (a) `/billing` returns **404** — the self-serve Stripe portal (KI #72, built precisely to cut dispute risk) does not exist for paying customers, so cancel/update-card still requires emailing support; (b) `/pricing` has **no Enterprise card** and none of the org-flat $49 Continuous copy — the site sells the pre-2026-07-23 pricing Craig has already superseded; (c) `POST /api/watches/tick` → **405**, i.e. the exact bug fixed in `5e331d8` is live right now, so any POST scheduler silently fails and the Continuous tier's watches never run; (d) the `scan_queue.host` migration (`5c5885b`) is not deployed, so the worker tick still dies on `column q.host does not exist` and the queue cannot drain. Also not live: v1.60.0 authenticated crawls, OIDC publishing, the KI #71/#73/#74 fixes. Good news from the same probe: `/api/status` reports `ready:true`, all 6 required vars set, Stripe in `live` mode, and `POST /api/scan/worker/tick` → 401 (so `CRON_SECRET` **is** set and the deployed build's fail-open tick is not publicly triggerable). **Boss Rule #5 — production deployment needs Craig's explicit go.** Runbook: `docs/deploy/VAPRON-DEPLOY.md`. | CRITICAL | RESOLVED (2026-09-25) — superseded by the pull-deploy timer; the readiness probe (`readiness-probe.yml`) fails on `deploy/fresh` the day it regresses. |
| 83 | **Public + legal copy still tells the world our infrastructure is Vercel — it is Vapron.** Found 2026-07-27 when Craig challenged a stale "Vercel env var" string in the admin console; the sweep it triggered showed the drift is much wider than that one line. Two categories, only one of which is a defect. **Legitimate, keep:** references describing what GateTest *scans in customer stacks* — `web-headers.js`, `cache-headers.js`, `cron-expression.js`, `Integrations.tsx`, `for/nextjs`, `pipeline-trace` ("Vercel/Netlify build logs require host-level auth"). Customers really are on Vercel; those are supported-platform statements. **Stale self-references — the defect:** the admin console claimed *our* env vars live in Vercel (7 surfaces, all fixed 2026-07-27), and `WatchdogTab` asserted "Vercel Cron runs this automatically every 5 minutes," which is flatly false and is the same gap as KI #41/#79 — nothing schedules it, so watches never ran. **Still open, deliberately NOT touched because both are Boss Rule #8 (public-facing communication):** (a) `website/app/how-it-works/page.tsx:17` — "Everything runs against our managed **Vercel** + Neon stack today" — and `:23` — Runtime: "**Vercel** serverless functions"; (b) `website/app/legal/privacy/page.tsx:263` — "Infrastructure hosted on **Vercel** with SOC 2 Type II compliance." (b) is the serious one: a privacy policy making a factual claim about where customer data is processed, plus a SOC 2 attestation inherited from a host we no longer use. Craig must rule on the wording before either changes. **CLOSED 2026-08-21 — Craig authorized the honesty sweep (production-ready checklist §5).** (a) the how-it-works stack copy had already been corrected in the 2026-08-18 rework ("our own managed host with a Postgres (Neon) queue"); (b) privacy §7 now states dedicated cloud servers (Vultr) + Cloudflare DNS/edge + Neon, with the false SOC 2 Type II claim REMOVED, and the "Vercel, Inc." sub-processor entry replaced by The Constant Company, LLC (Vultr) under the Vultr DPA; terms’ three provider lists now say Vultr; four leftover admin hint strings ("in Vercel env vars") now point at website/.env.local on the deploy box. Attorney review of the DRAFT legal pages is a separate open blocker (checklist §4). | — | RESOLVED 2026-08-21. |
| 94 | **`tests/ai-guardrails-probe.test.js` intermittent file-level failure — ROOT CAUSE FOUND AND FIXED 2026-08-05.** Reproduced at last by running the file 8-way CONCURRENTLY (3 failures / 40 runs; it never fails in 30 *sequential* runs, which is why "under full-suite load" was the only clue anyone ever had). Captured stderr: `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), file srcwinasync.c, line 94` — a **native libuv abort during process teardown**, not a failed assertion. All 22 subtests pass, the process then dies, and node:test attributes the dead process to the file as `test at …:1:1` / `test failed`. **Mechanism:** `probe()` uses global `fetch` (undici), which pools keep-alive sockets in a process-global dispatcher; CLAUDE.md mandates `--test-force-exit`, which calls `process.exit()` the instant the last test finishes, and under CPU contention that lands while libuv is still closing those sockets. Both 2026-07-30 hypotheses were about the HTTP *server* and were correctly disproved — the open handles belonged to the *client*, so no amount of `server.close()` work could ever have fixed it. **Fix:** a `test.after()` hook drains undici's global dispatcher (reached via the well-known symbol, every step optional so a future Node cannot break it) plus one macrotask turn. **Evidence:** 0 failures in 80 concurrent runs post-fix vs 3/40 before — p ≈ 0.002 against the old rate. The other five server-using test files were stress-tested too (18 concurrent runs each, 0 failures); only this file aborts a fetch mid-flight via AbortController, which is what makes it uniquely exposed. | — | RESOLVED — root cause identified, fixed, verified under the conditions that reproduce it. |
| 96 | **No detector exists for the KI #74 / #84 / #95 class (shipped-but-unreachable code), and the obvious way to build one was measured and REJECTED. Recorded so the next session does not repeat the measurement.** Found 2026-07-30. That class has now been found by hand three times, so automating it is the obvious move. `deadCode` already claims "unused exports across JS/TS/Python" and DOES work (141 findings on this repo), but it cannot see this class: `dead-code-index.js` records importers as a flat `importedNames` Set with **no provenance about which file imported**, so an export whose only importer is its own test is indistinguishable from one used in production. Confirmed by running it — neither `try-fix` (#84) nor `fetchPriorArt` (#95) is flagged. **Two candidate signals were implemented and measured against ground truth (the three hand-found instances). BOTH FAILED:** *(A) whole-file test-only* — every importer of a file is a test file. **Fires 217 times and is wrong**: it lists `src/modules/accessibility.js`, `src/modules/ai-guardrails.js` and `src/core/text-lines.js` as dead, all of which are live. Root cause: `registry.js` loads every module by **path string** (`accessibility: '../modules/accessibility.js'`), which no import-graph resolver sees. It did catch #84, but buried in 217 findings of which many are false. *(B) export-level test-only* — a named export of a production-reachable file, imported only from tests. **Fires 28 times and MISSED BOTH known instances** (`fetchPriorArt` → not flagged), while listing `registry.js :: BUILT_IN_MODULES` and `config.js :: DEFAULT_CONFIG` — both obviously live — as candidates. **Nothing was shipped.** A detector that fires 217 times with false positives, or 28 times while missing the exact cases it was designed for, is worse than no detector: per Forbidden #25 a noisy check that blocks the gate is the most damaging kind of finding, and it would have to be believed to be useful. **Why it is hard, and the next avenue:** any honest version needs (1) real module resolution rather than bare-name matching — `src/core/import-graph.js` already does this, records edge KINDS (static/lazy/type) and should be the foundation rather than a fresh naive walker; and (2) an explicit **dynamic-registry pass** that treats a path string appearing in a registry/manifest map as a real edge. Point (2) is the interesting one and generalises well beyond this repo — every plugin architecture, DI container and route table has it, and it is precisely why naive dead-code tools are untrustworthy on real codebases. Getting it right would be a genuine differentiator for `deadCode`, not just a fix. **Do not** re-attempt with name-based matching; that is the measurement above. **THIRD SIGNAL MEASURED AND ALSO REJECTED — same root cause, which is the real lesson here.** A detector for the *option-bag* shape was built: flag a caller passing `{ foo: ... }` to a function whose destructure never mentions `foo` (exactly the KI #95 defect). Run against ground truth — the pre-fix files at `09fe694^` — it found **0**. Reason: the call is `const fn = diagnoseFindingsImpl \|\| require('./nuclear-diagnoser.js').diagnoseFindings; await fn({ ..., priorArt, ... })`. The callee is a **dependency-injected variable**, so name-based resolution cannot reach it. A JSDoc-consistency variant was considered and also fails: the pre-fix `diagnoseFindings` JSDoc did not document `priorArt` either. **All three rejected signals died on the same thing — INDIRECTION.** Signal A died on registry path strings, B on bare-name matching, C on a DI function reference. That is not three coincidences; it is one finding: GateTest's static analysis cannot follow indirection, and indirection is exactly where silently-dropped wiring hides. Any future attempt should treat "resolve indirect call targets (registry maps, DI slots, route tables)" as THE problem to solve, not as an edge case to bolt on afterwards. **What shipped instead, because it actually works:** a CONTRACT TEST. `tests/diagnosis-enricher.test.js` now exercises the enricher against the REAL diagnoser with no injected double, asserting `priorArt` reaches the prompt. Verified by replaying the original bug: it goes red. The seven pre-existing tests on that path all inject `diagnoseFindings: fakeDiagnose`, and a stub accepts whatever it is handed — which is precisely why the drop survived. **Generalisable rule for this repo:** where a seam is crossed by dependency injection, at least one test must cross it for real; otherwise the test suite is asserting the stub's behaviour, not the product's. **FOURTH SIGNAL — SHIPPED, and it works precisely because it resolves nothing.** `tests/jsdoc-options-contract.test.js` compares what ONE function's JSDoc claims to accept against what that SAME function body reads. No cross-file resolution, so the indirection that killed A/B/C cannot apply. It found three real phantom parameters on first run, two of them passed by live callers and discarded — `composePrBody(repoUrl)` from `/api/scan/fix`, `sendGithubCallback(ref)` from the worker tick, and `renderInitialReport(metadata)` (documented, never passed). None had been read since the day it was introduced. Fixed in `f13fa76`. The lesson generalises: **intra-function contract checks are reliable here; inter-function ones are not.** Prefer the former until the dynamic-registry / DI resolution problem above is actually solved. **FIFTH SIGNAL — measured and REJECTED, do not repeat.** The mirror check (a `@returns` documenting an object field the body never produces) fires 3 times on this repo and **all three are false**: they are `decodePng()` in `src/core/visual-diff-engine.js`, which is `return PNG.sync.read(buffer)` — the shape comes from the library, not from a literal in the body. Adding a guard for `return <call>(...)` takes it to zero findings, i.e. no signal at all. So the returns direction is not worth building: unlike parameters, a return shape is usually assembled or delegated rather than written as a literal in the same function. **HALF BUILT 2026-07-30 — the dynamic-registry edge pass now ships, and it works.** The blocker named above ("resolve indirect call targets") turned out to have a tractable first half: a relative-path STRING that resolves to a real project file is an edge, whatever syntax surrounds it. `src/core/import-graph.js` now emits `kind: 'path-literal'` for those. **Measured on this repo before building it:** 150 new edges, and the falsely-unreachable count drops **217 → 102**, with ground truth behaving correctly in both directions — `src/modules/accessibility.js` and `ai-guardrails.js` (live via the registry, previously called dead) are recovered, while `try-fix.js` (KI #84, genuinely unreachable) stays flagged. **Two files still flagged were MY ground truth being wrong, not the signal:** `src/core/text-lines.js` genuinely has no importer in the shipped tree (only tests — I assumed it was live because I use it in throwaway scripts), and `bin/gatetest-mcp.mjs` is a declared package `bin` entrypoint, which by definition has no importers. **`staticGraph` is untouched** — still exactly 941 static edges, so `import-cycle` is provably unaffected; a registry reference is real coupling but cannot form a require-time cycle. Guarded by 5 tests including two NEGATIVE controls (an unresolvable path string, and prose that merely mentions a path, must not invent coupling) and an assertion that no path-literal edge leaks into `staticGraph`. **Still open:** the remaining 102 need the entrypoint exemption (`package.json` `bin`, Next.js route files — `dead-code.js` already has `_isEntryPoint` logic that this signal does not yet use) and honest triage of what is genuinely test-only. Only then is a shippable detector worth attempting; the measurement discipline above still applies — if it is noisy, do not ship it. **STEP 2 MEASURED 2026-07-30 — entrypoint exemption applied, STILL NOT SHIPPABLE, and now we know exactly why.** Using `dead-code.js`'s own `_isEntryPoint` (not a copy, so they cannot drift): of 391 production files with no production importer, 220 are declared entrypoints, leaving **171 candidates**. That is still far too noisy to ship, and the residue is dominated by three identifiable classes rather than being randomly wrong: (1) **126 of the 171 are under `website/app`** — `ENTRYPOINT_DIRS` matches with `rel.startsWith('app/')` against REPO-relative paths, so a *nested* Next.js app dir (`website/app/...`) never matches, even though every `page`/`route`/`layout` in it is an entrypoint by definition; (2) tool configs loaded by their tooling and never imported — `eslint.config.mjs`, `postcss.config.mjs`, `next.config.ts`, `playwright.config.ts`, `instrumentation.ts`, `next-env.d.ts`; (3) deliberately-standalone fixture corpora — `reliability-corpus/`, `benchmarks/bench-target/`, `arena-scaffold/`. **Checked and found NOT to be a bug in the shipped module:** the nested-app-dir limitation causes no false positives in `deadCode` today, because it reports **0** orphaned-file findings on this repo — every candidate is either an entrypoint or has its exports used. Verified the rule is not merely inert with a POSITIVE CONTROL: a planted unimported module in a scratch project IS flagged (`dead-code:unused-export`). So there was nothing to fix in `deadCode`, and the hypothesis that there was is recorded here so nobody re-derives it. **Remaining work before any detector ships:** make entrypoint matching segment-aware so nested app dirs count, exempt tool configs by convention, and exclude fixture corpora — then re-measure. If the residue is not small AND hand-verified precise, do not ship it; three passes have each improved the signal without making it trustworthy. **SHIPPED 2026-09-05 — the third pass made it trustworthy, and the reason is the one the earlier passes named: resolve the indirection.** Measured first on this repo with the entrypoint exemption applied: 28 files with no production importer, and hand-tracing them found five resolution gaps in `src/core/import-graph.js`, not five kinds of dead code — tsconfig `paths` aliases (`@lib/*`, six live files under `lib/`), a `.js` specifier written for a `.ts` on disk (TypeScript NodeNext — 1,128 false orphans on nest until it was fixed), the closing line of a multi-line `import {…} from` (five live website modules), workspace package names with `exports`-map subpaths (prisma), root-relative path strings (`path.join(ROOT, 'src/…')`), plus `baseUrl`-relative bare specifiers (Angular) and `.mdx` importers. Every one of those now resolves through **one definition**, `src/core/module-resolution.js` (extracted from the dead-code extractor, which had grown its own alias loader — Doctrine §4), and `deadCode`'s orphan-file rule reads the import graph instead of its private index. Entrypoints have one home too, `src/core/entrypoints.js`: segment-aware directories (not `app` — a Next app dir holds ordinary components; the module's own positive control caught that), tool configs, hooks, browser assets, fixture and sample trees, and whatever any package.json names as main / bin / exports / a script argument, with a compiled target mapped to its source. New edge kinds (`alias`, `workspace`, `multiline`, `ts-esm`, root `path-literal`) never enter `staticGraph`, so `importCycle` sees exactly the edges it saw before. **That invariant was tested by accident before it was tested on purpose:** the first cut let the `.js`-for-`.ts` swap into static resolution, and the corpus run answered with 15 new `import-cycle` findings on nest and 2 on apollo-server — real cycles through barrel `index.ts` files and `.interface.ts` imports that TypeScript elides at compile time, which the cycle rule cannot yet tell from runtime cycles. So cycles through any of these shapes were invisible to `importCycle` until the elision work landed the same day (below). **Type-only elision shipped 2026-09-05 — `importCycle` now sees NodeNext projects, and the cycles it used to block on were never load-time.** `src/core/import-elision.js` classifies every import the way tsc / esbuild / swc emit it: `type` (every binding used only in type positions — elided, no edge), `load` (a binding read at module evaluation — top level, class heritage, decorator, static or enum initialiser), or `deferred` (read only inside function / method / arrow bodies, instance-field initialisers or parameter defaults — the ESM shape of a function-scoped `require`). It is a token scanner with a bracket stack over `src/core/source-strip.js` (the one string/comment/regex stripper, extracted from `syntax.js` so two strippers cannot disagree about where a template literal ends) and `src/core/ts-tokens.js`; where it is unsure it keeps the binding as a value use, so a wrong answer keeps an edge rather than inventing an elision. Elision is off under `verbatimModuleSyntax` / `preserveValueImports` / `importsNotUsedAsValues: preserve`, exactly as in tsc. The graph now has a `loadGraph` (the `error` rule) and a `runtimeGraph` (adds deferred edges; a wholly-deferred SCC is `import-cycle:cycle-deferred` at `warning`); the summary says what was not checked (JSX files keep every import as load-time; `emitDecoratorMetadata` class-typed annotations are invisible without type information). **Measured, old engine → new, on ten corpus repos:** nest 0 → 10 (all deferred warnings — the barrel and `.interface.ts` cycles), apollo-server 0 → 1 (deferred), zod 0 → 1 (deferred); hono 4 errors → 4 deferred warnings, prisma 3 errors → 5 deferred warnings, trpc 1 error → 0 (both edges were `import { type X }` — elided, the cycle never existed in emitted JS); got / cleanarch / fastify / express 0 → 0. Hand-checked: hono `dom/render.ts` reads `STASH_EFFECT` only inside `render`'s callbacks and `hooks/index.ts` reads `buildDataStack` / `update` only inside hook bodies; prisma's `runner-deps.ts` reads `MongoControlAdapterImpl` in a parameter default and `mongo-control-adapter.ts` reads `extractDb` inside a method; nest's `filter-log-levels.util.ts` reads `LOG_LEVELS` inside `filterLogLevels`. Every cycle the old rule blocked on was of this kind and every one ships — the rule was the defendant, so the corpus ceilings ratchet down (hono 27 → 23, prisma 16 → 13, trpc 8 → 7). Our own scanner then reviewed the branch and reported a hallucinated package named `…` from a trailing comment in `ts-tokens.js`; `aiHallucination` now harvests imports from the masked source (self 67 → 33 warnings, all multi-line template fixtures). Cost (Doctrine §14): the elision scan tokenised every file — importCycle nest 0.4s → 1.0s, prisma 3.2s → 6.1s — paid down the same day: elision can only remove edges, so the use-scan now runs only for files inside a strongly connected component of the unscanned graph (prisma 14 of 4,551 files, nest 156 of 1,914) and a `.d.ts` import is type-level without a scan; the string/comment stripper became slice-based (2.6x); cold graph build prisma 7.4s → 5.1s, nest 1.0s → 0.65s with identical cycle sets. The import graph's `require` / `import()` / path-literal line loop then moved onto the same stripper (it had its own `//`-only line stripper): 82 edges gone on this repo, 65 on prisma, 5 on fastify, 1 on NodeGoat — every one a `require` or path string inside a doc comment, a commented-out block (NodeGoat's `profile-dao.js` fix) or a JSDoc `import('../fastify')` type reference; cycle sets and orphan counts identical. The stripper rewrite was verified byte-for-byte over 9,751 corpus files and found two defects in the old character machine — a line comment inside a template hole blanked the rest of the file (trpc's `BlogPostPage/Metadata/index.tsx` lost every import below it), and a backslash-newline moved line numbers — both now control pairs. **Measured on the twenty corpus repositories, JS/TS orphan findings old → new: 375 → 20** (express 1→0, fastify 7→0, rails 5→0, apollo-server 3→0, trpc 97→6, prisma 171→2, nest 54→3, zod 27→4, hono 3→1, got 1→1, CleanArchitecture 6→3); what remained was a Docusaurus `@site` alias with no tsconfig (trpc's `www`), files named by `angular.json` rather than a package.json (CleanArchitecture), zod's `treeshake/` scripts, and a handful of plausibly real orphans — the first two are conventions and shipped later the same day: `@site/*` resolves to the directory holding a `docusaurus.config.*` (the tsconfig that declares it lives in node_modules), and every source-extension string under `angular.json`'s `architect` (browser / server entry, polyfills, scripts, `fileReplacements`) is a manifest entrypoint; trpc 6 → 3 and CleanArchitecture 3 → 2, and every file still reported on either is mentioned by nothing in its repository. Python was untouched in that PR (#443): django 368→351 and flask 17→10 moved only through the entrypoint rules, because the import graph was JS/TS-only and Python reachability still ran on the extractor's index — which fed `.config` and `flask.helpers` through the JS resolver and called every package file an orphan. **Python shipped the same day (KI #96, Python side): `src/core/python-imports.js` is the one definition of what a Python specifier resolves to** — relative imports with N dots (`from . import helpers` reads the sibling file, not just the package), absolute imports on the roots an interpreter sees (project root, `src/`, the parent of the importer's top-level `__init__.py` chain), `import pkg.sub.mod`, package → `__init__.py`, and dotted string literals that name a real module (`INSTALLED_APPS`, `AUTH_USER_MODEL`, `include('app.urls')`, `"…views.%s"`) as `path-literal` edges, mirroring the JS registry-string rule; a string that resolves to nothing is not an edge. `deadCode` reads it through the same `productionImporters` map as JS, and the index's `referencedFiles` set — write-only once nothing backed the rule with it — is gone. Python test files (`test_*.py`, `*_test.py`, `tests.py`, `conftest.py`) are not production readers. Framework-loaded conventions joined `src/core/entrypoints.js` with the loading rule beside each name: `apps.py`, `models.py`, `admin.py`, `urls.py`, `settings.py`, `wsgi.py` / `asgi.py`, `app.py`, `tasks.py`, `middleware.py`, and `.py`-only directories `templatetags/`, `backends/`, `middleware/`, `management/commands/` (13 of django's 23 post-resolver orphans were `import_string(settings.X)` plug-points). **Measured: flask 10 → 0, django 351 → 9; all eighteen other corpus repos unchanged; corpus blocking counts at ceilings.** The nine django files left (`contrib/auth/mixins.py`, `contrib/messages/views.py`, `contrib/postgres/operations.py`, …) have no production reader inside django because they are a library's public surface consumed by downstream projects — the same shape as got's `options-to-url.ts` on the JS side. That is literally what the rule reports, and "is this repo a library and is this file its public surface" is a separate move, not a patch here. Cost: one extra read of every `.py` file for the Python graph — django's deadCode module time 1.4s → 2.2s. **Closed the same day (#447):** the canonical `TEST_PATH_RE` now carries the Python runner basenames (`test_*.py`, `*_test.py`, `tests.py`, `conftest.py` — not bare `test.py`: pytest never collects it and django's `manage.py test` command lives in one), measured first (one django file reclassified, finding sets byte-identical, a seven-file probe as the positive control), and `deadCode` reads `_isTestPath` instead of its own `TEST_FILE_RE` — a second definition under another name that the canonical guard could not see; the guard now matches the shape (any `TEST_PATH_RE`, `TEST_FILE_RE` or `TEST_DIR_RE` declaration), not the label, and on first run found two more: `flakyTests` (which therefore never scanned django's `js_tests/` or hono's `runtime-tests/`) and `typescriptStrictness` (which held `tests/foo.ts` to the production bar while `foo.test.ts` was exempt) — both migrated in the same PR. Dropping `test.py` from the test set moved django's orphan residue 9 → 10: `contrib/messages/test.py` is the public `MessagesTestMixin`, the same downstream-consumed-surface shape as the other nine. **The detector's first catch on this repository — 24 files nobody outside tests imports, each confirmed by grep (the rule is `warning`, so the gate stays green):** `src/core/ide-setup.js`, `src/core/pr-pruner.js`, `src/scanners/continuous-scanner.js`, `website/app/components/AIBuilderHandoff.tsx`, `website/app/components/AiNative.tsx`, `website/app/components/AuthModal.tsx`, `website/app/components/ComingSoon.tsx`, `website/app/components/Comparison.tsx`, `website/app/components/Cta.tsx`, `website/app/components/DiffViewer.tsx`, `website/app/components/FixSelectionPanel.tsx`, `website/app/components/GateRules.tsx`, `website/app/components/HowItWorks.tsx`, `website/app/components/Install.tsx`, `website/app/components/Integrations.tsx`, `website/app/components/ModuleRegistry.tsx`, `website/app/components/Modules.tsx`, `website/app/components/Problem.tsx`, `website/app/components/SimulationMatrix.tsx`, `website/app/components/WebsiteCheckerInput.tsx`, `website/app/lib/cn.ts`, `website/app/lib/pii-flow-tracer.js`, `website/app/lib/scan-modules/infra.ts`, `website/app/lib/scoring.ts`. `packages/mcp-server/nuclear-diagnoser.js` and `pr-composer.js` are stale copies of `website/app/lib/` (the `sync-lib` script is the canonical copy path) and are kept out of the report only by the workspace-surface rule. Deleting these is a separate PR so the list is reviewed, not slipped in. | MEDIUM | SHIPPED (rule + one-definition resolution + entrypoints, #443; 24 self-orphans deleted, #444; Python reachability, `python-imports.js`). `TEST_PATH_RE` Python basenames (#447) and importCycle type-only elision both shipped 2026-09-05. **`dependencyReachability` joined the one graph the same day:** it had a third definition of "what does this file import" (a regex over raw text, walker capped at 4,000 files — prisma's last 551 were never read) and harvested package names from doc-comment examples, prompt strings, template literals and commented-out code. The graph now exposes `externals` per file, read from the same statements and masked text as the edges; production package sets old → new, every removal hand-checked at its line: this repo 87 → 43, prisma 141 → 119, nest 97 → 94, trpc 91 → 82, NodeGoat 22 → 16 (the commented-out A6 fix and security middleware), fastify 18 → 16, express 41 → 40, got 13 → 12, zod 8 → 7, hono 5 → 0, apollo-server unchanged. **`aiHallucination` followed:** its own masked-text harvester was a second copy of the graph's line loop with a tsconfig `paths` reader of its own (a third alias loader), read one line at a time so it could not see a multi-line import, a re-export or a dynamic `import()`, and reported a Deno `npm:` or `cloudflare:` specifier and an Angular `baseUrl`-relative `src/app/…` as packages named `npm:x` and `src`. It now reads `externals` over its own file set (`_collectFiles` stays the one answer to which files a module sees) and reports what the graph never read as NOT CHECKED (trpc: 82 files under `examples/.experimental` and `.test`, zod's `.configs/rollup.config.js` — the walker skips dot-directories, a separate cause). Measured, unknown-package findings old → new: cleanarch 6 → 0 (all `src`), hono 14 → 7 (Deno `npm:` benchmarks), zod 4 → 0 (the four rollup plugins live under `.configs/`, now not-checked rather than silent), trpc 31 → 13 (seventeen `@docusaurus/*` virtual modules provided by the declared `@docusaurus/core`; `cloudflare:workers`; three `import type … from 'aws-lambda'` satisfied by `@types/aws-lambda` — two more of those surface at `info` in `packages/tests`, where the types package is only a sibling's devDependency), apollo-server 35 → 37 (two real undeclared imports the old regex could not parse: a multi-line `@jest/globals` and a dynamic `@yaacovcr/transform`), this repo 23 → 22 and prisma 3 → 2 (the same package reported once per file, at its strongest use — a value import outranks a type import), express / fastify / NodeGoat / got / nest unchanged. Nothing open on this row. |
| 97 | **PRODUCTION WAS 66 COMMITS STALE — DEPLOYED 2026-08-05.** Live `/api/platform-status` now reports v1.61.0 at main's tip; `/docs/configuration` 200s, `/pricing` says 121 modules, `/github/setup` discloses the real scopes. **Root cause was not neglect — the deploy script could not work.** Three independent defects, each sufficient alone: (a) piping `systemctl list-unit-files` into `grep -q` under `set -o pipefail` is false EXACTLY when it matches, because `grep -q` exits early, `systemctl` takes SIGPIPE (141), and pipefail reports 141 — so the restart step had never fired on any host under any unit name; (b) the clean-tree guard aborted every run after the first, because `npm install` and the website prebuild dirty tracked files (`package-lock.json`, `build-info.json`) *after* the guard runs; (c) the box runs `gatetest-web.service`, not `gatetest.service`. Fixed in `3bd67ec0`, `54552a5f`, `96df6c52`. | — | RESOLVED — deployed and verified live. |
| 98 | **The scan queue never drained — `column q.host does not exist`. Found 2026-08-05 by probing the live tick endpoint after deploying.** `POST /api/scan/worker/tick` answered **HTTP 200** with `{"ok":false,"reclaimed":0,"error":"column q.host does not exist"}`. Production's `scan_queue` predated the dual-host `host` column. `ensureScanQueueTable()` ships the idempotent `ADD COLUMN IF NOT EXISTS`, but was only called from `/api/db/init` and the GitHub callback — the ENQUEUE path migrated itself, the CONSUME path did not. So the worker failed on every tick and reported it under a 200, invisible to any status-code health check. The worker now ensures the schema before claiming. Fixed `d3fe3738`; verified live: `{"ok":true,"idle":true,"reclaimed":0}`. **Lesson:** a self-migrating writer plus a non-migrating reader is a silent split-brain; migrate on both sides. | — | RESOLVED — fixed and verified in production. |
| 100 | **NO WORKING GITHUB CREDENTIAL EXISTS ON THE PRODUCTION BOX — every stored token returns 401 "Bad credentials". Found 2026-08-05 by the first end-to-end pipeline test ever run.** A signed push event was fired at the public `/api/webhook` (HMAC verified, enqueued as `scan_queue` row 1 — the first row the production table has ever held; the enqueue-kick claimed it instantly and the systemd timer handled the retry cadence correctly). The scan then failed: `fetchTree` got 401 because `GITHUB_TOKEN` in `website/.env.local` is dead — as is the copy in `.env.vercel` and every `.env.local.bak-*` (all tested directly against the GitHub API from the box). The box's `gh` CLI is not logged in and there is no `.git-credentials`. **Consequence: even after the webhook URL is fixed (KI #99), every scan fails at repo fetch, and every commit-status / PR-comment callback fails the same way — the entire GitHub-facing half of the product has had no working credential for an unknown period.** Nothing noticed because nothing ever consumed the queue until today (KI #41/#98). An automated fix was correctly blocked: moving a credential from Craig's dev machine to the box is a credential-exfiltration pattern the tool refuses, and rightly so. **Craig, two options (5 min):** (a) durable — paste `GITHUB_APP_ID` + `GITHUB_APP_PRIVATE_KEY` into `website/.env.local` (the code already mints installation tokens: `website/app/lib/github-app.ts`); (b) quick — mint a fresh PAT with repo scope and replace `GITHUB_TOKEN`. Then `systemctl restart gatetest-web` and watch row 1 retry to completion. Note for the payload contract: real webhooks carry the canonical `crclabs-hq/GateTest` name; the `ccantynz-alt/gatetest` alias 301s at the API (fetch follows redirects, so stale-name jobs still work once a token exists). | **CRITICAL** | **RESOLVED 2026-09-10** — the real private key for the LIVE App `gatetest-hq` (3766251) is on the box as `GATETEST_APP_ID` + `GATETEST_PRIVATE_KEY`, and `scripts/ops/fire-test-webhook.js` completed end to end through it. Move to `docs/HISTORY.md` on the next sweep. |
| 101 | **THE FREE SCAN IS DEAD IN PRODUCTION FOR EVERY REPO, AND THE MONITOR THAT EXISTS TO CATCH THIS REPORTED THE SITE 10/11 HEALTHY THROUGHOUT. Found 2026-08-16 by probing the live site while answering "is this ready for public release?".** Measured against `https://gatetest.io`: `POST /api/scan/preview` returns `"appears to be empty or unreachable"` for `expressjs/express`, `vercel/next.js`, `jonschlinkert/is-odd` and our own public repo; `/playground` streams all 121 module names and then dies with `Cannot access expressjs/express — empty tree`. **This is the entire top of the funnel — a visitor arriving today is told THEIR repository is broken and leaves.** Root cause is KI #100's dead credential surfacing through two silent swallows in `website/app/lib/gluecron-client.ts`: `if (ghRes.ok)` skipped the 401 without recording it, and the Gluecron fallback's `return { paths: [] }` turned an unreadable tree into an empty one, which every caller renders as "this repo has no files". **Fixed in `3a9437bd`** — the failure now throws with the real cause and `describeGithubTreeFailure()` names a 401 as *our* configuration, "not your repository". **The credential itself is still Craig's to replace (KI #100 / `GATETEST_PRIVATE_KEY` placeholder), and the fix cannot reach production until `BOX_SSH_KEY`/`BOX_SSH_HOST` exist (see `deploy-box.yml`) — production is serving `ff0fe9b3`, built 2026-08-06.** Secondary finding, arguably the more important one: `readiness-probe.yml` had failed **100 consecutive scheduled runs over 5 days** and still missed this, because (a) it never ran the product, (b) `deploy/fresh` only asserted a commit stamp *existed* so a 10-day-old build passed a check named "fresh", and (c) it read `/api/status`'s `missing_*` lists but not `invalid_placeholders`, the field naming the dead key all along. All three closed and regression-tested; the summary now reports **PRODUCT BROKEN** distinctly from misconfiguration so a new failure stays legible inside a familiar red. | **CRITICAL** | **2026-08-16 UPDATE — deploy half RESOLVED.** `BOX_SSH_KEY`/`BOX_SSH_HOST` are set, Craig authorised the deploy key on the box, and the first successful automated deploy landed: production now serves `9244d8e5` (`deploy/fresh` green, 0.0d old) after 10 days stuck on `ff0fe9b3`. The engine fix is live and verified — `POST /api/scan/preview` now answers *"Could not read the file tree for expressjs/express: GateTest's git-host credential was rejected (401 Bad credentials) — this is our configuration, not your repository"* instead of blaming the customer's repo. Legal notes (KI-adjacent) also shipped: 0 rendered `[DRAFT` blocks on `/legal/terms` and `/legal/privacy`, banner retained. Fixed en route: the SSH step targeted `$HOME/gatetest` = the stale `/root/gatetest`, not the live `/opt/gatetest`. **Still OPEN on one thing only: `GATETEST_PRIVATE_KEY` is still the pasted doc example, so the 401 persists and `product/scan` stays red.** Craig action — replace it in `/opt/gatetest/website/.env.local` and `systemctl restart gatetest-web`; confirm the .pem comes from app_id 3766251 (`gatetest-hq`, `crclabs-hq` org) — the LIVE App (this note had the two Apps backwards until 2026-09-10). **2026-08-18 UPDATE — PRODUCT HALF RESOLVED WITHOUT THE KEY.** Public repos are now read through an anonymous archive download (`repo-snapshot.js`, commit `b0b45c25`); `POST /api/scan/preview` returns findings for expressjs/express in production (verified 04:37Z), the playground stream completes. The dead `GATETEST_PRIVATE_KEY` still blocks GitHub App auth (statuses/PR comments/private repos) — that part stays Craig's. **2026-09-10 — KEY RESOLVED:** `GATETEST_APP_ID=3766251` + the real `.pem` are on the box and `fire-test-webhook` completed end to end. What still gates commit statuses and the auto-fix branch is the App's own grants (Contents at Read, no Commit statuses scope on 3766251) — tracked under #29 and the pre-submit checklist, audited live by `scripts/marketplace-preflight.js`. |
| 108 | **`action.yml` swallows exit codes — nine error-severity `bash-safety` findings, invisible until 2026-09-05.** `bash-safety` scanned only the first line of each multi-line `run: \|` block (fixed with the one-stripper PR, control pair in `tests/bash-safety.test.js`); once every line was read this repo showed 42 error-severity swallows. 33 were fixed in that PR (dogfood, trainer-nightly, flywheel-train, and the `npm ci \|\| npm install \|\| true` install fallback in the three `integrations/github-actions/*.yml` — now an explicit `::error::` + `exit 1`, stricter, flagged for Craig's acknowledgement). What remains is the Marketplace action: `action.yml:153` the same install fallback, `:220` / `:233` two `git fetch … 2>/dev/null \|\| true` whose failure is only discovered later, `:354` / `:424` / `:457` three `node scripts/post-* \|\| true` that hide a crashed PR-comment / suggestion poster. Each wants the outcome recorded (`&& rc=0 \|\| rc=$?` + a `::warning::`), tested against a real PR, and shipped with the Marketplace sync test green. Until then the full-suite gate on this repository is BLOCKED by its own `action.yml` (the quick suite CI runs does not include `bashSafety`). **RESOLVED 2026-09-05 (the PR after #458):** the install fallback ends in an explicit `::error::` + `exit 1`; the two `git fetch` fallbacks are `if ! git fetch …; then echo "::warning::…falls back to a full scan"; fi` with git's own stderr kept; the three posters capture `rc` and annotate a crash with `::warning::` while still `exit 0` (a comment poster must never fail the gate). `tests/action-yml.test.js` pins both: no `\|\| true` in any run block, and each poster still exits 0 and records a crash. bash-safety on this repository: 0 error-severity findings; the full-suite gate on our own tree passes again. | HIGH | RESOLVED — `action.yml` clean; `tests/action-yml.test.js` + `tests/infra-oracles.test.js` keep it so. |
| 114 | **The "assertion was removed from a test" diff-pattern rule fires on a modified-line pair whose `+` side carries a strict-superset assertion** (found 2026-10-05 by our own scanner on #965/#966; the fixtures are on those PRs' resolved threads). A `-` line `assert.equal(a, b)` replaced by a `+` line that asserts everything the old one did and more reads as "an assertion was deleted". The rule should pair each removed assertion with the added lines of the same hunk and stay quiet when an added line is a superset. | LOW | RESOLVED 2026-10-05 — `fake-fix-detector` treats a removed assertion/test with a same-call replacement on the adjacent `+` side as modified, not removed; control pair in `tests/fake-fix-detector.test.js` (real removal fires; superset rewrite quiet). Shipped with the dogfood-FP batch, corpus 20/20 before merge. |
| 115 | **`src/core/import-graph.js` does not resolve `require(path.join(<dir>, 'literal', 'literal'))`.** `vscode-extension/engine/usage-meter.js`, whose sole consumer `extension.ts` loads it through exactly that idiom, therefore reads as shipped-but-unreachable (found 2026-10-05 by our own scanner on #965/#966; fixtures on those PRs' resolved threads). Teach the graph to fold a `path.join` / `path.resolve` whose arguments are one identifier-rooted directory plus string literals, with a control pair (the folded call resolves; a dynamic argument still does not). | LOW | RESOLVED 2026-10-05 — `module-resolution.js` `ancestorHit`: a `require(path.join(<unknown base>, 'lit', ..., 'lit'))` resolves by its literal tail (>=2 segments) against the importer's ancestors, only when the file exists, never outside the project root — a wrong base cannot invent an edge. Control pair in `tests/import-graph.test.js` (usage-meter.js reached; a genuinely orphaned file still fires); determinism + corpus run before merge. |
| 117 | **`raceCondition` fs-toctou fired on test-file assertion/cleanup idioms** (our own scanner on #969/#971: `assert.ok(!fs.existsSync(fp))`, `existsSync ? readFileSync : []`, exists+rm cleanup in `finally` — single-threaded node:test on a per-test temp path, no second process). Fixed 2026-10-05: in files the module's own `_isTestPath` classifies as tests, an exists-check on a bare local identifier is quiet; computed paths, `stat`-class checks (the symlink-race vector) and every non-test file keep their findings. Control pair in `tests/race-condition.test.js`. | LOW | RESOLVED 2026-10-05 — shipped with the dogfood-FP batch. |
| 118 | **`flakyTests` real-clock on `tests/legal-facts.test.js:154` — the RULE WAS RIGHT.** The security.txt expiry assertion measured against `Date.now()`: a time bomb that would have turned every unrelated PR red near 2026-12-31 with no code changed. Fixed the TEST, not the rule (2026-10-05): days-left measured from a pinned review date that moves when the file is renewed, plus an RFC 9116 under-a-year bound. Recorded because a dogfood finding that confirms the rule is as valuable as one that indicts it (Doctrine #9: one defendant, either way). | LOW | RESOLVED 2026-10-05 — test fixed; rule unchanged. |
| 116 | **Move 51's local-surface writers — all four named gaps closed (2026-10-05).** ~~(1) the editor worker never recorded~~ — `engine-worker.js` now calls `engine-bridge.recordEditorScan` after `runSuite` (the engine's own `recordScanFindings`, notice and uploader; consent-gated there; surface `vscode`), and `extension.ts` starts the scan worker with `env: bridge.editorScanEnv()`; control pair in `tests/scan-telemetry.test.js` and the real worker in `tests/heavy/vscode-extension-engine-worker.test.js` (telemetry on: one `vscode` record; `GATETEST_NO_TELEMETRY=1`: none, and the summary says `opted-out`). ~~(2) `gtmcp_` keys booked no rows~~ — `authenticateMcpKey` / `authenticateTelemetryKey` in `website/app/lib/api-key.ts` resolve an active MCP subscription key (via `mcp-subscription-store.findByApiKey`) to the same `em:` identity; `authenticateApiKey` is unchanged and still rejects `gtmcp_` (pinned); unknown, canceled and past_due keys behave like an invalid `gt_live_` key (telemetry accepted, no row). ~~(3) disclosure~~ — the first-run notice and `--telemetry-status` say that `GATETEST_API_KEY` also records scan counts to the account's usage meter, and the privacy page's Telemetry paragraph says the same (plus the per-scan id and the wider source list), its env name read from `legal/_facts.js` and pinned to the uploader by `tests/legal-facts.test.js`. ~~(4) a re-sent batch could double-book~~ — each record carries a random `eventId` (UUID, `scan-telemetry.js`; sanitizer keeps only a UUID); `usage_events.source_event_id` + a unique partial index per account + `ON CONFLICT DO NOTHING`; the same record uploaded twice books one row, reported as `duplicates`. Records from older clients carry no id and are booked as before. | MEDIUM | RESOLVED 2026-10-05 |
| 112 | **Production still holds a dead `GITHUB_TOKEN`, and the playground's fallback path uses it.** **RESOLVED 2026-10-28 by GT-F.67 (PR 7329, merged as 196a9f90):** a 404 from the anonymous archive is final, the box-wide token is never sent after it, and the customer reads "repository not found" (typed RepoNotFoundError, scan-error code repo-not-found); a caller token 401/403 stays an honest auth error. Removing the dead token from the box env remains the operator's. Original record: Found 2026-10-03 by the end-to-end walk of gatetest.io. A free scan of a NONEXISTENT public repo answered *"GateTest's git-host credential was rejected (401 Bad credentials) — this is our configuration"*. Public repos read through the anonymous archive (`repo-snapshot.js`), so ordinary free scans work. When the archive misses, `website/app/lib/gluecron-client.ts:59/190` falls back to `GITHUB_TOKEN` / `GATETEST_GITHUB_TOKEN`, and that token is dead on the box. The App key fixed in KI #100 is a different credential. Effect: a typo'd repo name gets a message blaming our configuration instead of "repository not found", and any path that really needs the token (private repos without the App installed) fails. | MEDIUM | OPEN — **Craig action:** remove `GITHUB_TOKEN` / `GATETEST_GITHUB_TOKEN` from the box env if the App installation token covers every path, or replace it with a live token (settings / env file on the box, never chat). Code follow-up: when the archive returns 404 for a public repo, answer "not found" without trying the token. **Plan: GT-F.67.** |

Retired row, verbatim:

| # | Issue | Severity | Status |
|---|-------|----------|--------|
| 39 | **BYOK × $29/mo MCP gate** — does a BYOK user (own Anthropic key funds the AI calls) still need the `gtmcp_` subscription for premium tools? Shipped default: yes, gate stays (removing it is a pricing change → Boss Rule). Asked 2026-07-10, unanswered. | MEDIUM | Craig decision. |

**2026-12-10 — Known Issue 122 resolved (GT-F.118, PR 11832):** the No-Slop Gate price fact landed in `support-facts.json`. Row as it stood in `docs/ROADMAP.md` before it moved: | 122 | **`support-facts.json` carries no price fact for the No-Slop Gate ($49/mo, ADR-011).** `scripts/generate-support-facts.js` derives prices from `checkout-tiers.ts`, and adding the SKU there broke four support-retrieval tests: `support-default-deny` expects `price.` ids, and `retrieval-routing` and `retrieval-heldout` dropped to 65 and 77 against a floor of 66. The support assistant's labelled question sets and money classification need relabelling before the SKU can be added; until then the assistant does not know the price. **Fix plan:** relabel the question sets and the money classification for the new SKU, add it to `checkout-tiers.ts`, regenerate `support-facts.json`, and run the four support tests plus `tests/support-*.test.js`. |
---

## Moved from CLAUDE.md on 2026-10-27

GT-P.4a rewrote `CLAUDE.md` from 914 lines into a short current-truth rulebook. Nothing was deleted: the complete previous text is preserved below, verbatim, from Gluecron `main` at `e3bdd76a`. It holds the per-version changelogs (v1.61.0, v1.62.0), the dated state records (2026-09-05, 2026-09-14), the dated narrative inside the Sync Rule, Strategic Direction and Deployment sections, the old checklists, and the wording of rules that now live, shortened, in `CLAUDE.md`.

**This block is a record, not a rulebook.** Where it disagrees with `CLAUDE.md`, `CLAUDE.md` wins. It is fenced so its headings do not become headings of this file. Two edits were made to the verbatim text, both so the merge-time scan stays quiet: the two call-shaped `eval` tokens in the Quality Bar checklist now read "eval of strings". The old "two agents at once" rule (Usage Doctrine, Meter 1, rule 2) is in this block; Craig withdrew it on 2026-10-27 and `CLAUDE.md` carries his words.

````markdown
# GATETEST — THE BIBLE

> **This document is the single source of truth for GateTest.**
> **Read it FIRST. Reference it ALWAYS. Violate it NEVER.**

---

## THE PRIME DIRECTIVE

**GateTest kills SonarQube. GateTest kills Snyk. GateTest kills every fragmented QA tool.**

Code quality has never been unified. Teams duct-tape 10+ tools together — different configs, different dashboards, different billing. We are the unification. There is no second place. We dominate or we die. Every line of code, every component, every decision, every commit must serve this mission.

**The standard:** 80-90% ahead of every competitor at all times. Not 10%. Not 30%. Eighty to ninety percent.

If a competitor closes the gap, we accelerate. If new technology threatens our lead, we absorb it. We are not in a race — we are lapping the field.

---

## THE BIBLE RULE

**Before ANY new build, ANY refactor, ANY significant change — READ THIS FILE FIRST.**

This file is read at the start of every session. It is referenced before every architectural decision. It is updated at the end of every session. No work happens outside the framework defined here.

**No scatter-gun. No drift. No "just this once." No chicken scratchings.** Every action ties back to this document.

### The Bible's library — where the detail lives

The Bible holds **rules + current truth only**. Deep reference material lives in `docs/` — read the one that matches your task BEFORE building:

| File | Read it when... |
|---|---|
| `docs/plans/build-plan.json` | **The live build plan** (2026-10-26): the machine-checked ledger of every open item, phase and decision — pick work from it, flip your item's status in the same PR, title the PR `[GT-x.y]`; where it disagrees with any other doc on status, the ledger wins. Reasons in `docs/BUILD-PLAN.md`; checked by `tests/build-plan.test.js` |
| `docs/ARCHITECTURE.md` | Touching the stack, module system, stateless control-plane rules, key files, or env vars |
| `docs/MODULES.md` | Adding/changing a module, or writing competitive/marketing copy about module coverage |
| `docs/ROADMAP.md` | Picking up new work — evolution tiers, Inclusive Agentic QA spec, **open Known Issues**, remote-MCP distribution plan |
| `docs/HISTORY.md` | Wondering whether something was already built/decided — completed build plans, all version changelogs, resolved Known Issues |
| `docs/DOCTRINE.md` | Before touching the engine or a rule — the fourteen working principles, each with the defect that proved it and the method that prevents it |
| `docs/ENGINEERING_STANDARD.md` | Before opening ANY PR — the estate-wide rules (Craig 2026-10-10; §8 accounts-are-interchangeable added 2026-10-11) mapped to this repo's gate; the five-section PR evidence contract; daily numbers in `docs/DAILY-NUMBERS.md`; §9 the Mandatory Engineering Operating System (Craig 2026-10-19: no bolt-on patches, plan first, 10-year architecture, hardening, two-turn design for major capabilities) |
| `docs/THE-FIFTY.md` | Picking up new work — the current fifty-move plan with status and evidence per move; the work queue |

**Session-start rule:** read this file end to end, then `docs/DOCTRINE.md`, then **`docs/ENGINEERING_STANDARD.md` (Craig's estate-wide bar, 2026-10-10 — the PR evidence contract, deployed-and-PROVEN, daily numbers)**, then `docs/THE-FIFTY.md` and the Known Issues in `docs/ROADMAP.md` for open work. Never re-implement something without checking `docs/HISTORY.md` first.

---

## THE SYNC RULE (Craig 2026-07-30, extended 2026-08-05, STRICT)

**"All changes must reflect on the website at the same time."** (2026-07-30)
**"Whatever we do we have to be in sync with the website and our GitHub
Marketplace listing and Marketplace app."** (2026-08-05)

There are **four** surfaces that describe this product, and they move together
in the SAME commit:

| # | Surface | Lives in | Enforced by |
|---|---|---|---|
| 1 | **The engine** | `src/`, `bin/` | it *is* the truth |
| 2 | **The website** | `website/app/` | `tests/module-count-sync.test.js` |
| 3 | **The Marketplace listing** | `integrations/marketplace/listing.md` | `tests/marketplace-sync.test.js` |
| 4 | **The Marketplace App config** | GitHub, not this repo | `tests/marketplace-sync.test.js` + `scripts/marketplace-preflight.js` |

Surface 4 is the dangerous one: **it lives on github.com and cannot be edited
from this repo.** A commit can therefore leave it stale without any local
signal. So the rule for surface 4 is: when a change alters what the App needs
(a new API call, a new webhook event, a changed URL), **declare it in
`src/core/github-app-permissions.js` in that same commit** — the test then
fails until the listing and install page agree, and the preflight script checks
the live App the next time it runs with `gh` authenticated. Anything still
needing Craig's hands goes in `docs/marketplace/CRAIG-PRE-SUBMIT-CHECKLIST.md`,
not a code comment.

Never ship a product change and leave a surface describing the old product;
never defer copy to "a later pass."

**Why:** the site is the product's only public description. A gap between what
ships and what the site claims is a correctness bug in the customer's view of the
product, not a cosmetic follow-up.

**This overrides the instinct to defer counts and capability copy to Craig under
Boss Rule #8.** Factual sync — module counts, capability lists, what a tier
includes — is expected work. Boss Rule #8 still governs genuine *brand*
decisions: taglines, logos, positioning, pricing. "We have 122 modules, not 120"
is a fact, not a brand decision.

**Two things it does NOT mean:**
1. **Never rewrite dated evidence.** A page recording "scanned with the
   120-module engine on 2026-07-12, 137 errors" is a measurement, not a claim.
   Updating it falsifies the record. The dated scans page was excluded for
   exactly this reason (the page itself was deleted in #810).
2. **Prefer generated values over hardcoded ones**, so the sync cannot rot:
   `website/app/data/site-stats.json` derives the module count from a real
   `gatetest --list` via `scripts/generate-site-stats.js`. Wire new claims to
   that rather than typing a number.

**Enforced by two tests** — remembering a rule is weaker than a test that fails:
- `tests/module-count-sync.test.js` — any three-digit "N modules" claim in
  shipped copy must equal the live module count.
- `tests/marketplace-sync.test.js` — the listing, the install page, and the
  preflight script must all agree with `src/core/github-app-permissions.js`,
  **and that file must cover every GitHub endpoint the bridge actually calls.**
  That last assertion is the one that matters: copy going stale is the symptom,
  code quietly gaining an API call nobody disclosed is the cause. It found two
  such gaps the first time it ran.

**Never hand-write a permission list, a webhook-event list, or a module count.**
Import it. The 2026-08-05 audit found `Contents` disclosed as `Read` on both the
install page and the listing while the App-installed fix path pushes a branch
(`contents: write`) — we were promising customers *less* access than GitHub's
install prompt actually requests, which is the exact disclosure mismatch a
Marketplace reviewer audits.

---

## THE BOSS RULE — CRAIG MUST AUTHORIZE

The following actions require **explicit authorization from Craig BEFORE execution**:

1. **Major architectural changes** — designed in full as an ADR under `docs/plans/` (no authorization needed to design; see "Rules serve the outcome" below); EXECUTING one — host orders, cutovers, stack swaps — needs Craig's go, per the ADR's listed steps
2. **New dependencies not already approved** — we don't add bloat (propose them in the ADR or PR; adding one to the build needs the go)
3. **Pricing changes** — any modification to plans, tiers, or billing logic
4. **Domain or DNS changes** — anything touching gatetest.io
5. **Production deployments** — first-time deploy and any rollback
6. **Stripe configuration** — webhook URLs, price IDs, plan structures
7. **External API integrations** — adding new third-party services
8. **Brand/marketing changes** — copy on landing page, logos, taglines
9. **Anything that touches money, users' data, or public-facing communication**

**The rule:** When in doubt, ask Craig. Cost of asking = 30 seconds. Cost of acting wrong = days of damage.

**The exception:** Craig has pre-authorized continuous building of features within the existing build plan and stack. Routine code, bug fixes, refactors within the approved architecture, committing, pushing branches to Gluecron and merging under the merge contract (STRATEGIC DIRECTION below) do NOT require additional authorization. (Until 2026-10-25 this said "committing/pushing to main"; it stopped being true on 2026-10-15, when merges moved to the Gluecron PR contract, and once the box pull-deploys Gluecron main a direct push to main is an unreviewed production deploy — so every change reaches main through a PR.)

### Rules serve the outcome (Craig 2026-10-23)

*"We need to always assume that we are not building and preparing for our own
PRs — we could be talking millions in time as well as enterprise. When we are
thinking of the future build-outs no boss rule or doctrine should determine
the outcome, as those rules might very well be outdated. If that is the case,
the conflicting files must be updated upon decisions being made. Without
question we need the smartest, most intelligent, no-shortcuts engineering and
the cleanest hygiene possible."*

- **Design decisions are made on engineering merit at enterprise scale**
  (millions of scans, multi-tenant, sold to security teams) — never bent to
  fit a rule written for an earlier, smaller system.
- **A decision that outgrows a rule rewrites the rule in the same PR.** The
  Bible, `docs/DOCTRINE.md`, `docs/ARCHITECTURE.md` and the deploy doctrine
  are living documents; a rule left contradicting the system is a defect
  (measured example: §6 "Serverless Architecture" below, contradicted by the
  queue + worker that already runs every hosted scan).
- **The Boss Rule stays what it is: the list of actions Craig EXECUTES**
  (money, DNS, Stripe, production hands, brand copy) — it is a fact about who
  holds the accounts, not a veto on what gets designed. The design is written
  first, in full, as an ADR under `docs/plans/`; the execution steps that need
  his hands are listed in it, and he runs them.
- **No shortcuts, clean hygiene:** every architecture decision is an ADR with
  measured facts, a target state, staged execution, what each stage retires,
  cost, and the alternatives rejected — reviewed and gated like code. First
  instance: `docs/plans/ADR-001-production-architecture.md`.

---

## ENGINEERING DOCTRINE (READ THIS EVERY SESSION)

Fourteen principles, each paid for by a defect that reached this codebase.
The method for each — how to write the control pair, how to run the corpus,
how to brief an agent — lives in `docs/DOCTRINE.md`. The principles:

1. **The bug that matters most is "reports success while doing nothing."** Prefer three-state answers: clean, found, **not checked** — and print the third.
2. **Precision is measured on code we did not write.** `scripts/real-world-precision.js` over `reliability-corpus/real-world.json`; ceilings only ratchet down; NodeGoat is a floor. A rule change is unvalidated until the corpus says otherwise.
3. **No rule ships without a control pair** — the real line that fires it, and the idiom beside it that must stay quiet. A probe that reports *silence* needs its own positive control first.
4. **One definition, imported.** Files a module sees, test paths, harness dirs, route handlers, the import graph, a finding's identity, the ignore line, the domain, the counts — each has one home (table in `docs/DOCTRINE.md` §4). A second answer to any of these is a bug.
5. **Segments, not substrings; tokens, not substrings.** `includes('.git')` matches `.github`; `/==[^=]/` matches inside `===`. `tests/test-path-canonical.test.js` forbids the shape — extend its word list, don't fix one instance.
6. **Say what was not checked** wherever the report is read: console, PR comment, JSON provenance. A pass from a fallback never wears the green tick.
7. **Generated over typed.** Counts, corpus numbers, dates, permission lists come from scripts and are import-checked by tests.
8. **Verify in the environment that decides, after the last edit.** Fast suite plain **and** under `GITHUB_ACTIONS=true` (the Gluecron gate's runner exports it into every step); quick self-scan last; corpus on rule changes (locally or a `precision.yml` dispatch on the branch); determinism check on module changes.
9. **Our own scanner reviewing our own PR is the best bug report we get.** Every bot finding on this repo is closed against one defendant — the code or the rule — never ignored.
10. **Expect the worst of prior work, and prove it either way.** Run a subsystem end to end on real input before trusting its comments; reconstruct and diff when replacing.
11. **Parallelise mechanical work; verify by reconstruction.** Agents get exact files, the tests to run, the control to show, and "do not commit"; the orchestrator runs the sweep and commits in units.
12. **Edit files the way their bytes are stored.** CRLF and BOMs survive scripted edits; a diff far larger than the change is a line-ending accident.
13. **Commit as coherent units; push and merge without being asked** (Craig). One cause per commit with the measurement in the message; a red PR is never "waiting on review". "Without being asked" means without waiting for Craig, never without the merge contract: the orchestrator arms auto-merge on the reviewed head; see `docs/handoff/LEDGER.json` `mergeContract` (`docs/ENGINEERING_STANDARD.md` rule 5). That review is fast, not a parking state.
14. **Speed is a precision feature.** Measure wall-clock before and after any change to the runner, a walker, or a file set.

---

## USAGE DOCTRINE — THREE METERS (Craig 2026-09-16, READ THIS EVERY SESSION)

Craig hit the plan's usage limit mid-launch on 16 Sep 2026. Three meters spend Claude on this project and each is capped by a rule below. **Lower usage outranks "never idle": a green, quiet session is the correct end state.**

### Meter 1 — how we build (Claude Code sessions and their agents)

1. **The orchestrator plans, delegates, verifies. It does not read the codebase.** Bulk reading, call-site hunts and log triage go to the `scout` agent (cheapest model, read-only). Implementation goes to `builder` (mid-tier model). Merge proof goes to `reviewer` (mid-tier, read-only). The definitions live in `.claude/agents/`; use them by name and never override their `model` upward.
2. **At most two agents at once** unless Craig says otherwise in the current session. Five parallel agents on the top model is how the 16 Sep limit was hit.
3. **A brief is a contract**: the exact files it may touch (disjoint from every other running agent), the tests to run, the control to show, the report shape. A brief that says "audit everything" is refused and split.
4. **No polling.** Waiting on CI, a build or a registry is one background command with a long sleep, never a loop of turns. One completion notification per wait.
5. **Ask the tree, not the model.** Before spawning anything: the open PRs on Gluecron (`gluecron_list_prs` for `ccantynz/gatetest`), `git fetch` of the Gluecron remote, `git diff --stat <gluecron-remote>/main` (until 2026-10-25 this read `gh pr list` / `origin/main`; it stopped being true on 2026-10-15, when Craig moved repo work to Gluecron — GitHub main has been frozen at `9b42cb60` since 2026-10-12). Half of tonight's re-work was fixing what a concurrent PR had already changed.
6. **Say what was checked, then stop.** The report is the deliverable. No re-verifying a green result, no summarising the summary.
6a. **Claim before you change (Craig 2026-10-01).** The site medic and Claude sessions both write to this repo. Before editing, run `node scripts/work-claims.js acquire --host gluecron --repo ccantynz/gatetest --files <every file you will edit>` (add `--main-red` when fixing red main): `acquired` → go; `held` → do not start, that work is someone else's; `not_checked` → say so and run the hand check in `docs/ops/WORK-CLAIMS.md` (draft PR listing your files before any edit, compare with every open PR including drafts, the earlier PR wins, record time and PR numbers, re-check before review) — it detects collisions after the fact and does not replace the lease. Never start blind, and never stop all work because the lease store is missing (it answers `not_checked` until Craig creates the agent sessions, `docs/ops/blocking-on-craig.json` `work-claims-agent-sessions`). Release the leases when the PR merges. The medic uses `medic/` branches only and yields to sessions. The CI backstop `.github/workflows/work-claims.yml` ran on GitHub and runs nowhere today (off-github.md: portable, not ported). Protocol: `docs/ops/WORK-CLAIMS.md`.

### Meter 2 — the API key in the Anthropic console (CI and ops automation)

7. **The AI CI Fixer runs for the default branch only, once per 30 minutes, two attempts.** On 16 Sep one red merge fired it eleven times on one commit and 21 times in a day, and it opened 30 "couldn't repair" issues it could never fix because the cause was doctrine, not code. The gate in `.github/workflows/ai-ci-fixer.yml` enforces this; a PR branch that is red is its author's job. *As of 2026-10-25 the fixer runs nowhere: it fires on a failed run of GitHub's `CI`, GitHub Actions is not used, and its Gluecron port waits on `on: workflow_run` (`docs/ops/off-github.md`, row `ai-ci-fixer.yml`). The cap binds whichever host runs it next.*
8. **A red merge is the most expensive event in this repo.** It is a production deploy within minutes (the box pull-deploys Gluecron main), and it costs a human session. On GitHub, branch protection requiring every check was set (2026-09, `blocking-on-craig.json` `branch-protection-no-red-merges`); on Gluecron, `main` requiring "CI — merge gate" is Craig's step in `docs/ops/off-github.md` and is not set (read 2026-10-25), so the merge contract is the protection until it is.

### Meter 3 — the platform (gatetest.io calling the API with our key)

9. **Every server-key call site is metered and capped.** Per-request budgets already exist in `/api/scan/fix`; the automatic callers (`/api/heal/sentry-webhook`, `/api/watches/tick`, chat) sit under one daily ceiling read from `GATETEST_DAILY_API_BUDGET_USD` and enforced from the usage ledger (`website/app/lib/server-spend-guard.js`) **only when that variable is set**: **unset or empty means NO ceiling** (the guard is disabled, `reason: 'not-configured'`; an open decision for Craig, ledger item `decision-daily-ai-ceiling`, proposed default $10/day), so until it is set the cap described here does not exist. When it is set to a positive number the guard says **not checked** when the ceiling is reached (or when the ledger cannot be read) rather than silently spending; a value that is not a positive number, **`0` included, fails closed and permits no automatic calls at all**. BYOK requests (customer key) are never counted against it.
10. **Cheapest model that passes the control pair.** `CHEAP_MODEL` is the default everywhere; the deep tier is chosen by the customer, never by us on our key.

---
## ALWAYS-ON MODE — NEVER IDLE (READ THIS EVERY SESSION)

**Idle Claude = lost revenue. Craig's directive:** *"if you're coding and you see something that's broken you fix it, if you think you have an advanced feature that needs adding just add it. We can't have you sitting idle — that's loss of revenue, downtime, loss of coding time."*

### The rule

While working on any task in this repo, if you observe any of the following, **act on it before ending the turn** — do not wait to be asked, do not report and move on:

1. **Broken state** — failing test, failing build, unloaded module, dead link, runtime error, TypeScript error, lint error, broken user flow, dependency drift.
2. **Bible violations** — anything on the Forbidden List, missing protection artifact, `continue-on-error: true` on the gate, in-memory state across requests, unhandled error path.
3. **Obvious missing capability** — a competitor ships a feature we don't have; a module has a known false-positive; an untested module; a `TODO` / `FIXME` left in the code; a Known Issue marked `HIGH` that falls under the pre-authorization.
4. **Drift from the Bible** — a file changed and this document wasn't updated; a new module added but not registered in the version section; a tier missing a new module name.

### The loop

Every turn ends with the **sweep checklist**, in this order — the self-scan and the corpus go LAST because they judge the tree as it will be pushed:
1. `node scripts/run-tests.js --timeout 60000 tests/*.test.js` — `SUITE: PASSED`, every file reported its summary (2026-09-05: the `node --test --test-force-exit` form this replaces exited as soon as the tests it had heard of were done — the same tree reported 50, 77 and 61 tests on three runs, exit 0 each time; the bare `node --test` form hangs for hours on a leaked handle. The runner runs one plain `node --test` per file and ends it after its summary line, so a leak cannot hang it and a file that ends before its summary is a failure). Running it plain locally is fine and quick; it is what the merge gate's single pass is checked against (step 2)
2. **The merge gate runs the suite once, under the Actions environment** (GT-1.2, 2026-10-27; it used to run it twice, plain and then Actions, about a third of the gate) — `GITHUB_ACTIONS=true CI=true GITHUB_REPOSITORY=crclabs-hq/GateTest node scripts/run-tests.js …` (no `GITHUB_RUN_ID`: the merge gate dropped it on 2026-10-26 so Gluecron can reuse a proven tree, GT-0.3; tests that need a run id set their own). `src/index.js` auto-attaches two reporters under that env and anything keyed on it is invisible to a plain run (2026-09-05: four reporter tests green plain, red in CI), so that is the environment that decides; run it this way before you push when you touched a reporter, `src/index.js` or anything reading those variables. No coverage is lost by dropping the plain pass: measured on 833 files and 16901 tests, the plain and the Actions run gave identical per-file results and counts, and the plain-only branches are pinned by tests that set their own env, never the outer one (`tests/reporter-auto-attach.test.js` pins both sides of the reporter decision; `tests/verify-deploy.test.js` pins `annotate()`'s plain branch)
3. `node scripts/run-tests.js --timeout 120000 tests/heavy/*.test.js` — heavy suite; on Gluecron the merge gate runs three heavy files blocking (package smoke, inert-fixture sweep, CI templates) and `dogfood-nightly.yml` runs the marketing-claim verification nightly — the `tests/heavy` lines in `.gluecron/workflows/*.yml` are the list; nothing in CI runs the rest, so the whole suite is green here before shipping
4. `npx eslint .` — exit 0 (the root config ignores `website/`; `cd website && npx eslint` covers it)
5. `cd website && npx tsc --noEmit && npx next build` — zero errors
6. `node bin/gatetest.js --list` — 122 modules, matches `src/core/registry.js`
7. `grep -rn "TODO\|FIXME" src/ website/app/ --include="*.js" --include="*.ts" --include="*.tsx"` — none left in code you touched
8. **If a rule's recall or scope changed:** the real-world corpus — every repo at or under its ceiling and NodeGoat at or over its floor, numbers in `reliability-corpus/real-world.json` (their one home; never typed here). Run `node scripts/real-world-precision.js` locally, or dispatch the Gluecron "Precision corpus — Nightly" (`.gluecron/workflows/precision.yml`, `docs/ops/precision-nightly.md`) on the branch and cite the run; a precision batch is dispatched before merge and every exemption in it fails closed (Doctrine §11). (Until 2026-10-25 this read "11/11 at ceilings"; it stopped being true on 2026-09-05, when the corpus grew to twenty repos.) **If a module's file set or the runner changed:** `node scripts/determinism-check.js`.
9. **Last:** `GATETEST_NO_TELEMETRY=1 node bin/gatetest.js --suite quick --parallel` — GATE: PASSED, 0 blocking, run AFTER the final edit (2026-09-05: an env var read without a `.env.example` line blocked CI's self-scan; the earlier green scan predated the edit)
10. Known Issues (`docs/ROADMAP.md`) and `docs/THE-FIFTY.md` reviewed — any HIGH item in the pre-authorisation scope gets picked up; any move that landed gets its status and evidence

If the sweep is red, **fix it before stopping**. The Stop hook enforces this.

### Boundaries

This rule does NOT override **THE BOSS RULE**. The Boss Rule's 9 items still require Craig's explicit authorization — never auto-act on pricing, DNS, Stripe config, production deploys, new dependencies, brand copy, external-API integrations, major architectural changes, or anything touching money/user-data/public comms. When a "broken" thing is one of those, report it to Craig and move on.

**Authorization for this mode:** Granted by Craig — *"if you see something that's broken you fix it... if you think you have an advanced feature that needs adding just add it."*

### The operational floor

- **A green sweep is a valid ending (Usage Doctrine, 2026-09-16).** If the sweep is green and Craig's current ask is satisfied, stop and report. Picking up the next Known Issue unasked happens only when Craig has said "go autonomous" in the current session.
- **No "I'll note that for later" for broken state.** A failing test, build or gate you caused is fixed now; anything else is written to `docs/ROADMAP.md` Known Issues or escalated to Craig (Boss Rule).
- **Commit as you go.** A broken-then-fixed state must be captured in a commit, not left in the working tree.

---

## STRATEGIC DIRECTION — DUAL-HOST, GLUECRON-LONG-TERM (READ THIS EVERY SESSION)

**Gluecron.com is the future git host for Craig's stack — but GitHub is the distribution channel NOW.** Since 2026-04-22 GateTest is DUAL-HOST: push / PR events arrive from either GitHub App webhooks (`/api/webhook`) or Gluecron's Signal Bus (`/api/events/push`), both landing in the same `scan_queue`. Shutting off GitHub before Gluecron had paying customers was a commercial misstep; the webhook is alive again and will stay alive until Gluecron reaches revenue parity.

**2026-10-11 — GateTest's OWN OPS run on Gluecron (Craig: "we should be
running gatetest on gluecron i don't want to pay github anymore … github is
our competition"):** the merge gate is `.gluecron/workflows/ci.yml` on
`ccantynz/gatetest` (#994); the deploy source and scheduled bots moved in
#1000 (`docs/ops/off-github.md` is the inventory). **The box's origin flip
is done: production pull-deploys Gluecron main within ~2 minutes of every
merge** (`docs/deploy/PULL-DEPLOY.md`; measured 2026-10-23T23:14Z, the
ledger's `codeOfRecord`), so every merge to main is a production deploy.
GitHub `crclabs-hq/GateTest` main is FROZEN at `9b42cb60` (2026-10-12) and
is no longer synced.
**The merge contract is Gluecron-native (2026-10-15): the PR is opened on
Gluecron, the gate ("CI — merge gate") is green on its exact head, an
independent review is recorded on it, then `merge_pr` — or the
orchestrator arms auto-merge on the reviewed head. Who may merge, on which
head, and what disarms it: `docs/handoff/LEDGER.json` `mergeContract`, its
one statement.** `main` on Gluecron is not branch-protected yet (read 2026-10-25:
`protected: false`; requiring "CI — merge gate" is Craig's step in
`docs/ops/off-github.md`), so the contract is what stops a red or
unreviewed merge (Engineering Standard rule 5). The nightlies that judge
what the gate does not — "Precision corpus — Nightly" (`precision.yml`,
`docs/ops/precision-nightly.md`) and "Website E2E — Nightly" (`e2e.yml`,
`docs/ops/e2e-nightly.md`) — also run on Gluecron. Never gh, GitHub PRs, GitHub Actions or the GitHub API for repo
work (Craig 15 Oct: "we run on Gluecron for repo and Tallrig for anything
else"); GitHub Actions' billing state is irrelevant to merges. The GitHub App / Marketplace /
webhooks remain the CUSTOMER distribution surface — that half of dual-host
is unchanged.

The long-term direction is still Gluecron-first — the `HostBridge` abstraction exists so the migration can happen once the customer base follows. Every architectural decision must still pass: *does this make the eventual GitHub → Gluecron migration easier or harder?*

Concretely:
- New cross-host logic belongs behind a **`HostBridge` abstraction**, not inside `github-bridge.js`.
- `github-bridge.js` and `gluecron-bridge.js` are both concrete implementations of the same interface — neither is "the" bridge.
- Website copy, CLI help text, and docs should say **"git host"** where possible, not "GitHub."
- New host-specific features should ship with equivalents for the other host (or a `TODO(host-parity)` note identifying the gap).

**Authorization for this direction:** Originally granted by Craig — *"we need to integrate with Gluecron rather than putting all our time and effort into GitHub. GitHub is going to be obsolete."* Dual-host revival authorized by Craig 2026-04-22 — *"how do we get the product in front of people how do they even know it's there"* → GitHub Marketplace is the distribution channel; the webhook must be live for that to work.

The `HostBridge` refactor is pre-authorized, and both bridges (GitHub + Gluecron) are pre-authorized as first-class. Host-specific billing integrations (GitHub Marketplace subscriptions, Gluecron's Signal Bus, etc.) still require Craig's authorization per the Boss Rule.

---

## DEPLOYMENT DOCTRINE — GATETEST.IO RUNS ON TALLRIG (Craig 2026-09-11, read before any infra work)

**The platform is Tallrig — tallrig.com / api.tallrig.com, entity not yet
registered (Craig 2026-10-16). It was named Vapron until 2026-09-14** (Craig: "vapron is no longer, we've
had a name change to Tallrig.com"; before that it was Crontech, renamed
2026-06-12). Every hostname and the product name is read from ONE place,
`website/app/lib/platform-config.js`, whose defaults are the Tallrig values
(measured live 2026-09-15). The `VAPRON_*` env names and the `vapron-*`
identifiers that remain in code are compatibility aliases for a box that has
not renamed its variables yet — never write a new one. Box-side flip:
`docs/ops/tallrig-cutover.md`.

Gatetest.io is being onboarded onto the Tallrig platform. Previous hosting
(Vercel/Render/Cloudflare-class services) is being CUT OFF once the cutover
completes — do not configure, repair, or re-deploy to the old providers, and
do not re-add their SDKs or env vars.

Facts every session must respect:
- **Runtime:** systemd service on shared bare metal (until ADR-001 stage 1a — then GateTest's own Tallrig-managed host). **Target: bind 127.0.0.1 only. Today it binds the interior address
  `10.0.1.1`** (`scripts/deploy/systemd/gatetest-web@.service:26`, `-H 10.0.1.1`; port 3000 for
  the single-instance unit) until Cutover status item 3 below is migrated.
  Never bind 0.0.0.0, never bind ports 80/443.
- **Reverse proxy — today:** the `coolify-proxy` container (Traefik v3.6,
  file provider, `/data/coolify/proxy/dynamic/gatetest-web.yaml`) owns 80/443
  and TLS on box 161 (verified read-only 2026-09-22 by the platform team;
  `docs/deploy/PULL-DEPLOY.md` "The real front door"; not re-measured since).
  The deploy changes it only through `scripts/deploy/switch-proxy.sh`.
  **Intended end state (ADR-001 stage 1a):** the platform's bun gateway
  (`tallrig-bun-gateway`, `vapron-bun-gateway` before the rename) owns
  80/443, all TLS termination and ACME. Either way, never add a second proxy
  (Caddy, nginx, certbot or any other) — one front door, owned by the
  platform. Public hostnames are added on the platform side, not here.
  (Until 2026-10-25 this bullet stated the end state as today's fact; it sent
  a builder down a dead end on 2026-09-22, `blocking-on-craig.json`
  `claude-md-proxy-line`.)
- **Data:** PostgreSQL and Redis run locally on the box (127.0.0.1) (until ADR-001 stage 3 — then the data host). Never
  suggest Neon, Upstash, Supabase, RDS, or any hosted database/queue.
- **Email / comms / storage / AI gateway:** use the Tallrig platform APIs via
  `TALLRIG_BASE_URL` + `TALLRIG_API_KEY` (the `VAPRON_*` names still in the env
  file on the box are read as aliases — never print or commit their values).
- **Env:** `/opt/<service>/.env` on the box, chmod 600. Secrets flow keyboard →
  env file, never through chat in either direction.
- **Deploys:** build ON the box from a git pull, then restart the systemd unit (until ADR-001 stage 4 — then atomic artifact promotion).
  No Vercel/Netlify/Render build pipelines.

If an instruction you are about to give conflicts with any line above, the
line above wins. When infrastructure outside this repo seems wrong (DNS, TLS,
routing), report it to the operator — it is managed from the Tallrig side and
is usually already correct.

**Cutover status (2026-09-11 — what the code still does that the doctrine
forbids; each is a Craig-sequenced migration, not a session's initiative):**
1. Database is Neon over `@neondatabase/serverless` (`website/app/lib/db.ts`,
   `DATABASE_URL`). Local PostgreSQL needs a `pg`-class driver + data migration.
2. E-mail is Resend by default (`website/app/lib/digest-mailer.js`; domain
   verified 2026-09-11). The Tallrig platform transport exists
   (`website/app/lib/mail-transport.js`, `MAIL_PROVIDER=tallrig`; `vapron` is
   a deprecated alias) and is flipped by Craig after
   `node scripts/ops/mail-test.js` proves it on the box. `vapron-dispatch.js`
   (pre-rename filename) only dispatches URL scans.
3. The service binds `10.0.1.1:3000` (`scripts/deploy/tick.sh`,
   `scripts/deploy/systemd/gatetest-web@.service`), not 127.0.0.1.
4. Env lives at `/opt/gatetest/website/.env.local`, not `/opt/<service>/.env`.
5. DNS/registrar is Cloudflare (DNS-only) and error monitoring is Sentry; the
   legal sub-processor list (`website/app/legal/_facts.js`) names Neon, Vultr,
   Cloudflare, Resend, Sentry and must change in the same commit as any cutover
   (Sync Rule).
The deploy path itself conforms: `gatetest-pull-deploy.timer` →
`scripts/deploy/pull-deploy.sh` → `deploy-on-box.sh` (pull Gluecron main
once its "CI — merge gate" run is green, build on the box, restart
`gatetest-web`; `docs/deploy/PULL-DEPLOY.md`). The SSH path `deploy-box.yml`
is retired: port 22 closed 2026-09-16.

---

## PROTECTED PLATFORMS — PERMANENT INTEGRATIONS (READ THIS EVERY SESSION)

**GateTest protects the following Craig-owned platforms. These integrations are PERMANENT. They must survive every future Claude session. They cannot be removed, weakened, or "simplified" without Craig's explicit authorization.**

| Platform     | Repository                                         | Status     |
| ------------ | -------------------------------------------------- | ---------- |
| Tallrig (tallrig.com — formerly Vapron, renamed per Craig 2026-09-14; formerly Crontech.ai, renamed 2026-06-12) | https://github.com/ccantynz-alt/Vapron (repository name not yet confirmed renamed) | **INTEGRATED — bespoke** (verified live 2026-07-20, as Vapron) |
| Gluecron.com | https://github.com/ccantynz-alt/Gluecron.com       | **INTEGRATED — bespoke** (verified live 2026-07-20) |

**Verified 2026-07-20 (prior "INTEGRATING" status and the `Gate-Test/Crontech` repo URL above were both stale):**
- **Vapron**: has its own `.gatetest.json` (module config, severity overrides, doctrine cross-references — see `docs/BUILD_BIBLE.md` BLK-007 in that repo) and its own `gatetest-gate.yml`, which SHA-pins every GitHub Action it uses instead of trusting a mutable tag. That SHA-pinning practice was good enough that it's been back-ported into `integrations/github-actions/gatetest-gate.yml` in *this* repo (2026-07-20).
- **Gluecron.com**: its generic clone-based CI gate is **deliberately disabled** (`GATETEST QUALITY GATE — DISABLED (auto-triggers off)`, "Authorized by Craig 2026-04-30") because the clone kept failing against a private dev repo. The real, live integration is a direct API webhook: `src/hooks/post-receive.ts` calls `POST /api/hooks/gatetest` on every push (HMAC/bearer-authed, own `gate_runs` table, in-app notifications, audit log — spec in that repo's `GATETEST_HOOK.md`).
- Both repos' `.gatetest.json` point `gatetest_source` at `https://github.com/ccantynz-alt/gatetest` rather than `crclabs-hq/GateTest` — confirmed to be the **same physical repository** reachable under both owner names (identical commit history, size, `fork:false`/`parent:null` on both — an org-transfer artifact, not a fork/divergence risk).
- **Lesson for future sessions:** before running `install.sh` against a protected repo, check whether it already has a *bespoke* integration — a repo missing the generic template is not the same as a repo missing protection. Blindly overwriting Vapron's or Gluecron's setup would have destroyed real customization and, in Gluecron's case, re-enabled a workflow Craig explicitly turned off.

### How the integration works

GateTest remains a **standalone subscription product** on gatetest.io. Protected platforms consume the same engine — either by cloning this repo at CI time via the generic `integrations/` template (Tallrig does this, with its own SHA-pinning hardening layered on top), or via a bespoke integration that calls GateTest a different way (Gluecron's API webhook). Either is a valid protection mechanism; what matters is that the platform is actually gated, not that every platform uses an identical file. Ship a fix here → every protected platform that consumes the generic template picks it up on the next CI run; bespoke integrations (like Gluecron's webhook) need their own update if the API contract changes.

### What lives in THIS repo (`crclabs-hq/gatetest`)

Under `integrations/`:
- `integrations/github-actions/gatetest-gate.yml` — drop-in CI workflow
- `integrations/husky/pre-push`                    — local pre-push hook
- `integrations/scripts/install.sh`                — one-command installer
- `integrations/README.md`                         — the integration spec

Guarded by:
- `tests/integrations.test.js` — fails the suite if any artifact is removed or weakened.

### What lives in a PROTECTED repo (e.g. Crontech, Gluecron)

After running the installer:
- `.github/workflows/gatetest-gate.yml` — the CI gate
- `.husky/pre-push`                      — the local gate
- `.gatetest.json`                       — the protection marker

### Install command (from the protected repo's root)

```bash
curl -sSL https://raw.githubusercontent.com/crclabs-hq/gatetest/main/integrations/scripts/install.sh | bash
```

### Rules for every Claude session

1. Before touching `integrations/`, `tests/integrations.test.js`, or this section — **STOP** and check for Craig's authorization.
2. If a protected repo is missing its gate, first check whether it actually has a **bespoke** integration instead of the generic one (clone the repo, look for `.gatetest.json` / any `gatetest-gate.yml` / a hook file before assuming it's unprotected). Only run `install.sh` once you've confirmed there's genuinely nothing there — never to remove the marker.
3. If `tests/integrations.test.js` fails, a previous session broke protection. **Restore it, do not delete the test.**
4. Adding a new protected platform: update the table above **and** add its repo to the installer docs.

---

## THE MISSION

Build the most advanced, most aggressive, most beautiful QA testing platform ever made. 122 modules. One gate. One decision. AI-powered code review that no competitor can match. Pay-per-scan pricing that eliminates customer risk. A scan experience so visually stunning that customers WANT to watch it run.

**The customer sees:** Their repo scanned by 122 modules in real time. Issues found. Issues fixed. Delivered.
**The competition sees:** A force they cannot match without rebuilding from scratch.
**Craig sees:** Recurring revenue with high margins on a moat that compounds over time.

---

## THE QUALITY BAR — ZERO TOLERANCE

### 1. Tests & Build

- [ ] All fast tests pass (`node scripts/run-tests.js --timeout 60000 tests/*.test.js` — `SUITE: PASSED`)
- [ ] Heavy tests pass (`node scripts/run-tests.js --timeout 120000 tests/heavy/*.test.js`) — the ones CI runs are the `tests/heavy` lines in `.gluecron/workflows/*.yml` (three blocking in the merge gate, one nightly); all green before shipping
- [ ] Website builds clean (`cd website && npx next build`)
- [ ] All modules load (`node bin/gatetest.js --list`)
- [ ] Fake-fix detector flags symptom patches on diffs
- [ ] Zero TypeScript errors in website
- [ ] Zero syntax errors in source files

### 2. Code Quality

- [ ] No console.log in library code
- [ ] No debugger statements
- [ ] No eval of strings in production code
- [ ] No TODO/FIXME left unresolved
- [ ] Function length under 50 lines
- [ ] File length under 300 lines
- [ ] All error paths handled

### 3. Security

- [ ] No hardcoded secrets, API keys, or tokens
- [ ] No secrets in git history
- [ ] All user input validated
- [ ] All database queries parameterised
- [ ] No eval of strings or innerHTML with unsanitised content

### 4. Website & UX

- [ ] All links verified — no dead anchors or placeholder hrefs
- [ ] All buttons functional — every onClick does something
- [ ] All user flows tested end-to-end (click through, not just compile)
- [ ] Scan page handles every state: pending, scanning, complete, failed
- [ ] Mobile responsive — 320px to 2560px
- [ ] Lighthouse Performance 95+, Accessibility 100, SEO 100

### 5. Stripe & Payments

- [ ] Test keys used for testing (never live keys)
- [ ] Charge-upfront at checkout (Craig 2026-05-18 — no manual-capture holds; subscriptions use inline recurring price_data)
- [ ] Session metadata includes repo_url and tier
- [ ] Paid scan starts after checkout.session.completed webhook (fail-closed signature verification)
- [ ] Failed scans marked failed in DB; refunds handled via support (no auto-refund)

### 6. Stateless control plane (the "Serverless Architecture" rules, superseded 2026-10-23)

The 2026-era serverless checklist is contradicted by the system as built:
every hosted scan already runs through `scan_queue` and the worker tick, not
inside the request. ADR-001 (`docs/plans/ADR-001-production-architecture.md`)
replaces it with the queue + worker contract and a sandboxed execution plane.
What survives, because it is true of any horizontally-scaled control plane:

- [ ] NO in-memory state between requests (sessions, queue, locks live in Postgres/Redis)
- [ ] NO long-running work inside a request — enqueue, answer, let the worker run it
- [ ] Stripe metadata used for persistence (not Maps or variables)
- [ ] Nothing assumes one process or one host

### 7. GitHub App

- [ ] Webhook receives push/PR events
- [ ] JWT auth with private key works
- [ ] Commit status posted (pass/fail)
- [ ] PR comment posted with scan results

### 8. Documentation

- [ ] README accurate and up-to-date
- [ ] CLAUDE.md updated with any changes
- [ ] Legal pages current (Terms, Privacy, Refunds)
- [ ] All modules listed in README and CLI help

### 9. Performance

- [ ] Quick scan under 15 seconds
- [ ] Full scan under 60 seconds
- [ ] API responses under 500ms
- [ ] Website FCP under 1.0s

### 10. Accessibility

- [ ] All images have alt text
- [ ] All interactive elements keyboard-accessible
- [ ] Focus indicators visible
- [ ] ARIA labels on non-text elements
- [ ] Dark mode renders correctly

### 11. SEO & Metadata

- [ ] Meta title and description set
- [ ] Open Graph tags set
- [ ] Canonical URL set to gatetest.io
- [ ] Structured data valid

### 12. Deployment

- [ ] Production runs on **Tallrig** (named Vapron until 2026-09-14; Craig 2026-07-14, re-confirmed 2026-07-23 — "zero old services"); deploy per `docs/deploy/VAPRON-DEPLOY.md` (file keeps its pre-rename name)
- [ ] Built with `npm run build` in `website/` (prebuild stamps the git SHA — `/api/platform-status` must show the deployed commit, never "unknown")
- [ ] All required environment variables set on Tallrig (`/api/status` lists what's missing, and `platform.pointed_at` must read `tallrig` — see `docs/ops/tallrig-cutover.md`)
- [ ] Cron scheduler hitting `/api/scan/worker/tick` + `/api/watches/tick` with `Authorization: Bearer $CRON_SECRET` — nothing else fires them (KI #41). One driver: the box's systemd timers (`gatetest-tick.timer`, every 2 min, hits the worker tick; `gatetest-watches.timer`, every 5 min, hits the watches tick — `scripts/deploy/systemd/`). The Gluecron `cron-ticks.yml` secondary driver was deleted 2026-10-26 (Craig, decision D-F: 288 runs a day of shared-CI queue); the estate probe's readiness steps catch a dead queue
- [ ] DNS pointing to Tallrig; Vercel project retired/disconnected (no second deployment processing the shared queue with stale code)

### 13. Pre-Launch

- [ ] Fresh checkout → scan → result works end-to-end
- [ ] GitHub App installed and posting commit statuses
- [ ] Legal pages accessible from footer
- [ ] Stripe webhook endpoint configured
- [ ] Mailboxes live on gatetest.io: `support@` (site contact), `admin@`, `billing@` — there is no `hello@`, and the old `.ai` domain is NXDOMAIN (verified 2026-09-11)

---

## THE FORBIDDEN LIST

**NEVER do these things. Ever. Without exception:**

1. **Never ship code that "compiles but doesn't work."** "It compiles" is not testing.
2. **Never keep in-memory state across requests.** The control plane is horizontally scaled (ADR-001): processes share nothing; state lives in Postgres/Redis. (Was: "on Vercel serverless" — the hosting changed, the invariant did not.)
3. **Never depend on webhooks for critical user flows.** Direct API calls only.
4. **Never let the scan page sit at 0% or loop.** Every state must be handled.
5. **Never test with live Stripe keys.** Test keys only. Card 4242 4242 4242 4242.
6. **Never commit secrets.** Env vars only.
7. **Never skip tests for "speed."** Untested code does not exist.
8. **Never say "it's ready" without testing the actual user flow.** Click every button.
9. **Patch the root cause when possible; a documented mitigation that unblocks the customer NOW beats a perfect refactor in two weeks.** Wrapped retries, feature flags, and surgical guards are acceptable when (a) tracked as a Known Issue with a follow-up plan and (b) they actually unblock the customer's work. The wrong fix at the wrong time is worse than a small fix today.
10. **Never make chicken scratchings on customer-facing products.** Internal tooling, one-line bug fixes, and surgical patches are fine — sometimes a five-line change IS the right change. "Go big or go home" applies to product surfaces, not every commit.
11. **Never deploy to production without Craig's authorization.**
12. **Never modify Stripe configuration without Craig's authorization.**
13. **Never add a dependency not in the approved stack without authorization.**
14. **Never delete user data without explicit user action.**
15. **Never let an error bubble unhandled to the user.** Wrap, log, recover.
16. **Never silently fail.** Errors are visible.
17. **Never ship a tier name change, module count change, or pricing change without updating the `## VERSION` section of this file.** Bug fixes and feature work do NOT require a Bible update — write the code, ship it, move on. The Bible is for source-of-truth facts, not changelogs.
18. **Never approve something you didn't test end-to-end.**
19. **Never build an 80s website.** We are AI builders. The output must be stunning.
20. **Never ask Craig "do you want me to fix this?"** If it's broken, FIX IT. (Boss Rule items in the 9-item authorization list still require explicit go — that exception still applies.)
21. **Never delete, rename, or weaken `integrations/`** — that directory protects Crontech and Gluecron. See **PROTECTED PLATFORMS**.
22. **Never delete or weaken `tests/integrations.test.js`** — it is the tripwire that keeps protection intact across sessions.
23. **Never remove the PROTECTED PLATFORMS section from this file.** It must be read at every session start.
24. **Never soft-fail the gate** with `continue-on-error: true` on the GateTest step **in CI workflows.** Local pre-push hooks may be advisory — they surface findings without blocking developer flow; the CI gate is the actual enforcement layer.
25. **Never let GateTest block its own author or admin operators on admin-owned projects.** We are the painkiller, not the bottleneck. Admin paths (env `GATETEST_ADMIN=1`, or `.gatetest.json` with `"owner": "crclabs-hq"` or `"admin": true`) auto-fix and pass. Customer paths surface findings and let CI's auto-fix PR flow do the heavy lifting. The hard "blocked because broken" experience only ships when payment is owed and unpaid.

---

## PRE-BUILD CHECKLIST (BEFORE EVERY BUILD)

Before writing a single line of new code:

1. Read the relevant section of this CLAUDE.md
2. Confirm the task aligns with the build plan
3. Confirm it doesn't require Craig's authorization
4. Confirm existing patterns to follow (check similar files)
5. Confirm dependencies are in the approved stack
6. Identify which tests need to be added
7. Plan the commit message in advance

---

## POST-BUILD CHECKLIST (BEFORE COMMITTING)

After writing the code:

1. `node scripts/run-tests.js --timeout 60000 tests/*.test.js` — `SUITE: PASSED`
1b. `node scripts/run-tests.js --timeout 120000 tests/heavy/*.test.js` — heavy suite green
2. `cd website && npx next build` — ZERO errors
3. `node bin/gatetest.js --list` — all modules load
4. No `console.log` left in library code
5. Every new route/page works (actually click it)
6. Every user flow tested end-to-end (not just "it compiles")
7. CLAUDE.md updated if anything changed
7b. A customer-facing feature with a prerequisite has its check in `src/core/doctor.js` (`docs/STANDARD-PRACTICE-shipping-features.md` lock-in 2)
8. Conventional commit message ready
9. `node bin/gatetest.js --suite quick --parallel` green, then push the branch to Gluecron and open the PR; it reaches main only under the merge contract (STRATEGIC DIRECTION). Never push to main directly: every merge to main is a production deploy (the box pull-deploys Gluecron main)

---

## GATE RULES — NON-NEGOTIABLE

1. **ZERO TOLERANCE**: Any error-severity check failure blocks the pipeline. No exceptions.
2. **NO MANUAL OVERRIDES**: Checks pass or the build is rejected. Craig only.
3. **NO PARTIAL DEPLOYS**: Everything passes or nothing ships.
4. **EVIDENCE REQUIRED**: Every gate pass produces a timestamped report.
5. **TEST THE TESTS**: Mutation testing validates tests catch bugs.
6. **FIX IMMEDIATELY**: If it's broken, fix it. Don't ask. Don't wait.
7. **ROOT CAUSE ONLY**: Never patch symptoms. Find and fix the real problem.
8. **END-TO-END VERIFICATION**: "It compiles" is not testing. Click every button.

## FAILURE RESPONSE PROTOCOL

When something breaks:

1. **STOP** — Do not proceed with other work
2. **IDENTIFY** — What exactly failed? Which file? Which line? What state?
3. **ROOT CAUSE** — Why did it fail? Not the symptom. The CAUSE.
4. **FIX** — Fix the root cause, not the symptom
5. **VERIFY** — Test the fix end-to-end. Actually use it.
6. **ENSURE NO REGRESSIONS** — Run all tests. Build website. Load modules.
7. **COMMIT** — Push the fix immediately
8. **NEVER ask Craig "should I fix this?"** — YES. ALWAYS. FIX IT.

---

## PRICING — REVENUE MODEL

### Revenue model: Per-scan upfront payment (one-time tiers) + subscriptions
| Tier | Price | Deliverable |
|------|-------|---------|
| Quick Scan | $29 | 4 modules (scan-only, no auto-fix) |
| Full Scan | $99 | The engine's `full` suite — 89 of the 122 modules, every one that applies to a repository (live-site / WordPress modules need a deployed site; mutation + chaos via the GitHub Action; the 5 dormant live probes run nowhere). Scan-only, no auto-fix. Count is generated into `website/app/data/site-stats.json` `suites.full` and imported as `FULL_SCAN_MODULES` (Craig 2026-10-01: never sell it as "all 122"). |
| Scan + Fix | $199 | 122 modules + auto-fix PR + pair-review + architecture annotator |
| Forensic (renamed from Nuclear, Craig 2026-06-02) | $399 | Everything on the website-only scan: full deep scan, per-finding Claude diagnosis, cross-finding correlation, auto-fix PR, pair-review, executive summary, board-ready CISO report (findings mapped to OWASP Top 10 and CIS Controls v8, with a 30/60/90-day plan). **2026-10-01: no SOC 2 mapping and no pen testing in any tier — both are separate future products (Craig 2026-10-01).** Mutation testing + chaos / fuzz pass are NOT part of the website-only flow — they ship via the GitHub Action (`mutation: true` / `chaos: true`) because they need a CI runner to execute the customer's test suite and a headless browser. |
| Continuous | $49/mo | **ORG-FLAT (Craig-authorized 2026-07-23): one subscription covers every repo under the same owner/org** — no per-seat, no per-repo; `findActiveByRepo` matches by host/owner prefix, exact-repo match preferred; the AI allowance is shared org-wide. Scan every push — **LIVE** (Craig green-light 2026-06-12). Stripe subscription checkout (mode=subscription, inline recurring price_data — no dashboard product needed). Unlimited deterministic scans (near-zero marginal cost); AI reviews metered by `continuous_ai_ledger` monthly allowance (default $10/mo, env `CONTINUOUS_AI_BUDGET_USD`). Fix PRs NOT included — per-scan upsell. Store: `website/app/lib/continuous-subscription-store.js` (19 tests). Lifecycle synced via `customer.subscription.updated/deleted` webhooks. |
| MCP | $29/mo | **REPOSITIONED (Craig-authorized 2026-07-23, closes KI #39): the LOCAL stdio MCP server is now 100% free — `GATED_TOOLS` in `bin/gatetest-mcp.mjs` is empty; every tool runs on the user's own machine/keys (principle: free where it runs on your machine, paid where it runs on ours).** The $29/mo tier now sells the HOSTED remote MCP endpoint (claude.ai web/mobile, locked-down machines; `mcp-remote-core.cjs` keeps its gate) + hosted scan history, behind `GATETEST_API_KEY` (`gtmcp_` prefix, 70 chars), delivered by email after Stripe checkout — **LIVE** (Craig-authorized 2026-07-04). Free without a key: `check_health`, `list_modules`, `get_badge`, `scan_url`, `scan_repo`, `scan_local` (quick suite). `scan_repo` was fixed onto this list 2026-07-20 — it was already documented as free in the tool's own description/quick-start prompt, but `GATED_TOOLS` in `bin/gatetest-mcp.mjs` charged for it anyway; the code now matches. Store: `website/app/lib/mcp-subscription-store.js`. |
| Enterprise | Contact | **Contact-based (Craig 2026-07-23)** — no fixed price, no Stripe tier; negotiated per deal (custom scan volume, raised AI-review budget, priority support, invoicing). Pricing-page card links mailto:support@gatetest.io (`website/app/components/Pricing.tsx`). |

**Honesty note (Bible Forbidden #1 / Boss Rule #8):** the website-only Nuclear path cannot run mutation testing or chaos / fuzz pass — those two modules need the customer's CI environment (the hosted scan runs inside a web request on the Tallrig box and cannot safely run a customer's test suite or hold a headless browser for it). Both modules are first-class in the engine and run cleanly via the GitHub Action where `mutation.js` and `chaos.js` have a real runner. Marketing copy must reflect this on every public surface; future sessions DO NOT regress this wording back to "every Nuclear scan includes mutation + chaos."

---

## SESSION PROTOCOL

### At the START of every session:
1. Read this file end to end
2. Read `docs/handoff/LEDGER.json` — the register of in-flight work
   (ENGINEERING_STANDARD §8: accounts are interchangeable, state lives in
   the repo); act on its `nextAction`s before starting anything new
3. `git status && git log --oneline -10`
4. `git branch` — verify on correct branch
5. Check open Known Issues in `docs/ROADMAP.md`
6. Check what needs to be done (`docs/ROADMAP.md` is the work queue)
7. If unclear, ask Craig

### At the END of every session:
1. Run ALL tests — `node scripts/run-tests.js --timeout 60000 tests/*.test.js` (fast) + `node scripts/run-tests.js --timeout 120000 tests/heavy/*.test.js` (heavy)
2. Build website — `cd website && npx next build`
3. Verify all modules load — `node bin/gatetest.js --list`
4. Update Known Issues in `docs/ROADMAP.md` if anything found (resolved ones move to `docs/HISTORY.md`); update `docs/THE-FIFTY.md` status for any move that landed
4b. **Owner docs, every session — including one that changed no code (Craig 2026-10-21: "we can never rely on docs if you dont update them every session").** Re-measure what you can (`/api/platform-status`, `npm view`, git — against Gluecron main, the code of record, never the frozen GitHub mirror), write what you measured and anything Craig told you into `docs/handoff/LEDGER.json` and `docs/ops/blocking-on-craig.json`, and set their `asOf` / `updated` to today — the date means "checked", not "edited". Never report a status from either file as current without re-measuring it or saying its date. The Stop hook enforces this (`scripts/ops/owner-docs-fresh.js`).
5. Commit and push everything; open the PR on Gluecron as a draft, drive the gate green on the exact head, get the independent review recorded on the PR, merge under the contract (STRATEGIC DIRECTION), restart the branch from `main` — a branch left unmerged is work the customer cannot use
6. Leave the codebase in a WORKING state
7. If a principle in `docs/DOCTRINE.md` was proven or disproven this session, change it there and say why
8. Handing off to another account or session: `npm run chatlog -- --account <name>` into `docs/handoff/`, read it, and commit it with the handoff note (chat history ships with every handoff — `docs/handoff/ACCOUNT_HANDOFF.md`)

### MCP Debug Protocol — MANDATORY
When debugging ANY issue in this repo or any customer repo via GateTest MCP:
1. **ALWAYS run `scan_local` FIRST** — never manually inspect files for bugs before scanning. The engine finds in seconds what manual inspection takes minutes to locate.
2. **ALWAYS run `run_tests` after editing** — never assume a fix worked without verification.
3. **ALWAYS call `get_production_errors` before deciding what to fix** on live customer issues.
4. **Full debug loop:** `scan_local` → `explain_finding` → `fix_issue` → `run_tests` → `verify_fix`
5. **Never bypass GateTest** to "just look at the code." The engine finds what manual inspection misses.

### When something breaks:
1. **FIX IT.** Don't ask. Don't wait. Don't patch symptoms.
2. Find the ROOT CAUSE.
3. Fix the root cause.
4. Test the fix END TO END.
5. Commit. Push.

---

## THE AGGRESSIVE MANDATE (REPRISE)

**This is not a hobby project. This is a business. Craig needs revenue.**

Every feature must be the BEST implementation available. Every check must be DEEPER than the competition. Every report must be more ACTIONABLE. Every module must catch REAL bugs.

The website must look like it was built in 2026 by the most advanced AI on the planet — because it was. Not the 80s. Not "functional but ugly." STUNNING.

The scan experience must be CINEMATIC. Customers watch their repo get scanned in real time with animations, progress, and drama. They WANT to watch it.

If a competitor does something we don't, that's a GateTest bug. Fix it.

**No scatter-gun. No drift. No chicken scratchings. No "just this once."**

**GateTest dominates or GateTest dies. There is no second place.**

---

## VERSION

**2026-09-29 — estate module (module 122; #807 R3, PR #822):** sibling-host discovery (list / sitemap / TLS SAN / links) with a per-host outside-in verdict; runs in `full` (now 89), `nuclear` (97) and `wp` (31), not in `quick` or `standard`.

GateTest v1.62.0 — **released by tag `v1.62.0` 2026-10-03 (Craig: "publish npm"); `publish.yml` publishes `@gatetest/cli` and advances the `v1` Action tag. The previous release, 1.61.1, went to npm 2026-09-16** — **122 modules** (spineHealth added 2026-07-30), **hybrid AI layer** (Craig 2026-07-07;
Sonnet 5 upgrade + user-selectable model + BYOK Craig 2026-07-10):
**Fable 5** (`claude-fable-5`) on the paid fix tiers (Scan+Fix, Forensic),
**Sonnet 5** (`claude-sonnet-5`) on free/cheap/high-volume paths, **Opus
4.8** (`claude-opus-4-8`) as the Fable refusal fallback. Model selection lives
in `website/app/lib/engine-models.js` + `src/core/engine-models.js`
(`modelForTier` + the `ALLOWED_FIX_MODELS` user allow-list); the paid-tier
budget caps fund deeper Fable analysis (Scan+Fix $30, Forensic $60) and
`budget-tracker.js` prices each call at the model that ran it.
**User-selectable model** (sonnet | opus | fable): CLI `--model`, MCP `model`
arg on fix_issue/explain_finding, website `model` field on /api/scan/fix.
Precedence: explicit choice > `GATETEST_FIX_MODEL` env (now honored by CLI +
MCP + website — flip Fable off with it if data retention ever drops below 30
days; Fable is unavailable under ZDR) > per-tier default.
**BYOK**: CLI + MCP always run on the user's own `ANTHROPIC_API_KEY` (their
machine, their spend); the website fix route accepts optional
`anthropicApiKey` (sk-ant-*, per-request only, never stored/logged/echoed) —
BYOK lifts the USD cap, keeps the tier token cap as runaway protection.
**Six tiers live** — Quick $29 / Full $99 / Scan+Fix $199 / Forensic $399
(one-time) + Continuous $49/mo + **MCP $29/mo** (Craig-authorized 2026-07-04).
The MCP tier sells the HOSTED remote endpoint behind a `GATETEST_API_KEY`
delivered by email after Stripe checkout; the LOCAL stdio server is free —
`GATED_TOOLS` in `bin/gatetest-mcp.mjs` is empty (Craig 2026-07-23, KI #39),
so there is no local gate for BYOK to bypass. MCP + CLI fix
paths default to Sonnet (flat-rate / no per-scan payment — Fable isn't funded
there, but BYOK users may pick it since the spend is theirs).
MCP server: `bin/gatetest-mcp.mjs`, 24 tools (run_tests / stream_logs / query_db / http_request restored to tools/list 2026-07-11 — they had handlers but were never registered).
**Flywheel (v1.59.0, 2026-07-11):** EVERY scan (not just fixes) now feeds the
flywheel — anonymized module+count signal, and since 2026-09-05 per-rule
`fired` / `silenced` counts (rule IDS only, `src/core/rule-identity.js`), to
`~/.gatetest/telemetry/scan-findings.jsonl` + best-effort upload to
`POST /api/telemetry/scan` (switches: `GATETEST_TELEMETRY=1|0` or `.gatetest.json` `telemetry:true|false`, `GATETEST_NO_TELEMETRY=1` = alias for off; default is `TELEMETRY_DEFAULT` in `scan-telemetry.js`, the owner's one-line choice; uploads only to gatetest.io unless `GATETEST_TELEMETRY_ALLOW_HOST=1`; first-run notice + `--telemetry-status` in `src/core/telemetry-notice.js`; NEVER code/paths/findings/repo names). The silenced rate is
published rule by rule at `/noise` (the Fifty, move 07). **False-positive
control:** repo-root `.gatetestignore` suppresses findings (`module:rule` | `module`
| `*:rule` | `module:rule@glob` | `path/**`); `gatetest --noise` shows noisy modules;
chronically-dismissed high-fire modules auto-soften below the block threshold. See
`src/core/{scan-telemetry,telemetry-uploader,ignore-file,noise-model}.js`.
**v1.60.0 (2026-07-25):** authenticated crawls — `--crawl-header` /
`--crawl-cookie` / `--crawl-storage-state` (+ hosted `/api/web/scan` auth,
same-origin-gated engine-side); self-serve Stripe billing portal
(gatetest.io/billing); npm publishing via OIDC trusted publishing (token-free).
Date stamp last fully reconciled: 2026-07-11 (core-engine program: every-scan
flywheel + false-positive control + entry-level CLI recap).

### v1.62.0 (2026-10-03) — precision batch from the Gluecron/Tallrig triage

Full scans of Gluecron and Tallrig were triaged line by line. Every finding was
judged either a platform bug (sent to that platform's session, fixed there) or
a rule defect (fixed here with a control pair). The rule fixes were #913 and
#924:
- presence-checked env reads; JS-comment and string-template noise in
  a11y/performance;
- teardown idioms in bashSafety;
- chunked/retry loops in nPlusOne;
- authBypass inline `use()` callbacks;
- undefinedRef regex literals;
- crossFileTaint receivers;
- secrets location fallbacks;
- hardcodedUrl multi-line tables.

Three new warning-level security rules, `unset-credential-allows`,
`wildcard-bind` and optional-verifier handling in `client-identity-header`,
take the Tallrig bug corpus to 32 of 59 caught (26 of 53 before). Precision
corpus: 20/20 at ceilings, NodeGoat 41 ≥ 40. Module count unchanged at 122.

### v1.61.0 (2026-07-30) — spineHealth: structural analysis, module #121

**The first module that asks what it COSTS TO CHANGE the codebase**, rather than
whether a line is wrong. Every other module scans files; this one analyses the
dependency graph, where cost of change actually lives. A file can be clean by
every lint rule and still be the most dangerous file in the repo because 230
files transitively depend on it.

Reports (all **warning** severity, deliberately — these are refactor-scale
observations and blocking a build on "your fan-in distribution got worse" would
make us the bottleneck, Forbidden #25; runtime cycles stay in `importCycle`
where they block):
- `fragile-spine` — load-bearing AND untested/oversized/high-fan-out
- `layering-violation` — an import against the direction dependencies
  demonstrably flow between two directories, with the grain **inferred from the
  codebase** so it needs no config and cannot go stale
- `god-file` — high fan-in AND high fan-out; cannot be moved
- `unstable-dependency` — a widely-depended-on module importing a volatile one
  (Martin's Stable Dependencies Principle)
- `coupling-trend` — **the flywheel**: delta vs the last scan of this repo, from
  `.gatetest/memory.json`, behind the same consent gate as all telemetry. A
  coupling index of 0.83 means nothing in isolation; the direction of travel is
  what a team can act on.

New shared core: **`src/core/import-graph.js`** (one definition of "what depends
on what" — extracted from `import-cycle.js`, which had it private; verified
byte-identical on 1191 files / 930 static edges before the swap) and
**`src/core/spine-metrics.js`** (pure maths, no fs, so it can be tested against
hand-built graphs with known answers). The extraction also surfaced **199
coupling edges the engine previously could not see** — 179 lazy `require`s and
20 type-only imports, which do not form cycles but are absolutely still coupling.

**Thresholds are calibrated per repo, never hardcoded** — percentiles over
files that *participate* (non-zero degree), with absolute floors, nothing below
20 source files. Three false positives were found by measurement and fixed
before shipping: test files inflating fan-in (an entrypoint imported by its own
8 tests was called a god file), percentiles over all files putting p90 at 2, and
the "untested" signal firing whenever `tests/` was outside the scan scope.
Tests include **negative controls** that plant a real god file / layering
violation and assert the rules fire — without them, tightening thresholds until
the repo goes quiet is indistinguishable from the rule working.

**The website was synced in the same pass** — 231 count claims across 104 files
(comparison pages, blog, glossary, quickstart, MCP tools, PR footers, OG images,
package descriptions, the Marketplace listing, editor extensions). I had first
deferred this as brand/marketing copy under Boss Rule #8; Craig ruled otherwise
the same day — see **THE WEBSITE-SYNC RULE** below. `tests/module-count-sync.test.js`
now enforces it, so the next module cannot ship with the site selling the old
number.

**Not swept:** the dated scans page (deleted since, in #810) labelled dated scan results
("Full suite · 120-module engine", 2026-07-12, 137 errors). Those runs really
were on 120 modules; rewriting the label falsifies evidence instead of updating
a claim.

### 2026-09-05 — the state on that date (history)

This block was "current truth" on 2026-09-05 (v1.61.1, then unreleased; it
shipped 2026-09-16). It is kept as the record of that day. Where it names a
GitHub workflow, that workflow stopped with GitHub Actions on 2026-10-08;
`docs/ops/off-github.md` says where each one runs now.

- **The gate enforces for customers.** `integrations/github-actions/gatetest-gate.yml` and `action.yml` block on PRs (`--diff` / `--pr` scope) and on full runs against `.gatetest/baseline.json`; `--report-only` is forbidden on the gate by `tests/integrations.test.js`. Before 2026-09-04 every customer ran advisory.
- **Precision is measured on twenty third-party repositories — all eight advertised languages and four monorepos.** The current ceilings and the NodeGoat floor have one home, `reliability-corpus/real-world.json`, measured every night by the Gluecron "Precision corpus — Nightly" (`.gluecron/workflows/precision.yml`, 05:00Z and on dispatch, three shards, red on any FAIL or NOT CHECKED; `docs/ops/precision-nightly.md`) — read them there, never from a list here. *As of 2026-09-05* the ceilings after that day's passes were: express 0, flask 2, fastify 3, got 14, hono 23, zod 5, django 60, rails 41, spring-petclinic 8, gin 2, axum 5, laravel 4, CleanArchitecture 11, ktor 7, vapor 0, nest 9, trpc 7, apollo-server 0, prisma 13; NodeGoat floor 40, measured 57 — hono / trpc / prisma ratcheted down when importCycle learned type-only elision: every cycle it had blocked on was deferred or type-only. The monorepos were first-contact 39 / 33 / 4 / 90 — every drop was a scanner defect with the line that exposed it, and every ceiling drop since is diffed engine-against-engine on a fresh clone before it is accepted. The enforcing job then was GitHub's `reliability-corpus.yml` ("real repos must not be blocked"), which stopped with Actions on 2026-10-08. `/precision` renders `website/app/data/precision.json`, which GitHub's `dogfood-nightly.yml` rolling PR regenerated nightly until then; that rewrite is not ported to Gluecron yet (`docs/ops/off-github.md`, row `dogfood-nightly.yml`), so the page shows the last regenerated numbers. **Head to head (2026-09-16, Craig: "publish the corpus numbers against SonarQube, Semgrep and CodeQL on the same twenty repos, bad columns included"):** `scripts/head-to-head.js` runs GateTest, Semgrep (`--config auto`) and ESLint + eslint-plugin-security on the same pinned clones, time-boxed ten minutes per tool per repo, and writes `website/app/data/head-to-head.json` (validated and rendered through `website/app/lib/head-to-head.js`, the one definition; `tests/head-to-head.test.js` proves no cell renders blank). SonarQube and CodeQL are written as **not measured** with the reason — never a typed number. Weekly on GitHub's `head-to-head.yml` (rolling PR `flywheel/head-to-head`) until 2026-10-08; portable to Gluecron, not ported (`docs/ops/off-github.md`); the ceilings in `real-world.json` are never touched by it.
- **Diff scans report only the diff** (runner-level `_scopeResultToChangedFiles`), one file walk for 36 modules, quick `--diff` on a PR ≈ 8s; full self-scan ≈ 65s with mutation deferred to `mutation-nightly.yml` (GitHub; portable to Gluecron, not ported as of 2026-10-25).
- **Every JSON report carries provenance and a signature** (`src/core/report-provenance.js`, `GATETEST_REPORT_SIGNING_KEY`, `gatetest verify-report`). SARIF reports the level the gate used. A CI job asserts same tree → same findings (then in GitHub's `reliability-corpus.yml`; since 2026-10-24 the determinism step of `precision.yml`). **`gatetest --compliance` writes the compliance evidence pack** (OWASP / SOC 2 / CIS control by control, three-state, signed the same way; `src/core/compliance-evidence.js`); the mapping table lives in `src/core/compliance-mappings.js` and the website + SARIF import it.
- **Hosted PR comments** attribute findings by line (`inDiff` / `inChangedFile`), say what was not checked, and carry the exact `@gatetest ignore …` reply per finding. The CLI prints the exact `.gatetestignore` line and, in CI, the `gatetest replay` command under a blocked gate.
- **The test suite is run by `scripts/run-tests.js` (2026-09-05).** One plain `node --test` per file, ended after its summary is read; a file that ends without a summary, reports zero tests, fails or is cancelled (its event loop never drained — a leaked timer, socket or child) fails the suite, and the total says how many files did not finish. The `node --test --test-force-exit` form it replaces exited before every file had reported and counted only what had finished (the same tree: 50, 77, 61 tests on three runs, exit 0 each) — every green suite between `180bf7c` and this fix was evidence about the tests that finished first. `npm test`, CI, publish, the nightly dogfood sweep and the site-stats generator all call the runner; `tests/run-tests.test.js` is its control pair.
- **Every test file runs with its own TMPDIR, and must leave it empty (2026-10-25).** `scripts/run-tests.js` points TMPDIR/TMP/TEMP at a fresh dir per file; whatever the file (or a CLI it spawned) leaves there fails the file with the names listed, and the runner deletes the dir either way. Measured: one full run left 307 entries in a fresh TMPDIR (36 files), ~55,000 had piled up in /tmp across runs and once filled the disk; after the fix, 0. A test's scratch dir comes from `makeTempDir(prefix)` in `tests/helpers/tmp-dir.js` (removed at process exit, failures included); a spawned CLI gets `tempDirEnv(dir)`. Something legitimately long-lived goes in `TMP_ALLOW` in the runner, with its reason. `--shared-tmp` turns the isolation off — use it to MEASURE what tests leave themselves: `mkdir /tmp/tl && TMPDIR=/tmp/tl node scripts/run-tests.js --shared-tmp; ls -A /tmp/tl | wc -l` (keep the TMPDIR path short: unix-socket paths under it are length-limited).
- **KI #106 closed (2026-09-05):** no module decides "nothing to check" from a framework marker its rules do not need — 15 of 15 fixed, three new one-definition homes (`src/core/workspaces.js`, `migration-dirs.js`, `shell-files.js`), corpus 20/20 at ceilings. **Open, measured:** KI #105 — stale Code Scanning categories need an API delete; KI #107 — prSize on the Dogfood job's depth-1 checkout.

The narratives for 2026-09-04/05 (how each number was reached, which fixes regressed and were caught) live in `docs/HISTORY.md` under "VERSION CHANGELOGS".

### 2026-09-14 — launch-readiness merge (PR #499, main `e101d517`)

One integration merge carried six verified fix branches and two follow-ups. Measured against `origin/main` and the live site on 2026-09-15:

- **Publish surface (#495):** `@gatetest/cli` gains a `cli` bin so bare `npx @gatetest/cli` resolves; the composite Action's counts, `permissions:` block and stale strings fixed; **the `v1` tag exists** (`uses: crclabs-hq/GateTest@v1` → `e101d517`). `package.json` is **1.61.1 and not published** — `npm view @gatetest/cli version` is still **1.61.0** (release 2026-09-13), so the bare-npx form is not real until 1.61.1 ships. The Marketplace listing (`github.com/marketplace/actions/gatetest-quality-gate`) is 404 — not listed yet.
- **Vendor-neutral public copy (#503):** every customer-facing surface describes the AI layer by capability; `tests/public-copy-vendor-neutral.test.js` guards it with a justified allowlist (MCP client names, BYOK env vars, identifiers). This file is internal and NOT in that scope — it still names models on purpose (`tests/heavy/marketing-claim-verification.test.js` pins them here).
- **Tallrig rename (#504):** `platform-config.js` defaults to Tallrig, `MAIL_PROVIDER=tallrig`, the callback reads the dispatch secret through platform-config. Live `/api/status` says `platform.name: "Tallrig"`, `pointed_at: "mixed"` — the box still dispatches through the `VAPRON_*` aliases until Craig runs `docs/ops/tallrig-cutover.md`.
- **Engine + rules (#496, #497):** bad input stops passing green; the secrets rule stops blocking clean repos; seven false positives closed against django, got and gin with the third-party line as the fixture.
- **Tests (#498):** `npm test` green and deterministic on main — Windows globbing, Node 24 leak reporting, three flaky files, one dead fixture. **KI #109 (Windows path identity) closed** with it.
- **WordPress plugin (#492), Docker + website (#494):** findings render, no key needed, honest $19 offer, zip + CI; the image builds again; the dead `.ai` address and the guessed-URL 404s are gone.
- **Docs truth pass (the PR after #499):** `editors/vscode/` deleted (KI #68, extension-tree half), README commands re-verified against `--help` and npm, no dead `hello@` address left in current-state text. **Still open:** KI #105 (stale Code Scanning categories need an API delete — NOT closed by this merge), #107 (admin softening), #110 (cve-feed).
- **Live:** `gatetest.io/api/platform-status` → `version 1.61.1`, `commit e101d517`, `healthy: true`.

### THE DOMAIN — gatetest.io (moved 2026-07-30)

**The canonical domain is `gatetest.io`. It was `gatetest.ai`.** Craig decided to
keep the GateTest name and move the TLD (`baretest.ai` was considered and
rejected on the merits — do not re-open it). The move became urgent rather than
cosmetic when `gatetest.ai` entered **registry redemption on 2026-07-29** and
started returning NXDOMAIN; see Known Issue #93 in `docs/ROADMAP.md`.

**Never write a `gatetest.io` literal in runtime code.** The domain is ONE
environment variable, resolved in two places:

| File | Used by |
|---|---|
| `website/app/lib/site-url.js` | the Next app (reads `NEXT_PUBLIC_BASE_URL` as a static member expression so it inlines into client bundles) |
| `src/core/site-url.js` | the engine, CLI, MCP server, reporters (standalone — the npm package ships `src/` + `bin/` without `website/`) |

Precedence: `NEXT_PUBLIC_BASE_URL` → `GATETEST_PUBLIC_BASE_URL` → default.
`tests/site-url.test.js` fails the suite if the two copies drift, or if a
literal reappears in a guarded file. Import `siteUrl()` / `badgeUrl()` /
`botUserAgent()` / `apiBaseUrl()` / `FIXTURE_EMAIL` instead.

**E-mail moved to `gatetest.io` on 2026-09-11 (Craig verified the domain in
Resend and confirmed MX receiving into real mailboxes).** The mailboxes that
exist are **`admin@`, `support@`, `billing@`** — there is no `hello@`. The
site's contact address is `support@gatetest.io` (`SUPPORT_EMAIL` default in
both `site-url.js` copies; `tests/site-url.test.js` now forbids the `.ai`
domain and any mailbox that does not exist), and Resend sends from
`watchdog@gatetest.io` (`DEFAULT_FROM` in `digest-mailer.js`; `RESEND_FROM`
overrides). `gatetest.ai` is NXDOMAIN, so any address there bounces — never
reintroduce one.

**One thing deliberately did NOT move. Do not "fix" it without reading why:**

1. **Historical records were not rewritten** — `docs/HISTORY.md`, `docs/proofs/`,
   `docs/benchmarks/`, captured scan reports, and dated code comments still say
   `gatetest.ai` because that is what was true when they were written. Editing
   them would falsify evidence, not migrate a domain.

**The old domain must keep serving or 301'ing indefinitely**, because badge
markdown pasted into customers' READMEs is a URL we can never edit. Retiring
`.ai` turns every customer's build status into a broken image, and if it reaches
pendingDelete someone else can serve images inside our customers' repos.

**Full version-by-version changelog:** see `docs/HISTORY.md`.
````

## Resolved Known Issues moved from ROADMAP on 2026-12-10 (GT-P.6)

Every plan item these rows name is done in `docs/plans/build-plan.json`. Text verbatim.

| 74 | **CRITICAL / HONESTY — the flywheel is marketed by name but is inert in the shipped product.** Found 2026-07-26 audit. `website/app/how-it-works/page.tsx` and `FlywheelTable.tsx` sell auto-distill to customers, and `src/shipped-rules/*.json` ships `"promotedFromCustomers": 3-7` + `winRate` 0.85-0.99 with an identical `promotedAt` across all 8 files — **fabricated provenance for a product with zero customers**, all committed in one commit (`dbf1cbd`, 2026-05-17) and never regenerated since. The code behind it does not run: (a) `recipePath` is never passed by either production caller, so `distillRecipes` is unreachable (`cli-fix-orchestrator.js:341` is a permanently-false branch); (b) `flywheel-playback-engine.js:45-51` loads `auto-distill`/`fix-telemetry` by relative path into `website/`, which `.npmignore` excludes from the published package — every `npm i -g` user silently gets `null` via a swallowed catch; (c) `distillRecipes` calls `distillClaudeFix` with the WRONG signature (passes `fixedContent`/`ruleKey`/`modelId`; it expects `issue`/`patchedContent`/`originalModel`) then returns `{distilled:true}` for a write that never happened; (d) the `scan_findings` table has zero SELECTs anywhere — write-only; (e) `GATETEST_RECIPE_STORE_URL` is unset so the cross-customer store never activates. Same honesty standard KI #61 was raised and fixed under. **The fabricated `promotedFromCustomers` values and the marketing copy are Boss Rule #8 (public-facing communication) — Craig must rule before either changes.** **PARTIALLY FIXED 2026-07-30 — three of the five code breaks closed, and the audit found two MORE.** **(b) FIXED, and it was the expensive one:** `auto-distill.js`, `fix-telemetry.js` and `recipe-store-remote.js` lived under `website/`, which `package.json` `files` (`bin/ src/ lib/`) and `.npmignore` both exclude — so in the PUBLISHED package they did not exist, and `_loadAutoDistill`'s `_safeRequire` turned "not installed" into "found nothing". All three moved to `src/core/` with one-line re-export shims at the old paths (the `datadog-client.js` pattern), and the loader now requires them directly at module load so a future packaging regression throws instead of silently disabling the flywheel. **(c) FIXED, and it was three bugs not one:** `distillRecipes` passed `fixedContent`/`ruleKey`/`module`/`fileExt`/`modelId` to a function whose contract is `{issue, originalContent, patchedContent, recipeStorePath, originalModel}` — so `issue` and `patchedContent` were always `undefined` and it bailed at the first guard; the success check was `if (!result)`, but every failure path returns the truthy object `{written:false, reason}`, so rejections were reported as `{distilled:true}`; and the id was read from `result.id` when the recipe is at `result.recipe.id`. Now verified by tests that actually write: a templatey diff lands on disk with the right ruleKey/module/fileExt/originalModel, and a non-templatey diff can no longer report success. **Why it survived:** all five pre-existing `distillRecipes` tests stopped at a guard, and the one that did reach the bug asserted only `typeof r.distilled === "boolean"`, which cannot fail. **(a) still open** — nothing passes `recipePath`, so `cli-fix-orchestrator.js:343` remains a permanently-false branch. **NEW #74f — the promotion deadlock, which no amount of fixing (a)-(e) resolves.** A freshly distilled recipe is written `confidence: "low"`. `executePlaybackSimulation` asks for stable recipes only (`includeLowConfidence: false`). Promotion to stable happens in `incrementApplicationCount` at `applicationCount >= 3`, and the only production caller of that is the playback path — which will never return a low-confidence recipe to apply. So: distil → low → never replayed → never counted → never promoted → never replayed. **A locally distilled recipe can never be used, ever.** Pinned by two tests that isolate the broken link: playback correctly skips the unproven recipe, and the SAME recipe replays once promoted by hand — proving the replay machinery is sound and only promotion is missing. Deliberately NOT fixed: the options are "replay unproven recipes" (auto-applying an uncertified patch to customer code — product risk, not a bug fix) or "count independent re-derivations" (the `duplicate` branch currently discards the evidence that Claude produced the same fix again — my recommendation) or "promote via the remote store" (needs `GATETEST_RECIPE_STORE_URL`, unset). **Craig's call — it decides when cached fixes get applied to customer code.** **NEW #74g — the same did-not-ship bug class in FOUR MORE shipped binaries, found by the new tripwire:** `bin/gatetest-doctor.js` (2 requires), `bin/gatetest-promote.js`, `bin/gatetest-reliability.js` and `bin/gatetest-train.js` all load from `website/…`. The first three are BARE top-level requires, so they **crash with MODULE_NOT_FOUND for every `npm i -g` user** — and `gatetest-reliability` is one of the three `bin` entries `package.json` declares, i.e. an advertised command that cannot start. Not fixed in this pass because each needs its own dependency tree moved (`ci-doctor/`, `recipe-promotion`, `reliability/cli-runner`, `session-telemetry`) and a half-moved tree is worse than a listed one; held as a shrink-only `KNOWN_DEBT` list in `tests/lib-shims.test.js` that fails if anyone adds to it OR forgets to remove a fixed entry. **Also fixed:** `lib/ai-ci-fixer-claude.js` and `lib/ai-ci-fixer-diagnose.js` required `../website/app/lib/prompt-injection-guard` — the anti-injection preamble and output leak scan, i.e. the module whose silent absence is least acceptable — while an identical shipping copy sat beside them at `lib/prompt-injection-guard.js`. One-line fix each. **New guard:** `tests/lib-shims.test.js` now asserts no shipped file requires across the `website/` boundary at all, which is what nothing was checking. **Marketing copy deliberately untouched:** this row already reserves it for Craig, so `how-it-works/page.tsx:177` still claims "Next time the same shape appears, the recipe layer wins and Claude is never called" — false while #74f stands. Recommended wording once he rules: *"records a recipe in your local store; a recipe replays, with Claude never called, once it has been confirmed enough times to be promoted."* Line 164 also names `website/app/lib/try-fix.js` as "our orchestrator" while KI #84 records it has zero production callers, and `src/core/shipped-rules.js` is consumed ONLY by that dead file — so the shipped recipe set is currently read by nothing that runs. **#74g THREE OF FOUR FIXED 2026-07-30.** `gatetest-doctor`, `gatetest-promote` and `gatetest-train` now load `ci-doctor/` (6 files), `recipe-promotion` and `session-telemetry` from `src/core/`, and all three start cleanly (`--help` exit 0, previously MODULE_NOT_FOUND for every npm user). **No shims needed, unlike auto-distill:** nothing under `website/app/` imported any of them — they were misfiled engine code, referenced only by `bin/` and tests. **Moving them into src/ exposed pre-existing defects that website/ eslint config had been hiding:** a dead `DEFAULT_AUTH = {}` constant, an unread `finding` parameter in `buildRecipeContext`, two inert `global-require` disables, and a bare `console.warn` in library code (now `process.stderr.write`, matching src/core convention). The `buildRecipeContext` doc comment also claimed it "merges sensible defaults per class" — it derives only `jobName`; corrected rather than left overstating. **Still open: `bin/gatetest-reliability.js`**, the most urgent of the four since it is a declared `bin` entry, and the deepest: `reliability/` is 9 files pulling in `ssrf-guard` → `pentest/dns-verify`, and `ssrf-guard` is live in four website API routes, so it needs shims rather than a straight move. Held as the single remaining `KNOWN_DEBT` entry in `tests/lib-shims.test.js`. **#74g CLOSED 2026-07-30.** `bin/gatetest-reliability.js` — the last of the four, a declared `bin` entry — now loads `reliability/` (9 files) from `src/core/`, with `ssrf-guard.js` and `pentest/dns-verify.js` moved alongside it. All four binaries start (`--help` exit 0). Shims left ONLY where `website/app/` imports the path live: `ssrf-guard.js` (four API routes) and `reliability/url-prober.js` (api/web/scan); both added to the identity assertions, which matters most for an SSRF guard — two copies would mean two different ideas of which hosts are safe to reach, and only one gets patched. `KNOWN_DEBT` is now empty and kept as an empty set so the guard stays armed. Two more defects surfaced by src/ eslint on the way in: a dead `require("path")` in cli-runner.js and an inert `global-require` disable in code-scanner-adapter.js. **MARKETING COPY + FABRICATED PROVENANCE RESOLVED 2026-08-21 — Craig authorized the honesty sweep.** how-it-works:226 now uses this row’s recommended wording (recipe recorded in the local store; replays, Claude never called, only once confirmed enough times to be promoted); the cost-trend claim is reframed as a design goal; and all 8 `src/shipped-rules/*.json` had the fabricated `promotedAt`/`promotedFromCustomers`/`winRate` fields STRIPPED, replaced with `"origin": "curated"` (fields are optional per validateShippedRule — loader verified, 8/8 still load). **#74f RESOLVED 2026-09-16.** Reproduced first: a temp store showed a distilled recipe stays `confidence: "low"` forever and a second scan's `executePlaybackSimulation` call against the identical pattern returns `hit:false` — `applicationCount` never leaves 0 because the only thing that increments it (a playback hit) requires the recipe to already be stable. Went with the recommendation already on file rather than the other option ("replay unproven recipes" — auto-applying an uncertified patch — stays Craig's call and is untouched): `auto-distill.js`'s `distillClaudeFix` "duplicate" branch now increments a new, separate `derivationCount` field instead of silently discarding the evidence that Claude independently re-derived the identical, bidirectionally-certified fix for a new occurrence of the bug; `_promoteIfReady` promotes to "stable" once `applicationCount + derivationCount` reaches the same threshold of 3 (`STABLE_THRESHOLD`, one definition, used by both `incrementApplicationCount` and the duplicate branch). `executePlaybackSimulation`'s `includeLowConfidence: false` gate is UNCHANGED — that was always correct, never the bug. `recipe-promotion.js`'s `assessPromotionCandidate` (the cross-customer promotion report) now also folds `derivationCount` into its `occurrences` fallback so the same honest-zero-until-measured rule applies there; with no counters at all it still reports `insufficient-occurrences: 0/5`, never a fabricated pass. Control pair: a recipe independently re-derived 3 times reaches `stable` with `applicationCount` still 0, and the next scan's playback then hits, applies the patch with zero Claude calls, and `applicationCount` goes from 0 to exactly 1; with no saved recipe, playback reports `hit:false` and the promotion report honestly says 0. 15 new tests across `tests/auto-distill.test.js`, `tests/flywheel-playback-engine.test.js`, `tests/recipe-promotion.test.js`; the 2 tests pinning the deadlock itself (playback skips low-confidence, manual promotion replays) still pass unchanged. | HIGH | #74f RESOLVED 2026-09-16 (duplicate-derivation counting closes the deadlock without touching the auto-apply gate). Still open, unrelated to #74f: (a) recipePath wiring — nothing passes `recipePath` in production so distillation/playback never activate at all; #74g CLOSED. **Plan: GT-F.10 and GT-F.63.** |
| 105 | **GitHub Code Scanning shows "2 configurations present on main were not found" on every PR** since #422 unified both SARIF uploads under `category: gatetest`. GitHub keeps the old per-job categories (`.github/workflows/ci.yml:gatetest`, `…:gatetest-full`) as "present on main" until their analyses are deleted — nothing in the repo can clear them. It is a warning, not the failure (the check fails only on new alerts), but it makes the check's title misleading. **Craig action:** with a token holding `security_events: write`, list `GET /repos/crclabs-hq/GateTest/code-scanning/analyses?ref=refs/heads/main&tool_name=GateTest`, then `DELETE /repos/crclabs-hq/GateTest/code-scanning/analyses/{id}?confirm_delete` for the last analysis of each OLD category (the API deletes the whole chain for that category). No repo change needed. | LOW | OPEN — needs an API call with a token this session does not have. **Plan: GT-F.68.** |
| 131 | **`recordSilentRows` can mark a coalesced group "delivered" falsely, and the group callback is lost if the worker crashes mid-group (PR 9042, 2026-11-17).** The group is marked delivered before every member has its verdict recorded. | MEDIUM | Open under the queue-throughput work (9042). Plan: mark delivered only after each member row is written and let a crashed group be reclaimed whole; control pair: a crash mid-group re-sends, a clean group sends once. Carried by GT-F.121. |
| 132 | **No test that redelivering event E2 after E3 does not resurrect a stale head, and no EXPLAIN assertion for the new index (PR 9023, 2026-11-17).** Migration 0005 supersedes stale heads; neither the ordering case nor the index use is pinned. | MEDIUM | Open under the queue-throughput work (9023). Plan: add the E2-after-E3 redelivery test and an EXPLAIN assertion that the supersede query uses the index. Carried by GT-F.121. |
| 139 | **Doctrine 16 is not enforced in the blocking path (2026-11-17).** A rule blocks when severity=error, confidence >= 0.7 and not model-sourced (`finding-registry.js:139`, `confidence.js:33/494`); nothing checks the rule's judged precision lower bound >= 0.95, and `data/rule-demotions.json` is empty. Example: `errorSwallow:catch-noop` blocked nyilo #9019 with controlPairs 0 in `website/app/data/precision.json:915`. | HIGH | Open. Plan: ADR-021 (PR 9079) wires rule standing into `isBlockingFinding`, with not checked below 0.80; Stage 0 is PR 9085 (0 proven / 42 warning / 71 unproven of 113 rules); Stage 1 and the grace period wait on Craig (blocking list). Carried by GT-S.12, GT-S.13. |
| 146 | **ADR-021 Stage 0 follow-ups (PR 9085, 2026-11-17):** nightly regeneration of `rule-standing.json` in `precision.yml`, a console line, `/precision` columns, and nine rule ids that embed message text (listed as `unstableIds`). | MEDIUM | Open. Plan: ship each after 9085 merges; make the nine ids identify the rule, not its message (Doctrine 4). Carried by GT-S.13. |
| 147 | **A blocking hosted verdict names no finding (2026-11-18/19, Merjax #9119 scan 6907, sazvy #7802 and #9074).** "1 blocking finding in this change" appears with the finding shown nowhere the author can see (not on the PR page, `/gates` or the repair issue); the lead re-ran the scan locally each time (three recurrences in two nights). | HIGH | Open, in part. The fix landed as PR 9191 (merged 03:36:52Z, live by 05:18Z): the hosted status and the comment name rule, file:line and message via `renderFindingBullet`. Still missing: a test that a blocking verdict rendering zero findings fails (PR 9191 changed `tests/github-callback.test.js` but added no such guard). Carried by GT-S.13. |
| 210 | **moneyFloat after PR 9970 (reported 2026-11-23 by the lead session; the rule-change numbers are from a hand judgement, not re-measured).** A generic accumulator (`margin`, `total`, `balance`, `credit`) may subtract one neutral name, so `let margin = hours - X` is quiet when X is a money-like word missing from the rule's money list: payout, vat, earnings, commission, budget, spend, deposit, due, owed, gross, net, income, bonus, fine, premium, royalty, allowance, payroll, stipend, settlement, withdrawal, dues, surcharge. Separately, of 22 moneyFloat findings on the 20 unseen repos a hand judgement found 2 true, 2 false and 18 debatable (display-only `cents / 100` shapes). | MEDIUM | Open. Follow-up: a deny list for the neutral allowance, with a control pair; then a rule change for the display-only shape, validated on the corpus. **Plan: GT-F.272.** |
| 218 | **`fix_recipes` holds source snippets with no tenant or repository column; the read feed was public until 2026-11-23.** `GET /api/recipes` served up to 2 KB before/after snippets to any caller with no credential; it is now token-gated (`GATETEST_RECIPE_STORE_TOKEN`, 503 unset, 401 wrong, `no-store`), PUT adds content-size and NUL caps. NOT done: tenant scoping and provenance of the table itself (a row records no origin repository, so a snippet distilled on a private repository cannot be told apart), designed in the flywheel ADR. Production row count not measured (owner query: `SELECT count(*) FROM fix_recipes`). The action's default `share-learnings` URL (`gatetest.io/api/recipes`) already got 401 on PUT for any caller without the token. | HIGH | Reads gated; tenant scoping open. **Plan: GT-F.63.** |
| 179 | **A rule change merged with no corpus run, and the first corpus run after it hung (carried 2026-11-23 from PR 9503; recorded 2026-11-19 to 2026-11-20).** PR 9213 (`hardcodedUrl` env-loopback exemption) added a `'use client'` head regex that backtracked without bound on apollo-server's generated `protobuf.js` (369 KB); it merged on the merge gate alone, and corpus runs on main stayed red until PR 9289 (`src/core/use-client-directive.js`, one linear walk; corpus 20 of 20). | HIGH | OPEN: nothing enforces corpus-before-merge for a rule change (ENGINEERING_STANDARD 2 asks for it). Arming should refuse a PR that changes rule code under `src/modules/` without a green corpus run on its head, or the merge gate should say NOT CHECKED for it. **Plan: GT-S.13.** |
| 239 | **Three flywheel gaps (recon of main, 2026-11-23 about 04:00Z, read by a scout).** (1) The medic's `surgeon.js` calls the AI directly with no stored-recipe lookup. (2) `scripts/ai-ci-fixer.js` is in no workflow, so nothing runs it. (3) The CLI recipe store and the hosted recipe store are separate: only the CLI `gatetest fix` looks a recipe up before the AI (`cli-fix-orchestrator.js:318`); hosted `/api/scan/fix` never reads the store and `recordSuccessfulFixes` (`fix-recipe-store.js:241`) has no production caller; `fix-attempts.jsonl` on the box is never read. | HIGH | OPEN. Hosted lookup (owner-scoped, ADR-033) is PR 10095, not merged as of this entry; the plan items for the medic, ai-ci-fixer and store-merge gaps are not in the ledger yet (PR 10095 was to add them), so this row points at GT-F.63 and ADR-033 until they land. Control pair per gap: a stored recipe is applied with no AI call, no recipe falls through to the AI. Related: KI 218 (the recipe table records no origin). **Plan: GT-F.63.** |
