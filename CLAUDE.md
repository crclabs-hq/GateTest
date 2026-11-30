# GATETEST — THE RULEBOOK

> **The single source of truth for GateTest's rules and current facts. Read it FIRST, every session. Violate it NEVER.**
> It holds rules and current truth only. Changelogs and dated narrative live in `docs/HISTORY.md` (the section "Moved from CLAUDE.md on 2026-10-27" holds what this file used to carry).
> **Rules are rewritten when they stop serving the outcome.** Craig 2026-10-25: "boos rules and doctrine rules can be overwritten as they where set months ago … any folder that halts production because of old rules must be updated for the good of our future". A rule that contradicts the system as built is a defect: fix the rule in the same PR as the decision (see "Rules serve the outcome").

---

## AGENT ROLES (Craig 2026-11-29)

- **Claude Code reviews.** Claude reviews every PR, read-only, on its exact head SHA, and says honestly whether it is ready: it runs the change on real third-party code it did not write, checks that nothing unparsed reads as `PASSED`, checks Doctrine 16 standing, and cites `file:line` and raw command output. A review never edits the PR.
- **A separate builder builds and repairs.** When a PR fails review, or new work is assigned, a separate builder agent does the code (one bounded PR, raw evidence, the exact head SHA handed back for review). The reviewer and the builder of a PR are never the same agent.
- **Gemini Neon / Antigravity** is bound by `AGENTS.md` (via `GEMINI.md`): builder only, never merges or arms, never edits the governance files.
- **Nothing merges without a recorded review on the exact head.** The Usage Doctrine below applies for efficiency (Craig 2026-11-30: waiting PRs never stop the build); Boss Rule items still go to Craig.

---

## THE PRIME DIRECTIVE

**GateTest is a $100k Agency Sovereign Enterprise Verification Appliance.** GateTest kills SonarQube. GateTest kills Snyk. GateTest kills every noisy, fragmented AppSec tool. Teams duct-tape ten cloud scanners together, suffer 95% alert fatigue, and leak source code to third-party proxies; GateTest delivers deployed, zero-egress mathematical verification directly inside the client's own infrastructure. The standard is 80-90% ahead of every competitor at all times. If a competitor closes the gap we accelerate; if new technology threatens our lead we absorb it.

**The mission & non-negotiable $100k enterprise standard:**
- **Sovereign Verification Appliance first:** Zero-egress air-gapped execution (`src/core/sovereign-appliance.js`, `infra/appliance/`), cryptographically signed Ed25519 merge attestations, CycloneDX 1.6 SBOM + AIBOM bundles, bespoke client AST/CFG invariants (`src/core/invariant-sdk.js`), zero-egress local IDE LSP & extension provenance auditing, hardened cross-VCS CI templates, PHP/WordPress AST security, and cryptographic target-ownership + four-state compliance verification.
- **Deterministic AST/CFG analysis over regex sprawl:** New security rules use real AST/CFG parsers (`src/core/parse-index.js`, `src/core/cfg-taint.js`, `src/core/ast-*.js`). `LEGACY_REGEX_SECURITY_MODULES` ratchets strictly downward (`<= 2` locked by `tests/precision-governance-and-parser-ratchet.test.js`).
- **Strict four-state honesty & <5% false-positive ceiling:** Every verdict is strictly `PASSED`, `BLOCKED` (proven standing or runtime-confirmed only), `ADVISORY` (unproven warnings never block merges), or `NOT CHECKED` (missing tool, unverified ownership, air-gap refusal, or zero checks run).
- **Ruthless subtraction & enterprise craft:** Never bolt on noisy SaaS sprawl, empty catches, weakened tests, or unverified claims. Every feature, check, and report must impress staff security engineers and enterprise compliance auditors on first inspection.

---

## THE BIBLE RULE — READ BEFORE ANY BUILD, REFACTOR OR SIGNIFICANT CHANGE

No work happens outside this framework: no scatter-gun, no drift, no "just this once". Deep reference lives in `docs/`; read the one that matches your task BEFORE building:

| File | Read it when... |
|---|---|
| `docs/plans/build-plan.json` | **The live build plan** (2026-10-26): the machine-checked ledger of every open item, phase and decision. Pick work from it, flip your item's status in the same PR, title the PR `[GT-x.y]`. Where it disagrees with any other doc on status, the ledger wins. Reasons in `docs/BUILD-PLAN.md`; checked by `tests/build-plan.test.js` |
| `docs/handoff/LEDGER.json` | The register of in-flight work and the merge contract (`mergeContract`, its one statement); act on its `nextAction`s before starting anything new |
| `docs/ARCHITECTURE.md` | The stack, module system, stateless control-plane rules, key files, env vars |
| `docs/MODULES.md` | Adding or changing a module, or writing copy about module coverage |
| `docs/ROADMAP.md` | New work: evolution tiers, **open Known Issues**, remote-MCP plan |
| `docs/HISTORY.md` | Whether something was already built or decided: completed plans, every version changelog, resolved Known Issues |
| `docs/DOCTRINE.md` | Before touching the engine or a rule: the sixteen principles, each with the defect that proved it and the method that prevents it |
| `docs/ENGINEERING_STANDARD.md` | Before opening ANY PR: the estate-wide rules (Craig 2026-10-10) mapped to this gate, the five-section PR evidence contract, the Engineering Operating System (§9: no bolt-on patches, plan first, 10-year architecture, two-turn design for major capabilities) |
| `docs/THE-FIFTY.md` | The fifty-move plan with status and evidence per move |

Session-start order: this file, then `docs/handoff/LEDGER.json`, `docs/DOCTRINE.md`, `docs/ENGINEERING_STANDARD.md`, then the plan and the Known Issues. Never re-implement something without checking `docs/HISTORY.md` first.

## CURRENT FACTS (re-measure before relying on any; dates say when each was last true)

- **Merjax (formerly Gluecron) `ccantynz/gatetest` is the code of record. GitHub `crclabs-hq/GateTest` is frozen** at `9b42cb60` since 2026-10-12 and is no longer synced. Repo work (PRs, merges, CI) happens on Merjax; GitHub is only the customer distribution surface (App, Marketplace, webhooks).
- **Paid plans are not in play during the build-out.** The PRICING table below is the plan structure on record; changing it is Craig's (Boss Rule 3).
- **Production pull-deploys Merjax main** within about 2 minutes of every merge (measured 2026-10-23), so every merge to main is a production deploy.
- **Craig 2026-10-27 (standing rule, no agent cap):** "we shouldnt have a two agent limit ive said many times if we need more agents then lets run them rather than starving production".
- **Gluecron was renamed Merjax (merjax.com) by Craig on 2026-11-10** ("full sweep gluecron.com rename to merjax.com all platforms need to follow the full sweep rename"). The same host answers on merjax.com and gluecron.com; the repo of record is `ccantynz/merjax.com`, its MCP tools are `merjax_*`, and it reads `.merjax/workflows/` first and still `.gluecron/workflows/`. The `GLUECRON_*` env names, `.gluecron/workflows`, `--host gluecron`, the `gluecron` git remote and `gluecron-*` file names in this repo are compatibility names, not retired ones; code and workflows move in their own PRs.
- **Full-power mandate (Craig 2026-11-21; the standing rule is under ALWAYS-ON "Full power, every platform, every day"). Measured 2026-11-21:** GateTest has no intake that accepts a platform's report and no CLI flag that sends one; the design is ADR-027 (PR 9677). Each platform's interim daily job (Tallrig, Merjax, Sazvy, Nyilo, being built on their own repos) runs `@gatetest/cli@1.63.0 --suite full --json` on that platform's CI, never our server key, and opens one issue a day on its own repository labelled `gatetest-daily-scan`. Hosted per-PR scans stay capped at 4000 files and 240 s on the 2 vCPU / 3 GB box (load 2.5); an uncapped Tallrig run took 515 s locally and 727 s with 1.9 GB peak in Tallrig's CI, and Merjax's shared CI pool is already saturated, so an uncapped GateTest-side run needs the ADR-013 runner or a larger box (Craig, `docs/ops/blocking-on-craig.json` `estate-uncapped-scan-capacity`).
- **No own CI runner (measured 2026-11-06):** the `ccantynz` Gluecron account has no runner of its own; the merge gate and publish run on Gluecron's shared pool (7 slots, 16 runs queued at 14:35Z), which has also killed runs by thread exhaustion. Design: PR 8231 / `docs/plans/ADR-013-own-ci-runner.md` (`gatetest-ci-1`, plan item GT-F.149); the box and its token need Craig's hands (`docs/ops/blocking-on-craig.json`).

---

## THE SYNC RULE (Craig 2026-07-30, extended 2026-08-05, STRICT)

*"All changes must reflect on the website at the same time."* (2026-07-30) *"Whatever we do we have to be in sync with the website and our GitHub Marketplace listing and Marketplace app."* (2026-08-05)

Four surfaces describe this product and they move together in the SAME commit:

| # | Surface | Lives in | Enforced by |
|---|---|---|---|
| 1 | The engine | `src/`, `bin/` | it *is* the truth |
| 2 | The website | `website/app/` | `tests/module-count-sync.test.js` |
| 3 | The Marketplace listing | `integrations/marketplace/listing.md` | `tests/marketplace-sync.test.js` |
| 4 | The Marketplace App config | GitHub, not this repo | `tests/marketplace-sync.test.js` + `scripts/marketplace-preflight.js` |

- Surface 4 cannot be edited from here, so a commit can leave it stale with no local signal. When a change alters what the App needs (an API call, a webhook event, a URL), declare it in `src/core/github-app-permissions.js` in that same commit: the test fails until the listing and install page agree, and the preflight checks the live App when `gh` is authenticated. Anything still needing Craig's hands goes in `docs/marketplace/CRAIG-PRE-SUBMIT-CHECKLIST.md`, never a code comment.
- Never ship a product change and leave a surface describing the old product; never defer copy to "a later pass". Factual sync (module counts, capability lists, what a tier includes) is expected work and is not a Boss Rule 8 brand decision; taglines, logos, positioning and pricing are.
- **Never hand-write a permission list, a webhook-event list or a module count. Import it.** Prefer generated values (`website/app/data/site-stats.json`, derived from a real `gatetest --list` by `scripts/generate-site-stats.js`).
- **Never rewrite dated evidence.** A record of a scan that really ran on 120 modules stays labelled 120 modules: it is a measurement, not a claim, and updating it falsifies it.
- Two tests make this mechanical: `tests/module-count-sync.test.js` (any three-digit "N modules" claim in shipped copy equals the live count) and `tests/marketplace-sync.test.js` (listing, install page and preflight agree with `github-app-permissions.js`, **and that file covers every GitHub endpoint the bridge calls**: copy going stale is the symptom, an undisclosed API call is the cause).

---

## THE BOSS RULE — CRAIG MUST AUTHORIZE

These actions are **executed** only on Craig's explicit authorization:

1. **Major architectural changes.** Designing one in full as an ADR under `docs/plans/` needs no authorization; EXECUTING one (host orders, cutovers, stack swaps) needs Craig's go, per the ADR's listed steps
2. **New dependencies not already approved** (propose them in the ADR or PR; adding one to the build needs the go)
3. **Pricing changes**: any modification to plans, tiers or billing logic
4. **Domain or DNS changes**: anything touching gatetest.io
5. **Production deployments**: first-time deploy and any rollback
6. **Stripe configuration**: webhook URLs, price IDs, plan structures
7. **External API integrations**: adding new third-party services
8. **Brand/marketing changes**: landing-page copy, logos, taglines
9. **Anything that touches money, users' data, or public-facing communication**

When in doubt, ask Craig: asking costs 30 seconds, acting wrong costs days. **Pre-authorized, no further ask:** routine code, bug fixes and refactors inside the approved architecture and the build plan, committing, pushing branches to Merjax, and merging under the merge contract. Every change reaches main through a PR, never a direct push (it would be an unreviewed production deploy).

### Rules serve the outcome (Craig 2026-10-23)

*"We need to always assume that we are not building and preparing for our own PRs — we could be talking millions in time as well as enterprise. When we are thinking of the future build-outs no boss rule or doctrine should determine the outcome, as those rules might very well be outdated. If that is the case, the conflicting files must be updated upon decisions being made. Without question we need the smartest, most intelligent, no-shortcuts engineering and the cleanest hygiene possible."*

- Design decisions are made on engineering merit at enterprise scale (millions of scans, multi-tenant, sold to security teams), never bent to fit a rule written for an earlier, smaller system.
- A decision that outgrows a rule rewrites the rule in the same PR: this file, `docs/DOCTRINE.md`, `docs/ARCHITECTURE.md` and the deploy doctrine are living documents.
- The Boss Rule is the list of actions Craig EXECUTES (it records who holds the accounts), not a veto on what gets designed. The design is written first, in full, as an ADR (measured facts, target state, staged execution, what each stage retires, cost, alternatives rejected), with the steps that need his hands listed in it. First instance: `docs/plans/ADR-001-production-architecture.md`.

---

## ENGINEERING DOCTRINE (sixteen principles; method and the defect behind each in `docs/DOCTRINE.md`)

1. **The bug that matters most is "reports success while doing nothing."** Prefer three-state answers: clean, found, **not checked**, and print the third.
2. **Precision is measured on code we did not write.** `scripts/real-world-precision.js` over `reliability-corpus/real-world.json`; ceilings only ratchet down; NodeGoat is a floor. A rule change is unvalidated until the corpus says otherwise.
3. **No rule ships without a control pair**: the real line that fires it, and the idiom beside it that must stay quiet. A probe that reports silence needs its own positive control first.
4. **One definition, imported.** Files a module sees, test paths, harness dirs, route handlers, the import graph, a finding's identity, the ignore line, the domain, the counts: each has one home (table in `docs/DOCTRINE.md` §4). A second answer is a bug.
5. **Segments, not substrings; tokens, not substrings.** `includes('.git')` matches `.github`. `tests/test-path-canonical.test.js` forbids the shape: extend its word list, don't fix one instance.
6. **Say what was not checked** wherever the report is read (console, PR comment, JSON provenance). A pass from a fallback never wears the green tick.
7. **Generated over typed.** Counts, corpus numbers, dates and permission lists come from scripts and are import-checked by tests.
8. **Verify in the environment that decides, after the last edit.** Fast suite plain and under `GITHUB_ACTIONS=true`; quick self-scan last; corpus on rule changes; determinism check on module changes.
9. **Our own scanner reviewing our own PR is the best bug report we get.** Every bot finding on this repo is closed against one defendant, the code or the rule, never ignored.
10. **Expect the worst of prior work, and prove it either way.** Run a subsystem end to end on real input before trusting its comments.
11. **Parallelise mechanical work; verify by reconstruction.** Agents get exact files, the tests to run, the control to show, and "do not commit"; the orchestrator verifies and commits in units.
12. **Edit files the way their bytes are stored.** CRLF and BOMs survive scripted edits; a diff far larger than the change is a line-ending accident.
13. **Commit as coherent units; push and merge without being asked** (Craig). One cause per commit with the measurement in the message; a red PR is never "waiting on review". "Without being asked" never means without the merge contract.
14. **Speed is a precision feature.** Measure wall-clock before and after any change to the runner, a walker or a file set.
15. **Security posture is measured, and patches have a clock.** Every credential is inventoried (scope, TTL, owner, IP restriction); critical patches within 24 h, Postgres minors 72 h, Node security 7 days; `/api/platform-status` `patch` reports days behind.
16. **Every rule has a measured precision and a standing.** A rule blocks only while its judged precision lower bound is at least 0.95; below 0.80 it reports *not checked*; telemetry can demote but never promote, and never below warning for `secrets`, `supply-chain`, `injection`.

---

## USAGE DOCTRINE — THREE METERS (Craig 2026-09-16; rule 2 replaced 2026-10-27)

Craig hit the plan's usage limit mid-launch on 16 Sep 2026. Three meters spend Claude on this project, each capped by a rule below. **Efficient usage serves the build and never replaces it (Craig 2026-11-30, "Never stop the build" under ALWAYS-ON supersedes the old "lower usage outranks never idle" ordering): no wasteful reruns, no duplicate agents, one verified push per slice, and a green sweep with no customer-ready work left is the only quiet end state.**

### Meter 1 — how we build (Claude Code sessions and their agents)

1. **The orchestrator plans, delegates, verifies. It does not read the codebase.** Bulk reading, call-site hunts and log triage go to the `scout` agent (cheapest model, read-only). Implementation goes to `builder`, merge proof to `reviewer`, copy proposals to `marketer`. Definitions live in `.claude/agents/`; use them by name and never override their `model` upward.
2. **No fixed cap on agents.** Craig 2026-10-27: "we shouldnt have a two agent limit ive said many times if we need more agents then lets run them rather than starving production". Run as many agents as the work needs. Each agent gets a disjoint file set (never two agents on the same file); the cheapest model that passes the control pair still applies; no polling still applies. (The former two-agent cap came from the 16 Sep limit; it starved production and is withdrawn.)
3. **A brief is a contract**: the exact files it may touch (disjoint from every other running agent), the tests to run, the control to show, the report shape. "Audit everything" is refused and split.
4. **No polling.** Waiting on CI, a build or a registry is one background command with a long sleep, never a loop of turns. Test runs, builds and scans are the opposite: always foreground with an explicit timeout.
5. **Ask the tree, not the model.** Before spawning anything: open PRs on Merjax (`merjax_list_prs` for `ccantynz/gatetest`), `git fetch` of the Merjax remote, `git diff --stat <merjax-remote>/main`. Half of one night's re-work was fixing what a concurrent PR had already changed.
6. **Say what was checked, then stop.** The report is the deliverable; no re-verifying a green result.
6a. **Claim before you change (Craig 2026-10-01).** The site medic and sessions both write here. Before editing run `node scripts/work-claims.js acquire --host gluecron --repo ccantynz/gatetest --files <every file you will edit>` (add `--main-red` when fixing red main): `acquired` → go; `held` → that work is someone else's, do not start; `not_checked` → say so and do the hand check in `docs/ops/WORK-CLAIMS.md` (draft PR listing your files before any edit; the earlier PR wins). Never start blind, never stop all work because the lease store is missing. Release leases when the PR merges. The medic uses `medic/` branches only and yields to sessions. <!-- retired-ok: `--host gluecron` is the work-claims CLI compatibility flag -->

### Meter 2 — the API key in the Anthropic console (CI and ops automation)

7. **The AI CI Fixer runs for the default branch only, once per 30 minutes, two attempts** (`.github/workflows/ai-ci-fixer.yml` gates it; one red merge once fired it eleven times). As of 2026-10-25 it runs nowhere (its Merjax port waits on `on: workflow_run`, `docs/ops/off-github.md`); the cap binds whichever host runs it next.
8. **A red merge is the most expensive event in this repo**: a production deploy within minutes plus a human session. On Merjax, requiring "CI — merge gate" on `main` is Craig's step (`docs/ops/off-github.md`; not set as read 2026-10-25), so the merge contract is the protection until it is.

### Meter 3 — the platform (gatetest.io calling the API with our key)

9. **Every server-key call site is metered and capped.** Per-request budgets exist in `/api/scan/fix`; the automatic callers (`/api/heal/sentry-webhook`, `/api/watches/tick`, chat) sit under one daily ceiling from `GATETEST_DAILY_API_BUDGET_USD`, enforced from the usage ledger (`website/app/lib/server-spend-guard.js`) **only when that variable is set**: unset or empty means NO ceiling (open decision `decision-daily-ai-ceiling`, proposed $10/day), so until it is set the cap does not exist. Set to a positive number, the guard says **not checked** at the ceiling (or when the ledger is unreadable) instead of silently spending; a non-positive value, `0` included, fails closed. BYOK requests are never counted.
10. **Cheapest model that passes the control pair.** `CHEAP_MODEL` is the default everywhere; the deep tier is the customer's choice, never ours on our key.

---

## ALWAYS-ON MODE — NEVER IDLE

Craig: *"if you're coding and you see something that's broken you fix it, if you think you have an advanced feature that needs adding just add it. We can't have you sitting idle — that's loss of revenue, downtime, loss of coding time."*

**Before you build:** read the relevant doctrine and this file; confirm the task is in the build plan; confirm it does not need Craig (Boss Rule); copy the patterns of similar files; confirm any dependency is already approved; name the tests you will add; plan the commit message. **Commit as you go:** a broken-then-fixed state is captured in a commit, never left in the working tree. Every new route or page is actually clicked; every flow is tested end to end, not just compiled.

While working, if you see broken state (failing test or build, dead link, runtime or type error, dependency drift), a Bible violation (anything on the Forbidden List, `continue-on-error: true` on the gate, in-memory state across requests, an unhandled error path), an obviously missing capability (a known false positive, an untested module, a `TODO`/`FIXME` in code you touched, a HIGH Known Issue inside the pre-authorization) or drift (a file changed and this one not updated), act on it before ending the turn. **A green sweep is a valid ending**: if the sweep is green and Craig's ask is satisfied, stop and report; pick up the next Known Issue unasked only after "go autonomous" in the current session. A failing test, build or gate you caused is fixed now; anything else goes to `docs/ROADMAP.md` Known Issues or to Craig. This never overrides the Boss Rule.

**Built means on (Craig 2026-11-15).** *"new rule across the platfroms we must tuen on all that is built at all times we come across so much which has never been tuurned on unless it brings great harm to us but that would be fixed with testing"*. Capability that is built but not switched on (an unregistered module, a flag defaulting off, a generator never run, a dormant probe) is a defect. The fix is to turn it on in a PR, with tests proving it safe: a control pair, the corpus on rule changes, the determinism check on module changes, and the self-scan. It stays off only when testing shows real harm, and that evidence is recorded as a Known Issue. Box switches and Boss Rule items still go to Craig, with the case for turning them on written down.

**The estate audit is the detection source (Craig 2026-11-30).** *"We need something in read-only to find out what's going on with an honest audit, and then we pass it on to a builder … this is supposed to be automated."* Production failures are found by `scripts/audit/estate-audit.js` (read-only, no AI, every 15 minutes on the box; ADR-037, `docs/ops/estate-audit.md`), never by an agent happening to look: 191 scans died out of memory in 8 days with no alarm. Read `/var/lib/gatetest/audit/latest.json` (or an open `auto-audit` issue) before new work, and fix an open P0 first. A new failure class gets a probe and its control pair in the same PR as its fix. A probe that cannot read its source says `not_checked`, never ok.

**Full power, every platform, every day (Craig 2026-11-21).** *"you must report what your scanner found you must report everything … run full scans not just the 4000 the full power of gatetest"* and *"one scan per day to gatetest from every platform mandatory regardless of what the sessions are doing"*. Target (ADR-027): every platform's own scheduled job runs the full suite uncapped once a day and delivers the signed report to GateTest with no session involved; GateTest's backstop runner (ADR-013) scans any platform whose job did not report; a platform with no accepted report in 26 h reads red. Until then the interim in CURRENT FACTS holds. Every finding a platform reports (a miss, a false positive, a skipped file) is product input: it becomes a recall test or a quiet control under the control-pair rule. No platform holds a credential for GateTest's repository, and the daily run never spends our server key (Meters 2 and 3).

**Never stop the build (Craig 2026-11-30, MANDATORY).** *"just because we have PRs waiting and we have a few agents running, it doesn't mean that we stop. We can always spawn more agents and continue on our build. It's really important that we push forward. This product needs to be customer ready."* followed by *"Please make that mandatory."* Waiting PRs, CI and running reviews never end a turn while customer-ready work remains. The lead spawns builders on the next items from `docs/plans/build-plan.json` and the ship-readiness audit. Reviews stay read-only, and the merge contract still gates every merge.

### The sweep (every turn ends with it; self-scan and corpus go LAST because they judge the tree as it will be pushed)

1. `node scripts/run-tests.js --timeout 60000 tests/*.test.js` → `SUITE: PASSED`, every file reported its summary. (Never the bare `node --test` form: it hangs on a leaked handle or exits before every file reported.)
2. **The merge gate runs the suite once, under the Actions environment** (GT-1.2): `GITHUB_ACTIONS=true CI=true GITHUB_REPOSITORY=crclabs-hq/GateTest node scripts/run-tests.js …`. Run it this way before you push when you touched a reporter, `src/index.js` or anything reading those variables.
3. `node scripts/run-tests.js --timeout 120000 tests/heavy/*.test.js` → heavy suite green (the merge gate blocks on three heavy files; the rest only run here).
4. `npx eslint .` → exit 0 (`cd website && npx eslint` covers the site).
5. `cd website && npx tsc --noEmit && npx next build` → zero errors.
6. `node bin/gatetest.js --list` → 125 modules, matching `src/core/registry.js`.
7. `grep -rn "TODO\|FIXME" src/ website/app/ --include="*.js" --include="*.ts" --include="*.tsx"` → none in code you touched; no `console.log` in library code.
8. **A rule's recall or scope changed:** the real-world corpus, every repo at or under its ceiling and NodeGoat at or over its floor (numbers in `reliability-corpus/real-world.json`, their one home): `node scripts/real-world-precision.js`, or dispatch "Precision corpus — Nightly" (`.gluecron/workflows/precision.yml`, `docs/ops/precision-nightly.md`) on the branch and cite the run. **A module's file set or the runner changed:** `node scripts/determinism-check.js`.
9. **Last:** `GATETEST_NO_TELEMETRY=1 node bin/gatetest.js --suite quick --parallel` → `GATE: PASSED`, 0 blocking, run AFTER the final edit.
10. **Live parity:** `node scripts/ops/deploy-lag.js` → `ok` (exit 0). `behind` (exit 1) means main has been green 30+ minutes and production differs: find the cause (`/api/platform-status` `lastPullDeploy`, `deploy`), do not wait. `not_checked` (exit 3) names the unreadable source.
11. Known Issues (`docs/ROADMAP.md`) and `docs/THE-FIFTY.md` reviewed; a move that landed gets its status and evidence; CLAUDE.md updated if a rule or current fact changed; a customer-facing feature with a prerequisite has its check in `src/core/doctor.js`.

**Failure response:** STOP, identify the file, line and state, find the ROOT CAUSE (never the symptom), fix it, verify end to end, run all tests, build the site, load the modules, commit. Never ask Craig "should I fix this?": yes, always.

---

## STRATEGIC DIRECTION AND THE MERGE CONTRACT (dual-host, Merjax-first)

Merjax is the future git host for Craig's stack; GitHub stays the customer distribution channel (App, Marketplace) until Merjax has paying customers. GateTest is dual-host: push and PR events arrive from GitHub App webhooks (`/api/webhook`) or Merjax's Signal Bus (`/api/events/push`) and land in one `scan_queue`. Craig, 2026-10-11: "we should be running gatetest on gluecron i don't want to pay github anymore … github is our competition". Craig, 15 Oct: "we run on Gluecron for repo and Tallrig for anything else".

- **Repo work is Merjax-only.** Never `gh`, GitHub PRs, GitHub Actions or the GitHub API for repo work; GitHub Actions' billing state is irrelevant to merges. The merge gate is `.gluecron/workflows/ci.yml`, workflow name exactly "CI — merge gate". The checks that judge what the gate does not are "Precision corpus" (`.gluecron/workflows/precision.yml`, 05:00Z and on dispatch; `docs/ops/precision-nightly.md`) and "Website E2E" (`.gluecron/workflows/e2e.yml`; `docs/ops/e2e-nightly.md`). Where each workflow runs: `docs/ops/off-github.md`.
- **The merge contract (one statement: `docs/handoff/LEDGER.json` `mergeContract`):** the PR is opened on Merjax; "CI — merge gate" is GREEN on the PR's exact head; an independent review by an agent that did not write the change is recorded on that head; then `merge_pr`, or auto-merge armed by the orchestrator on the reviewed head. Builders and reviewers never merge, approve or arm auto-merge. Nobody pushes to an armed PR's head: disarm first, push, re-review, re-arm. `main` on Merjax is not branch-protected (read 2026-10-25: `protected: false`), so the contract is what stops a red or unreviewed merge.
- **Agents act as the owner.** The network proxy injects the owner's Merjax token into every request to `*.merjax.com` and `*.gluecron.com`, so a subagent's probe of a merge endpoint is a real merge attempt. Every brief forbids Merjax and GitHub write and merge calls unless it names the one allowed.
- **Authorization on record:** Craig, originally: *"we need to integrate with Gluecron rather than putting all our time and effort into GitHub. GitHub is going to be obsolete."* Dual-host revival, 2026-04-22: *"how do we get the product in front of people how do they even know it's there"* (GitHub Marketplace is the distribution channel, so the webhook stays live). The `HostBridge` refactor and both bridges are pre-authorized as first-class.
- Cross-host logic belongs behind the **`HostBridge`** abstraction; `github-bridge.js` and `gluecron-bridge.js` are both concrete implementations. Say "git host" in copy and docs where possible. A host-specific feature ships with its twin for the other host or a `TODO(host-parity)` note. Every architecture decision must pass: does this make the eventual GitHub-to-Merjax migration easier or harder? Host-specific billing integrations still need Craig (Boss Rule).

---

## DEPLOYMENT DOCTRINE — GATETEST.IO RUNS ON TALLRIG (Craig 2026-09-11; read before any infra work)

**The platform is Tallrig (tallrig.com / api.tallrig.com; entity not yet registered, Craig 2026-10-16), named Vapron until 2026-09-14** (Craig: "vapron is no longer, we've had a name change to Tallrig.com"). Hostnames and the product name come from ONE place, `website/app/lib/platform-config.js`. The `VAPRON_*` env names and `vapron-*` identifiers still in code are compatibility aliases for a box that has not renamed its variables: never write a new one. Box-side flip: `docs/ops/tallrig-cutover.md`. The previous hosts (Vercel/Render/Cloudflare-class) are CUT OFF or being cut off: do not configure, repair or re-deploy to them, and do not re-add their SDKs or env vars.

- **Runtime:** systemd service. Target and decided home (ADR-009, Craig 2026-11-02): GateTest's own box `gatetest-1`, built from git by `scripts/new-box/bootstrap.sh`, target: bind 127.0.0.1 only (`infra/systemd/gatetest-web.service`, loopback, port 3000). Box 161 is retired (destroyed, Craig 2026-11-02; measured 2026-11-21: `gatetest-1` runs every `gatetest*` unit, in-place restarts, nothing at the old interior address `10.0.1.1`); its blue/green template, proxy switch and `10.0.1.1` defaults were removed from the repo on 2026-11-21 (deploys and secrets applies restart the one `gatetest-web` unit in place). Never bind 0.0.0.0, never bind ports 80/443 from the app.
- **Reverse proxy:** exactly one front door per host, owned by the host's platform; **never two proxies on one host**. On `gatetest-1` (a single-product box, ADR-009) that one door is **Caddy** from its official apt repo (`infra/caddy/Caddyfile`; automatic certificates; the only public listener). Box 161's door was the `coolify-proxy` container (Traefik); that box is retired and `gatetest-1` does not run Traefik (its proxy-switch script was removed 2026-11-21). Do not add nginx, certbot or a second Caddy next to Caddy. (Rewritten 2026-11-02: the old text forbade Caddy outright, which no longer matched the decision to give GateTest its own box.)
- **Data:** PostgreSQL 17 runs on the product's own box, loopback only (ADR-009; `scripts/new-box/bootstrap.sh`), with a nightly verified dump and a weekly restore drill (`scripts/gatetest-db-backup.sh`; health in `/api/platform-status` `backups`). **No Redis**: nothing in the app uses one (queue and locks are Postgres); adding one needs its own decision. Never suggest Neon, Upstash, Supabase, RDS or any hosted database or queue as a destination; Production reads the box-local PostgreSQL (measured 2026-11-22: `/api/platform-status` `patch.postgres` reads `17.12 (Ubuntu 17.12-1.pgdg24.04+1)` through the app's own connection); Neon is no longer the live database.
- **Email, comms, storage, AI gateway:** the Tallrig platform APIs via `TALLRIG_BASE_URL` + `TALLRIG_API_KEY` (never print or commit values).
- **Env (ADR-007, Craig 2026-10-31, MANDATORY; supersedes ADR-002):** GateTest's runtime secrets are owned by GateTest's own vault (`website/app/lib/secrets/`, edited at `/admin/secrets`, rendered to `/var/lib/gatetest/unit-env/platform.env`, the web unit's last `EnvironmentFile=`). Tallrig and Merjax never hold GateTest secrets, and GateTest has no pull from, key for, or link into Tallrig for them: "these platforms need to be kept separate mandatory end of story". The box env file (`/opt/gatetest/website/.env.local`, chmod 600) keeps only the bootstrap set (database URL, master key, `CRON_SECRET`, reserved names in `website/app/lib/secrets/reserved.js`). Legacy `tallrig.env` is moved into the vault once by `scripts/deploy/import-tallrig-env.js` (marker-guarded, audited, `not_checked` keeps the file loading). The Tallrig mail/AI platform API (`TALLRIG_BASE_URL`/`TALLRIG_API_KEY`) is a separate service integration, not secrets storage. Secrets flow keyboard → the panel or the env file, never through chat.
- **Deploys:** build ON the box from a git pull, sync the web unit file if the checkout's differs (root only; the unprivileged deploy user reports NOT CHECKED and the web process clamps the engine heap to its live limits), then restart the systemd unit (until ADR-001 stage 4, then atomic artifact promotion). No Vercel/Netlify/Render build pipelines. The path: `gatetest-pull-deploy.timer` → `scripts/deploy/pull-deploy.sh` → `deploy-on-box.sh` (pull Merjax main once its "CI — merge gate" run is green, build on the box, restart `gatetest-web`; `docs/deploy/PULL-DEPLOY.md`). The SSH path `deploy-box.yml` is retired (port 22 closed 2026-09-16).
- **Cron:** nothing but the box's systemd units fires the ticks: `gatetest-queue-drain.service` (GT-F.120; `scripts/deploy/queue-drain.js`, 2 lanes) re-hits `/api/scan/worker/tick` at once while a tick reports `claimed: true` and polls every 3 s when idle; `gatetest-tick.timer`, every 2 min, hits the same endpoint as the sweeper and backstop; `gatetest-watches.timer`, every 5 min, hits `/api/watches/tick`, both with `Authorization: Bearer $CRON_SECRET` (`scripts/deploy/systemd/`; KI #41). The Merjax `cron-ticks.yml` secondary driver was deleted 2026-10-26 (Craig, D-F).
- If infrastructure outside this repo seems wrong (DNS, TLS, routing), report it to the operator: it is managed from the Tallrig side and is usually already correct. If an instruction you are about to give conflicts with a line here, the line here wins.

**Cutover status (2026-09-11; each item is a Craig-sequenced migration, not a session's initiative):**
1. Database is PostgreSQL on GateTest's own box (ADR-009, D-G), measured 2026-11-22: `/api/platform-status` `patch.postgres` reads `17.12 (Ubuntu 17.12-1.pgdg24.04+1)` through the app's own connection, an Ubuntu build that a Neon host does not report. The URL picks the driver (`website/app/lib/db-driver.js`: a Neon host keeps `@neondatabase/serverless`, any other postgres:// URL uses a bounded `pg` Pool). Remaining: the sub-processor list (`website/app/legal/_facts.js`, still naming Neon on main 2026-11-22) is unchanged and Craig sequences deleting the Neon project and the DNS flip.
2. E-mail is Resend by default (`website/app/lib/digest-mailer.js`; domain verified 2026-09-11). The Tallrig transport exists (`website/app/lib/mail-transport.js`, `MAIL_PROVIDER=tallrig`) and is flipped by Craig after `node scripts/ops/mail-test.js` proves it on the box.
3. Box 161 is retired (2026-11-21, see the Runtime line); `gatetest-1` serves, with the app on loopback only, port 3000 (`infra/systemd/gatetest-web.service`, with tick and deploy drop-ins in `infra/systemd/`, including the deploy drain's `GATETEST_TICK_BASE`). The service binds `127.0.0.1:3000` (`-H 127.0.0.1` in the unit), and the script defaults in `scripts/deploy/tick.sh`, `queue-drain.js` and `deploy-drain.js` name the same address; the drop-ins pin it on the box. The old blue/green template (a per-port web unit on `10.0.1.1`) is gone from the repo.
4. Env lives at `/opt/gatetest/website/.env.local`, not `/opt/<service>/.env`.
5. DNS/registrar is Cloudflare (DNS-only) and error monitoring is Sentry; the legal sub-processor list (`website/app/legal/_facts.js`) names Neon, Vultr, Cloudflare, Resend, Sentry and must change in the same commit as any cutover (Sync Rule).

---

## PROTECTED PLATFORMS — PERMANENT INTEGRATIONS (READ THIS EVERY SESSION)

**GateTest protects the following Craig-owned platforms. These integrations are PERMANENT: they must survive every future session and cannot be removed, weakened or "simplified" without Craig's explicit authorization.**

| Platform | Repository | Status |
| --- | --- | --- |
| Tallrig (tallrig.com; renamed from Vapron per Craig 2026-09-14) | `merjax.com/ccantynz/tallrig` (code of record is on Merjax) | **INTEGRATED — bespoke** (verified live 2026-07-20) |
| Merjax.com (formerly Gluecron.com) | https://github.com/ccantynz-alt/Gluecron.com | **INTEGRATED — bespoke** (verified live 2026-07-20) |

The first protected platform was renamed twice (2026-06-12, 2026-09-14): its original name was Crontech. <!-- retired-ok: rename history; tests/integrations.test.js requires the protected platform's first name in this file -->

- **Tallrig** has its own `.gatetest.json` (module config, severity overrides, doctrine cross-references; see `docs/BUILD_BIBLE.md` BLK-007 in that repo) and its own `gatetest-gate.yml`, which SHA-pins every action it uses. That practice was back-ported into `integrations/github-actions/gatetest-gate.yml` here (2026-07-20).
- **Merjax.com**'s generic clone-based CI gate is **deliberately disabled** ("Authorized by Craig 2026-04-30": the clone kept failing on a private dev repo). The live integration is a direct API webhook: `src/hooks/post-receive.ts` calls `POST /api/hooks/gatetest` on every push (HMAC/bearer-authed, own `gate_runs` table, spec in that repo's `GATETEST_HOOK.md`).
- Both repos' `.gatetest.json` point `gatetest_source` at `https://github.com/ccantynz-alt/gatetest`, the same physical repository as `crclabs-hq/GateTest` (an org-transfer artifact, not a fork).
- **How it works:** GateTest stays a standalone subscription product. Platforms consume the same engine, either by the generic `integrations/` template (Tallrig, with its own SHA-pinning) or a bespoke call (Merjax's webhook). Either is valid; what matters is that the platform is actually gated. A fix shipped here reaches every generic-template consumer on its next CI run; bespoke integrations need their own update if the API contract changes.
- **In THIS repo:** `integrations/github-actions/gatetest-gate.yml` (drop-in CI workflow), `integrations/husky/pre-push` (local hook), `integrations/scripts/install.sh` (one-command installer), `integrations/README.md` (the spec); guarded by `tests/integrations.test.js`. **In a PROTECTED repo after install:** `.github/workflows/gatetest-gate.yml` (the CI gate), `.husky/pre-push`, and `.gatetest.json` (the protection marker). Install, from the protected repo's root: `curl -sSL https://raw.githubusercontent.com/crclabs-hq/gatetest/main/integrations/scripts/install.sh | bash`.

**Rules for every session:**
1. Before touching `integrations/`, `tests/integrations.test.js`, or this section: **STOP** and get Craig's authorization.
2. If a protected repo seems to lack its gate, first check for a **bespoke** integration (clone it; look for `.gatetest.json`, any `gatetest-gate.yml`, a hook file). Run `install.sh` only when there is genuinely nothing there, and never to remove the marker. Blindly overwriting a bespoke setup destroys real customization and could re-enable a gate Craig turned off.
3. If `tests/integrations.test.js` fails, a previous session broke protection: **restore it, do not delete the test.**
4. Adding a protected platform: update the table above **and** the installer docs.

---

## THE QUALITY BAR — ZERO TOLERANCE

### 1. Tests & Build
- [ ] All fast tests pass (`node scripts/run-tests.js --timeout 60000 tests/*.test.js` — `SUITE: PASSED`)
- [ ] Heavy tests pass (`node scripts/run-tests.js --timeout 120000 tests/heavy/*.test.js`); the ones CI runs are the `tests/heavy` lines in `.gluecron/workflows/*.yml`
- [ ] Website builds clean (`cd website && npx next build`) with zero TypeScript errors
- [ ] All modules load (`node bin/gatetest.js --list`)
- [ ] Fake-fix detector flags symptom patches on diffs
- [ ] Zero syntax errors in source files

### 2. Code Quality
- [ ] No console.log in library code, no debugger statements, no eval of strings in production code
- [ ] No TODO/FIXME left unresolved
- [ ] Function length under 50 lines
- [ ] File length under 300 lines
- [ ] All error paths handled

### 3. Security
- [ ] No hardcoded secrets, API keys or tokens, and none in git history
- [ ] All user input validated
- [ ] All database queries parameterised
- [ ] Patch SLA met (`/api/platform-status` `patch`)
- [ ] No eval of strings or innerHTML with unsanitised content

### 4. Website & UX
- [ ] All links verified: no dead anchors or placeholder hrefs
- [ ] All buttons functional: every onClick does something
- [ ] All user flows tested end to end (click through, not just compile)
- [ ] Scan page handles every state: pending, scanning, complete, failed
- [ ] Mobile responsive, 320px to 2560px
- [ ] Lighthouse Performance 95+, Accessibility 100, SEO 100

### 5. Stripe & Payments
- [ ] Test keys used for testing, never live keys
- [ ] Charge-upfront at checkout (Craig 2026-05-18: no manual-capture holds; subscriptions use inline recurring price_data)
- [ ] Session metadata includes repo_url and tier
- [ ] Paid scan starts after the checkout.session.completed webhook (fail-closed signature verification)
- [ ] Failed scans marked failed in DB; refunds handled via support (no auto-refund)

### 6. Stateless control plane (replaces the 2026 "Serverless Architecture" rules; ADR-001)
- [ ] NO in-memory state between requests (sessions, queue, locks live in Postgres/Redis)
- [ ] NO long-running work inside a request: enqueue, answer, let the worker run it (every hosted scan runs through `scan_queue` and the worker tick)
- [ ] Stripe metadata used for persistence (not Maps or variables)
- [ ] Nothing assumes one process or one host

### 7. GitHub App
- [ ] Webhook receives push/PR events
- [ ] JWT auth with private key works
- [ ] Commit status posted (pass/fail)
- [ ] PR comment posted with scan results

### 8. Documentation
- [ ] README accurate and up to date; all modules listed in README and CLI help
- [ ] CLAUDE.md updated with any rule or current-fact change
- [ ] Legal pages current (Terms, Privacy, Refunds) and reachable from the footer
- [ ] A customer-facing feature with a prerequisite has its check in `src/core/doctor.js`

### 9. Performance
- [ ] Quick scan under 15 seconds
- [ ] Full scan under 60 seconds
- [ ] API responses under 500ms
- [ ] Website FCP under 1.0s

### 10. Accessibility
- [ ] All images have alt text
- [ ] All interactive elements keyboard-accessible, with visible focus indicators
- [ ] ARIA labels on non-text elements
- [ ] Dark mode renders correctly

### 11. SEO & Metadata
- [ ] Meta title and description set
- [ ] Open Graph tags set
- [ ] Canonical URL set to gatetest.io
- [ ] Structured data valid

### 12. Deployment
- [ ] Production runs on **Tallrig** (Craig 2026-07-14, re-confirmed 2026-07-23: "zero old services"); deploy per `docs/deploy/VAPRON-DEPLOY.md` (the file keeps its pre-rename name)
- [ ] Built with `npm run build` in `website/` (prebuild stamps the git SHA; `/api/platform-status` must show the deployed commit, never "unknown")
- [ ] All required env vars set on Tallrig (`/api/status` lists what is missing; `platform.pointed_at` must read `tallrig`; `docs/ops/tallrig-cutover.md`)
- [ ] The tick timers and the queue-drain service above are the only drivers of `/api/scan/worker/tick` and `/api/watches/tick`
- [ ] DNS points to Tallrig; the old provider project is retired (no second deployment processing the shared queue with stale code)

### 13. Pre-Launch
- [ ] Fresh checkout → scan → result works end to end
- [ ] GitHub App installed and posting commit statuses
- [ ] Stripe webhook endpoint configured
- [ ] Mailboxes live on gatetest.io: `support@` (site contact), `admin@`, `billing@`; there is no `hello@`, and the old `.ai` domain is NXDOMAIN

---

## THE FORBIDDEN LIST

**NEVER do these things. Ever. Without exception:**

1. **Never ship code that "compiles but doesn't work."** "It compiles" is not testing.
2. **Never keep in-memory state across requests.** The control plane is horizontally scaled (ADR-001): processes share nothing; state lives in Postgres/Redis.
3. **Never depend on webhooks for critical user flows.** Direct API calls only.
4. **Never let the scan page sit at 0% or loop.** Every state must be handled.
5. **Never test with live Stripe keys.** Test keys only. Card 4242 4242 4242 4242.
6. **Never commit secrets.** Env vars only.
7. **Never skip tests for "speed."** Untested code does not exist.
8. **Never say "it's ready" without testing the actual user flow.** Click every button.
9. **Patch the root cause when possible; a documented mitigation that unblocks the customer NOW beats a perfect refactor in two weeks.** Wrapped retries, feature flags and surgical guards are acceptable when (a) tracked as a Known Issue with a follow-up plan and (b) they actually unblock the customer's work. The wrong fix at the wrong time is worse than a small fix today.
10. **Never make chicken scratchings on customer-facing products.** Internal tooling, one-line bug fixes and surgical patches are fine; sometimes a five-line change IS the right change. "Go big or go home" applies to product surfaces, not every commit.
11. **Never deploy to production without Craig's authorization.**
12. **Never modify Stripe configuration without Craig's authorization.**
13. **Never add a dependency not in the approved stack without authorization.**
14. **Never delete user data without explicit user action.**
15. **Never let an error bubble unhandled to the user.** Wrap, log, recover.
16. **Never silently fail.** Errors are visible.
17. **Never ship a tier name change, module count change, or pricing change without updating the `## VERSION` section of this file.** Bug fixes and feature work do NOT require a Bible update; the Bible is for source-of-truth facts, not changelogs.
18. **Never approve something you didn't test end to end.**
19. **Never ship an average-looking page.** World-class enterprise first impression, glossy and bright, every page its own composition and its own Higgsfield imagery, approved design frames first, and Craig signs off before merge: `DESIGN.md` section 0, enforced by `tests/design-register.test.js`.
20. **Never ask Craig "do you want me to fix this?"** If it's broken, FIX IT. (Boss Rule items still require his explicit go.)
21. **Never delete, rename, or weaken `integrations/`**: that directory protects the protected platforms. See PROTECTED PLATFORMS.
22. **Never delete or weaken `tests/integrations.test.js`**: it is the tripwire that keeps protection intact across sessions.
23. **Never remove the PROTECTED PLATFORMS section from this file.** It must be read at every session start.
24. **Never soft-fail the gate** with `continue-on-error: true` on the GateTest step **in CI workflows.** Local pre-push hooks may be advisory; the CI gate is the enforcement layer.
25. **Never let GateTest block its own author or admin operators on admin-owned projects.** We are the painkiller, not the bottleneck. Admin paths (env `GATETEST_ADMIN=1`, or `.gatetest.json` with `"owner": "crclabs-hq"` or `"admin": true`) auto-fix and pass. Customer paths surface findings and let CI's auto-fix PR flow do the heavy lifting. The hard "blocked because broken" experience only ships when payment is owed and unpaid.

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

---

## PRICING — REVENUE MODEL

Per-scan upfront payment (one-time tiers) plus subscriptions. **Paid plans are not in play during the build-out; this table is the structure on record and any change is Boss Rule 3.**

| Tier | Price | Deliverable |
|------|-------|---------|
| Quick Scan | $29 | 4 modules (scan-only, no auto-fix) |
| Full Scan | $99 | The engine's `full` suite: 92 of the 125 modules, every one that applies to a repository (live-site / WordPress modules need a deployed site; mutation + chaos run via the GitHub Action; the 5 dormant live probes run nowhere). Scan-only, no auto-fix. Count is generated into `website/app/data/site-stats.json` `suites.full` and imported as `FULL_SCAN_MODULES` (Craig 2026-10-01: never sell it as every module) |
| Scan + Fix | $199 | 125 modules + auto-fix PR + pair-review + architecture annotator |
| Forensic (renamed from Nuclear, Craig 2026-06-02) | $399 | Everything on the website-only scan: full deep scan, per-finding diagnosis, cross-finding correlation, auto-fix PR, pair-review, executive summary, board-ready CISO report (findings mapped to OWASP Top 10 and CIS Controls v8, with a 30/60/90-day plan). **No SOC 2 mapping and no pen testing in any tier; both are separate future products (Craig 2026-10-01).** Mutation testing and chaos / fuzz are NOT part of the website-only flow: they ship via the GitHub Action (`mutation: true` / `chaos: true`) because they need a CI runner and a headless browser |
| Continuous | $49/mo | **ORG-FLAT (Craig 2026-07-23): one subscription covers every repo under the same owner/org**; no per-seat, no per-repo; `findActiveByRepo` matches by host/owner prefix, exact-repo preferred; the AI allowance is shared org-wide. Scan every push, **LIVE** (Craig 2026-06-12). Stripe subscription checkout (mode=subscription, inline recurring price_data). Unlimited deterministic scans; AI reviews metered by `continuous_ai_ledger` (default $10/mo, env `CONTINUOUS_AI_BUDGET_USD`). Fix PRs NOT included (per-scan upsell). Store: `website/app/lib/continuous-subscription-store.js`; lifecycle synced via `customer.subscription.updated/deleted` webhooks |
| MCP | $29/mo | **Craig 2026-07-23 (closes KI #39): the LOCAL stdio MCP server is 100% free** (`GATED_TOOLS` in `bin/gatetest-mcp.mjs` is empty; free where it runs on your machine, paid where it runs on ours). The tier sells the HOSTED remote endpoint (`mcp-remote-core.cjs` keeps its gate) plus hosted scan history, behind `GATETEST_API_KEY` (`gtmcp_` prefix, 70 chars) delivered by email after Stripe checkout, **LIVE** (Craig 2026-07-04). Free without a key: `check_health`, `list_modules`, `get_badge`, `scan_url`, `scan_repo`, `scan_local` (quick suite). Store: `website/app/lib/mcp-subscription-store.js` |
| No-Slop Gate | $49/mo | **ORG-FLAT (Craig 2026-11-04, ADR-011): one subscription covers every repo under the same owner/org.** Module 124 `noSlop` is the first *licensed module*: it runs only with the `no-slop` entitlement, which comes from a GateTest API key (`GATETEST_API_KEY`, delivered by e-mail after Stripe checkout, verified once per run at `/api/v1/license/verify`), from a hosted Full / Scan+Fix / Forensic / Continuous scan (the tier grants it), or from this repo's own `.gatetest.json` `owner` (our merge gate and the corpus). Without one it reports **not checked**, never a pass and never an error. A licensed module run locally needs a key (the MCP rule "free on your machine" is MCP-only, not general); the enforced boundary is hosted: Quick and the free public-repo PR comment never carry the entitlement. Code: `src/core/licensed-modules.js` (the one registry and resolver), `src/core/license-client.js`; design `docs/plans/ADR-011-no-slop-gate-licensing.md` |
| Public repos | Free | **Free for public repos on every PR through the App and the Action (Craig 2026-10-27, D-AL; amends D-2 for this one entitlement only)**: one sticky comment updated in place, only new findings in the diff, silent when clean, footer inviting installs (`?ref=pr-comment`). Visibility is the signed webhook's `repository.private === false`, never a client flag; unknown is not public. Private repos keep today's tiers. Code: `lib/public-pr-comment.js`, `website/app/lib/github-callback.js` (`planPublicPrComment`), `scripts/post-scan-summary-comment.js` |
| Enterprise | Contact | **Contact-based (Craig 2026-07-23)**: no fixed price, no Stripe tier; negotiated per deal. Pricing-page card links mailto:support@gatetest.io (`website/app/components/Pricing.tsx`) |

**Honesty note (Forbidden #1, Boss Rule 8):** the website-only Forensic path cannot run mutation or chaos testing: the hosted scan runs inside a web request on the Tallrig box and cannot safely run a customer's test suite or hold a headless browser. Both are first-class in the engine and run via the GitHub Action. Marketing copy must say this on every public surface; never regress it to "every Forensic scan includes mutation + chaos". The 2026-10-27 growth plan (D-AL: public repos free on every PR) is recorded in `docs/plans/build-plan.json` and enters this table only when GT-D.7 ships it on every surface at once.

---

## SESSION PROTOCOL

### At the START of every session
1. Read this file end to end, then `docs/handoff/LEDGER.json` and act on its `nextAction`s (accounts are interchangeable; state lives in the repo, ENGINEERING_STANDARD §8)
2. `git status && git log --oneline -10`; `git branch` (verify the branch)
3. Check open Known Issues in `docs/ROADMAP.md` and the plan in `docs/plans/build-plan.json`
4. Run `node scripts/ops/platform-feedback-inbox.js` to triage any cross-platform bug, miss, or false-positive reports labelled `platform-feedback` from Merjax or sibling platforms (zero-noise inbox; exits `3` `not_checked` if no forge token is set)
5. Claim your files (Usage Doctrine 6a); if unclear, ask Craig

### At the END of every session
1. Run ALL tests (the sweep above), build the website, verify all modules load
2. Update Known Issues in `docs/ROADMAP.md` (resolved ones move to `docs/HISTORY.md`); update `docs/THE-FIFTY.md` status for any move that landed
3. **Owner docs, every session, including one that changed no code (Craig 2026-10-21: "we can never rely on docs if you dont update them every session").** Re-measure what you can (`/api/platform-status`, `npm view`, git against Merjax main, the code of record, never the frozen GitHub mirror), write what you measured and anything Craig told you into `docs/handoff/LEDGER.json` and `docs/ops/blocking-on-craig.json`, and set their `asOf` / `updated` to today: the date means "checked", not "edited". Never report a status from either file as current without re-measuring it or saying its date. The Stop hook enforces this (`scripts/ops/owner-docs-fresh.js`).
4. Commit and push everything; open the PR on Merjax as a draft, drive the gate green on the exact head, get the independent review recorded, merge under the contract, restart the branch from `main`: a branch left unmerged is work the customer cannot use. Leave the codebase WORKING.
5. If a principle in `docs/DOCTRINE.md` was proven or disproven, change it there and say why. Handing off to another account: `npm run chatlog -- --account <name>` into `docs/handoff/`, read it, commit it with the handoff note (`docs/handoff/ACCOUNT_HANDOFF.md`).

### MCP Debug Protocol (mandatory, in this repo or any customer repo via GateTest MCP)
`scan_local` FIRST, never manual inspection; `run_tests` after every edit; `get_production_errors` before deciding what to fix on a live customer issue. The loop: `scan_local` → `explain_finding` → `fix_issue` → `run_tests` → `verify_fix`. Never bypass GateTest to "just look at the code."

---

## VERSION

**2026-11-19 — cveFeed (module 125), "Built means on":** the OSV.dev live vulnerability check (pinned lockfile dependencies, `MAL-` malicious-package advisories, companion-package advisory floors) is registered and runs in `standard` (now 49), `full` (now 92) and `nuclear` (now 100), not in `quick` (Craig decides that, Boss Rule 3). Offline, `--offline` or an unreachable API reports NOT CHECKED, never a pass. Every other off-by-default switch is classified in `docs/ops/FEATURE-SWITCHES.md`, and `tests/feature-switch-guard.test.js` fails a new unannotated one.

**2026-11-04 — noSlop left `standard` (48) for licensing, ADR-011:** the No-Slop Gate is a paid, key-gated licensed module ($49/mo per org, Craig 2026-11-04); `full` (91), `nuclear` (99) and the `no-slop` suite (13) keep it, and a run without the `no-slop` entitlement reports it as not checked. The entry below stays as written the day the module entered.

**2026-11-04 — noSlop (module 124):** ten rules from Craig's "No-Slop Rules" (finish or flag, never fake): `empty-body` and `fake-success` are errors; `todo-marker`, `arbitrary-value`, `slop-gradient`, `emoji-icon`, `filler-copy`, `multiple-h1`, `missing-state` and `dep-unexplained` are warnings (diff mode for the last), promotable via `modules.noSlop.severity`; `// no-slop-ok` suppresses. Runs in `standard` (now 49), `full` (now 91) and `nuclear` (now 99), not in `quick` (Craig decides that, Boss Rule 3). New suite `no-slop` (13 modules): `gatetest --suite no-slop --diff` is the pre-merge banned-pattern gate.

**2026-11-04 — forensicStub (module 123):** four whole-repo honesty rules (`mock-fallback`, `hollow-route`, `dead-ui-wire`, `drift-bypass`); runs in `standard` (now 48), `full` (now 90) and `nuclear` (now 98), not in `quick` (Craig decides that, Boss Rule 3).

**2026-09-29 — estate module (module 122):** sibling-host discovery with a per-host outside-in verdict; runs in `full` (now 89), `nuclear` (97) and `wp` (31), not in `quick` or `standard`.

GateTest v1.64.1 — **prepared 2026-11-26, not yet on npm** (Craig approved the release; the branch `release/v1.64.1` bumps `@gatetest/cli` to 1.64.1 alongside `@gatetest/mcp-server` 1.3.1, still requiring cli `^1.62.0`); it supersedes the unpublished `v1.64.0` tag so npm ships the proprietary `LICENSE` and cleaned package metadata (#10479) plus the aligned hosted Free/Quick Scan checks (#10480). The tag `v1.64.1` runs `.gluecron/workflows/publish.yml` after merge. Before it: v1.64.0 (prepared 2026-11-17, never published to npm; shipped #8905); v1.63.0 — **`@gatetest/cli` 1.63.0 is on npm since 2026-11-06** (measured 2026-11-06 with `npm view @gatetest/cli version`; published by Gluecron run 5c879209, "Publish to npm" #6, after Craig replaced the Gluecron secret `NPM_TOKEN` at ~14:00Z with a token that bypasses 2FA). **`@gatetest/mcp-server` 1.3.0 is on npm since 2026-11-06** (Gluecron run 554367ef, "Publish to npm" #7, success 16:22Z; measured with `npm view @gatetest/mcp-server version`), so v1.63.0 is fully released. Earlier tag runs #4 (ff033325) and #5 (4ec88985) died on shared-runner thread exhaustion (`pthread_create` EAGAIN); run #6's post-publish verify gave up after 113 s and skipped the mcp publish (fix: PR 8240). `@gatetest/mcp-server` requires `@gatetest/cli` `^1.62.0`, never the version being released: CI and the publish workflow run `npm install` in `packages/mcp-server` (no lockfile) before the new CLI is on npm, and `^1.63.0` failed it with ETARGET (CI run #1369); the caret still resolves fresh installs to the newest CLI. The tag runs `.gluecron/workflows/publish.yml`. v1.62.0 was released 2026-10-03 (Craig: "publish npm") from GitHub Actions. **125 modules.**

**Hybrid AI layer** (Craig 2026-07-07; user-selectable model and BYOK 2026-07-10): **Fable 5** (`claude-fable-5`) on the paid fix tiers (Scan+Fix, Forensic), **Sonnet 5** (`claude-sonnet-5`) on free/cheap/high-volume paths, **Opus 4.8** (`claude-opus-4-8`) as the Fable refusal fallback. Model selection lives in `website/app/lib/engine-models.js` + `src/core/engine-models.js` (`modelForTier`, the `ALLOWED_FIX_MODELS` allow-list); paid-tier budget caps are Scan+Fix $30 and Forensic $60, priced per model by `budget-tracker.js`. Precedence: explicit choice (CLI `--model`, MCP `model` arg, website `model` field) > `GATETEST_FIX_MODEL` env (flip Fable off with it if data retention drops below 30 days; Fable is unavailable under ZDR) > per-tier default. **BYOK:** CLI and MCP always run on the user's own `ANTHROPIC_API_KEY`; the website fix route accepts a per-request `anthropicApiKey` (never stored, logged or echoed), which lifts the USD cap and keeps the tier token cap. **Public copy is vendor-neutral:** never name an AI vendor or model in anything a customer can read (`tests/public-copy-vendor-neutral.test.js`); this file is internal and exempt.

**Six tiers live:** Quick / Full / Scan+Fix / Forensic (one-time) + Continuous $49/mo + MCP $29/mo. MCP server `bin/gatetest-mcp.mjs`, 24 tools; CLI and MCP fix paths default to Sonnet.

**Flywheel:** every scan feeds anonymized module counts and per-rule `fired` / `silenced` counts (rule IDS only, `src/core/rule-identity.js`) to `~/.gatetest/telemetry/scan-findings.jsonl` and, best effort, `POST /api/telemetry/scan`. Switches: `GATETEST_TELEMETRY=1|0`, `.gatetest.json` `telemetry:true|false`, `GATETEST_NO_TELEMETRY=1`; the default is `TELEMETRY_DEFAULT` in `scan-telemetry.js`; uploads only to gatetest.io unless `GATETEST_TELEMETRY_ALLOW_HOST=1`; NEVER code, paths, findings or repo names. **False-positive control:** repo-root `.gatetestignore` (`module:rule` | `module` | `*:rule` | `module:rule@glob` | `path/**`); `gatetest --noise`; the silenced rate is published at `/noise`.

**Verification surfaces:** precision on twenty third-party repos (`reliability-corpus/real-world.json`, the ceilings' one home); every JSON report carries provenance and a signature (`gatetest verify-report`); `gatetest --compliance` writes the signed compliance evidence pack; the test suite is run by `scripts/run-tests.js` with a private TMPDIR per file that must be left empty (`tests/helpers/tmp-dir.js` `makeTempDir`); `tests/retired-names.test.js` keeps retired names out of the living docs.

### THE DOMAIN — gatetest.io (moved from gatetest.ai on 2026-07-30)

The canonical domain is `gatetest.io` (Craig kept the name and moved the TLD; do not re-open `baretest.ai`). **Never write a `gatetest.io` literal in runtime code.** The domain is ONE environment variable resolved in two places: `website/app/lib/site-url.js` (the Next app, reads `NEXT_PUBLIC_BASE_URL` as a static member expression) and `src/core/site-url.js` (engine, CLI, MCP, reporters; standalone because the npm package ships `src/` and `bin/` without `website/`). Precedence: `NEXT_PUBLIC_BASE_URL` → `GATETEST_PUBLIC_BASE_URL` → default. Import `siteUrl()` / `badgeUrl()` / `botUserAgent()` / `apiBaseUrl()` / `FIXTURE_EMAIL`; `tests/site-url.test.js` fails if the two copies drift or a literal reappears.

E-mail is on `gatetest.io` since 2026-09-11: mailboxes `admin@`, `support@` (the site contact, `SUPPORT_EMAIL`), `billing@`; Resend sends from `watchdog@gatetest.io` (`DEFAULT_FROM` in `digest-mailer.js`; `RESEND_FROM` overrides). `gatetest.ai` and `www.gatetest.ai` resolve and 308-redirect page-for-page to gatetest.io (measured 2026-11-30; it was NXDOMAIN before): there is still no mailbox there, never reintroduce an address there. Historical records (`docs/HISTORY.md`, `docs/proofs/`, `docs/benchmarks/`, captured reports) still say `gatetest.ai` on purpose: editing them falsifies evidence. **The old domain must keep serving or 301'ing indefinitely**: badge markdown in customers' READMEs is a URL we can never edit, and if it lapsed to pendingDelete someone else could serve images inside our customers' repos.

---

## ZERO-TRUST SECURITY INVARIANTS (Craig 2026-11-02)

These hold on every change. A violation found in existing code is a defect to fix, not a style note. The visual and IA rules live in `DESIGN.md`.

- **Live commit parity first.** Before any task, check that production runs current Merjax `main`: `/api/platform-status` `commit` against `git rev-parse origin/main`. Never call work done until it is merged, built, deployed and verified on the live URL.
- **Session and auth hardening.**
  - Web sessions use `httpOnly; Secure; SameSite=Lax` cookies, never `localStorage`.
  - Every state-changing request is checked for CSRF and `Origin`.
  - Destructive admin, secret and removal actions require step-up auth (`website/app/lib/secrets/step-up.js`).
- **Untrusted content isolation.** Untrusted HTML, e-mail and previews render only inside an opaque-origin `<iframe sandbox="allow-popups allow-popups-to-escape-sandbox" referrerpolicy="no-referrer" srcdoc="...">`. Never use `allow-same-origin`. The content is sanitised with DOMPurify and served under a `default-src 'none'` CSP. Adding DOMPurify, if it is not already a dependency, is Boss Rule 2.
- **SSRF and tenant scoping.**
  - Every outbound webhook and probe blocks RFC 1918, loopback, link-local and the internal mesh range `10.77.0.0/24`.
  - Every SQL query (Postgres, and SQLite wherever it is used) is scoped to its tenant, across the API, webhooks, crons and workers.
- **AI-agent artifacts are secret-bearing files.** `.claude/settings.local.json`, `.mcp.json`, agent transcripts and tool traces are scanned as credentials, ignored by the repository's own `.gitignore` (never only a personal global ignore), and pass the one redactor (planned as `GT-S.17`) before they are written anywhere, committed transcripts included.
- **No secret reaches a log, trace, telemetry record or model prompt.** Every model call goes through the one gateway and the one redactor; a direct provider call is a test failure.
- **Releases are verifiable.** Every published artifact carries signed checksums and our own SBOM; publish credentials are granular, expiring and network-restricted.
