# GateTest JSON report schema

The JSON report is written to `.gatetest/reports/gatetest-report-<timestamp>.json`
(and `gatetest-report-latest.json`). Other tools parse it, so its field set is a
contract: `tests/report-schema-contract.test.js` runs the engine on a fixture
and fails if any field below is removed or renamed. Adding fields is always
allowed.

The one definition of the version and the pinned field list is
`src/core/report-schema.js`.

## Detecting the version

Read `schemaVersion` (a number) at the top level of the report. The current
version is `1`. A report without it predates this contract; treat it as
unversioned and do not rely on any field below.

The same number appears in the other formats:

- `--format json` stdout document: top-level `schemaVersion`.
- SARIF: `runs[0].properties.gatetestSchemaVersion`.
- JUnit XML: the `schemaVersion` attribute on `<testsuites>`.

## Deprecation rule

A pinned field is removed only one minor release after it appears in the
report's top-level `deprecated` array as `{ "field", "since", "removeIn" }`.
Removal or rename also bumps `schemaVersion`. Additions never bump it -
neither a new field nor a new value of an enumerated field such as
`gateStatus`. A consumer comparing `gateStatus === 'PASSED'` reads a new value
as not passed; one comparing `=== 'BLOCKED'` reads it as not blocked, which
matches the exit code. `src/core/report-schema.js` exports `GATE_STATUSES`.
At version 1, `deprecated` is empty.

## Stable fields

### Top level

- `schemaVersion` - the report schema version (see above).
- `gatetest` - the run's identity and verdict block.
- `summary` - whole-run counts and flags.
- `results` - one entry per module that ran.
- `failures` - modules that crashed or failed outright.
- `findings` - ranked, cross-module-deduplicated findings; what to display.
- `findingSummary` - counts over `findings` (may be `null` if the registry failed).
- `overrides` - accepted-risk overrides that applied this run; never merged into `findings`.
  Each carries `until` and `untilSource` (`explicit`, `default` — 90 days, printed —
  `legacy-default` or `undated`, both warned), `expired`, and `findings` / `modules`:
  every report of the defect it covered, across modules. A finding it covers has
  `overriddenBy` set and `blocking: false`.
- `flaky` - tests the flaky-test ledger measured as flaky that failed this run
  (`name`, `state`, `flips`, `runs`, `expiresAt`, ...). `state` is `quarantined`
  (the failure is a warning, not a block), `expired` (blocking again),
  `off` (`--no-quarantine`) or `unaccounted` (blocking: the runner's output
  could not account for every failure). Always an array; empty when none.
- `deprecated` - fields scheduled for removal; empty when none.
- `provenance` - which engine, modules and policy produced this report.
- `signature` - signature over `provenance`, or an explicit "unsigned" reason.

### `gatetest`

- `version` - engine version that produced the report.
- `timestamp` - ISO timestamp of the run.
- `gateStatus` - the verdict: `PASSED`, `BLOCKED`, `REPORT_ONLY`, `PARTIAL`
  or `NOT_CHECKED`.
  `REPORT_ONLY` means the gate was not applied (`--report-only`, or an active
  `--report-only-until` window): findings are reported, the exit code is 0,
  and no verdict was made - it is present whether or not errors were found.
  `PARTIAL` means a whole-run `--budget` stopped some modules from starting
  and none of the modules that ran blocked: not a pass, exit code 0 (2 under
  `--strict`). `NOT_CHECKED` means the budget ran out before any module
  started (nothing was inspected), or a licensed module the caller asked for
  by name (or by its own suite, `--suite no-slop`) had no entitlement: exit
  code 3 (2 under `--strict`). The same exit code holds with `--format json`.
  A licensed module that sits in the chosen suite but was not asked for by
  name (`noSlop` in `full`) and has no entitlement is listed in
  `licensedNotRun` (`{module, reason}`) and printed as not checked; it
  changes neither `gateStatus` nor the exit code, with or without `--strict`. A
  blocking finding in a module that ran is still `BLOCKED` (exit 1). A
  budget-limited run is never `PASSED`. All three were added at version 1 as
  additive enum members (see below).

### `summary`

- `duration` - whole-run time in milliseconds.
- `modules` - module counts (below).
- `checks` - check counts (below); the gate's source of truth.
- `modelVerdictsBlock` - whether model-judged findings may block this run.
- `nothingChecked` - true when no source file was found; a `PASSED` then means nothing was inspected.
- `deferred` - modules deliberately not run (suite deferral or budget).
- `budgetLimited` - true when `--budget` cut modules; the verdict is then `PARTIAL`, `NOT_CHECKED` or `BLOCKED`, never `PASSED`.
- `interrupted` - `null`, or `{ signal, running, notStarted }` when SIGTERM / SIGINT cut the run short: the module(s) in flight and the modules never started are NOT CHECKED (also in `deferred`), the verdict is `PARTIAL`, `NOT_CHECKED` or `BLOCKED`, never `PASSED`, and the exit code is 128 plus the signal. Separate from `budgetLimited` and `budget`.
- `budget` - `null` when no `--budget` was set, else `{ seconds, intended, ran, deferredCount, deferred }`:
  the budget, how many modules the run meant to start, how many ran, and the names of the ones it never started.
- `rootCause` - why, since which commit, and how to replay a `BLOCKED` run; `null` when passed.
- `enforcing` - false under report-only mode, where `PASSED` is advisory.
- `reportOnlyUntil` - the report-only window, or `null`.
- `flake` - the flake rate: `{ measured, rate, flakyTests, quarantined, expired, tests, runs, state, reason }`.
  `measured: false` (with a `reason`) means nothing was recorded - it is never a 0%.

### `summary.modules`

- `total`, `passed`, `failed`, `skipped` - module counts by outcome.

### `summary.checks`

- `total` - all checks run.
- `passed` - checks that passed.
- `failed` - checks that failed.
- `errors` - failed checks with severity error.
- `blockingErrors` - errors that block the gate.
- `blockingErrorsDeterministic` - blocking errors from deterministic rules.
- `blockingErrorsModelJudged` - blocking errors from model-judged findings.
- `softErrors` - low-confidence errors reported but not blocking.
- `modelJudged` - model-judged findings.
- `modelJudgedWouldBlock` - model-judged findings that would block under a stricter policy.
- `warnings` - failed checks with severity warning.
- `softWarnings` - warnings that are low-confidence.
- `flywheelSoftened` - warnings softened by field data.
- `demoted` - errors demoted to warnings by measured noise.
- `infoFindings` - informational findings.
- `baselined` - findings suppressed by the baseline.
- `ignoreSuppressed` - findings suppressed by ignore rules.

### `findingSummary`

- `total`, `blocking`, `softErrors`, `warnings`, `info` - counts over `findings`.
- `duplicatesCollapsed` - duplicates folded into one finding.
- `hiddenLowConfidence` - low-confidence errors held back.
- `modelJudged`, `modelJudgedWouldBlock` - model-judged counts.

### `findings[]`

- `id` - `<module>:<check name>`.
- `module` - module that raised it.
- `rule` - rule key, without file or line.
- `severity` - `error`, `warning` or `info`.
- `confidence` - 0 to 1.
- `verdictSource` - `deterministic`, `model` or `mixed`.
- `wouldBlock` - whether a stricter policy would block on it.
- `blocking` - whether it blocked the gate this run.
- `file` - repo-relative path, or `null`.
- `line` - line number, or `null`.
- `message` - human-readable description.
- `suggestion` - fix suggestion, or `null`.
- `evidence` - verified code quote, or `null`.
- `class` - defect class used for deduplication.
- `duplicateOf` - `id` of the finding this duplicates, or `null`.
- `ignoreLine` - the exact ignore line for this finding.

### `results[]`

- `module`, `status`, `duration` - module name, outcome and time in milliseconds.
- `totalChecks`, `passedChecks`, `failedChecks` - check counts for the module.
- `errors`, `blockingErrors`, `softErrors`, `warnings`, `softWarnings`, `flywheelSoftened`, `modelJudged`, `infoFindings` - the module's share of the `summary.checks` counts.
- `suppressedChecks` - checks suppressed by ignore or baseline.
- `scopedOut` - findings dropped by a narrowed (`--diff`) scan.
- `testImpact` - present only on a test-running module (`unitTests`, `integrationTests`) of a `--diff` scan: which test files ran (`selected`, of `totalTestFiles`), `mode` (`selected` or `full`), `reason` (why the full set ran, else `null`), `conservative` (tests kept because they reach a computed `require`/`import`), `changed`, `ignored` (docs and images), `unmapped` (what forced the full set) and the printed `line`.
- `fixes`, `appliedFixes` - count and detail of fixes applied.
- `error` - the module's crash message, or `null`.
- `checks` - the module's checks (below).

### `results[].checks[]`

Every check has:

- `name` - check name.
- `passed` - true or false.
- `timestamp` - when the check was recorded.
- `severity` - `error`, `warning` or `info`.
- `verdictSource` - as on `findings[]`.

A failed check additionally has `message`, `confidence` and `wouldBlock`
(same meanings as on `findings[]`). It may have `file`, `line`, `suggestion`
and `details`. `details` is an array of per-module detail objects; its entry
shape varies by module and is not pinned.

## Not pinned

Anything not listed above (for example `provenance` internals, `rootCause`
internals, and the extra module-specific keys some checks carry) may change
without a version bump.

### Crawl runs (additive, not pinned yet)

A `--crawl` run with page-level modules (`webHeaders`, `cookieSecurity`,
`accessibility`, `seo`) adds three keys on top of the pinned shape above
(#815). They are present only on crawl runs and never replace a pinned field:

- `findings[].url` - the crawled page the finding was observed on, when
  `file` is an absolute `http(s)` URL rather than a repo path.
- `findings[].pages` - every crawled page the same finding was observed on
  (site-wide findings are folded into one entry; `file`/`url` is the first
  page). Absent on findings seen on one page.
- `pageChecks` (top level) - `{ crawled, checked, notChecked, cap }`: how
  many pages the crawler fetched, how many the page-level modules audited,
  how many were left unaudited by `--crawl-check-pages`, and that cap.

They will be pinned in the next `schemaVersion` bump once their shape has
held for a release.
