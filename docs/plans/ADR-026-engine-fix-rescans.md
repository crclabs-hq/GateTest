# ADR-026: Engine-fix rescans, GateTest correcting its own verdict on open pull requests

**Status:** PROPOSED, 2026-11-20. Design and wire-contract fixtures only: no runtime code, route, migration, flag or callback change in the PR that adds this file. Writing it needs no authorization. Executing it needs no Boss Rule item as designed (no new secret, dependency, third party, price or deploy; stage 1 ships dark behind a flag).
**Plan item:** GT-F.224 (`docs/plans/build-plan.json`).
**Agreed with:** Merjax's lead, 2026-11-20 at about 02:35Z. The terms in section 0 are binding on both sides; this ADR records them and designs the GateTest half.
**Builds on, and does not redesign:** ADR-020 (diff-scoped scans, `diffScopeFallback`, the `coverage` field), GT-F.94 and GT-F.220 (a cut or fallback run is sent as could-not-judge, `error`), the verdict callback (`website/app/lib/gluecron-callback.js`), Doctrine 1 and 6.
**Numbering:** `git ls-tree` over `gluecron/main` and every remote branch (fetched 2026-11-20) shows ADR-020 and 021 on main and ADR-022 to 025 only on branches (025 on `docs/adr-025-finding-labels`); no 026 anywhere, so this takes 026. Plan ids: the highest `GT-F.` on `gluecron/main` or any branch is 223 (ADR-025's item), so this takes 224. Both measured with `grep -o` and a numeric sort, not a file tail.

## 0. Decision

When a **new engine version is deployed**, GateTest rescans the head of each **open pull request whose newest GateTest verdict was cut by the budget, fell back in scope, or errored**, and posts the new verdict through the existing callback with three added fields saying why. The rescan is GateTest correcting its own verdict, so it is bounded and budgeted on its own and is invisible to every customer-facing cap.

Agreed terms (binding):

1. **Trigger.** The production `/api/platform-status` `commit` changes (a new engine version is serving).
2. **Eligible.** Heads of OPEN PRs whose newest GateTest verdict for that head was (a) cut by the time budget, (b) fell back in scope (`diffScopeFallback` set), or (c) errored.
3. **Bound.** At most one engine rescan per head per engine version. At most 2 starting per 5 minutes across the platform. Newest-pushed first.
4. **Budget.** Its own. It never counts against the customer's per-person or per-repo re-request caps.
5. **Callback.** The verdict callback body gains `source: "engine_fix"`, `engine_version` (our deployed sha) and `supersedes_event_id` (the event whose verdict it replaces). Merjax ignores unknown fields today, so GateTest ships first. Merjax stores them and shows "rescanned after a GateTest engine fix (<sha>)".
6. **Discovery.** Merjax builds an endpoint listing open PR heads per repo (section 2.3). The GitHub twin lists open PRs through the App itself.

Doctrine consequences, stated as rules of the design:

- **A rescan that is cut again does not loop.** The bound is one per head per engine version, recorded before the scan starts, so a second cut verdict is final for that version and the head waits for the next engine version or the author's next push.
- **A rescan never overwrites a newer verdict for a newer head.** It is posted for the head it scanned; the host keys the verdict by sha, and GateTest drops the rescan before it starts, and again before it posts, if the PR's head moved (section 2.4).
- **Say what was not checked.** A rescan that is cut again still posts `error` with the partial sentence; it never wears a pass (GT-F.220). The ADR's own "not checked" list is section 7.

## 1. What is true today (measured)

| Fact | Evidence |
|---|---|
| merjax.com, last 24 h to 2026-11-20 02:40Z: 154 scans, 0 archive fallbacks, median wall 250 s. | production scan data supplied by the Merjax lead, 2026-11-20; re-measure in stage 1 before any number here is relied on |
| A normal PR scan makes 4 host calls: auth probe, head archive, base archive and verdict callback. | `gluecron-client.ts:408` (probe), `repo-snapshot.js:349` (head archive), `scan-executor.ts:466` (base archive), `gluecron-callback.js:256` (callback) |
| The scan box runs 2 lanes. | `scan-queue` worker lanes (queue-drain, 2 lanes; CLAUDE.md "Cron") |
| No automatic rescan exists. The two re-entry paths are the daily estate sweep at 03:30Z and the restart requeue; neither is keyed to a deploy or to a verdict state. | `website/app/lib/estate-sweep.js:76-79`; `website/app/lib/scan-queue-store.js:95` |
| `scan_queue` keeps `event_id`, `sha`, `base_sha` and `ref`, but no PR-open state and no PR number. GateTest cannot tell an open head from a merged one. | `website/migrations/schema/0001_baseline.sql:523`; discovery gap, so section 2.3 |
| A cut or fallback verdict is already sent as `error` (could not judge), not `passed`. A diff-scoped fallback sets `diffScopeFallback`. | `gluecron-callback.js:127-147`; `website/app/lib/cli-engine-runner.js:595` |
| The callback body today: `repository, sha, ref, status, summary, eventId?, readPartial?, coverage?, blockingInChange?, details, durationMs`. No source, version or supersedes field. | `gluecron-callback.js:196-217`; `docs/contracts/verdict-blocking-in-change.v1.json` |
| Not measured: how many open PR heads are in an eligible state at any moment, how many scans one deploy would trigger, and the failure rate of a rescan. Stage 1 measures all three dark, before the flag is turned on. | not measured |

Consequence: today a head whose scan was cut keeps its `error` verdict until the author pushes again or asks again, even after the engine fix that would have completed it. The customer pays attention for our defect.

## 2. Target state

### 2.1 Trigger and the engine version

The deployed commit is read from the one place that already reports it (`/api/platform-status` `commit`, stamped by prebuild). A small stored row `engine_rescan_state(engine_version, started_at, finished_at, eligible, launched, skipped)` records the last version for which a sweep ran. A sweep starts when the live commit differs from the stored one and is **idempotent per version**: a restart mid-sweep resumes the same version, never starts a second one. Stateless control plane: nothing is held in memory.

### 2.2 Eligibility, the ledger and the bound

One table, `engine_rescan_ledger(host, repository, head_sha, engine_version, supersedes_event_id, state, enqueued_at)`, unique on `(host, repository, head_sha, engine_version)`. The unique key IS the bound: the insert happens before the queue row is created, and a conflict means "already rescanned for this version", so a crash, a retry or two sweeps cannot start a second rescan. States: `queued`, `posted`, `dropped_head_moved`, `dropped_closed`, `cut_again`, `failed`.

Eligible means all of: the host lists the PR as open; the listed head is the PR's current head; GateTest's newest verdict for that head is in {cut by budget, `diffScopeFallback` set, errored}; and the ledger has no row for `(head, current version)`. A verdict that completed (passed or failed) is never eligible: this is a repair of our own partial answers, not a re-judge, and "rescanning everything" is rejected (section 8).

Order: newest-pushed first (the host supplies `headPushedAt`). Rate: at most 2 starting per 5 minutes platform-wide, enforced by counting `enqueued_at` in the ledger over a sliding 5-minute window (not in memory). The rescan rides the normal `scan_queue` at **low priority**, so a customer scan on the 2 lanes is never queued behind it.

### 2.3 Discovery: the endpoint GateTest needs from Merjax (Merjax's to build)

`GET /api/gatetest/open-pr-heads?repository=<owner/name>[&cursor=...]`, authenticated with the credential GateTest already uses toward Merjax. Fixture: `docs/contracts/open-pr-heads.v1.json`. Per open PR it returns `prNumber`, `headSha`, `baseSha`, `headRef`, `headPushedAt`, and GateTest's newest event for that head as `{ eventId, verdictState, verdictAt }` where `verdictState` is one of `passed`, `failed`, `error`, `pending`, or null when no verdict has arrived. Cut and fallback are told apart from a plain error by the verdict's own fields, which the host already stores: GateTest does not ask Merjax to understand them, it asks for `eventId` and fetches its own stored verdict for that event. Required properties: only OPEN, non-draft-excluded-by-flag PRs; paged with a cursor; the response states `complete: true|false` so a truncated list is **not checked**, never read as "no more PRs".

Until the endpoint exists, stage 1 has no discovery source and stays dark. It may run on a fixture in tests but never against production, and the sweep reports `not_checked: no discovery` instead of "0 eligible".

### 2.4 The rescan and the callback

The rescan is an ordinary scan job for `(repository, head_sha, base_sha, ref)` whose metadata carries `source: "engine_fix"`, the engine version and `supersedes_event_id`. Before the job starts, and again immediately before the callback is sent, GateTest re-reads the head from the discovery endpoint; if the head moved or the PR is closed, the job is dropped with state `dropped_head_moved` or `dropped_closed` and nothing is posted. This is the "never overwrite a newer verdict for a newer head" rule, enforced twice because a scan takes about 250 s.

The callback body is today's body plus three fields, present only on an engine-fix rescan (a customer scan's key set is unchanged, pinned by `tests/callback-event-id.test.js`). The `eventId` of the rescan is a new event id; `supersedes_event_id` is the older one. Fixture: `docs/contracts/verdict-engine-fix.v1.json`.

| Field | Meaning |
|---|---|
| `source` | the literal `"engine_fix"` |
| `engine_version` | the deployed commit sha that ran the rescan (40 hex), the same value as `/api/platform-status` `commit` |
| `supersedes_event_id` | the event id (36-char uuid, as `validEventId`) whose verdict this one replaces |

Field names are snake_case because they were agreed with the host in that spelling; existing keys are camelCase, and the mismatch is recorded here rather than silently corrected. Merjax ignores unknown fields today, so stage 1 may ship before Merjax stores them.

### 2.5 Budget, flag and dark launch

- **Own budget, no customer cap.** The rescan never calls the re-request path and never increments a per-person or per-repo counter. It has its own ceiling: `GATETEST_ENGINE_RESCAN_MAX_PER_VERSION` (default 40 launches per engine version) and the 5-minute rate. Hitting the per-version ceiling reports `not_checked: ceiling reached, N heads left` in the sweep row; the remaining heads wait for the next version.
- **Flag.** `GATETEST_ENGINE_RESCAN` has three values: `off` (default), `dry` (computes eligibility and writes the sweep row and ledger rows in state `dry`, enqueues nothing), `on`. The default flips to `on` only in a later PR that cites the dry-run numbers, per "Built means on" (CLAUDE.md, 2026-11-15): it stays off only until testing shows the measured cost.
- **Kill.** Setting `off` stops new launches at once; queued rescans check the flag before starting.

## 3. Staged execution (each stage its own PR, none authorized by this PR)

| Stage | Where | What | Retires |
|---|---|---|---|
| 1 | GateTest | Migration for the two tables (through the migration runner, ADR-003 stage 3b); the sweep, ledger, rate and head re-check; the three callback fields; flag `off` then `dry`. Tests: control pair per rule in section 4. Dark launch: run `dry` across one deploy and report eligible count, would-launch count and minutes before enabling. | nothing yet; it adds the capability |
| 2 | Merjax | Builds the endpoint of section 2.3 and stores and shows `source`, `engine_version`, `supersedes_event_id` ("rescanned after a GateTest engine fix (<sha>)"). GateTest then turns the flag `on` for `gluecron`. | the manual "ask GateTest again" step for engine-caused cuts on Merjax; the customer's need to read our release notes |
| 3 | GateTest, host parity | The GitHub twin: the App lists open PRs itself (`GET /repos/{owner}/{repo}/pulls?state=open` over the installations) and posts the same fields as a check-run output note and a commit-status description. Adds the call to `src/core/github-app-permissions.js` in the same commit (Sync Rule surface 4); the listing and install page agree via `tests/marketplace-sync.test.js`. Pull-requests read permission is already needed by the bridge; if it is not, that is a permission change for Craig. | the "Merjax only" asymmetry; closes the `TODO(host-parity)` this ADR would otherwise leave |

## 4. Testing (control pair for every rule)

| Rule | Fires | Stays quiet |
|---|---|---|
| Eligible state | an open head whose newest verdict is cut, `diffScopeFallback`, or errored | the same head with a completed `passed` or `failed` verdict |
| One per head per version | second sweep for the same `(head, version)` | the same head under the next version |
| Rate | 3rd launch inside 5 minutes is deferred | the 3rd launch at 5 minutes plus one second |
| Order | the newer head starts first | equal pushes keep a stable order |
| Not newer head | head moved before start: dropped, nothing posted | head unchanged: posted |
| Own budget | a rescan with the customer's re-request counter at its cap still runs and leaves the counter unchanged | a customer re-request is still capped |
| Cut again | a rescan cut again posts `error` and is not re-queued | a rescan that completes posts a real verdict |
| Not checked | discovery `complete: false` reports `not_checked`, launches only what it saw | a complete list reports a count |
| Callback | the three fields present on an engine-fix rescan | a customer scan's key set is unchanged |

The fixtures in `docs/contracts/` are the shapes those tests parse; a schema test is added with stage 1.

## 5. Rollback

Flag to `off`. Ledger and sweep rows are inert history; nothing to undo on the host, since a posted rescan verdict is an ordinary newer verdict for the same head and Merjax keeps the superseded one. The migration is additive.

## 6. Cost (estimate, not measured)

Basis: median wall 250 s per scan on 2 lanes. Worst case per deploy at the default ceiling of 40 launches: 40 x 250 s = 10 000 lane-seconds, about 167 scan-box minutes, which on 2 lanes is about 83 wall-minutes if the box did nothing else; the rate stretches it to 100 minutes (40 launches at 2 per 5 minutes), so the rate, not the lanes, is the binding limit and rescans alone never saturate the box (at most 2 start per 5 minutes against a 250 s median, so about 1 to 2 are in flight). Low priority keeps customer scans ahead. Host calls: 4 per rescan plus one discovery page per repository, so worst case 160 + repositories. No AI spend: the rescan is the deterministic engine (an AI step runs only where the original tier would have run it, and that is not changed here). Deploys happen several times a day, so the daily worst case is the per-version ceiling times deploys; the dry run in stage 1 replaces this paragraph with measured numbers before the flag is turned on.

## 7. Not checked, and open items

- Production scan figures in section 1 came from the Merjax lead and were not re-queried here.
- The count of eligible heads per deploy is unknown until the stage 1 dry run.
- Whether Merjax's endpoint can return GateTest's stored verdict state cheaply is Merjax's call; if not, GateTest falls back to its own `scan_queue` row by `event_id` (cut and fallback are already stored there).
- Draft PRs: eligible by default is not decided; section 2.3 lets the host exclude them by flag and stage 2 settles it.
- A force-push that restores an old head produces a new event; the ledger key is the sha, so it is treated as the same head. Acceptable, recorded.

## 8. Alternatives rejected

- **Customer re-requests only (today).** The customer carries the cost of our defect, must know the fix shipped, and spends their per-person and per-repo allowance correcting our verdict. Rejected: we caused the stale verdict, we repair it.
- **Rescan every open PR on every deploy.** Wastes lane time on verdicts that were complete, makes a passing PR flip state for no reason, and costs an order of magnitude more (every open head, not the cut few). Rejected: a completed verdict is not wrong because the engine changed; engine changes that alter verdicts are a rule-standing matter (ADR-021), not this repair.
- **Charge rescans to the customer's re-request caps, or add per-person caps.** It would make the cap bind on our own defect and punish the people with the most cut scans, and a per-person cap cannot be keyed here because the rescan has no requesting person. Rejected: the bound is per head per version.
- **A timer that rescans on a schedule.** Not tied to the cause (a fix); it would rescan unchanged heads and miss a deploy gap. Rejected: the deploy is the trigger.
- **Merjax polls GateTest and requests the rescans.** Moves the eligibility rule, which depends on our verdict internals, into the host, and the host would need our engine version. Rejected: GateTest owns the decision, the host supplies the PR facts only.

## 9. Steps that need Craig's hands

None as designed. Turning the flag default to `on` is a normal PR after the dry run; it is not a Boss Rule item (no price, deploy of a new service, secret or third party).
