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

## The estate probe (`gatetest-empire-smoke`)

Added 2026-08-29 for the same reason, with the same evidence.

`.github/workflows/empire-smoke.yml` declares `*/5`, but **GitHub schedules are
best-effort and are throttled hard on public repos**. Measured in this repo on
2026-08-29: `readiness-probe.yml` is configured `*/30`, and its actual scheduled
runs landed at 01:29, 08:16, 13:57, 17:38 and 20:32 UTC — gaps of **three to
seven hours** against a thirty-minute cron. Declaring `*/5` does not buy
five-minute checks.

So the two drivers are split by what each is actually good at:

| Driver | Gives you | Does not give you |
|---|---|---|
| GitHub Actions workflow | alerting on red (email + archived report artifact), runs from outside our network | a cadence you can rely on |
| This systemd timer | a real 5-minute cadence the machine honours | outbound alerting — a red unit is visible, not pushed |

Same Forbidden #3 argument as the queue drain: something we depend on should
not hang off an external system that can silently stop running it.

The probe needs **no secrets** — every check is a public GET, a DNS lookup or a
TLS handshake — so `gatetest-empire-smoke.service` deliberately carries no
`EnvironmentFile` line at all. An `EnvironmentFile=-` there would be the exact
"green that cannot turn red" pattern `src/modules/systemd.js` flags: the `-`
makes a missing file non-fatal, so the job keeps reporting success while
running without the config it was meant to have.

## Install (from the box, as root)

```bash
cd /opt/gatetest
install -m 755 scripts/deploy/tick.sh /opt/gatetest/scripts/deploy/tick.sh
install -m 755 scripts/deploy/empire-smoke.sh /opt/gatetest/scripts/deploy/empire-smoke.sh
cp scripts/deploy/systemd/*.service scripts/deploy/systemd/*.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now gatetest-tick.timer gatetest-watches.timer gatetest-empire-smoke.timer
```

## Verify

```bash
systemctl list-timers | grep gatetest
journalctl -u gatetest-tick.service -n 20 --no-pager
journalctl -u gatetest-empire-smoke.service -n 20 --no-pager
```

A healthy estate probe logs a markdown table ending `Empire Smoke: GREEN`.
`YELLOW` (up-but-slow, or a cert inside its 14-day window) still exits 0 by
design — failing every run for the 13 days a cert sits in its window would
train everyone to mute the unit. `RED` exits 1 and marks the unit failed, so
`systemctl list-units --failed` is the signal.

A healthy tick logs `tick /api/scan/worker/tick -> HTTP 200 {"ok":true,...}`.

`tick.sh` deliberately **fails** when the endpoint returns `"ok":false` even
though the HTTP status is 200 — that combination is exactly how the broken
`q.host` column stayed invisible for weeks. A red unit in
`systemctl list-timers` is the point.

## The Tallrig env pull (`gatetest-env-pull.*`)

Tallrig stores GateTest's runtime secrets and its admin panel edits them. The
box pulls them with its own platform key; nothing is pushed in.

| Unit | Does |
|---|---|
| `gatetest-env-pull.service` | oneshot: `scripts/deploy/tallrig-env-pull.js`. Reads `TALLRIG_ENV_PULL_KEY` (a dedicated key, never the mail transport's `TALLRIG_API_KEY`) from `.env.local` (no leading `-`, so a missing file fails loudly). Writes `/var/lib/gatetest/unit-env/tallrig.env` and `tallrig-pull.json`. The one helper that cannot hide `unit-env`, so it has a read-only file system except that directory instead. |
| `gatetest-env-pull.timer` | boot + 30 s, then every 5 minutes. About 8 pulls per 10 minutes in the worst case, against Tallrig's alarm above 20 per key. |
| `gatetest-env-pull.path` | the admin panel's "Pull now" touches `.pull-request`; the script allows one real pull per 2 minutes. |
| `gatetest-secrets-apply.path` | also watches `tallrig.env`, so a changed pull runs the blue/green restart. An unchanged pull writes nothing and restarts nothing. |
| `gatetest-web@.service` | `Wants=` + `After=` the pull so a boot pulls first (a failed pull never stops the site), and reads `.env.local`, then `tallrig.env`, then `platform.env` (break-glass, last). |

Install from the box, as root (needs `TALLRIG_ENV_PULL_KEY` in the app env file
first; the script checks by name and refuses otherwise). The first run is a
preview: it runs `tallrig-env-pull.js --dry-run`, prints names only (what would
be written or removed, and which `.env.local` values Tallrig would override),
installs nothing, and stops. Re-run with `CONFIRM=1` to enable:

```bash
sudo bash /opt/gatetest/scripts/deploy/install-env-pull.sh            # preview, changes nothing
sudo CONFIRM=1 bash /opt/gatetest/scripts/deploy/install-env-pull.sh  # install and enable
```

Runbook, reason codes and rollback: `docs/ops/tallrig-env-pull.md`.
