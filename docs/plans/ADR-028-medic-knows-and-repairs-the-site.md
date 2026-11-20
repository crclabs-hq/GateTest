# ADR-028: The medic knows the whole site and repairs it

**Status:** PROPOSED, 2026-11-21. Design only: the PR that adds this file changes no code, test, rule or owner document. Writing it needs no authorization. Stages 1 and 2 are inside the pre-authorization (routine code inside the approved architecture, no money, no box step). Stages 3, 4 and 5 each wait on one of Craig's steps in section 9.
**Mandate:** Craig, 2026-11-21: the medic "should know every part of this website and if it is failing it should not be read only it should be able to instantly repair anything at any time with the highest engineering standards … acting as another lead engineer".
**Plan items:** GT-F.19 (medic rung b, bounded DB repairs, `open`) is Stage 1's repair half. GT-F.30 (arm the medic, `blocked` on D-AE) is Stage 5's precondition. The orchestrator adds items for the other stages when `docs/plans/build-plan.json` is next edited; this PR does not touch it.
**Builds on, and does not redesign:** `docs/ops/MEDIC.md` (board of cases, allowlisted repair registry, verify by re-running the case, receipted escalation, controls as data), ADR-015 section 8.1 (`control_jobs`, one handler per kind), ADR-003 (schema by migration), ADR-007 (GateTest's own secrets, no cross-platform credential), ADR-009 (own box, polkit grant of one unit).
**Numbering:** 025, 026 and 027 are taken by open branches (`git log --all -- 'docs/plans/ADR-02[5-8]*'` on 2026-11-21 lists commits for 025, 026, 027 and none for 028). The planning report this ADR was written from suggested 025; that was wrong.

## 1. What is true today (measured 2026-11-21 on `merjax/main` `ab84939c0`)

Source: a planning pass on 2026-11-20 at the same commit, then re-read for this ADR. A row marked **re-read** was opened again on 2026-11-21 in a worktree at `ab84939c0` and holds as written. A row marked **carried** comes from the planning pass and was not re-opened. Live readings are dated and are measurements, not current claims.

### 1.1 What the medic watches

| Fact | Evidence | Check |
|---|---|---|
| The board is eight hand-written cases: `platform:readiness`, `queue:drain`, `worker:liveness`, `medic:heartbeat`, `escalation:path`, `secrets:apply-chain`, `errors:production`, `ci:main-red`. "Adding a case here is the whole registration." | `website/app/lib/medic/cases.js:544-553` | re-read |
| Only one case makes an HTTP request: `platform:readiness` GETs `/api/health/deep`. The other seven read tables, config or the git host. | `cases.js:95-111` | re-read |
| The site has 97 `page.tsx` files and 176 `route.ts` files. The medic probes 0 pages and 1 route file. | `git ls-files 'website/app/**/page.tsx' 'website/app/page.tsx' \| wc -l` = 97; `git ls-files 'website/app/**/route.ts' \| wc -l` = 176 | re-read |
| No systemd unit or timer is probed. `scripts/deploy/systemd/` holds 15 unit files and `infra/systemd/` 24 files (units and drop-ins). The two ticks are inferred from queue activity and the medic's own heartbeat. | `ls` of both directories | re-read (the planning list omitted `gatetest-scan-prepare`, `gatetest-scan-job.socket` and `gatetest-pull-deploy-onfailure`; they exist) |
| The medic reads none of `/api/platform-status`: commit parity, `lastPullDeploy`, `backups`, `database.oldestTransaction`, `schema`, `consoleSchema` are unwatched. | grep of `cases.js` | carried |
| The deploy's own route check is `/` and `/pricing`. | `scripts/deploy/blue-green-restart.sh:101` | re-read |
| Mission Control already knows three beats: `worker_tick`, `watches_tick`, `medic`. | `website/app/lib/control/stores/heartbeats.ts:16-20` | re-read |

### 1.2 What it can do when something is red

| Fact | Evidence | Check |
|---|---|---|
| The registry has four actions: `rerun-probe`, `escalate`, `surgeon`, `fixer`. | `website/app/lib/medic/repair-registry.js:114-135` | re-read |
| The decision table: `escalation:path` gets `rerun-probe` only; `errors:production` gets `surgeon` then `escalate`; `ci:main-red` gets `fixer` then `escalate`; every other case gets `rerun-probe` then `escalate`. | `repair-registry.js:154-159` | re-read |
| `rerun-probe` observes again and changes nothing. `escalate` is one email per case per 24 hours, with no end and no grouping. | `repair-registry.js:75-84`; `website/app/lib/medic/store.js:61` (`ESCALATE_COOLDOWN_HOURS = 24`) | re-read |
| The two code rungs are off unless their `medic_controls` row says exactly `'on'`, and the only way to write that row is a hand-typed SQL `INSERT`. | `store.js:176-184`; `docs/ops/MEDIC.md:97,254` | re-read |
| An unset `GATETEST_MEDIC_DAILY_AI_BUDGET_USD` refuses both rungs. It is recorded unset, class d. `GATETEST_DAILY_API_BUDGET_USD` is also unset, which today means no ceiling. | `website/app/lib/medic/budget.js:143-145`; `docs/ops/FEATURE-SWITCHES.md:33-34` | re-read |
| A missing or non-Merjax git-host token makes both rungs fail and leaves `ci:main-red` at `not_checked` indefinitely. Write scope on the box token is unconfirmed. | `website/app/lib/medic/propose.js:67-70`; `cases.js:500-503`; `build-plan.json` D-AE (`open`) | re-read |
| The admin page offers no repair: "SELECT only: no repair is offered here". | `website/app/admin/medic/page.tsx:7` | re-read |
| A test fails if any `.js` file under `website/app/lib/medic` or `website/app/lib/heal` contains a merge, auto-merge, approve or review call, `child_process`, `execSync(`, `spawn(`, `pull-deploy`, `systemctl` or `ssh`. | `tests/medic-surgeon.test.js:615-640` (the `FORBIDDEN` pattern is at `:634`) | re-read |
| `docs/ops/MEDIC.md` "Boundaries (deliberate)" says: "No deploy actions, ever"; "No merges either: each rung proposes a draft PR and stops"; "No workflow dispatch, re-run or cancel"; "No repairs that already exist elsewhere: the queue self-reclaims (`reclaimStuck`) … A medic action for those would be a second definition of one repair." | `docs/ops/MEDIC.md:365-377` | re-read |
| The box grants the `gatetest` user restart, start and stop on `gatetest-web.service` and on no other unit. | `infra/polkit/50-gatetest-restart-web.rules` | re-read |
| On the record, no medic action that changes anything has ever run in production: GT-F.30 is `blocked` on D-AE, GT-F.19 is `open`. | `docs/plans/build-plan.json:106,117,335` | re-read |

### 1.3 How it runs

| Fact | Evidence | Check |
|---|---|---|
| The sweep runs inside the web process, carried by `/api/watches/tick`, which `gatetest-watches.timer` fires every 5 minutes. It has no timer of its own. | `website/app/api/watches/tick/route.ts:619-663` | re-read |
| It gates itself to one sweep per 25 minutes with a read followed by an insert, not one atomic claim. | `store.js:58`; `website/app/lib/medic/run.js:90-95` | re-read |
| Probes run one after another with 4 seconds each; the sweep's cap inside the tick is 6 seconds. Eight serial probes can need 32 seconds. | `run.js:36,101`; `website/app/lib/watch-tick-calls.js:31` | re-read |
| The tick's budget helper hands its callback an abort signal; the medic's callback takes no argument, so an over-budget sweep keeps running detached while the tick reports it `not_checked`. | `watch-tick-calls.js:50-70` (`fn(controller.signal)`); `route.ts:636` (`() => runMedicSweep({…})`) | re-read (the planning report cited `route.ts:639`; the call is at `:636`) |
| The sweep's `fetchJson` has no `res.ok` check and no timeout of its own. | `route.ts:655-658` | re-read |
| A red `platform:readiness` is any deep status other than `ok`. `computePlatformHealth` treats `ai: unknown` as a note, not a failure. So the two disagree on every quiet day. | `cases.js:107-110`; `website/app/lib/platform-health.js:60-63` | re-read |
| `queue:drain` passes a backlog that is being drained; deep health calls the same backlog degraded. | `cases.js:134-142` | re-read |
| The email never says how long a case has been red: `redSince: null`. | `run.js:131` | re-read |
| The cooldown comment says "any status"; the query filters `status = 'done'`. | `store.js:145-149` | re-read |
| The proposer creates a branch, commits and opens a draft PR without taking a work claim, and nothing follows the draft afterwards. | `propose.js:124-141`; `docs/ops/WORK-CLAIMS.md:47-60` | re-read |
| `docs/ops/WORK-CLAIMS.md:11` still describes the medic as "jarvis-platform; Tallrig's own medic on box B". `MEDIC.md` says that medic was replaced. | both files | re-read |
| The tick route's header still says "runs every N minutes via Vercel Cron". | `route.ts:2` | re-read |

### 1.4 Live readings (2026-11-20T22:40Z, the planning pass; not re-taken)

- `GET /api/medic/heartbeat`: 200, `fresh`, age 12 minutes. The sweep is running, as an observer.
- `GET /api/platform-status`: the live commit equalled `merjax/main`; `healthy: false`, `healthReasons: ["deep_queue_not_ok"]`, `healthNotes: ["ai_unverified"]`; pull-deploy `up-to-date`; backups `ok`; schema 6 of 6.
- `GET /api/health/deep`: `degraded`, failing `queue` (106 waiting, oldest 60 minutes, worker draining) and `ai` (`unknown`, "no AI call recorded yet").

### 1.5 Consequence, stated plainly

The medic is a board of eight probes that can look twice and send an email. It probes 1 of 273 route and page files and no unit. It has never repaired anything in production. Three of its cases are red for reasons nothing it owns will change (`platform:readiness` on a quiet day, `errors:production` with the surgeon off, `ci:main-red` with the fixer off), so each can mail once a day for as long as that lasts.

## 2. Target state

### 2.1 It knows the whole site: a generated inventory

One generated file is the medic's map (Doctrine 4 and 7). Nobody types a probe list.

- **Generator:** `scripts/ops/generate-site-inventory.js` walks `website/app/**/page.tsx` and `route.ts`, the unit files in `scripts/deploy/systemd/` and `infra/systemd/`, the schedules in `.gluecron/workflows/*.yml`, the job kinds in `website/app/lib/control/jobs/registry.ts`, the beats in `website/app/lib/control/stores/heartbeats.ts`, the outside dependencies in `website/app/lib/env-catalogue.js`, and the classes in `docs/ops/FEATURE-SWITCHES.md`.
- **Output:** `website/app/data/site-inventory.json`, deterministic (no timestamp). Each entry: `id`, `kind` (`page`, `route`, `unit`, `timer`, `queue`, `workflow`, `dependency`), `probe` (the probe class), `expected` (`working`, `planned`, `dormant`, `owner-blocked`), `dependsOn`, `repairs` (the action ids allowed for it).
- **Overrides are data:** a small hand-written file beside the generator sets `expected`, `dependsOn` and sample parameters for entries that cannot be derived. A test fails when an override names a path that no longer exists.
- **Staleness test:** `tests/site-inventory.test.js` regenerates and compares. It fails when a page, route or unit has no probe class.

Probe classes:

| Class | What it does | What it never does |
|---|---|---|
| Page | GET on loopback, the expected status for its class (public 200, admin 302 or 401), plus a rendered-marker check so an error boundary is not a pass. Dynamic segments take a sample from `sitemap.ts` or `generateStaticParams`; no sample means `not_checked`, printed. | Sign in, submit a form |
| GET route | Expected status and response shape. | Call a route that spends money or a model |
| Non-GET route | A mount probe: a GET that must answer 405, 401 or 400. It proves the route is deployed and guarded. | POST, PUT or DELETE. The medic never writes through a customer route |
| Unit or timer | Reads a status row the box executor writes (Stage 3). Before Stage 3 every unit entry is `not_checked: no box reader`, visibly. | Run a shell from the web process |
| Dependency | A read-only call the provider documents as free (Stage 6). | A paid call |

- **Expected state is part of the verdict.** An entry marked `planned`, `dormant` or `owner-blocked` is listed with its state and never pages. A paused sale or an unarmed rung stops being reported as broken.
- **Three states everywhere** (Doctrine 1 and 6): pass, fail, not checked, each with its reason, on the board and in the report.
- **No new timer and no polling loop.** The sweep is cut into slices held by a database cursor and carried by the existing 5-minute tick: 273 loopback GETs over six ticks is about 46 a tick at concurrency 8. The slice is claimed with one atomic write, so two processes never run the same slice.

### 2.2 It repairs, in four tiers

| Tier | Actions | What makes it safe | Control pair | Blast radius | Rollback |
|---|---|---|---|---|---|
| **0a** in process, database only | Call the one `reclaimStuck` in `website/app/lib/scan-queue-store.js`; re-drive `/api/scan/worker/tick`; release expired lease rows; re-send verdict callbacks recorded as undelivered (the sweeper KI 126 still lacks) | Idempotent; each calls the existing single definition and adds none; capped per incident | A stuck row is reclaimed, a healthy running row is untouched | Queue rows | None needed: the row returns to `queued` and is retried |
| **0b** box executor | Restart an allowlisted unit; re-run a failed oneshot; clear a stale deploy lock | The web process only enqueues a typed `control_jobs` kind. A separate root oneshot on the box maps the kind to a fixed command. The unit name is an enum generated from the inventory. Never the proxy, the database, sshd, the firewall or pull-deploy | A failed allowlisted unit is restarted once, an active one is not, an unlisted one is refused | One unit | A restart is its own rollback; two attempts, then stop and page |
| **1** config and data | Existing console actions through `/api/control/actions/[name]`: secrets re-apply, pause a flapping watch, queue pause once KI 129 builds it | A medic service actor with a fixed role; an audit row for every call; only actions whose effects need no step-up | An allowed action runs and is audited; one that needs step-up is queued for a person, not run | One tenant or one config key | The inverse action is recorded when the action runs |
| **2** code | The surgeon and fixer generalised: a PR on `medic/…`, CI on the exact head, an independent review, merge by the orchestrator | The same merge contract as every other change; a strict patch; a path denylist (`website/app/lib/heal/repo-path.js`); a work claim before the branch; the `medic/` overlap check (`scripts/pr-overlap-check.js`) | The proposer never calls merge (the existing pin); an unclaimed file is refused; a red PR never leaves draft | Whatever the PR touches, gated by CI and review | A revert PR through the same contract. Rolling production back is Craig's (Boss Rule 5) |

Every action, in every tier, is verified the way the medic already verifies: re-run the probe that was red. An action whose probe is still red, or red again within the hour, counts as failed.

### 2.3 What stays forbidden, in every stage

The medic never:

1. merges, approves, reviews or arms auto-merge on any PR, its own included;
2. deploys, rolls back, or starts, stops or edits the deploy pipeline (`gatetest-pull-deploy`, `deploy-on-box.sh`, the blue-green switch, the proxy);
3. touches DNS, the registrar or TLS configuration;
4. touches Stripe configuration, prices, tiers or billing logic;
5. adds, removes or bumps a dependency;
6. edits brand or marketing copy, legal pages or anything under `integrations/` or `tests/integrations.test.js`;
7. runs a destructive action without a person's step-up, or deletes user data;
8. uses a credential that is not GateTest's own, or any Tallrig credential;
9. runs a shell, `systemctl` or ssh from the web process.

Items 3 to 6 are enforced as paths on the Tier 2 denylist, with a control pair per heading. Item 9 keeps the existing test pin on `website/app/lib/medic` and `website/app/lib/heal` exactly as it is.

### 2.4 It acts like a lead engineer: incidents, not alerts

- **Incidents.** A `medic_incidents` table holds a fingerprint, a root-cause key, the member entries, the state, the attempts and the next-attempt time. (The name is distinct from the public `website/app/data/incidents.json`.)
- **Clustering by cause.** The inventory's `dependsOn` graph decides: when the database is red, every entry that depends on it is "caused by" that incident. One incident, one page.
- **Fix the class.** A Tier 2 PR names the class of defect and adds the probe or test that would have caught it; without one it stays draft.
- **Known Issues.** What it cannot fix becomes a docs-only PR adding the row to `docs/ROADMAP.md`, under a work claim like any other.
- **Caps.** Two attempts per repair per incident, 30 minutes apart, then a 24-hour lockout and a page. This is Usage Doctrine rule 7 applied to every tier.
- **`not_checked` has an age.** An entry that reads `not_checked` for a set number of sweeps in a row opens an incident once. A blind probe is no longer silent forever.
- **Reporting.** One page when an incident opens, worsens or closes. One daily report with three lists: fixed (with the probe that verified it), not fixed (what was tried and why it stopped), not checked (with the reason). Per-case daily mail is retired.
- **The outside monitor** learns more than sweep age: the public heartbeat answers 503 when the medic's own mail path is red, so a broken pager is not silent. The body stays one fact wide and carries no error text.

## 3. Rules rewritten, by stage ("Rules serve the outcome")

The existing pin and the "Boundaries" section were written for a medic that only observes. They contradict the mandate in three places and are right in the rest. Each change lands in the PR of the stage that needs it, docs before code in that PR.

| Stage | File | Text today | Text after |
|---|---|---|---|
| 1 | `docs/ops/MEDIC.md` Boundaries, bullet 3 | "No repairs that already exist elsewhere: the queue self-reclaims (`reclaimStuck`), customer watches self-heal (`heal_history`). A medic action for those would be a second definition of one repair." | "One definition, called, never copied: a medic action may call an existing repair (`reclaimStuck`, the worker tick, the callback re-send) and may not reimplement one. A test fails on a second definition." |
| 1 | `docs/ops/MEDIC.md` title and "The cases" | "platform self-test board + bounded repairs"; eight cases listed by hand | The board is generated from `site-inventory.json`; the eight cases remain as named entries |
| 1 | `docs/ops/WORK-CLAIMS.md:11` | "jarvis-platform; Tallrig's own medic on box B" | "GateTest's own medic (`website/app/lib/medic`)" |
| 1 | `tests/medic-surgeon.test.js` | The `FORBIDDEN` pin | **Unchanged.** Tier 0a is database calls and one loopback request; it needs none of the forbidden shapes. The new files are covered by the same walk |
| 2 | `docs/ops/MEDIC.md` "Escalations" | "go to `SUPPORT_EMAIL` … subject `[medic] <case> is red`" (one per case per 24 h) | One page per incident transition and one daily three-list report |
| 3 | `docs/ops/MEDIC.md` Boundaries, bullet 2 | "No deploy actions, ever — the deploy pipeline is not the medic's to touch … No workflow dispatch, re-run or cancel" | The deploy sentence stays word for word. Added: "The medic may ask the box executor to restart or re-run a unit on the generated allowlist. The web process never names a command; the executor refuses any unit not on the list, and the list can never contain the proxy, the database, sshd, the firewall or the deploy units." Workflow dispatch, re-run and cancel stay forbidden |
| 3 | `tests/medic-surgeon.test.js` | describe title "the medic never merges, never deploys …"; comment "deploy, box access — none of it is the medic's" | The pattern and the walked directories are unchanged. The comment becomes "none of it is the web tier's". A new pin in `tests/medic-box-executor.test.js` covers `scripts/deploy/medic-exec.js`: the only privileged verbs are `restart` and `start`, the unit comes from the generated enum, and the denied units are refused by name |
| 3 | `infra/polkit/50-gatetest-restart-web.rules` | one user, one unit | **Unchanged.** The executor is its own root oneshot; the `gatetest` user gains nothing |
| 4 | `docs/ops/MEDIC.md:97,254,358` | arm or disarm with a raw SQL `INSERT` | a console action `medic.control.set`, step-up for a person, audited; the SQL stays documented as the break-glass path |
| 4 | `website/app/admin/medic/page.tsx:7` | "SELECT only: no repair is offered here" | the page lists actions and their audit rows; arming goes through the console action |
| 5 | `docs/ops/MEDIC.md` Boundaries, bullet 2 | "each rung proposes a draft PR and stops" | "each rung proposes a draft PR, follows it, and marks it ready for review when CI is green on its exact head. It never merges, approves or arms auto-merge." |

`CLAUDE.md` needs no rule rewritten: Usage Doctrine 6a ("the medic uses `medic/` branches only and yields to sessions"), rule 7, the merge contract and Forbidden 11 all hold under this design. When Stage 3 ships, the orchestrator adds one current-fact line naming the executor unit to the Cron paragraph of the Deployment Doctrine ("nothing but the box's systemd units fires the ticks" stays true; the executor is a box unit).

## 4. Staged execution (each stage its own PR, each with its control pair)

### Stage 1: inventory, whole-site probes, Tier 0a on (no Craig item)

One PR. It ships switched on ("Built means on"): the probes and the three database repairs spend nothing and need no credential.

Files, exact:

- New: `scripts/ops/generate-site-inventory.js`, `scripts/ops/site-inventory-overrides.json`, `website/app/data/site-inventory.json`, `website/app/lib/medic/inventory.js`, `website/app/lib/medic/site-probes.js`, `website/app/lib/medic/tier0.js`, `tests/site-inventory.test.js`, `tests/medic-site-probes.test.js`, `tests/medic-tier0.test.js`.
- Changed: `website/app/lib/medic/cases.js` (`platform:readiness` judged by `computePlatformHealth`, one definition), `website/app/lib/medic/run.js` (sliced, concurrent, honours the abort signal, atomic claim, real `redSince`), `website/app/lib/medic/store.js` (the cursor as a `medic_controls` row, compare-and-set; the cooldown comment made true), `website/app/lib/medic/repair-registry.js` (the Tier 0a actions and their rows in the decision table), `website/app/lib/watch-tick-calls.js` (the medic cap sized for one slice), `website/app/api/watches/tick/route.ts` (pass the signal; `fetchJson` checks `res.ok` and has a timeout; the stale header line), `tests/medic-run.test.js`, `docs/ops/MEDIC.md`, `docs/ops/WORK-CLAIMS.md`.
- No migration: the cursor lives in the existing `medic_controls` table and verdicts in the existing case table.

The measurement that proves it:

1. `node scripts/ops/generate-site-inventory.js --check` exits 0, and the test prints 97 of 97 pages, 176 of 176 route files and every unit file with a probe class (re-counted on the PR's head; the numbers are generated, not typed).
2. On production after the deploy, `/api/medic/status` shows every inventory entry in one of three states within one 30-minute cycle, and no slice is reported `not_checked: no answer within … ms`.
3. Control pair for the repair: a planted stuck `scan_queue` row is reclaimed, with a `medic_actions` row and a passing re-probe; a healthy running row beside it is untouched.
4. Control pair for the probe: a page that renders its error boundary fails; a page that returns 200 with its marker passes; a route removed from the tree fails the staleness test.
5. Wall clock of `/api/watches/tick` before and after (Doctrine 14), and medic emails per day before and after.

Retires: the hand-written case list as the only map; the serial sweep that cannot fit its cap; the detached over-budget sweep; the quiet-day red on `platform:readiness`; the read-then-insert sweep gate. Limit: unit entries read `not_checked` until Stage 3.

### Stage 2: incidents, caps, one report (no Craig item)

- Files: a migration in `website/migrations/schema/` (next free number at the time) for `medic_incidents`; new `website/app/lib/medic/incidents.js` and `report.js`; `store.js`, `run.js`, `repair-registry.js`, `heartbeat.js`; `website/app/admin/medic/page.tsx`; `website/app/api/medic/status/route.ts`; `docs/ops/MEDIC.md`.
- Measured by: medic emails per day (target: one report plus incident transitions); zero repairs beyond the cap in `medic_actions`; a planted database failure opens one incident, not one per dependent entry.
- Retires: `escalate` as a per-case daily mail; `not_checked` that never ages; the silent broken mail path.

### Stage 3: the box executor, Tier 0b (needs Craig's hands: section 9, item 1)

- Files: `scripts/deploy/medic-exec.js`; `scripts/deploy/systemd/gatetest-medic-exec.service` and `.timer`; `infra/systemd/gatetest-medic-exec.service.d-20-harden.conf`; new `website/app/lib/medic/box-actions.js`; one owner list beside `website/app/lib/control/jobs/registry.ts`; `website/app/lib/control/stores/heartbeats.ts`; `scripts/deploy/systemd/README.md`; `scripts/new-box/bootstrap.sh`; `tests/medic-box-executor.test.js`; `docs/ops/MEDIC.md`; `src/core/doctor.js` if a customer-facing path depends on it.
- How it works: the executor is a root oneshot fired by its own timer. It claims `control_jobs` rows of the medic's kinds, maps each kind to one fixed command, writes the result and a status row for every unit in the inventory, and exits. It takes no command text from the database, only a kind and a unit name checked against the generated enum.
- Measured by: a deliberately stopped `gatetest-queue-drain` is running again in under 10 minutes with an audit row; an unlisted unit and each denied unit are refused; unit entries on the board leave `not_checked`.
- Retires: "infer the ticks from queue activity"; the failed `gatetest-empire-smoke` that is "visible, not pushed".
- The code merges before the box step and reports `not_checked: executor not installed` until it is installed.

### Stage 4: Tier 1 and arming without SQL (needs Craig's decision: section 9, item 5)

- Files: `website/app/lib/control/actions/registry.ts` (`medic.control.set`, step-up for a person); new `website/app/lib/medic/tier1.js`; `website/app/lib/ops-app/approval.js`; `website/app/admin/medic/page.tsx`; `docs/ops/MEDIC.md`.
- Measured by: every medic write has a `control_audit` row; an action that needs step-up is queued and not run; the medic role is refused an action outside its list.
- Retires: raw SQL as the arming surface.

### Stage 5: Tier 2, the code repairs (needs Craig's hands: section 9, items 2, 3 and 4)

- Files: `website/app/lib/medic/propose.js`, `surgeon.js`, `fixer.js`; `website/app/lib/heal/store.js`, `repo-path.js`; `website/app/lib/gluecron-client.ts` (read PR state and checks; the lease call); `docs/ops/WORK-CLAIMS.md`; `docs/ops/MEDIC.md`.
- Before it starts: verify that the diagnosis call goes through the one gateway and the one redactor (Zero-Trust invariants), and close the PEM-body gap `MEDIC.md:238` records. A direct provider call is a test failure.
- The merge contract, unchanged: the medic opens the PR on Merjax and is its builder. "CI — merge gate" must be green on the exact head. A reviewer that did not write the change records its review on that head. The orchestrator merges. The medic never does any of the last two.
- Measured by: the share of medic PRs merged through the contract; the median time from red to merged; zero medic merge calls; spend per fix from `usage_events`.
- Retires: the draft PR nobody follows; the proposer that takes no claim; "a new red run gets a new attempt with no cap".

### Stage 6: outside dependencies and retiring the obsolete (no Craig item unless a probe needs a new credential scope)

- Files: `website/app/api/heal/ssh/route.ts` and `website/app/lib/ssh-heal.js` (delete after a caller check: the playbooks name pre-rename units); `website/app/api/platform-status/route.ts` (`lastTallrigDeploy`, always `null`); `website/app/lib/public-status.js` (a dormant webhook is not "operational"); `.gluecron/workflows/estate-probe.yml` (the expected-red step); `docs/ops/FEATURE-SWITCHES.md`; dependency probes in `site-probes.js`; the ops-app alert tick folded into the medic or deleted, since nothing on the record schedules it.
- Measured by: expected-red runs per day at zero; no "degraded" on the status page for a state that is expected.
- Each deletion carries its caller check in the PR. None was run for this ADR.

## 5. Testing and rollback

- Every repair has the pair in section 2.2. Every probe class has a pass, a fail and a not-checked fixture. The inventory test is the standing control that the map is whole.
- Rollback of any tier is data, not a deploy: the existing `autopilot` row set to `off` stops every automatic repair at once; each tier also has its own `medic_controls` row. Probing continues with repairs off.
- A wrong `expected` value is a PR to the overrides file through the merge contract, so marking something "planned" to silence it is reviewed.
- The fast suite plain and under the Actions environment, the determinism check is not needed (no engine module changes), the quick self-scan last.

## 6. Cost (estimate)

- Tiers 0a, 0b and 1 make no model call. The probes are about 273 loopback GETs per 30-minute cycle; Stage 1 measures the tick's wall clock before and after.
- Tier 2 uses the cheapest model that passes the control pair, under two ceilings: the server-key daily ceiling and the medic's own. Both are unset today; with them unset the code rungs stay refused.
- Box: one small root oneshot and its timer. No new service, no new dependency, no third party.
- Engineering: six PRs. Stage 1 is the largest (the generator, the probes, the sliced sweep).

## 7. Risks and honest limits

- A loopback probe proves the app answers, not that the public door does. The outside estate probe keeps that job.
- A mount probe proves a write route is deployed and guarded, not that it works. The nightly end-to-end run keeps that job.
- The executor is root on the box. Its safety is the fixed map and the enum; a bug there is a box-level bug, so its pin and its hardening drop-in ship in the same PR.
- A code repair is only as good as the gate and the review. That is the reason the medic never merges.
- "Instantly" is bounded by the tick: detection within one 30-minute cycle in Stage 1, a repair attempt in the same slice for Tier 0a, and within the executor's timer period for Tier 0b.

## 8. Alternatives rejected

- **A new always-on medic daemon on the box.** A second scheduler, and box hands for every change.
- **Give the web process sudo or polkit over every unit.** A remote-code-execution bug in the web tier would own the box.
- **Let the medic merge its own PRs.** It breaks the merge contract and makes every bad patch a production deploy.
- **A hand-written probe list.** It is stale the day a route is added (Doctrine 7).
- **Reuse the Tallrig medic.** Forbidden: "we don't want any cross contamination between platforms" (`MEDIC.md` header, ADR-007).
- **A headless browser over every route each sweep.** Cost and time; the nightly end-to-end run already does the deep pass.
- **Keep the per-case daily emails and add filters.** It treats the symptom; incidents and expected states remove the cause.
- **An outside monitoring service.** A new third-party integration (Boss Rule 7) that cannot repair anything.
- **Narrow the test pin so `lib/medic` may call `systemctl`.** Rejected in favour of the executor: the web tier never needs the capability, so the pin stays whole.

## 9. What needs Craig's hands

| # | Step | Blocks | Why it is his |
|---|---|---|---|
| 1 | Install and enable the box executor unit (`gatetest-medic-exec.service` and its timer) on the serving box, or approve `bootstrap.sh` and the deploy installing it. | Stage 3 | Boxes are his (`docs/ops/FEATURE-SWITCHES.md`, Notes) |
| 2 | Set `GATETEST_DAILY_API_BUDGET_USD` in the secrets panel (D-C; recommendation on record: 10 USD a day). | Stage 5 | Money (Boss Rule 9) |
| 3 | Set `GATETEST_MEDIC_DAILY_AI_BUDGET_USD` in the secrets panel (D-AE), after item 2 so the medic's cap sits under the ceiling. | Stage 5 | Money |
| 4 | Confirm the box's git-host token has write scope on `ccantynz/gatetest` and nothing wider (D-AE). | Stage 5 | He holds the account |
| 5 | Decide who merges an unattended medic PR: a standing reviewer and orchestrator, or himself. Until decided, medic PRs wait at "ready for review". | Stage 5 | A merge is a production deploy |
| 6 | Decide whether a destructive Tier 1 action may be approved from the ops app, or stays manual. | Stage 4 | Step-up is a person's act |

To add by the orchestrator (this PR touches only this file): these six lines into `docs/ops/blocking-on-craig.json`, and plan items for Stages 2 to 6.

## 10. Not checked

- The live board: `/api/medic/status` needs the admin token. Which medic emails are actually sent was not confirmed; section 1.5 says "can mail", not "mails".
- The production `medic_controls` rows.
- `surgeon.js` and `fixer.js` were searched, not read line by line.
- Whether the diagnosis call is "the one gateway" the Zero-Trust invariants name (a Stage 5 precondition).
- Whether `deploy-on-box.sh` could install the executor unit without a hand step.
- Callers of each Stage 6 deletion candidate.
- The live readings in 1.4 are a day old and were not re-taken.
- Whether the next free schema migration number is still free when Stage 2 opens.
