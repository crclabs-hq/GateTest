# Daily full-power scan

Craig 2026-11-21: every platform runs GateTest's FULL suite, UNCAPPED, in its
own CI once a day, whatever any session is doing, and the findings reach us the
same day. GateTest goes first; the other platforms copy it.

## What runs

`.gluecron/workflows/daily-full-scan.yml`, "Daily full-power scan":

- **When:** `40 7 * * *` (07:40 UTC), and `workflow_dispatch`. It avoids the
  03:15 dogfood nightly and the 05:00 precision corpus.
- **What:** `gatetest --suite full --json` over the whole tree of main: no
  `--diff`, no `--skip-module`, no lowered confidence. The merge gate's full-scan
  lane skips five modules (`mutation`, `e2e`, `unitTests`, `dataIntegrity`,
  `cveFeed`); this one skips none by choice. What the engine itself skips or
  defers is printed, not hidden.
- **Report:** a signed JSON report (HMAC-SHA256 over the provenance block and the
  findings digest), written by the scan into the run's report directory and
  checked straight away with `gatetest verify-report`. The workflow needs **no
  secrets**: the signing key is made fresh per run, so the signature proves the
  file on disk is intact and came from this run, not who made it.
- **Artifact:** `.daily-full-scan/` (the stdout report, the signed report, the HTML
  report, the SBOM, scan stderr, the verify output, the sha) uploaded as
  `daily-full-scan` by the Gluecron built-in `actions/upload-artifact`. That
  built-in takes `name` and `path` only, so the 14-day retention is the
  platform's setting, not ours; the verdict never depends on the upload.
- **Verdict:** `scripts/ops/daily-full-scan-verdict.js` prints the sha, files read
  of files tracked, modules passed / failed / not checked / crashed, and blocking
  findings, then `VERDICT: GREEN` or `VERDICT: RED`.

Why a new file and not an extension of `dogfood-nightly.yml`: that job bundles
single-module reports and the claim check, and a second purpose would make one
red run mean two things. One definition: dogfood-nightly keeps its own cveFeed
report and does not run the full suite.

## Measured (2026-11-21, one local run, loaded Mac, load average above 100)

| | |
|---|---|
| Wall clock | 517.8 s (8.6 min), sequential, no `--parallel` |
| Peak RSS | 716 MB (`/usr/bin/time -l`) |
| Files read | 4937 of 4974 tracked (99.3%); the banner says `4937 in scope`. The CLI is uncapped: the 4000-file cap is the hosted scan's, not the CLI's |
| Modules | 92 in the suite: 85 passed, 1 failed (`cveFeed`), 6 skipped (`unitTests`, `e2e`, `aiReview`, `agentic`, `bundleSize`, `zodSchemaPresence`), `mutation` deferred |
| Findings | 17 errors (3 blocking), 1478 warnings, 935 notes |

It fits one step under the 30-minute step cap with room to spare. If it stops
fitting, shard it by module group the way `precision.yml` shards; never raise the
cap. On that run the three blocking findings are real: `cveFeed` reports
advisories on `linkify-it` and `markdown-it` in our own lockfiles, so the first
dispatched run is expected to be RED for that reason.

## What red means

Any one of these turns the run red, and the verdict names it:

- the scan crashed or hit its `timeout` (exit other than 0 or 1; 124 is the timeout);
- no JSON report, no signed report, an unsigned report, or `verify-report` failed;
- the banner (files read) is missing, files read are under 95% of tracked files, or
  differ from files in scope, or any file was never read (`notChecked`), or the
  report says the tree was only partly read;
- a module crashed and was not checked;
- any blocking finding on main: main being dirty is a real signal.

The scan step has no `continue-on-error`; the artifact upload does, because it
proves nothing about the code.

## Does the schedule fire?

Gluecron has not always fired cron. `docs/ops/off-github.md` ("Most native
schedules have never fired", measured 2026-10-31) records zero scheduled runs for
most nightlies and a workaround: a push that touches the file re-syncs its stored
schedule. This file carries that header note. Whether `event: schedule` runs now
fire is NOT CHECKED here; the first dispatch proves the steps, and the first
07:40Z run proves the cron.

## For every platform

Copy `.gluecron/workflows/daily-full-scan.yml` into the platform's own
`.gluecron/workflows/` (or the equivalent on its CI), change the cron minute so
platforms do not all start at once, and swap the two commands below. Nothing else
changes: the verdict script is the one in this repo, so copy
`scripts/ops/daily-full-scan-verdict.js` beside it or fetch it by path from a
checkout of GateTest.

Node repos, in the scan step:

```sh
timeout 1500 npx --yes @gatetest/cli --suite full --json > "$D/report.json" 2> "$D/scan.err" || rc=$?
timeout 120 npx --yes @gatetest/cli verify-report "$D/reports/gatetest-report-latest.json" || vrc=$?
```

Bun repos:

```sh
timeout 1500 bunx @gatetest/cli --suite full --json > "$D/report.json" 2> "$D/scan.err" || rc=$?
timeout 120 bunx @gatetest/cli verify-report "$D/reports/gatetest-report-latest.json" || vrc=$?
```

Keep these, they are what makes it a real scan: `GATETEST_REPORT_DIR` pointing at
`$D/reports`, a fresh `GATETEST_REPORT_SIGNING_KEY` exported for both commands
(`openssl rand -hex 24`), `GATETEST_NO_TELEMETRY=1`, the `files-total.txt` from
`git ls-files`, a `timeout` on every step, no `--diff` and no `--skip-module`.
The platform also needs `.gatetest.json` left as it is: a repo may soften
nothing here, because this run is the uncapped baseline. Pin the CLI version in
`npx`/`bunx` (for example `@gatetest/cli@1.63.0`) once a platform wants a
reproducible baseline; unpinned follows the newest release.
