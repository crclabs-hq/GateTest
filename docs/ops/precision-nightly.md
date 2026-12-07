# Precision corpus — Nightly (`.gluecron/workflows/precision.yml`)

The false-positive gate (docs/DOCTRINE.md §2), run on Merjax (formerly Gluecron) every night at
05:00 UTC (after the 04:00 e2e nightly) and on demand: the known-good and
known-bad corpus, determinism, and the real-world precision corpus — 20
pinned third-party repositories in `reliability-corpus/real-world.json`.
**Non-blocking:** it is not the merge gate (`ci.yml`) and no PR waits on it.
Shape pinned by `tests/precision-nightly-workflow.test.js`; the shard
verdict by `tests/precision-verdict.test.js`; the evidence split and the
shards by `tests/real-world-precision-live.test.js` and
`tests/real-world-precision-shard.test.js`.

**Why it exists.** `.github/workflows/reliability-corpus.yml` ran all three
on every push — on GitHub Actions, which stopped allocating runners on
2026-10-08. The Gluecron merge gate runs none of them, so from 2026-10-11 a
rule change could merge without the corpus Doctrine §2 requires
(`off-github.md`, the row that called this "the biggest gap on this page").
This workflow closes that gap as a nightly; whether the real-world half
should also gate PRs is a later decision, made on a week of green nights.

## What runs

| Step | Command | Judged by |
|---|---|---|
| Runner facts | node, cores, memory, disk, tmpdir, user, and whether `go`, `python3`, `ruby`, `java` exist — **printed, never asserted** | — (validates the inputs, writes them for every later step) |
| Install root dependencies | `npm ci --ignore-scripts` at the root only | NOT CHECKED if it fails |
| Rule standing update (draft PR, ratchet-guarded) | `node scripts/ops/precision-standing-pr.js --apply --dispatch ci.yml --summary-out .gatetest-precision/standing-pr-summary.md` (`job=all` only; runs on the clean checkout before any third-party corpus code executes) | `src/core/standing-ratchet-guard.js` (exit 0 noop/draft PR, exit 1 BLOCKED, exit 3 NOT CHECKED) |
| Known-good corpus (strict) | `node bin/gatetest-reliability.js --corpus reliability-corpus --category known-good --strict` | exit code |
| Known-bad corpus (strict) | same, `--category known-bad` | exit code |
| Determinism | `node scripts/determinism-check.js` (the full suite twice on this tree) | exit code |
| Real-world shard 1–4 | `node scripts/real-world-precision.js --shard k/N --write-json .gatetest-precision/shard-k.json --reports-dir .gatetest-precision/reports` (packed into `artifact/reports.tar.gz` by Collect evidence) | `scripts/ops/precision-verdict.js` |
| Collect / Upload evidence | shard JSONs + standing summary + each repo's JSON report → artifact `precision-corpus` (upload: `timeout-minutes: 3`) | — (advisory) |
| Restore tracked files | `git diff --name-only`, then `git checkout --` each | — |
| Verdict — what was NOT checked | every selected part's exit code, then `precision-verdict.js` over `shard-1..N.json` | **the answer** |

Every step after the install runs with `if: always()`: a red known-good
corpus does not stop determinism measuring, and a red shard does not hide
another shard's repos.

## Reading a red

The verdict prints three kinds of line, and they mean different things.

- **FAIL — a ceiling breach or a floor undercut.** `gin 1 ceiling 0 FAIL`:
  a rule started firing on code we do not control. Fix the rule; never raise
  the ceiling (`real-world.json`'s comment says why). A floor undercut on
  NodeGoat is recall falling — a quieter scanner is not a better one. A
  strict corpus step that exits 1 is the same kind of red.
- **NOT CHECKED — something selected did not finish.** A shard JSON that was
  never written, a manifest repo no shard measured (a clone failure carries
  the shard's own reason: `repo: gin was not measured by any shard —
  shard-2.json: could not be measured — git fetch … failed`), a repo measured
  at a different sha than the manifest pins, a shard that wrote
  `complete: false` (it stopped mid-corpus: its unmeasured repos say
  `stopped before it`), a step stopped by its time limit (exit 124/137), a
  step that started after the run deadline (`the job's time budget was
  spent`), an install that failed. Red on purpose: a gap must never read as
  a clean night (Doctrine #1).
- **environment / live — printed, never judged.** Two kinds of finding are
  not evidence about rule precision, and the table shows them in their own
  columns (`NOT_RULE_EVIDENCE` in `scripts/real-world-precision.js`, the one
  definition):
  - *live* — `security:npm-audit*`: today's advisory feed. got went from 0
    to 3 blocking on 2026-10-03 with no engine change.
  - *environment* — `unit-tests:run`: the pinned project's **own** test
    suite, run by this runner's toolchain as this runner's user. The rest of
    the unitTests module (coverage, a missing test directory, a quarantined
    flake) is about the code and stays judged.

  Only a finding that **blocked** is taken out of the count. The report holds
  every error-severity finding, soft ones too (confidence under the gate's
  `BLOCK_THRESHOLD`), and the summary line counts only the blocking ones; a
  soft `unit-tests:run` (0.4 for a failing test under `examples/`,
  `fixtures/`, `mocks/`) was never in the count, so it is printed apart (`;
  1 soft environment finding below the block threshold … not subtracted`)
  and never subtracted — subtracting it would erase a real rule finding (PR
  6974's review). Which findings blocked is ONE predicate,
  `isBlockingCheck` in `src/core/confidence.js` (not suppressed, not
  overridden by an accepted risk, `isBlockingFinding` at the threshold):
  the runner's "Errors: N blocking" count calls it, and so does
  `findingsFromReport`'s `blocking` flag.

  Not trusted: a JSON report that could not be read, and a report whose
  blocking findings do not number exactly the summary line's count
  (measured on this branch: on all 20 repos the two counts agree). Then the
  live and environment findings cannot be told apart, and the side that is
  safe depends on the bound:
  - a **ceiling** on a report that was read but disagrees with the summary
    counts everything (`report disagrees with the summary line (N blocking
    in the report, M in the summary), all counted`) — more is never greener
    for a ceiling;
  - a **ceiling** on a report that could **not be read** is **not judged**
    (PR 7014's review). Ceilings are the measured count with no headroom,
    so counting everything would read nest's live advisories or gin's
    environment finding as a rule over-firing and print "Fix the rule". The
    repo is recorded as `could not be measured — NOT CHECKED: report
    unreadable — the ceiling cannot be judged: …` and the verdict shows it
    as **NOT CHECKED**, red;
  - a **floor** (NodeGoat) is **not judged**: counting NodeGoat's blocking
    npm-audit findings toward recall would make it greener (PR 6974's
    second review: 30 rule + 12 live against a floor of 40 read as 43, ok).
    The repo is recorded as `could not be measured — recall floor cannot be
    judged: …` and the verdict shows it as **NOT CHECKED**, red.

A problem line (`the shard set is not one measurement of the manifest`) means
the evidence itself is inconsistent: a repo in two shards, a shard file that
says `2/3` when two files were given or an index outside `1..given`, a repo
the manifest no longer has, a shard whose `complete` contradicts what it
holds (`complete: true` with an expected repo neither measured nor failed;
`complete: false` with every repo accounted for). Red.

### The duplicate fold and the planted list (2026-10-25)

**One defect counts once.** When several modules report the same defect on
the same file and line — NodeGoat's `eval of req.body.preTax` was blocking in
crossFileTaint, security and codeQuality — the runner's "Errors: N blocking"
count folds them into one (`foldBlockingChecks` in `src/core/confidence.js`,
next to `isBlockingCheck`; the corpus recomputes the same fold from the report
in `findingsFromReport`, and the finding registry folds a blocking finding by
nothing else). Every report stays in the JSON report, stamped `foldedInto`,
and `summary.blockingFolds` lists each fold; the shard JSON carries `folds`
per repo and the log prints a `fold` line for each. "Same defect" is a
listed family of (module, rule) pairs (`SAME_DEFECT_FAMILIES`) on the same
file and line, from different modules — never same file and line alone: a
secret and an eval() on one line stay two. A rule outside the families, a
check without a line, an aggregate of several instances, a model verdict,
or a secret whose type differs never folds. Measured on the corpus: 9 folds,
8 on NodeGoat and 1 on rails (the PR that added it lists every one).

**Planted vulnerabilities are judged one by one.** NodeGoat's entry names
`reliability-corpus/nodegoat-planted.json`: every vulnerable line NodeGoat
plants, at the pinned commit. Each `expect: "blocks"` entry must be in the
blocking count — blocking and not folded away — at its own file and line,
by one of its listed rules; one missing is a **FAIL** (`NodeGoat: 1 planted
vulnerability no longer fires on its own line — ssrf-research-url
(app/routes/research.js:16, …)`) even when the count clears the floor, and a
shard row without the judgement is **NOT CHECKED**. `expect: "not-blocking"`
entries are the recall gaps, recorded and never judged. The fold took
NodeGoat from 41 to 33 rule findings with no rule changed, so the floor was
re-baselined 40 → 33 (`floorReason` in the manifest) after all nine judged
vulnerabilities were measured firing on their own lines.

**Closing a recall gap** (2026-10-25, nine of ten closed: log injection,
plaintext password stored and compared, weak password policy, session
fixation, the two missing admin checks, session cookie and server over plain
HTTP — `tests/recall-nodegoat-gaps.test.js`). A gap is closed only by a rule
that fires on the planted line on evidence (taint, config shape, facts joined
across files), never on NodeGoat's names or paths, and only when the whole
corpus is measured with the other nineteen repos at or under their ceilings —
a gap that can only be closed by a new false positive stays open, with the
reason in its `today`. The entry moves to `expect: "blocks"` with its
`rules` in the same PR, and the floor rises by the measured new count (33 →
42), never more. The vulnerable `marked` dependency stays open: the only
evidence is an advisory database, which is live evidence the corpus does not
judge.

### Worked example: gin, 2026-10-24

On main `a4056b18` the whole-corpus run said `REAL-WORLD PRECISION GATE:
FAILED` — gin, 1 blocking against a ceiling of 0. The one finding was
`unit-tests:run` "Unit tests failed": gin's own
`TestSaveUploadedFileWithPermissionFailed` (`context_test.go:274`) expects a
permission error when saving into a read-only path, and the scan ran as root,
which never gets one (`An error is expected but got nil`). No GateTest rule
judged gin's code; the scan environment judged gin's tests. With the split,
the same scan prints `ok 0 blocking (ceiling 0) + 1 environment finding
(unit-tests:run, not judged)` — measured on shard 1/3 on this branch. On a
runner with no `go` at all the suite cannot run, and Runner facts says so in
the log beside the count. A rule finding on gin would still be judged: the
control in `tests/real-world-precision-shard.test.js` puts one there and
gets the FAIL.

## Dispatching

| Input | Values | Default | Effect |
|---|---|---|---|
| `job` | `all` · `known` · `determinism` · `real-world` | `all` | Which parts run. The verdict says the others were not selected and judges only what ran. |
| `shards` | `1`–`4` | `3` | How many shard steps the real-world corpus is split across. Validated once in Runner facts; shard steps past it print `not used` and do nothing. |

A scheduled run has no inputs: Runner facts defaults them (`job=all`,
`shards=3`), the way Merjax hands dispatch inputs to a step
(`INPUT_<NAME>`).

## The shard rule

The job has one 55-minute budget. This repo's notes on Merjax's caps
disagree, and neither was re-verified for this page: `fleet-crawl.yml`
(2026-10-18) cites a hard 30-minute step and 60-minute run cap
(`workflow-runner.ts` `STEP_BUDGET_HARD_CAP_MS`, `STUCK_RUN_MS`);
`off-github.md:51` (2026-10-16) says `timeout-minutes` is honoured up to 480.
The workflow is built to the stricter reading: every step limit is under 28
minutes and the job under 60. The
whole corpus is ~12 minutes on a 4-vCPU box, so one step would sit within
reach of the cap on a slower executor. `shardOf(repos, k, N)` takes every
N-th repo of the manifest starting at position k (round-robin), so:

- every repo is in exactly one shard, for every N (tested for N = 1…20);
- the split is deterministic and keeps manifest order inside a shard;
- the heavy repos (django, rails, prisma) are spread, not stacked;
- NodeGoat's floor is judged in whichever shard holds it, the same way.

**The run deadline.** One job budget does not by itself guarantee a Verdict:
four hung shards could spend it first. Runner facts records a deadline — the
55-minute budget less a 10-minute reserve — and every work step wraps itself in `timeout` capped at its own
limit or the time left, whichever is less (shards and determinism 1200 s,
each corpus 600 s, the install 600 s; all under the 30-minute step cap). A
hang is exit 124 inside the step and the verdict names it; a step that
starts with under a minute left writes `<part>: the job's time budget was
spent before this step started` and does not run. Clones go to a private
`TMPDIR` the step removes afterwards. The shard JSON is rewritten after every
repo, so a shard killed mid-corpus still proves the repos it did measure and
the verdict names only the rest as NOT CHECKED. `--shard` cannot be combined
with `--repo` (a shard is a split of the manifest, not of a filter).

The clock starts in Runner facts, the first step, so the checkout before it
(and any queueing) is **not on the clock**: the reserve covers that as well
as Collect, Upload, Restore and the Verdict. The checkout's time on the
runner is not measured (on the shared checkout it is a fetch of an existing
clone). The upload has no timeout of its own, so the step carries
`timeout-minutes: 3`, inside the reserve; step-level `timeout-minutes` is
honoured on Merjax per `trainer-nightly.yml`'s reading
(`workflow-parser-ext.ts:658`), but whether it also bounds a built-in
`uses:` step is **not verified** — the first run shows it.

Measured on this branch (2026-10-24, the build container, 4 vCPU / 16 GB,
go/python3/ruby/java/php present, root, main `a4056b18` + this branch):

| Part | Wall | Result |
|---|---|---|
| shard 1/3 — express, got, django, gin, cleanarchitecture, nest, prisma | 310 s | 7 of 7 ok; gin 0 + 1 environment, nest 0 + 2 live |
| shard 2/3 — flask, hono, rails, axum, ktor, trpc, NodeGoat | 249 s | 7 of 7 ok; NodeGoat 41 ≥ floor 40 + 12 live |
| shard 3/3 — fastify, zod, spring-petclinic, laravel, vapor, apollo-server | 150 s | 6 of 6 ok; apollo-server 0 + 3 live |
| `precision-verdict.js` over the three JSONs | <1 s | **GREEN — 20 of 20 measured**, 1 environment and 17 live printed, not judged |
| known-good (strict) / known-bad (strict) | 11 s / 10 s | exit 0 / exit 0 |
| determinism | 162 s | exit 0, 1269 findings identical across 2 runs |

The slowest shard is 5.2 minutes, a sixth of the step cap, so the default
stays 3. If a shard nears 15 minutes on the runner, dispatch `shards=4`.
apollo-server's 3 live advisories appeared between the 12:00Z whole-corpus
run (0) and this one (16:15Z) with no engine change — the live split doing
its job.

## The ratchet rule

**The merge gate refuses any loosening (GT-S.13).** `tests/precision-ratchet.test.js`
compares the tree against the PR base (`PR_BASE_SHA` / `GITHUB_BASE_SHA`, else the
merge-base with `origin/main`) and fails if a ceiling was raised or removed, a
`minBlocking` floor lowered, a corpus repo deleted, `MIN_JUDGED` /
`PROVEN_BOUND` / `WARNING_BOUND` / `Z` lowered, or a rule's standing in
`website/app/data/rule-standing.json` rose with no more judged findings. No base
resolvable is reported NOT CHECKED, never a pass. There is no escape hatch.
On `job=all`, the workflow runs `scripts/ops/precision-standing-pr.js --apply`
(dispatching the merge gate on the branch) to regenerate
`website/app/data/rule-standing.json` and `lib/rule-standing.json` through
`src/core/standing-ratchet-guard.js`: zero standing diff is a no-op, any
loosening fails closed (`BLOCKED`, exit 1, refusing branch/PR creation), a
missing or refused token reports `NOT CHECKED` (exit 3), and a valid standing
transition opens or updates a **draft** PR on `precision/nightly-standing-update`
(never auto-merged).

Ceilings only go down (`--ratchet`), and only on the **whole corpus on the
merged tree**: a ceiling lowered from one shard is a ceiling nobody measured
the other nineteen repos against. The script refuses `--ratchet --shard`
before the first clone (exit 2), and this workflow never ratchets. The shard
JSONs are not the public table either: `website/app/data/precision.json`
is written only by a whole-corpus `--write-json` run (with the per-rule table
and the calibration a shard cannot measure).

**Ceiling = count, and every ceiling says why.** There is no headroom:
`ratchetManifest` lowers a ceiling to exactly the measured count, and the
corpus is deterministic per repo (the determinism step, and three agreeing
measurements below). `--ratchet` stamps each ceiling it lowers with
`ceilingReason` (date, engine commit, `from -> to`), the way NodeGoat's
`floorReason` records its floor; `tests/real-world-precision.test.js` fails
any ceiling without one.

### The post-fold ratchet (2026-10-25)

Ceilings were frozen through precision batches 1–6 and the duplicate fold
(PR 7010), then ratcheted once on the merged tree, main `2a05929e`. Three
measurements agreed on every repo: run #6 (`job=real-world`, GREEN 20/20),
a local `--repo` run per repo, and the whole-corpus `--ratchet --write-json
website/app/data/precision.json` run that wrote the numbers. 14 ceilings
came down (flask 1, fastify 0, hono 6, zod 0, django 19, rails 9,
spring-petclinic 7, axum 4, laravel 0, cleanarchitecture 3, ktor 1, nest 0,
trpc 6, prisma 5); express, got, gin, vapor and apollo-server were already 0.
One local reading of axum said 5, with `report unreadable, all counted`:
axum's own `cargo test` grows the clone to 1.4 GB, the build disk had
1.8 GB free, the JSON report could not be read, and the fail-safe counted
the environment finding. On tmpfs it is 4 rule findings and the report parses.
(That reading would now be `NOT CHECKED: report unreadable`, not a count.)
If a local run disagrees with the nightly, check `df` before the engine.

### The NodeGoat floor, lowered by evidence (2026-10-26)

The review of PR 7022 showed `cookie-sec:js-session-cleartext` and
`cookie-sec:js-session-cleartext-listener` blocking an express-session app
whose TLS is terminated at a load balancer — code with no TLS in it is not
proof of a cleartext wire. Both rules are warnings now, so NodeGoat's
`server.js:78` and `:145` stopped counting: the floor went **42 -> 40**
(measured: 40 blocking, 16 of 16 judged planted lines firing; the two lines
are recorded as `not-blocking` recall gaps in `nodegoat-planted.json`, and
`floorReason` carries the numbers). The other 19 repos were measured at their
ceilings on the same tree. A floor is lowered only like this — a rule
changed on evidence, the false positive kept as a control in
`tests/recall-nodegoat-gaps.test.js`, the planted list edited in the same
commit — never to make a build pass.

**The public table needs the whole-corpus run.** `precision.json` carries
each repo's floor or ceiling, and `tests/precision-page-sync.test.js` holds it
equal to `real-world.json`, so a floor change is not finished until
`GATETEST_NO_TELEMETRY=1 node scripts/real-world-precision.js --write-json
website/app/data/precision.json` has run on the merged tree. That run is
serial and took more than 10 minutes on a 4-vCPU box (15 of 20 repos in 590 s),
so a session whose commands are capped at 10 minutes cannot produce it; run
it where the cap is 30 (the nightly's Merjax step) or from a shell with
no cap, and commit the file as written.

## Evidence

The `precision-corpus` artifact holds `shard-k.json` (per repo: name, sha,
rule blocking, ceiling or floor, ok, `environmentFindings`, `liveAdvisories`,
`softEnvironmentFindings`, `softLiveAdvisories`, softened; per shard: `expected`, `failures`, `complete`), `not-checked.txt`,
and `reports.tar.gz` holding `reports/<repo>.json` — each repo's `.gatetest/reports/gatetest-report-latest.json`,
copied by `--reports-dir .gatetest-precision/reports` so no clone is kept
(measured: 20 reports, 25 MB raw, 1.2 MB packed). On a runner
with its own checkout the upload is skipped with a note; the verdict prints
everything in the log and does not depend on it.

## Runner notes

- **The tree is left as found.** The scans write only gitignored paths
  (`.gatetest/`, `reliability-corpus/**/.gatetest/`, `.gatetest-precision/`);
  measured with `git status --short` after a local run of all three shards,
both corpora and determinism: no tracked file changed. The
  restore step still checks out any tracked file a future scan rewrites and
  names it.
- **No stored secrets.** Only the standing-update step receives the per-job
  `secrets.GITHUB_TOKEN` (as `MERJAX_TOKEN`) to open/update the draft PR; the
  shape test fails on any other `secrets.` reference or any token passed to a
  corpus step.
- **No `|| true`.** Our own bashSafety rule (`pipe-true`) blocks it, and the
  merge gate's quick self-scan does not run bashSafety, so the shape test
  pins its absence.

## Not checked when this page was written

The workflow has never run on a Merjax runner: this branch was built on a
container that cannot reach one. Open until the first dispatch: the
runner's wall time per shard; which toolchains the runner has (and so how
many `unit-tests:run` findings are environment there); whether the runner
user is root; the determinism step's wall time on the runner; the artifact
upload on a shared-checkout runner.

## Nightly record (GT-F.29, GT-F.79)

| Date read | What was read | Result |
|---|---|---|
| 2026-10-31 | `gluecron_list_workflow_runs` for `ccantynz/gatetest`, `event=schedule`, `branch=main` (newest 100 and the `failure` filter at offset 150) | **NOT CHECKED.** The tool has no workflow filter, and every row returned belongs to workflow `48526966` — the 5-minute cron-ticks workflow (deleted by PR 7088; last run 2026-10-26 19:05Z, run 4124). No "Precision corpus" run, commit, conclusion or NodeGoat count was read, so the 2026-10-26 05:00Z night and the nights since are unrecorded. |
| 2026-10-31 | "Precision corpus — Nightly" run #23 (id `90656412-506e-4d11-aab9-b645b7f524f9`), `workflow_dispatch` on main at `967347ed`, 09:00-09:18Z, read with `gluecron_get_workflow_logs` | **success. PRECISION VERDICT: GREEN, 20 of 20 repos measured, every one within its bound.** express 0/0, flask 1/1, fastify 0/0, got 0/0, hono 6/6, zod 0/0, django 19/19, rails 9/9, spring-petclinic 7/7, gin 0/0, axum 4/4, laravel 0/0, cleanarchitecture 3/3, ktor 1/1, vapor 0/0, nest 0/0, trpc 6/6, apollo-server 0/0, prisma 5/5 (blocking/ceiling), NodeGoat 43 against a floor of 40. Manual dispatch; Gluecron schedules silent since 2026-10-26. |

Run #23 read NodeGoat 43 on main; the floor stays 40 until the whole-corpus
generator rewrites precision.json (it alone writes that file), then ratchet to 43. Next read: get the
Precision workflow's id and list its runs, then record per run the date,
commit, conclusion, NodeGoat blocking count and any repo over its ceiling.
