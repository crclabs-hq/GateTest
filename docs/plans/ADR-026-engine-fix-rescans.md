# ADR-026: Engine-fix rescans, GateTest correcting its own verdict on open pull requests

**Status:** PROPOSED, 2026-11-20. Design and wire-contract fixtures only: no runtime code, route, migration, flag or callback change in the PR that adds this file. Writing it needs no authorization. Executing it needs no Boss Rule item as designed (no new secret, dependency, third party, price or deploy; stage 1 ships dark behind a flag).
**Plan item:** GT-F.224 (`docs/plans/build-plan.json`).
**Agreed with:** Merjax's lead, 2026-11-20 at about 02:35Z. The terms in section 0 are binding on both sides; this ADR records them and designs the GateTest half.
**Builds on, and does not redesign:** ADR-020 (diff-scoped scans, `diffScopeFallback`, the `coverage` field), GT-F.94 and GT-F.220 (a cut or fallback run is sent as could-not-judge, `error`), the verdict callback (`website/app/lib/gluecron-callback.js`), Doctrine 1 and 6. <!-- retired-ok: compatibility file and remote names -->
**Numbering:** `git ls-tree` over `gluecron/main` and every remote branch (fetched 2026-11-20) shows ADR-020 and 021 on main and ADR-022 to 025 only on branches (025 on `docs/adr-025-finding-labels`); no 026 anywhere, so this takes 026. Plan ids: the highest `GT-F.` on `gluecron/main` or any branch is 223 (ADR-025's item), so this takes 224. Both measured with `grep -o` and a numeric sort, not a file tail. <!-- retired-ok: compatibility file and remote names -->

## 0. Decision

When a **new engine version is deployed**, GateTest rescans the head of each **open pull request whose newest GateTest verdict was cut by the budget, fell back in scope, or errored**, and posts the new verdict through the existing callback with three added fields saying why. The rescan is GateTest correcting its own verdict, so it is bounded and budgeted on its own and is invisible to every customer-facing cap.

Agreed terms (binding):

1. **Trigger.** The production `/api/platform-status` `commit` changes (a new engine version is serving).
2. **Eligible.** Heads of OPEN PRs whose newest GateTest verdict for that head was (a) cut by the time budget, (b) fell back in scope (`diffScopeFallback` set), or (c) errored.
3. **Bound.** At most one engine rescan per head per engine version. At most 2 starting per 5 minutes across the platform. Newest-pushed first.
4. **Budget.** Its own. It never counts against the customer's per-person or per-repo re-request caps.
5. **Callback.** The verdict callback body gains `source: "engine_fix"`, `engine_version` (our deployed sha) and `supersedes_event_id` (the event whose verdict it replaces). Merjax ignores unknown fields today, so GateTest ships first. Merjax stores them and shows "rescanned after a GateTest engine fix (<sha>)".
6. **Discovery.** Merjax built an endpoint listing open PR heads per repo (section 2.3, Merjax PR 9421). The GitHub twin lists open PRs through the App itself.

Doctrine consequences, stated as rules of the design:

- **A rescan that is cut again does not loop.** The bound is one per head per engine version, recorded before the scan starts, so a second cut verdict is final for that version and the head waits for the next engine version or the author's next push.
- **A rescan never overwrites a newer verdict for a newer head.** It is posted for the head it scanned; the host keys the verdict by sha, and GateTest drops the rescan before it starts, and again before it posts, if the PR's head moved (section 2.4).
- **Say what was not checked.** A rescan that is cut again still posts `error` with the partial sentence; it never wears a pass (GT-F.220). The ADR's own "not checked" list is section 7.

## 1. What is true today (measured)

| Fact | Evidence |
|---|---|
| merjax.com, last 24 h to 2026-11-20 02:40Z: 154 scans, 0 archive fallbacks, median wall 250 s. | production scan data supplied by the Merjax lead, 2026-11-20; re-measure in stage 1 before any number here is relied on |
| A normal PR scan makes 4 host calls: auth probe, head archive, base archive and verdict callback. | `gluecron-client.ts:408` (probe), `repo-snapshot.js:349` (head archive), `scan-executor.ts:466` (base archive), `gluecron-callback.js:256` (callback) <!-- retired-ok: compatibility file and flag names --> |
| The scan box runs 2 lanes. | `scan-queue` worker lanes (queue-drain, 2 lanes; CLAUDE.md "Cron") |
| No automatic rescan exists. The two re-entry paths are the daily estate sweep at 03:30Z and the restart requeue; neither is keyed to a deploy or to a verdict state. | `website/app/lib/estate-sweep.js:76-79`; `website/app/lib/scan-queue-store.js:95` |
| `scan_queue` keeps `event_id`, `sha`, `base_sha` and `ref`, but no PR-open state and no PR number. GateTest cannot tell an open head from a merged one. | `website/migrations/schema/0001_baseline.sql:523`; discovery gap, so section 2.3 |
| A cut or fallback verdict is already sent as `error` (could not judge), not `passed`. A diff-scoped fallback sets `diffScopeFallback`. | `gluecron-callback.js:127-147`; `website/app/lib/cli-engine-runner.js:595` <!-- retired-ok: compatibility file and flag names --> |
| The callback body today: `repository, sha, ref, status, summary, eventId?, readPartial?, coverage?, blockingInChange?, details, durationMs`. No source, version or supersedes field. | `gluecron-callback.js:196-217`; `docs/contracts/verdict-blocking-in-change.v1.json` <!-- retired-ok: compatibility file and flag names --> |
| Not measured: how many open PR heads are in an eligible state at any moment, how many scans one deploy would trigger, and the failure rate of a rescan. Stage 1 measures all three dark, before the flag is turned on. | not measured |

Consequence: today a head whose scan was cut keeps its `error` verdict until the author pushes again or asks again, even after the engine fix that would have completed it. The customer pays attention for our defect.

## 2. Target state

### 2.1 Trigger and the engine version

The deployed commit is read from the one place that already reports it (`/api/platform-status` `commit`, stamped by prebuild). A small stored row `engine_rescan_state(engine_version, started_at, finished_at, eligible, launched, skipped)` records the last version for which a sweep ran. A sweep starts when the live commit differs from the stored one and is **idempotent per version**: a restart mid-sweep resumes the same version, never starts a second one. Stateless control plane: nothing is held in memory.

### 2.2 Eligibility, the ledger and the bound

One table, `engine_rescan_ledger(host, repository, head_sha, engine_version, supersedes_event_id, state, enqueued_at)`, unique on `(host, repository, head_sha, engine_version)`. The unique key IS the bound: the insert happens before the queue row is created, and a conflict means "already rescanned for this version", so a crash, a retry or two sweeps cannot start a second rescan. States: `queued`, `posted`, `dropped_head_moved`, `dropped_closed`, `skipped_disagree`, `cut_again`, `retry_exhausted`, `refused`, `failed`.

Eligible means all of: Merjax lists the PR as open (section 2.3); the listed `head_sha` is not null; the host row's `rescan_reason` is not null (`error`, `cut` or `diff_scope_fallback`, the first that applies in that order); a `supersedes_event_id` exists (rule below); and the ledger has no row for `(head, current version)`.

**The supersedes pick rule.** `supersedes_event_id` is `gatetest.event_id` when present, else `gatetest_request.event_id`. If both are null, the head is not eligible (nothing to supersede, and Merjax would answer 409).

**The host's word is a hint, GateTest's own row decides.** The host's `rescan_reason`, `scan_complete` and `diff_scope_fallback` are cross-checked against GateTest's own stored `scan_queue` row for that event id (cut, fallback and error are already stored there). If they disagree, or GateTest has no such row, that head is skipped and the disagreement is logged with state `skipped_disagree`; GateTest never rescans on the host's word alone. A verdict that completed (passed or failed) is never eligible: this is a repair of our own partial answers, not a re-judge, and "rescanning everything" is rejected (section 8).

Order: newest-pushed first (the host supplies `headPushedAt`). Rate: at most 2 starting per 5 minutes platform-wide, enforced by counting `enqueued_at` in the ledger over a sliding 5-minute window (not in memory). The rescan rides the normal `scan_queue` at **low priority**, so a customer scan on the 2 lanes is never queued behind it.

### 2.3 Discovery: the endpoint Merjax built (Merjax's code, PR 9421)

Merjax built it to the agreed terms. The contract of record is `docs/contracts/gatetest-open-pr-heads.md` in `ccantynz/merjax.com` at `13d330c2a6205d644b4248b657154871184e4c85` (read 2026-11-20); the fixture `docs/contracts/open-pr-heads.v1.json` here mirrors it and this ADR does not restate more than it must.

`GET /api/hooks/gatetest/repos/:owner/:repo/open-pr-heads?per_page=1..50&before=<PR number>`.

- **Auth.** The callback secret as a bearer ONLY: `Authorization: Bearer <secret>` or `X-GateTest-Token: <secret>`. An HMAC-only call gets 401 (an HMAC of an empty GET body is one constant value that, once seen, would read every repository). No new secret. `GET /api/hooks/gatetest/recent` is bearer-only too (HMAC only is 401); GateTest's client never calls it.
- **Envelope.** `{ ok: true, repository, pull_requests[], next_cursor }`: open PRs only, number descending, `next_cursor` a number to pass back as `before`, or `null`.
- **Complete or not checked.** `next_cursor: null` means the list is complete. There is no `complete` field. A request that fails (non-200, timeout, unparsable body) is **not checked** for that repository: the sweep reports `not_checked: <status>`, launches nothing from it, and never reads a failure as "no open PRs". A 404 means unknown repository or GateTest not switched on there, also not checked.
- **Per PR** (snake_case): `number`, `head_ref`, `head_sha` (nullable), `base_ref`, `base_sha` (nullable), `head_pushed_at` (nullable), `draft`, `auto_merge_armed`.
- **`gatetest`** (nullable), Merjax's newest stored verdict for `head_sha`: `event_id`, `status`, `scan_status`, `scan_complete`, `checks_ran`, `checks_intended`, `diff_scope_fallback`, `engine_fix`, `rescan_reason` (`error | cut | diff_scope_fallback | null`), `recorded_at`.
- **`gatetest_request`** (nullable), Merjax's newest scan request for `head_sha`: `event_id`, `requested_at`, `trigger`, `attempt`, `base_sha`.
- Order of work: `head_pushed_at` descending (a null sorts last), tie-broken by PR number descending.
- **Rate.** The route has its own bucket of 30 a minute per address, not the callbacks' 300. The 31st call in a minute gets 429 with `Retry-After`, `X-RateLimit-*` and `{"error":"Rate limit exceeded","retryAfter":N}`. A 429 is **not checked** for that repository: GateTest honours `Retry-After`, launches nothing from it, and does not read it as "no open PRs". The sweep takes one page per repository per step and spaces reads to stay under 30 a minute across all repositories, so a sweep over R repositories takes at least R/30 minutes, which is small against the 2-per-5-minutes launch rate.

Until the sweep has a working discovery read it stays dark and says `not_checked: no discovery`, never "0 eligible".

### 2.4 The rescan and the callback

The rescan is an ordinary scan job for `(repository, head_sha, base_sha, ref)` whose metadata carries `source: "engine_fix"`, the engine version, `supersedes_event_id` and the PR number. Before the job starts, and again immediately before the callback is sent, GateTest re-reads the repository's open heads; if the head moved or the PR is closed, the job is dropped with state `dropped_head_moved` or `dropped_closed` and nothing is posted. This is the "never overwrite a newer verdict for a newer head" rule, enforced twice because a scan takes about 250 s, and Merjax enforces it a third time (409 below).

The callback is `POST /api/hooks/gatetest` as today (`docs/contracts/verdict-engine-fix.v1.json`), plus three fields present only on an engine-fix rescan; every other scan's key set is unchanged (pinned by `tests/callback-event-id.test.js`).

| Field | Meaning |
|---|---|
| `source` | the literal `"engine_fix"`; the only value Merjax recognises |
| `engine_version` | the deployed commit sha that ran the rescan. Merjax accepts 7 to 40 hex characters of either case, stored as sent, and compares lowercased with a prefix counting as the SAME version (`sameEngineVersion`); GateTest still always sends the full 40-hex lowercase sha, the same form as `/api/platform-status` `commit`, so there is one spelling on both sides |
| `supersedes_event_id` | a lowercase uuid: the superseded request's event id by the pick rule in section 2.2 |

- `eventId` is a **new** event id for the rescan, never the superseded one.
- `pullRequestNumber` **is sent** by GateTest (Merjax treats it as optional and defaults to the superseded request's PR) and must equal that PR; Merjax refuses another PR.
- **Pending.** The rescan goes through the same payload builder as any scan, so a pending callback precedes the final one exactly when the ordinary flow sends one today (a deadline-partial read with its re-read queued, `status: "pending"`); otherwise only the final is sent. Merjax accepts pending then final for one engine version, and refuses any engine-fix callback after a final one for that `(head, engine_version)`. This was checked against `website/app/lib/gluecron-callback.js` (`verdict.state === "pending"`). <!-- retired-ok: compatibility file and remote names -->
- **Merjax answers 409, writing nothing,** unless: `supersedes_event_id` is a request it sent for this repository at this `sha`; the PR is open; `sha` is still the head tip; no real ordinary verdict is newer than the superseded request's verdict; and no final rescan exists for `(head, engine_version)`. The history rules are the contract's "History rules" section, copied by reference. GateTest records the 409 on the ledger row (`dropped_head_moved`, `dropped_closed` or `refused`) and does not retry it.
- **Retries and idempotency.** Merjax answers a byte-identical retry of a stored engine-fix callback (pending or final) with 200 `{ok, gateRunId, duplicate: true}`, keyed on the SHA-256 of the raw body; any other body for the same head and version, even the same JSON with keys reordered, goes through the rules above. So our sender **stores the exact bytes it sent** with the ledger row and a retry re-sends those bytes, never a re-serialisation. A 409 on a retry is therefore a real failure: it is logged on the ledger row (`refused`) and never read as done.
- **503 is retried, never failed.** Merjax answers 503 and writes nothing when the per-(head, version) lease is contended or cannot be read, a claim lapsed before the write, or the wait passed 15 s. Our sender re-sends the **stored bytes** (never a re-serialisation) with bounded backoff, 3 tries over about 2 minutes (for example waits of 5 s, 30 s and 85 s). The ledger row stays `queued` during the tries and is never marked `failed` for a 503; after the last try it is `retry_exhausted`, left for the next sweep step of the same engine version to resend the same bytes, since the bound is one rescan per head per version and the body is already fixed. Only 503 is retried this way: 409 and 4xx stay real failures.
- **Naming.** Names are snake_case as agreed, while the other callback keys are camelCase; recorded here, not silently corrected.

### 2.5 Budget, flag and dark launch

- **Own budget, no customer cap.** The rescan never calls the re-request path and never increments a per-person or per-repo counter. It has its own ceiling: `GATETEST_ENGINE_RESCAN_MAX_PER_VERSION` (default 40 launches per engine version) and the 5-minute rate. Hitting the per-version ceiling reports `not_checked: ceiling reached, N heads left` in the sweep row; the remaining heads wait for the next version.
- **Flag.** `GATETEST_ENGINE_RESCAN` has three values: `off` (default), `dry` (computes eligibility and writes the sweep row and ledger rows in state `dry`, enqueues nothing), `on`. The default flips to `on` only in a later PR that cites the dry-run numbers, per "Built means on" (CLAUDE.md, 2026-11-15): it stays off only until testing shows the measured cost.
- **Kill.** Setting `off` stops new launches at once; queued rescans check the flag before starting.

## 3. Staged execution (each stage its own PR, none authorized by this PR)

| Stage | Where | What | Retires |
|---|---|---|---|
| 1 | GateTest | Migration for the two tables (through the migration runner, ADR-003 stage 3b); the sweep, ledger, rate and head re-check; the three callback fields; flag `off` then `dry`. Tests: control pair per rule in section 4. Dark launch: run `dry` across one deploy and report eligible count, would-launch count and minutes before enabling. | nothing yet; it adds the capability |
| 2 | Merjax | Merges the endpoint of section 2.3 (PR 9421) and stores and shows `source`, `engine_version`, `supersedes_event_id` ("rescanned after a GateTest engine fix (<sha>)"). GateTest then turns the flag `on` for `gluecron`. | the manual "ask GateTest again" step for engine-caused cuts on Merjax; the customer's need to read our release notes <!-- retired-ok: compatibility file and flag names --> |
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
| Not checked | a failed discovery read (or a 404) reports `not_checked`, launches nothing from it | `next_cursor: null` reports a count |
| Host word | host says `cut`, our row says complete: skipped and logged | both agree: launched |
| Supersedes pick | `gatetest` null falls back to `gatetest_request.event_id`; both null is not eligible | `gatetest.event_id` present is used |
| Retry | a retry re-sends the stored bytes and a 200 `duplicate: true` reads done | a retry whose bytes were re-serialised, or any 409, is a logged failure |
| 503 | a 503 re-sends the same stored bytes with backoff and is never marked `failed` | a 409 or 400 is not retried and is a logged failure |
| Callback | the three fields present on an engine-fix rescan | a customer scan's key set is unchanged |

The fixtures in `docs/contracts/` are the shapes those tests parse; a schema test is added with stage 1.

## 5. Rollback

Flag to `off`. Ledger and sweep rows are inert history; nothing to undo on the host, since a posted rescan verdict is an ordinary newer verdict for the same head and Merjax keeps the superseded one. The migration is additive.

## 6. Cost (estimate, not measured)

Basis: median wall 250 s per scan on 2 lanes. Worst case per deploy at the default ceiling of 40 launches: 40 x 250 s = 10 000 lane-seconds, about 167 scan-box minutes, which on 2 lanes is about 83 wall-minutes if the box did nothing else; the rate stretches it to 100 minutes (40 launches at 2 per 5 minutes), so the rate, not the lanes, is the binding limit and rescans alone never saturate the box (at most 2 start per 5 minutes against a 250 s median, so about 1 to 2 are in flight). Low priority keeps customer scans ahead. Host calls: 4 per rescan plus one discovery page per repository, so worst case 160 + repositories. No AI spend: the rescan is the deterministic engine (an AI step runs only where the original tier would have run it, and that is not changed here). Deploys happen several times a day, so the daily worst case is the per-version ceiling times deploys; the dry run in stage 1 replaces this paragraph with measured numbers before the flag is turned on.

## 7. Not checked, and open items

- Production scan figures in section 1 came from the Merjax lead and were not re-queried here.
- The count of eligible heads per deploy is unknown until the stage 1 dry run.
- The Merjax contract was read at `13d330c2` (PR 9421, not yet merged when read); if it changes before merge, the fixtures change with it. The code that implements it was not run here.
- Byte-identical retry idempotency and the 30 a minute bucket are read from Merjax's contract at `13d330c2`, not exercised here.
- Draft PRs: the route returns them with `draft: true`; whether they are eligible is decided in stage 2 (default proposed: skip drafts).
- A force-push that restores an old head produces a new event; the ledger key is the sha, so it is treated as the same head. Acceptable, recorded.
- A host `rescan_reason` that GateTest's own row does not confirm is skipped and logged (section 2.2); how often that happens is unknown until the dry run.

## 8. Alternatives rejected

- **Customer re-requests only (today).** The customer carries the cost of our defect, must know the fix shipped, and spends their per-person and per-repo allowance correcting our verdict. Rejected: we caused the stale verdict, we repair it.
- **Rescan every open PR on every deploy.** Wastes lane time on verdicts that were complete, makes a passing PR flip state for no reason, and costs an order of magnitude more (every open head, not the cut few). Rejected: a completed verdict is not wrong because the engine changed; engine changes that alter verdicts are a rule-standing matter (ADR-021), not this repair.
- **Charge rescans to the customer's re-request caps, or add per-person caps.** It would make the cap bind on our own defect and punish the people with the most cut scans, and a per-person cap cannot be keyed here because the rescan has no requesting person. Rejected: the bound is per head per version.
- **A timer that rescans on a schedule.** Not tied to the cause (a fix); it would rescan unchanged heads and miss a deploy gap. Rejected: the deploy is the trigger.
- **Merjax polls GateTest and requests the rescans.** Moves the eligibility rule, which depends on our verdict internals, into the host, and the host would need our engine version. Rejected: GateTest owns the decision, the host supplies the PR facts only.

## 9. Steps that need Craig's hands

None as designed. Turning the flag default to `on` is a normal PR after the dry run; it is not a Boss Rule item (no price, deploy of a new service, secret or third party).
