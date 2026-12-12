# GateTest

### One gate. 125 modules. Self-healing CI.

[![npm](https://img.shields.io/npm/v/@gatetest/cli.svg)](https://www.npmjs.com/package/@gatetest/cli)
[![License: Proprietary](https://img.shields.io/badge/license-Proprietary-blue.svg)](LICENSE)
[![Modules](https://img.shields.io/badge/modules-125-purple.svg)](#what-it-replaces)
[![Tests](https://img.shields.io/badge/tests-6000%2B-brightgreen.svg)](#real-repo-proofs)
[![Node](https://img.shields.io/badge/node-%E2%89%A520-339933.svg)](https://nodejs.org/)

## Did the fix fix it, or hide it?

**An AI assistant asked to fix a bug often hides it instead: it skips the failing test, weakens the assertion, or wraps the error in an empty catch. The fake-fix detector reads the diff and says so.** Its pattern engine is deterministic and needs no API key. Rules include `fake-fix:pattern:test-skip-added`, `assertion-removed`, `empty-catch`, `return-true-stub`, `threshold-lowered` and `ts-ignore-added` (`src/modules/fake-fix-detector.js`), plus the test-integrity rules in `src/core/test-integrity-catalog.js`. Output captured by running the command on a fixture commit that drops a failing assertion and swallows the parser's error (line numbers are the fixture's):
```text
$ gatetest --module fakeFixDetector --project . --json
src/price.js:3          fake-fix:pattern:empty-catch        Empty catch block added
tests/price.test.js:5   fake-fix:pattern:assertion-removed  Assertion removed or weakened in a test (weakened)
```

Honest standing: these rules are advisory until their measured precision clears the blocking bar, so each finding is a warning (`"blocking": false`) and the gate prints `GATE: PASSED` with both listed.

**GateTest is a single CLI that runs 125 static-analysis modules against any codebase, then uses an AI fix engine to repair the findings it can.** It replaces SonarQube, Snyk, ESLint, Cypress, Lighthouse, axe, pa11y, and twenty-plus other tools with one config, one gate decision, and one report.

## Install &amp; Usage — 30 seconds

### CLI — the path that works today

GateTest is published on npm as `@gatetest/cli` (Node 20 or newer). Run it with no install:

```bash
npx -p @gatetest/cli gatetest --suite quick
```

or install it once:

```bash
npm install -g @gatetest/cli
gatetest --suite quick
```

To gate pull requests and the main branch, `gatetest --ci-init gluecron|github|gitlab|circleci|bitbucket` writes a complete, self-contained pipeline that runs the published CLI; see [Wire it into CI](#wire-it-into-ci--merjax-github-gitlab-circleci-or-bitbucket).

**Your first full run passes.** Turning a gate on against an existing codebase would otherwise fail on years of backlog nobody wrote this week, so a full-repo run that finds no `.gatetest/baseline.json` snapshots what is already there and exits green. Commit that file and every run after it fails on **new** findings only — pull requests are judged on the files they change from the very first run. Details under [baseline mode](#onboarding-a-mature-repo--baseline-mode).

### Editor — VS Code, Cursor, Windsurf, VSCodium

The whole engine in your Problems panel, before you commit. Every finding lands on the line that caused it, with the fix. Free, no account, and nothing leaves your machine.

- **VS Code:** search **GateTest** in the Extensions view, or install from the [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=GateTestHQ.gatetest).
- **Cursor, Windsurf, VSCodium, Gitpod, Eclipse Theia:** search **GateTest** in the Extensions view, or install from [Open VSX](https://open-vsx.org/extension/GateTestHQ/gatetest) — the registry those editors read. Same build, published on the same run.

### Everyday commands

```bash
gatetest --suite quick        # the fast suite
gatetest --suite full         # the 92-module engine suite
gatetest --diff               # only git-changed files
gatetest --list               # every module
gatetest --help               # every flag (reference below)
```

#### Flag reference

The flags used most often; `gatetest --help` is the complete, authoritative list (a test checks that every flag this README names appears in it).

| Flag | What it does |
|---|---|
| `--suite <name>` | Run a suite: `quick`, `standard` (default), `full` |
| `--module <name>` | Run the named module (a licensed module such as `noSlop` needs `GATETEST_API_KEY`) |
| `--skip-module <name>` | Skip a module inside the chosen suite; repeatable |
| `--parallel` | Run modules in parallel |
| `--diff` / `--since <ref>` / `--pr` | Scan only changed files: the working tree, since a ref, or against the pull request base |
| `--file <path>` | Scan only the named file(s); repeatable |
| `--json` (same as `--format json`) | One JSON document on stdout; progress goes to stderr |
| `--report-only` / `--strict` | Report without ever failing the gate / force blocking |
| `--budget <seconds>` | Whole-run wall-clock budget; work not started is reported as deferred, never as a pass |
| `--timings` | Print every module's elapsed time and a running total |
| `--list` | List every module |
| `--init` | Create `.gatetest/` and a starter `.gatetest/config.json` in the project |
| `--doctor` / `--doctor-quick` | Audit the environment for auto-fix prerequisites (`--doctor-quick` skips the live AI provider ping) |
| `--health` | Check the git host API connection (reachability, latency, rate-limit budget) without scanning |
| `--offline` | Nothing leaves the machine (see [Self-hosted and air-gapped](#self-hosted-and-air-gapped)) |
| `--telemetry-status` | Print whether anonymized telemetry is on, which setting decided it, and the host |
| `--version` | Print the version |

### No-Slop gate

`gatetest --suite no-slop --diff` is the pre-merge banned-pattern gate. It needs a GateTest key (`GATETEST_API_KEY`); without one the run exits 3 (not checked), so set the key as a secret in your CI before adding it as a step. Module `noSlop` also fails the run, as an error, on any line a change **adds** that carries an unfinished-work marker, a TypeScript suppression directive, an `any` annotation, an empty `catch` or a `console.log`: add `gatetest --module noSlop --since origin/main` as a CI step (also key-gated). It judges added lines only, says "not checked" when no diff base resolves, and a deliberate case carries `// no-slop-ok`. The rules are in [gatetest.io/no-slop](https://gatetest.io/no-slop).

The No-Slop Gate is a paid, key-gated module ($49/mo per org): it runs with a GateTest key in `GATETEST_API_KEY`, in hosted Full, Scan+Fix, Forensic and Continuous scans, and it is no longer in the default `standard` suite. Without a key it reports "not checked" and the exit code is unaffected.

### Pre-push sweep

Run the full pre-merge sweep locally in one command:

```bash
npm run sweep          # ~30-60s — tests + build + gate + secrets + self-scan
```

This runs the same seven checks that block a merge in CI. Verdict is green or red. Exit code is 0 or 1, matching CI exactly.

Fast path during iteration:

```bash
npm run sweep -- --fast    # skip tests + build, gate-only, ~3-5s
```

See `gatetest sweep --help` for every flag.

### Silencing a false positive — 10 seconds

Every scanner gets it wrong sometimes. When GateTest flags something you've judged safe, add one line to a `.gatetestignore` file at your repo root:

```gitignore
# Silence one rule from one module:
secrets:generic-api-key

# Silence a whole module:
deadCode

# Silence a rule everywhere it fires:
*:trailing-whitespace

# Scope a suppression to a path:
secrets:generic-api-key@tests/fixtures/**

# Skip a path entirely:
vendor/**
```

Write a rule exactly as the report prints it: `taint:sink:dom-inject` or `crossFileTaint:taint:sink:dom-inject` (a rule id may hold colons of its own), with an optional `@glob` after it. A bare module line (`secrets`) is the only whole-module form: `secrets:secrets` names a check called `secrets`, not the module. A two-part line whose first word is no module (`taint:sink`) names exactly that rule id, never the longer ids that start with it. To silence one finding only, give the whole check name with its file and line, for example `crossFileTaint:taint:sink:dom-inject:src/routes/deploy.tsx:1290`: a neighbouring line, another rule in that file and the same rule in another file stay reported. A line that cannot be read, names a module that does not exist, or matched no finding in the run is never silent: it is printed in the console and listed in the JSON report under `ignoreFile.notApplied` with its line number and the reason it had no effect.

A mute can expire: end any line with `until=YYYY-MM-DD` (inclusive, UTC) and an optional `reason="..."`, for example `secrets:generic-api-key@tests/fixtures/** until=2027-01-31 reason="vendored, see #42"`. Once the day has passed the line stops muting, the finding is reported again and the report says the mute expired; an unreadable date mutes nothing and is reported. A line with no `until` never expires.

**Coming from another scanner:** `gatetest import-suppressions [--dry-run] [--json] [--expires-days N]` reads `.snyk`, `.semgrepignore` and the Sonar suppressions in `sonar-project.properties` and writes each one as an expiring mute (CVE/GHSA ignores with a package path become expiring accepted risks). A date the source already carries (a Snyk `expires`) is kept; every other entry expires `N` days from the import (default 90, a whole number from 1 to 365; larger values are capped and the output says so). Entries with no GateTest equivalent are listed as NOT CHECKED with the reason, an already expired Snyk ignore is not imported, re-running adds nothing and never extends a line already in the file (it prints it as KEPT).

Suppressed findings are excluded from the gate decision and every failure count, but stay visible in a `suppressedChecks` list — nothing is silently hidden. Two more controls:

- `gatetest --noise` — ranks your noisiest modules and prints the exact ignore line to copy. The same signal, aggregated across every opted-in scan, is published rule by rule at [gatetest.io/noise](https://gatetest.io/noise).
- **Auto-softening** — a module you chronically dismiss stops blocking the gate on its own (never on thin evidence: it takes repeated dismissals at a high fire-rate).

### Inline markers from other tools

If your code already carries suppressions from other scanners, GateTest honours them on a **trusted** scan (your CLI or your own CI), as a comment on the finding's line or on the comment-only line directly above it. A marker inside a string literal does nothing. Each marker covers one rule family:

| Marker | Covers |
|---|---|
| `gitleaks:allow`, `gluecron:allow-secret` | secret detectors |
| `nosec`, `gluecron:allow-static-scan` | static security rules |
| `nosemgrep` / `nosemgrep: <rule-id>` | static security rules / that rule only |
| `selfcheck-ignore` / `selfcheck-ignore <rule-id>` | secret and static security rules / that rule only |
| `NOSONAR` | every rule on that line (Sonar's meaning) |

Secret detectors are `secrets`, `secretRotation` and the credential patterns of `security`; static security rules are the code-security modules (`security`, the language modules, `ssrf`, `authBypass`, `cookieSecurity`, `tlsSecurity`, `crossFileTaint`, ...). The two families do not overlap. A finding is suppressed only when every line it names carries a covering marker. A high-confidence live credential (or a secret whose type cannot be classified) is never suppressed by a marker, and the report says so. An **untrusted** scan (the free public PR comment, public grades) honours none of them and reports how many findings carry one. A marker that is present but does nothing (another rule family, another rule id, only some of a finding's lines, or text inside JSX that is not a comment) is reported as "not suppressed" with the reason. The report counts what was suppressed and by which marker; `NOSONAR` is shown as line-wide.

### Accepting a real risk — recorded, expiring

`.gatetestignore` is for a **false positive**: "this rule is wrong about my
repo." It is silent (no reason, no expiry) and permanent — the right tool
when the finding shouldn't exist at all.

An **accepted risk** is for the other case: the finding is real, you accept
it anyway, and you want that decision on the record with a reason and a
review date — not a bypass nobody can see:

```bash
gatetest --accept-risk secrets:apiKey:src/legacy-client.js:42 \
  --reason "internal tool behind VPN, rotation ticketed for Q1" \
  --until 2026-12-31 --by craig --persist
```

`--accept-risk <finding-id>` takes the same id `--format json` prints as
`issues[].id` (`<module>:<check>`); repeat the whole group for more than one
finding. `--reason` is required — without it the override is a loud warning
(exit 2 under `--strict` or in CI) and is never applied. `--until` is the
review date: past it, the finding **blocks again**, with a message naming
the expired override — an accepted risk that nobody revisits is exactly the
UNRECORDED bypass this feature exists to prevent. Nothing is accepted
forever: without `--until` the override expires 90 days from today, and the
run prints that date; a recorded entry with no `until` is warned about on
every run. One defect reported by several modules (an `eval()` flagged by
two of them) is covered by one override, whichever of their ids you name.
`--persist` writes the
override into `.gatetest/accepted-risks.json`, an array of
`{ id, reason, by, until, created }` committed and reviewed like any other
file; without `--persist` the override applies to this run only.

An accepted risk **never disappears from the report** the way a
`.gatetestignore` suppression does — it stops blocking, but stays visible in
a separate `overrides` array in the JSON report, in the PR comment's
"Accepted risks" section, and as a SARIF `suppressions` entry (so GitHub's
Security tab shows it dismissed *with your reason*, not silently absent).

| | `.gatetestignore` | Accepted risk |
|---|---|---|
| The finding is | wrong (false positive) | real, accepted on purpose |
| Reason required? | no | yes |
| Expires? | never | always — `--until`, or 90 days (printed) |
| Visible after applied? | in `suppressedChecks` only | in the report, PR comment, and SARIF |

**The policy is reviewed as policy.** `.gatetest.json` and `.gatetestignore` are what
every later PR is judged by, so a PR that changes them says so: a suppression added
to `.gatetestignore`, a module disabled, the gate set to report-only or the block
threshold raised in `.gatetest.json` each produce a `Gate policy changed` warning on
that PR — reported, never blocking, quiet on comments and on tightening. Every
signed report records the SHA-256 of both files (`gatetest verify-report` prints
them), so two reports that disagree can be told apart by policy, not only by
engine.

Project-wide options live in `.gatetest.json` at the repo root (suites, per-module config and severity overrides via `modules.<name>.severity`, thresholds, paths); you write that file by hand. `gatetest --init` does not create it: it creates a `.gatetest/` directory (with `reports/`, `screenshots/`, `baselines/` and `modules/`) and, if none exists, a starter `.gatetest/config.json`, then prints "GateTest initialized successfully!".

A key this version does not read is reported, never silently dropped: the console header prints `config: N keys not recognised and ignored: a, b, c`, the JSON report carries `config.ignoredKeys`, and `gatetest --doctor` lists them, with a "did you mean" for near misses and dotted paths for keys nested in a known section. Unknown keys never change the gate verdict or exit code. There is no `gating.mode`: the gate blocks on error-severity findings; to run advisory use `--report-only`, or `"reportOnlyUntil": "YYYY-MM-DD"` for a time-boxed window.

### Deterministic vs. model-judged findings

GateTest runs two kinds of checks. Most modules (secrets, syntax, lint, crossFileTaint, and the rest of the deterministic majority) are rules: given the same input they always produce the same verdict. A handful of modules (aiReview, agentic, architectureDrift, intentVerification, regressionPredictor, and the AI-engine half of fakeFixDetector) ask a model to judge the code — a different kind of evidence, and one that shouldn't be weighted the same as a rule firing.

Every finding carries a `verdictSource`: `deterministic`, `model`, or `mixed`. **A model-judged finding never blocks the gate by default** — it's reported as a warning, with `wouldBlock: true` preserved on the finding so you can see what a stricter policy would have decided. Opt model-judged findings INTO blocking with:

```bash
gatetest --suite full --model-verdicts-block
```

or `.gatetest.json`:

```json
{ "gate": { "modelVerdictsBlock": true } }
```

or the environment variable `GATETEST_MODEL_VERDICTS_BLOCK=1`. Every surface shows the split: the console summary prints deterministic vs. model-judged blocking counts, the JSON report tags each finding's `verdictSource`, SARIF carries it under `properties.verdictSource` for the GitHub Security tab, and the PR comment labels model-judged findings so a reviewer knows which alerts are a rule and which are an opinion.

### Reporting a false positive

Silencing a finding hides it from your gate; reporting it is how the rule itself
gets fixed for everyone. `gatetest report-fp <module:rule> --reason "<text>"`
prints a prefilled issue URL and never sends anything on its own. That URL
points at the source repository, which is not public today, so it does not open
for outside users yet: send the same `module:rule` id and reason through
[gatetest.io/support](https://gatetest.io/support) instead. Every retraction ships with a control-pair
test pinning the exact line that should stay quiet, and the running count —
reported, retracted, median hours to a fix — is published at
[gatetest.io/trust](https://gatetest.io/trust#false-positive-sla).

### Onboarding a mature repo — baseline mode

Turning a scanner on against a large existing codebase usually means drowning in a backlog you didn't write. GateTest's baseline mode grandfathers everything that exists today so the gate only ever fails on **new** findings — "clean as you code."

```bash
# Guided first run: scans, captures .gatetest/baseline.json, and prints the
# per-module count, the .gatetest.json snippet for a grace period, and the
# exact CI line — everything below, without piecing it together yourself.
gatetest baseline --init

# Or the plain flag, if you just want the snapshot with no recap:
gatetest --baseline

# From now on, normal runs pass on the pre-existing findings and only
# block on NEW ones. Baselined findings stay visible, never hidden.
gatetest --suite full
```

Fix a baselined finding and it's gone for good; the count is tracked per file, so adding a *second* secret to a file that already had one baselined re-blocks the gate (you can't sneak a new problem in behind an old one). Refresh the snapshot after paying down debt with `gatetest --baseline` (or re-run the wizard); delete `.gatetest/baseline.json` to see everything again.

#### A grace period while the team triages — `--report-only-until`

`--report-only` (below) is advisory forever — useful locally, a bad CI default, since nobody comes back to remove it and a gate that can never turn red is not a gate. `--report-only-until <YYYY-MM-DD>` is the time-boxed version: advisory up to (not including) that UTC date, then automatically ignored — the gate starts enforcing on its own, no second PR to flip a flag.

```bash
gatetest --suite full --report-only-until 2026-10-15
```

or `.gatetest.json` (the flag wins when both are set):

```json
{ "reportOnlyUntil": "2026-10-15" }
```

`--strict` wins over either. Every surface says which mode ran and why: the console line ("report-only until 2026-10-15 (19 days left) — findings are shown, nothing blocks"), `--format json`'s `enforcing` / `reportOnlyUntil` fields, and the PR comment, which headlines "Not checked" with no grade (a report-only run is not a pass, and a grade is only given to a full, enforced scan). `gatetest grade` follows the same rule: it prints `<letter> <score>` for a full, enforced scan and nothing on stdout for a report-only run, a run cut short by `--budget`, or a missing report, with one "not checked" line on stderr saying why — so the Action's `grade` and `score` outputs are empty for them, and a `threshold` is not evaluated (the step logs a warning that the grade gate did not run). An invalid date is a usage error (exit 2, UTC ISO dates only); a date that has already passed prints one warning and enforces. `gatetest baseline --init` suggests a date 14 days out.

### Testing pages behind a login — authenticated crawl

The live crawler can carry a session so it reaches authed areas (`/dashboard/*`, account pages) instead of bouncing off the login redirect:

```bash
# A header (repeatable), a cookie, or an exported browser session —
# values support ${ENV_VAR} so secrets stay out of committed config:
gatetest --crawl https://app.example.com --crawl-header "Authorization: Bearer ${TOKEN}"
gatetest --crawl https://app.example.com --crawl-cookie "session=${SESSION}"
gatetest --crawl https://app.example.com --crawl-storage-state state.json
```

Session material is only ever sent to the target's own origin — never to third-party links, assets, or cross-origin redirects. Without a session, a crawl that hits a login wall tells you exactly which flag to add rather than silently skipping the protected pages. The hosted scanner at [gatetest.io](https://gatetest.io) accepts the same session auth.

### A polite crawl

The crawler fetches nothing robots.txt disallows for it. Pages are counted and reported as `N pages not fetched (robots.txt Disallow)`; disallowed images, scripts and stylesheets as `N assets not checked: robots.txt Disallow` (they are not looked at by the broken-asset checks). That is "not checked", never clean: a crawl with nothing else wrong reads `ALL CLEAR (N URLs not fetched: robots.txt / sensitive auth)`, never a bare ALL CLEAR, and the skips do not count toward the not-checked share that fails the exit code. They also do not use up `--crawl-max`. A `Crawl-delay` is applied up to 10 s and reported; all politeness waits together are capped at half the crawl's time budget (the report says when the cap is hit), and asset and link checks that the time budget cut off are counted.

A 429 backs off only the rate-limit bucket that answered (the bucket named by `RateLimit-Policy` / `X-RateLimit-Policy` / `X-RateLimit-Bucket`, else the URL path) and honours that bucket's `Retry-After`; one request is in flight per host. Password reset, forgot-password, magic-link, 2FA/OTP, verify-email, unsubscribe, logout and delete-account URLs, and any link marked to require POST, are never requested and are reported as `N sensitive auth URLs not fetched`. For your own authenticated run, `--crawl-allow-sensitive-auth` lifts the URL patterns (never the POST rule). The JSON carries `timing` (median/p95 TTFB, the 429 URLs with their Retry-After) and `politeness`, which counts pages, assets and links apart.

With the browser engine (Chromium, the default when Playwright is installed) the policy governs the pages the crawler navigates to and the external links it checks. What Chromium itself loads for a page (scripts, images, XHR) is outside the policy and is reported as "not checked", not as obeying robots.txt.

### Claude Code plugin — an agent can't say "done" until the work is

The plugin ships inside the npm package, in `plugins/claude-code/`. Load that directory as a local plugin for a session (after `npm install @gatetest/cli` it sits under the package's directory in `node_modules`); the command is in the [plugin README](plugins/claude-code/README.md). A one-line `/plugin marketplace add` install needs a public source repository and is not available today.

A Stop hook blocks the agent while its diff still adds a stub, a TODO, a skipped or removed test, a secret or a blocking finding; hooks on `git commit` and `git push` deny them on a blocking finding; and the MCP server below is registered for you. A package-install check (on by default; it queries the public npm, PyPI and crates.io registries, and `GATETEST_INSTALL_CHECK=0` turns it off) catches hallucinated dependency names. Anything it could not check is said, never passed. Details: [`plugins/claude-code/`](plugins/claude-code/README.md). Without the plugin, `gatetest --init-claude-md` writes the same hooks into `.claude/settings.json`.

### Claude Code / MCP — scan, look at the live page, read production errors, verify the fix

Connect GateTest directly to Claude Code (or any MCP-compatible AI) in one command:

```bash
claude mcp add gatetest -- npx -y @gatetest/mcp-server
```

31 tools in four groups:

| Group | Tools | What it does |
|-------|-------|--------------|
| **Scan the code** | `scan_local`, `run_module`, `list_modules`, `check_health`, `fix_issue`, `explain_finding`, `compose_pr`, `scan_url`, `scan_repo`, `get_badge`, `get_report`, `audit_log`, `compare_repos`, `sovereign_aibom`, `sovereign_php_audit`, `sovereign_ide_audit`, `sovereign_ci_template`, `sovereign_trust_verify`, `sovereign_calibrate` | Scan and fix local code, a live URL or a public repository, plus offline sovereign AIBOM, PHP/IDE auditing, CI templates, trust-bundle attestation verification, and prover calibration |
| **See the live page** | `capture_screenshot`, `get_visual_diff`, `run_live_checks` | Capture the rendered page as an image; report runtime and console errors on a live URL |
| **Read production errors** | `get_production_errors`, `resolve_stack_trace`, `blame_regression` | Sentry/Datadog/Rollbar errors with file:line; resolve a minified stack trace via source maps; find the git commit that introduced a line. The last two are also CLI subcommands (`gatetest trace`, `gatetest blame`), one implementation for both entry points |
| **Verify the fix** | `verify_fix`, `run_tests`, `stream_logs`, `query_db`, `http_request`, `report_defect` | Pass/fail re-check scoped to the files you edited; run the project's tests; tail logs; read-only queries; call an API; file a deduplicated GateTest defect report |

Works with Claude Code, Cursor, Windsurf, Continue, and Cline. See [`@gatetest/mcp-server` on npm](https://www.npmjs.com/package/@gatetest/mcp-server) for the full tool reference and example prompts.

### Website — no install at all

Visit [gatetest.io/web](https://gatetest.io/web) and paste any URL. You get a free preview and a paid full report. For WordPress sites use [gatetest.io/wp](https://gatetest.io/wp).

### Wire it into CI — Merjax, GitHub, GitLab, CircleCI or Bitbucket

Don't hand-write the pipeline. One command scaffolds a complete, conventional config:

```bash
gatetest --ci-init gluecron   # Merjax: .gluecron/workflows/gatetest.yml
gatetest --ci-init github     # .github/workflows/gatetest.yml
gatetest --ci-init gitlab     # .gitlab-ci.yml
gatetest --ci-init circleci   # .circleci/config.yml
gatetest --ci-init bitbucket  # bitbucket-pipelines.yml
```

Each generated config gates the right thing at the right time rather than running
everything everywhere: a **quick, diff-scoped** scan on merge requests and pull
requests, a **full** scan on the main branch, and a separate security stage. JUnit
and SARIF are emitted to `.gatetest/reports/` and wired into the platform's native
test-reporting and artifact storage, so failures show up in the UI instead of only
in the log. Every job runs the published CLI (`npx -p @gatetest/cli gatetest`), so
nothing is installed into your project, and `--ci-init` never overwrites a pipeline
file you already have (generate into an empty directory with `--project <dir>` and
copy the jobs you want instead).

**GitLab merge request widget.** `gatetest --gitlab` writes GitLab's Code Quality
(`gl-code-quality-report.json`) and SAST (`gl-sast-report.json`) reports, and
`gatetest gitlab-mr-note` posts one merge request note.

On any other CI — Jenkins, Buildkite, Drone — the CLI is the whole
integration:

```bash
npx -p @gatetest/cli gatetest --suite full --junit --sarif
```

Onboarding an existing codebase? Pair this with **baseline mode** above so the gate
only fails on new findings.

### Merge queues and monorepos

**Merge queues.** A `gatetest --pr` run on a `merge_group` event is scanned diff-scoped
against the *queue's* base (the event payload's `base_sha`, which the engine resolves
through one shared base resolver — the same one `--pr`, prSize and the fake-fix
detector use, so no module measures a different diff from another). Add `merge_group:`
under `on:` in your workflow and nothing else changes.

**Path filters.** In a monorepo, scope the gate to the packages it owns in
`.gatetest.json`:

```json
{ "paths": { "include": ["packages/api", "packages/shared/**"], "exclude": ["**/fixtures/**"] } }
```

A bare directory means everything under it; `*` is one segment, `**` any depth;
exclude wins. The filter applies at the one file walk every module shares, findings
from modules with their own lookups are dropped at the runner, and every report says
so — `Scope: .gatetest.json paths — include packages/api (3 finding(s) outside it
not shown)` — and carries it in the signed provenance. No `paths` key, no filter.

### Replay a failing CI run locally

Reproduce any failing GitHub Actions run on your laptop in seconds:

```bash
gatetest replay https://github.com/<owner>/<repo>/actions/runs/<run-id>
```

This fetches the run, identifies which steps failed, and runs them locally
against your current working tree. Output tells you whether the failure
reproduces, doesn't reproduce (flaky CI), or hits a different error.

Authentication is optional — if you have a `GITHUB_TOKEN` set or `gh` CLI
installed, replay can read private repo runs. Otherwise it uses the
unauthenticated rate limit (60 req/hour, fine for a few replays).

When a gate is blocked inside GitHub Actions, the log and the checks tab
already carry this command with the run's URL filled in.

### Self-hosted and air-gapped

The engine is an npm package with four runtime dependencies that reads your tree and
writes to `.gatetest/`. The only thing that can leave the machine is the
anonymized telemetry flush, which is **on by default**: module and rule ids with
integer counts and one anonymous install id, never code, file paths, findings or
repo names. Three ways to turn it off: the environment variable `GATETEST_TELEMETRY=0`
(or `GATETEST_NO_TELEMETRY=1`), `"telemetry": false` in `.gatetest.json`, or `--offline`.
Switch it with `GATETEST_TELEMETRY=1|0` or
`"telemetry": true|false` in `.gatetest.json` (`GATETEST_NO_TELEMETRY=1` still
works as an alias for off); `gatetest --telemetry-status` prints the current
setting, which switch decided it and the host. The first run prints exactly what
is sent, once. The upload also carries one anonymous install id, a random UUID at
`~/.gatetest/install-id` that is created only while telemetry is on and is never
derived from your machine, user, paths or repositories; delete the file to reset
it. Uploads go only to `gatetest.io`: a `GATETEST_TELEMETRY_URL` (or a
base-URL override) on any other host is refused unless you set
`GATETEST_TELEMETRY_ALLOW_HOST=1`, which is how a self-hoster points it at their
own ingest. The AI-backed fix paths are opt-in and need
`ANTHROPIC_API_KEY`. For an air-gapped runner, make that a stated promise:

```bash
gatetest --suite full --offline        # or GATETEST_OFFLINE=1
```

Under `--offline` nothing leaves the machine: no telemetry upload, no AI calls
(`--fix` / `--auto-pr` are refused with a message, `gatetest fix` exits 2), no live
API ping from `--doctor`. The console prints the mode, the summary carries
`offline: true`, and the signed provenance records it — so a report produced inside
the perimeter can be verified outside it with `gatetest verify-report` and the key.
There is no licence server and no account; nothing expires.

### The JSON report is a versioned contract

Every JSON report carries a top-level `schemaVersion`; the stable fields,
version rules and deprecation policy are a contract kept in the source repository
and pinned by a test there. `gatetest --format json` prints the document.

### Redirecting or disabling report output

Every scan writes reports (`.gatetest/reports/`) and two memory stores
(`.gatetest/memory.json`, `.gatetest/memory/`) into the scanned checkout by
default — fine for a normal dev machine, not for a CI runner, a monorepo, or
anyone scanning a read-only tree, where it leaves `git status` dirty with no
way to opt out.

```bash
# Redirect everything (reports + memory) to one path instead:
gatetest --suite full --report-dir /tmp/gatetest-out    # or GATETEST_REPORT_DIR=/tmp/gatetest-out

# Or write nothing to disk at all — the console summary and --format json's
# stdout document are unaffected, exit codes unchanged:
gatetest --suite full --no-artifacts                    # or GATETEST_NO_ARTIFACTS=1
```

`--report-dir` wins over the env var, which wins over `.gatetest.json`'s
`reporting.outputDir`, which wins over the default. If you keep the default
location, add `.gatetest/` to that repo's `.gitignore` — GateTest prints a
one-line stderr hint after the summary the first time it notices that repo's
own `.gitignore` doesn't cover it (never in `--format json` mode, never with
`--no-artifacts`).

### Flaky tests: measured, quarantined, and they expire

The `flakyTests` module reads test source for the shapes that flake. The
engine also *measures* it: each time it runs your tests (`unitTests`, when the
runner is `node --test` — TAP or spec output), it records every test's
pass/fail per run in `.gatetest/memory.json` (same consent switch as telemetry;
test names are hashed, never stored or uploaded). A test that passed **and**
failed on the same commit, or flipped 2 or more times in its last 10 runs, is
flaky.

A flaky test's failure is reported as a warning — `quarantined flaky test
(flipped 3 of last 10 runs)` — instead of blocking, and is listed in the
console, the JSON report (`flaky[]`, `summary.flake`) and the PR comment. The
quarantine lasts 14 days from the first time the test was flagged; after that
the failure blocks again unless the flake is fixed. A test that fails on every
run is never quarantined — that is a real failure.

```bash
gatetest --suite standard --no-quarantine   # block on every failing test again
```

Tune it in `.gatetest.json`: `"flaky": { "flips": 2, "window": 10, "quarantineDays": 14, "quarantine": true }`.
The README badge gets a last segment, `flake N%`, once a run is on record, and
`flake not measured` before that.

### Gitignored paths and build output

By default, a scan skips anything matched by the repo's `.gitignore` (root +
nested, negation-aware) plus a built-in build-output name set (`.next`/
`.next-*`, `dist`, `build`, `out`, `coverage`, `.turbo`, `.cache`, `.nuxt`,
`.svelte-kit`, `target`) — a customer's committed build output is not their
code. Untracked-but-not-ignored files are always scanned. Pass
`--include-ignored` to scan everything anyway; the summary prints how many
paths were skipped either way.

### Docker

The release workflow builds an image to GitHub Container Registry,
`ghcr.io/crclabs-hq/gatetest`, but the image trails the CLI: as of 2026-11-13 the
newest release tag published is `1.62.0` (checked against the registry's tag list), and no `1.63` tag exists, while the CLI on npm
is newer. The npm package is the current path (`npx -p @gatetest/cli gatetest --suite quick`);
use the image only if you need that older engine in a container. It is primarily the
gatetest.io website plus the sandbox worker, but the scan engine ships in the same image
at `/app`, so `docker run` with CLI-flag arguments (anything starting with `-`) runs a scan
instead. With no arguments it serves the site on port 3000:

```bash
# Run the bundled (older) CLI against a repo on the host, no npm install:
docker run --rm -v "$PWD:/repo" ghcr.io/crclabs-hq/gatetest:1.62.0 --project /repo --suite quick

# Self-host the site + API instead (needs the environment the site reads; /api/health answers without it):
docker run --rm -p 3000:3000 --env-file .env.local ghcr.io/crclabs-hq/gatetest
```

The container runs as an unprivileged user, so the mounted repo must be readable
by it (it writes the report to `.gatetest/` in the mount).

### Verify a scan report

Every JSON report (`.gatetest/reports/gatetest-report-latest.json`) carries a
`provenance` block — engine version, runtime, which modules ran, which were
skipped or deferred, the suppression state, and a SHA-256 digest of the
findings — and, when `GATETEST_REPORT_SIGNING_KEY` is set where the scan runs,
an HMAC-SHA256 signature over it. The key must be at least 16 characters; a shorter key is treated as no key and the report is written unsigned.

```bash
gatetest verify-report .gatetest/reports/gatetest-report-latest.json --key "$GATETEST_REPORT_SIGNING_KEY"
```

`VERIFIED` means the signature matches the provenance and the findings still
match the digest — neither block can be edited without the other noticing.
Without a key the report says `signature.unsigned` explicitly rather than
carrying a decorative field.

### Compliance evidence pack

```bash
gatetest --suite full --compliance
```

Writes `.gatetest/reports/gatetest-compliance-<timestamp>.json` and `.md`: every
finding filed under **OWASP Top 10 2021** and **CIS Controls v8**, control by control, with the raw results behind the tables
and the same provenance + signature as the JSON report, so `gatetest verify-report`
proves the pack was not edited after the scan. Three states, never two: a control is
**PASS** only when a module mapped to it ran and found nothing; **NOT CHECKED**
when no mapped module ran in that suite (and the report names which, and why);
**NO MODULE** when nothing in the engine maps to it. Modules without a framework
mapping are listed as unattributed rather than filed under a catch-all.

### EU Cyber Resilience Act evidence pack

```bash
gatetest --suite quick --cra
```

Writes `.gatetest/reports/gatetest-cra-<timestamp>.json`: a CycloneDX 1.5 SBOM built
offline from `package-lock.json` (name, version, purl, integrity hashes), with the
same provenance + signature as every report, so `gatetest verify-report` verifies it.
It states what it does not cover: CRA conformity is not certified, vulnerability-handling
processes are not assessed, no vulnerability data is included, and any other lockfile
(Cargo.lock, yarn.lock, ...) is named as **not checked** rather than yielding an empty SBOM.

### European Accessibility Act evidence pack

```bash
gatetest --module accessibility --eaa
```

Writes `.gatetest/reports/gatetest-eaa-<timestamp>.json`: the accessibility module's findings,
each mapped to the WCAG 2.1 success criteria it is evidence against (EN 301 549 maps to WCAG 2.1
AA), a **draft** accessibility statement for you to complete, and the same provenance + signature
as every report, so `gatetest verify-report` verifies it. It is evidence, not a verdict. It lists
what it does not cover: manual testing, assistive-technology testing, non-web content, and any
criterion the module does not check. If the accessibility module did not run or had nothing to
audit, the pack says **not checked** rather than reporting a clean result.

### PCI DSS payment-page script inventory

```bash
gatetest --pci https://shop.example.com/checkout
gatetest --pci https://shop.example.com/checkout --pci-baseline last-month.json
```

Writes `.gatetest/reports/gatetest-pci-<timestamp>.json` (and `gatetest-pci-latest.json`): every
script on the page (external, inline, and scripts added at runtime when a browser is installed)
with its sha256, whether it carries an SRI `integrity` attribute, an indicative CSP coverage, and
first- or third-party by registrable domain (requirement 6.4.3). Change detection (11.6.1)
reports added, removed and changed scripts against `--pci-baseline` or the previous `-latest`
pack; with no baseline it says "change detection not checked", never "no changes". The pack is
signed and `gatetest verify-report` verifies it. It is not a QSA assessment or certification;
authorisation and justification of each script, payment-iframe contents served by a PSP, and
anything the page could not load are listed as not assessed or not checked.

### Root-cause a bug from the CLI

```bash
# Resolve a minified stack trace back to original file:line:column
cat error.log | gatetest trace -

# Find which commit introduced a specific line (read-only — never
# checks out or mutates the working tree)
gatetest blame src/app.js --line 42
```

Both subcommands share the exact same engine as the MCP `resolve_stack_trace`
and `blame_regression` tools — run them by hand or let your agent call them
mid-fix-loop; the answer is identical either way. Run `gatetest trace --help`
or `gatetest blame --help` for the full option list.

---

## The flywheel — why GateTest gets cheaper over time

```
                ┌──────────────────────────┐
   CI BREAKS    │  Failed workflow run     │
       ──>      └────────────┬─────────────┘
                             │
                ┌────────────▼─────────────┐
                │  AI CI-fixer reads logs  │
                │  + failing files         │
                └────────────┬─────────────┘
                             │
              ┌──────────────┼──────────────┐
              │              │              │
              ▼              ▼              ▼
         ┌────────┐    ┌────────┐    ┌────────┐
         │  AST   │ →  │  Rule  │ →  │ Recipe │   ─── ALL FREE ───
         └────┬───┘    └────┬───┘    └────┬───┘
              │             │             │   (none matched?)
              └─────────────┴─────────────┘
                             │
                             ▼
                ┌──────────────────────────┐
                │ AI fix — paid, one shot  │
                │ Result distilled into a  │
                │ recipe for next time     │
                └────────────┬─────────────┘
                             │
                             ▼
                ┌──────────────────────────┐
                │  PR opens with the fix   │
                │  + regression test       │
                └──────────────────────────┘
```

**First time we see a pattern: the AI layer. Every time after: free.** The longer you run GateTest, the cheaper it gets.

---

## What it replaces

One config, one bill, one gate decision. Twelve-plus tools dissolve into single CLI flags.

| Their tool                                 | GateTest module                                    |
| ------------------------------------------ | -------------------------------------------------- |
| Snyk Code, Dependabot, npm audit           | `security`, `dependencies`                         |
| SonarQube                                  | `codeQuality` + every other module                 |
| ESLint, Stylelint                          | `lint`                                             |
| Cypress, BrowserStack, Sauce Labs          | `e2e`                                              |
| Lighthouse                                 | `performance`                                      |
| axe, pa11y                                 | `accessibility`                                    |
| Percy, Chromatic                           | `visual`                                           |
| git-secrets, TruffleHog                    | `secrets`, `secretRotation`                        |
| hadolint, dockle                           | `dockerfile`                                       |
| actionlint, zizmor, StepSecurity           | `ciSecurity`                                       |
| tfsec, Checkov, Terrascan                  | `terraform`                                        |
| kube-score, kubeaudit, Polaris             | `kubernetes`                                       |
| Stryker, Pitest                            | `mutation`                                         |
| broken-link-checker                        | `links`                                            |
| _(none — fragmented across ESLint rules)_  | `errorSwallow`, `nPlusOne`, `flakyTests`           |
| _(none — no static tool exists)_           | `redos`, `moneyFloat`, `logPii`, `tlsSecurity`     |
| _(none — runtime profilers only)_          | `resourceLeak`, `raceCondition`, `retryHygiene`    |

**Twelve-plus tools. One config. One bill.** Full module catalogue: run `node bin/gatetest.js --list` or read it on [gatetest.io](https://gatetest.io).

---

## Tiers and pricing

Scan tiers are one-time payments via Stripe at checkout — no auto-renew. Continuous and MCP are monthly subscriptions; manage or cancel them yourself at [gatetest.io/billing](https://gatetest.io/billing) (enter your checkout email, get a secure Stripe portal link by email — update your card, view invoices, change plan, or cancel). Refunds only at our discretion for scans that failed to start or crashed mid-way without producing a report (contact `support@gatetest.io`).

| Tier              | Price   | What you get                                                                                                                                       |
| ----------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Quick Scan**    | $29     | 4 modules — syntax, linting, secrets, code quality. Fastest path to a first signal. Scan-only — no auto-fix.                                       |
| **Full Scan**     | $99     | Every module that applies to a repository — 92 of the 125 (live-site and WordPress modules need a deployed site; mutation + chaos run via the GitHub Action or a nightly instead — they need a CI runner to execute your test suite, and mutation re-runs it once per mutant). Every scan prints what it deferred and where that work runs. SARIF + JUnit reports via the CLI / GitHub Action. Scan-only — auto-fix ships at the Scan + Fix tier. |
| **Scan + Fix**    | $199    | Everything in Full, plus a second-AI pair-review critique on every fix and an architecture-shape design-observations report.                   |
| **Forensic Scan** | $399    | Everything in Scan + Fix, plus real AI diagnosis on every finding, cross-finding attack-chain correlation, board-ready CISO report (findings mapped to OWASP Top 10 and CIS Controls v8, with a 30/60/90-day remediation plan), and a CTO-readable executive summary. Mutation testing and chaos / fuzz pass are also available via the GitHub Action (`mutation: true` / `chaos: true`) — they need a CI runner to execute your test suite and a headless browser, so they ship with the Action rather than the website-only scan. |
| **Continuous**    | $49/mo  | Scan every push via the GitHub App. Unlimited deterministic push scans plus a monthly AI-review allowance. Fix PRs are a per-scan upsell.    |
| **MCP**           | $29/mo  | The **hosted** remote MCP endpoint — use GateTest from web/mobile AI clients or locked-down machines, plus hosted scan history (`gtmcp_` key delivered by email after checkout). The **local** MCP server (`npx @gatetest/mcp-server`) is 100% free — every tool runs on your machine with your keys. |

Live prices and Stripe checkout at [gatetest.io](https://gatetest.io).

---

## Honest limits

GateTest is not magic. The things it does not yet do, said out loud:

- **Headless-browser modules (`liveCrawler`, `runtimeErrors`, `explorer`, `chaos`) do not run inside the hosted web request.** The hosted URL scan runs its static probes inline and hands the headless runtime pass to the platform worker tier, best effort — if that dispatch fails the report says so and the rest of the scan continues. Full power requires the CLI or local dev.
- **Hosted repo scans are capped.** The free Quick tier reads a 60-file sample (manifests first, so monorepo discovery still works); the engine tiers (Full, Scan + Fix, Forensic) read the whole repo up to 4,000 files, bounded by the engine's time budget. The CLI scans everything with no cap.

---

## Architecture

**Static engine.** 125 modules, every one extending `BaseModule`. Each module is a self-contained scanner that emits checks at three severity levels (error blocks the gate, warning reports, info is informational). The runner is `EventEmitter`-based, supports parallel execution, diff-mode (`--diff` scans only git-changed files and runs only the project's test files the import graph says they touch — the full set, with the reason printed, when a change cannot be mapped; `--all-tests` forces the full set), watch mode, and five output formats (Console, JSON, HTML, SARIF for the GitHub Security tab, JUnit XML for any CI). The gate has four small runtime dependencies (`acorn`, `pngjs`, `pixelmatch`, and the MCP SDK) — `node bin/gatetest.js --list` runs anywhere Node 20+ runs.

**Website and payments.** [gatetest.io](https://gatetest.io) is Next.js 16 with the App Router, Tailwind 4, and Stripe in per-scan upfront-charge mode. Scan tiers are one-time payments at checkout with no auto-renew and no hold-then-capture flow; Continuous, MCP and the No-Slop Gate are monthly subscriptions. All scan state is persisted in Stripe metadata so the request handlers stay stateless across requests — there is no shared in-memory state and no webhook is required for the critical user flow. The scan executes inside the request and reports back directly.

**AI layer.** In the CLI the customer brings their own `ANTHROPIC_API_KEY` and pays the provider directly. On the website the key is managed and the cost is folded into the tier price. Every AI success is distilled into a recipe by the flywheel orchestrator (see [`lib/`](lib/) and the AI CI-fixer at [`scripts/ai-ci-fixer.js`](scripts/ai-ci-fixer.js)) so subsequent runs on the same pattern are deterministic and free.

The CLI is proprietary software provided free to run on your machine. The one thing that can leave it is the anonymized telemetry upload, which is on by default and carries only module and rule ids with counts and one random install id — never code, paths, findings or repo names (what is sent and the three ways to turn it off: [Self-hosted and air-gapped](#self-hosted-and-air-gapped)). The AI-backed fix paths are the only other network use, and they are opt-in.

---

## Real-repo proofs

GateTest is dogfooded against itself on every push, and the team runs the full Forensic pipeline against external production codebases before shipping changes that touch the deeper tiers. The records below are kept in the source repository, which is not public today and whose proof files are not part of the npm package:

- **AI CI-fixer end-to-end run** — full orchestrator path exercised (log → parse → AI → patch → gate → commit → push → PR)
- **GateTest scanning itself** — quick-suite self-scan, 30 of 39 modules pass, 37 errors found and triaged
- **Iterative fix loop on the live repo** — one-attempt fix on `src/runtime/alerts.js`, 8.5 seconds wall time, syntax gate green
- **Forensic scan of Tallrig** (May 2026, under the platform's first name, since retired) — Bun + Turbo TypeScript monorepo, 754 errors found, 23 of 39 modules pass, two critical attack chains including a supply-chain CI takeover <!-- retired-ok: dated proof filename -->
- **Forensic scan of Gluecron.com** — 649 errors and three chains (incl. an "operational lock-in" chain neither finding describes alone)
- **Pair-review and architecture annotator on the self-scan** — Phase 2 deliverables exercised end-to-end
- **Full Forensic pipeline on the self-scan** — 12 of 12 findings diagnosed, four chains including a session-forgery vector

---

## Develop and contribute

The source repository is not public today, so there is no public clone URL; the published package is the way to run and inspect the engine:

```bash
npm install -g @gatetest/cli
gatetest --list
```

Bug reports and feature requests are welcome at [gatetest.io/support](https://gatetest.io/support). The pre-commit and pre-push hooks under [`src/hooks/`](src/hooks/) run the gate locally.

---

## License

Proprietary — All Rights Reserved. See [LICENSE](LICENSE).

---

<sub>
GateTest is built and maintained at <a href="https://gatetest.io">gatetest.io</a>.
Talk to the team via the chat on the site. File bugs at <a href="https://gatetest.io/support">gatetest.io/support</a>.
</sub>
