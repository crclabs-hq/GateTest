# ADR-037: A session-independent audit loop (read-only auditor, then issues, then builders)

**Status:** PROPOSED, 2026-11-30. Stage 1 (the auditor, its probes, its timer and its signed report) ships in the PR that adds this file and runs read-only in dry-run-safe mode. Stages 2 to 4 are designed here and wait for the steps in section 9.
**Mandate (owner Craig, 2026-11-30):** "We need something in read-only to find out what's going on with an honest audit, and then we pass it on to a builder... this is supposed to be automated. I'm not always sitting in front of the computer... it needs to be for 100,000 platform. Infrastructure, architecture, with you as lead, automated, fully authorized."
**Plan item:** none yet; add one to `docs/plans/build-plan.json` when stage 2 is scheduled.
**Numbering:** 037 is the next free number. ADR-036 is taken by the finding-outcome flywheel (PR 10891, branch `feat/finding-outcome-flywheel`). Checked 2026-11-30 against `gluecron/main`, that branch and `gluecron/docs/adr-035-compiled-npm` with `git ls-tree`. <!-- retired-ok: git remote and compatibility names -->
**Builds on, and does not redesign:** `src/core/deploy-lag.js` (deploy lag), `website/app/lib/backup-status.js` (backups), `src/core/patch-sla.js` (patch clocks), `src/core/report-provenance.js` (report signing), `website/app/lib/db-driver.js` (the one SQL client), ADR-009 (host hardening, the unit sandbox), ADR-036 (`finding_outcomes`, read here, never written).

## 1. What is true today (measured 2026-11-29/30)

| # | Fact | Evidence |
|---|---|---|
| 1 | **Production failures went unnoticed for days.** 191 scans died out of memory in 8 days, rising to about 60 a day. Nothing raised them; the only detection was an agent happening to look. | Craig's session, 2026-11-30; `scan_queue` rows with `status = 'dead'` and last error "ran out of memory" |
| 2 | The same failure is live as this ADR is written: in the last 24 h `scan_queue` held 263 `done`, 50 `dead` (every one "The scan ran out of memory on this repository", terminal) and 13 `not_checked` (331 rows 20 minutes later; 19 % dead or not checked). | read-only `SELECT status, count(*) FROM scan_queue WHERE created_at > now() - interval '24 hours' GROUP BY 1` as the `gatetest` user on `gatetest-1`, 2026-11-29 19:49Z |
| 3 | The journal records every abort: `[engine-child] engine:out-of-memory: killed by SIGABRT (V8 out-of-memory banner)`, once per scan, 6 in the hour before the dry run. The `gatetest-web` unit runs `--max-old-space-size=640`. | `journalctl -u gatetest-web --since "1 hour ago" -g "heap"`; `systemctl show gatetest-web -p Environment` |
| 4 | **No automated check watches any of it.** The box has timers for the queue tick, watches, pull-deploy, backup, restore drill and estate sweep, and each only does work; none judges the system. The overnight loop is one interactive Claude session that shepherds PRs and never audits the running system. | `systemctl list-timers` on `gatetest-1`; `docs/handoff/LEDGER.json` |
| 5 | The detectors already exist as one-off readers and are not scheduled: `scripts/ops/deploy-lag.js` (exit 0/1/3), `scripts/ops/platform-feedback-inbox.js`, `/api/platform-status` (`patch`, `backups`). Their three-state vocabulary (ok, breach, not checked) is the one this ADR extends. | `scripts/ops/`; `src/core/patch-sla.js`; `website/app/lib/backup-status.js` |
| 6 | The database has **no read-only role.** The app connects as `gatetest` over the local socket (peer auth, `DATABASE_URL` host `/var/run/postgresql`), `default_transaction_read_only` is `off`. | `SHOW default_transaction_read_only` and `current_user` through the app's own driver, 2026-11-29 |
| 7 | A hosted result record has the module `status` values `passed`, `skipped`, `failed`, and per-module keys `findings, duration, checks, notChecked, bands, status, details, issues, name`. A crashed module is recorded as `failed` with no findings (`src/core/runner.js`: "a crash with no findings is not a pass"). | the same query shape over `scan_queue.result_json->'modules'`, 24 h: 20,848 passed, 19 skipped, 238 failed |
| 8 | The finding-outcome flywheel's `finding_outcomes` table (migration 0012, PR 10891) is not on the box yet (`to_regclass('finding_outcomes')` is null). | same session |
| 9 | The forge's CI read token on the box (`/etc/gatetest/gluecron-ci-read.token`) is read-only; no issue-scoped write token exists for the box. | `ls -la /etc/gatetest`, names and modes only | <!-- retired-ok: the box file keeps its pre-rename name -->

## 2. Target state (100,000 customers)

At that scale a human looking is not a detector: a 1 % regression is a thousand customers. Detection is a property of the system, in four layers, each of which works with the layers above it switched off.

1. **A deterministic, read-only auditor on every box, no AI, on a systemd timer.** `scripts/audit/estate-audit.js` runs a catalogue of probes (section 3) every 15 minutes, each three-state, and writes a signed JSON report. It is code that can be unit-tested with fixtures, costs nothing per run and cannot hallucinate. It is the only layer that must never be down.
2. **Findings become Merjax issues, deduplicated by fingerprint.** Each breach has a fingerprint (`sha256(probe + key)`, never the measured value). One open issue per fingerprint, labelled `auto-audit` with a `severity:P0|P1|P2` label, the measured value, the threshold and the evidence. A recurrence reopens the closed issue; a probe that reads ok for 24 hours closes it. Unknown (`not_checked`) opens nothing and closes nothing.
3. **An agent layer turns an `auto-audit` issue into a builder brief and then a reviewed PR under the merge contract.** The agent reads the issue and the report (never the database), writes a brief (files, tests, control pair, "do not merge"), launches a builder, and the PR goes through "CI — merge gate" and an independent review by an agent that did not write it. The merge is the orchestrator's, as today. The agent layer is not a detector; if it is down, issues still open and Craig still hears (layer 4).
4. **Escalation.** A P0 with no acknowledgement (a comment by a human or by the agent layer, or a linked PR) for 30 minutes mails Craig through the existing mail transport (`website/app/lib/mail-transport.js`). A P0 that stays open past 4 hours mails again. The mail carries the issue link and the one-line summary, nothing else.

What this is not: the auditor does not fix anything, does not restart anything and holds no write credential for the database or the box. A finding is evidence; a builder acts on it through a PR.

## 3. Probe catalogue (stage 1, `scripts/audit/probes/`)

Every probe returns `ok`, `breach` or `not_checked`. A probe that throws is `not_checked`. A probe never reports `ok` for a source it could not read (Doctrine #1). Each has a breach test and a quiet control in `tests/audit-probes.test.js`.

| Probe | Reads | Breach | Severity | not_checked when |
|---|---|---|---|---|
| `heap-aborts` | journal, `gatetest-web`, last hour | 3 or more engine out-of-memory aborts | P1; P0 at 15 | the journal is unreadable |
| `scan-health` | `scan_queue`, 24 h | per repo (5+ scans): 25 % dead or not checked; global (20+ scans): 15 % (P1), 40 % (P0) | P1, P0 | the query fails |
| `module-crash` | `scan_queue.result_json`, 24 h | a module `failed` with no findings in 20 % of 10+ runs | P1 | the query fails |
| `queue-wait` | `scan_queue` | p90 of start minus enqueue above 300 s (5+ samples); oldest runnable row waiting past 900 s | P1; P0 | the query fails |
| `timer-liveness` | `systemctl show` | a timer inactive or past about four cadences (tick 10 min, watches and pull-deploy 20 min, backup 36 h, restore drill 8 days, estate sweep and patch floors 36 h; a timer left out is named with its reason in `UNWATCHED`); the queue-drain service not active | P0 (tick, backup, drain), P1, P2 | `systemctl` unreadable; a timer never fired is named in `notCheckedUnits`, not passed |
| `deploy-lag` | `src/core/deploy-lag.js` | main green 30+ minutes and live differs | P1; P0 at 120 min | the forge or live URL is unreadable |
| `backup-age` | `backup-status.js` | no good dump in 36 h, or failed; restore drill older than 8 days; no verified off-box copy | P0; P1; P2 | no health file is readable |
| `patch-lag` | local `/api/platform-status` `patch` | Node or Postgres past its SLA (7 days / 72 h) | P1 | the block is missing or its floors are stale |
| `page-5xx` | loopback `/`, `/pricing`, `/api/health`, `/api/platform-status` | any 5xx or no answer; all failing | P1; P0 | never (loopback refusal is the web unit being down) |
| `corpus` | forge runs of "Precision corpus — Nightly" | newest completed run red, or none in 36 h | P1 | no forge token, or the forge is unreadable |
| `fp-candidates` | `finding_outcomes` (ADR-036), SELECT only | a rule with 20+ outcomes, 50 % or more `suppressed` or `reported_fp` | P2 | the table does not exist or is unreadable |

`fp-candidates` reads the flywheel's table and applies one threshold; the labelling logic stays in `src/core/finding-outcomes.js` and is not copied. Its P2 is input for a builder under the control-pair rule, never a standing change (Doctrine #16).

Measured by a dry run on `gatetest-1` at 19:50Z, 2026-11-29: `heap-aborts` breach (6 in the hour), `scan-health` breach (19 % of 331), `corpus` breach (latest nightly run red), `module-crash`, `queue-wait` (p90 0 s over 32 scans), `timer-liveness` (7 units), `deploy-lag` (3 min), `backup-age`, `page-5xx` ok; `patch-lag` not checked (`floors_stale`), `fp-candidates` not checked (table absent). The incident that went unnoticed for 8 days is caught by two probes at once.

## 4. Fingerprint, dedupe and closing

- Fingerprint: `sha256(probeId + "\n" + key)` truncated to 16 hex. A key names the thing (`web-unit`, `repo:github/owner/name`, `module:ssrf`, `gatetest-tick.timer`, `rule:<id>`), never a number, so a worsening count updates nothing.
- The issue body starts with `<!-- auto-audit fp=<fp> probe=<id> -->`. That marker, not the title, identifies the issue; a hand-written issue is never touched.
- Policy (`scripts/audit/emit-issues.js`, `planActions`, pure and tested): new fingerprint creates; closed issue reopens with a "recurred" comment; open issue is left alone unless the severity changed (retitle and comment); an open issue whose probe measured and no longer lists the key starts a 24-hour clock and closes with a comment when it completes; a breach in between resets the clock; `not_checked` resets it and changes nothing else.
- The only state between runs is `state.json` (`okSince` per fingerprint) in the audit directory. Losing it restarts the 24-hour clocks and nothing else. No state is kept in a process.

## 5. Security posture

- **Read-only by three layers.** (a) The SQL guard (`lib.readOnly`) accepts one SELECT, WITH or SHOW statement and refuses anything else, tested with writes, DDL and a second statement. (b) The unit sets `PGOPTIONS=-c default_transaction_read_only=on`, so every session is read-only before its first statement; the report records the measured value (`db.readOnly`). (c) A dedicated Postgres role `gatetest_audit` (`pg_read_all_data`, `default_transaction_read_only = on`) is the target; it does not exist today (section 1, row 6), so stage 1 runs as the app's own role under (a) and (b). Creating it is a root step (section 9).
- **Parameterised SQL only.** Every value is a bind parameter; no string is built from input.
- **Probe evidence is counts, names and timestamps.** No log line, code, token or customer content leaves the box; the journal probe forwards two timestamps and a count. A test fails if a log line appears in a result.
- **The forge token is its own and issue-scoped.** `GATETEST_AUDIT_FORGE_TOKEN` or `/etc/gatetest/audit-forge.token`, created with issue scope on `ccantynz/gatetest` only. The auditor never uses the owner PAT and never the CI read token. Without it `--emit-issues` reports `not_checked`.
- **The unit is sandboxed** (ADR-009): `User=gatetest`, no capabilities, `ProtectSystem=strict`, one writable path, `/var/lib/gatetest/audit`, declared once as `StateDirectory=gatetest/audit` (systemd creates it owned by `gatetest` and makes it writable under `ProtectSystem=strict`; there is no separate `ReadWritePaths` entry, and `bootstrap.sh` ensures it too), the app's secret vault `InaccessiblePaths`, `MemoryMax=256M`. It reads `DATABASE_URL` from `/etc/gatetest/audit.env`, never the app's whole env file.
- **Signed report.** HMAC-SHA256 over canonical JSON through `signProvenance` (`src/core/report-provenance.js`), key `GATETEST_REPORT_SIGNING_KEY`. With no key the report says `signature.algorithm: "none"` and why; unsigned is never silent.
- **Private repositories stay private.** The probes name repositories (`owner/name`, host) as evidence; the issues go to `ccantynz/gatetest`, a private repository. No probe reads file contents.

## 6. Staged execution (each stage its own PR)

| Stage | Change | Needs |
|---|---|---|
| 1 (this PR) | ADR, `scripts/audit/` (auditor, 11 probes, report, issue emitter), `scripts/audit/systemd/gatetest-audit.{service,timer}`, runbook `docs/ops/estate-audit.md`, a `CLAUDE.md` rule. Default is a dry run; the unit runs `--write` only. New boxes enable the timer through `bootstrap.sh`. | review under the merge contract; the root install in section 7 on the existing box |
| 2 | Turn on issue emission: the audit token and a drop-in adding `--emit-issues`. Observe a week of issues for false opens (a breach threshold is tuned only by changing it in the probe and its control pair). | the credentials in section 9 |
| 3 | The agent layer: a scheduled agent (the existing `schedule` mechanism on the admin subscription, no server key) reads open `auto-audit` issues, writes a builder brief, launches a builder, links the PR on the issue. Builders and reviewers keep the merge contract. | Craig's go to schedule it (it spends subscription time) |
| 4 | Escalation: the P0 acknowledgement rule and the mail. A small route or script on the box using `mail-transport.js`; P0 only, rate-limited to one mail per fingerprint per 4 hours. | Craig: confirm the address; `MAIL_PROVIDER` already configured |
| 5 | Fleet: the same auditor, config-driven probes, on `gatetest-ci-1` (ADR-013) and each estate platform's box, one issue repository per platform. Per-tenant breach rates (not only per-repo) once tenancy is real. | ADR-013 box; Craig per platform |

## 7. Installing stage 1 on the existing box (root; `bootstrap.sh` does the same on a new one)

```bash
cd /opt/gatetest   # after pull-deploy has this change
install -m 0644 scripts/audit/systemd/gatetest-audit.service scripts/audit/systemd/gatetest-audit.timer /etc/systemd/system/
install -d -m 0750 -o gatetest -g gatetest /var/lib/gatetest/audit
systemctl daemon-reload
systemctl enable --now gatetest-audit.timer
systemctl start gatetest-audit.service && journalctl -u gatetest-audit -n 20 --no-pager
```

Without `/etc/gatetest/audit.env` the database probes read `not_checked` and the report says why; that is correct, not a failure. The units live in `scripts/audit/systemd/` (not `infra/`, a zero-touch zone for builders, guardrail G1). The pull-deploy path does not install units today (`deploy-on-box.sh` syncs the web unit only), so these commands are the install.

## 8. Cost, testing, rollback

- **Cost:** about 2 s of CPU and under 60 MB of memory per run, 96 runs a day, one 20 KB report per run (700 kept, about 14 MB). Stage 3 spends admin-subscription time only; no server key (Meter 3). No new dependency.
- **Testing:** `tests/audit-probes.test.js` (every probe's three states and a control pair, the SQL guard, catalogue shape) and `tests/audit-report-emit.test.js` (fingerprints, signing and tamper, report writing and pruning, issue policy including dedupe, reopen, 24-hour close and the `not_checked` rule, the forge client, the CLI dry run, the unit files). Proven on the real box read-only (section 3).
- **Rollback:** `systemctl disable --now gatetest-audit.timer`. The auditor writes only its own directory; nothing else depends on it.

## 9. Steps that need Craig's hands (also in `docs/ops/blocking-on-craig.json`, id `estate-audit-credentials`)

1. **Read-only database role and env file** (root on `gatetest-1`): create `gatetest_audit` with `pg_read_all_data` and `default_transaction_read_only = on`, a `pg_hba` local entry for it, and `/etc/gatetest/audit.env` (0640 root:gatetest) holding its `DATABASE_URL`. Commands in `docs/ops/estate-audit.md`.
2. **Signing key:** add `GATETEST_REPORT_SIGNING_KEY` to `/etc/gatetest/audit.env` (a new random key; keyboard to file, never chat).
3. **Issue-scoped forge token** (stage 2): a Merjax token with issue scope only on `ccantynz/gatetest`, in `/etc/gatetest/audit-forge.token` (0640 root:gatetest). Boss Rule 9 (public-facing communication) does not apply: the issues are internal.
4. **Stage 3 go** (the agent layer) and the **stage 4 address**.

## 10. Alternatives rejected

- **An AI auditor.** Not deterministic, not unit-testable, costs per run and can miss or invent a failure; the failure that went unnoticed was a number crossing a line. AI belongs in layer 3, where judgement is the job.
- **An external monitor (a hosted uptime or APM service).** A second vendor holding our queue contents and logs; the platform rule is zero egress and no new third party (Boss Rule 7), and an uptime ping would not have seen 191 dead scans behind a healthy 200.
- **Probes inside the web app** (a route the tick calls). The web unit is the thing that was dying; a monitor inside the patient dies with it, and `/api/platform-status` is public. The auditor is a separate process under its own sandbox.
- **Postgres-side alerting (pg_cron, triggers).** Needs write privileges and an extension; reads logs and systemd state poorly.
- **One more session-resident overnight loop.** Is the thing this replaces: it stops when the session does.
- **Prometheus and Alertmanager.** A good fit later at fleet scale (stage 5 can export the report as metrics); today it is a new service on a 2 vCPU box for eleven probes.

## 11. Rules rewritten

`CLAUDE.md` gains one rule under ALWAYS-ON: the audit report, not an agent happening to look, is the detection source, and an `auto-audit` P0 is read before new work. No rule is weakened.
