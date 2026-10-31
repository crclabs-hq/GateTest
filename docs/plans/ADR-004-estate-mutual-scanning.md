# ADR-004: Estate mutual scanning, owner-routed findings and a findings release gate

**Status:** PROPOSED, 2026-10-31. Design only: this PR changes no code, opens no issue on another repository and calls no scan tool.
**Owner's directive (Craig, 2026-10-31, verbatim):** "All platforms continuously scan each other with GateTest and with their own native checks. Findings on any platform are treated as product input for the platform that owns the weakness and for GateTest. Prefer automated loops over manual review. No platform ships with known GateTest blocking findings or with known weaknesses the others have already surfaced. The goal is mutual improvement until every platform is the strongest and most reliable in its category."
**Inputs:** the Gluecron session message of 2026-10-31 (cited below as "Gluecron session message, 2026-10-31"), relayed by the orchestrator.

**Decision:**
1. Three platforms scan each other on push and on a schedule, each with its own least-privilege bot credential, never the owner's token.
2. A finding has ONE identity (`src/core/baseline.js` `fingerprint`, with `src/core/rule-identity.js` `ruleIdentity` for the rule) and is routed as ONE issue on the owning platform's repository, updated in place, plus a row in GateTest's own backlog.
3. A dispute with evidence is a rule bug for whichever scanner raised the finding; it is tracked in the issue, not silenced.
4. Each platform's release path reads the open `blocking` set for its own repository. A confirmed blocking finding fails the release closed; a "not checked" result is a bounded wait with a loud state, never a permanent block.
5. Admin-owned projects are never blocked by the gate on an operator's hand (Forbidden #25); the directive is met there by recording a visible override and by blocking the automated paths. Section 5.4 reconciles the two.

---

## 1. What is true today (measured 2026-10-31 on `origin/main` ce00dcf9)

### 1.1 GateTest gates Gluecron: a bespoke callback
- Gluecron's push hook drives GateTest, and GateTest answers by posting the verdict to Gluecron's receiver `POST /api/hooks/gatetest`. URL, bearer and HMAC options are resolved in `website/app/lib/gluecron-callback.js:9-18` (header) and `:153-170` (`url` from `GLUECRON_CALLBACK_URL`, or `GLUECRON_URL` plus `/api/hooks/gatetest`; bearer wins over HMAC); the header is set at `:186-187`. The sender is `sendGluecronCallback` (`:133`, exported `:218`), imported by the scan route at `website/app/api/scan/run/route.ts:32` (route `POST` at `:267`).
- Push events enter GateTest at `website/app/api/events/push/route.ts:60` (`export async function POST`) and land in the shared `scan_queue`.
- The verdict is decided in one place for every host: `website/app/lib/gate-verdict.js:1-12`.
- The protection record is CLAUDE.md "PROTECTED PLATFORMS" (the bespoke webhook, Gluecron's `src/hooks/post-receive.ts`, spec `GATETEST_HOOK.md` in that repo). NOT CHECKED: those files live in `ccantynz/Gluecron.com`, which this ADR did not read.
- Gluecron session message, 2026-10-31: Gluecron #16648, GateTest's callback is accepted for repos that never opted in. The fix is Gluecron's, in a locked endpoint, and waits on Craig. NOT CHECKED here.

### 1.2 GateTest gates Tallrig: the generic template
- Tallrig consumes the generic CI template `integrations/github-actions/gatetest-gate.yml` (`integrations/README.md:19` lists Tallrig and its Gluecron repo; CLAUDE.md "PROTECTED PLATFORMS" says it has its own SHA-pinned copy and `.gatetest.json`). Read only: this ADR edits nothing under `integrations/`.
- The template detects admin projects three ways (`gatetest-gate.yml:95-101`: org variable `GATETEST_ADMIN_ORGS`, `.gatetest.json` `"admin": true`, `"owner": "crclabs-hq"`; step at `:103-127`). That is the machinery Forbidden #25 rests on.
- A deploy-time counterpart exists: `integrations/github-actions/gatetest-deploy-gate.yml:1-12` (live modules against a just-deployed URL).
- NOT CHECKED: what Tallrig's copy pins today, and whether it runs on Gluecron's runner; that is in `ccantynz/tallrig`.

### 1.3 Estate probe
- `.gluecron/workflows/estate-probe.yml:1-18`: one half-hourly run, three steps (Readiness, Empire, Medic); every step after the first is `if: always()` so one red never hides another.
- Empire runs `integrations/smoke/empire-smoke.js`, probing tallrig.com, api.tallrig.com, the Tallrig platform-status, gluecron.com and its platform-status, and TLS expiry (`empire-smoke.js:6-12`), with one retry 30 seconds later (`estate-probe.yml:178-190`).
- Its only write is the "Production deploy stalled" issue, kept by marker (`scripts/ops/deploy-stalled-issue.js:50` `MARKER`, `:134` find-by-marker, `:69` bearer); the job token is widened to `issues: write` and nothing else (workflow header).
- Known limit in its header (`:60`): the Gluecron runner's probes to the Tallrig box can time out and a firewall rule may deny them. A timeout there is "not checked", not "Tallrig is down".

### 1.4 Fleet crawl
- `.gluecron/workflows/fleet-crawl.yml` (daily 05:53, `on:` block and header): outside-in probe and crawl of each platform via `scripts/ops/fleet-crawl-run.js` then `fleet-crawl-summary.js`. Verdicts are data; a crawl cut off at the 30-minute step cap resolves to "not checked", never clean (header).
- Escalation, `scripts/ops/fleet-crawl-escalate.js:1-30`: opens ONE issue on `ccantynz/gatetest` when a platform missed twice in a row; it searches open issues by exact title first and comments instead of opening a second; if it cannot list issues it opens nothing ("an unknown is not no issue"); it posts to no other repository.
- NOT REACHABLE TODAY (workflow header): the previous run's artifact. The job token is refused on the artifact routes, so every first miss prints NOT CHECKED. The loop's memory cannot be an artifact today.

### 1.5 The `estate` module (module 122)
- `src/modules/estate.js:1-40` discovers sibling hosts (list, sitemap, TLS SAN, links) and gives each an outside-in verdict (`ok`, `gateway-up-app-dead`, `dead`, `unexpected-ip`, `redirects-off-estate`, `auth-wall`, `http-error`, `not-checked`). Registered at `src/core/registry.js:65`. It runs in `full`, `nuclear` and `wp`, not `quick` (CLAUDE.md VERSION, 2026-09-29).
- It already encodes three states: a wildcard SAN is "not checked", never turned into a host, and an NXDOMAIN counts only when an independent resolver agrees (module header).

### 1.6 Dogfood nightly
- `.gluecron/workflows/dogfood-nightly.yml:1-30` (03:15 UTC): marketing-claim verification plus five single-module self-scans (dependencies, secrets, secretRotation, typescriptStrictness, logPii), report only. Its header lists what is NOT ported: the dependency and claim-drift issues, the artifact upload and the rolling site-stats PR. Today GateTest's scan of itself opens no issue anywhere.

### 1.7 Existing issue helpers: three, no shared library
- `scripts/ops/deploy-stalled-issue.js` (HTML-comment marker; open, comment, close), `scripts/ops/fleet-crawl-escalate.js` (exact title), and `scripts/ops/blocking-on-craig.js --sync-issue` (one `craig-only` issue; `docs/ops/off-github.md`, row `blocking-on-craig.yml`). All use the GitHub-shaped REST routes (`GET/POST /repos/:o/:r/issues`, `PATCH .../issues/:n`, `POST .../issues/:n/comments`) through `$GITHUB_API_URL` with the per-job workflow token. Three implementations of "find my issue, else open one" is a Doctrine 4 defect; stage 1 retires it.
- **The binding constraint:** the job token is per job, `contents:read` unless `permissions:` widens it, revoked at job end, and scoped to the repository the job runs in (`docs/ops/off-github.md`, "No bot token" row; measured on run #1711, 2026-10-16: `metadata:read, contents:read`). A workflow token cannot open an issue on ANOTHER repository. Cross-repo routing needs a credential this repository does not have.

### 1.8 Finding identity today
- Rule identity: `src/core/rule-identity.js:9` `ruleIdentity(check)` strips file and line; the one definition used by the runner, the flywheel recorder and the noise model (`:2-8`).
- Instance identity: `src/core/baseline.js:54` `fingerprint(moduleName, checkName, filePath, projectRoot)` returns `module::normalised-name::repo-relative-lowercase-path`; line numbers are stripped so it survives edits above the finding (`:45-52`).
- Both identify a GateTest finding. A foreign scanner's finding has no GateTest fingerprint, so there is no cross-scanner identity yet.

### 1.9 First measured cross-scan: Gluecron `security_scan` on GateTest
Run on 2026-10-31 by the Gluecron session against `ccantynz/gatetest@ce00dcf9`, as reported to this builder; this builder did not call the tool or re-run it:
- 87 committed-secret findings, all false positives: test fixtures, `${VAR}` placeholders, comment examples, an environment-variable name in prose, and one planted benchmark key.
- Dependency advisories NOT ASSESSED: the dependency graph was not indexed.
- The candidate-line cap was hit, so the secret scan was PARTIAL.

Read against the three states: 87 "found" (every one false), an area that looks clean but is partial, and one honest "not assessed". The cap hit must surface as a visible not-checked, and 87 of 87 false positives on one scan is a rule bug for Gluecron's scanner (Section 4). NOT CHECKED: whether GateTest's own `secrets` module reports any of those lines on the same sha (stage 2 measures it). Gluecron's push-time secret scanning (v2, 72 detectors) already runs on every push to `ccantynz/gatetest` (Gluecron session message, 2026-10-31); NOT CHECKED here.

### 1.10 Release paths that could read a findings set
- GateTest production: `scripts/deploy/pull-deploy.sh:424-432` deploys a commit only once Gluecron's "CI — merge gate" run succeeded on that exact commit. No token or unreadable answer is `failed`; a failed gate is `failed`; no verdict yet is `waiting-for-ci`, converted to `failed` after `PULL_DEPLOY_CI_MAX_WAIT_MIN` (`:42`). The verdict is read by `scripts/deploy/gluecron-ci-verdict.js` (`:466`). This is the fail-closed, bounded-wait shape Section 5 reuses.
- `main` on Gluecron is not branch-protected (CLAUDE.md, read 2026-10-25: `protected: false`), so the merge contract is the only barrier. Gluecron session message, 2026-10-31: the call is `gluecron_set_branch_protection` with `required_checks: ["CI — merge gate"]` and `require_pr_run: true`; it needs admin, so Craig does it.
- NOT CHECKED: how Gluecron's and Tallrig's own deploys choose a commit; both are in other repositories.

### 1.11 Scheduler caveat
Gluecron session message, 2026-10-31: the Gluecron scheduler never fired GateTest's nightlies; Gluecron owns the fix and PR 7609 is the experiment. Every nightly named in this ADR is a cadence not yet shown to fire. Stage 0 measures that.

---

## 2. The loop per pair

| Pair | What scans what | Trigger | Credential |
|---|---|---|---|
| GateTest to Gluecron | GateTest engine (`--suite standard`, plus `estate` against the Gluecron hosts) scans `ccantynz/Gluecron.com` | push to Gluecron `main` via the existing callback (1.1) and a daily scan from the box queue | read-only repo token for `Gluecron.com`, plus a SEPARATE issue-write token scoped to that repo's issues |
| Gluecron to GateTest | Gluecron's `security_scan` (secrets, advisories, IOC) scans `ccantynz/gatetest` | push (already: push-time secret scanning) and a scheduled scan, which waits for Craig (Gluecron session message) | Gluecron's own service identity; files `gluecron` / `gluecron:blocking` issues on `ccantynz/gatetest` |
| GateTest to Tallrig | GateTest engine scans `ccantynz/tallrig`; the generic gate already runs in Tallrig CI (1.2); `estate` probes tallrig.com | Tallrig CI on push (existing); a GateTest-side daily scan | read token for `tallrig`; issue-write token scoped to `tallrig` issues |
| Tallrig to GateTest | Tallrig's native checks scan `ccantynz/gatetest` and gatetest.io | Tallrig's choice; NOT CHECKED whether such a check exists | Tallrig's identity |
| Gluecron to Tallrig, through GateTest | GateTest scans `tallrig` as above; Gluecron's native scan of `tallrig` is Gluecron's own run into `tallrig`'s intake | as above | each scanner files with its own identity; GateTest never relays another scanner's findings |

Rules for every pair:
1. **Native plus GateTest.** Each platform keeps its native checks as the first line; GateTest is the common second opinion. Agreement is the strongest signal; disagreement goes to Section 4.
2. **Credentials: least privilege, per tenant, bot-owned.** One token per (scanner, target repository, capability). Read tokens cannot write; issue-write tokens cannot read contents or push. None is the owner's token: the network proxy injects the owner's token into any `*.gluecron.com` request from an agent (CLAUDE.md, "Agents act as the owner"), so automation authenticates with its own bot identity explicitly, and that identity must exist first (stage 3). Tokens live in the Tallrig secrets panel (ADR-002), reach a step only through its `env:` (`estate-probe.yml` header), and are never printed, committed or sent through chat.
3. **The job token cannot do this** (1.7). Cross-repo routing runs from the GateTest box worker, which holds named secrets, not from a Gluecron workflow, until Gluecron offers a cross-repo job token. Workflows in `.gluecron/workflows/` keep doing same-repo work.
4. **A scheduler not shown to fire is not a dependency.** Scheduled scans are enqueued by the box's systemd timers (CLAUDE.md "Cron": `gatetest-tick.timer`, `gatetest-watches.timer`), not by Gluecron's scheduler (1.11).
5. **Push scans are diff-first, schedules are whole-tree.** Only a complete whole-tree run may declare a finding gone.

---

## 3. Finding routing

### 3.1 One identity
Cross-scanner identity is `<scanner>/<ruleIdentity>@<repo>::<fingerprint>`, built from the two existing functions (`rule-identity.js:9`, `baseline.js:54`); no third normalisation is written. For a foreign scanner's finding, the scanner prefix carries its own rule id and the path uses the same repo-relative lowercase normalisation, so two scanners' findings on one file sit side by side and are never merged by guess. The fingerprint goes into the issue body as a hidden marker, in the style of `deploy-stalled-issue.js:50`. One shared library (stage 1) replaces the three helpers in 1.7.

### 3.2 Intake format (Gluecron session message, 2026-10-31, adopted estate-wide)
- Findings arrive as issues on the owner's repository, opened through the API. Issues are preferred over webhooks.
- Labels: `gatetest` on every issue; `gatetest:blocking` or `gatetest:advisory`; plus an optional area label (`ci`, `scheduler`, `auth`, `git`, `ui`). Findings raised by a platform's scanner onto GateTest use `gluecron` / `gluecron:blocking` and `tallrig` / `tallrig:blocking` the same way.
- Title: `[GateTest] <rule id>: <one line>`.
- Body: the scanned sha, `file:line`, the rule, the evidence and the stable fingerprint. Never a secret value: a secret finding carries the detector id, path, line and at most four masked characters.
- Targets: `ccantynz/Gluecron.com` for Gluecron, `ccantynz/gatetest` for GateTest, `ccantynz/tallrig` for Tallrig. NOT CHECKED: whether Tallrig has agreed the label set (stage 4).

### 3.3 Dedupe, update in place, close
- Before any write the router lists open issues and looks up the fingerprint marker. Found: comment only if the sha, line or evidence changed, otherwise do nothing. Not found: open one. Cannot list: open NOTHING and record not-checked (`fleet-crawl-escalate.js` rule: an unknown is not "no issue").
- Close the issue when a later whole-tree scan no longer reproduces the finding, with a comment naming the sha (Gluecron session message). A push-time diff scan never closes anything. A partial or capped scan (the 1.9 secret scan) never closes anything; it comments "not checked since <sha>" at most once a day.
- Rollup cap: a scan that would open more than 10 new issues for one repo in one run opens ONE rollup issue listing them, and says so. This stops 87 false positives becoming 87 issues.
- A closed issue whose fingerprint reappears is reopened, not duplicated.

### 3.4 GateTest's own backlog
Every routed finding, in either direction, also leaves a record on GateTest's side: an issue labelled `estate:input` on `ccantynz/gatetest` cross-referencing the owner's issue and saying what GateTest should have caught or should not have said. A platform weakness GateTest missed becomes a rule gap (Doctrine 3: control pair first); a foreign false positive becomes a data point. The build plan `docs/plans/build-plan.json` is edited in PRs by people and agents, so automation never writes it. NOT CHECKED: a better home than an issue label.

### 3.5 Three states, everywhere
Every record carries `state: found | clean | not-checked` with a reason when not-checked. "Clean" requires a whole-tree, complete run (no cap hit, graph present) on the stated sha. The 1.9 run would have recorded `secrets: not-checked (candidate cap)` and `dependencies: not-checked (graph not indexed)`. Not-checked is published as one status issue per (scanner, target), label `gatetest:not-checked`, updated in place, so silence is distinguishable from health (Doctrine 1, 6).

### 3.6 Spam guard
Per target repo per day: at most one comment per issue, at most 10 new issues, then a rollup. A global daily write ceiling per scanner. The router fails closed (opens nothing, records not-checked) when the intake is unreachable or refuses the token.

---

## 4. The false-positive path, both directions

### 4.1 Dispute
- The owner disputes by applying `estate:disputed` with a one-paragraph reason and evidence (why the line is not reachable or not a secret). A dispute without evidence stays open and blocking.
- A dispute is a RULE BUG for the scanner that raised it (Doctrine 9: closed against one defendant, the code or the rule). The router opens or updates one tracking issue on the SCANNER's repository titled `[estate-dispute] <scanner>/<rule id>`, linking every disputed fingerprint for that rule. Many disputes on one rule is the signal (1.9: 87 of 87).
- Outcomes: **rule fixed** (control pair merged, Doctrine 3: the real line that fires and the idiom beside it that must stay quiet; the issue closes on the next whole-tree scan); **suppressed with evidence** (4.2); **dispute rejected** (the finding stands and the owner is told why).
- Disputes are tracked, not silenced: a disputed finding stays in the open set with `estate:disputed`, and a per-rule dispute rate is published, as the silenced rate is at `/noise` (CLAUDE.md "False-positive control"). A rule above the dispute threshold drops from `blocking` to `advisory` in the intake until fixed; the demotion is visible and tracked.

### 4.2 The trust limit
`.gatetestignore` and committed softeners are honoured for the owner and disclosed (`docs/DOCTRINE.md:96`, trust-context row: `untrusted` ignores every committed softener and reports how many rules it did not apply). A cross-platform scan of another platform's repository runs `untrusted` by default: a platform cannot silence another platform's finding by editing its own ignore file. A suppression is honoured only through 4.1, recorded in the issue, and reported as `suppressed (n)` in the status issue.

### 4.3 The other direction
Gluecron's findings on GateTest (`gluecron`, `gluecron:blocking`) take the same path against the Gluecron rule. GateTest disputes with the same evidence rule and the `[estate-dispute]` tracker opens on the Gluecron intake. The first case is the 87-finding run (1.9): classify all 87 lines once as the seed fixture (stage 2), after which the classification is a regression fixture for whichever scanner owns the rule.

---

## 5. The release gate

### 5.1 What "known" means
A platform knows a blocking finding when an issue labelled `gatetest:blocking` (or `gluecron:blocking`, `tallrig:blocking`) is OPEN on its repository and not under an accepted dispute. One script, `scripts/ops/estate-open-findings.js` (stage 7), computes it: input a repo, output `{state, blocking[], advisory[], notChecked[], asOf}`, using the stage 1 helpers and the three states.

### 5.2 How each deploy reads it
- **GateTest.** `pull-deploy.sh:424-432` already refuses to deploy until the merge gate is green on the exact commit, with a bounded wait. A second read joins it: blocking non-empty means `failed`; not-checked means `waiting-for-findings`, bounded by the existing max-wait variable (`:42`); after the bound it deploys and records `not checked, deployed anyway` where the deploy status is read, never a green tick (Doctrine 6). The failure modes are the CI check's, already understood.
- **Gluecron and Tallrig.** Each reads its own repository's open set in its own deploy path. NOT CHECKED: how either deploys. This ADR fixes the contract (the script's output and exit code); each platform's owner wires it. Until wired, the platform is listed `ungated` in the status issue.
- **Merge, not only deploy.** With branch protection set (`required_checks: ["CI — merge gate"]`, `require_pr_run: true`; Gluecron session message), the host enforces the gate instead of agents obeying the merge contract. The gate workflow gains one step running 5.1 for the PR's base repo, so a PR cannot go green while a blocking finding is open on its target.

### 5.3 Fail closed, and where it must not
- Closed: an unreadable answer, a refused token, or an open blocking issue; the same as `pull-deploy.sh` (no token or unreadable answer is `failed`).
- Not closed forever: **not-checked** (intake down, scan capped, scheduler never fired). It waits the existing bound, then ships with the state recorded and a visible status issue. A permanent block on a tool outage would let the scanner take down the product it protects.
- A fix must be able to ship: a commit that references the open blocking issue passes while that issue is open, and the next whole-tree scan decides whether it closes.

### 5.4 Admin path (Forbidden #25) reconciled with the directive
Forbidden #25: never block GateTest's author or admin operators on admin-owned projects; admin paths are `GATETEST_ADMIN=1`, `.gatetest.json` `"owner"`/`"admin"` and the org variable (`gatetest-gate.yml:95-101`). The directive: no platform ships with known blocking findings. They govern different things: the directive governs what reaches production WITHOUT a human decision; Forbidden #25 governs whether the tool can stop Craig's own operators.
- On an admin-owned project (all three estate platforms are Craig's) an operator's deploy is never refused. The admin path passes AND records `shipped with N known blocking findings, admin override by <identity>` in the status issue and the deploy record, and the override stays open until a scan clears it. Nothing is silent; nothing is blocked.
- The block lands on actors with no operator: the merge contract (an agent cannot merge its own change) and the automated pull-deploy, which fail closed on blocking findings.
- This reads Forbidden #25 as it is written; it changes no rule. If Craig means the directive to bind operators too, that rewrites Forbidden #25 in its own PR (Section 9). CLAUDE.md is not touched by this PR.

---

## 6. Precision and cost

### 6.1 Precision
- Any rule change coming from a cross-scan follows Doctrine 2: measured with `scripts/real-world-precision.js` over `reliability-corpus/real-world.json`, every repo at or under its ceiling and NodeGoat at or over its floor (values in that file, their one home; ceiling records at `:29` and `:37`). Ceilings only ratchet down.
- The estate repos are NOT added to `real-world.json`: it is code we did not write. The classified disputes (4.3) become a separate fixture, one owner per row, so true positive / disputed / rule bug is tracked per rule without diluting the third-party corpus.
- A new blocking rule starts `advisory` in the intake for one full nightly cycle and is promoted only after the estate scan shows no disputed finding for it and the corpus is at or under ceiling.
- Router output is a pure function of (sha, scan); `scripts/determinism-check.js` covers a module change (CLAUDE.md sweep item 8).

### 6.2 Cost (Usage Doctrine)
- Estate scanning is deterministic and spends no server-key AI (Meter 3). No finding is triaged by a model on our key.
- An AI review of a dispute, if wanted, uses the cheapest model that passes the control pair (Usage Doctrine 10, `CHEAP_MODEL`), under `GATETEST_DAILY_API_BUDGET_USD` (`website/app/lib/server-spend-guard.js`, which says not-checked at the ceiling), one call per `[estate-dispute]` tracker, not per fingerprint. That variable is unset today, so no ceiling exists (CLAUDE.md Meter 3): setting it is a prerequisite and Craig's decision (`decision-daily-ai-ceiling`).
- No new dependency: REST over `fetch`, as the existing helpers do (`fleet-crawl-escalate.js:15-17`).
- Run cost: the scheduled whole-tree scans are queue work on the existing tick timers, about 3 repo jobs a day. Wall-clock of a full scan per estate repo is NOT CHECKED; stage 2 measures it.

---

## 7. Staged execution (each stage its own PR, merged under the merge contract)

**[CRAIG]** marks a step needing Craig. Boss Rule numbers in brackets.

| Stage | Does | Retires | Needs |
|---|---|---|---|
| 0. Measure the clock | Dispatch one nightly on Gluecron and read whether the scheduler fires (PR 7609 is Gluecron's experiment). Record in `docs/ops`, no code | the assumption that a Gluecron nightly fires | none |
| 1. One intake library | `lib/estate-intake.js`: list-by-marker, open, comment, reopen, close, rollup cap, three-state record. Control pair: a duplicate fingerprint comments, a new one opens, a capped scan rolls up, an unlistable repo opens nothing. Migrates `deploy-stalled-issue.js`, `fleet-crawl-escalate.js`, `blocking-on-craig.js` with output unchanged | the three private copies (1.7), Doctrine 4 | none |
| 2. Seed the first cross-scan | Classify the 87 lines of 1.9 by hand and with GateTest's `secrets` module on the same sha; record GateTest's count and scan time; draft the first `[estate-dispute]` | "do the two scanners agree" being unmeasured | **[CRAIG]** authorises the first dispute posted to Gluecron's repo (Boss Rule 9) |
| 3. Bot identities and tokens | One bot identity per platform; read tokens for `Gluecron.com` and `tallrig`; issue-write tokens scoped per repo; stored in the Tallrig secrets panel (ADR-002) | any use of the owner's token in automation | **[CRAIG]** creates accounts and tokens (cross-repo write access); secrets go keyboard to Tallrig, never chat |
| 4. Intake agreement | Agree and create the label set and format (3.2) on each repo; Gluecron's proposal is already in hand | ad hoc issue shapes | **[CRAIG]** for Tallrig's agreement and label creation (writes to each repo) |
| 5. Routing from GateTest | Box worker job: daily whole-tree scan of each estate repo, routed via stage 1 with the stage 3 tokens, plus the not-checked status issue | the manual relay in `fleet-crawl-escalate.js` ("posts to no other repository") | stages 3 and 4; **[CRAIG]** if Tallrig's intake is a new external API rather than an issue tracker (Boss Rule 7) |
| 6. Reverse direction | Gluecron's scheduled `gluecron_security_scan` of `ccantynz/gatetest` files `gluecron` / `gluecron:blocking` issues; GateTest mirrors them as `estate:input` | the one-off manual cross-scan | **[CRAIG]** (the scheduled scan waits for Craig, Gluecron session message). Gluecron #16648 and the scheduler fix are Gluecron's and also wait on Craig; boundary items, not this ADR's work |
| 7. Open-findings reader and deploy gate | `scripts/ops/estate-open-findings.js`; the second read in `pull-deploy.sh`; the PR-time step in the merge gate; the admin override record (5.4). Control pair: a blocking issue fails the automated deploy; a not-checked waits then ships with the notice; an admin hand deploy passes with the override record | "no platform ships with blocking findings" as a sentence only | **[CRAIG]** changes the production deploy path (Boss Rule 5); wiring Gluecron's and Tallrig's deploys is theirs |
| 8. Branch protection | `gluecron_set_branch_protection`, `required_checks: ["CI — merge gate"]`, `require_pr_run: true` on `main` | the merge contract as the only barrier (1.10) | **[CRAIG]** (admin) |
| 9. Dispute loop | Dispute label, `[estate-dispute]` tracker, per-rule dispute rate, demotion above threshold | silent suppression across platforms | none beyond earlier stages |
| 10. Mutual rule improvement | Each accepted dispute and each GateTest-missed weakness becomes a control-pair PR; ceilings re-ratcheted | the directive's last sentence being unmeasured | none |

Anything under `integrations/`, including the Tallrig gate template and `tests/integrations.test.js`, is **[CRAIG]** by CLAUDE.md "PROTECTED PLATFORMS" rule 1. This ADR changes none of it, and stages 1 to 10 are designed not to need it: Tallrig's gate stays as is and the new scan runs beside it from GateTest's side. Adding the findings read to the Tallrig gate template would be a separate authorised edit.

---

## 8. Alternatives rejected

1. **Webhooks instead of issues.** Fire-and-forget: nothing to dedupe against, nothing the release gate can query, and a receiver to build on every platform. Issues are queryable and auditable (Gluecron session message prefers them). The existing callback keeps carrying the verdict, not findings.
2. **A shared findings database.** A fourth store three repos couple to; the owner's tracker is already the owner's intake and already authenticated.
3. **The workflow job token for cross-repo routing.** Repository-scoped and revoked at job end (1.7); widening it is a Gluecron change and the privilege escalation least-privilege avoids.
4. **The owner's token for automation.** Loses attribution, cannot be revoked per scanner, and turns any router bug into an owner-level write.
5. **Gluecron's scheduler for the cadence.** Reported not to fire (1.11); the box timers do.
6. **Auto-fix PRs across platforms.** More authority than an issue and needs the owner's review anyway; a later stage once intake is trusted.
7. **Permanent block on not-checked.** Lets a scanner outage take down production; bounded wait plus a recorded notice instead (5.3).
8. **Add the estate repos to `real-world.json`.** It is third-party code by definition (Doctrine 2).
9. **One issue per finding with no rollup.** 87 false positives would be 87 issues (1.9).
10. **Rewrite Forbidden #25 to bind operators.** Possible under "Rules serve the outcome", but it removes Craig's operators' protection on a directive that did not say so; left as an open decision.

---

## 9. Steps that need Craig, and open decisions

1. Create the bot identities and tokens (stage 3); approve cross-repo issue-write for each.
2. Authorise the first outbound dispute to Gluecron (stage 2); agree the intake with Tallrig (stage 4): Boss Rule 9.
3. Approve Gluecron's scheduled `gluecron_security_scan` of `ccantynz/gatetest` (stage 6).
4. Gluecron #16648 and the scheduler fix (PR 7609): Gluecron's, in a locked endpoint, waiting on Craig.
5. Approve the production deploy-path change (stage 7): Boss Rule 5.
6. Set branch protection (stage 8): admin only.
7. Set `GATETEST_DAILY_API_BUDGET_USD` before any AI-assisted dispute review (`decision-daily-ai-ceiling`).
8. Confirm 5.4: operators are never blocked, overrides are recorded, automated paths fail closed. If the directive should bind operators too, Forbidden #25 is rewritten in its own PR.
9. Anything under `integrations/`.
10. A new external API for Tallrig's intake: Boss Rule 7.

## 10. NOT CHECKED in this ADR
- Gluecron's receiver code and its issue-write permission, dedupe and rate model.
- Tallrig's pinned gate, native checks, deploy path and issue conventions.
- Gluecron's deploy path.
- Per-line detail of the 87-finding run, and GateTest's `secrets` count on the same sha.
- Whether an issue-write token can be scoped to a single repository on Gluecron today.
- Wall-clock of a whole-tree full scan per estate repo.
- Whether the Gluecron scheduler fires (stage 0).
