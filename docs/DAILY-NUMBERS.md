# Daily numbers — measured, never remembered (Engineering Standard rule 7)

Newest first. Each entry: merged vs deployed-and-proven (with the proof),
open not-deployed items with owners, red board cases with owners, the one
biggest risk and its next action. Sent to the merge steward the same day.

## 2026-10-11 (final — supersedes the morning tally below in this entry)

- **Merged: 17. Deployed: rolling** (the box pull-deploys GitHub main
  continuously; probed 22:30Z serving `11003915`, builtAt 22:29:15Z — every
  merge through #1012 live; #1013/#999/#1014 landed 23:01–23:21Z and deploy
  on the next tick). **Every merge under the contract**: a measured Gluecron
  `ci.yml` GREEN on the exact head + an independent adversarial review,
  both recorded on the PR. The 8-PR pre-migration backlog is fully drained;
  **zero open PRs at day end besides this entry's own docs PR (#1016)** (main `df6503b8`, Gluecron main synced
  `24570bcf`).
  - Morning (recorded below in the original tally): #994 gate, #1005
    FP-rate, #1006 truth fixes, #1000 deploy+bots to Gluecron.
  - Afternoon/evening: #1007 docs, #1008 empire-smoke cadence, #996, #988,
    #993 tallrig status flip, #992 onboarding matrix, #998 sales-pause
    single gate, #1001 admin primitives, #997 one-baseline vocabulary,
    #1012 browser-tooling-neutral copy + permanent ratchet (Craig-authorized
    live), #999 sign-in-keeps-the-scan, #1013 flake fix (closes #1011),
    #1014 ENGINEERING_STANDARD §8 + the handoff ledger (Craig's
    account-handover directive; `docs/handoff/LEDGER.json` is now the
    session-start register).
- **The gate's four real catches** (defects authors AND independent
  reviewers missed — measured, each closed against one defendant):
  site-shell nav landmark on #997; the loadTs `.ts` import on #999 (1 of
  699 test files, outside every targeted set); the authBypass false
  positive on #999's capability-token claim route (defendant: the rule —
  gap filed as #1015 with a control-pair spec); the time-to-verdict
  ordering flake (measured in run `30c3d912`, fixed and closed as
  #1011/#1013, re-verified under 2× CPU oversubscription).
- **Estate finding (corrected 00:07Z by the Gluecron session's
  measurement):** the empire-smoke schedule NEVER stopped — it fired every
  30 minutes all evening (16:05 … 23:31Z), every run red on the probed
  tallrig estate (the known ufw expected-red). The earlier "zero runs
  since 16:05Z" reading — made twice, independently — was a measurement
  artifact: the runs listing is ordered by per-workflow runNumber, not by
  time (re-measured 2026-10-23 by an independent reviewer: offset and page
  both work), so the 5-minute cron-ticks crowds the 30-minute empire-smoke
  off page 1. The earlier "offset ignored" wording here was wrong. The
  real finding is the listing ORDER (reported to Gluecron) plus the case
  for their schedule-health alerting; the ufw ruling remains Craig's.
- **Gluecron build-out** (from GateTest's 13-item requirements list,
  code-verified by their session first): drafts up same-day — #6341 auto
  commit statuses, #6342 env fix + RUNNER.md, #6346 runner-reachable
  origin, #6349 cancel-in-progress. When #6341 deploys, GateTest builds
  the GitHub branch-protection bridge (merge contract becomes
  platform-enforced).
- **Open not-proven items (owners unchanged, all in the handoff ledger):**
  FP-rate live probe + #1003 board row (admin token — Craig); CRON_SECRET
  (Craig); box origin flip (Craig); npm release path decision (Craig —
  GitHub OIDC is dead under the billing outage, token-on-Gluecron is the
  alternative); tallrig-01 ufw ruling (Craig).
- **Biggest risk (as written that day; superseded):** the box deployed
  from GitHub main until the origin flip — done: production follows
  Gluecron main (measured 2026-10-23). The "schedule registrations can die
  silently" secondary was not measured true: empire-smoke never stopped;
  the listing's runNumber order hid it (ledger
  watch-runs-listing-pagination). Their health-alerting item stays useful.

### Original morning tally (kept as the dated record)

- **Merged: 4. Deployed: 4** (production probed serving `0398b32b`,
  builtAt 07:23:57Z — every one of today's merges live). **Feature-proven:
  2** (#994 by its own gate runs, #1006 by its merged text); #1005 awaits
  the live FP probe (admin token) and #1000's Gluecron deploy path runs
  only after the box flip — both open items below.
  All four under the NEW merge contract — a measured Gluecron `ci.yml` GREEN
  on the exact head + an independent review recorded on the PR:
  - #994 Gluecron merge gate — gate run `0b2455cc` on `bf0e2bef`; review
    CHANGES NEEDED → APPROVE (+2 measured runner-reality fixes).
  - #1005 rolling FP rate — gate run `8705ee89` on `799234aa`; review
    CHANGES NEEDED → APPROVE. **Deployed and probed**: production served
    `db877221` at 07:20Z (`/api/platform-status`, builtAt 07:03:56Z). The
    LIVE FP-rate measurement needs the admin token — owner: Craig/admin,
    open until recorded.
  - #1006 the #1004 truth fixes — gate run `c5a3568f` on `991d409c`;
    verification review + one introduced defect caught and fixed. Deployed
    in the same build.
  - #1000 deploy source + bots to Gluecron — gate run `7bc12606` on
    `775cbf97`; review CHANGES NEEDED → 5 fixes → APPROVE (53/53 deploy
    tests re-verified). Merged `0398b32b`; deployed (builtAt 07:23:57Z).
    Post-merge verification of the two stale schedule registrations DONE
    (07:22Z fire): `workflow_missing` gone from both; cron-ticks now fails
    deliberately on the unset Gluecron CRON_SECRET (owner: Craig).
- **Context:** Craig (live in the GateTest session; recorded on PR #994's
  merge comment) directed GateTest ops off GitHub onto
  Gluecron; GitHub App/Marketplace stays as customer distribution. The
  GitHub Actions billing outage thereby stopped mattering — no GitHub
  minute was spent on any of today's merges.
- **Open not-proven items:** FP-rate live probe (admin token — Craig);
  box origin flip to Gluecron (PULL-DEPLOY.md runbook — Craig's hands);
  CRON_SECRET into Gluecron's secrets for the ported cron-ticks bot
  (Craig; production unaffected, box timers fire the real ticks);
  GateTest secrets box half (Craig, carried over); #1003 board-row proof
  (admin token, carried over).
- **Biggest risk:** the box still deploys from GitHub main until Craig's
  origin flip — a GitHub repo outage would stall deploys even though the
  gate no longer needs GitHub. Mitigation: mains are content-synced after
  every merge, so the flip can happen any time.

## 2026-10-10

- **Merged: 3. Deployed: 3. Proven: 1.** *(Corrected from "deployed and
  proven: 2" after independent review — by the standard's rule-1
  definition, a 401 on the status route proves #1002's route deployed and
  admin-gated, but proves nothing about #1003's board case having run.)*
  - #1002 medic phase 1 — production serves `98b52019` (builtAt
    2026-10-10T06:58Z, `/api/platform-status`); proof:
    `GET /api/medic/status` answers 401 live (route deployed + admin-gated),
    probed 07:30Z. **Proven.**
  - #1003 `secrets:apply-chain` board case — in the same deployed build,
    route-level only. Board-row proof (a sweep having RUN) needs the admin
    token: `curl -H "x-admin-token: …" https://gatetest.io/api/medic/status`
    — owner: Craig or any session with admin env. **Deployed, NOT proven.**
  - #1004 engineering-standard adoption (docs-only) — merged 08:19:50Z by
    auto-merge DURING the crclabs-hq Actions billing outage, with no
    measurable CI and no pre-merge review; full honest record is a comment
    on the PR. Local full suite PASSED (692 files) on the exact head;
    retroactive independent review returned FOLLOW-UP NEEDED, fixed by this
    PR. **Deployed (docs), process defect recorded.**
- **Open NOT-deployed / not-proven items:**
  - Secrets panel box half — `install-secrets.sh` + master key never run on
    the box; owner: Craig (2-minute runbook step); the new
    `secrets:apply-chain` case pages on it once a sweep runs.
  - Medic sweep execution proof (above) — owner: Craig/admin-token holder.
- **Red board cases:** not yet readable from a session (admin token);
  expected red on first sweep: `secrets:apply-chain` (by design, until the
  box half is done). Owner: Craig.
- **Biggest risk (morning):** this repo's own PRs (including #1002/#1003)
  did not yet carry the rule-2 five-section evidence contract — "Red first"
  and "Proof after deploy" were implicit, not stated. Closed the same day:
  #1005 and #1006 both carry the full contract with pre-merge independent
  reviews recorded on the PR.

### Evening tally (measured ~14:00Z)

- **Open, complete, CI-blocked: #1005** (rolling per-repo false-positive
  rate — mandate priority 2; independent review CHANGES NEEDED → fixes →
  re-review **APPROVE** on `3050b202`; full sweep green twice, 693 files)
  and **#1006** (the #1004 truth fixes; verification review confirmed all
  fixed + caught one defect the fixes introduced, closed in `994222df`).
- **Biggest risk (evening): the crclabs-hq Actions billing outage** — every
  job refuses to start ("recent account payments have failed or your
  spending limit needs to be increased"), measured at 06:58Z, 08:43Z,
  09:55Z, 12:01Z and 14:01Z (rerun attempts 2–4, each a zero-step failure
  in seconds). NO measurable CI exists, so GateTest merges are halted;
  auto-merge is disarmed on every open PR after #1004 merged under the
  outage. Owner: Craig (GitHub → org Settings → Billing & plans); first
  item on the steward's consolidated list.
- **Production:** serves `153f2db3` (healthy, pull-deploy "up-to-date"
  through 13:58Z) — the box-side pull deploy is unaffected by the Actions
  outage.
