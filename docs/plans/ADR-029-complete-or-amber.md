# ADR-029: A hosted scan is green only when every applicable check ran; otherwise it says what was not checked, and a paid scan that could not read everything is re-run free

**Status:** PROPOSED, 2026-11-22. Design only: the PR that adds this file changes no code, test, rule or owner document. Writing it needs no authorization. Stages 1, 2 (code part), 3a, 3b, 4, 5, 7 and 8 are routine code inside the approved architecture. Stage 2's sale policy and per-tier published lists, and Stage 6 (Quick), touch the pricing table and public copy (Boss Rules 3 and 8); Stage 9 needs an App permission (Boss Rule 7, Sync Rule surface 4); Stage 3c needs capacity he orders (ADR-013). Those wait for Craig.
**Revised 2026-11-22 after independent review of `db2055354`:** crash and host-refused read stay `error` (never amber); a re-scan credit is granted only for causes a re-run can cure, so it never stands in for a working paid scan; paid completeness and a pre-purchase size gate move to the front; per-tier non-hosted lists are measured and disclosed before the first amber stage; scope, retention, atomicity and claim-kind facts are stated.
**Mandate (owner Craig, 2026-11-22, approved):** D4: "a hosted scan's result is GREEN only when every applicable check ran; otherwise AMBER: passed, with N not checked". D2: "a paid scan that could not read every file names the unread files in the report and the customer gets a free re-scan". His bar the same day: "we cannot be in a situation where customers are demanding refunds that means the product is not working" and "no refunds unless we have to". New Zealand's Consumer Guarantees Act applies (reading of the Act below is unverified, not legal advice).
**Plan items:** none yet. The proposed list is section 9; the orchestrator adds items when `docs/plans/build-plan.json` is next edited.
**Builds on, and does not redesign:** CLAUDE.md Doctrine 1 (three-state answers, print the third) and 6 (say what was not checked, a fallback never wears the green tick), ADR-020 (diff-scoped hosted scans: a scope is not a failed read), ADR-013 and ADR-027 (the capacity that lifts the caps), ADR-011 (licensed modules report not checked), KI 169 (a run that did not fully run is `error`, never `success`).
**Numbering:** 029 is the next free number. `merjax/main` holds 011, 020, 021, 023, 024, 027 and 028; no remote branch carries a 029 under `docs/plans/`.

## 1. What is true today (measured 2026-11-22 on `merjax/main` `e21d69148`)

The planning scout read a checkout 51 commits behind; every row below was re-opened at `e21d69148`. Corrections to the scout and to the first draft of this ADR: rows 4 and 5 (budget cut, crash and host-refused read are already `error`, not `success`) and row 12 (the cap is 4000 for every engine tier including Quick; 60 applies only to the non-engine tier).

| # | Fact | Evidence (file:line at `e21d69148`) |
|---|---|---|
| 1 | No amber state exists. GitHub gets one commit status, context `gatetest / scan`, states `success`, `failure`, `error`, `pending` (the statuses API has no fifth value). | `website/app/lib/github-callback.js:74` (context), `:908-912` (`postCommitStatus`) |
| 2 | The Action reporter is the only user of check runs, and it already maps "not everything was checked" to conclusion `neutral` (only a real pass is `success`, only blocked is `failure`). | `src/reporters/check-run-reporter.js:86-90`, titles `:92-95` |
| 3 | A scan with not-checked modules and zero issues posts `success` with `◐ X of N modules passed, K not checked (names) — 0 issues found`. A file-cap hit posts `success` with `◐ Partial: n of m files read ..., rest not checked`. | `github-callback.js:225` and `:207-216` (`treeCoverageOf`) |
| 4 | One function decides the commit state for both hosts: `commitStateOf`. It turns a would-be `success` into `error` when `incompleteRun` is set: an engine fallback, a changed file left unread, or `budgetCutOf`; and `budgetCutOf` is built from `partialStatusOf`, which is a budget cut **or a crashed module or a host-refused read** (`readStatusOf`). So today `error` covers budget cut, crash, host-refused read, unread changed file and fallback. It does not look at not-checked modules, at `coverageTruncated`, or at `unreadFiles` that are not changed files; only those reach `success` with a ◐ text. | `website/app/lib/gate-verdict.js:273-275` (`partialStatusOf`), `:377-386` (`incompleteRun`), `:386-403` (docstring, `commitStateOf`), `:415` (`budgetCutOf`), `:999` (`computeGateVerdict`) |
| 5 | A scan with nothing blocking that was cut by budget, crash or refused read is therefore `error` today. A comment at `github-callback.js:176-179` still says the state "stays success"; that comment is stale. A customer whose branch protection requires `gatetest / scan` is already blocked by our own time-out, crash or host refusal: the case the owner's refund bar is about. **Invariant of this ADR: amber never turns a status that is `error` today into `success`.** | `github-callback.js:176-179`, `gate-verdict.js:273-275,401-403` |
| 6 | Merjax callback sends `passed`, `failed`, `error` or `pending`. A cap hit is `passed` plus a coverage sentence; not-checked modules are appended to a `passed` summary. | `website/app/lib/gluecron-callback.js:213`, `:229`, `:267-293`; contract `docs/contracts/verdict-coverage.v2.json` (optional keys are ignored by readers that do not know them) |
| 7 | The engine already distinguishes `not_checked` from `not_applicable`; the hosted envelope keeps only a free-text `notChecked` string for the first and nothing for the second, so the verdict cannot tell "no such files" from "did not run". | `src/core/not-checked.js:25-51`; `website/app/lib/cli-engine-runner.js:314-316` |
| 8 | Six modules never run hosted (`mutation`, `chaos`, `unitTests`, `integrationTests`, `e2e`, `lint`); the quick suite defers `security`; the full suite defers `mutation`. | `cli-engine-runner.js:66`; `src/core/config.js:37-47` |
| 9 | The CLI engine already has `PARTIAL` and `NOT_CHECKED` gate states, but `resolveGateStatus` takes only `budgetDeferred`, so modules that skipped as not-checked still print `GATE: PASSED`. MCP prints `✅ PASSED` unless a budget sentence exists. | `src/core/gate-status.js:51-56`; `src/reporters/console-reporter.js:280`; `bin/gatetest-mcp.mjs:905` |
| 10 | Scan page headline says "All Clear" when zero issues and no cut, including a cap hit. The grade is withheld for a cut, a crash, a host-refused read, or an engine fallback (`gradeWithheldOf`) but not for a cap hit. | `website/app/scan/status/page.tsx:434`; `gate-verdict.js:503-520` |
| 11 | The v1 API reports `checked: full | partial | not_checked` from the budget cut only; a cap-hit scan with no cut is `full`. The weekly digest says "Not checked" when stored scans were cut or partial. | `website/app/api/v1/scans/[id]/route.ts:26-44`; `docs/api/v1.md:168`; `website/app/lib/weekly-digest.js:30-67` |
| 12 | Caps: 4000 files for every engine tier (Quick included, because `quick` is in `CLI_ENGINE_TIERS`); 6000 only when a base is known (diff-scoped); 60 only for the non-engine in-memory tier; 1 MiB per file; 240 s wall clock. | `website/app/lib/scan-executor.ts:54-56,73,269`; `website/app/lib/scan-engine-dispatch.ts:50`; `website/app/lib/repo-snapshot.js:38`; `website/app/lib/scan-queue-store.js:41` |
| 13 | Unread file names are kept only in the queue result, at most 20 (`unreadPaths`, `changedUnread.paths`). The paid `scans.results` row stores a count split `{binary, oversize, unspecified}` and no names. | `website/app/lib/host-read.js:167-183`; `scan-executor.ts:108-119,182-183,723` |
| 14 | No free re-scan exists. `settlePaidRun(..., "delivered")` keeps the purchase spent; `"failed"` frees it. A delivered partial scan consumes the paid session. The claim key is `{sessionId, kind: "scan" | "fix"}`. | `website/app/api/scan/run/route.ts:516`; `website/app/lib/paid-run-http.ts:26,63-66` |
| 15 | Quick Scan is sold as four modules and the hosted path runs three. | sold: `website/app/lib/checkout-tiers.ts:34` ("syntax, lint, secrets, codeQuality"); measured: `website/app/data/site-stats.json:32-33` (`hosted.free` 3, `quickTierSold` 4); lint is hosted-unsafe (row 8) |
| 16 | The repository has 5,035 tracked files (`git ls-files \| wc -l` at this commit; tracked, not text-only, so an upper bound on what the reader would count). That exceeds the 4000 cap, so a whole-repository hosted scan of this repository is cap-truncated. Rate across customers: not measured (Stage 1 measures it). | command in this row |
| 17 | Capacity: hosted per-PR scans run capped on the 2 vCPU / 3 GB box at load 2.5; an uncapped run of a 5,000-file platform took 515 s locally and 727 s with 1.9 GB peak in that platform's CI. | CLAUDE.md CURRENT FACTS (measured 2026-11-21); `docs/ops/blocking-on-craig.json` `estate-uncapped-scan-capacity` |

## 2. Decision in one paragraph

Every module gets exactly one of three dispositions per scan (ran, applicable but not checked, not applicable), defined once in the engine and carried unchanged to the verdict. A hosted result is green when every applicable module ran over every file in the scan's declared scope; amber when it found nothing blocking but something applicable was not checked (the words say what, in numbers and names); red when something blocking was found; and "could not judge" (today's `error`) in the cases that are already `error`. Amber on `success` never blocks a required status check: both hosts treat `success` as passing, and nothing in this ADR moves an `error` or `failure` to `success`. Amber is informative because "applicable" is judged against the scope the customer saw before paying and the scope of the scan (a diff-scoped pull-request scan is judged on its change). A paid scan stores and prints the names of what it could not read. A free re-run is granted only for a cause a re-run can actually cure (a transient refused read, a budget cut, a crash, a fallback), through our own table and the existing claim mechanism, with no change to price, product or webhook. It is a backstop, never a substitute for a working product: the real fix is that a paid scan reads every file the first time (chunked across worker ticks, cap raised or removed for paid tiers, Stage 3), and until that ships a repository over the cap is told so before payment and the sale is not taken (Stage 2). A file cap is deterministic, so a re-run cannot cure it and no credit is offered for it.

**What the owner should expect:** after Stage 2 publishes the per-tier lists and Stage 3 completes paid scans, amber becomes rare on paid hosted scans. Walk a 3,000-file Full scan (under the cap): the four checks that never run hosted are published for the tier and so are `not_applicable`; live-site checks have no URL and are `not_applicable`; the repository has 3,000 readable files, so nothing is unread; every remaining check ran, so the result is GREEN, "All N modules passed". It goes amber only for a real gap: the known-vulnerability feed unreachable, or a file over 1 MB that is not part of a change. A 5,000-file repository is not sold a whole-repository scan until Stage 3 lets it complete (5.3). Amber stays common on free and per-PR scans of large repositories, where the gap is real and the words say so.

## 3. One definition of "applicable"

### 3.1 The classification

New file `src/core/applicability.js` (engine, so the CLI package ships it; the website imports it the way `github-callback.js` already imports `lib/public-pr-comment`). One function `classifyModule(result, scanContext)` returns `{ disposition: 'ran' | 'not_checked' | 'not_applicable', code, detail }`. The runner records it on every module result; `cli-engine-runner.js:314-316` carries `disposition` and `code` in the hosted envelope instead of the free-text `notChecked` string. Nothing downstream re-derives it (Doctrine 4: a second answer is a bug).

**The rule that stops "not applicable" becoming a place to hide a gap:** a module is `not_applicable` only for a reason the customer could read before buying, or because the repository has nothing of that kind. Anything else that did not run is `not_checked`. The pre-purchase list is the tier's published module list (section 6.4), so editing a published list is how a module legitimately leaves a tier, never a code-side excuse.

### 3.2 The mapping for every existing reason

| Reason | Disposition | Code | Verdict effect | Why |
|---|---|---|---|---|
| Module ran and finished (findings or none) | ran | `ran` | none | |
| Licensed module, entitlement absent, **hosted tier does not include it** (Quick, free public PR comment) | not_applicable | `not_in_tier` | none | Outside the tier's published list; the free-comment footer already says what the paid gate adds |
| Licensed module, entitlement absent, **local CLI or MCP** | not_checked | `needs_key` | amber | The user can have it; ADR-011 already reports it as not checked |
| Hosted-unsafe module (row 8) | not_applicable **only if** the tier's published list says so; else not_checked | `hosted_unsafe` | none / amber | Per-tier lists in 3.5. Until a tier's list names it this is `not_checked`, which is why disclosure (Stage 2) ships before the first amber stage |
| Suite deferral (`SUITE_DEFERRALS`: security in quick, mutation in full) | not_applicable | `suite_deferred` | none | The suite's own published definition |
| Module crashed or threw | not_checked | `crashed` | **could not judge (`error`, as today)** | Our side; `partialStatusOf` already includes it |
| Whole-run time budget reached before it started or finished | not_checked | `budget` | **could not judge (`error`, as today)** | Our side |
| Module needs a fact the environment lacked (offline known-vulnerability feed, advisory list unreadable) | not_checked | `fact_unavailable` | amber | Doctrine 1; `not-checked.js` says so; `success` with ◐ today |
| Module found no file of its kind (no Dockerfile, no WordPress) | not_applicable | `no_files_of_kind` | none | An empty `checks` list (`NO_CHECKS_REASON`, `not-checked.js:66-69`) stays `not_checked`: it looked and could not check. The module's own `applicable()` decides; absence is never inferred from a failed read |
| Fewer files read than the repository has (file cap) | coverage gap, see 3.3 | `file_cap` | amber (`success` with ◐ today) | A property of the read, applied to every file-walking module |
| A file left unread: binary | not_applicable | `binary` | none | Not text; the published limit says binary files are not read |
| A file left unread: over 1 MiB | not_checked | `oversize` | amber | Published limit; no credit |
| A file left unread: host refused or the read failed | not_checked | `read_refused` | **could not judge (`error`, as today)** | `readStatusOf` is in `partialStatusOf`; a transient refusal is curable by a re-run |

An oversize file that is also a changed file in a diff-scoped scan stays `error` (it is an unread changed file, `incompleteRun` kind `unread-changed`, `gate-verdict.js:377-386`); amber for `oversize` applies only to unread files that are not part of the change under review. The verdict-effect column is the single place that decides amber versus could-not-judge, and it only ever moves cases that are `success` today (fact unavailable, file cap, oversize, other not-checked modules) to amber. Disposition says what happened; verdict effect says what a host shows.

### 3.3 Two axes, one amber

Module disposition and file coverage are separate facts and the verdict reads both: `incomplete = (any module not_checked in scope) or (any in-scope file not read)`; an incomplete scan is amber unless a could-not-judge code (crash, budget, refused read, fallback, unread changed file) is present, in which case it is could-not-judge, exactly as today. The headline count is rendered with its unit, so a 1,035-file gap is never disguised as "1 not checked": "Passed, with 2 modules not checked" / "Passed, with 1,035 files not read" / "Passed, with 2 modules and 1,035 files not checked". "Scope" is the scan's declared scope: the whole tree for a push or a paid scan; for a diff-scoped pull-request scan (ADR-020), the changed files plus neighbours, plus the repo-wide checks it could not run (`diffScope.repoWideChecks.notRun`), which count as not checked. Files outside a diff scope are stated as scope, not counted as not read.

### 3.4 Sizing amber so it is information, not noise

Facts: this repository has 5,035 tracked files against a 4,000 cap (row 16), so every whole-repository hosted scan of it is amber until Stage 3 lifts the paid cap (the free scans keep the cap). Every pull-request scan on it, being diff-scoped with the change fully read, is green or amber for specific modules only. The rate for customer repositories is unknown, so Stage 1 adds a histogram (reason-code counts, shown in `/admin`) before Stage 4 turns amber on. Reason codes exist only for scans run after Stage 1; for history the histogram uses a read-only derivation from the stored fields (`coverageTruncated`, `filesInRepo`, `unreadFiles` counts, `engineMeta.deferred` and crash entries, the free-text `notChecked`), labelled "derived" and approximate, or waits 14 days of live data where the derivation cannot tell two codes apart. Stage 4 ships a per-reason demotion table in one file so a reason that turns out to be 80 percent of scans can be moved by evidence, not by a code search. Amber reasons that are permanent for a surface (hosted-unsafe on any tier) are removed from amber by publishing the scope (Stages 2 and 6), not by hiding them.

### 3.5 What never runs hosted, per tier (measured 2026-11-22 from `DEFAULT_CONFIG.suites`, `src/core/config.js`)

| Tier (suite) | Modules in suite | Never run hosted (`HOSTED_UNSAFE_MODULES` within the suite) | Hosted count |
|---|---|---|---|
| Quick (hosted allow-list; suite `quick` lists 42) | sold 4 | linting | 3 |
| Full and Scan+Fix (`full`) | 92 | linting, unit tests, integration tests, end-to-end tests (4) | 88 |
| Forensic (`nuclear`; fact: `engineSuiteForTier` returns `"nuclear"` for that tier, `scan-engine-dispatch.ts:166`) | 100 | linting, unit tests, integration tests, end-to-end tests, mutation testing, chaos testing (6) | 94 |

Mutation and chaos testing are not in the `full` suite at all, yet the Full description names only those two and omits the other four (`checkout-tiers.ts:37-42`). The live-site checks (accessibility, performance, links, web headers, visual) need a deployed site and are not applicable to a repository scan; their per-scan classification comes from Stage 1 and each tier's published list is **generated** from a real hosted dry run (`site-stats.json` style), never hand-typed. Display names come from one new map (`MODULE_DISPLAY_NAMES`, one home in `src/core/applicability.js`): none exists today (searched `src/core` and `website/app/lib`; `src/core/registry.js` holds ids only). Examples here use display names; module ids never reach a customer.

### 3.6 Scope of each product

| Product | Design here, or out of scope |
|---|---|
| Hosted repository scans: Quick, Full, Scan+Fix, Forensic | In scope: everything in this ADR |
| Fix runs (Scan+Fix, Forensic delivery) | The fix PR is built from the scan's stored findings (`kind: "fix"` claim, separate from the scan claim). An incomplete scan means the fix covers only findings in files that were read; the fix report says so in the scan report's words. No re-fix credit: out of scope, tracked as proposed item 11 |
| Website (`web_scan`) and WordPress (`wp_health`) full reports | Fulfilled by `full-report-auth`, not `/api/scan/run` (`checkout-tiers.ts:60-80`). Classification and amber wording apply to their suites (live-site modules not run are `not_checked`); disclosure goes on `/web` and `/wp`. No file cap, no credit: out of scope, tracked as proposed item 12 |
| Continuous ($49/mo, every push) | Per-push scans are diff-scoped (ADR-020): the amber rules apply to the change. No credit: the next push scans again and there is no one-time purchase to cure. A whole-tree push scan uses the same 3.4 demotion table |
| Free public-repo PR comment | Same classification; licensed modules are `not_in_tier` (ADR-011); no credit (free) |

## 4. Verdict states and the mapping on every surface

### 4.1 States (one function, `computeGateVerdict`)

| State | Meaning | Today's equivalent |
|---|---|---|
| GREEN | Every applicable module ran over every in-scope file, nothing blocking | `success`, "All N modules passed" |
| AMBER | Nothing blocking in what ran; something applicable or in scope was not checked; the change under review (diff scope, or all files on a whole-repository scan) was fully read | `success` with a `◐` text today (rows 3 and 9) |
| RED | A blocking finding | `failure` |
| COULD NOT JUDGE | Unchanged, stays `error`: engine fallback, nothing ran, a changed file unread, a budget cut, a crashed module, a host-refused read (open question 2) | `error` |

`commitStateOf` gains `verdict.amber` (a boolean from `computeGateVerdict`) and keeps returning one of four host states; amber is not a fifth host state. `verdict.amber` is never true when `incompleteRun` is set, and a test pins the invariant: every fixture whose commit state is `error` before this ADR is `error` after it. Both host callbacks read `verdict.amber` and `verdict.notChecked = { modules, files, names[] }`.

### 4.2 What amber is where the host has no amber (GitHub)

| Option | A required status check does | Needs | Verdict |
|---|---|---|---|
| 1. Commit status `success`, description starts `◐ Passed, with N not checked` | Passes (it is `success`): **amber on `success` never blocks a required status check**. Visible only in the description text | Nothing; what ships today for rows 3 | **Stage 5, now** |
| 2. Add a check run named like the status, conclusion `neutral`, with the not-checked list as the check-run output; keep posting the status `success` | Status passes; GitHub treats a `neutral` check conclusion as passing for required checks (GitHub documentation; not verified in this session, Stage 9 verifies with a real required check before shipping) | Checks write permission on the App: Sync Rule surface 4, declared in `src/core/github-app-permissions.js`, listing and install page updated in the same commit, **every installation re-consents**. Owner hands | Stage 9, optional, owner's call |
| 3. `error` or `failure` | Blocks the merge | | **Rejected**: it would make a customer whose branch protection requires our status wait on a result that found nothing wrong; `error` is reserved for "could not judge", which the owner's bar already counts as the worst case (row 5) |

The Action reporter's own precedent (row 2) is `neutral` for partial, so Option 2 is the same word on the same surface. The two paths must agree on one table; Stage 9 imports `conclusionFor` from one place.

### 4.3 What amber is on Merjax

The callback accepts `passed|failed|error|pending` (row 6). A fourth `status` value is unsafe to assume: an older reader that does not know it may treat it as a failure (unverified). **Proposal to the Merjax lead (a message, not a change here):** keep `status: "passed"` and add optional keys under a new contract `docs/contracts/verdict-completeness.v1.json`: `completeness: "complete" | "incomplete"`, `notChecked: { modules: n, files: n }`, `sentence`. Readers that do not know them ignore them, exactly as `verdict-coverage.v2` already says. Merjax renders amber when it ships support; until then it shows the `sentence` in the summary, which is what it shows today. No Merjax code or API is touched by this repository.

### 4.4 Surface by state (exact words)

Words are plain, vendor-neutral and carry no internal identifiers. `N` and `M` come from the verdict; names are module display names or file paths as in section 5.2. GitHub descriptions are cut at 140 characters (the existing slice), and the cut keeps the clause that starts `Passed, with`.

| Surface | GREEN | AMBER | RED | COULD NOT JUDGE |
|---|---|---|---|---|
| GitHub commit status (`success` / `success` / `failure` / `error`) | `All N modules passed — 0 issues found` (whole-repository scan; N is the scan's own generated count: 88 or fewer for Full, 49 is the standard suite's, never typed); a diff-scoped scan starts `Diff-scoped: ` as today | `◐ Passed, with 2 not checked (Known-vulnerability feed, Accessibility) — 0 issues found` ; files: `◐ Passed, with 1,035 files not read (4,000 of 5,035 read) — 0 issues found` | `3 blocking issues — fix before merge` (existing text) | `Could not judge — ...` (existing, unchanged) |
| Merjax callback | `status passed`, summary `49 modules passed, 0 issues` | `status passed`, summary `Passed, with 2 modules not checked (Known-vulnerability feed, Accessibility) — 0 issues`, plus `completeness: incomplete` and `notChecked` | `status failed` (unchanged) | `status error` (unchanged) |
| PR comment (both hosts) | `All N checks passed.` (N generated, as above) | First line `Passed, with 2 checks not checked.` then a "Not checked" list with a reason per item, then the report link | blocking list first (existing) | the existing "could not judge" block |
| Scan page headline | `All Clear` | `Passed, with 2 not checked` (never "All Clear") | `3 Issues Found` | `Not Checked` / `Partial Scan` (existing) |
| Scan page body | n/a | a "Not checked" section: modules with reasons; unread files per section 5.2; the re-scan button when entitled | findings | existing |
| Grade | letter | letter **with the word "partial"** next to it for a gap that is a published limit or the file cap; **withheld** where already withheld (cut, crash, host-refused read, fallback). Rationale in 4.5 | letter | withheld (existing) |
| Badge | `GateTest A` | `GateTest A (partial)` or, when the grade is withheld, today's "not fully checked" text | `GateTest F` | existing ungraded text |
| `/api/score` | score | score with `complete: false` and `notChecked` | score | existing |
| Weekly digest | no change | one line per repo: `2 scans this week passed with parts not checked (details on the report)`. Today's "Not checked" wording stays for cut scans | no change | no change |
| `/api/v1/scans/{id}` | `complete: true` | `complete: false`, `notChecked: {modules, files}`, `checked` unchanged (additive; open question 4) | unchanged | unchanged |
| CLI summary | `GATE: PASSED` | `GATE: PASSED (2 not checked)`, exit code 0 as today; `--strict-complete` is not added (YAGNI) | `GATE: BLOCKED` | existing `PARTIAL` / `NOT CHECKED` |
| MCP | `✅ PASSED` | `◐ PASSED, with 2 not checked: <names>` | `❌ BLOCKED` | existing labels |

### 4.4a Green means "the change", not "the whole repository", for pull-request scans

A diff-scoped scan (ADR-020) is judged on its change, and a reader must tell that from a whole-repository green at a glance. Four places carry it: (1) the status description begins `Diff-scoped:` (existing text, `github-callback.js:211-232`) while a whole-repository green begins `All N modules passed`, so the first word differs; (2) the first line of the PR comment is `Clear for this change: 12 changed files and what they touch. The rest of the repository was not scanned in this run.`; (3) the scan page headline is `Clear for this change` for a diff-scoped result and `All Clear` only for a whole-tree result; (4) the Marketplace listing paragraph "what the status means" (`integrations/marketplace/listing.md`) says a pull-request status describes the change and the whole repository is scanned on push and on request. The same scope sentence rides the Merjax `sentence` key.

### 4.5 Grade, badge, score, privacy

- A grade over files that were not read is a score of a subset (Doctrine 6). The scan page shows the letter beside the words "partial: 4,000 of 5,035 files read" so the owner of the result sees both; the public badge and `/api/score` carry "(partial)" and never a bare letter for an amber result. The badge is an image URL we serve inside customers' READMEs, so the new text appears there with no edit on their side; that is a public-facing change and is on the owner list (section 13). Grade withholding for cuts, crashes, refused reads and fallbacks is unchanged (`gate-verdict.js:503-520`).
- Private repositories stay private (owner rule 2026-11-21): score, badge, findings and history of a private repository are never public; unknown visibility is private. Nothing in this ADR changes who can read a result. Not-checked counts appear on private results only to those who already see them; the GitHub status description carries counts and module names, never file paths.

## 5. D2: the unread files, the disclosure, and the free re-scan

### 5.1 Data model, retention, who can read it

New table by migration (`store-to-migration` pattern; the next free number after `0007_digest_sends.sql` at build time, because open PRs may hold `0008`): `scan_coverage_gaps (scan_id, tenant, code, count, names text[], names_truncated bool, grouped jsonb, created_at)`, one row per reason code per scan, scoped by the same tenant key every scan table uses.

- **Bound:** at most 200 names per reason code and 1,000 per scan, sorted by path. Beyond the bound `names_truncated = true` and `grouped` holds directory counts (`src/legacy/: 812 files`), so 30,000 unread files store kilobytes.
- **Binary files are never listed by name**: counts by extension (`png 900, woff2 200`).
- **Truncated wording:** "Not read: 1,035 files. First 200 shown; the rest are grouped by folder below." Never "and more".
- The reader's 20-name cap in `host-read.js:167-183` rises to the 200 bound; `changedUnread.paths` keeps its role. The paid `scans.results` row gains `gapSummary` (counts by code); names live in the side table so a result row stays small.
- **Retention:** a gap row has the lifetime of the scan row it describes (foreign key on `scan_id` with delete cascade, and a test that purging a scan leaves no gap rows). No separate period: a second retention clock would outlive the result it explains. The retention period of the scan row itself is not measured here (there is no scan-row purge job in `website/app/lib` that I found; the adoption-events job is the only retention job, 13 months, `adoption-retention.js`); the privacy page's retention statement is checked in Stage 7.
- **Who can read the names:** the paid report page and the v1 API key that owns the scan. **The purchase link is a bearer URL**: the checkout session id sits in the success-page URL (`paid-session-claims` comments say so), so anyone holding the link sees the report. Unread file paths are the same class of exposure as the file paths the findings in that report already carry; they add no new class, and the report page says "Anyone with this link can read this report" next to the names. Never on the badge, `/api/score`, the digest body, the status description or telemetry.
- Existing stored rows have no gap data; their report says "Gap list not recorded for this scan" (Doctrine 1: a missing record is "not checked", never an empty list).

### 5.2 What the report says per reason

| Code | Report sentence (customer words) | Verdict effect |
|---|---|---|
| `binary` | "Binary files are not read (png 900, woff2 200)." | none; counts only |
| `oversize` | "Not read because larger than 1 MB: `path` (3.2 MB), ..." | amber; published limit |
| `file_cap` | "Not read: the scan reads up to 4,000 files and this repository has 5,035. Not read: `path`, ..." | amber; after Stage 2 this appears only when the repository grew between checkout and scan |
| `read_refused` | "Not read: your git host did not let us read these files (it refused or timed out): `path`, ..." | could not judge; re-scan eligible |
| `budget` | "Not checked: the scan ran out of time before these checks started: Accessibility, Known-vulnerability feed." | could not judge; re-scan eligible |
| `crashed` | "Not checked: this check failed to run: Accessibility." | could not judge; re-scan eligible |

### 5.3 What a paid scan does about size, before payment (Stage 2)

**The cap cannot be cured by a re-run:** `files.slice(0, 4000)` (`scan-executor.ts:269`) is deterministic, so a second run reads the same 4,000 files. A credit for `file_cap` would be a promise we cannot keep, so none is offered. The fix is at the cause (5.4) and, until it ships, at the sale.

- **The check:** at checkout, before the Stripe session is created (`website/app/api/checkout/route.ts`), count the files the scan would read: `GET /repos/{owner}/{repo}/git/trees/{ref}?recursive=1` (GitHub) or the Merjax equivalent, through the existing `github-tree-walker.js`, which already handles the ~100k-entry truncation by walking subtrees. The count applies the executor's own file filter (one definition, imported, never a second list of excluded directories) and the 1 MiB / binary rule, which needs each entry's size. **Today the tree path carries paths only:** `github-tree-walker.js` returns paths, `truncated` and `warning`, and `fetchTree` drops `size` (`gluecron-client.ts:752-757` keeps `{path, type}` only), so Stage 2 carries `size` through both before the count can apply the 1 MiB rule. It is not a new endpoint family: the tree call exists in `github-tree-walker.js` and `gluecron-client.ts:632-639`, and the App permission `contents` it falls under is already declared; `src/core/github-app-permissions.js` maps endpoints to a permission key by pattern (`:164` covers `git/trees`), so Stage 2 changes no permission. **Two further facts Stage 2 must handle:** checkout reads nothing from the repository today, it only validates the URL shape (`checkout/route.ts:148-154`) and holds no installation token, so Stage 2 adds the installation lookup the scan uses; and the anonymous tree call is the last rung and is limited to 60 requests per hour per IP (`gluecron-client.ts:626-635`), so Stage 2 caches the count per repository and ref in Postgres for a short bounded time and rate-limits the checkout path, otherwise a handful of buyers behind one address would exhaust it.
- **Policy, chosen: over the cap, the sale of a whole-repository tier is not taken** until Stage 3 lifts the cap. The page says: "This repository has about 5,035 files we can read. A hosted scan reads up to 4,000, so we cannot give you a complete scan yet. You have not been charged." and links the free command-line scan, which has no cap. Why not "proceed with the exact coverage stated": it is legally disclosure but it sells a $99 to $399 scan we already know is incomplete, which is the refund conversation the owner's bar forbids; a customer who ticks a box and then reads "Passed, with 1,035 files not read" has bought a product that does not do what its name says. The cost is the sales of repositories over 4,000 files (our own repository included) for the weeks Stage 3 takes; that is smaller and cleaner than a refund queue, and a sale refused costs no support time. Open question 7 gives the owner the opposite choice.
- **Count unknown: the sale is not taken blind (rule, recommended).** A whole-repository paid tier requires a readable count to be sold. When the count cannot be read (a private repository the App cannot see, a truncated tree beyond the walker, the host unreachable or rate-limited), checkout says why and how to make it readable ("We cannot see this repository. Install the GateTest app on it, or grant it read access, then try again"; "Your git host did not answer; try again in a minute") and takes no payment. This is what makes the 5.6 sentence "we tell you before you pay if your repository is larger" true for every sale. The cost is a few lost impulse sales where the customer cannot or will not grant access. Open question 11; default: not sold blind. A paid scan that then hits the cap (the repository grew after checkout) is the rare path in 5.5.
- Diff-scoped pull-request scans and Continuous are not whole-tree reads and are not subject to this gate.

### 5.4 The fix at the cause: a paid scan reads every file (Stage 3)

Measured facts: an uncapped 5,000-file platform took 515 s locally and 727 s with 1.9 GB peak in that platform's CI; the box is 2 vCPU / 3 GB at load 2.5 and also serves the site; one tick has a 240 s wall-clock budget (`scan-queue-store.js:41`). Those give three separate problems with three different answers:

| Problem | Needs the larger box? | Design |
|---|---|---|
| Wall clock above 240 s per tick | No | **Continuation across worker ticks.** A paid scan whose budget ends with modules not started re-queues the remainder (`scan_queue` row stays `running`, `continuation` counter, bounded to N ticks), persists each finished module's result **in Postgres** (never on one host's disk: the control plane assumes no single process or host), and merges on completion; whether the snapshot is re-fetched per tick or cached is an input to the Stage 3b ADR, not decided here. Today the budget cut marks the rest "not checked" (`error`); for paid scans it instead continues, so the paid scan completes, and the `budget` code stays reserved for free scans and for a paid scan that exhausts N continuations (then a human case) |
| File cap (4,000) | Depends on peak memory | Raise the paid cap to the measured safe value (`WIDE_MAX_FILES` 6,000 already exists) in Stage 3a; remove it only when 3a's measurement shows the heaviest module group fits in memory beside the site |
| Peak memory (1.9 GB at 5,000 files) | **Yes, if** the measured peak at the target size exceeds the headroom on the box | Cross-file modules (import graph, structure "absent file" checks) need the whole tree in one process, so sharding by file range does not lower their peak. File-local pattern modules can shard by file range across ticks (a second saving, Stage 3b). If 3a shows the peak over headroom, Stage 3c is the ADR-013 runner `gatetest-ci-1` (roughly four times the `gatetest-1` price, ADR-013 section 6) or a resize: Craig's order (`estate-uncapped-scan-capacity`) |

Stage 3a is first and measurement only: per-phase time and peak resident memory for a paid scan at 1,000, 4,000 and 6,000 files, in the foreground with a bound, recorded as an addendum to this ADR. It decides which of the three answers the box can already carry. A cap is never raised past a measured memory limit: a killed worker is a refund.

### 5.5 The free re-scan: a backstop for causes a re-run can cure

One re-run of the **same tier on the same repository (lower-cased owner/name) within 30 days of delivery**, redeemable once, granted automatically only when the cause is classified **transient**. A cause that repeats on every run is deterministic, and a re-run of it is the same failure; for those the remedy is the fix at the cause, never a credit.

**Classification from stored facts** (Stage 8 reads them; Stage 1 makes sure they are recorded: per-module durations and error class are not verified to be stored today):

| Code | Transient (credit) when | Deterministic (no credit; operator case) when |
|---|---|---|
| `read_refused` | the host answered 5xx, timed out or rate-limited (429, or 403 with a rate-limit header) | 401, 403 or 404 on a file the tree listed: access or App scope, possibly our defect |
| `budget` | projected work fits: stored durations of the modules that ran plus the tier's median durations for the modules not started are at most 90 percent of the budget (the box was slow or busy) | projected work exceeds the budget: a repository that needs 300 s is cut at 240 s every time. The fix is Stage 3 (continuation), not a re-run |
| `crashed` | the error class is infrastructure: worker restart, out-of-memory kill of the process, a database or network timeout | the module threw: a module defect of ours, same on every run |
| engine fallback | the full engine was unavailable at run time | the fallback recurs on a second run |

**Not granted** for `file_cap`, `oversize`, `binary` or `no_files_of_kind` (a re-run reads the same files) nor for any deterministic cause. A deterministic paid failure opens an operator case (the medic board, `docs/ops/MEDIC.md`) at once; the customer is told plainly: "We could not complete this scan because of a fault on our side. We will tell you within [3 business days] what we are doing about it and re-run it at our cost; if we cannot, you can ask for a refund and we will give it." For a crashed module that is our defect, a stated time to fix and a re-run at our cost (an operator-triggered re-run, no customer action). **A repeat paid failure opens a human case that may end in a refund**; the refund rule for deterministic paid failures is on the owner list (Boss Rule 9, question 13). A `file_cap` on a paid scan after Stage 2 can occur only if the repository grew after checkout; it takes the same operator path, and a count of these is a metric that alerts when it is not zero. The re-run reads the repository head at redemption, not the original commit.

**Granting without Stripe (Boss Rule 6) and atomically.** Table `rescan_credits (id, session_id UNIQUE, tenant, repo, tier, reason_codes[], granted_at, expires_at, redeemed_at, redeemed_scan_id)`. `settlePaidRun` closes the scan claim through its own `sql` (`paid-run-http.ts:63-66`), so one transaction cannot span both. The grant is therefore **idempotent and self-healing** instead: `INSERT ... ON CONFLICT (session_id) DO NOTHING`, run right after `settlePaidRun(..., "delivered")`, and run again when the report page or the status route loads a delivered scan with a transient cause and no credit row (so a crash between settle and insert leaves nothing lost, and double-calls grant one credit). An insert failure is logged and surfaced as an operator case, never swallowed.

**Redemption.** The customer posts to `/api/scan/run` with the original session id, as the first run does. The route already verifies the Stripe session and payment, resolves the paid tier from the payment's metadata (the URL tier is untrusted) and binds repository and tier (`run/route.ts:364-440`, `claimPaidRun(... bound.targetKey, bound.tier)` at `:474`). Redemption reuses that code path unchanged and differs only in the claim kind: it claims `{sessionId, kind: "rescan"}` after finding a valid unredeemed credit. The repository and tier binding therefore cannot be bypassed: a credit for repo A cannot run repo B because `bound.targetKey` differs from the credit's repo. **Fact (re-read this session):** `kind` is plain `TEXT` with primary key `(session_id, kind)` in `0003_paid_session_claims.sql`; the only constraint is the JS array `KINDS = ['scan','fix']` (`website/app/lib/paid-session-claims.js:31`) and the TS union `kind: "scan" | "fix"` (`paid-run-http.ts:26`). Adding `'rescan'` is a change to those two lines, no migration.

**Abuse bounds:** one credit per paid session; tied to repo and tier; expires at 30 days; a re-run that is itself cut for a could-not-judge reason does not mint another credit but opens an operator case that may end in a refund. Fix runs (`kind: "fix"`) are not part of this entitlement (3.6).

**Trigger:** under the report's "Not checked" section: "Part of your repository could not be checked. Run it again free: [Re-scan now] (valid until 23 Dec 2026)", present only while a credit is valid, repeated in the scan-complete e-mail (one more sentence, no new template). A customer without a credit sees the reason and a support link, never a dead button.

### 5.6 Disclosure before payment (CGA: the limit is known before the customer pays)

Shown on the pricing card, the checkout page before the payment button, and the checkout line description. Vendor-neutral, per tier, with the non-hosted list generated from 3.5:

> **What a hosted scan reads.** We read text files up to 1 MB each, up to [4,000] files per scan, and we count your files before you pay and tell you if your repository is larger. Binary files are not read. A hosted scan does not run linting, unit tests, integration tests or end-to-end tests [Forensic and Quick lists differ; the page lists the ones for the tier you are buying, including mutation testing and chaos testing where relevant]. Those need your own build environment; run them in your own CI. If we cannot read part of your repository or a check fails to run, your report lists exactly what was not checked. If a second run can fix it, you get one free re-scan within 30 days; if it cannot, we fix the cause and re-run it at our cost, and you can ask for a refund.

The bracketed number is imported from the executor's constant, and the lists from the tier's generated published list, never typed (Sync Rule). A sentence like "the free re-scan covers the gap" does not appear anywhere: a file cap is told before payment and is fixed in the product, not re-run.

Reading of the Consumer Guarantees Act used here (unverified; a New Zealand lawyer confirms before launch copy is final; this is not legal advice): a service must be provided with reasonable care and skill and be fit for its stated purpose, and a customer with a failed guarantee has remedies including having the service redone or a refund. Published limits and a free redo for curable causes are consistent with that; they do not remove the remedy, and the support refund path stays. "No refunds unless we have to" is met by making refunds unnecessary, not by wording that discourages asking.

## 6. Quick Scan: sold four, hosted three

Under D4 every Quick scan is amber forever unless this is resolved: linting is part of what is sold and never runs hosted (row 15). Options for the owner (the pricing table and listing: Boss Rules 3 and 8):

| Option | What changes | Cost |
|---|---|---|
| A. Sell what runs: Quick is "3 checks: syntax, secrets, code quality"; linting is listed as a command-line/CI check. `hosted_unsafe` becomes `not_applicable` for Quick because the published list no longer includes it | `checkout-tiers.ts:34` modules and description, `Pricing.tsx` Quick card, `integrations/marketplace/listing.md`, `site-stats.json` `quickTierSold` 4 to 3 (generated), CLAUDE.md PRICING row ("4 modules"). Price stays $29 (his call) | Honest today. A buyer who compared "4 modules" sees 3; copy says why |
| B. Make linting hosted-safe and keep four: built-in rule set only, never load repository configuration, reported as "linting (built-in rules only)" | Engine module gains a hosted mode; corpus precision run; determinism check | Real work and a reduced check under the old name, itself a claim to qualify; does not remove amber for repositories whose lint configuration matters |
| C. Keep four sold, accept permanent amber on Quick | none | **Rejected**: every $29 customer sees "passed, with 1 not checked" on every scan |

**Recommendation: A now, B later if there is demand.** Until the owner chooses, Stage 6 does not ship and Quick keeps today's behaviour (a ◐ success line), recorded as a Known Issue; Quick is the only tier excluded from amber. The same publication rule applies to Full, Scan+Fix and Forensic (3.5): their lists are published in Stage 2, before amber.

## 7. Staged execution

Each stage is its own PR (one cause, named tests, Sync Rule surfaces in the same commit). Every stage ships its control pair: the real case that fires, and the case beside it that must stay quiet. Order matters: the size gate and the disclosure (2) and paid completeness (3) come before the first amber stage (4), so a paid scan is not amber forever.

| Stage | What | Control pair | Retires |
|---|---|---|---|
| 1. Classification | `src/core/applicability.js` with `MODULE_DISPLAY_NAMES`; runner records `disposition` + `code`; hosted envelope carries both; reason histogram in `/admin` with the derived-history rule of 3.4 | fires: a crashed module is `not_checked`/`crashed`; an offline known-vulnerability check is `fact_unavailable`. Quiet: a repository with no Dockerfile makes the Docker check `not_applicable`; a module with an empty `checks` list stays `not_checked` | the free-text `notChecked` string in the envelope (`cli-engine-runner.js:316`); ad-hoc `skipKind` branching in `gate-verdict.js` |
| 2. Disclosure and size gate | checkout count (5.3), "not taken over the cap" page, per-tier generated non-hosted lists (3.5), the 5.6 text on the pricing card and checkout, Full/Scan+Fix/Forensic descriptions corrected (`checkout-tiers.ts:37-42`) | fires: a 5,035-file repository sees the refusal before any Stripe session exists. Quiet: a 300-file repository sees no notice; a diff-scoped or Continuous path never counts files | the incomplete "mutation + chaos" sentence; the missing pre-payment limit |
| 3a. Measure | per-phase time and peak memory at 1,000 / 4,000 / 6,000 files, foreground, bounded | n/a (measurement addendum) | guesses about capacity |
| 3b. Complete paid scans: **two-turn design, its own ADR before any build (ENGINEERING_STANDARD section 9)** | The ADR must answer: (1) where per-module results live (Postgres only, no local-disk snapshot that assumes one host; or state the single-box assumption and the stage that retires it); (2) idempotency when a tick dies mid-module (a module re-runs from a clean state, results written once per `(scan, module)`); (3) deterministic merge of findings (stable order and identity, the one finding identity of Doctrine 4); (4) queue fairness on the two drain lanes and a bound on continuation ticks per paid scan (`N`, owner question 12); (5) cost per scan in ticks and database writes; (6) what the free per-PR path keeps. Stage 3a measurement stays first and feeds it | fires: a scan that needs three ticks completes with every module run and no `budget` code. Quiet: a free public scan keeps 4,000 / 240 s and still reports `budget`; killing a tick mid-module yields the same findings as an uninterrupted run | the paid-tier cap and the budget cut for paid scans |
| 3c. Capacity (Craig) | ADR-013 runner or resize, only if 3a says the peak does not fit | | the paid-tier cap entirely, and the size gate |
| 4. Verdict | `computeGateVerdict` returns `amber` and `notChecked`; `commitStateOf` states unchanged; per-reason demotion table in one file; `amberSentence` | fires: zero issues, `file_cap`, 4,000 of 5,035 read: GitHub `success`, "Passed, with 1,035 files not read". Quiet: **a crashed module, a refused read and a budget cut stay `error`**; a diff-scoped PR whose changed files were read and whose repo-wide checks ran is green; a complete scan keeps "All N modules passed" | the three hand-built partial description branches in `github-callback.js:207-225` and the append in `gluecron-callback.js:278-293`; the stale comment at `:176-179` |
| 5. Surfaces | scan page, PR comment first lines (4.4a), grade qualifier, badge, `/api/score`, digest, v1 additive fields, `docs/api/v1.md`; 5b CLI and MCP wording and a package release | fires: scan page "Passed, with 2 not checked" not "All Clear". Quiet: a green scan's page and badge are unchanged; CLI exit code unchanged | "All Clear" for a gap; the bare letter on a cap hit; `✅ PASSED` for a run with not-checked modules |
| 6. Quick scope (owner's decision) | per section 6 | fires: Quick no longer amber for linting. Quiet: Full still lists linting as not hosted | the "4 modules" claim on every surface |
| 7. Gap data and report | `scan_coverage_gaps` migration, reader cap to 200, report sections (5.2), retention FK, access wording | fires: a 1.5 MB file is named in the paid report; 3,000 unread are grouped by folder; binaries counted by extension. Quiet: badge, score and digest of a private repo contain no path (extend the leak tests); purging a scan removes its gap rows | the 20-name cap; "count only" in `scans.results` |
| 8. Re-scan credit | `rescan_credits` migration, `'rescan'` in `KINDS` and the TS union, idempotent grant, self-healing grant on page load, redeem route, button, e-mail sentence | fires: a delivered scan with a `read_refused` cause grants one credit, redeemed once. Quiet: `file_cap`, `oversize` and `binary` grant none; a second redemption is refused; a credit for repo A cannot run repo B; two concurrent grants make one row | the paid session being spent by a scan a re-run can cure |
| 9. Check run `neutral` (optional, Craig) | Checks permission declared; Option 2 of 4.2 | fires: amber posts status `success` plus a `neutral` check run with the list. Quiet: green posts no check run | text-only amber on GitHub |

### 7.1 Tests that pin today's strings and must change in the stage that moves them

Measured by grepping `tests/*.test.js` for the current strings (`Partial: `, `not checked`, `All Clear`, `PASSED`); the stage greps again at build time, and a test that survives unchanged is a signal the change did not take: `tests/github-callback.test.js`, `tests/gluecron-callback.test.js`, `tests/gate-verdict.test.js`, `tests/app-server-commit-status.test.js`, `tests/cut-shapes-both-hosts.test.js`, `tests/hosted-coverage-summaries.test.js`, `tests/plain-summary-cut-first.test.js`, `tests/read-partial-retry.test.js`, `tests/budget-cut-always-reported.test.js`, `tests/budget-never-fake-pass.test.js`, `tests/gt-f15-no-grade-when-cut.test.js`, `tests/gt-f94-crash-headline-partial.test.js`, `tests/gt-3-12-budget-surfaces.test.js`, `tests/gt-3-12-part2-budget-everywhere.test.js`, `tests/licensed-not-checked-19550.test.js`, `tests/mcp-not-checked-19550.test.js`, `tests/nothing-checked.test.js`, `tests/cve-feed-bounded-time.test.js`, `tests/admin-repo-scan-honest.test.js`, and for the CLI line `tests/cli-args.test.js`. Also `tests/module-count-sync.test.js` and `tests/marketplace-sync.test.js` for Stages 2 and 6, `tests/paid-session-claims*` for Stage 8, and `tests/public-copy-vendor-neutral.test.js` plus `tests/retired-names.test.js` for every new customer sentence.

### 7.2 Sync Rule surfaces

Website: `Pricing.tsx`, `checkout-tiers.ts`, checkout page, scan page, `/web` and `/wp`, `/noise` and docs pages describing statuses. Marketplace listing `integrations/marketplace/listing.md`: "what the status means" (4.4a) and the Quick row (Stage 6). App permissions: unchanged for Stages 1 to 8 (the checkout count uses the already-declared `contents` permission); Stage 9 adds `checks: write` in `src/core/github-app-permissions.js` with listing and install page agreeing in the same commit and `scripts/marketplace-preflight.js` checking the live App. `docs/api/v1.md`: `complete`, `notChecked`, and the corrected description of `checked`. Npm package: CLI and MCP wording is a release (Craig approves each). `docs/DOCTRINE.md` section 4 gains a row: applicability (`src/core/applicability.js`).

## 8. Rules rewritten in the implementing PRs (not in this one)

- Stage 4 rewrites CLAUDE.md Doctrine 1 by one sentence: "A hosted result is green only when every applicable check ran over the scan's declared scope; otherwise it is amber and says what was not checked; a result that could not be judged stays `error`" and `docs/DOCTRINE.md` sections 1 and 4.
- Stage 6 edits the CLAUDE.md PRICING row for Quick only after Craig chooses.
- Stage 8 adds one line to the PRICING notes: "a paid scan delivered with a cause a re-run can cure grants one free re-scan within 30 days; no Stripe change".

## 9. Proposed ledger items (for `docs/plans/build-plan.json`; the lead owns that file; ids are the lead's to assign)

1. Applicability classification and display-name map, amber-reason histogram (Stage 1).
2. Pre-purchase size gate, per-tier published non-hosted lists, corrected tier descriptions (Stage 2; sale policy `blocked` on Craig).
3. Paid-scan completeness: measure (3a), continuation across ticks and paid cap (3b), capacity order (3c, `blocked` on Craig, same decision as `estate-uncapped-scan-capacity`).
4. One amber verdict, both hosts, with the error-stays-error invariant test (Stage 4).
5. Amber on every customer surface and the v1 fields; CLI and MCP wording and release (Stage 5).
6. Quick Scan scope (Stage 6, `blocked` on Craig).
7. Unread-file list stored with retention and printed with the report (Stage 7).
8. Free re-scan for transient causes, with the classification, and the operator case with refund path for deterministic ones (Stage 8). 8a. Stage 3b's own ADR (two-turn design).
9. Optional GitHub check run `neutral` (Stage 9, `blocked` on Craig).
10. A Merjax-lead message proposing `verdict-completeness.v1` (contract file lands in Stage 5).
11. Fix-run coverage statement and any re-fix remedy (out of scope here).
12. URL tiers (`web_scan`, `wp_health`): classification wording and disclosure on `/web` and `/wp` (out of scope here).
(The stale comment at `github-callback.js:176-179` is fixed inside Stage 4, no separate item.)

## 10. Cost (estimates, not quotes)

Engineering: stages 1 to 5 are the bulk; 7 and 8 are one migration each and one route; 3b is the largest single piece (continuation and snapshot life). Compute: 3a is measurement on the existing box; 3c, only if 3a requires it, is the ADR-013 runner (about four times the `gatetest-1` price per ADR-013 section 6; re-read the live price) or a resize, Craig's pick. A granted credit costs one scan of compute, bounded by one per paid session and by the share of paid scans cut for a could-not-judge reason, which Stage 1 measures. Revenue: Stage 2 refuses sales of whole-repository scans over 4,000 files until Stage 3 ships; the count of refused checkouts is logged so the cost of that decision is measured, not guessed. Refund exposure is the cost this removes.

## 11. Rollback

Stages 1 and 4: the amber builder sits behind the one demotion table; setting every amber reason to "ignore" returns today's strings (cases that are `error` today stay `error` in both directions, so the rollback cannot weaken a block). A code revert is one PR. Stage 2: the gate is one flag in the checkout route; disabling it takes the old sale behaviour back and the disclosure text stays (it is true either way). Stages 7 and 8 are additive tables and a claim literal; a revert leaves unused tables and a credit unredeemable. Stage 5b and the npm packages roll forward only (a published version stays on npm). Stage 9 is revoked by removing the permission request.

## 12. Alternatives rejected

- **Amber as `error` or `failure` on GitHub:** blocks merges that found nothing wrong (4.2).
- **Mapping crash and refused read to amber:** they are `error` today; moving them to `success` would let a merge through on a scan that did not run (review finding B1).
- **A free re-scan for the file cap:** the cap is deterministic; the re-run is identical (review finding B2).
- **Selling the over-cap scan with the exact coverage stated:** disclosure is honest but the product is knowingly incomplete; chosen against, owner may override (question 7).
- **Treat a delivered incomplete paid scan as `failed` so the customer can run again:** hides a delivered result, counts a failure attempt against the purchase, and allows unlimited re-runs.
- **Raise the cap on the current box and call it done:** unmeasured memory and time on a shared box; a killed worker is the refund event.
- **Mark a module `not_applicable` whenever it did not run on a surface:** that is how a green hides a gap; 3.1 ties it to a published list.
- **A fourth Merjax `status` value:** compatibility unverified; additive optional keys are safe (4.3).
- **Withhold every grade on every amber:** a large paid repository would show no grade; a qualified letter is more honest and still useful.
- **Store unread names inside `scans.results`:** unbounded rows; a bounded side table with grouping and a delete cascade is queryable and capped.

## 13. Steps that need Craig's hands

Also to be written to `docs/ops/blocking-on-craig.json` by the orchestrator when this ADR is accepted (this PR changes no owner document).

1. **Over-cap sale policy** (5.3): not taken (recommended) or sold with the exact coverage stated. Boss Rules 3 and 9. Default: not taken.
2. **Per-tier published non-hosted lists** (3.5, 5.6): approve the generated lists as the public statement of what each tier does not run, including the corrected Full, Scan+Fix and Forensic descriptions. Boss Rules 3 and 8. Default: Stage 2 publishes them (they are a factual correction of the sold description) but the owner reads them first.
3. **Quick Scan sold list** (section 6): A, B or C. Default: Quick excluded from amber, Known Issue.
4. **Crash and refused read stay `error`** (question 2): confirm.
5. **Remedy or none for fix runs, URL tiers, Continuous** (3.6): confirm "out of scope, tracked" or ask for a remedy. Default: out of scope.
6. **Badge wording "(partial)"** in customers' READMEs (4.5): public-facing. Default: as designed.
7. **GitHub check run** (Stage 9): the Checks write permission and every installation's re-consent (Boss Rule 7, Sync Rule surface 4). Default: does not run.
8. **Capacity** (Stage 3c): only if 3a says the box cannot carry it; ADR-013 runner or resize (money, Boss Rule 9). Default: paid cap stays at the measured safe value and the size gate stays on.
9. **Release** (Stage 5b): publish `@gatetest/cli` and `@gatetest/mcp-server` with the new wording.
10. **Counsel:** confirm the 5.6 reading of the Consumer Guarantees Act before the disclosure copy ships (Boss Rules 8 and 9).
11. **Third sale option** (5.3): take the sale with an explicit coverage tick, completed through Stage 3b once it exists, up to a ceiling. Boss Rules 3 and 9. Default: not taken.
12. **Continuation-tick bound `N`** per paid scan (Stage 3b ADR). Default: set by the Stage 3b ADR from the 3a measurement.
13. **Count-unknown rule** (5.3): never sell a whole-repository tier without a readable count. Boss Rule 9. Default: not sold blind.
14. **Refund rule for deterministic paid failures** (5.5): a paid scan delivered incomplete for a deterministic cause on our side, not fixed and re-run at our cost within the stated time, is refunded in full on request. Boss Rule 9. Default: support decides case by case under the Consumer Guarantees Act; no automatic rule.

## 14. Open questions for Craig (each with a recommendation and the default if unanswered)

1. **Quick Scan sold list.** Recommend A. Default: Quick excluded from amber, Known Issue.
2. **Crash, host-refused read and budget cut: amber or `error`?** All three are `error` today. Recommend keep `error`; amber on them would turn a status that blocks required checks today into one that passes, on a scan that did not fully run, which weakens protection. Revisit the budget cut after Stage 3b, because paid scans then continue instead of cutting. Default: keep `error`.
3. **GitHub amber presentation.** Recommend Option 1 now, Option 2 after you approve the permission. Default: Option 1.
4. **v1 API `checked` field.** Recommend additive only (`complete`, `notChecked`). Default: additive only.
5. **The "N" in "passed, with N not checked".** Recommend units shown. Default: units shown.
6. **Re-scan terms:** one free re-scan, 30 days, transient causes only (refused read, budget, crash, fallback, each classified in 5.5; a deterministic cause gets the fix and an operator case, not a credit), one credit per paid session, a second failure opens a human case. Default: as written.
7. **Over-cap sale policy.** Recommend not taking the sale until Stage 3 lifts the cap (5.3). Alternative: sell with the exact coverage stated and an acknowledgement. Default: not taken.
8. **Grade under amber:** qualified letter. Default: as recommended.
9. **Amber-rate guard:** if the histogram shows more than half of scans of a tier would be amber for one reason, pause Stage 4 for that reason until its cause is fixed, not ship constant amber. Default: pause for that reason.
10. **Fix runs, URL tiers, Continuous:** out of scope, tracked (3.6). Default: as stated.
11. **Count-unknown rule.** Recommend: a whole-repository paid tier is never sold without a readable file count; checkout says why and how to make it readable (install the app, grant access, retry). Alternative: sell on the stated limit. Default: not sold blind.
12. **Third sale option and ceiling.** Beyond "not taken" (recommended) and "sold with the stated coverage": take the sale with an explicit coverage tick and complete it through Stage 3b once it exists, with a size ceiling above which no sale is taken. Default: not taken. The bound `N` on continuation ticks per paid scan is set in the Stage 3b ADR.
13. **Refund rule for deterministic paid failures.** Recommend: refunded in full on request, without argument, when we do not fix and re-run at our cost within the stated time. Default: case by case under the Consumer Guarantees Act.

## 15. Not verified in this session

GitHub's treatment of `neutral` for required checks (documentation, not exercised); whether an older Merjax reader fails on an unknown `status`; the rate of cap-truncated scans among customers (Stage 1); per-phase time and memory beyond the single 2026-11-21 measurement (Stage 3a); that per-module durations and error classes are stored today (needed by the 5.5 classification; Stage 1 records them); the scan-row retention period (none found); the Consumer Guarantees Act reading in 5.6; whether the Merjax tree endpoint matches the GitHub one for the size count. Resolved since the first draft: Forensic runs the `nuclear` suite (`scan-engine-dispatch.ts:166`); the tree path drops sizes and checkout has no token (5.3); `kind` in `paid_session_claims` is plain `TEXT` with primary key `(session_id, kind)`, constrained only by the JS `KINDS` array and the TS union (`0003_paid_session_claims.sql`, `paid-session-claims.js:31`, `paid-run-http.ts:26`); the tree call is already in the codebase and under the declared `contents` permission.
