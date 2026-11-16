# The Learning Engine — design (2026-10-20)

> Status: **DESIGN — for Craig's review. No code ships from this document
> until it is approved** (ENGINEERING_STANDARD §9 rule 5: two turns for a major
> capability). Authorised to design: Craig, 2026-10-20 ("go" on mining public
> advisories and on learning from fix outcomes).

## 1. Why

Every competitor (SonarQube, Snyk, Semgrep, CodeQL) was built before AI. Their
rules are written by hand, at human speed, by a research team. Craig's bar:
*"people need a smart intelligent tool they can rely on … we should be able to
beat them hands down end to end."*

The way frontier models get better is not "combine all the data". It is a
loop: **a corpus → a reward that can be checked → an evaluation gate a new
version must pass → red-teaming → the failures become the next round's data.**
The eval gate is what makes each version reliably better rather than merely
different: a measurement that a change must pass before it merges, not one
read after it has.

This document applies that loop to GateTest. It must work for a customer who
has never heard of Tallrig or Gluecron, so it learns from **public code
history and from our own customers' outcomes**, not from our platforms.

## 2. Decisions on record

1. **Each platform keeps its own scanner** (Craig, 2026-10-20; re-confirmed
   after this session proposed otherwise). GateTest is not the scanner for
   Gluecron or Tallrig. **Why:** blast radius — if GateTest goes down it must
   not take the other two platforms with it. Platforms share *knowledge*, not
   code: when GateTest has solved a false-positive class, the other platform's
   scanner gets a precise report with the real line and the fix shape (done
   2026-10-20 for Gluecron's PEM-header, `eval(`-in-comment and redundant
   `.gitignore` repairs; each fixed in Gluecron's own scanner).
2. **The reverse holds too:** no customer-serving GateTest path may go down
   because Gluecron or Tallrig is down (§7).
3. **Ops run on Gluecron** (CLAUDE.md, 2026-10-11). Every workflow this
   design adds is a `.gluecron/workflows/*.yml`. GitHub appears below only as
   (a) the customer distribution surface (the GitHub App, unchanged dual-host
   policy) and (b) legacy `.github/workflows` files that §4 moves off.
4. **Public advisory data comes from OSV.dev**, which already aggregates the
   GitHub Advisory Database, PyPA, Go, RustSec and others — one external
   service, no GitHub API dependency.

## 3. What exists today (re-measured 2026-11-17 on main 1a3a7c08)

| Piece | Where | What it does | Runs |
|---|---|---|---|
| Scan telemetry | `src/core/scan-telemetry.js:263` (`recordScanFindings`), uploader `src/core/telemetry-uploader.js:116` (`flush`), ingest `website/app/api/telemetry/scan/route.ts:40` → table `scan_findings` | Per-scan counts + per-rule `fired`/`silenced` (rule ids only; sanitiser `website/app/lib/scan-telemetry-sanitize.js:57-60` (`FORBIDDEN_KEYS`) rejects paths/code/repo names) | Every CLI/MCP scan, opt-out |
| Noise model | `website/app/lib/rule-noise.js:26` → `/noise`; `scripts/generate-rule-demotions.js` → `data/rule-demotions.json` | Silenced-rate per rule; demotion list | /noise live; demotions file reads "not enough data, scans 0" |
| 8 trainers | `bin/gatetest-train.js:37-73`, `website/app/lib/trainers/*.js` | pattern-miner, recipe-promoter, recipe-auto-promoter, regression-test-generator, adversarial-mutator, cross-repo-promoter, confidence-calibrator, hacker-news-monitor | Nightly `.gluecron/workflows/trainer-nightly.yml` |
| Session-fix corpus | `src/core/session-telemetry.js:249` `ingestGitHistory` (called nightly by `.gluecron/workflows/trainer-nightly.yml:147-152`) → `~/.gatetest/session-fixes.jsonl` | Fix commits from **this repo's** last 30 days | Nightly, our history only |
| Precision gate | `scripts/real-world-precision.js` over `reliability-corpus/real-world.json` (20 pinned repos, ceilings, NodeGoat floor `minBlocking` 42) | Blocking count per repo must stay ≤ ceiling; `--ratchet` lowers only | Nightly on Gluecron, sharded: `.gluecron/workflows/precision.yml:240-359` (shard steps); **non-blocking** (`:6-7`), no PR waits on it. **No scheduled job ratchets ceilings or refreshes the `/precision` data**: both are done by hand since GitHub's runners stopped (last ratchet 8557eabe, 2026-10-25; last `precision.json` 2026-10-31). The scheduled run lived in `.github/workflows/dogfood-nightly.yml:92-109` (`--ratchet --write-json website/app/data/precision.json`); `precision.yml:71-72` never ratchets (the script refuses it with `--shard`), and `.gluecron/workflows/dogfood-nightly.yml:20-22` did not port it |
| Reliability corpus | `bin/gatetest-reliability.js`, `reliability-corpus/known-{bad,good}/` (4 + 2 cases) | Manifest-declared expected findings | Nightly on Gluecron: `precision.yml:181` (known-good), `:206` (known-bad); **non-blocking** |
| Determinism | `scripts/determinism-check.js` | Same tree twice → identical findings | Nightly on Gluecron: `precision.yml:231`; **non-blocking** |
| Head-to-head | `scripts/head-to-head.js` → `website/app/data/head-to-head.json` | GateTest vs Semgrep vs eslint-plugin-security vs CodeQL on the 20 repos | Weekly, **`.github/workflows` only** |
| Fix verification | `website/app/api/scan/fix/route.ts:2365` → `website/app/lib/cross-fix-scanner-gate.js:224-238` (scanner gate, fail-closed), `src/core/cli-fix-orchestrator.js:494` (re-runs the failing test) | A fix must clear the finding and not break syntax/tests | Per fix |
| Dissent store | `website/app/lib/dissent-store.js:37-43` (`ROLLED_BACK`, `PR_CLOSED_UNMERGED`, `FIX_REJECTED`) | Outcome vocabulary | **Nothing writes it in practice**: `/api/dissent` (`website/app/api/dissent/route.ts:127`) calls `recordDissent`, and nothing calls that route |
| Spend ceiling | `website/app/lib/server-spend-guard.js:108` (`checkServerSpend`) | Daily ceiling for server-key AI calls | `GATETEST_DAILY_API_BUDGET_USD` blank → **no ceiling** (:111-113) |

## 4. Measured gaps

1. **The eval runs, but it is not a gate.** `.gluecron/workflows/precision.yml`
   runs the known-good / known-bad corpus, determinism and the sharded
   real-world corpus every night (cron `0 5 * * *`, `:76`) and on dispatch.
   Its own header says it is **non-blocking**: it is not the merge gate
   (`.gluecron/workflows/ci.yml`, which runs none of the three) and no PR
   waits on it (`:6-7`). So a rule change is measured against the 20
   third-party repos only after it has merged, on the next night's run of
   main; a regression is found the morning after, not refused at the PR.
   Head-to-head still runs only from `.github/workflows/head-to-head.yml`
   (weekly), whose runners stopped on 2026-10-08. *Nothing in this design may
   promote a rule until a rule change waits on the eval* — that is Stage 0.
2. **No outcome labels.** Whether a GateTest fix PR was merged, closed
   unmerged or reverted is recorded nowhere. `website/app/lib/github-events.js:210-214`
   ignores `pull_request` `closed` (only opened / synchronize / reopened /
   ready_for_review are acted on; anything else returns `ignore`); `/api/dissent` has no caller.
3. **No external corpus.** Learning reads only our own git history. OSV is
   used for dependency CVEs (`website/app/lib/scan-modules/dependencies.ts:17`)
   but never as a source of *code* bugs; `src/modules/cve-feed.js` is
   unregistered (KI #110).
4. **No finding-level ground truth.** `scan_findings` holds counts; "silenced"
   is the only false-positive proxy.
5. **Trainer output is never applied.** Pending rules need a hand copy
   (`recipe-auto-promoter.js:10-13`); the confidence calibrator's output is
   applied nowhere.
6. **The daily AI ceiling is unset, and unset means unlimited**
   (`server-spend-guard.js:111-113`). This is what the Usage Doctrine
   documents (CLAUDE.md Meter 3, rule 9: the ceiling applies "only when that
   variable is set"; unset means no ceiling, open decision
   `decision-daily-ai-ceiling`, proposed $10/day). Its "not checked … instead
   of silently spending" protection therefore does not exist until Craig sets
   the value, and every automatic server-key caller spends without a cap.
7. **No scheduled job ratchets ceilings or refreshes `/precision`.** The
   scheduled `--ratchet --write-json website/app/data/precision.json` run is
   in `.github/workflows/dogfood-nightly.yml:92-109`, on runners that stopped
   on 2026-10-08, and nothing on Gluecron replaced it. Since then both have
   been done by hand: a whole-corpus ratchet on 2026-10-25 (8557eabe,
   `docs/ops/precision-nightly.md` "The post-fold ratchet"), and
   `precision.json` regenerated in 2a951d51 (2026-10-26) and 5c2f2bd1
   (`generatedAt` 2026-10-31). Between hand runs, a ceiling a fix earned stays
   at its old value, so a later regression up to the old count still passes,
   and `/precision` ages.

## 5. The design — six stages

Each stage ships as its own PR(s), each behind the merge contract, each with
red-first tests. A stage that is not finished never reports success (Doctrine
#1): every new job prints CHECKED / FOUND / **NOT CHECKED**.

### Stage 0 — make the existing nightly a per-PR gate for rule changes (prerequisite)

- The eval already runs on Gluecron (`.gluecron/workflows/precision.yml`,
  nightly, non-blocking). Stage 0 is not a port: it makes the same checks a
  required check on every PR that touches `src/modules/**`,
  `src/core/{runner,registry,confidence,rule-*}.js` or
  `reliability-corpus/**`, reusing precision.yml's steps and verdict
  (`scripts/ops/precision-verdict.js`), and keeps the nightly on main.
- Port head-to-head (weekly) to `.gluecron/workflows/`, and port the
  ratchet + `precision.json` refresh from `.github/workflows/dogfood-nightly.yml:92-109`
  (gap 7): a whole-corpus, unsharded run on main that lowers ceilings and
  opens one PR so a human names each drop. precision.yml does not cover it.
- Pinned clones are cached on the runner (the 20 repos are ~1 GB); a missing
  clone is NOT CHECKED, never a pass.
- **Spend ceiling:** unset `GATETEST_DAILY_API_BUDGET_USD` stops being
  "unlimited". Automatic callers (heal webhook, watches tick, chat, guidance,
  server-fix) treat unset as NOT CHECKED + a default ceiling Craig chooses
  (Boss Rule #9 — a money decision; proposed $10/day). BYOK unaffected.
- **Done when:** a PR that raises a repo's blocking count above its ceiling is
  red on Gluecron (control: a PR that lowers it is green).

### Stage 1 — outcome labels (the reward signal)

The reward models wish they had: **did the fix survive contact with the
customer's own CI and reviewers?**

- Listen for fix-PR lifecycle on **both hosts**: GitHub App `pull_request`
  `closed` (merged or not) and Gluecron's equivalent PR event; plus a revert
  detector (a later commit on the default branch reverting the fix commit).
- Record one row per GateTest fix PR in a new `fix_outcomes` table:
  `rule_id`, `module`, `fix_layer` (rule-based | ai), `outcome`
  (MERGED | CLOSED_UNMERGED | REVERTED | CI_RED | OPEN), `ci_state`,
  `days_to_outcome`. **Never** code, paths, finding text, repo or org names —
  the same forbidden-keys sanitiser as scan telemetry, imported, not copied.
- Wire the existing `dissent-store` vocabulary to these events (the store
  exists; its writer never did).
- **Privacy (Sync Rule):** `website/app/legal/privacy/privacy-content.ts`
  Telemetry section gains one sentence: *"For fix pull requests GateTest
  opens, whether the PR was merged, closed or reverted, keyed by rule id —
  never code, paths or repository names."* Opt-out is the existing switch.
- **Done when:** a merged, a closed and a reverted fix PR in a sandbox repo
  each produce exactly one correct row on each host; the sanitiser rejects a
  row carrying a path (control pair).

### Stage 2 — the public corpus (mining the world's bug history)

- **Source:** OSV.dev advisories that carry a fix reference (commit or PR) for
  ecosystems GateTest scans (npm, PyPI, Go, crates, Maven, Packagist,
  RubyGems, NuGet). Each gives a *before* (vulnerable) and *after* (fixed)
  tree and a CWE class.
- **Pipeline:** nightly `.gluecron/workflows/corpus-mine.yml` → fetch new
  advisories → shallow-fetch the fix commit's parent and the fix → keep only
  hunks in languages we parse → write
  `reliability-corpus/mined/<osv-id>/{manifest.json,before/,after/}` using the
  existing manifest shape (`src/core/reliability/manifest.js`).
- **Measure:** run GateTest on `before` (should fire on the changed lines) and
  `after` (should not). Result per case: CAUGHT / MISSED / NOISY-AFTER.
  **Estate recall** = caught ÷ cases, per CWE and per language, published.
- **Bounds:** licence check per source repo (permissive only into the
  committed corpus; others measured but not stored); size cap per case; a
  case that cannot be fetched is NOT CHECKED, not dropped silently.
- **Done when:** 200 mined cases with a published recall number, and the
  numbers are deterministic across two runs.

### Stage 3 — distillation (AI writes the rule; the rule does the work)

- For each MISSED case (and each REVERTED / CLOSED_UNMERGED cluster from
  Stage 1), a model drafts: the rule (an `addCheck` in the right module), a
  **control pair** (the real `before` line fires; the `after` line and the
  nearest idiom stay quiet), and the corpus manifest entry.
- `CHEAP_MODEL` drafts; the deep tier only when the cheap draft fails its own
  control pair twice. All calls under the Stage 0 ceiling.
- The draft opens **one rolling PR** (like the trainer PR). **Never
  auto-merged.** It merges only through the merge contract *and* the eval
  gate: precision ceilings must not rise, determinism must hold, recall on
  the mined corpus must rise.
- **Done when:** one real MISSED case becomes a merged rule end-to-end with
  its control pair, and the eval gate measurably moved (recall +1, precision
  unchanged).

### Stage 4 — calibration from outcomes (the reward applied)

- Feed `fix_outcomes` + silenced rates into the existing
  `confidence-calibrator` and apply its output (today advisory only) as a
  bounded per-rule confidence adjustment in `src/core/confidence.js`: never
  above the rule's authored confidence, never below "warning", minimum sample
  sizes before any change, every change logged with its evidence.
- A rule above 20% false positives (silenced or CLOSED_UNMERGED/REVERTED) is
  demoted from blocking — this *is* THE-FIFTY move 08.
- **Done when:** the demotion list is non-empty from real data and each entry
  links to its numbers.

### Stage 5 — red-team and scoreboard

- Extend `adversarial-mutator` to replay mined `before` hunks into
  known-good code (does the gate still catch the bug when it is moved,
  renamed, reformatted?).
- `/precision` (whose data refresh Stage 0 restores, §4 gap 7) grows into
  the scoreboard: precision on 20 repos, recall on the
  mined corpus, fix-PR merge rate, revert rate, **time from a public fix to a
  GateTest rule**, head-to-head. Every cell is a measurement or "not
  measured" — never a typed number (Doctrine #7).

## 6. Safety rails (apply to every stage)

- No auto-merge of learned rules, ever. Learning proposes; the merge contract
  and the eval gate dispose.
- Ceilings ratchet down only; a learned rule that raises one is red. (No
  scheduled job ratchets today, §4 gap 7; Stage 0 restores it.)
- Every learned rule carries a control pair from real code.
- Every job has a NOT CHECKED state that is printed, never a silent pass.
- Customer data: rule ids, counts and outcomes only; one sanitiser; one
  privacy sentence per new field, shipped in the same PR (Sync Rule).
- AI spend: daily ceiling enforced; BYOK never counted against it.

## 7. Dependency audit — GateTest must not fall with a sibling

To verify in Stage 0 (each row: what fails, what the customer sees, fallback):

| GateTest depends on | For | If it is down | Required behaviour |
|---|---|---|---|
| Gluecron | Merge gate, ops workflows | Merges pause | Customer scans, site, queue unaffected — **verify** |
| Gluecron Cron Ticks | Secondary queue driver | Nothing | Box systemd timers are primary — **verify installed** |
| Tallrig mail transport | Only if `MAIL_PROVIDER=tallrig` | Mail fails | Default is Resend; if flipped, fall back or queue — **verify** |
| Tallrig gateway | TLS / routing for gatetest.io | Site unreachable | Platform-level; out of scope, documented |
| OSV.dev (new) | Stage 2 mining | Mining job NOT CHECKED | Never affects a customer scan |

## 8. Order, size, and what needs Craig

| Stage | Size | Needs Craig |
|---|---|---|
| 0 Per-PR eval gate + spend ceiling | 2 PRs, small | **Default daily ceiling value** (money) |
| 1 Outcome labels | 2–3 PRs | Privacy sentence (copy) — approved in principle 2026-10-20 |
| 2 Public corpus | 2 PRs | OSV.dev as an external service — approved 2026-10-20 |
| 3 Distillation | 2 PRs | — (spend within the ceiling) |
| 4 Calibration | 1 PR | — |
| 5 Red-team + scoreboard | 2 PRs | Public scoreboard copy (brand) |

Stage 0 is first because it is a correctness gap today, independent of the
rest: a rule change can merge before any precision measurement, which only
happens on the next nightly run of main.

## 9. Open questions

1. Default daily AI ceiling for server-key callers (proposed $10/day).
2. Should mined `before`/`after` code from permissively licensed repos be
   committed to this repo, or kept in a separate corpus repository on Gluecron
   (size; licence notices)? Proposal: separate repo, pinned by sha.
3. Publish estate recall on the website from day one, or after it first
   reaches a threshold? Proposal: from day one, bad numbers included (as the
   head-to-head page already does).
