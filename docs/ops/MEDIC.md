# The GateTest medic — platform self-test board + bounded repairs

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
   case; `surgeon` (phase 2 rung a, below) diagnoses observed production
   errors under the medic's budgets and proposes a draft PR; `escalate`
   emails the support address once per case per 24 h — with what the
   rungs before it did, so a diagnosis the surgeon could not turn into a PR
   reaches the human — and counts **done only on the provider's receipt**
   (`deliver()`'s `{ok, id}`). A refused send is recorded `failed`, never
   silently green.
4. **Records** — every verdict in `medic_board` (with `red_since`), every
   run in `medic_runs`, every action (done/failed/**skipped**) in
   `medic_actions`. With autopilot off the board still updates and every
   would-be action is recorded `skipped` — observing never stops.

## The cases

| Case | Red means |
|---|---|
| `platform:readiness` | `/api/health/deep` is down/degraded (its own failing list is the evidence) |
| `queue:drain` | the oldest queued scan has waited > 15 min |
| `worker:liveness` | queued work exists but nothing claimed a row recently (silent-cron class) |
| `medic:heartbeat` | the previous sweep is > 90 min old — the tick stopped carrying the medic |
| `escalation:path` | mail transport unconfigured: a red could page nobody, which is itself a red |
| `secrets:apply-chain` | the admin secrets panel is half-wired: master key unusable, `install-secrets.sh` never run, stored rows never rendered to `platform.env`, `platform.env` out of sync with the store, or a stored value missing from the running process once the restart is overdue (earned 2026-10-10 — the panel sat in exactly this state for ten days with nothing paging). A process older than an apply still inside the apply bound (every timed wait up to the verified proxy switch — the lock wait, the commit probes, the health poll and its overrun, the route checks, the proxy verify loop — each term read from `secrets-apply.sh`, `blue-green-restart.sh` and `switch-proxy.sh` by `tests/medic-secrets-apply-chain.test.js`, which also fails on a new wait the bound does not name) is `not_checked` "restart pending", so a self-healing window never spends the page |
| `errors:production` | the Sentry webhook (`/api/heal/sentry-webhook`) has observed production errors nobody has acted on yet — `heal_log` rows in status `observed` (`website/app/lib/heal/store.js`, the one definition of that table). Evidence: the count, the oldest observation, a capped sample (row id, file, error type, Sentry id). An unreadable `heal_log` is `not_checked`. Phase 2 rung (a), 2026-10-24 |

## The surgeon rung (phase 2, rung a part 1 — shipped 2026-10-24)

Until 2026-10-24 every Sentry alert made `/api/heal/sentry-webhook` spend
the platform's AI key synchronously and open a GitHub issue on
`crclabs-hq/GateTest`, whose main is FROZEN (production follows Gluecron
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
  fetch the file from the default branch on Gluecron, apply the patch
  **strictly** (`website/app/lib/heal/unified-diff.js`: exact context, one
  match, right path — no fuzz), push `medic/surgeon/<id>-<slug>`, and open
  a **draft** pull request (`proposed`, with `proposal_url`). The PR body
  carries the Sentry id, the diagnosis, the confidence, the evidence, the
  medic run id, and the sentence "Opened as a draft by the GateTest medic
  surgeon rung. It merges only through the normal gate and an independent
  review; the medic never merges."
- **When it cannot propose** (no git host auth, GitHub-only auth — GitHub
  main is frozen, so the surgeon writes to Gluecron only — file not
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
    default). `GATETEST_MEDIC_SURGEON_REPO` — `owner/repo` on Gluecron;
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
- **Not built yet:** the fixer rung (the AI CI fixer, case `ci:main-red`)
  is rung (a) part 2; rungs (b) and (c) are unchanged.

## Reading and controlling it

- **Board:** `GET /api/medic/status` (admin token) — verdicts, evidence,
  `red_since`, last sweep, and the two controls: `autopilot` (on by
  default) and `surgeon` (off by default).
- **Outside monitor (KI #119 rung d):** when box cron dies nothing inside
  can page, so `GET /api/medic/heartbeat` (public by design, no token)
  serves ONE fact — the last sweep's age, three-state: `fresh` (200),
  `stale` (503, the tick died — page), `not_checked` (503, no sweep ever
  recorded, or the DB unreadable: wiring, not the tick). The threshold is
  the same `HEARTBEAT_STALE_MINUTES` the inside case uses.
  `.gluecron/workflows/medic-heartbeat.yml` polls it at :13 and :43 from
  outside the box and goes red on anything but 200; its header lists the
  expected states and their owners, so a red run is never a mystery.
  Measured 2026-10-23T23:01Z, the monitor's first dispatch: HTTP 200
  `fresh`, age 24 min — production follows Gluecron main, so the medic sweep
  is live. A 404 from now on means a deploy regression — red by design.
  The public body never carries a DB error message; that goes to the server log.
- **Autopilot off:** `INSERT INTO medic_controls (key, value) VALUES
  ('autopilot', 'off') ON CONFLICT (key) DO UPDATE SET value = 'off'`.
  Anything but exactly `'off'` (including a missing row) means ON —
  automatic repairs are the Craig-chosen default.
- **Escalations** go to `SUPPORT_EMAIL` (site-url.js), subject
  `[medic] <case> is red — <reason>`.

## Boundaries (deliberate)

- **The only AI spend is the surgeon rung, and only under its budgets.**
  Probes are reads; `rerun-probe` and `escalate` spend nothing; the
  surgeon is off by default and disabled until its own daily cap is set.
- **No deploy actions, ever** — the deploy pipeline is not the medic's to
  touch (the Tallrig 2026-09-09 lesson, adopted as doctrine here). No
  merges either: the surgeon proposes a draft PR and stops.
- **No repairs that already exist elsewhere**: the queue self-reclaims
  (`reclaimStuck`), customer watches self-heal (`heal_history`). A medic
  action for those would be a second definition of one repair.
- **Phase 2** (tracked in docs/ROADMAP.md KI #119): rung (a) part 1, the
  surgeon, shipped 2026-10-24 (above); rung (a) part 2 folds the AI CI
  fixer under the same budgets as the fixer rung; (b) adds bounded
  DB-repair actions as real reds demonstrate the missing rung; (c) gives
  the board a dashboard page; (d), the outside heartbeat monitor, shipped
  in PR 6932.
