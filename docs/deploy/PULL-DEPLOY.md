# Pull-based deploy — the box deploys itself

**Last updated:** 2026-12-16 (verified current against `scripts/deploy/`, including per-invocation `mktemp` response-body isolation in `tick.sh`, the GT-3.9 break-glass deploy verifier & runbook, `gatetest-retention.timer` for GT-4.1, and the isolated staging blue/green & rollback tooling in `docs/deploy/STAGING-SAZVO-AND-ROLLBACK.md`).

> **Box 161 is retired (measured 2026-11-21) and its layout is removed from the repo.**
> It was destroyed; production is `gatetest-1`, which restarts the single
> `gatetest-web` unit **in place** (Caddy retries the upstream across the gap),
> with the app on loopback. The blue/green restart, the Traefik proxy-switch
> script, the per-port web template and the `10.0.1.1` defaults were deleted on
> 2026-11-21; this file no longer describes them except in the dated history
> at the end. The `gatetest-empire-smoke` box timer was removed too: the
> estate probe runs from `.gluecron/workflows/estate-probe.yml`.

> **Why this exists:** Box 161 closed public SSH (port 22) on 2026-09-16 as
> part of estate hardening ("CI keys never get a shell"). Before that,
> `.github/workflows/deploy-box.yml` SSHed a GitHub-hosted runner onto the box
> and ran `scripts/deploy/deploy-on-box.sh` there. With port 22 closed, every
> run of that path ends `ssh: connect to host … port 22: Connection timed
> out` — nothing inbound can reach the box any more, by design, permanently.
>
> The fix is not to re-open 22. It is to flip the direction: the box now
> **pulls**. A systemd timer on the box, `gatetest-pull-deploy.timer`, runs
> `scripts/deploy/pull-deploy.sh` every 5 minutes. It checks `origin/main` and,
> if it has moved, deploys itself using `scripts/deploy/deploy-on-box.sh` —
> exactly the same deploy script the old SSH path ran, unchanged. The common
> case (nothing new since the last tick) costs one `git fetch` and nothing
> else: no build, no restart, no work.

**Status (2026-09-19 historical note):** the box was recovered manually over the mesh at 15:02Z (`DEPLOY_RECOVER=1 bash scripts/deploy/deploy-on-box.sh`, see "How recovery differs" below) — clean on `main` at `4b63bada`; the first timer tick then sees `up to date` and does nothing.

## "Up to date" ignores the deploy script's own dirty files

Every real deploy leaves the tree with a handful of tracked files modified — `deploy-on-box.sh`'s own `SELF_DIRTIED` list: `package-lock.json`, `website/package-lock.json`, `website/app/data/build-info.json`, `website/app/data/changelog.json` (confirmed present after the 2026-09-19 15:02Z recovery deploy), and since 2026-10-15 `website/app/data/fp-ledger-stats.json` (the prebuild regenerates it from `docs/precision/retractions.json`; on a consistent checkout the bytes are identical, so it is listed for the day they are not). `pull-deploy.sh`'s up-to-date fast path judges "nothing to do" **purely by comparing commits** (`git rev-parse HEAD` vs `git rev-parse origin/main`) — it never runs `git status` and never treats a dirty tree as a reason to deploy or to refuse. Working-tree cleanliness is `deploy-on-box.sh`'s own job (`SELF_DIRTIED` in that script), and it only runs at all once `pull-deploy.sh` has already decided `origin/main` moved. `tests/pull-deploy.test.js` pins this: a box with exactly those four files dirty and `origin/main` unchanged still reports `up-to-date` and never invokes the deploy script.

## Security model — read this before installing

The box is a single-product box (`gatetest-1`; the retired box 161 hosted other products). **Whoever can land a commit on this repo's
`main` effectively gets root on the box the moment this timer runs it** — the
timer runs as root (see "Recommended hardening" below) and executes whatever
`scripts/deploy/deploy-on-box.sh` says to do, straight from `origin/main`.
That is not a new risk pull-deploy introduces — the old SSH path had the exact
same property, just triggered from the other direction — but a timer that
polls unattended every 5 minutes deserves the guardrails spelled out, not
assumed.

**What actually stands between a contributor and the box today:** branch
protection on `main` — four required status checks (`Test + Build`,
`Pre-Merge Sweep`, `GateTest Quality Gate`, `GateTest Full Scan`) and no force
pushes allowed. Nobody merges to `main` without all four green, and nobody
rewrites `main`'s history once merged. `pull-deploy.sh`'s own checks below are
a **box-side backstop behind that gate, not a substitute for it** — they
protect against the gate being reconfigured, a compromised token that can
still push (but not force-push) to `main`, or `origin` on the box being
pointed somewhere else by mistake or by an attacker with disk access.

Before running anything piped from git, `pull-deploy.sh` refuses unless:

1. **`origin` is the expected repository.** `git remote get-url origin` must
   normalize to `https://github.com/crclabs-hq/GateTest` (the `https://` and
   `git@github.com:` forms both match, `.git` suffix optional) or, since
   2026-10-08, to `https://gluecron.com/ccantynz/gatetest` (see "Deploying
   from Merjax (formerly Gluecron)" — that origin adds a CI check the GitHub one does not
   need). A remote
   pointed anywhere else — deliberately or by mistake — is refused with
   `origin remote is not the expected GateTest repository`, before any
   network call. (Overridable only by `PULL_DEPLOY_EXPECTED_ORIGIN`, which
   exists solely so `tests/pull-deploy.test.js` can point it at a throwaway
   repo — there is no operational reason to set it on the box.)
2. **`origin/main` is a fast-forward of the commit already deployed.** A
   force-pushed or rewritten `main` — which branch protection already
   forbids, but a backstop assumes the front stop can fail — is refused with
   `origin/main is not a fast-forward of the deployed commit` rather than
   deployed silently.

Both failures write `result: "failed"` to the status file with the reason,
and neither ever runs `scripts/deploy/deploy-on-box.sh`.

**Next step if the estate wants more than branch protection:** commit-signature
verification (`required_signatures` on the branch protection rule, or
`pull-deploy.sh` calling `git verify-commit` on `origin/main` before
deploying). Not implemented here — flagged for Craig, since it changes what a
contributor's local git setup must do to land a change at all.

## Deploying from Merjax

The box pulls `https://gluecron.com/ccantynz/gatetest` and deploys a commit
only after Merjax's merge gate (`.gluecron/workflows/ci.yml`, "CI — merge
gate") has passed on that exact commit.

**One credential.** The box holds one Merjax credential: a read-only
**deploy token** (`gcdt_…`) for `ccantynz/gatetest`, in
`/etc/gatetest/gluecron-ci-read.token` (root only). It is used twice:

- `git fetch` reads the file through a git credential helper (username
  `deploy`, password = the file). The token is never in `.git/config`, the
  remote URL, a command argument or the journal.
- `pull-deploy.sh` sends it to Merjax's runs API as a Bearer token on
  curl's stdin. Merjax accepts a deploy token there for exactly three
  reads of its own repository's CI runs. Every other route and every other
  repository is refused (Merjax PR #6842, `src/lib/deploy-token-api.ts`).

**What `pull-deploy.sh` does on a Merjax origin**, after the provenance
checks in "Security model":

1. It asks
   `GET /api/v2/repos/ccantynz/gatetest/actions/runs?head_sha=<new main>&per_page=100`
   whether the gate passed on **exactly** that commit
   (`scripts/deploy/gluecron-ci-verdict.js`). Only runs named exactly like the <!-- retired-ok: compatibility name -->
   merge gate count: the name is the `name:` of `.gluecron/workflows/ci.yml` <!-- retired-ok: compatibility name -->
   at that commit (one definition, never typed twice), and
   `PULL_DEPLOY_GLUECRON_WORKFLOW` selects another workflow file or a run <!-- retired-ok: compatibility name -->
   name. Other workflows' runs on the commit never count either way. (Not the
   per-workflow `.../workflows/ci.yml/runs` route: Merjax resolves that
   basename to a deleted workflow record with no runs, which stalled every
   deploy from 2026-11-24 02:22Z.) Status and conclusion must both
   be `success`. A skipped run, a cancelled run or a run on another commit
   does not count.
2. **Green:** it deploys that commit, pinned. `deploy-on-box.sh` gets
   `PULL_DEPLOY_TARGET_COMMIT=<sha>`, so main moving during the check cannot
   deploy an unchecked commit (exit 14 if the pin is not on `origin/main`).
3. **Red:** `result: "failed"`, and the reason names the run. Production stays
   where it is.
4. **Queued, running or no run yet:** `result: "waiting-for-ci"`, exit 0, and
   it checks again next tick. After `PULL_DEPLOY_CI_MAX_WAIT_MIN` (default
   180) minutes with no verdict, the result becomes `failed`.
5. **No token, API unreachable, or an answer that is not a runs list:**
   `failed` with the reason. The box never deploys anyway.

### The box-side switch (Craig runs these; an agent never does)

**Before you start (browser, one minute):** open
`https://gluecron.com/ccantynz/gatetest/settings/keys`. Under **Deploy tokens
(HTTPS)**, enter the title `prod deploy box` and choose Expires **No
expiration**. Leave **Allow write access** unticked and press **Create deploy
token**. Copy the `gcdt_…` value; it is shown once.

Run the commands below in order. The token is pasted into a `cat` on the box,
so it travels inside the SSH session and is never a command argument or a
chat message.

```bash
# 0. The box runs the Merjax-aware pull-deploy.sh.
#    You should see:  2   and then   9b42cb6 2026-10-12   (or a later commit/date).
ssh jarvis "grep -c gluecron_ci_gate /opt/gatetest/scripts/deploy/pull-deploy.sh; sudo git -C /opt/gatetest log -1 --format='%h %cs'"

# 1. Put the deploy token on the box, root only. Run this, paste the gcdt_
#    value, press Enter, then Ctrl-D.
#    You should see:  gcdt_
ssh -t jarvis "sudo install -d -m 700 /etc/gatetest && sudo sh -c 'umask 077; cat > /etc/gatetest/gluecron-ci-read.token' && sudo cut -c1-5 /etc/gatetest/gluecron-ci-read.token"

# 2. Point the checkout at Merjax. git reads the same token file through a
#    credential helper. Then check the switch is a fast-forward of what is
#    deployed.
#    You should see git's fetch lines, then:  FAST-FORWARD-OK
ssh jarvis 'cd /opt/gatetest && sudo git config --replace-all credential.https://gluecron.com.helper "!f() { test \"\$1\" = get || exit 0; echo username=deploy; printf password=; tr -d \"[:space:]\" < /etc/gatetest/gluecron-ci-read.token; echo; }; f" && sudo git remote set-url origin https://gluecron.com/ccantynz/gatetest.git && sudo env GIT_TERMINAL_PROMPT=0 git fetch origin main && sudo git merge-base --is-ancestor HEAD origin/main && echo FAST-FORWARD-OK'

# 3. Run one tick by hand and read what it decided. A deploy takes a few minutes.
#    You should see one JSON line with "result":"deployed", "waiting-for-ci"
#    (the gate is still running on the newest commit) or "up-to-date".
ssh jarvis "sudo systemctl start gatetest-pull-deploy.service; tail -n1 /var/lib/gatetest/pull-deploy-status.json"
```

**If something else appears:**

- **Step 0 prints `0`, or a date before 2026-10-11:** the box's script does not
  know Merjax yet. Do steps 1 and 2. Then, before step 3, run
  `ssh jarvis "cd /opt/gatetest && sudo git merge --ff-only 9b42cb6"`; you
  should see `Fast-forward`. That moves the checkout to a commit that has the
  Merjax-aware script. The next tick deploys Merjax's main.
- **Step 2 stops before `FAST-FORWARD-OK`:** `Authentication failed` means the
  token in step 1 was mistyped; re-run step 1. No `FAST-FORWARD-OK` after a
  good fetch means Merjax's main does not contain the deployed commit. Stop
  and ask for it to be fixed.
- **Step 3 says `HTTP 401`:** the token was revoked or mistyped, or Merjax
  does not accept deploy tokens on the runs API yet (PR #6842 not live).
  **`HTTP 403`:** the token belongs to another repository. **`HTTP 404`:**
  the repository or workflow is not readable with this token.

From then on a change reaches production by merging to Merjax's main and
passing the merge gate. The 5-minute timer does the rest.

## One-time install (someone with mesh access to the box, as root)

Three commands, from a checkout at `/opt/gatetest` (or `GATETEST_APP_DIR`):

```bash
cd /opt/gatetest
git pull   # make sure this file's changes are actually on the box first
sudo scripts/deploy/install-pull-deploy.sh
```

The installer copies the pull-deploy unit files into `/etc/systemd/system/`, runs `systemctl daemon-reload`,
enables and starts the timer, and prints
`systemctl list-timers gatetest-pull-deploy.timer` so you can see it scheduled
immediately. The timer (like the tick and watches timers) carries
`OnActiveSec=1min`, so enabling it on a box that is already running starts the
cycle within a minute. Without it, `OnBootSec` has already passed and
`OnUnitActiveSec` waits for a first run that never comes: on 2026-11-03 gatetest-1
showed the timer active with no next run. It is idempotent — re-run it any time a later commit ships an
updated unit file or a fixed `pull-deploy.sh`. It refuses to run as anything
but root, and it never touches `ufw`, `ssh`, or `tailscale` — those are
estate-managed and out of scope for a repo-shipped script. It does **not**
install or touch the web unit: that is `infra/systemd/gatetest-web.service`,
placed by `scripts/new-box/bootstrap.sh`.

The app's other timers are not installed by this script: `gatetest-tick.timer`, `gatetest-watches.timer`, `scripts/deploy/systemd/gatetest-self-scan.timer` (on a 15-minute timer, runs `scripts/self-scan-if-stale.js` as its own sandboxed unit with the vault's `platform.env`: scans and publishes only when the served commit has no published self-scan; `bootstrap.sh` installs it on a new box, an existing box needs the README install block once), `scripts/deploy/systemd/gatetest-digest.timer` (POSTs `/api/digest` with the `CRON_SECRET` bearer; one digest per repository per ISO week), `scripts/deploy/systemd/gatetest-patch-floors.timer` (daily at 03:17, writes the patch-SLA floors to `/var/lib/gatetest/patch-floors.json`, outside the tree a deploy resets; a failed fetch writes nothing and turns the unit red; `bootstrap.sh` installs it on a new box, an existing box needs the README install block once), `scripts/deploy/systemd/gatetest-retention.timer` (GT-4.1: daily at 02:41 with `Persistent=true` and `RandomizedDelaySec=10min`, runs `scripts/ops/run-retention-purge.js --live` as `gatetest` using `/opt/gatetest/website/.env.local` for bounded deletes from `website/app/lib/retention-policy.js`; `bootstrap.sh` installs and enables it on a new box, an existing box needs the README install block once), and, since ADR-012 (2026-11-04), `gatetest-estate-sweep.timer`, which POSTs `/api/estate/sweep` with the `CRON_SECRET` bearer at 03:30 UTC (`OnCalendar`, `Persistent=true`, so a box that was down then sweeps on boot) and enqueues one scan per repo in `website/app/data/estate-repos.json`. They are listed and enabled in `scripts/deploy/systemd/README.md`, which also covers `gatetest-queue-drain.service` (GT-F.120): the long-lived driver that asks `/api/scan/worker/tick` again the moment a job was claimed, so a scan starts within seconds, not at the next 2-minute tick. It is installed by the same `cp` and started with `systemctl enable --now gatetest-queue-drain.service`; `gatetest-tick.timer` stays as the sweeper and backstop. Neither is touched by `install-pull-deploy.sh`; on `gatetest-1`, `scripts/new-box/bootstrap.sh` installs them and `verify-host.sh` checks them.

**The tick scripts never put the secret in a process's arguments.** `scripts/deploy/tick.sh` (the 2-minute and 5-minute timers) hands the `CRON_SECRET` bearer header to `curl` on stdin as a config line (`curl -K -`), the same way `pull-deploy.sh` does for its deploy token, because a process's arguments are readable by every local user through `ps` and `/proc/<pid>/cmdline` (a read-only `ps` on `gatetest-1` on 2026-11-15 showed the secret that way). If you hand-run the tick, do not `curl -H "Authorization: Bearer ..."` on the command line; `tests/tick-secret-not-in-argv.test.js` pins the script. **A tick waits out a web restart.** The restart at the end of a deploy refuses connections for a few seconds. `tick.sh` retries a refused connection (curl exit 7) or a 502/503/504, up to `GATETEST_TICK_ATTEMPTS` calls (default 5) with a doubling wait from `GATETEST_TICK_BACKOFF` seconds (default 2), about 30 s of waiting, then fails once with a clear message. Every other answer is final: a timeout or an empty reply may have left a scan running, and retrying a 401 would hide a bad secret (`tests/tick-retry.test.js`).

## Restarts are in place, behind Caddy

`gatetest-1` runs one web unit, `gatetest-web`, bound to `127.0.0.1:3000`
(`infra/systemd/gatetest-web.service`). A deploy restarts it in place
(`deploy-on-box.sh`'s own systemd restart, after the drain step below) and a
secrets apply does the same through `scripts/deploy/blue-green-restart.sh`
(the file keeps its historical name; it is now just `systemctl restart
gatetest-web`). Caddy retries the upstream for a few seconds
(`lb_try_duration` in `infra/caddy/Caddyfile`), which covers the gap.
Zero-downtime artifact promotion is ADR-001 stage 4. Where the box's own scripts
reach the app (the unit binds the same address; `tests/doc-truth.test.js` reads
both):

| Var | Default | Meaning |
|---|---|---|
| `GATETEST_TICK_BASE` | `http://127.0.0.1:3000` | base URL `tick.sh`, `queue-drain.js` and `deploy-drain.js` call; the drop-ins in `infra/systemd/` pin it |

History: issue #663
added a blue/green restart for box 161's Traefik front door; that box was
destroyed and the code (the proxy-switch script, the per-port web template,
the blue/green branch) was removed on 2026-11-21.

**What a stop does to a running scan.** Hosted scans run inside the web
process's tick request, so stopping the unit used to kill a scan mid-run and
leave its row `running` until `reclaimStuck` found it ten minutes later. The
web unit (`infra/systemd/gatetest-web.service`) sets `KillSignal=SIGTERM` and
`TimeoutStopSec=30` (systemd's default is 90 s), and states
`KillMode=control-group` so SIGTERM reaches next-server itself, not only npm,
and no next-server outlives a stop. A drop-in still overrides any of these, so
`systemctl cat gatetest-web` on the box is the truth: on 2026-11-19 the live
unit still waited 90 s, because the installed unit was older than these files.
On SIGTERM `website/app/lib/scan-shutdown.js` stops the worker claiming new jobs, waits
up to 10 s for scans about to finish, then hands every scan still running back
to the queue (`releaseForShutdown`: queued, due now, slot freed, attempt not
consumed) and exits; SIGKILL follows only if the process is still alive after
30 s. Its registry of running scans lives on `globalThis` (one per process):
Next bundles `instrumentation.ts`, which installs the handler, apart from the
route handlers, which call `track()`. Until 2026-11-19 each bundle had its own
copy of the module, so the handler saw no scans, released nothing, never exited,
and every restart orphaned the running scans until SIGKILL (PR 9270). A row whose worker died without that hand-back is still reclaimed by
`reclaimStuck`, but it now goes to the back of the line: `next_run_at` is
pushed out 60 s x 2^(attempts-1), capped at 480 s (1, 2, 4, 8 min), so a job
that kills its worker cannot hold the head of the queue. The medic's bound on
how long a secrets apply may take (`website/app/lib/medic/cases.js`) is the
pull-deploy lock wait plus this `TimeoutStopSec`, both read from the repo by
`tests/helpers/deploy-apply-waits.js`.

**The client IP depends on the front door.** Every per-IP limit and the admin
lockout key on `lib/client-ip.js`, which reads X-Forwarded-For from the
RIGHT and skips `GATETEST_TRUSTED_PROXY_HOPS` proxies (default 1: Caddy
alone, DNS-only in front). Caddy appends the TCP peer it accepted, so the
last entry is the client no matter what the client sent. **Any change to the
front door changes that number in the same step:** a second proxy of ours
that appends (or a CDN proxying turned on) → `GATETEST_TRUSTED_PROXY_HOPS=2`,
or list its ranges in `GATETEST_TRUSTED_PROXY_CIDRS`; a replacement of Caddy
→ still 1. Too low a number keys every request on the proxy's own address
(one shared bucket); too high lets a client choose its key again. The
accepted range is 1–16 (there is no 0: route handlers have no socket, and
with no proxy Next fills the header itself). When the computed key is
loopback, private, CGNAT, link-local, unique-local or `unknown`, the app logs
`[client-ip] … GATETEST_TRUSTED_PROXY_HOPS / GATETEST_TRUSTED_PROXY_CIDRS …`
once per kind — in production that line means the number no longer matches
the front door. Limits and the lockout key IPv6 clients on their /64; audit
rows keep the full address.

## The unit file: the deploy keeps the web unit equal to the checkout's (2026-11-23)

The web unit (`infra/systemd/gatetest-web.service`) carries the memory budget the engine child processes assume: `NODE_OPTIONS=--max-old-space-size=640`, `MemoryHigh=2560M`, `MemoryMax=2816M`, `OOMPolicy=continue` (`website/app/lib/scan-memory-budget.js` is the one home of the numbers; the unit's comment and `tests/scan-oom-isolation.test.js` carry the arithmetic for both units). It used to be installed only by `scripts/new-box/bootstrap.sh`, so a deploy could run new code under the old limits. The `units` step (`scripts/deploy/sync-units.sh`, between the swap and the drain) compares the installed unit and its drop-ins with the checkout's:

- **Equal:** nothing happens (`[units] in sync`), no reload.
- **Different and the deploy may write unit files (root):** each file is checked with `systemd-analyze verify` when the box has it (a refusal installs nothing: exit 12), installed to a temporary name and renamed (mode 0644, root:root, the bootstrap's own `put`), then ONE `systemctl daemon-reload`, then the normal restart. An install or reload that fails stops the deploy before the restart with the old unit in place: exit **22**.
- **Different and the deploy runs as the unprivileged `gatetest` user (the box today, ADR-009):** it cannot, by design: `infra/polkit/50-gatetest-restart-web.rules` grants restart, start and stop of the one unit and no unit-file change, because letting the deploy user rewrite a unit root runs would be a privilege escalation. This is reported as `units: NOT CHECKED` and the deploy goes on.

**Required order for the engine-child change (KI 221): an operator applies the unit on the box BEFORE the code that needs it is merged and deployed:** `sudo bash /opt/gatetest/scripts/deploy/sync-units.sh apply` (`check` exits 10 while it differs; `/api/platform-status` `memory.unitApplied` reads `true` once the live `memory.max` and `memory.high` equal the unit's). Measured on the box 2026-11-23 (read-only): the old unit is `OOMPolicy=stop` with `MemoryHigh` 1536M and `MemoryMax` 2G, the web process RSS is 1,210 MB with a 2,003 MB default heap limit, `memory.high` has fired 18,577 times.

**What the box does before and after the unit is applied.** The plan is re-made from the process's own cgroup (`/proc/self/cgroup`, then that directory's `memory.max` and `memory.high`, the smallest of it and its parents) and the web process's measured RSS at every scan start (`scan-memory-live.js`), and it keeps the planned peak under 92% of `memory.high`:

| | old unit (1536M / 2G, web RSS 1,210 MB) | new unit (2560M / 2816M, web RSS planned 704 MB) |
|---|---|---|
| web process planned | 1,338 MB | 832 MB |
| engine child heap | none fits (92% of 1,536 = 1,413): scans are deferred (`engine:memory-budget`, retried) | 512 MB each, 2 at once |
| planned peak | 1,338 MB | 2,240 MB, under 2,355 (92% of 2,560) |
| left of the 3,910 MB host | 1,862 MB (limit 2G) | 1,094 MB (limit 2,816M) for PostgreSQL, Caddy, the OS and the deploy build |

The new unit's web RSS under the 640 MB heap cap is not measured (planned as the cap plus 192 MB); the plan reads the real RSS at each scan and shrinks the child heap, then runs one child at a time, then defers, if the web process has grown. When the limit cannot be read, or the planned peak would pass `memory.high`, ONE child runs at a time. On the old unit an OOM kill of a child would stop the whole service (`OOMPolicy=stop`): that is why the unit is applied first. A deploy restart signals the whole control group; the child ignores SIGTERM and ends when the web process closes its stdin, and a scan that was running is handed back with its attempt by the shutdown (`scan-shutdown.js`), not consumed as a crash.

## The drain step: a deploy waits for running scans (2026-11-20)

Hosted scans run inside the web process (a tick request, 240 s budget, 4-5 min in practice), so a
`systemctl restart gatetest-web` used to throw away the one or two scans in flight. Measured on
`gatetest-1`, 2026-11-20: restarts at 20:23, 20:59, 21:14, 21:34 and 21:55Z, both queue-drain lanes
`ECONNRESET` in the same second each time.

`deploy-on-box.sh` now runs `step drain` between the swap and `step restart`:

1. `node scripts/deploy/deploy-drain.js wait` writes the drain flag `/var/lib/gatetest/draining`
   (epoch seconds; `GATETEST_DRAIN_FILE` overrides). While it exists `runWorkerTick` claims nothing
   new (`draining: true`, `claimed: false`; the drain lanes idle). The flag is a file, not process
   memory.
2. It polls `GET /api/scan/worker/running` (CRON_SECRET bearer, from the box) every 5 s until the
   count is 0, **hard cap 300 s**. At the cap it logs `CAP: ...` and the restart goes ahead; the
   scans still running are handed back by the SIGTERM release (below).
3. Fail-open and loud: a missing secret, an unwritable flag, an unreadable count (the route is
   absent on the first deploy that introduces it) prints `NOT CHECKED` and restarts at once. The
   whole step runs under `timeout 330` and can never fail the deploy.
4. The flag is cleared right after the restart, and by an `EXIT` trap if the deploy dies first. A
   flag nobody cleared is ignored once older than 360 s (`website/app/lib/scan-drain.js`), so a
   leftover can never stop the queue for longer than that. `GATETEST_DRAIN_ON_DEPLOY=0` skips the step.

**A scan the restart still kills** (cap reached, or SIGKILL): `scan-shutdown.js` hands every running
scan back on SIGTERM (10 s grace) through `releaseForShutdown`: status `queued`, the attempt given
back (a deploy never counts towards `MAX_ATTEMPTS`), `next_run_at` left as it was so the row keeps
its place and the first tick after boot claims it before newer rows. Only the claim token's own
attempt can release, so a process whose scan already finished releases nothing and the row is never
run twice. If even that fails (process SIGKILLed after the 30 s `TimeoutStopSec`), `reclaimStuck`
recovers it after `STUCK_RUNNING_MINUTES` (the 240 s scan budget plus 6 min = 10 min) and requeues it
behind a 1-minute backoff (`RECLAIM_BACKOFF_BASE_SECONDS`); its slot frees after 90 s
(`SLOT_STALE_SECONDS`). Tests: `tests/deploy-drain.test.js`, `tests/scan-queue-deploy-recovery.test.js`.

## Build in staging, then swap — no more 500s during the build (2026-10-04)

The in-place restart is short; the *build* window is the long one: the live
process serves the checkout's `website/.next`, and
`deploy-on-box.sh` used to run `npm run build` straight into it. For the
whole build the live process answered **HTTP 500 for every
`/_next/static` chunk** — the HTML loaded, its JavaScript and CSS did not.
A live crawl of gatetest.io hit 31 of them during the 00:40Z deploy on
2026-10-04; locally, an in-place build returned 500 for a chunk on 58 of
60 seconds.

`deploy-on-box.sh` now builds with `NEXT_DIST_DIR=.next-staging`
(`website/next.config.ts` reads it; unset everywhere else, so it is `.next`),
refuses to swap if the build wrote no `BUILD_ID`, then:

1. copies the serving build's hashed `static/` files into the new build
   (never overwriting; files older than seven days are pruned so `static/`
   does not grow for ever) — a page the old process rendered, a tab left
   open across the deploy still finds its own chunk names;
2. renames `.next` → `.next-prev` and `.next-staging` → `.next`;
3. restarts as before.

Verified locally against a running `next start`: 0 non-200 responses on a
page and its chunk across the whole staged build and swap (35 probes), and
routes the old process had not yet loaded still answered 200 before the
restart. `website/tsconfig.json` already lists the `.next-staging` type
paths, so a staging build does not rewrite a tracked file (the dirty-tree
check, exit 11); `.next-staging/` and `.next-prev/` are gitignored.
`tests/deploy-build-swap.test.js` runs the script's own swap block.

## The build's Node floor (2026-10-25)

The box builds with its **own system Node**, not a pinned one. On 2026-10-25
PR 6987 put a generator that needs Node 22.15+ (`module.registerHooks`) in
the website `prebuild`, and every production deploy failed for an hour
("deploy-on-box.sh exited 1") while the repository declared only
`engines ">=20"` and nobody had measured the box's Node.

Now:

- `deploy-on-box.sh` step `toolchain` (before `build-lock`, before any
  install) prints `[deploy] toolchain: node <v>, npm <v>` and **exits 17**
  when that Node is below `website/package.json` `engines.node` (which must be
  exactly `>=X.Y.Z`; any other shape, or an unreadable Node, is also 17). The
  floor is read from the checkout it just synced to, so the commit being
  built declares what it needs.
- A commit with **no** `engines.node` (every commit before PR 7013) is not
  refused: the step prints `[deploy] toolchain: no engines.node in this
  commit — floor not checked` and builds, and the status line records
  `nodeFloor: "unchecked"`. Refusing those blocked every rollback to them
  (review of PR 7013). Only a *missing* field is waved through — no
  `engines`, or an `engines` object without `node`. A *present* but malformed
  one (`"^20"`, `null`, an `engines` that is not an object) or a
  `package.json` that cannot be read is still exit 17: a real config error,
  so the step stays fail-closed.
- A successful build writes `GATETEST_BUILT_TOOLCHAIN` (`node=`, `npm=`)
  beside `GATETEST_BUILT_COMMIT`; it moves with the build through the swap.
- `pull-deploy.sh` adds four fields to the status line, and
  `/api/platform-status` returns them under `lastPullDeploy` (version strings
  or null, nothing else from the environment): `buildNode` / `buildNpm` (what
  made the build on disk) and `deployNode` / `deployNpm` (what the last
  deploy attempt ran with, carried from tick to tick, so a refused or failed
  build still names the box's Node). Plus `nodeFloor`: the floor the last
  attempt checked its Node against (`"20.9.0"`), `"unchecked"` when that
  commit declared none, or null when no attempt has said.

**Why the floor is `>=20.9.0`** (`website/package.json`, private — the
published CLI's root `engines` stays `>=20.0.0`, since the CLI does not run
the website build). Measured 2026-10-25 by building this repository the way
the box does (`npm run prebuild`, then `NEXT_DIST_DIR=… npm run build
--ignore-scripts`) under the official nodejs.org linux-x64 tarballs, each
checked against its `SHASUMS256.txt`:

| Node (npm) | prebuild | next build |
|---|---|---|
| v20.8.1 (10.1.0) | exit 0 | **exit 1**: `You are using Node.js 20.8.1. For Next.js, Node.js version ">=20.9.0" is required.` |
| v20.9.0 (10.1.0) | exit 0 | exit 0, `BUILD_ID` written |
| v20.10.0 (10.2.3) | exit 0 | exit 0 |
| v20.11.0 (10.2.4) | exit 0 | exit 0 |
| v20.18.0 (10.8.2) | exit 0 | exit 0 |

A fresh `npm ci` of the root and of `website/` under v20.9.0 / npm 10.1.0
exits 0 (one `EBADENGINE` warning, for `eslint-visitor-keys`, a lint-only
dependency the deploy never runs). The binding constraint is Next 16's own
`engines.node` (`>=20.9.0`). The build-time scripts were read for newer
APIs: the prebuild chain (`generate-build-info.js`, `generate-changelog.js`,
`generate-fp-ledger-stats.js`) uses only `fs`, `path` and `child_process`;
`next.config.ts` uses `import.meta.dirname` (Node 20.11 natively), but Next
compiles the config itself, and the v20.9.0 and v20.10.0 builds pass. The
Node-22.15 generator is no longer in the build (PR 6993). `tests/pull-deploy.test.js`
fails if the installed Next ever declares a higher floor than ours.

## Recommended hardening: run as non-root

**Today's default is `User=root`**, because `/opt/gatetest` is root-owned and
`deploy-on-box.sh` needs root to `systemctl restart gatetest-web`. That
matches every deploy that has ever touched this checkout (the old SSH path
also ran as root on the box) — it is not a regression, but it is not the
end state either, especially on a box that hosts other products.

**Before enabling this timer on a shared box**, consider migrating to a
dedicated non-root `gatetest` user:

1. `chown -R gatetest:gatetest /opt/gatetest` (create the user first if it
   does not exist: `useradd --system --home /opt/gatetest gatetest`).
2. Grant exactly the one privileged operation the deploy needs — the restart —
   via a narrow sudoers rule, not a shell:
   ```
   # /etc/sudoers.d/gatetest-pull-deploy
   gatetest ALL=(root) NOPASSWD: /usr/bin/systemctl restart gatetest-web
   ```
   `deploy-on-box.sh`'s restart step would need to call
   `sudo systemctl restart gatetest-web` instead of `systemctl restart
   gatetest-web` for this to work — that script is out of scope for this
   change (see the PR that shipped pull-deploy: it touches only the files
   listed there) and is a **follow-up**, not something this installer does
   silently.
3. Change `User=root` to `User=gatetest` in
   `scripts/deploy/systemd/gatetest-pull-deploy.service` and re-run
   `install-pull-deploy.sh`.

The installer never performs any of these three steps itself — ownership
changes and sudoers rules are exactly the kind of privileged, once-per-box
decision that should be made deliberately by whoever has root, not embedded in
a script that runs unattended every 5 minutes.

## Seeing the last result

**Status file** — one line of JSON, `at` / `before` / `after` / `result`
(`up-to-date` | `deployed` | `failed` | `waiting-for-ci`, the last only on a
Gluecron origin) / `reason`, plus (2026-10-25) `built` (the commit of the
build on disk, from the `website/.next/GATETEST_BUILT_COMMIT` marker a
successful build leaves), `serving` (the last commit a deploy verified the
public site reporting, carried from line to line), `step` and `logTail` (when
`deploy-on-box.sh` failed: the failing step and its last 20 lines, redacted):

**`up-to-date` means built and serving, not checked out.** `deploy-on-box.sh`
resets the checkout to the target before it builds, so a failed build leaves
the checkout current and the old build serving. On 2026-10-25 that read as
`up-to-date` with the failure count reset to 0 while production stayed on the
old commit. A tick now reports `up-to-date` only when the checkout, `built`
and `serving` are all `origin/main`; otherwise it rebuilds (`--force-build`)
and a failed rebuild extends `consecutiveFailures`. Only `deployed` and
`up-to-date` reset the count; `waiting-for-ci` carries it unchanged. When the
build on disk already is `origin/main` and only `serving` is unverified, the
tick re-verifies (deploy-on-box.sh without `--force-build`: the marker plus one
request to the public site) instead of rebuilding.

**Backoff.** A commit whose deploy keeps failing is not rebuilt every tick.
Each attempt is recorded in `/var/lib/gatetest/pull-deploy-status.json.attempt`
before it runs (so a killed run counts); after the n-th failed attempt at the
same commit the next waits `PULL_DEPLOY_BACKOFF_BASE_S` (300) × 2^(n−1),
capped at `PULL_DEPLOY_BACKOFF_MAX_S` (3600): retries after 1, 2, 4, 8 ticks,
then hourly. A held tick writes `result: "backoff"` with the streak, the
failing step and tail carried, `attempts` and `nextRetryAt`, and exits 75 — a
failure everywhere it is read (admin ops, the readiness probe). origin/main
moving ends the backoff at once. After fixing the box by hand,
`sudo PULL_DEPLOY_RETRY_NOW=1 /opt/gatetest/scripts/deploy/pull-deploy.sh`
retries immediately.

**A held tick still looks** (review of PR 6994). Holding runs no deploy, but
it does the cheap check: when the checkout is `main` at the target and the
build marker (`built`) is the target, it makes one request to the public
`/api/platform-status` (the same host and field `deploy-on-box.sh`'s health
step reads). If that reports the target too — a manual deploy, or a fix on
the box that brought the site up — the tick records `result: "deployed"`
with reason `verified while held: …`, sets `serving`, resets
`consecutiveFailures` and deletes the attempt record; nothing is rebuilt. If
either check fails it stays `backoff`, and the reason adds what the site
reported. Before this, the status read `backoff` for up to an hour after a
good manual deploy.

**Which step failed** — `reason` reads `deploy-on-box.sh exited N at step S`,
where S is one of `sync`, `toolchain`, `build-lock`, `npm-install-root`,
`npm-install-website`, `prebuild`, `build`, `swap`, `restart`, `health`
(`deploy-on-box.sh` prints `[deploy] step: S` at each; the list lives in
`scripts/deploy/deploy-log-tail.js`). The public `/api/platform-status`
shows `lastPullDeploy.failedStep` / `builtCommit` / `servingCommit` (and the toolchain fields above) but never
the log tail: build output can carry paths and hosts no redaction pattern
knows. The tail is on the admin surface only — `/api/admin/ops` →
`deploy.logTail`, shown under "Last deploy failure" in the admin Live
operations panel. The full raw output of the last deploy is on the box at
`/var/lib/gatetest/pull-deploy-status.json.deploy.log` (owner-only).

```bash
cat /var/lib/gatetest/pull-deploy-status.json
```

**Reading `deploy-on-box.sh exited N` from outside the box** — the status
reason (and `/api/platform-status` → `lastPullDeploy.reason`) carries only the
exit code, so each refusal has its own:

| N | Meaning | What to do on the box |
|---|---|---|
| 3 | post-deploy smoke: a probed route did not return 200 | `journalctl -u gatetest-pull-deploy -n 100` for the route |
| 10 | checkout is not on `main` | stash hand edits, `git checkout main` (or `DEPLOY_RECOVER=1`, below) |
| 11 | tracked files changed that the deploy did not change | `git status` / `git diff` in the app dir; keep what matters in a PR, then `DEPLOY_RECOVER=1` |
| 12 | a `next build` is still running after the wait | `pgrep -af "next build"` |
| 13 | `systemctl list-unit-files` failed | systemd health |
| 14 | the checked commit (`PULL_DEPLOY_TARGET_COMMIT`, Merjax origin) is not on `origin/main` | `git log origin/main` — main was rewritten between the CI check and the fetch |
| 15 | the build stamped a different commit into `build-info.json` than the checkout it built | `GIT_COMMIT` / `VERCEL_GIT_COMMIT_SHA` set in the deploy's environment |
| 16 | after the restart the public `/api/platform-status` does not report the deployed commit | the restart did not take, or no restart mechanism was found — `systemctl status gatetest-web*`. If the message names `.env.local` or `platform.env`, a non-blank `GIT_COMMIT` there overrides the commit the build stamped (`website/app/lib/engine-build.js`): remove it |
| 18 | busy: another deploy holds the deploy lock (the timer's, or a human's) and did not release it within `DEPLOY_LOCK_WAIT` seconds. **Not a build failure**; nothing was touched | wait, or `cat /var/lock/gatetest-pull-deploy.lock.pid` for the holder (see "One lock for every deploy path") |
| 17 | step `toolchain`: the box's Node is older than `website/package.json` `engines.node`, or the Node, the `package.json` or a present `engines.node` cannot be read; nothing was installed or built. (A *missing* `engines.node` is not 17: it warns and builds.) | `lastPullDeploy.deployNode` on `/api/platform-status` names the box's Node; install a Node at or above the floor (see "The build's Node floor") |
| 19 | step `migrate`, NOT CHECKED: no `DATABASE_URL` (in `website/.env.local`, the `platform.env` vault file or the environment), or a read-only plan could not read its ledger (unreachable database, checksum drift, unreadable `website/migrations/schema/`; the same for the admin console's ledger `control_migrations` and an applied `website/migrations/*.sql` file that changed). The build is NOT swapped and NOT restarted: the old build keeps serving | the line above the error says which; fix the URL / database, the next tick retries |
| 20 | step `migrate`, snapshot failed: `pg_dump` missing or older than a non-Neon server, the dump failed or timed out, or `pg_restore --list` of it listed nothing. Nothing was applied. (An older `pg_dump` against Neon is not exit 20: a point-in-time restore point is recorded) | install the `postgresql-client` matching the server; check disk in `/var/lib/gatetest/pre-migrate` |
| 21 | step `migrate`, apply failed: `scripts/db-migrate.js` (or `--console`) exited non-zero; the failing migration is named in the log and its transaction rolled back. Nothing swapped or restarted | fix the migration in a new PR (never edit an applied file); the snapshot is in `/var/lib/gatetest/pre-migrate`. For 19, 20 and 21 the one-shot override file clears a deploy a human has judged safe ("The operator override") |
| 128 | a git command failed | the journal names it |
| 1 | the install or build failed (npm / next) | the step in the reason and `logTail` on `/api/admin/ops`; the journal |

**One lock for every deploy path (2026-11-02).** At 21:58Z a human's
`DEPLOY_RECOVER=1 bash scripts/deploy/deploy-on-box.sh` and the timer started
`next build` together; the timer's run died with "Another next build process is
already running" and `/api/platform-status` showed a failure that was only a
collision. `pull-deploy.sh` serialised itself with `flock` but `deploy-on-box.sh`,
run directly, took no lock. Now both use the same file,
`PULL_DEPLOY_LOCK` (default `/var/lock/gatetest-pull-deploy.lock`):

- `pull-deploy.sh` still takes it first, non-blocking, on fd 200 for its whole
  run (a held lock exits 0 without writing a status, so a manual deploy in
  progress never shows as a failure) and exports `PULL_DEPLOY_LOCK_HELD`.
  The `deploy-on-box.sh` it pipes in inherits fd 200 and takes nothing more, so
  the nested path cannot deadlock. An older `pull-deploy.sh` with no marker is
  recognised on Linux by fd 200's inode.
- Run directly, `deploy-on-box.sh` takes the lock itself and, if it is held,
  waits up to `DEPLOY_LOCK_WAIT` seconds (default 900; `0` = do not wait), then
  exits **18** with `busy: another deploy is running (pid N)`. Exit 18 is a
  refusal that changed nothing, never a build failure.
- `flock` locks die with their holder, so a crashed deploy leaves no stale lock;
  only the `.pid` file stays, and it is informational.
- With no `flock` (a dev machine) or an unopenable lock file the script prints
  `lock: NOT CHECKED` and goes on; the box always has `flock`.

So `DEPLOY_RECOVER=1 bash scripts/deploy/deploy-on-box.sh` is now safe to run
while the timer is active: whichever starts second waits or reports busy.
`tests/deploy-one-lock.test.js` runs the lock block for real (concurrent runs,
the nested path, a killed holder, no flock).

**Which files blocked a refusal (2026-11-02).** After 50 identical
`exited 11 at step sync` failures nobody without a shell could say which files.
`deploy-on-box.sh` now prints one `[deploy] refused:` line and `pull-deploy.sh`
appends it to the reason: `deploy-on-box.sh exited 11 at step sync; refused:
unexpected tracked changes: website/tsconfig.json, scripts/x.sh, +2 more` (exit
11), or `...; refused: wrong branch: <name>` (exit 10). Paths and the branch
name only, never contents. At most 5 names are listed, the rest counted as
`+N more`. Each name must match `[A-Za-z0-9._/@+-]` and be at most 120
characters, otherwise it is shown as `(unsafe-name)` and never echoed.
`pull-deploy.sh` re-validates the whole line (strict shape, at most 700
characters) before using it and drops anything else; the public reader
(`website/app/lib/pull-deploy-status.js`, `safeReason`) cuts any `; refused:`
clause that is not that exact shape. The exit-11 guard ignores mode-only
changes (`git -c core.fileMode=false`): `install-pull-deploy.sh` runs
`chmod 755` on `pull-deploy-onfailure.sh`, which git tracked as 100644, so the
box showed a modified file on every tick. That file is now tracked 100755 (an
installer's chmod target must be tracked executable;
`tests/deploy-refusal-names.test.js` checks every one), and `git reset --hard`
restores the committed mode. This is the probable cause of the 2026-11-02
refusals, reproduced locally and not yet confirmed on the box.

**The OnFailure safety net** (`gatetest-pull-deploy-onfailure.service`,
`scripts/deploy/pull-deploy-onfailure.sh`) appends its "killed before it could
record its own status" line only when the failed run did not record itself:
`pull-deploy.sh` writes its systemd `$INVOCATION_ID` as `"run"` in every status
line, and the safety net appends only if that is not the failed unit's
`InvocationID` (from `systemctl show -p InvocationID --value`). An ordinary
refusal or failure that `pull-deploy.sh` already explained (such as "not a
fast-forward") is left exactly as written; if systemd cannot say which
invocation failed, the appended line says so instead of guessing a cause.
The appended line carries the record forward like every other non-success
line (review of PR 6994): `consecutiveFailures` is the previous line's + 1
(the killed run is one more failure) with `firstFailedAt` kept, and
`serving`, `built`, `deployNode` and `deployNpm` are copied from the previous
line — each only in its own well-formed shape, otherwise empty (a count is
read as decimal, at most 9 digits). `built` is
copied, not measured (the unit has no app dir); the next tick measures it.

**Logs** — everything `pull-deploy.sh` and (when it runs)
`deploy-on-box.sh` printed:

```bash
journalctl -u gatetest-pull-deploy -n 100 --no-pager
```

**Is the timer actually scheduled:**

```bash
systemctl list-timers gatetest-pull-deploy.timer
```

## How recovery differs

A box already stuck on the chmod still needs one recovery (below), because systemd runs the box's own checkout of `pull-deploy.sh`: the streamed `deploy-on-box.sh` ignores the mode change at once, but the new reason clause and the executable mode only reach the box once a deploy lands.

**Without SSH — a recovery request on main.** The pull timer cannot pass
`DEPLOY_RECOVER=1`. Commit `scripts/deploy/RECOVER_REQUEST` holding
`from=<sha>`, where `<sha>` is the commit the box is stuck on
(`/api/platform-status` → `lastPullDeploy.from`), through a reviewed PR.
`deploy-on-box.sh` honours it only while the box HEAD is exactly that commit,
so it is inert everywhere else and goes inert once the box moves. Remove the
file in a follow-up once the box is current. The edits are kept as described
below: the patch in `$GATETEST_RECOVER_DIR` (default `/var/tmp`; on the own box `/var/lib/gatetest/recover`, mode 0700, because the deploy unit's private tmp discards `/var/tmp` at exit), plus a named stash.

`pull-deploy.sh` **never sets `DEPLOY_RECOVER`**. If the box is stuck on the
wrong branch or has hand edits — the scenario `DEPLOY_RECOVER=1` fixes (see
[PR #611](https://github.com/crclabs-hq/GateTest/pull/611)) — the pull timer's
own guards refuse the same way `deploy-on-box.sh` always has: loudly, without
touching anything. Recovery stays a **deliberate human act**, run manually:

```bash
cd /opt/gatetest
DEPLOY_RECOVER=1 bash scripts/deploy/deploy-on-box.sh
```

This is unchanged by pull-deploy — it is documented here only so recovery is
not confused with something the timer does on its own.

## The migrate step (ADR-003 stage 3, Craig 2026-11-06)

`deploy-on-box.sh` brings the database schema to the head of
`website/migrations/schema/` after the build succeeds and **before the swap and the
restart**, so a failure leaves the old build serving against the old schema (the
same property as a failed build). The step name is `migrate`
(`scripts/deploy/deploy-log-tail.js` `STEPS`).

1. **Plan** (`node scripts/db-migrate.js --plan`, read-only, one query). Nothing
   pending logs `[deploy] migrate: current at N` and the deploy goes on. This is
   the common case.
2. **Snapshot** when anything is pending: `pg_dump -Fc` into
   `/var/lib/gatetest/pre-migrate/<UTC ts>_<from>_to_<to>.dump` (override the
   directory with `GATETEST_PRE_MIGRATE_DIR`). Directory mode 700, file mode 600,
   verified with `pg_restore --list` (must list entries), the newest 5 kept.
   Missing `pg_dump`, a failed dump, a dump that outruns
   `GATETEST_MIGRATE_DUMP_TIMEOUT_S` (default 900 s; reported as "timed out") or a
   failed verify is exit **20**; the bad file is deleted. Before dumping, the
   snapshot compares `pg_dump --version` with the server's `SHOW
   server_version_num`:
   - **same or newer pg_dump:** the normal `pg_dump -Fc` above.
   - **older pg_dump, Neon host (`*.neon.tech`):** not a failure. The snapshot is a
     **Neon point-in-time restore point**: `<ts>_<from>_to_<to>.neon-pitr.json`
     (mode 600) holding the host (never credentials), `now()`, the WAL LSN, both
     majors and the reason, and the log says `[deploy] migrate: snapshot = Neon
     point-in-time restore point <ts> LSN <lsn> (pg_dump 16 < server N)`. It is **unverified**: nothing reads the record back or restores from it (the file and the result carry `verified: false`, and the deploy log adds `[deploy] migrate: UNVERIFIED ...`).
   - **older pg_dump, any other host:** refused, exit 20, naming both majors and
     the PGDG client to install (`postgresql-client-N` from apt.postgresql.org).
   - **pooled Neon host (`-pooler`):** dumped through the direct host (the same
     host minus `-pooler`); the log says so. The URL is never an argument.

   **Restoring from a Neon restore point:** in the Neon console open the project,
   Branches, Create branch, "Past data" and enter the timestamp (or LSN) from the
   restore-point file; the new branch is the database as it was before the apply.
   Point the app at it (or copy tables back) once checked. This works only while
   the point is inside the project's **history retention window** (a project
   setting; short on the free plan), so restore promptly or raise the retention
   before relying on it.
3. **Apply** (`node scripts/db-migrate.js`): one transaction per file under an
   advisory lock. Non-zero is exit **21**.
4. **The admin console's migrations** (ADR-015 section 8.4, GT-F.214). The console
   has its own files, `website/migrations/*.sql` (top level, not `schema/`), and its
   own ledger, `control_migrations(name, sha256)`, which hashes each file's raw bytes.
   Nothing used to apply them: the only caller was the console sign-in, and the
   console stores answered "not checked" for ever. Now the same step does, in the
   same order of safety:
   - **Plan** (`node scripts/db-migrate.js --console --plan`, read-only), right after
     the schema plan and before anything is applied. It prints `db:migrate console plan
     <CURRENT|PENDING>: current=<last applied file or none> latest=<last file> pending=<n>`;
     the deploy logs `[deploy] migrate(console): current at <file>` or `N pending (first
     <file>; latest <file>)`. A missing ledger table is "every file pending" (it is
     never created by the plan). A ledger that cannot be read, an applied file whose
     hash changed (named in the log), or a plan with no current/latest/pending line is
     exit **19**: nothing is applied, swapped or restarted.
   - **One snapshot.** When either runner has files pending, the snapshot of step 2 is
     taken once, before the first apply (`--from`/`--to` stay the schema versions, so
     the dump's name does not change); a failure is exit **20** as above.
   - **Apply** after the schema apply (`node scripts/db-migrate.js --console`). Each
     file is one transaction: `lock_timeout` 10 s and `statement_timeout` 60 s are set
     first (a competing deploy holds the lock for well under a second and every console
     file is small `IF NOT EXISTS` work, so a longer wait means something is wrong and
     the deploy stops instead of hanging), then `pg_advisory_xact_lock` (released by the
     commit or the rollback, so an error cannot leave it held), the file's statements, and
     its ledger row. A failure is exit **21**, names the file, rolls that file back and
     leaves the old build serving and scanning. Console files already applied stay.
   - Every console statement is idempotent, so the three first-deploy cases are safe:
     ledger and tables present (only newer files apply); neither present (all apply, after
     the snapshot); tables present with an empty or short ledger (the files re-run as
     no-ops and their ledger rows are written). The override file's two words cover both
     runners.
   - Requests never migrate. The console sign-in, the stores and the ticks only ask the
     read-only check (`consoleSchemaState`): ledger at this build's files or not. Behind,
     the stores write nothing and say "not checked" with the reason, and the console
     sign-in answers 503 "console schema not applied by the deploy: <reason>" until the
     deploy has run. `/api/platform-status` shows `consoleSchema` beside `schema`:
     `{status:"current",applied,latest}`, `{status:"behind",applied,latest,pending,firstPending}`
     (behind on a live site is a finding) or `{status:"not_checked",reason}`.
5. No `DATABASE_URL`, or a plan that cannot read the ledger, is exit **19**
   (NOT CHECKED), never a skip. (A commit that predates ADR-003 and has no
   `scripts/db-migrate.js` logs `migrate: NOT CHECKED` and goes on, so a rollback
   to an old commit is not blocked.)

The URL is read from the same files the web unit loads (`website/.env.local`, then
`platform.env`, then the environment) and reaches node and `pg_dump` by environment
only (`PG*` variables for `pg_dump`); it is never an argument, so it is not in
`ps`, and the deploy log redacts it. Rollback note: migrations are additive (expand
first), so the previous build runs against the new schema; a deploy that fails
after the migrate (exit 16) needs no schema rollback. The console migrations are the
same: new tables, indexes, one function and one trigger on a console table, nothing
dropped or rewritten in a product table, so the previous build ignores them. Console
files applied before a later step failed are not reversed; restoring the pre-migrate
snapshot is a separate, deliberate act that replaces data and is the owner's (Boss
Rule 5).

**Restoring a pre-migrate dump** (owner-run, on the box; it replaces data):

```
ls -l /var/lib/gatetest/pre-migrate/          # newest last; name = ts_from_to_to
pg_restore --list /var/lib/gatetest/pre-migrate/<file>.dump | head   # check it first
createdb gatetest_restore && pg_restore --no-owner -d gatetest_restore <file>.dump
# inspect gatetest_restore; to replace the live database, stop gatetest-web first
```

### The operator override (recovery for exits 19, 20 and 21)

When the step keeps failing and a human has judged it safe, put a one-shot file on
the box (owned by root or the deploy user, not world-writable):

```
printf 'skip-snapshot\nneon pg_dump 16 too old, took a PITR branch by hand #123\n' > /var/lib/gatetest/migrate-override
```

The first word is `skip-snapshot` (apply the migrations without a snapshot) or
`skip-migrate` (skip the whole step; the old schema stays). A free-text **reason is
required** (rest of the first line and/or the following lines); an empty reason, a
symlink, a file owned by someone else or a world-writable file is ignored with the
reason printed, and a file with no reason is left in place. The deploy deletes the
file as soon as it reads it, so it applies **once**, prints `[deploy] migrate:
OVERRIDE <mode> by operator file: <reason>`, and `pull-deploy.sh` copies the same
into the status JSON (`lastPullDeploy.migrateOverride` on `/api/platform-status`). It reads it from a record file deploy-on-box.sh writes (`<status file>.override`, named by `GATETEST_OVERRIDE_RECORD`), never from the deploy log, so build output cannot spoof the field.
`skip-snapshot` still needs a `DATABASE_URL` (exit 19 stands). Path override for
tests: `GATETEST_MIGRATE_OVERRIDE`.

`/api/platform-status` reports the result: `schema: { version, latest, status }`,
`status` one of `current`, `behind` (files pending) or `not_checked` (with `reason`;
the database is unreachable or the ledger unreadable). One cached ledger read, no
DDL.

## Secrets import inside the deploy (ADR-007)

GateTest's runtime secrets live in its own vault (`docs/ops/secrets-panel.md`);
nothing is pulled from another platform. `deploy-on-box.sh` runs
`scripts/deploy/import-tallrig-env.js` once per box (marker
`/var/lib/gatetest/unit-env/.tallrig-env-imported`), after `npm install` and
before the build. It moves any names still in the legacy
`/var/lib/gatetest/unit-env/tallrig.env` into the vault and `platform.env`.
Exit 0 (`imported`, `done`, `nothing_to_import`) also switches off and deletes
the retired `gatetest-env-pull.*` units. Exit 2 is `not_checked`: the file
stays, the web unit keeps loading it, the deploy continues with a warning, and
the next deploy retries. Since ADR-003 stage 3b the vault store no longer
creates its tables, so on a database the migration runner has not yet brought
to the baseline the importer reports `not_checked` (reason
`schema_not_checked`) without writing `platform.env` or the marker; the
`migrate` step later in the same deploy applies the schema and the next deploy
imports. The importer never prints a value.

## Rollback

Disable the timer; production stops deploying itself and holds at whatever
commit it last reached (it does **not** revert):

```bash
sudo systemctl disable --now gatetest-pull-deploy.timer
```

Re-enable with `sudo systemctl enable --now gatetest-pull-deploy.timer`, or
re-run `install-pull-deploy.sh`.

**Rolling back to an older commit.** The timer always moves the box to
`origin/main`, so a rollback that should last is a revert on `main` (a
reviewed PR); the next tick deploys it. To put an older commit on the box by
hand, stop the timer first (or the next tick moves it back to `main`), then
run `main`'s deploy script pinned to that commit, with the same environment
`pull-deploy.sh` gives it (its `git show
origin/main:scripts/deploy/deploy-on-box.sh | env … bash -s` call). The
commit must be on `origin/main`, or the script exits 14:

```bash
sudo systemctl disable --now gatetest-pull-deploy.timer
sudo git -C /opt/gatetest fetch origin main
sudo git -C /opt/gatetest show origin/main:scripts/deploy/deploy-on-box.sh | \
  sudo PULL_DEPLOY_TARGET_COMMIT=<sha> GATETEST_APP_DIR=/opt/gatetest \
    PULL_DEPLOY_INPLACE=1 bash -s
```

When the timer is re-enabled, its next tick deploys `origin/main` again.

**Rollback and the console ledger.** Serving an older build is safe: it ignores console
tables it does not know. A rollback runs `origin/main`'s deploy script (`pull-deploy.sh`
pipes `git show origin/main:scripts/deploy/deploy-on-box.sh` into bash) against the older
checkout, so the script is always the newest one and the checkout's `scripts/db-migrate.js`
may predate `--console`. The script therefore runs the console plan only when that file
mentions `--console` (the file being deployed is the file that would run, so the check cannot
disagree with it); otherwise it logs `migrate(console): NOT CHECKED - this commit's
db-migrate.js predates --console` and goes on with the schema step, as it does for a commit
with no `db-migrate.js` at all. The reverse (a new checkout deployed by an old script) can
only happen before this change is on `main`: the old script then never touches the console
ledger, which stays as it was. Nothing in a rollback reverses a console migration; to undo
one, add a new migration (never edit an applied file: the deploy refuses it, exit 19, naming
the file).

**A console migration that times out fails every later deploy.** If a console file cannot
get the advisory lock within 10 s, or one statement runs past 60 s, the apply exits 21 and
the old build keeps serving. The next tick tries again and fails the same way until the
cause is gone. The operator: look at the named file in the deploy log; check for a stuck
session holding advisory lock 80008001 (`SELECT pid, state, query_start FROM pg_stat_activity
a JOIN pg_locks l USING (pid) WHERE l.locktype = 'advisory' AND l.objid = 80008001`) and end
it, or fix the migration in a new PR. Only if a human has judged the deploy safe, the
one-shot override file (`skip-migrate`, with a reason) lets a deploy through without any
migration.

**Commits from before PR 7013 deploy too.** Their `website/package.json` has no `engines` field, so the `toolchain` step prints `[deploy] toolchain: no engines.node in this commit — floor not checked` and builds without a Node floor check (the status line records `nodeFloor: "unchecked"` when the timer deploys one). Check the box's Node by hand first: such a commit still needs Node ≥ 20.9.0 for Next 16 (see "The build's Node floor"). A commit whose `engines.node` is present but malformed is still refused (exit 17).

## Break-glass deploy (git host outage, GT-3.9)

When Merjax is unreachable, `scripts/deploy/pull-deploy.sh` stops safely and production keeps serving the last good build. To ship a verified hotfix or plan an offline rollback without the primary git host, follow the full runbook in `docs/deploy/BREAK-GLASS-DEPLOY.md`:

- **Offline bundle & rollback verifier:** `node scripts/ops/break-glass-deploy-verify.js` (wrapping `src/core/break-glass-deploy-verify.js`) verifies the release tarball SHA-256, manifest metadata, and optional Ed25519 signature (`verify`), selects the newest verified healthy rollback release (`select-lkg`), and emits an atomic `ln -sfn` + `mv -Tf` switch plan (`plan-switch`) with zero network calls and strict three-state exit codes (`0` = `PASSED`, `1` = `BLOCKED`, `2` = `NOT CHECKED`).
- **Pre-flight gated mirror deploy:** `scripts/ops/break-glass-deploy.sh --verify-only` checks the bundle offline; `--run-pull-deploy --mirror-origin <url>` runs the verifier first and invokes `scripts/deploy/pull-deploy.sh` with `PULL_DEPLOY_EXPECTED_ORIGIN` and `PULL_DEPLOY_RETRY_NOW=1` only on exit `0` (refusing fail-closed on `1` or `2`). The mirror must contain the target commit: the GitHub mirror is frozen at `9b42cb60`, and a current mirror depends on Merjax's read-only outage mode (Merjax capability CAP-0.8); until it exists the live drill is blocked.

## Why `deploy-box.yml` no longer turns red on every push

`.github/workflows/deploy-box.yml`'s `deploy` job (the SSH path) now only runs on a manual `workflow_dispatch` — kept for the day SSH-over-mesh exists, not for every push, since a push can no longer reach the box that way. A push instead triggers `poll-pull-deploy`, which polls `/api/platform-status` (the `commit` field — **not** `/api/status`, which is the operator-readiness probe and carries no commit stamp at all) for up to 15 minutes via `scripts/ops/verify-deploy.js`, and goes red only if the pull timer has not picked up the pushed commit in that window.

## History

Until 2026-10-08 the box pulled from GitHub (`crclabs-hq/GateTest`), where
branch protection's required checks stood in for the Merjax CI check. The
allowlist still accepts that origin. The first Gluecron switch (2026-10-11)
needed a deploy token for git plus a PAT minted as a second Merjax user,
because Merjax's runs API did not accept deploy tokens until PR #6842.

To point the box back at the old origin (frozen at `9b42cb60` since 2026-10-12, so it only works for a commit that exists there; check with `git ls-remote <mirror> | grep <sha>` first):
`ssh jarvis "cd /opt/gatetest && sudo git remote set-url origin https://github.com/crclabs-hq/GateTest.git && sudo git fetch origin main"`.
The token file and credential helper can stay; nothing reads them on that
origin. Once the box has deployed a commit that exists only on Merjax, that
origin's main no longer contains the deployed commit, and every tick refuses
with the not-a-fast-forward error. That is loud and safe, but deploys stop
until the commit is on both, or until a deliberate `DEPLOY_RECOVER` ("How
recovery differs").
