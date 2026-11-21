# ADR-029: A hosted scan is green only when every applicable check ran; otherwise it says what was not checked, and a paid scan that could not read everything is re-run free

**Status:** PROPOSED, 2026-11-22. Design only: the PR that adds this file changes no code, test, rule or owner document. Writing it needs no authorization. Stages 1 to 3 and 5 to 7a are routine code inside the approved architecture. Stage 4 touches the pricing table (Boss Rule 3) and Stage 8 needs an App permission (Boss Rule 7 / Sync Rule surface 4); both wait for Craig. Stage 7b needs capacity he orders (ADR-013).
**Mandate (owner Craig, 2026-11-22, approved):** D4: "a hosted scan's result is GREEN only when every applicable check ran; otherwise AMBER: passed, with N not checked". D2: "a paid scan that could not read every file names the unread files in the report and the customer gets a free re-scan". His bar the same day: "we cannot be in a situation where customers are demanding refunds that means the product is not working" and "no refunds unless we have to". New Zealand's Consumer Guarantees Act applies (reading of the Act below is unverified, not legal advice).
**Plan items:** none yet. The proposed list is section 9; the orchestrator adds items when `docs/plans/build-plan.json` is next edited.
**Builds on, and does not redesign:** CLAUDE.md Doctrine 1 (three-state answers, print the third) and 6 (say what was not checked, a fallback never wears the green tick), ADR-020 (diff-scoped hosted scans: a scope is not a failed read), ADR-013 and ADR-027 (the capacity that lifts the caps), ADR-011 (licensed modules report not checked), KI 169 (a run that did not fully run is `error`, never `success`).
**Numbering:** 029 is the next free number. `merjax/main` holds 011, 020, 021, 023, 024, 027 and 028; no remote branch carries a 029 under `docs/plans/`.

## 1. What is true today (measured 2026-11-22 on `merjax/main` `e21d69148`)

The planning scout read a checkout 51 commits behind; every row below was re-opened at `e21d69148`. Corrections to the scout: row 4 and 5 (a budget cut is already `error`, not `success`) and row 12 (the cap is 4000 for every engine tier including Quick; 60 applies only to the non-engine tier).

| # | Fact | Evidence (file:line at `e21d69148`) |
|---|---|---|
| 1 | No amber state exists. GitHub gets one commit status, context `gatetest / scan`, states `success`, `failure`, `error`, `pending` (the statuses API has no fifth value). | `website/app/lib/github-callback.js:74` (context), `:908-912` (`postCommitStatus`) |
| 2 | The Action reporter is the only user of check runs, and it already maps "not everything was checked" to conclusion `neutral` (only a real pass is `success`, only blocked is `failure`). | `src/reporters/check-run-reporter.js:86-90`, titles `:92-95` |
| 3 | A scan with not-checked modules and zero issues posts `success` with `◐ X of N modules passed, K not checked (names) — 0 issues found`. A file-cap hit posts `success` with `◐ Partial: n of m files read ..., rest not checked`. | `github-callback.js:225` and `:207-216` (`treeCoverageOf`) |
| 4 | One function decides the commit state for both hosts: `commitStateOf`. It turns a would-be `success` into `error` for an engine fallback, a changed file left unread, or a budget cut. It does not look at not-checked modules, at `coverageTruncated`, or at `unreadFiles` that are not changed files. | `website/app/lib/gate-verdict.js:377-386` (`incompleteRun`), `:401-403` (`commitStateOf`), `:999` (`computeGateVerdict`) |
| 5 | Because of row 4, a budget-cut scan with nothing blocking is `error` today. A comment at `github-callback.js:176-179` still says the state "stays success"; that comment is stale. A customer whose branch protection requires `gatetest / scan` is already blocked by our own time-out, which is the case the owner's refund bar is about. | `github-callback.js:176-179`, `gate-verdict.js:401-403` |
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

Every module gets exactly one of three dispositions per scan (ran, applicable but not checked, not applicable), defined once in the engine and carried unchanged to the verdict. A hosted result is green when every applicable module ran over every file in the scan's declared scope; amber when it found nothing blocking but something applicable was not checked (the words say what, in numbers and names); red when something blocking was found; and "could not judge" (today's `error`) in the cases that are already `error`. Amber is informative because "applicable" is judged against the scope the customer saw before paying and the scope of the scan (a diff-scoped pull-request scan is judged on its change). A paid scan stores and prints the names of what it could not read, and when the cause is on our side it grants one free re-run, redeemed through our own table and the existing claim mechanism, with no change to price, product or webhook. The real fix is that the paid scan reads everything the first time; that waits on measurement and capacity.

## 3. One definition of "applicable"

### 3.1 The classification

New file `src/core/applicability.js` (engine, so the CLI package ships it; the website imports it the way `github-callback.js` already imports `lib/public-pr-comment`). One function `classifyModule(result, scanContext)` returns `{ disposition: 'ran' | 'not_checked' | 'not_applicable', code, detail }`. The runner records it on every module result; `cli-engine-runner.js:314-316` carries `disposition` and `code` in the hosted envelope instead of the free-text `notChecked` string. Nothing downstream re-derives it (Doctrine 4: a second answer is a bug).

**The rule that stops "not applicable" becoming a place to hide a gap:** a module is `not_applicable` only for a reason the customer could read before buying, or because the repository has nothing of that kind. Anything else that did not run is `not_checked`. The pre-purchase list is the tier's published module list (section 6.4), so editing a published list is how a module legitimately leaves a tier, never a code-side excuse.

### 3.2 The mapping for every existing reason

| Reason | Disposition | Code | Why |
|---|---|---|---|
| Module ran and finished (findings or none) | ran | `ran` | |
| Licensed module, entitlement absent, **hosted tier does not include it** (Quick, free public PR comment) | not_applicable | `not_in_tier` | Outside the tier's published list; the free-comment footer already says what the paid gate adds |
| Licensed module, entitlement absent, **local CLI or MCP** | not_checked | `needs_key` | The user can have it; ADR-011 already reports it as not checked |
| Hosted-unsafe module (row 8) | not_applicable **only if** the tier's published list says so; else not_checked | `hosted_unsafe` | Full already says it. Quick does not (section 7, Stage 4). Until a tier's list says so this is `not_checked`, which is why Quick would be amber forever |
| Suite deferral (`SUITE_DEFERRALS`: security in quick, mutation in full) | not_applicable | `suite_deferred` | The suite's own published definition; the reason string already names where it runs |
| Module crashed or threw | not_checked | `crashed` | Our side; gradeWithheld already treats it as a cut |
| Whole-run time budget reached before it started or finished | not_checked | `budget` | Our side |
| Module needs a fact the environment lacked (`cveFeed` offline, advisory list unreadable) | not_checked | `fact_unavailable` | Doctrine 1; `not-checked.js` already says so |
| Module found no file of its kind to look at (no Dockerfile, no WordPress) | not_applicable | `no_files_of_kind` | An empty `checks` list (the engine's `NO_CHECKS_REASON`, `not-checked.js:66-69`) stays `not_checked`: that means it looked and could not check, not that nothing was there. The module's own `applicable()` decides; absence is never inferred from a failed read |
| Fewer files read than the repository has (file cap) | coverage gap, see 3.3 | `file_cap` | A property of the read, applied to every file-walking module |
| A file left unread, per file: binary | not_applicable | `binary` | Not text; the published limit says binary files are not read |
| A file left unread: over 1 MiB | not_checked | `oversize` | Published limit, so no re-scan credit (section 5), but it is not checked |
| A file left unread: host refused or the read failed | not_checked | `read_refused` | Our side or the host's; re-scan eligible |

### 3.3 Two axes, one amber

Module disposition and file coverage are separate facts and the verdict reads both: `incomplete = (any module not_checked in scope) or (any in-scope file not read)`. The headline count is rendered with its unit, so a 1,035-file gap is never disguised as "1 not checked": "Passed, with 2 modules not checked" / "Passed, with 1,035 files not read" / "Passed, with 2 modules and 1,035 files not checked". "Scope" is the scan's declared scope: the whole tree for a push or a paid scan; for a diff-scoped pull-request scan (ADR-020), the changed files plus neighbours, plus the repo-wide checks it could not run (`diffScope.repoWideChecks.notRun`), which count as not checked. Files outside a diff scope are stated as scope, not counted as not read.

### 3.4 Sizing amber so it is information, not noise

Facts: this repository has 5,035 tracked files against a 4,000 cap (row 16), so every whole-repository hosted scan of it is amber until Stage 7. Every pull-request scan on it, being diff-scoped with the change fully read, is green or amber for specific modules only. The rate for customer repositories is unknown, so Stage 1 adds a histogram (reason code counts over the last 30 days of `scan_queue.result_json` and `scans.results`, shown in `/admin`) before Stage 2 turns amber on, and Stage 2 ships a per-reason demotion table in one file so a reason that turns out to be 80 percent of scans can be moved by evidence, not by a code search. Amber reasons that are permanent for a surface (hosted-unsafe on Quick) are removed from amber by publishing the scope (Stage 4), not by hiding them.

## 4. Verdict states and the mapping on every surface

### 4.1 States (one function, `computeGateVerdict`)

| State | Meaning | Today's equivalent |
|---|---|---|
| GREEN | Every applicable module ran over every in-scope file, nothing blocking | `success`, "All N modules passed" |
| AMBER | Nothing blocking in what ran; something applicable or in scope was not checked; the change under review (diff scope, or all files on a whole-repository scan) was fully read | `success` with a `◐` text today (rows 3 and 9) |
| RED | A blocking finding | `failure` |
| COULD NOT JUDGE | Unchanged: engine fallback, nothing ran, or a changed file unread, or the budget cut. Stays `error` (open question 2) | `error` |

`commitStateOf` gains `verdict.amber` (a boolean from `computeGateVerdict`) and keeps returning one of four host states; amber is not a fifth host state. Both host callbacks read `verdict.amber` and `verdict.notChecked = { modules, files, names[] }`.

### 4.2 What amber is where the host has no amber (GitHub)

| Option | A required status check does | Needs | Verdict |
|---|---|---|---|
| 1. Commit status `success`, description starts `◐ Passed, with N not checked` | Passes (it is `success`). Visible only in the description text | Nothing; what ships today for rows 3 | **Stage 3, now** |
| 2. Add a check run named like the status, conclusion `neutral`, with the not-checked list as the check-run output; keep posting the status `success` | Status passes; GitHub treats a `neutral` check conclusion as passing for required checks (GitHub documentation; not verified in this session, Stage 8 verifies with a real required check before shipping) | Checks write permission on the App: Sync Rule surface 4, declared in `src/core/github-app-permissions.js`, listing and install page updated in the same commit, **every installation re-consents**. Owner hands | Stage 8, optional, owner's call |
| 3. `error` or `failure` | Blocks the merge | | **Rejected**: it would make a customer whose branch protection requires our status wait on a result that found nothing wrong; `error` is reserved for "could not judge", which the owner's bar already counts as the worst case (row 5) |

The Action reporter's own precedent (row 2) is `neutral` for partial, so Option 2 is the same word on the same surface. The two paths must agree on one table; Stage 8 imports `conclusionFor` from one place.

### 4.3 What amber is on Merjax

The callback accepts `passed|failed|error|pending` (row 6). A fourth `status` value is unsafe to assume: an older reader that does not know it may treat it as a failure (unverified). **Proposal to the Merjax lead (a message, not a change here):** keep `status: "passed"` and add optional keys under a new contract `docs/contracts/verdict-completeness.v1.json`: `completeness: "complete" | "incomplete"`, `notChecked: { modules: n, files: n }`, `sentence`. Readers that do not know them ignore them, exactly as `verdict-coverage.v2` already says. Merjax renders amber when it ships support; until then it shows the `sentence` in the summary, which is what it shows today. No Merjax code or API is touched by this repository.

### 4.4 Surface by state (exact words)

Words are plain, vendor-neutral and carry no internal identifiers. `N` and `M` come from the verdict; names are module display names or file paths as in section 5.2. GitHub descriptions are cut at 140 characters (the existing slice), and the cut keeps the clause that starts `Passed, with`.

| Surface | GREEN | AMBER | RED | COULD NOT JUDGE |
|---|---|---|---|---|
| GitHub commit status (`success` / `success` / `failure` / `error`) | `All 49 modules passed — 0 issues found` | `◐ Passed, with 2 not checked (cveFeed, a11y) — 0 issues found` ; files: `◐ Passed, with 1,035 files not read (4,000 of 5,035 read) — 0 issues found` | `3 blocking issues — fix before merge` (existing text) | `Could not judge — ...` (existing, unchanged) |
| Merjax callback | `status passed`, summary `49 modules passed, 0 issues` | `status passed`, summary `Passed, with 2 modules not checked (...) — 0 issues`, plus `completeness: incomplete` and `notChecked` | `status failed` (unchanged) | `status error` (unchanged) |
| PR comment (both hosts) | `All 49 checks passed.` | First line `Passed, with 2 checks not checked.` then a "Not checked" list with a reason per item, then the report link | blocking list first (existing) | the existing "could not judge" block |
| Scan page headline | `All Clear` | `Passed, with 2 not checked` (never "All Clear") | `3 Issues Found` | `Not Checked` / `Partial Scan` (existing) |
| Scan page body | n/a | a "Not checked" section: modules with reasons; unread files per section 5.2; the re-scan button when entitled | findings | existing |
| Grade | letter | letter **with the word "partial"** next to it for a gap that is a published limit or the file cap; **withheld** where already withheld (cut, crash, host-refused read, fallback). Rationale in 4.5 | letter | withheld (existing) |
| Badge | `GateTest A` | `GateTest A (partial)` or, when the grade is withheld, today's "not fully checked" text | `GateTest F` | existing ungraded text |
| `/api/score` | score | score with `complete: false` and `notChecked` | score | existing |
| Weekly digest | no change | one line per repo: `2 scans this week passed with parts not checked (details on the report)`. Today's "Not checked" wording stays for cut scans | no change | no change |
| `/api/v1/scans/{id}` | `complete: true` | `complete: false`, `notChecked: {modules, files}`, `checked` unchanged (additive; open question 4) | unchanged | unchanged |
| CLI summary | `GATE: PASSED` | `GATE: PASSED (2 not checked)`, exit code 0 as today; `--strict-complete` is not added (YAGNI) | `GATE: BLOCKED` | existing `PARTIAL` / `NOT CHECKED` |
| MCP | `✅ PASSED` | `◐ PASSED, with 2 not checked: <names>` | `❌ BLOCKED` | existing labels |

### 4.5 Grade, badge, score, privacy

- A grade over files that were not read is a score of a subset (Doctrine 6). The scan page shows the letter beside the words "partial: 4,000 of 5,035 files read" so the owner of the result sees both; the public badge and `/api/score` carry "(partial)" and never a bare letter for an amber result. Grade withholding for cuts, crashes, refused reads and fallbacks is unchanged (`gate-verdict.js:503-520`).
- Private repositories stay private (owner rule 2026-11-21): score, badge, findings and history of a private repository are never public; unknown visibility is private. Nothing in this ADR changes who can read a result. Not-checked counts appear on private results only to those who already see them; the GitHub status description carries counts and module names, never file paths.

## 5. D2: the unread files, and the free re-scan

### 5.1 Data model

New table by migration (`store-to-migration` pattern; the next free number after `0007_digest_sends.sql` at build time, because open PRs may hold `0008`): `scan_coverage_gaps (scan_id, tenant, code, count, names text[], names_truncated bool, grouped jsonb, created_at)`, one row per reason code per scan, scoped by the same tenant key every scan table uses.

- **Bound:** at most 200 names per reason code and 1,000 per scan, in a deterministic order (sorted by path). Beyond the bound, `names_truncated = true` and `grouped` holds directory counts (`src/legacy/: 812 files`), so a repository of 30,000 unread files stores kilobytes, never megabytes.
- **Binary files are never listed by name.** They are `not_applicable` and are reported as counts by extension (`png 900, woff2 200`), so a repository of images does not produce a wall of names.
- **Truncated wording:** "Not read: 1,035 files. First 200 shown; the rest are grouped by folder below." Never "and more".
- The reader's 20-name cap in `host-read.js:167-183` rises to the 200 bound; `changedUnread.paths` keeps its role as the changed-file list. The paid `scans.results` row gets the same `unreadFiles` object plus `gapSummary` (counts by code); the names live in the new table, not in `results`, so a result row stays small.
- Existing stored rows have no gap data; the report says "Gap list not recorded for this scan" for those (Doctrine 1: a missing record is "not checked", never an empty list).

### 5.2 What the report says per reason

| Code | Report sentence (customer words) | Counts as |
|---|---|---|
| `binary` | "Binary files are not read (png 900, woff2 200)." | not applicable; no list |
| `oversize` | "Not read because larger than 1 MB: `path` (3.2 MB), ..." | not checked; published limit |
| `file_cap` | "Not read: the scan reads up to 4,000 files and this repository has 5,035. Not read: `path`, ..." | not checked; our side |
| `read_refused` | "Not read: your git host did not let us read these files (it refused or timed out): `path`, ..." | not checked; our side |
| `budget` | "Not checked: the scan ran out of time before these checks started: cveFeed, a11y." | not checked; our side |
| `crashed` | "Not checked: this check failed to run: a11y." | not checked; our side |

Who can read the list: the file names of a private repository are private. The list is rendered only on the paid report page behind the same access as the report (the purchase session link and the signed-in owner), never on the badge, `/api/score`, the digest body, the status description or telemetry. The v1 API returns names only to the key that owns the scan.

### 5.3 What "free re-scan" is, exactly

One re-run of the **same tier on the same repository (lower-cased owner/name) within 30 days of the original delivery**, redeemable once, granted automatically when the paid scan was delivered incomplete and **the cause is on our side**: `file_cap`, `read_refused`, `budget`, `crashed`, or an engine fallback. Not granted when the only gaps are `binary`, `oversize` or `no_files_of_kind`: those are limits the customer was shown before paying (5.5), and a second run reads the same files. The re-run reads the repository head at redemption time, not the original commit (a stale re-run would re-prove nothing).

**How it is granted without touching Stripe (Boss Rule 6):** our own table `rescan_credits (id, session_id, tenant, repo, tier, reason_codes[], granted_at, expires_at, redeemed_at, redeemed_scan_id)`. At the end of `/api/scan/run` (`route.ts:516`), a delivered scan whose verdict is amber for an our-side code inserts one credit (unique on `session_id`), in the same transaction as `settlePaidRun(... "delivered")`. Redemption posts to `/api/scan/run` with the credit id; the route verifies the credit (unexpired, unredeemed, repo and tier match, session owner), then claims `{sessionId, kind: "rescan"}`. `ClaimKey.kind` today is `"scan" | "fix"` (`paid-run-http.ts:26`), so the claim store gets one more literal (a code change in Stage 6; whether the claims table constrains `kind` in SQL is unverified and Stage 6 checks it). No price, product, webhook or Stripe configuration changes.

**Abuse bounds:** one credit per paid session; the credit names the repo and tier, so it cannot move to another repository or to a higher tier; it expires at 30 days; a re-run that is itself incomplete for an our-side reason does not mint another credit but opens an operator case (the medic board, `docs/ops/MEDIC.md`) so a human contacts the customer, and a refund stays available through support (the CGA remedy path is untouched). A fix PR purchase (`kind: "fix"`) is not part of this entitlement. The credit is visible and counted in the admin console.

**Trigger:** the result page shows, under the "Not checked" section, "We could not read all of your repository. Run it again free: [Re-scan now] (valid until 23 Dec 2026)". The button is present only while a credit is valid, and the same text is e-mailed in the receipt-follow-up (the existing scan-complete mail; one more sentence, no new template). A customer without a credit sees the reason and a support link, never a dead button.

### 5.4 The stronger fix: complete the first time

The credit is the backstop. The product answer is that a paid scan has no file cap. The cap's only reason is the box (row 17): a 5,000-file repository took 515 s locally and 727 s with 1.9 GB peak in CI against a 240 s budget and a 3 GB box at load 2.5 that also runs the site. Stages:

- **7a (inside pre-authorization):** measure. Per-phase time and peak resident memory for a paid scan on the box at 1,000, 4,000 and 6,000 files, in the foreground, with a bound, recorded in the ADR's follow-up. Raise the paid-tier cap to the measured safe value (the `WIDE_MAX_FILES` constant, 6,000, already exists for diff reads) only if the measurement says memory and time fit with headroom; never raise a cap that makes a worker die (a killed worker is a refund).
- **7b (Craig's hands):** a dedicated lane for paid scans on capacity that fits: either the ADR-013 runner `gatetest-ci-1` (documented as roughly four times the cost of the 2 vCPU / 4 GB `gatetest-1`; ADR-013 section 6) or a resize of `gatetest-1`. This is the open `estate-uncapped-scan-capacity` item. With it, the cap and the 240 s budget are removed for paid tiers only; public free scans keep both. The 1 MiB per-file limit stays and stays published.

### 5.5 Disclosure before payment (CGA: the limit is known before the customer pays)

Shown on the pricing card, on the checkout page before the payment button, and in the checkout line description (all vendor-neutral, shown only on surfaces the customer reads before paying):

> **What a hosted scan reads.** We read text files up to 1 MB each, up to [4,000] files per scan. Binary files are not read. Running your own tests, linting and mutation testing need your own CI and are not part of a hosted scan. If we cannot read part of your repository, your report lists exactly what was not read. If the reason is on our side, you get one free re-scan within 30 days.

The bracketed number is imported from the same constant the executor uses (`scan-executor.ts` `ENGINE_MAX_FILES`), never typed (Sync Rule). Stage 5b adds a pre-purchase size notice: before the payment button, a read-only tree count of the repository the customer typed, and "Your repository has about 5,000 files; this scan reads up to 4,000" when it exceeds the limit, so the customer chooses knowingly. The tree call is the same read the scan makes; the Sync Rule check on `github-app-permissions.js` is part of that stage.

Reading of the Consumer Guarantees Act used here (unverified; a New Zealand lawyer confirms before launch copy is final; this is not legal advice): a service must be provided with reasonable care and skill and be fit for its stated purpose, and a customer with a failed guarantee has remedies including having the service redone or a refund. Published limits and a free redo are consistent with that; they do not remove the remedy, and the support refund path stays. This is why the ADR keeps "no refunds unless we have to" as a policy of making refunds unnecessary, not a wording that discourages asking.

## 6. Quick Scan: sold four, hosted three

Under D4 every Quick scan is amber forever unless this is resolved, because lint (hosted-unsafe: it executes repository configuration) is part of what is sold and never runs hosted (row 15). Options for the owner; this touches the pricing table and the listing, so it is Boss Rule 3 and 8.

| Option | What changes | Cost |
|---|---|---|
| A. Sell what runs: Quick is "3 checks: syntax, secrets, code quality"; lint is listed as a CLI/CI check. `hosted_unsafe` becomes `not_applicable` for Quick because the published list no longer includes it | `checkout-tiers.ts:34` modules and description, `Pricing.tsx` Quick card, `integrations/marketplace/listing.md`, `site-stats.json` `quickTierSold` 4 to 3 (generated), CLAUDE.md PRICING row ("4 modules"). Price stays $29 (his call whether it should) | Honest today. A buyer who compared "4 modules" sees 3; copy says why |
| B. Make lint hosted-safe and keep four: run the linter only with a built-in rule set and never load repository configuration, reported honestly as "lint (built-in rules only)" | Engine module `lint` gains a hosted mode; corpus precision run; determinism check | Real work and a reduced check under the old name, which is itself a claim to qualify. Larger, and does not make Quick amber-free for repositories whose lint config matters |
| C. Keep four sold, accept permanent amber on Quick | none | **Rejected**: every $29 customer sees "passed, with 1 not checked" on every scan; that is the refund conversation D4 exists to prevent |

**Recommendation: A now, B later if there is demand.** It is the only option that is true on day one and costs one copy PR. Until the owner chooses, Stage 4 does not ship and the Quick tier keeps today's behaviour (a `◐` success line) with the gap recorded as a Known Issue; Quick is the only tier excluded from amber.

## 7. Staged execution

Each stage is its own PR (one cause, named tests, Sync Rule surfaces in the same commit). Every stage ships with its control pair: the real case that fires, and the case beside it that must stay quiet.

| Stage | What | Control pair | Retires |
|---|---|---|---|
| 1. Classification | `src/core/applicability.js`; runner records `disposition` + `code`; hosted envelope carries both; reason histogram in `/admin` | fires: a crashed module is `not_checked`, an offline `cveFeed` is `not_checked`. Quiet: a repository with no Dockerfile makes the Docker module `not_applicable`, and a module with an empty `checks` list stays `not_checked` | the free-text `notChecked` string in the envelope (`cli-engine-runner.js:316`); ad-hoc `skipKind` branching in `gate-verdict.js` |
| 2. Verdict | `computeGateVerdict` returns `amber` and `notChecked`; `commitStateOf` unchanged states; per-reason demotion table in one file; amber builder `amberSentence` in `gate-verdict.js` | fires: zero issues, cap hit, 4,000 of 5,035 read: GitHub `success` and "Passed, with 1,035 files not read". Quiet: a diff-scoped PR whose changed files were all read and whose repo-wide checks ran is green; a clean complete scan keeps "All N modules passed" | the three hand-built "partial" description branches in `github-callback.js:207-225` and the matching append in `gluecron-callback.js:278-293`; the stale comment at `github-callback.js:176-179` |
| 3. Surfaces | scan page, PR comment, grade qualifier, badge, `/api/score`, digest, v1 additive fields, `docs/api/v1.md` | fires: scan page shows "Passed, with 2 not checked" not "All Clear". Quiet: a green scan's page and badge are byte-identical to today | the "All Clear" headline for a gap; the bare letter on a cap hit |
| 3b. CLI and MCP wording | `resolveGateStatus` reads not-checked modules; console banner and MCP line; a package release (`@gatetest/cli`, `@gatetest/mcp-server`) after merge | fires: a run with a licensed module not checked prints `GATE: PASSED (1 not checked)`. Quiet: exit code unchanged, a full run prints exactly today's line | `✅ PASSED` for a run with not-checked modules |
| 4. Quick scope (owner's decision) | per section 6 | fires: Quick no longer amber for lint. Quiet: Full still lists lint as not hosted | the "4 modules" claim on every surface |
| 5. Gap data and report | `scan_coverage_gaps` migration; reader cap 20 to 200; report sections per 5.2; admin visibility; privacy tests | fires: a 1.5 MB file is named in the paid report, a 3,000-file gap is grouped by folder, binaries are counted by extension. Quiet: the badge, score and digest of a private repo contain no path (extend the existing leak tests) | the 20-name cap; "unread count only" in `scans.results` |
| 5b. Disclosure | the 5.5 text on the pricing card and checkout; pre-purchase size notice | fires: a 5,000-file repo shows the notice before the payment button. Quiet: a 300-file repo shows no notice | the missing pre-payment limit statement |
| 6. Re-scan entitlement | `rescan_credits` migration, claim kind `rescan`, grant at settle, redeem route, button, e-mail sentence | fires: a delivered scan amber for `file_cap` grants one credit; redemption runs once. Quiet: a scan amber only for `binary` or `oversize` grants none; a second redemption is refused; a credit for repo A cannot run repo B | the paid session being spent by an incomplete scan |
| 7a. Measure and raise paid cap | per 5.4 | fires: a 5,000-file repo completes under the measured bound on the paid lane. Quiet: a free public scan keeps 4,000 / 240 s | none until measured |
| 7b. Capacity (Craig) | ADR-013 runner or resize | | the paid-tier cap |
| 8. Check run `neutral` (optional, Craig) | Checks permission declared; Option 2 of 4.2 | fires: amber posts status `success` plus a `neutral` check run with the list. Quiet: green posts no check run | the text-only amber on GitHub |

### 7.1 Tests that pin today's strings and must change in the stage that moves them

Measured by grepping `tests/*.test.js` for the current strings (`Partial: `, `not checked`, `All Clear`, `PASSED`); the stage greps again at build time, a test that survives the change unchanged is a signal the change did not take:
`tests/github-callback.test.js`, `tests/gluecron-callback.test.js`, `tests/gate-verdict.test.js`, `tests/app-server-commit-status.test.js`, `tests/cut-shapes-both-hosts.test.js`, `tests/hosted-coverage-summaries.test.js`, `tests/plain-summary-cut-first.test.js`, `tests/read-partial-retry.test.js`, `tests/budget-cut-always-reported.test.js`, `tests/budget-never-fake-pass.test.js`, `tests/gt-f15-no-grade-when-cut.test.js`, `tests/gt-f94-crash-headline-partial.test.js`, `tests/gt-3-12-budget-surfaces.test.js`, `tests/gt-3-12-part2-budget-everywhere.test.js`, `tests/licensed-not-checked-19550.test.js`, `tests/mcp-not-checked-19550.test.js`, `tests/nothing-checked.test.js`, `tests/cve-feed-bounded-time.test.js`, `tests/admin-repo-scan-honest.test.js`, and for the CLI line `tests/cli-args.test.js`. Also `tests/module-count-sync.test.js` and `tests/marketplace-sync.test.js` for Stage 4 (the Quick count) and Stage 8 (permissions), and `tests/public-copy-vendor-neutral.test.js` plus `tests/retired-names.test.js` for every new customer sentence.

### 7.2 Sync Rule surfaces

Website: `Pricing.tsx`, `checkout-tiers.ts`, checkout page, scan page, `/noise` and docs pages that describe statuses. Marketplace listing `integrations/marketplace/listing.md`: the "what the status means" paragraph and the Quick row (Stage 4). App permissions: unchanged for Stages 1 to 7; Stage 8 adds `checks: write` in `src/core/github-app-permissions.js` with the listing and install page agreeing in the same commit, and `scripts/marketplace-preflight.js` checking the live App. Stage 5b's tree count: confirm the endpoint is already declared there. `docs/api/v1.md`: `complete`, `notChecked`, and the corrected description of `checked`. Npm package: CLI and MCP wording is a release (Craig approves each). `docs/DOCTRINE.md` section 4 gains a row: applicability (`src/core/applicability.js`).

## 8. Rules rewritten in the implementing PRs (not in this one)

- Stage 2 rewrites CLAUDE.md Doctrine 1 by one sentence: "A hosted result is green only when every applicable check ran over the scan's declared scope; otherwise it is amber and says what was not checked" and `docs/DOCTRINE.md` section 1 and 4 accordingly.
- Stage 4 edits the CLAUDE.md PRICING row for Quick only after Craig chooses.
- Stage 6 adds one line to CLAUDE.md PRICING notes: "a paid scan delivered incomplete for a reason on our side grants one free re-scan, 30 days; no Stripe change".

## 9. Proposed ledger items (for `docs/plans/build-plan.json`; the lead owns that file; ids are the lead's to assign)

1. Applicability classification in the engine and the hosted envelope (Stage 1), plus the amber-reason histogram.
2. One amber verdict, both hosts, per-reason demotion table (Stage 2).
3. Amber on every customer surface and the v1 fields (Stage 3); CLI and MCP wording and release (3b).
4. Quick Scan scope: owner's decision on sold list (Stage 4, `blocked` on Craig).
5. Unread-file list stored and printed with the report (Stage 5); disclosure and pre-purchase size notice (5b).
6. Free re-scan entitlement (Stage 6).
7. Paid-scan completeness: measure and raise the cap (7a); capacity order (7b, `blocked` on Craig, same decision as `estate-uncapped-scan-capacity`).
8. Optional: GitHub check run `neutral` for amber (Stage 8, `blocked` on Craig).
9. Fix the stale comment at `github-callback.js:176-179` with Stage 2 (no separate item).
10. A Merjax-lead message proposing `verdict-completeness.v1` (no repository change on this side beyond the contract file in Stage 3).

## 10. Cost (estimates, not quotes)

Engineering: stages 1 to 3 are the bulk (the verdict and every surface); 5 and 6 are one migration each and one route. Compute: 7a is measurement on the existing box; 7b is the ADR-013 runner (about four times the `gatetest-1` price per ADR-013 section 6; re-read the live price) or a resize, Craig's pick. The re-scan credit costs one scan of compute per granted credit; bounded by one per paid session and by the share of paid scans that are incomplete for our-side reasons, which Stage 1 measures. Refund exposure is the cost this removes.

## 11. Rollback

Stages 1 to 3: the amber builder sits behind the one demotion table; setting every reason to "ignore" returns today's strings (a code revert is one PR). Stages 5 and 6 are additive tables and a claim literal; a revert leaves unused tables. Stage 3b and the npm packages roll forward only (a published version stays on npm). Stage 8 is revoked by removing the permission request.

## 12. Alternatives rejected

- **Amber as `error` or `failure` on GitHub:** blocks merges that found nothing wrong (4.2).
- **Treat a delivered incomplete paid scan as `failed` so the customer can run again:** it hides a delivered result, counts a failure attempt against the purchase, and allows unlimited re-runs; the explicit credit is bounded and honest.
- **Raise the cap on the current box and call it done:** unmeasured memory and time on a shared box (row 17); a killed worker is the refund event.
- **Mark a module `not_applicable` whenever it did not run on a surface:** that is how a green hides a gap; the rule in 3.1 ties it to a published list.
- **A fourth Merjax `status` value:** compatibility unverified; additive optional keys are safe (4.3).
- **Withhold every grade on every amber:** a cap-hit paid report would show no grade at all for a large repository; a qualified letter on the owner's page is more honest and still useful.
- **Store unread names inside `scans.results`:** unbounded rows; a bounded side table with grouping is queryable and capped.

## 13. Steps that need Craig's hands

Also to be written to `docs/ops/blocking-on-craig.json` by the orchestrator when this ADR is accepted (this PR changes no owner document).

1. **Quick Scan** (section 6): choose A, B or C. Boss Rule 3 and 8. Default if unanswered: Stage 4 does not ship; Quick keeps today's text; Known Issue.
2. **GitHub check run** (Stage 8): approve the Checks write permission and the re-consent every installation must give (Boss Rule 7 and Sync Rule surface 4). Default: Stage 8 does not run; amber stays status text.
3. **Capacity** (Stage 7b): choose the ADR-013 runner or a resize (money, Boss Rule 9; same decision as `estate-uncapped-scan-capacity`). Default: paid scans stay capped at the measured safe value from 7a, the free re-scan covers the gap.
4. **Release** (Stage 3b): approval to publish `@gatetest/cli` and `@gatetest/mcp-server` with the new wording.
5. **Counsel:** confirmation of the section 5.5 reading of the Consumer Guarantees Act before the disclosure copy ships (Boss Rule 8 and 9, public-facing communication).

## 14. Open questions for Craig (each with a recommendation and the default if unanswered)

1. **Quick Scan sold list.** Recommend A (sell what runs: three checks). Default: Quick excluded from amber, Known Issue.
2. **Is a budget-cut scan amber or "could not judge"?** Today it is `error` (row 5). Recommend: keep `error` until Stage 7 lifts the budget for paid scans, then re-decide; amber would let a merge through on a scan that skipped checks, which weakens required-status protection. Default: keep `error`.
3. **GitHub amber presentation.** Recommend Option 1 now, Option 2 after you approve the permission. Default: Option 1.
4. **v1 API `checked` field.** Recommend additive only (`complete`, `notChecked`) and leave `checked` as the budget fact. Default: additive only (changing the meaning of a published field would break partners silently).
5. **The "N" in "passed, with N not checked".** Recommend units shown ("2 modules", "1,035 files", both). Default: units shown.
6. **Re-scan terms:** one free re-scan, 30 days, our-side causes only, a second incomplete run opens a human case and does not mint another credit. Recommend as written. Default: as written.
7. **Over-limit repository at checkout:** recommend a notice and let the customer proceed (they may want the first 4,000 files anyway). Alternative: refuse the purchase. Default: notice only.
8. **Grade under amber:** recommend a qualified letter (the word "partial") on every surface, withheld where already withheld. Default: as recommended.
9. **Amber-rate guard:** if Stage 1's histogram shows more than half of paid scans would be amber for a single reason, recommend pausing Stage 3 for that reason until Stage 7 lifts it, not shipping constant amber. Default: pause for that reason.

## 15. Not verified in this session

GitHub's treatment of `neutral` for required checks (documentation, not exercised); whether `ClaimKey.kind` is constrained in SQL; whether an older Merjax reader fails on an unknown `status`; the rate of cap-truncated scans among customers (Stage 1); per-phase time and memory beyond the single 2026-11-21 measurement; the Consumer Guarantees Act reading in 5.5; whether a tree-count call for Stage 5b is already declared in `src/core/github-app-permissions.js`.
