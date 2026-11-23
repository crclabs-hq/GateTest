# ADR-028: The medic knows the whole site and repairs it

**Status:** PROPOSED, 2026-11-21. Design only: the PR that adds this file changes no code, test, rule or owner document. Writing it needs no authorization. Stages 1a, 1b and 2 are inside the pre-authorization (routine code inside the approved architecture, no money, no box step). Stages 3, 4 and 5 each wait on one of Craig's steps in section 9.
**Mandate:** Craig, 2026-11-21: the medic "should know every part of this website and if it is failing it should not be read only it should be able to instantly repair anything at any time with the highest engineering standards … acting as another lead engineer".
**Plan items:** GT-F.19 (medic rung b, bounded DB repairs, `open`) is Stage 1b. GT-F.30 (arm the medic, `blocked` on D-AE) is Stage 5's precondition. The orchestrator adds items for the other stages when `docs/plans/build-plan.json` is next edited; this PR does not touch it.
**Builds on, and does not redesign:** `docs/ops/MEDIC.md` (board of cases, allowlisted repair registry, verify by re-running the case, receipted escalation, controls as data), ADR-015 section 8.1 (`control_jobs`, one handler per kind), ADR-003 (schema by migration), ADR-007 (GateTest's own secrets, no cross-platform credential), ADR-009 (own box, polkit grant of one unit).
**Revised 2026-11-21 after independent review of `56a23b975`:** the box executor's trust boundary is specified in full (2.2.1), the deploy-lock repair is removed, the `medic/` branch guard is a Stage 1a item, probes are default-deny and back off under load, and Stage 1 is split in two.
**Revised again 2026-11-21 after the delta review of `1ad67c058`:** a unit may be allowlisted only when its effective user is unprivileged, which removes `gatetest-empire-smoke` and leaves seven; the install source is bound to a commit on the host's merged default branch and read from git objects in a root-owned clone.
**Revised a third time 2026-11-21 after the review of `d5a975ea8`:** the install command fetches the installer over HTTPS from the host into a root-owned file; root never runs git inside `/opt/gatetest`; the local-object form is gone.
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
| Every unit file in `scripts/deploy/systemd/` runs code from `/opt/gatetest`, which the `gatetest` user owns (`bootstrap.sh:326`, `chown -R`), and none of the base unit files sets `User=`. The unprivileged user comes only from a hardening drop-in under `infra/systemd/`, which `bootstrap.sh:258-260` installs on the product's own box. | `grep -nE '^(User\|ExecStart)='` over the unit files and drop-ins, 2026-11-21 | re-read |
| `gatetest-empire-smoke.service` has no `User=` and no drop-in, and its `ExecStart` is `/bin/bash /opt/gatetest/scripts/deploy/empire-smoke.sh`. It runs a script the `gatetest` user can edit, as root, on a timer. That is a defect today, with or without the medic. | `scripts/deploy/systemd/gatetest-empire-smoke.service:12`; `ls infra/systemd \| grep -c empire` = 0 | re-read |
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
| `proposeDraftPr` takes the branch name from its caller and passes it to `createBranch` and `upsertFile` unchecked. Nothing in code keeps a medic write on a `medic/` branch or off the default branch, and `main` on Merjax is not branch-protected. | `propose.js:124-135`; `CLAUDE.md` merge contract (`protected: false`, read 2026-10-25) | re-read |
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
| GET route, classified side-effect-free | Expected status and response shape. | Call a route that spends money or a model, or one whose GET changes state |
| Mount probe: every non-GET route, and every GET that changes state | A request that must be refused before the handler does any work: no credential, expecting 401, 403, 405 or 400. It proves the route is deployed and guarded. | Send a valid credential, POST, PUT or DELETE. The medic never writes through a customer route |
| Unit or timer | Reads a status row the box executor writes (Stage 3). Before Stage 3 every unit entry is `not_checked: no box reader`, visibly. | Run a shell from the web process |
| Dependency | A read-only call the provider documents as free (Stage 6). | A paid call |

- **Classification is default-deny.** A route is probed with a real GET only when the overrides file classifies it side-effect-free. A route with no classification fails the inventory test; it never defaults to a GET. Known GETs that change state are mount-probe-only from the first version of the file: `/api/watches/tick` and `/api/scan/worker/tick` (both export `GET` and do the tick's work), every OAuth and install `callback` route (`/api/auth/callback`, `/api/auth/gluecron/callback`, `/api/auth/google/callback`, `/api/auth/gitlab/callback`, `/api/github/callback`, `/api/github/admin-callback`, `/api/integrations/sentry/callback`, `/api/web/scan/runtime-callback`), `/api/auth/gluecron` (starts a sign-in), and `/api/badge` with `/api/badge/[repo]` (a badge request is recorded). The Stage 1a PR reads every `route.ts` that exports `GET` before classifying it; this list is the floor, not the whole answer.
- **Back-off under load.** The medic never adds load to a struggling box. Page and route slices are skipped, and reported `not_checked: backing off, <reason>`, while any of these holds: the scan queue's oldest queued row is older than 15 minutes (the same `QUEUE_STUCK_MINUTES` the `queue:drain` case uses, imported, not retyped); deep health reports `db` anything but `ok`; or the previous slice's median probe time was over 1 second. The eight named cases and the repairs keep running, since they are the ones that explain and fix the load.
- **Expected state is part of the verdict.** An entry marked `planned`, `dormant` or `owner-blocked` is listed with its state and never pages. A paused sale or an unarmed rung stops being reported as broken.
- **Three states everywhere** (Doctrine 1 and 6): pass, fail, not checked, each with its reason, on the board and in the report.
- **No new timer and no polling loop.** The sweep is cut into slices held by a database cursor and carried by the existing 5-minute tick: 273 loopback GETs over six ticks is about 46 a tick at concurrency 8. The slice is claimed with one atomic write, so two processes never run the same slice.

### 2.2 It repairs, in four tiers

| Tier | Actions | What makes it safe | Control pair | Blast radius | Rollback |
|---|---|---|---|---|---|
| **0a** in process, database only | Call the one `reclaimStuck` in `website/app/lib/scan-queue-store.js`; re-drive `/api/scan/worker/tick`; release expired lease rows; re-send verdict callbacks recorded as undelivered (the sweeper KI 126 still lacks) | Idempotent; each calls the existing single definition and adds none; capped per incident | A stuck row is reclaimed, a healthy running row is untouched | Queue rows | None needed: the row returns to `queued` and is retried |
| **0b** box executor | Restart an allowlisted unit; re-run a failed allowlisted oneshot. Nothing else | The web process only enqueues a job row. A root-owned executor installed outside the checkout validates every row against a literal allowlist it owns, and keeps its own attempt cap (2.2.1). Never the proxy, the database, sshd, the firewall, a deploy unit or the executor itself | A failed allowlisted unit is restarted once, an active one is not; an unlisted unit, a denied unit, a unit whose effective user is root or empty, a row with extra fields and a third attempt inside the hour are each refused and recorded | One of seven listed GateTest units, each of which runs as the unprivileged `gatetest` user, restarted at most twice an hour | A restart is its own rollback; two attempts, then stop and page |
| **1** config and data | Existing console actions through `/api/control/actions/[name]`: secrets re-apply, pause a flapping watch, queue pause once KI 129 builds it | A medic service actor with a fixed role; an audit row for every call; only actions whose effects need no step-up | An allowed action runs and is audited; one that needs step-up is queued for a person, not run | One tenant or one config key | The inverse action is recorded when the action runs |
| **2** code | The surgeon and fixer generalised: a PR on `medic/…`, CI on the exact head, an independent review, merge by the orchestrator | The same merge contract as every other change; a strict patch; a path denylist (`website/app/lib/heal/repo-path.js`); a work claim before the branch; the `medic/` overlap check (`scripts/pr-overlap-check.js`) | The proposer never calls merge (the existing pin); an unclaimed file is refused; a red PR never leaves draft | Whatever the PR touches, gated by CI and review | A revert PR through the same contract. Rolling production back is Craig's (Boss Rule 5) |

Every action, in every tier, is verified the way the medic already verifies: re-run the probe that was red. An action whose probe is still red counts as failed. So does one whose probe passes and then goes red again within the hour for the same cause. "The same cause" is the same root-cause key: the inventory id of the entry at the root of the `dependsOn` chain, plus the failure class (`unreachable`, `wrong-status`, `error-boundary`, `stuck-row`, `unit-failed`). Before Stage 2 has incidents, the key is the entry id and the action id.

A stale deploy lock is not a medic repair. It belongs to the deploy pipeline (2.3, item 2), so the medic reports it as "not fixed: the deploy pipeline is not the medic's" and pages a person.

#### 2.2.1 The box executor's trust boundary (Tier 0b)

The executor runs as root, so the design assumes the web tier is compromised and asks what it can then do.

- **Where the code lives.** The executor and its allowlist are installed as `root:root`, mode 0755 and 0644, under `/usr/local/lib/gatetest-medic/` (`medic-exec.js`, `allowlist.json`). The unit file runs that path and no other. Nothing is executed from `/opt/gatetest`, which the `gatetest` user builds and owns, and nothing under a path that user can write is read at run time: not the checkout, not `site-inventory.json`, not an environment file the deploy writes.
- **How it gets there, and from what.** The install source is bounded, because the installer script sits in a checkout the `gatetest` user can write and is run by root.
  - The operator reads a commit SHA from the merged default branch on the host (the Merjax web page or API, not the box).
  - **The primary procedure, as root.** Nothing root runs comes from a path or a git object store the `gatetest` user can write:
  ```
  sudo -i
  d="$(mktemp -d)" && chmod 0700 "$d"
  curl --fail --silent --show-error --proto '=https' --tlsv1.2 --output "$d/install-medic-exec.sh" "<raw-file URL of scripts/new-box/install-medic-exec.sh at <sha> on the host>"
  sha256sum "$d/install-medic-exec.sh"
  bash "$d/install-medic-exec.sh" <sha>
  ```
    The URL is the host's raw-file address for that path at that commit. Its host name is the one platform constant (`gluecronWebBase()`, `website/app/lib/gluecron-client.ts:1846`) and the full form is written out in the runbook (`scripts/deploy/systemd/README.md`) by the Stage 3 PR, which must fetch a known file with it once and record the result. The exact raw-file URL shape on Merjax was **not checked** for this ADR, so it is shown here as a description and not as a literal.
  - **What the operator compares.** Whether the host shows a sha256 for a file at a commit was **not checked**; assume it does not. The operator compares the printed sha256 with the value recorded in the Stage 3 PR's description for that SHA (computed by CI from the merged tree and visible on the host), or, when the installer has changed since, with one computed on a second machine from a clone at that SHA. If the host does show a checksum or a blob id for the file, the runbook names that instead. This human comparison is the second check, not the only one: the installer verifies its own bytes mechanically, below.
  - **Root never runs git inside `/opt/gatetest`.** Not the operator, not the installer, not with `-C`, and not with that directory as the working directory. A repository owned by another user hands root that user's `.git/config` (hooks, `core.fsmonitor`, pager and alias settings), and current git refuses it as dubious ownership in any case. There is no local-object form of the command.
  - The installer makes a fresh clone of the repository from the host into a second root-owned temporary directory (`mktemp -d`, mode 0700), using the host URL written in the installer itself, and refuses unless the SHA is equal to, or an ancestor of, the default branch it just fetched (`git merge-base --is-ancestor`, run inside the root-owned clone).
  - It refuses unless the file it is running is byte-identical to `git show <sha>:scripts/new-box/install-medic-exec.sh` in that root-owned clone. So a fetch that was tampered with, or a wrong URL, stops here before anything is installed.
  - It copies `medic-exec.js`, `medic-exec-allowlist.json` and the unit files with `git show <sha>:<path>` from the root-owned clone, never from a working tree, sets `root:root` 0755 and 0644, and removes both temporary directories.
  - It refuses if the box's checkout differs from that commit at any of those paths. The check reads the files under `/opt/gatetest` as plain bytes (`cmp` against the `git show` output from the root-owned clone); it does not run `git status`, or any git command, in the checkout. A difference means the box is not on the commit the operator thinks it is, or something has edited those files, and a person should look before root installs anything.
  - The deploy never runs the installer. `scripts/new-box/bootstrap.sh` calls it the same way, with a SHA, on a new box.
  - **The trust assumptions that remain:** the SHA and the host. Root runs what that commit holds, so the operator must take the SHA from the host's merged main and not from a message, a chat or the box. The installer proves the SHA is on the merged default branch; it cannot prove the operator meant that one. A commit reaches that branch only through the merge contract (gate green, independent review), which is the control on what the commit holds. The fetch and the clone both trust the host's TLS certificate and the host itself, which is already the code of record and the source of every deploy.
  - The copy in the repository is the source; the installed copy is what runs. The executor's status row carries the installed files' checksums, and the medic reports `not_checked: installed executor differs from main` when they drift.
- **Who may be on the allowlist.** A unit may be listed only if the user it effectively runs as is unprivileged: `User=` set, in the unit or a drop-in, to a user that is not root. Unset means root and fails. The reason is that every one of these units runs code from `/opt/gatetest`, which the web tier's user can write. Restarting a root unit would run attacker-editable code as root; restarting a `gatetest` unit runs it as the user the attacker already is.
- **The allowlist is literal.** `allowlist.json` is a typed list of exact unit names, written by hand and reviewed, not generated. Seven entries, with each unit's effective user as measured on `ab84939c0`:

  | Entry | Effective user | Evidence |
  |---|---|---|
  | `gatetest-queue-drain.service` | `gatetest` | `infra/systemd/gatetest-queue-drain.service.d-20-harden.conf:5` (base file sets none) |
  | `gatetest-tick.service` | `gatetest` | `infra/systemd/gatetest-tick.service.d-20-harden.conf:5` |
  | `gatetest-tick.timer` | triggers `gatetest-tick.service` (`gatetest-tick.timer:12`) | as above |
  | `gatetest-watches.service` | `gatetest` | `infra/systemd/gatetest-watches.service.d-20-harden.conf:5` |
  | `gatetest-watches.timer` | triggers `gatetest-watches.service` (`gatetest-watches.timer:12`) | as above |
  | `gatetest-estate-sweep.service` | `gatetest` | `infra/systemd/gatetest-estate-sweep.service.d-20-harden.conf:5` |
  | `gatetest-estate-sweep.timer` | triggers `gatetest-estate-sweep.service` (`gatetest-estate-sweep.timer:10`) | as above |

  All four drop-ins also set `NoNewPrivileges=yes` (`:8`) and `ProtectSystem=strict` (`:11`). The user comes from the drop-in alone, so on a box where the drop-ins are not installed these units run as root; that is what the run-time check below is for.
- **Not on the list: `gatetest-empire-smoke.service` and its timer.** It runs as root with no drop-in (section 1.2). It joins the list only after `infra/systemd/gatetest-empire-smoke.service.d-20-harden.conf` exists with `User=gatetest` and the same sandbox lines as its siblings. That drop-in is a fix in its own right and does not wait for Stage 3: it is its own small PR, opened alongside Stage 1a, because a root timer running repo-writable code is a privilege-escalation path from the web tier today. Adding the unit to the allowlist afterwards is an allowlist change, so it goes through the install step. Until then a failed empire-smoke is reported and paged, not repaired.
- **Checked twice.** In the repository, `tests/medic-box-executor.test.js` resolves every allowlisted unit (a timer to the service in its `Unit=`), reads the base unit file and every `infra/systemd/<unit>.service.d-*.conf`, and fails unless the effective `User=` is present and is not `root` or `0`. On the box, before every action, the executor runs `systemctl show -p User --value <service>` and refuses, and records, a unit whose effective user is empty, `root` or `0`. The test proves the repository; the run-time check proves the box, where a drop-in may be missing or overridden.
- **The deny set is in the same root-owned code** and wins over the allowlist, so a mistaken allowlist edit cannot widen it: any unit matching `caddy`, `coolify`, `postgres`, `ssh`, `nftables`, `gatetest-empire-smoke` (until its drop-in ships and the pattern is removed in the same reviewed change), `gatetest-pull-deploy`, `gatetest-secrets-apply`, `gatetest-web`, `gatetest-db-`, `gatetest-scan-` or `gatetest-medic-exec` is refused by name. No job row can override it.
- **What the root side validates for every row,** refusing and recording anything else:
  1. `kind` is exactly `restart-unit` or `rerun-oneshot`.
  2. `unit` is a string exactly equal to one allowlist entry: no globbing, no arguments, no path, no whitespace.
  3. The row carries no other field that is used. There is no free-form payload.
  4. The command is `execFile('/usr/bin/systemctl', [verb, unit])` with the verb fixed per kind (`restart` or `start`). No shell, no string building, no environment from the row.
  5. The row is younger than 15 minutes. An older row is refused as stale.
  6. The per-unit cap: at most 2 actions per unit per hour and a 10-minute cooldown between them, counted in the executor's own state file `/var/lib/gatetest-medic-exec/state.json` (`root:root`, 0600). The database's attempt counts are not trusted for this, so a flood of forged rows cannot restart-loop a unit.
  7. `restart-unit` acts only on a unit systemd reports `failed` or `inactive`; an active unit is left alone and the row is answered "not needed".
  8. The unit's effective user, read from systemd at that moment (a timer's from the service it triggers), is a non-empty name that is not `root` or `0`.
- **The database credential.** The root side connects as its own role, `gatetest_medic_exec`, not the app's role. It may `SELECT` pending rows of the two medic kinds through a view, `UPDATE` only the status and result columns of those rows, and `INSERT` and `UPDATE` rows in `medic_unit_status`. It has no other grant. Its password lives in `/etc/gatetest-medic-exec/db.env` (`root:root`, 0600), never in the vault the web tier reads. Creating the role is a step for Craig (section 9); its grants are a migration, reviewed like any other.
- **The residual risk, stated plainly.** A compromised web tier can write job rows, so it can ask for a restart of an allowlisted unit. It can also edit the scripts those units run, because they live in its own user's checkout. The design bounds the result to: a restart or start of one of the seven listed GateTest units, each at most twice an hour, only when the unit is not already active, and only when systemd says the unit runs as an unprivileged user. So the code that restart runs is code the attacker could already run as `gatetest`; the executor adds no privilege. It cannot name a command, pass an argument, reach the proxy, the database, sshd, the firewall, a deploy unit, the web unit or any root unit, or change the list. That is the accepted blast radius. What it does not cover: the root units that exist today and run repo-writable code on their own timers, empire-smoke first among them. Those are defects of the box, fixed by drop-ins, and the Stage 3 PR audits every unit file for the same shape.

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
9. runs a shell, `systemctl` or ssh from the web process;
10. writes to any git ref that is not under `medic/`, or to the default branch by any route.

Items 3 to 6 are enforced as paths on the Tier 2 denylist, with a control pair per heading. Item 2 includes the deploy lock: the medic reads the deploy's status and never clears, takes or edits its lock. Item 9 keeps the existing test pin on `website/app/lib/medic` and `website/app/lib/heal` exactly as it is. Item 10 is enforced in code from Stage 1a (section 4): the git-host token's scope cannot be relied on for it, because the token is the owner's, any write scope on the repository includes `main`, and `main` is not branch-protected.

### 2.4 It acts like a lead engineer: incidents, not alerts

- **Incidents.** A `medic_incidents` table holds a fingerprint, a root-cause key, the member entries, the state, the attempts and the next-attempt time. (The name is distinct from the public `website/app/data/incidents.json`.)
- **Clustering by cause.** The inventory's `dependsOn` graph decides: when the database is red, every entry that depends on it is "caused by" that incident. One incident, one page.
- **Fix the class.** A Tier 2 PR names the class of defect and adds the probe or test that would have caught it; without one it stays draft.
- **Known Issues.** What it cannot fix becomes a docs-only PR adding the row to `docs/ROADMAP.md`, under a work claim like any other.
- **Caps.** Two attempts per repair per incident, 30 minutes apart, then a 24-hour lockout and a page. This is Usage Doctrine rule 7 applied to every tier. Stage 1b does not wait for the incidents table: it counts attempts from the existing `medic_actions` rows (entry id, action id, time), which is all the state the Tier 0a cap needs. Stage 2 moves the count onto the incident and keeps the same numbers.
- **`not_checked` has an age.** An entry that reads `not_checked` for a set number of sweeps in a row opens an incident once. A blind probe is no longer silent forever.
- **Reporting.** One page when an incident opens, worsens or closes. One daily report with three lists: fixed (with the probe that verified it), not fixed (what was tried and why it stopped), not checked (with the reason). Per-case daily mail is retired.
- **The outside monitor** learns more than sweep age: the public heartbeat answers 503 when the medic's own mail path is red, so a broken pager is not silent. The body stays one fact wide and carries no error text.

## 3. Rules rewritten, by stage ("Rules serve the outcome")

The existing pin and the "Boundaries" section were written for a medic that only observes. They contradict the mandate in three places and are right in the rest. Each change lands in the PR of the stage that needs it, docs before code in that PR.

| Stage | File | Text today | Text after |
|---|---|---|---|
| 1b | `docs/ops/MEDIC.md` Boundaries, bullet 3 | "No repairs that already exist elsewhere: the queue self-reclaims (`reclaimStuck`), customer watches self-heal (`heal_history`). A medic action for those would be a second definition of one repair." | "One definition, called, never copied: a medic action may call an existing repair (`reclaimStuck`, the worker tick, the callback re-send) and may not reimplement one. A test fails on a second definition." |
| 1a | `docs/ops/MEDIC.md` title and "The cases" | "platform self-test board + bounded repairs"; eight cases listed by hand | The board is generated from `site-inventory.json`; the eight cases remain as named entries |
| 1a | `docs/ops/WORK-CLAIMS.md:11` | "jarvis-platform; Tallrig's own medic on box B" | "GateTest's own medic (`website/app/lib/medic`)" |
| 1a, 1b | `tests/medic-surgeon.test.js` | The `FORBIDDEN` pin | **Unchanged.** Tier 0a is database calls and one loopback request; it needs none of the forbidden shapes. The new files are covered by the same walk |
| 1a | `docs/ops/MEDIC.md` Boundaries, new bullet | (none; the rule lives only in `CLAUDE.md` 6a as prose) | "The medic writes only to `medic/…` branches. `propose.js` refuses any other branch name and any write whose target is the default branch; the token's scope is not the control." |
| 2 | `docs/ops/MEDIC.md` "Escalations" | "go to `SUPPORT_EMAIL` … subject `[medic] <case> is red`" (one per case per 24 h) | One page per incident transition and one daily three-list report |
| 3 | `docs/ops/MEDIC.md` Boundaries, bullet 2 | "No deploy actions, ever — the deploy pipeline is not the medic's to touch … No workflow dispatch, re-run or cancel" | The deploy sentence stays word for word. Added: "The medic may ask the box executor to restart or re-run a unit on the executor's own root-owned allowlist. The web process never names a command; the executor refuses any unit not on the list, and the proxy, the database, sshd, the firewall, the deploy units, the web unit and the executor itself are refused by name whatever the list says. The deploy lock is the deploy pipeline's." Workflow dispatch, re-run and cancel stay forbidden |
| 3 | `tests/medic-surgeon.test.js` | describe title "the medic never merges, never deploys …"; comment "deploy, box access — none of it is the medic's" | The pattern and the walked directories are unchanged. The comment becomes "none of it is the web tier's". A new pin in `tests/medic-box-executor.test.js` covers `scripts/deploy/medic-exec.js`: one `execFile` with a fixed argv and no shell, the only verbs `restart` and `start`, the allowlist a literal file, the denied units refused by name, and no read of any path under the checkout or writable by the `gatetest` user |
| 3 | `infra/polkit/50-gatetest-restart-web.rules` | one user, one unit | **Unchanged.** The executor is its own root oneshot; the `gatetest` user gains nothing |
| 4 | `docs/ops/MEDIC.md:97,254,358` | arm or disarm with a raw SQL `INSERT` | a console action `medic.control.set`, step-up for a person, audited; the SQL stays documented as the break-glass path |
| 4 | `website/app/admin/medic/page.tsx:7` | "SELECT only: no repair is offered here" | the page lists actions and their audit rows; arming goes through the console action |
| 5 | `docs/ops/MEDIC.md` Boundaries, bullet 2 | "each rung proposes a draft PR and stops" | "each rung proposes a draft PR, follows it, and marks it ready for review when CI is green on its exact head. It never merges, approves or arms auto-merge." |

`CLAUDE.md` needs no rule rewritten: Usage Doctrine 6a ("the medic uses `medic/` branches only and yields to sessions"), rule 7, the merge contract and Forbidden 11 all hold under this design. When Stage 3 ships, the orchestrator adds one current-fact line naming the executor unit to the Cron paragraph of the Deployment Doctrine ("nothing but the box's systemd units fires the ticks" stays true; the executor is a box unit).

## 4. Staged execution (each stage its own PR, each with its control pair)

### Stage 1: two PRs, both switched on, no Craig item

The first draft had one PR of about 20 files. It is split, because the two halves fail differently and are measured differently: 1a only reads (a wrong probe is a wrong verdict), 1b writes queue rows (a wrong repair changes data). Each ships on ("Built means on"): neither spends money nor needs a new credential.

#### Stage 1a: the inventory, whole-site probes, the branch guard, readiness aligned

Files, exact:

- New: `scripts/ops/generate-site-inventory.js`, `scripts/ops/site-inventory-overrides.json`, `website/app/data/site-inventory.json`, `website/app/lib/medic/inventory.js`, `website/app/lib/medic/site-probes.js`, `tests/site-inventory.test.js`, `tests/medic-site-probes.test.js`, `tests/medic-branch-guard.test.js`.
- Changed: `website/app/lib/medic/cases.js` (`platform:readiness` judged by `computePlatformHealth`, one definition), `website/app/lib/medic/run.js` (sliced, concurrent, honours the abort signal, atomic claim, back-off, real `redSince`), `website/app/lib/medic/store.js` (the cursor as a `medic_controls` row, compare-and-set; the cooldown comment made true), `website/app/lib/medic/propose.js` (the branch guard), `website/app/lib/watch-tick-calls.js` (the medic cap sized for one slice), `website/app/api/watches/tick/route.ts` (pass the signal; `fetchJson` checks `res.ok` and has a timeout; the stale header line), `tests/medic-run.test.js`, `docs/ops/MEDIC.md`, `docs/ops/WORK-CLAIMS.md`.
- No migration: the cursor lives in the existing `medic_controls` table and verdicts in the existing case table.

The branch guard protects the proposer that exists today, armed or not. One function in `propose.js`, called before `createBranch` and again before every `upsertFile` and `openPullRequest`, refuses:

- a branch name that does not start with `medic/`, or that contains `..`, whitespace or a control character;
- a branch name equal to the resolved default branch, `main` or `master`;
- a pull request whose head is not that `medic/` branch.

A refusal returns `{ ok: false, reason }` and makes no host call. The test counts host calls: a `medic/surgeon/x` branch makes them, and `main`, `fix/x`, `medic/../main` and the default branch by its resolved name make none. A second test walks `website/app/lib/medic` and `website/app/lib/heal` and fails if any file but `propose.js` calls `createBranch`, `upsertFile` or `openPullRequest`, or imports or requires the host client's write surface at all (`gluecron-client`, `gluecron-bridge`, `github-bridge` or any module that re-exports them), so the guard cannot be walked around by reaching the client directly. The rungs receive the client only through `propose.js`.

The measurement that proves 1a:

1. `node scripts/ops/generate-site-inventory.js --check` exits 0, and the test prints 97 of 97 pages, 176 of 176 route files and every unit file with a probe class, with zero routes unclassified (re-counted on the PR's head; the numbers are generated, not typed).
2. On production after the deploy, `/api/medic/status` shows every inventory entry in one of three states within one 30-minute cycle, and no slice is reported `not_checked: no answer within … ms`.
3. Control pair for the probe: a page that renders its error boundary fails; a page that returns 200 with its marker passes; a route removed from the tree fails the staleness test; a route added with no classification fails the inventory test.
4. Control pair for the mount probe: the two tick routes are requested without a credential and answer 401; a test asserts no probe ever sends `CRON_SECRET` or the admin token.
5. Control pair for back-off: with a planted 20-minute-old queued row, the page and route slices report `not_checked: backing off`; with the row gone they run.
6. The branch-guard pair above.
7. Wall clock of `/api/watches/tick` before and after (Doctrine 14), and medic emails per day before and after.

Alongside 1a, as its own small PR because it is a security fix that should not wait on the inventory: `infra/systemd/gatetest-empire-smoke.service.d-20-harden.conf` (`User=gatetest`, `Group=gatetest`, `NoNewPrivileges=yes`, `ProtectSystem=strict`, matching its siblings) and a Known Issue recording the root unit. Measured by `systemctl show -p User gatetest-empire-smoke.service` answering `gatetest` on the box after the drop-in is installed, and the smoke still passing.

Retires: the hand-written case list as the only map; the serial sweep that cannot fit its cap; the detached over-budget sweep; the quiet-day red on `platform:readiness`; the read-then-insert sweep gate; a proposer that would write to any branch it was handed. Limit: unit entries read `not_checked` until Stage 3, and nothing is repaired yet.

#### Stage 1b: Tier 0a repairs on (GT-F.19)

Files, exact:

- New: `website/app/lib/medic/tier0.js`, `tests/medic-tier0.test.js`.
- Changed: `website/app/lib/medic/repair-registry.js` (the Tier 0a actions and their rows in the decision table), `website/app/lib/medic/run.js` (the attempt cap read from `medic_actions`), `website/app/lib/medic/store.js` (one query: attempts for an entry and action since a time), `docs/ops/MEDIC.md` (Boundaries bullet 3, section 3).
- No migration. Each Tier 0a action is idempotent, and the cap is two attempts per entry and action, 30 minutes apart, then a 24-hour lockout and a page, counted from `medic_actions`. Stage 1b does not depend on the Stage 2 table.

The measurement that proves 1b:

1. Control pair for the repair: a planted stuck `scan_queue` row is reclaimed, with a `medic_actions` row and a passing re-probe; a healthy running row beside it is untouched.
2. Control pair for the cap: with two failed attempts recorded inside the window, the third is refused and the case pages once; a repair that passes and is red again within the hour for the same entry counts as failed.
3. A test fails if `tier0.js` contains an `UPDATE scan_queue` or `DELETE` of its own: it calls the existing definitions and adds none.
4. On production: the count of `medic_actions` rows with a Tier 0a action and a passing re-probe, over the first week.

Retires: "no medic action changes anything"; the `queue:drain` red that only mails.

### Stage 2: incidents, caps, one report (no Craig item)

- Files: a migration in `website/migrations/schema/` (next free number at the time) for `medic_incidents`; new `website/app/lib/medic/incidents.js` and `report.js`; `store.js`, `run.js`, `repair-registry.js`, `heartbeat.js`; `website/app/admin/medic/page.tsx`; `website/app/api/medic/status/route.ts`; `docs/ops/MEDIC.md`.
- Measured by: medic emails per day (target: one report plus incident transitions); zero repairs beyond the cap in `medic_actions`; a planted database failure opens one incident, not one per dependent entry.
- Retires: `escalate` as a per-case daily mail; `not_checked` that never ages; the silent broken mail path.

### Stage 3: the box executor, Tier 0b (needs Craig's hands: section 9, item 1)

- Files: `scripts/deploy/medic-exec.js` and `scripts/deploy/medic-exec-allowlist.json` (the sources the root install copies); `scripts/new-box/install-medic-exec.sh`; `scripts/deploy/systemd/gatetest-medic-exec.service` and `.timer`; `infra/systemd/gatetest-medic-exec.service.d-20-harden.conf`; a migration for `medic_unit_status`, the pending-jobs view and the `gatetest_medic_exec` grants; new `website/app/lib/medic/box-actions.js`; one owner list beside `website/app/lib/control/jobs/registry.ts`; `website/app/lib/control/stores/heartbeats.ts`; `scripts/deploy/systemd/README.md`; `scripts/new-box/bootstrap.sh`; `tests/medic-box-executor.test.js`; `docs/ops/MEDIC.md`; `src/core/doctor.js` if a customer-facing path depends on it.
- Install: section 2.2.1. The operator takes a SHA from the host's merged main and, as root, fetches the installer over HTTPS from the host at that SHA into a root-owned file in a root-owned `mktemp -d`, compares its sha256, and runs `bash "$d/install-medic-exec.sh" <sha>`. The installer verifies the SHA and its own bytes against a fresh root-owned clone and copies from git objects in that clone only. The PR writes the literal raw-file URL into the runbook after fetching a known file with it, and puts the installer's sha256 in its description.
- `tests/medic-exec-install.test.js` (added to this stage's files) fails if: the installer reads the executor, the allowlist or a unit file from a working-tree path; it lacks the ancestor check or the self-byte check; it clones from a URL taken from the box's git config; the runbook's command does not fetch over `https://` with the protocol pinned; the runbook or the installer invokes git with `-C /opt/gatetest`, with `--git-dir` or `--work-tree` under it, or after a `cd` into it; or the installer's checkout comparison uses anything but a byte comparison.
- The PR also audits every unit file in `scripts/deploy/systemd/` and `infra/systemd/` for a root unit that runs code under `/opt/gatetest`, and lists each one it finds as a Known Issue with the drop-in that fixes it. For the allowlisted units and their drop-ins it also lists every `ExecStartPre=` and `ExecStartPost=`, every exec line with a `+` or `!` prefix (which runs with full privileges whatever `User=` says), `PermissionsStartOnly=` and `SupplementaryGroups=`. `tests/medic-box-executor.test.js` fails on a `+`-prefixed exec line, or `PermissionsStartOnly=yes`, in an allowlisted unit or any of its drop-ins.
- How it works: section 2.2.1. The executor is a root oneshot fired by its own timer, run from `/usr/local/lib/gatetest-medic/`. It reads pending rows as `gatetest_medic_exec`, validates each against its own allowlist, deny set and state file, runs one fixed `execFile`, writes the result and a status row for every listed unit, and exits.
- The pin, `tests/medic-box-executor.test.js`, fails unless: the source has exactly one process call and it is `execFile` with a literal program path and a two-element argv; there is no `exec(`, `spawn(`, `shell: true` or template string in an argument; the verbs are only `restart` and `start`; the allowlist is read from the one literal root-owned path and from nowhere under `/opt/gatetest`, the checkout or `process.cwd()`; `site-inventory.json` is never read; every deny pattern refuses its unit even when a test allowlist contains it; every allowlisted unit resolves, from the repository's unit files and drop-ins, to a `User=` that is present and not root; the executor asks systemd for the effective user before acting and refuses root or empty; a row with an unlisted unit, a glob, an argument, a path, an unknown kind, an age over 15 minutes or a third attempt inside the hour is refused and recorded; and the unit file's `ExecStart` names the installed path.
- Measured by: a deliberately stopped `gatetest-queue-drain` is running again in under 10 minutes with an audit row; an unlisted unit and each denied unit are refused on the box, not only in the test; with one allowlisted unit's drop-in removed on a test box, the executor refuses that unit as root-run; a third restart request inside the hour is refused from the executor's own state; unit entries on the board leave `not_checked`.
- Retires: "infer the ticks from queue activity"; the failed `gatetest-empire-smoke` that is "visible, not pushed" (it is now probed and paged; it is repaired only once its drop-in has shipped and it is on the allowlist).
- The code merges before the box step and reports `not_checked: executor not installed` until it is installed. A stale deploy lock stays a page to a person in this and every stage.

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

- Tiers 0a, 0b and 1 make no model call. The probes are about 273 loopback GETs per 30-minute cycle; Stage 1a measures the tick's wall clock before and after.
- Tier 2 uses the cheapest model that passes the control pair, under two ceilings: the server-key daily ceiling and the medic's own. Both are unset today; with them unset the code rungs stay refused.
- Box: one small root oneshot and its timer. No new service, no new dependency, no third party.
- Engineering: seven PRs. Stage 1a is the largest (the generator, the probes, the sliced sweep).

## 7. Risks and honest limits

- A loopback probe proves the app answers, not that the public door does. The outside estate probe keeps that job.
- A mount probe proves a write route is deployed and guarded, not that it works. The nightly end-to-end run keeps that job.
- The executor is root on the box. Its safety is where it is installed, the literal allowlist, the deny set, the fixed argv and its own attempt state (2.2.1); a bug there is a box-level bug, so its pin and its hardening drop-in ship in the same PR. A compromised web tier can still ask for a restart of one of seven listed units, at most twice an hour each, and each runs as the unprivileged user: that is accepted and stated.
- The install is only as trustworthy as the SHA the operator passes and the host it is fetched from. The installer proves the SHA is on the host's merged main and that its own bytes match that commit; picking the SHA from the host and not from the box is a human step.
- The installed executor can lag the repository, because installing is a hand step. The checksum in its status row makes the lag visible instead of silent.
- Back-off means a struggling box is probed less, exactly when a person most wants to know what is broken. The named cases keep running, and every skipped slice says so.
- A code repair is only as good as the gate and the review. That is the reason the medic never merges.
- "Instantly" is bounded by the tick: detection within one 30-minute cycle from Stage 1a, a repair attempt in the same slice for Tier 0a, and within the executor's timer period for Tier 0b.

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
| 1 | Read a commit SHA from the merged default branch on Merjax (not from the box). As root on the serving box: make a root-owned `mktemp -d` (0700); fetch `scripts/new-box/install-medic-exec.sh` at that SHA over HTTPS from the host into it (the literal URL is in the runbook); compare its `sha256sum` with the value on the Stage 3 PR; run `bash "$d/install-medic-exec.sh" <sha>`. Never run git inside `/opt/gatetest` as root. The installer checks the SHA and itself against a fresh root-owned clone, then installs the executor and its allowlist to `/usr/local/lib/gatetest-medic/` (`root:root`, 0755 and 0644), creates the state directory, and installs and enables `gatetest-medic-exec.service` and its timer. The deploy never does this. | Stage 3 | Boxes are his (`docs/ops/FEATURE-SWITCHES.md`, Notes); it is the only way root-run code changes |
| 1c | Install the empire-smoke hardening drop-in on the box once its PR merges (on a box built by `bootstrap.sh` the drop-in loop does it; on a hand-built box it is a copy and `systemctl daemon-reload`). Confirm with `systemctl show -p User gatetest-empire-smoke.service`. | the empire-smoke fix; later, adding that unit to the allowlist | A unit file on his box |
| 1a | Run the same step again, with the new SHA, whenever the executor or its allowlist changes on main. The board shows `not_checked: installed executor differs from main` until he does. | every later allowlist change | Same |
| 1b | Create the database role `gatetest_medic_exec` with a password only root can read (`/etc/gatetest-medic-exec/db.env`, 0600). Its grants arrive by migration. | Stage 3 | A credential on his box |
| 2 | Set `GATETEST_DAILY_API_BUDGET_USD` in the secrets panel (D-C; recommendation on record: 10 USD a day). | Stage 5 | Money (Boss Rule 9) |
| 3 | Set `GATETEST_MEDIC_DAILY_AI_BUDGET_USD` in the secrets panel (D-AE), after item 2 so the medic's cap sits under the ceiling. | Stage 5 | Money |
| 4 | Confirm the box's git-host token has write scope on `ccantynz/gatetest` and nothing wider (D-AE). The scope does not keep the medic off `main`; the Stage 1a guard does. | Stage 5 | He holds the account |
| 5 | Decide who merges an unattended medic PR: a standing reviewer and orchestrator, or himself. Until decided, medic PRs wait at "ready for review". | Stage 5 | A merge is a production deploy |
| 6 | Decide whether a destructive Tier 1 action may be approved from the ops app, or stays manual. | Stage 4 | Step-up is a person's act |

To add by the orchestrator (this PR touches only this file): these lines into `docs/ops/blocking-on-craig.json`, and plan items for Stages 2 to 6.

## 10. Not checked

- The live board: `/api/medic/status` needs the admin token. Which medic emails are actually sent was not confirmed; section 1.5 says "can mail", not "mails".
- The production `medic_controls` rows.
- `surgeon.js` and `fixer.js` were searched, not read line by line.
- Whether the diagnosis call is "the one gateway" the Zero-Trust invariants name (a Stage 5 precondition).
- The effective user of each unit on the live box. The table in 2.2.1 is what the repository's files say; whether every drop-in is installed on the serving box was not read, which is why the executor checks at run time.
- Whether any root unit other than empire-smoke runs code under `/opt/gatetest`; only the allowlist candidates were read. The Stage 3 audit covers the rest.
- The raw-file URL shape on Merjax, and whether the host shows a checksum or blob id for a file at a commit. Stage 3 measures both and writes them into the runbook.
- Which GETs beyond the listed floor change state: every `route.ts` exporting `GET` is read in Stage 1a before it is classified.
- Whether Merjax offers a branch-scoped token or branch protection that could back the `medic/` guard; the design does not depend on either.
- Whether `/api/badge` records a request on every GET or only on some; it is mount-probe-only until read.
- Callers of each Stage 6 deletion candidate.
- The live readings in 1.4 are a day old and were not re-taken.
- Whether the next free schema migration number is still free when Stage 2 opens.
