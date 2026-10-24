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
   case; `escalate` emails the support address once per case per 24 h and
   counts **done only on the provider's receipt** (`deliver()`'s
   `{ok, id}`). A refused send is recorded `failed`, never silently green.
4. **Records** — every verdict in `medic_board` (with `red_since`), every
   run in `medic_runs`, every action (done/failed/**skipped**) in
   `medic_actions`. With autopilot off the board still updates and every
   would-be action is recorded `skipped` — observing never stops.

## The cases (phase 1)

| Case | Red means |
|---|---|
| `platform:readiness` | `/api/health/deep` is down/degraded (its own failing list is the evidence) |
| `queue:drain` | the oldest queued scan has waited > 15 min |
| `worker:liveness` | queued work exists but nothing claimed a row recently (silent-cron class) |
| `medic:heartbeat` | the previous sweep is > 90 min old — the tick stopped carrying the medic |
| `escalation:path` | mail transport unconfigured: a red could page nobody, which is itself a red |
| `secrets:apply-chain` | the admin secrets panel is half-wired: master key unusable, `install-secrets.sh` never run, stored rows never rendered to `platform.env`, `platform.env` out of sync with the store, or a stored value missing from the running process once the restart is overdue (earned 2026-10-10 — the panel sat in exactly this state for ten days with nothing paging). A process older than an apply still inside the apply bound (every timed wait up to the verified proxy switch — the lock wait, the commit probes, the health poll and its overrun, the route checks, the proxy verify loop — each term read from `secrets-apply.sh`, `blue-green-restart.sh` and `switch-proxy.sh` by `tests/medic-secrets-apply-chain.test.js`, which also fails on a new wait the bound does not name) is `not_checked` "restart pending", so a self-healing window never spends the page |

## Reading and controlling it

- **Board:** `GET /api/medic/status` (admin token) — verdicts, evidence,
  `red_since`, last sweep, autopilot.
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

- **Phase 1 spends zero AI tokens.** Probes are reads; repairs are a
  re-probe and a receipted email.
- **No deploy actions, ever** — the deploy pipeline is not the medic's to
  touch (the Tallrig 2026-09-09 lesson, adopted as doctrine here).
- **No repairs that already exist elsewhere**: the queue self-reclaims
  (`reclaimStuck`), customer watches self-heal (`heal_history`). A medic
  action for those would be a second definition of one repair.
- **Phase 2** (tracked in docs/ROADMAP.md): fold the existing
  sentry-heal and AI CI fixer under medic budgets as the surgeon/fixer
  rungs (config caps, never literals; draft PRs through the gate, never
  merges), add bounded DB-repair actions as real reds demonstrate the
  missing rung, and give the board a dashboard page.
