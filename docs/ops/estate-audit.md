# Estate audit runbook (ADR-037)

The auditor is `scripts/audit/estate-audit.js`: deterministic, read-only, no AI. It runs every 15 minutes from `gatetest-audit.timer`, runs 11 probes, and writes a signed report to `/var/lib/gatetest/audit/` (`latest.json` plus `audit-<stamp>.json`, 700 kept). Design, thresholds and security: `docs/plans/ADR-037-autonomous-audit-loop.md`.

## Read the latest report

```bash
sudo -u gatetest jq '{at: .generatedAt, summary, signature: .signature.algorithm, db: .db.readOnly}' /var/lib/gatetest/audit/latest.json
sudo -u gatetest jq -r '.probes[] | select(.state != "ok") | "\(.state)\t\(.id)\t\(.severity // "-")\t\(.reason // (.breaches | map(.summary) | join("; ")))"' /var/lib/gatetest/audit/latest.json
```

Three states: `ok` (measured, inside the threshold), `breach` (measured, outside), `not_checked` (the source was unreadable; we do not know). `not_checked` is never green.

## Run it by hand (dry run is the default: no file, no issue)

```bash
cd /opt/gatetest && sudo -u gatetest -g systemd-journal env $(grep -v '^#' /etc/gatetest/audit.env | xargs) node scripts/audit/estate-audit.js
node scripts/audit/estate-audit.js --only heap-aborts     # one probe
node scripts/audit/estate-audit.js --json                 # the full report on stdout
```

Exit 0 all ok, 1 a breach, 3 nothing breached but something could not be checked, 2 usage. The unit counts 1 and 3 as a clean run (`SuccessExitStatus=1 3`): they are findings, in the report.

## Install (root, existing box; `bootstrap.sh` does this on a new box)

```bash
cd /opt/gatetest
install -m 0644 scripts/audit/systemd/gatetest-audit.service scripts/audit/systemd/gatetest-audit.timer /etc/systemd/system/
# the unit's StateDirectory=gatetest/audit also creates this; one directory, one name
install -d -m 0750 -o gatetest -g gatetest /var/lib/gatetest/audit
systemctl daemon-reload && systemctl enable --now gatetest-audit.timer
systemctl list-timers gatetest-audit.timer --no-pager
```

Existing box missing the estate-sweep, patch-floors or audit timers (the deploy user cannot enable units): one command, idempotent, root only: `sudo bash /opt/gatetest/scripts/audit/enable-timers.sh`. It stages every unit, timer and drop-in (the `infra/systemd/<unit>.service.d-<NN>-<name>.conf` files, bootstrap's mapping) in a root-only directory and installs from that copy; runs `daemon-reload` only if something changed; asks systemd for each service's *effective* `User=` and, if it is empty, `root`, `0` or unreadable (the estate sweep's base unit has no `User=`; its `20-harden` drop-in supplies `gatetest`), refuses with exit 13 and enables nothing; then enables the three timers. Any install, move, reload or enable failure stops non-zero with the reason, replaces no unit unless every copy succeeded, and never enables a timer against an old or missing unit. On the box it writes units and drop-ins under `/etc/systemd/system/`, reloads systemd and enables three timers; nothing else. **Remaining risk:** root copies unit text from a checkout the unprivileged `gatetest` user can write (the same exposure as `scripts/deploy/sync-units.sh`). The effective-user check stops a unit that would run as root, but it cannot prove the `ExecStart` paths in a rewritten checkout are the reviewed ones.

## Credentials (root; values go keyboard to file, never through chat)

1. A role that cannot write (measured 2026-11-29: none exists; stage 1 runs on the app's role under a forced read-only session):

```bash
sudo -u postgres psql -d gatetest -v ON_ERROR_STOP=1 <<'SQL'
CREATE ROLE gatetest_audit LOGIN;
GRANT CONNECT ON DATABASE gatetest TO gatetest_audit;
GRANT pg_read_all_data TO gatetest_audit;
ALTER ROLE gatetest_audit SET default_transaction_read_only = on;
SQL
```

   Peer authentication needs an OS user of the same name, so either create the OS user and run the unit as it, or give the role a password and a `local gatetest gatetest_audit scram-sha-256` line in `pg_hba.conf`. Until one is done, copy the app's line instead: `grep '^DATABASE_URL=' /opt/gatetest/website/.env.local > /etc/gatetest/audit.env`.
2. **DATABASE_URL (2026-12-12):** the auditor no longer depends on this file being hand-made. With no `DATABASE_URL` in its environment it reads that one name (no other line) from `/opt/gatetest/website/.env.local`, the web unit's bootstrap env file, owned by the same OS user (`scripts/audit/db-env.js`); the platform vault stays inaccessible to the unit. It reads the value the way the web unit does under systemd `EnvironmentFile=`: quoted values (single or double) end at the closing quote and a trailing comment is dropped, CRLF and a BOM are tolerated, `export` is accepted, the last assignment wins, and in an unquoted value a `#` not preceded by whitespace is part of the value (a password with `#` works unquoted or quoted; whitespace then `#` starts a comment). The value is never printed. If no connection can be read, the four database probes read `not_checked` and, after 60 minutes, the computed `audit-blind` result raises a P1 (`scripts/audit/blind.js`; the clock is `/var/lib/gatetest/audit/blind.json`). That covers an unset URL and any sustained failure to connect (malformed URL, refused, bad password, timeout); a single query's own error on a working connection does not count. The alarm and report reasons carry a fixed phrase only, never a URL, host or credential (`scripts/audit/db-fault.js`). Every audit statement has a 20 s `statement_timeout` (`scripts/audit/context.js`; the unit under `scripts/deploy/` sets none, and the web driver's own 30 s is overridden for the audit by its documented knob). **Until the stage 2 emit setting (the drop-in below) exists on the box, `audit-blind` reaches `latest.json` and the journal only and opens no issue.** `/etc/gatetest/audit.env` is still read first (a dedicated read-only role, and `GATETEST_REPORT_SIGNING_KEY`): `chown root:gatetest`, `chmod 0640`; holds `DATABASE_URL`, then `GATETEST_REPORT_SIGNING_KEY` (at least 16 characters; without it the report says `signature.algorithm: "none"`).
3. Stage 2 only: a Merjax token with issue scope on `ccantynz/gatetest`, in `/etc/gatetest/audit-forge.token` (`0640 root:gatetest`), then a drop-in `/etc/systemd/system/gatetest-audit.service.d/30-emit.conf` that resets and sets `ExecStart=` to the same line with `--emit-issues` added.

## What each probe means, and the first move

| Probe | Breach means | First move |
|---|---|---|
| `heap-aborts` | engine children are dying out of memory | `journalctl -u gatetest-web --since "1 hour ago" -g "out-of-memory"`; which repos; `scan-memory-budget.js` limits |
| `scan-health` | a repo or the estate is not getting a verdict | the repo named in the evidence; `scan_queue.last_error` for it |
| `module-crash` | a module stamps `crashed` or fails with zero findings | `result_json` of a recent run; the module's crash in the engine log |
| `queue-wait` | scans wait too long, or the queue is stuck | `systemctl status gatetest-queue-drain gatetest-tick.timer`; `/api/scan/worker/tick` |
| `timer-liveness` | a timer stopped firing or the drain is down | `systemctl status <unit>`; `journalctl -u <unit>` |
| `deploy-lag` | production is behind a green main | `node scripts/ops/deploy-lag.js`; `/api/platform-status` `lastPullDeploy` |
| `backup-age` | no good dump, a stale drill, or no off-box copy | `/var/backups/gatetest/{LAST_OK,LAST_ERROR,OFFBOX_STATE}` |
| `patch-lag` | Node or Postgres past its patch SLA | `/api/platform-status` `patch`; the floors file |
| `page-5xx` | the web unit answers 5xx or not at all | `systemctl status gatetest-web`; `journalctl -u gatetest-web` |
| `corpus` | the nightly precision corpus is red or missing | the "Precision corpus — Nightly" run (`docs/ops/precision-nightly.md`) |
| `fp-candidates` | a rule's findings are mostly suppressed | builder input: control pair and corpus run before any change (Doctrine #2, #16) |

## Changing a threshold

Only in the probe file, with its control pair in `tests/audit-probes.test.js` (a breach that fires, the idiom beside it that stays quiet). A threshold is a measured claim; say what you measured in the commit message.

## Rollback

`systemctl disable --now gatetest-audit.timer`. The auditor writes only `/var/lib/gatetest/audit/`.

## Requeuing dead scans after our own fault (GT-4.6)

When the audit shows `scan_queue` rows `dead` from a defect of ours (not the customer's code), `scripts/ops/requeue-dead-scans.js` moves them back to `queued`. **Run it only after the fix (PR #11988, the `snapshot spool was disposed` defect) is live and one real scan has completed**; before that the rows would die again.

```
# 1. See what exists (read-only). On the box, with DATABASE_URL in the environment:
node scripts/ops/requeue-dead-scans.js --since 2026-12-10T00:00:00Z --list
# 2. Dry run (the default; changes nothing) with the text you chose from step 1:
node scripts/ops/requeue-dead-scans.js --error-prefix '<start of last_error>' --since 2026-12-10T00:00:00Z --limit 25
# 3. Apply (same arguments plus --apply):
node scripts/ops/requeue-dead-scans.js --error-prefix '<start of last_error>' --since 2026-12-10T00:00:00Z --limit 25 --apply
```

- **Choosing the text.** Stored `last_error` values usually carry varying detail (ids, counts, paths), so an exact match often finds nothing. Run `--list` first: it prints each distinct `last_error` (control characters and secret-shaped text redacted, 160 characters), its row count, how many are eligible and the time range. Then pick one match mode: `--error-text` (the whole text, exact), `--error-prefix` (the start of it) or `--error-like` (a part of it). Prefix and like text is matched literally (`%`, `_` and backslash have no special meaning), must be 12 to 300 characters, and exactly one mode is allowed.
- **A run that matches nothing is not a success.** It prints `NOTHING MATCHED`, lists what does exist and exits 1; a run with nothing eligible prints `NOTHING REQUEUED` and exits 1. Exit 0 means rows were found (dry run), requeued (`--apply`) or listed (`--list`); exit 2 is `NOT CHECKED`.
- `--since` (dead at or after) is required and must carry a time zone (`Z` or `+hh:mm`); a value that swallows the next flag (`--error-text --apply`) is refused. There is no "requeue everything" mode. `--limit` defaults to 25, at most 200.
- Rows with neither a pull request number nor a ref are skipped with a reason (no newer-job check is possible for them).
- Only the newest dead job per host, repository and ref or pull request is requeued, and never when any newer job exists for that target (an old scan must not overwrite a newer commit status or PR comment). The `api` host (paid one-off scans), rows with paid, Stripe or credit metadata, and rows already requeued once are skipped, each reported with its reason.
- The same row is reused, so no duplicate event id. The old error, attempts and time are kept in `metadata.requeuedFromDead`. A second run changes nothing.
- No database or unreadable variable prints `NOT CHECKED` and exits 2. Rows already archived out of `scan_queue` are not touched.
