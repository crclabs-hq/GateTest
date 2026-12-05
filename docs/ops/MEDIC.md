# The GateTest medic — the whole-site board + bounded repairs

> Craig, 2026-10-04: "gatetest needs its own medic but please follow
> tallrig is doing … so we are not reinventing the wheel." Same day:
> "we don't want any cross contamination between platforms." So: this
> medic follows the Tallrig medic's ARCHITECTURE (board of cases,
> allowlisted repair registry, verify by re-running the case, escalation
> that counts only with a delivery receipt, controls as data) in
> GateTest-NATIVE code — nothing shared with, copied from, or
> credentialed against Tallrig. The jarvis-platform "site medic" that
> previously wrote `medic/…` branches to this repo is Tallrig's medic
> moonlighting; this module is its replacement on the platform side.

## What runs, and when

The sweep is carried by the watchdog tick (`/api/watches/tick`, box cron
~5 min) and self-gates to one run per ~30 minutes — **no new cron entry**
(KI #41: only the two ticks fire scheduled work). A sweep:

1. **Observes** — runs every case in `website/app/lib/medic/cases.js`,
   each three-state (`pass | fail | not_checked`) with evidence, each
   time-boxed (4 s) and crash-proof. Cases cover GateTest's OWN surfaces;
   customer targets stay with the watchdog.
2. **Decides** — a failing case gets only actions from the allowlist in
   `website/app/lib/medic/repair-registry.js`. Anything else escalates.
3. **Acts + verifies** — `rerun-probe` clears a flap by re-running the
   case; `surgeon` (phase 2 rung a part 1, below) diagnoses observed
   production errors under the medic's budgets and proposes a draft PR;
   `fixer` (rung a part 2, below) does the same for a red merge gate on
   main; `escalate`
   emails the support address once per case per 24 h — with what the
   rungs before it did, so a diagnosis the surgeon could not turn into a PR
   reaches the human — and counts **done only on the provider's receipt**
   (`deliver()`'s `{ok, id}`). A refused send is recorded `failed`, never
   silently green.
4. **Records** — every verdict in `medic_board` (with `red_since`), every
   run in `medic_runs`, every action (done/failed/**skipped**) in
   `medic_actions`. With autopilot off the board still updates and every
   would-be action is recorded `skipped` — observing never stops.

## The whole site (ADR-028 Stage 1a)

The board is generated from `website/app/data/site-inventory.json`, the
map of every page, API route and systemd unit, written by
`node scripts/ops/generate-site-inventory.js` from the tree and the
hand-written classes in `scripts/ops/site-inventory-overrides.json`
(`--check` is what `tests/site-inventory.test.js` runs). Each entry has one
probe class, and classification is default-deny: a route with no class fails
the test.

| Class | What the medic does |
|---|---|
| `page` | GET on the app's own loopback address; the expected status (public 200, gated 200 or a redirect or 401/403) and a rendered-document marker, so an error boundary is not a pass |
| `read` | GET a safe, unauthenticated read; expected status and, where named, a JSON key |
| `mount` | an uncredentialed request that must be REFUSED (401, 403, 405 or 400): proves the route is deployed and guarded. Every non-GET route, the two tick routes and every admin-guarded GET. Never sends a credential |
| `declared` | listed, never requested, with the reason: a GET that changes state or starts a flow (the ticks' work, OAuth sign-in and callbacks, the badge, checkout) or one not yet proven free of side effects. Reported as `not_checked: declared` |
| `unit` | systemd units and timers: `not_checked: no box reader` until the box executor (ADR-028 Stage 3) writes status |

Every tick runs one slice of the requested entries (a sixth of them, so the
whole inventory is covered about every 30 minutes), claimed with one atomic
write on a `medic_controls` row (`site-cursor`, `cursor:until:median:share:strikes:skip`),
8 at a time, loopback only through `guardedFetch`. Each verdict is a
`medic_board` row keyed `site:<entry id>`. `/api/medic/status` `site` reads:
per kind, total, ok, failing, not checked, the not-checked reasons, and the
last slice.

- **Time bound.** A slice stops launching probes at
  `min(start + 4 s, sweepStart + 6 s cap - 500 ms - 2.5 s)` (after the deep-health
  check), so it ends 500 ms inside the tick's medic cap whatever the cases cost
  and however many probes hang (the arithmetic is in `site-probes.js`, asserted
  in `tests/medic-site-probes.test.js`). With no time left it probes nothing and says so.
- **Only in production.** The sweep is `not_checked: not production` unless
  `NODE_ENV` is `production`: a dev process authorizes the tick routes without
  a credential, so a mount probe there would run them.
- **Back-off.** A slice is skipped, and `site.lastSlice` says why, while the
  oldest queued scan is older than the queue-stuck limit or deep health reports
  `db` not ok. Those two are re-read every tick and clear the tick after the
  signal clears. A third reason is the box's own last measurement: the previous
  slice's median probe time over 1 s (a timed-out probe counts as its timeout)
  or at least half of its probes timing out. That measurement does not stick:
  after it, the next eligible tick runs a **canary** (3 probes, one at a time,
  inside the same time bound) and the canary's result replaces the stored
  measurement. Healthy, and the next tick is a full slice; still slow, and the
  next canary waits 1, 2, 4 and then 6 ticks (about 30 minutes), so a
  permanently slow box costs at most 3 cheap requests per interval. Skipped
  ticks make no request. The board text reads
  `backing off, <reason>; next canary in N ticks`. A back-off records no probes
  and leaves the stored measurement as it found it.
- **Console pages.** `/admin/overview` and `/admin/system` expect 404 while
  `GATETEST_CONSOLE` is not exactly `1` and the gated redirect once it is.
- **Not requested.** `/fixes` is declared: its render fetches the public host,
  so a probe would leave the box until the page reads its own API in process.

## The cases

| Case | Red means |
|---|---|
| `platform:readiness` | a required deep-health check (db, queue, ai) is not ok, judged by `computePlatformHealth`, the function behind `healthy` on `/api/platform-status` (its failing list is the evidence). An `ai: unknown` reading (no AI call in the window) is `not_checked`, never red and never green; it was red on every quiet day until ADR-028 Stage 1a | A `not-checked` overall verdict (an idle site whose AI provider could not be asked) is `not_checked`, not red.
| `queue:drain` | the oldest queued scan has waited > 15 min |
| `worker:liveness` | queued work exists but nothing claimed a row recently (silent-cron class) |
| `medic:heartbeat` | the previous sweep is > 90 min old — the tick stopped carrying the medic |
| `escalation:path` | mail transport unconfigured: a red could page nobody, which is itself a red |
| `secrets:apply-chain` | the admin secrets panel is half-wired: master key unusable, `install-secrets.sh` never run, stored rows never rendered to `platform.env`, `platform.env` out of sync with the store, or a stored value missing from the running process once the restart is overdue (earned 2026-10-10 — the panel sat in exactly this state for ten days with nothing paging). A process older than an apply still inside the apply bound (every timed wait until the old process leaves service — the pull-deploy lock wait and the web unit's `TimeoutStopSec`, each term read from `secrets-apply.sh`, `blue-green-restart.sh` and `infra/systemd/gatetest-web.service` by `tests/medic-secrets-apply-chain.test.js`, which also fails on a new wait the bound does not name) is `not_checked` "restart pending", so a self-healing window never spends the page |
| `errors:production` | the Sentry webhook (`/api/heal/sentry-webhook`) has observed production errors nobody has acted on yet — `heal_log` rows of kind `sentry` in status `observed` (`website/app/lib/heal/store.js`, the one definition of that table). Evidence: the count, the oldest observation, a capped sample (row id, file, error type, Sentry id). An unreadable `heal_log` is `not_checked`. Phase 2 rung (a) part 1, 2026-10-24 |
| `ci:main-red` | the latest COMPLETED run of the merge gate (`.gluecron/workflows/ci.yml`, the workflow `scripts/ops/required-checks.js` names) on `main` concluded `failure`, read from Gluecron's per-workflow runs listing through the git-host client (`listWorkflowRuns`; `GATETEST_MEDIC_SURGEON_REPO` names the repo). Evidence: run id, run number, sha, started/finished, event, conclusion. `pass` only on `success`. `not_checked` when no auth or GitHub-only auth (GitHub main is frozen), when the runs API errors, when no completed run on main is listed, and when the latest completed run ended `cancelled` / `skipped` / `runner_restarted` / `timeout` — it did not judge the code. The probe reads no logs and spends nothing. Phase 2 rung (a) part 2, 2026-10-24 |

## The surgeon rung (phase 2, rung a part 1 — shipped 2026-10-24)

Until 2026-10-24 every Sentry alert made `/api/heal/sentry-webhook` spend
the platform's AI key synchronously and open a GitHub issue on
`crclabs-hq/GateTest`, whose main is FROZEN (production follows Merjax (formerly Gluecron)
main) — the issue reached nobody, and the response said `healed: true`.
KI #119 (a) folds that spend under the medic's decision loop:

- **The webhook is an intake, not an actor.** It verifies the signature
  (fail closed), extracts the target and writes ONE `heal_log` row in
  status `observed`, idempotent on the Sentry issue id. It spends nothing
  and opens nothing; it answers `{ ok, observed: true, healLogId }`.
- **Latency, honestly:** the diagnosis happens at the next medic sweep,
  up to `SWEEP_MIN_INTERVAL_MINUTES` after the alert plus the tick's own
  cadence — not in under a minute, and not synchronously. The old "error
  → fix in < 60s" wording is gone because it was never true in a way a
  human could use.
- **What the surgeon does per observed row** (oldest first, at most the
  per-sweep cap): diagnose with the shared module
  (`website/app/lib/heal/diagnose.js`, `CHEAP_MODEL` through
  engine-models, `anthropic-config` for URL/version), book the spend in
  the usage ledger under route `medic:surgeon` (`recordServerSpend`),
  write diagnosis / patch / confidence to the row (`diagnosed`), then
  fetch the file from the default branch on Merjax, apply the patch
  **strictly** (`website/app/lib/heal/unified-diff.js`: exact context, one
  match, right path — no fuzz), push `medic/surgeon/<id>-<slug>`, and open
  a **draft** pull request (`proposed`, with `proposal_url`). The PR body
  carries the Sentry id, the diagnosis, the confidence, the evidence, the
  medic run id, and the sentence "Opened as a draft by the GateTest medic
  surgeon rung. It merges only through the normal gate and an independent
  review; the medic never merges."
- **When it cannot propose** (no git host auth, GitHub-only auth — GitHub
  main is frozen, so the surgeon writes to Merjax only — file not
  readable, patch does not apply, API refused): the row is `failed` with
  the exact reason, the diagnosis stays on it, and `escalate` runs with
  that diagnosis in the email. A failed row is a human's now; the board
  clears at the next sweep because nothing is left `observed`, and the
  row keeps `failed` + `failure_reason` in `heal_log`.
- **Budgets — config, never literals** (`website/app/lib/medic/budget.js`,
  checked in this order before every row; the first refusal is the
  action's recorded `skipped` reason):
  1. `medic_controls` key `surgeon` must be exactly `'on'` — **default
     OFF**. An AI-spending rung that opens PRs starts disarmed. Arm it:
     `INSERT INTO medic_controls (key, value) VALUES ('surgeon', 'on') ON
     CONFLICT (key) DO UPDATE SET value = 'on'`. Off, the board shows
     `surgeon: skipped — surgeon off` and `escalate` pages a human.
  2. `checkServerSpend` — the platform-wide Meter 3 ceiling
     (`GATETEST_DAILY_API_BUDGET_USD`); refused as `platform ceiling:
     <guard reason>`.
  3. `GATETEST_MEDIC_DAILY_AI_BUDGET_USD` — the medic's OWN daily cap,
     measured against today's `medic:`-prefixed rows in the SAME
     `usage_events` ledger (`summarizeUsage` with `suitePrefix`; no second
     ledger). Unset → `medic AI budget not configured` (the medic never
     spends without an explicit cap); not a positive number → `medic AI
     budget misconfigured`; reached → `medic daily cap`, including
     mid-sweep for the remaining rows.
  - `GATETEST_MEDIC_SURGEON_MAX_PER_SWEEP` — rows per sweep; unset uses
    `DEFAULT_SURGEON_MAX_PER_SWEEP` in budget.js (the one documented
    default). `GATETEST_MEDIC_SURGEON_REPO` — `owner/repo` on Merjax;
    unset uses the code of record.
- **Unbookable spend stops the rung** (review D1 of PR 6956): a model
  call the usage ledger refuses to book (`recordServerSpend` →
  `recorded: false`) is spend the daily cap can no longer see. The row
  whose tokens are already spent is finished honestly; every remaining row
  is skipped `medic ledger unavailable`; the action is `failed` with
  `ledgerWriteFailed: true`, so a human is paged. A model answer without a
  `usage` block is still booked as one call with zero tokens. Residual:
  while the usage ledger refuses writes, the rung spends at most one
  diagnosis per sweep and pages once per 24 h, then stops. A `heal_log`
  write that throws mid-row follows the same rule: the row is recorded
  `failed` (`heal store write failed: …`, best effort), the remaining rows
  are skipped `heal store unavailable`, and the action is `failed` with
  `storeWriteFailed: true`.
- **Path mapping and safety** (reviews H1 and note 5; one definition,
  `website/app/lib/heal/repo-path.js`, used by the webhook when it stores
  the row and by the surgeon when it fetches the file): a Next.js server
  frame `webpack-internal:///(<layer>)/./app/x` maps to `website/app/x`;
  a box-absolute `/…/website/app/x` takes the suffix after the LAST
  `/website/`; a relative `app/x` becomes `website/app/x`. The result must
  start with `website/` or `src/`, carry no `..` segment and no ASCII
  control character (NUL … US, DEL — NUL, LF, CR, TAB all refuse) —
  anything else (`../x`, `/etc/passwd`, `C:\x`, `file://`, `lib/x`) is
  refused up front as `file path not safe: …`, stored on the row as
  `target_json.fileRefused` with `file_path` empty, and the reason never
  echoes the raw path. The same mapping runs on EVERY stored frame
  filename (a refused frame loses its filename, keeping function / lineno
  / colno / context_line) and on the culprit's file half (refused, only
  the function half is kept), so neither heal_log, the PR body, the
  escalation email nor the model prompt ever carries a raw box path.
  **Denylist** (one list, `DENYLIST` in repo-path.js, a reason per entry,
  refused as `file path not allowed: <reason>`): `website/node_modules/`,
  `website/.next/`, any `.git/` or `.gluecron/` segment, any `.env*` file,
  `package.json` / `package-lock.json` anywhere, and
  `src/core/gluecron-bridge.js` + `website/app/lib/gluecron-client.ts` —
  the surgeon never proposes edits to the code that opens its own PRs.
  **Patch shape** (review H2):
  the applier refuses a hunk with no context lines (a blind insertion is
  not a verified patch) and any `+++ /dev/null` (edits only, never a
  deletion). Stored frames are whitelisted to filename / function /
  lineno / colno / context_line (never a raw Sentry frame, which can carry
  `vars`).
- **Decision table:** `errors:production` → `['surgeon', 'escalate']`.
  Escalate runs only when the surgeon did not reach `done` for every row
  it was allowed to take. With more observed rows than the per-sweep cap
  the surgeon is `done` and *settled*: the remaining red is its own next
  sweep, not a page.
- **Invariants, pinned at source level by `tests/medic-surgeon.test.js`:**
  nothing under `website/app/lib/medic/` or `website/app/lib/heal/`
  references a merge endpoint or function, a deploy script, `pull-deploy`,
  `systemctl` or ssh; the surgeon's `openPullRequest` carries
  `draft: true`; the model is `CHEAP_MODEL`; `budget.js` holds no USD
  literal.
- **Autopilot off** still wins: every action, the surgeon included, is
  recorded `skipped: autopilot off` and the board updates.
- **Rungs (b) and (c)** are unchanged; the fixer rung is next.

## The fixer rung (phase 2, rung a part 2 — merged 2026-10-24, PR 6965)

The AI CI fixer, folded under the same decision loop. The GitHub-era
`scripts/ai-ci-fixer.js` is a CLI step for customer repositories and is
untouched; this rung treats GateTest's OWN merge gate on `main` being red
(case `ci:main-red`), on Merjax, as the surgeon treats a production
error — same gates, same ledger, same proposer, same stop rules, its own
control.

- **What it does for the ONE run the probe named** (`website/app/lib/
  medic/fixer.js`): record the run in `heal_log` (kind `ci`, `source_id` =
  the Merjax run id — idempotent, below), read the run's logs from
  Merjax (`fetchWorkflowRunLogs`, JSON: `failedSteps`, per-job steps,
  log text), keep the failed jobs' ANSI-stripped tail of at most
  `LOG_TAIL_MAX_CHARS` (`website/app/lib/heal/ci-log.js`, 12 000
  characters from the END — the failure is at the end, the start is
  install noise), try to read — reads only, zero spend — the first file
  the log names that the one path mapping accepts (at most
  `FILE_CANDIDATES_MAX`), diagnose with the shared model path
  (`website/app/lib/heal/diagnose.js` `diagnoseCiFailure`: `CHEAP_MODEL`
  through engine-models, the log wrapped as untrusted data through
  `prompt-injection-guard`, the same `askModel` the surgeon's prompt goes
  through — one `x-api-key` site), book the spend under route
  `medic:fixer` (`recordServerSpend`, the one ledger), write diagnosis /
  patch / confidence / file to the row (`diagnosed`), map the `FILE:` the
  diagnosis names through `repo-path.js` (the same denylist: the fixer can
  never patch `.gluecron/workflows/*`, a package manifest, an `.env*`, or
  the client that opens its own PRs — and never `tests/` or `lib/`, which
  are outside `website/` and `src/`), apply the patch **strictly**
  (`unified-diff.js`: no fuzz, edits only), push
  `medic/fixer/<runNumber>-<slug>` and open a **draft** pull request
  titled `medic(fixer): <failed step> red on main (run <n>)` → `proposed`.
  The PR body carries the run id, number and sha, the failed steps, the
  diagnosis, the confidence, the probe's evidence, the medic run id, and
  "Opened as a draft by the GateTest medic fixer rung. It merges only
  through the normal gate and an independent review; the medic never
  merges." The log tail itself is not reproduced in heal_log or the PR.
- **When it cannot propose** (no git host auth or GitHub-only auth, logs
  not readable as JSON — nothing is spent then —, the diagnosis names no
  file or a refused path, the file not readable, the patch does not apply,
  the API refused): the row is `failed` with the exact reason, the
  diagnosis stays on it, and `escalate` pages with it. **One failure is
  re-treatable** (review of PR 6965, H3): a row whose `failure_reason`
  starts with `run logs not readable` (the one constant
  `REASON_LOGS_UNREADABLE` in fixer.js) read nothing and spent nothing —
  a transient 404, or a logs shape the reader did not know — so the next
  sweep treats the SAME row again (`retreated: true` in the action detail;
  `failure_reason` is cleared when it is then proposed). Every other
  `failed`, `diagnosed` or `proposed` row is final for that run id. The
  cost of a run that stays unreadable (review of PR 6967, note 5): one
  zero-spend log fetch per sweep and one page per 24 h, bounded per sweep
  and **unbounded in time** — until a new run of the gate on main
  replaces it as the latest completed run. A host failure before the
  logs read (`base branch sha threw …`) is zero-spend too but final, by
  the same prefix rule; a recorded residual.
- **Redaction** (review of PR 6965, H1 / N4): the log tail and the failed
  step names go through `redactSecrets` — `src/modules/secrets.js`, the
  secrets scanner's own pattern table, one definition — BEFORE the model
  sees them, and the `DIAGNOSIS:` text the model returns is redacted again
  in `diagnose.js` (one site, for the surgeon's prompt too). The whole
  log is redacted and only then cut to the tail cap, so a credential
  straddling the cut cannot lose its prefix and leak its tail. A
  credential of a shape in the scanner's pattern table
  (`buildSecretPatterns` in `src/modules/secrets.js`: API keys, GitHub
  PATs, AWS access keys, Slack tokens, the `-----BEGIN … PRIVATE KEY-----`
  header line, …) therefore reaches neither the prompt, heal_log, the PR
  title or body, the commit message, the branch slug, the action detail
  nor the escalation email; a clean log is byte-identical. **NOT covered**
  (measured by the review of PR 6967, note 2): a PEM **body** — the
  Private Key rule matches the header line only, by the scanner's design —
  and a JWT reach the prompt, the diagnosis, the PR body, the action
  detail and the email verbatim; the runner's own masking of registered
  secrets (`***`) stays the first line, and widening the pattern table is
  engine precision work with its own corpus measurement, not a medic
  change. The step name behind the title, the commit message and the slug
  is one helper, `stepLabel` (job prefix off, ANSI and control characters
  out, redacted, one line, at most `STEP_LABEL_MAX_CHARS`). Not redacted:
  the patch itself — it is the diff a reviewer reads, and the strict
  applier only lets it change the one file.
- **Budgets — the surgeon's, with its own switch** (`budget.js`
  `aiRungGate(deps, { control: 'fixer' })`, in this order, the control
  read BEFORE any ledger read):
  1. `medic_controls` key `fixer` must be exactly `'on'` — **default
     OFF**, its own row: arming the surgeon does not arm the fixer. Arm
     it: `INSERT INTO medic_controls (key, value) VALUES ('fixer', 'on')
     ON CONFLICT (key) DO UPDATE SET value = 'on'`. Off, the board shows
     `fixer: skipped — fixer off`, no row is written, and `escalate`
     pages a human. (`AI_RUNG_CONTROLS` in `lib/medic/store.js` is the one
     list of these switches; `REASON_CONTROL_OFF(control)` the one reason.)
  2. `checkServerSpend` — the Meter 3 ceiling, as for the surgeon.
  3. `GATETEST_MEDIC_DAILY_AI_BUDGET_USD` — the SAME medic daily cap,
     measured against today's `medic:`-prefixed rows: surgeon spend and
     fixer spend share it (one ledger, one cap).
  - **Per-sweep cap: exactly one run** (`FIXER_MAX_PER_SWEEP = 1`, a
    constant, not an env — there is one latest completed run of the gate,
    and a sweep never drains a backlog of ci rows). The repo is
    `GATETEST_MEDIC_SURGEON_REPO` (`budget.medicRepo`, the surgeon's
    function under a neutral name; the env name predates the fixer).
- **Idempotence and the record — one table, two kinds.** `heal_log` gained
  `kind` (`'sentry'` for every row before this rung, `'ci'` for the
  fixer's) and `source_id` (the dedupe key: the Sentry issue id for kind
  `sentry`, backfilled from `sentry_id`; the Merjax run id for kind
  `ci`). The one insert (`observe`) is idempotent on `(kind, source_id)`;
  every work-list read (`listObserved`, `observedSummary`) names a kind,
  so the surgeon never takes a ci row and the fixer never takes a sentry
  row, and `errors:production` counts sentry rows only. The same red run
  on the next sweep is `skipped — run <n> already treated: proposed`
  (with the proposal URL) or `… failed (<reason>)`, nothing is spent
  again, and `escalate` pages (once per 24 h) with that URL — a red main
  with a draft PR waiting is a human's to review. A NEW failing run (a
  new id) gets its own row and its own proposal. **The unique index**
  (review of PR 6965, H2): `ensureHealLogTable` measures the duplicate
  `(kind, source_id)` keys among the rows every sweep and creates
  `idx_heal_log_kind_source_unique` (partial, `source_id IS NOT NULL`)
  only when there are none — the legacy Sentry rows were deduped by
  application code, so a duplicate pair may exist in production, and an
  index over one would throw. While duplicates exist the index is skipped
  with the count (`uniqueIndex: skipped: N duplicate …` — the answer rides
  on the sweep summary as `healLog`, which the watchdog tick's JSON
  response carries, so the decision is observable without a database
  session); a refusal from the database is reported, never thrown; and once
  the index exists a second sweep racing past the `NOT EXISTS` reads the
  unique violation as "the row exists" (`observe` swallows exactly
  `23505`, nothing else). NOT CHECKED against production: whether the
  legacy rows carry duplicates — the first sweep after deploy answers it
  in `medic.healLog` of the tick's response.
- **Stop rules** — the surgeon's, through the shared module
  (`website/app/lib/medic/propose.js`: `resolveHost`, `readSource`,
  `bookDiagnosis`, `proposeDraftPr`, `recordStoreFailure` — one definition
  each, the only place in `lib/medic` a PR is opened, always `draft:
  true`): an unbookable model call → the row is finished honestly, the
  action is `failed` with `ledgerWriteFailed: true`; a `heal_log` write
  that throws → the row is recorded `failed` (best effort), the action is
  `failed` with `storeWriteFailed: true`. A human is paged either way.
- **Decision table:** `ci:main-red` → `['fixer', 'escalate']`. Escalate
  runs only when the fixer did not reach `done`. A proposal is `done` and
  *settled* without a re-probe: main stays red until the PR merges through
  the gate, and the board says so.
- **What it never does:** merge, approve, deploy, dispatch or re-run a
  workflow, cancel a run, push to `main`. Pinned at source level by
  `tests/medic-fixer.test.js` (no dispatch / cancel / rerun / `refs/heads/
  main` reference in the fixer, the proposer, the case or the CI readers;
  the two new client functions `listWorkflowRuns` and
  `fetchWorkflowRunLogs` are `GET`-only and Merjax-only, the token in
  the `Authorization` header never a URL) and by the merge-call walk in
  `tests/medic-surgeon.test.js`, which covers every file under
  `lib/medic` and `lib/heal`.
- **Wire shapes, read at one boundary** (`website/app/lib/heal/ci-run.js`):
  the REST listing is documented snake_case
  (`workflow_runs[].head_sha`, `run_number`) and the MCP mirror of the same
  endpoint is camelCase (`runs[].commitSha`, `runNumber`, `ref`); the
  reader accepts both and answers `null` / `ok: false` for anything else,
  never an empty pass. NOT CHECKED against the live API from the build
  session (no Merjax token on the build box): the exact field names the
  REST listing and `/actions/runs/:id/logs` return — the proof-after-deploy
  steps below measure them.
- **Proof after deploy** (the ledger's `build-medic-phase2` nextAction):
  (1) `GET /api/medic/status` shows `ci:main-red` and the `fixer` control;
  with main green the case reads `pass — merge gate green on main: run
  <n>`, which proves the listing shape; (2) with the control off and main
  red, the next sweep records `fixer: skipped — fixer off` and an
  escalation with the run in the evidence; (3) armed, with the daily cap
  set, one sweep on a red main → a `heal_log` row of kind `ci` with the run
  id as `source_id`, status `proposed` with `proposal_url`, a draft PR
  titled `medic(fixer): …` on `medic/fixer/<n>-<slug>`, a `usage_events`
  row with suite `medic:fixer`, NO merge; a row `failed: run logs not
  readable: …` instead means the logs endpoint's shape differs from the
  mirror's — fix the reader, nothing was spent.

## Reading and controlling it

- **Board:** `GET /api/medic/status` (admin token) — verdicts, evidence,
  `red_since`, last sweep, and the three controls: `autopilot` (on by
  default), `surgeon` and `fixer` (each off by default).
- **Outside monitor (KI #119 rung d):** when box cron dies nothing inside
  can page, so `GET /api/medic/heartbeat` (public by design, no token)
  serves ONE fact — the last sweep's age, three-state: `fresh` (200),
  `stale` (503, the tick died — page), `not_checked` (503, no sweep ever
  recorded, or the DB unreadable: wiring, not the tick). The threshold is
  the same `HEARTBEAT_STALE_MINUTES` the inside case uses.
  The Medic step of `.gluecron/workflows/estate-probe.yml` (it was
  `medic-heartbeat.yml` until 2026-10-26) polls it at :11 and :41 from
  outside the box and goes red on anything but 200; its header lists the
  expected states and their owners, so a red run is never a mystery.
  Measured 2026-10-23T23:01Z, the monitor's first dispatch: HTTP 200
  `fresh`, age 24 min — production follows Merjax main, so the medic sweep
  is live. A 404 from now on means a deploy regression — red by design.
  The public body never carries a DB error message; that goes to the server log.
- **Autopilot off:** `INSERT INTO medic_controls (key, value) VALUES
  ('autopilot', 'off') ON CONFLICT (key) DO UPDATE SET value = 'off'`.
  Anything but exactly `'off'` (including a missing row) means ON —
  automatic repairs are the Craig-chosen default.
- **Escalations** go to `SUPPORT_EMAIL` (site-url.js), subject
  `[medic] <case> is red — <reason>`.

## Boundaries (deliberate)

- **The only AI spend is the surgeon and fixer rungs, and only under the
  medic's budgets.** Probes are reads; `rerun-probe` and `escalate` spend
  nothing; both rungs are off by default and disabled until the one daily
  cap is set.
- **No deploy actions, ever** — the deploy pipeline is not the medic's to
  touch (the Tallrig 2026-09-09 lesson, adopted as doctrine here). No
  merges either: each rung proposes a draft PR and stops. No workflow
  dispatch, re-run or cancel: the fixer reads runs, it never starts one.
- **The medic writes only to `medic/…` branches.** `propose.js` refuses any
  other branch name and any write whose target is the default branch; the
  token's scope is not the control (`tests/medic-branch-guard.test.js`).
  Site probes are GETs to the app's own loopback address, never a write.
- **No repairs that already exist elsewhere**: the queue self-reclaims
  (`reclaimStuck`), customer watches self-heal (`heal_history`). A medic
  action for those would be a second definition of one repair.
- **Phase 2** (tracked in docs/ROADMAP.md KI #119): rung (a) part 1, the
  surgeon, and part 2, the fixer, both shipped 2026-10-24 (above); (b)
  adds bounded DB-repair actions as real reds demonstrate the missing
  rung; (c) gives the board a dashboard page; (d), the outside heartbeat
  monitor, shipped in PR 6932.
