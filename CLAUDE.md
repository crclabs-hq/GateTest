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
- [ ] No eval() in production code
- [ ] No TODO/FIXME left unresolved
- [ ] Function length under 50 lines
- [ ] File length under 300 lines
- [ ] All error paths handled

### 3. Security

- [ ] No hardcoded secrets, API keys, or tokens
- [ ] No secrets in git history
- [ ] All user input validated
- [ ] All database queries parameterised
- [ ] No eval() or innerHTML with unsanitised content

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
