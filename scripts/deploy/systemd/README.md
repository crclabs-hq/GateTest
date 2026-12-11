# Production timers — the queue drain, and the estate probe

`CLAUDE.md` quality bar #12 requires a scheduler hitting
`/api/scan/worker/tick` (~2 min) and `/api/watches/tick` (~5 min). Until
2026-08-05 **nothing did**, on any host.

The intended driver was the `cron-ticks` GitHub Actions workflow, but it needs a
`CRON_SECRET` **repo secret** that was never set, so it has been disarmed —
while the box itself has had `CRON_SECRET` in `website/.env.local` the whole
time. Meanwhile `/api/scan/worker/tick` was answering
`{"ok":false,"error":"column q.host does not exist"}` under HTTP 200, so even a
working scheduler would have drained nothing (fixed in `d3fe3738`).

Net effect: no queued scan had ever executed. The Marketplace listing's central
promise — *"scans run on every push"* — was false in production.

Keeping the drain on the box also respects Forbidden #3: a critical user flow
should not hang off an external system. These timers are the only driver:
the off-box cron-ticks workflow was deleted on 2026-10-26 (decision D-F,
`docs/plans/build-plan.json` GT-0.6).

## The queue drain (`gatetest-queue-drain`, GT-F.120)

Each tick claims at most one job, so a 2-minute timer alone made a hosted scan
wait up to two minutes to start. `gatetest-queue-drain.service` is a long-lived
service running `scripts/deploy/queue-drain.js`: `GATETEST_DRAIN_LANES`
(default 2, clamped 1..8) lanes POST `/api/scan/worker/tick`, ask again at once
while the answer says `"claimed":true`, sleep `GATETEST_DRAIN_IDLE_MS`
(default 3000) when idle or deferred, and back off exponentially (max 60 s) on
an error. `gatetest-tick.timer` stays: it is the sweeper that reclaims stuck
rows and the backstop if the drain service is down. Unlike the timers, the
drain unit is not a oneshot: it needs `systemctl enable --now`, not a timer.

## The estate probe

The probe is not a box timer any more. `gatetest-empire-smoke` was a box-161 unit
that `gatetest-1` never installed (measured 2026-11-21: no such unit on the box,
and `scripts/new-box/bootstrap.sh` installs only tick, watches, estate-sweep and
the queue drain). The cadence lives in `.gluecron/workflows/estate-probe.yml`,
which runs `integrations/smoke/empire-smoke.js` (still guarded by
`tests/empire-smoke.test.js`).

## Install (from the box, as root)

```bash
cd /opt/gatetest
install -m 755 scripts/deploy/tick.sh /opt/gatetest/scripts/deploy/tick.sh
cp scripts/deploy/systemd/*.service scripts/deploy/systemd/*.timer /etc/systemd/system/
# own box (bootstrap.sh does this on a new one): the sandbox drop-in for the self-scan unit
install -d /etc/systemd/system/gatetest-self-scan.service.d
install -m 644 infra/systemd/gatetest-self-scan.service.d-20-harden.conf /etc/systemd/system/gatetest-self-scan.service.d/20-harden.conf
systemctl daemon-reload
systemctl enable --now gatetest-tick.timer gatetest-watches.timer gatetest-estate-sweep.timer gatetest-digest.timer gatetest-self-scan.timer gatetest-patch-floors.timer gatetest-retention.timer
systemctl enable --now gatetest-queue-drain.service   # the cp above installed it; this starts it
```

## Verify

```bash
systemctl list-timers | grep gatetest
journalctl -u gatetest-tick.service -n 20 --no-pager
journalctl -u gatetest-queue-drain.service -n 20 --no-pager   # one line per state change
```

On `gatetest-1`, `scripts/new-box/bootstrap.sh` installs the drain unit and its
drop-ins (`infra/systemd/gatetest-queue-drain.service.d-*`) but, like the tick
timers, does not start it: enable it with the command above once the app is
serving.

A healthy tick logs `tick /api/scan/worker/tick -> HTTP 200 {"ok":true,...}`.

`tick.sh` deliberately **fails** when the endpoint returns `"ok":false` even
though the HTTP status is 200 — that combination is exactly how the broken
`q.host` column stayed invisible for weeks. A red unit in
`systemctl list-timers` is the point.

## Patch floors (`gatetest-patch-floors`, audit A7 2026-11-30)

`gatetest-patch-floors.timer` runs `scripts/generate-patch-floors.js` daily at 03:17 (Persistent)
into `/var/lib/gatetest/patch-floors.json`, which the web unit reads through `GATETEST_PATCH_FLOORS`
(the file in the git tree was last regenerated 2026-11-20, so `/api/platform-status` `patch` read
`not_checked`). Install: copy the pair like the other timers, then
`systemctl enable --now gatetest-patch-floors.timer` and
`systemctl start gatetest-patch-floors.service` once to write the first file. A failed fetch
exits 1 and writes nothing: the unit goes red, the old file goes stale on its 48 h clock.

## Why `selfScan` and `deploy-lag` can read `not_checked` on the box (by design)

* `selfScan` is `not_checked` until the self-scan timer publishes a scan of the served commit,
  which needs `GATETEST_INTERNAL_TOKEN` in the vault (it reaches the unit through
  `self-scan.env`). Without it `self-scan-if-stale.js` reports NOT CHECKED, not a pass.
* `scripts/ops/deploy-lag.js` (`src/core/deploy-lag.js`) needs a forge read token: `MERJAX_PAT`
  or the pull-deploy token file under `/etc/gatetest`. The web unit has `InaccessiblePaths=/etc/gatetest`
  on purpose (the deploy token is not for the running app) and holds no forge token, so the answer
  there is `not_checked` with code `no_forge_token`. Run it where a token lives (the deploy user's
  shell or an operator machine); handing the web unit a token is a Craig decision, not a default.

## Secrets: GateTest's own vault (ADR-007)

GateTest holds its runtime secrets in its own encrypted vault, edited at
`/admin/secrets` and rendered to `/var/lib/gatetest/unit-env/platform.env`
(`docs/ops/secrets-panel.md`). Tallrig and Gluecron never hold them. The
former Tallrig pull (`gatetest-env-pull.*`) is retired.

`infra/systemd/gatetest-web.service` still lists `tallrig.env` as an optional
`EnvironmentFile=-` line, before `platform.env`. It is a migration shim only:
`scripts/deploy/import-tallrig-env.js` (called once by `deploy-on-box.sh`,
marker `.tallrig-env-imported`) copies any names in that file into the vault,
renders them into `platform.env`, and renames the file to `tallrig.env.migrated`.
If the import is not proved, the file stays and keeps loading. The retired
pull's installed units are removed by the same deploy step after a successful
import. `gatetest-secrets-apply.path` watches `platform.env` only.
