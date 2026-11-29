#!/usr/bin/env node

/**
 * GateTest CLI - Command-line interface for the GateTest QA system.
 *
 * Usage:
 *   gatetest                    Run standard test suite
 *   gatetest --suite full       Run the full test suite
 *   gatetest --suite quick      Run quick checks only
 *   gatetest --module security  Run a specific module
 *   gatetest --module visual    Run visual regression tests
 *   gatetest --validate         Validate CLAUDE.md file
 *   gatetest --report           Show latest report
 *   gatetest --list             List available modules
 *   gatetest --init             Initialize GateTest in a project
 */

// A scan runs in a supervised child so a kill ends it even when a module is stuck in
// synchronous work, and installs its own signal handlers before anything else (GT-F.263).
const interruptSupervisor = require('../src/core/interrupt-supervisor');
// The child re-runs the SAME entry script (the first-party wrapper takes its grant in-process, so
// re-running bin/gatetest.js itself would lose it).
if (interruptSupervisor.superviseScan(process.argv.slice(2), process.argv[1] || __filename)) return;
const interrupts = interruptSupervisor.installInterruptHandlers(process.argv.slice(2));

const path = require('path');
const fs = require('fs');
const { GateTest } = require('../src/index');
const { siteUrl: publicSiteUrl } = require('../src/core/site-url');
// Argument parsing lives in src/core so it can be unit-tested — this file
// runs main() at import time and exports nothing, so anything defined here
// is unreachable from a test. See the module header for the silent
// unknown-flag bug that survived because of exactly that.
const {
  parseArgs,
  describeArgProblems,
  argProblemsAreFatal,
  projectPathProblem,
  resolveFileFilter,
  USAGE_EXIT_CODE,
} = require('../src/core/cli-args');
const { buildJsonOutput, scanExitCode } = require('../src/core/json-output');
const { crawlReportPaths, crawlExitCode, crawlResultLabel, buildCrawlFindings, crawlFindingIds } = require('../src/modules/live-crawler-report');
const { createConvergenceGuard, REASONS: CONVERGENCE_REASONS } = require('../src/core/convergence-guard');
const { resolveReportDir, resolveMemoryRoot, ENV_REPORT_DIR, ENV_NO_ARTIFACTS, DEFAULT_REPORT_DIR, DEFAULT_ROOT_DIR } = require('../src/core/report-paths');
const { isValidIsoDate } = require('../src/core/onboarding-mode');
const { CI_HOST_IDS, CI_HOST_ALIASES } = require('../src/core/ci-templates');
const { DEFAULT_CONFIG, unknownNameError } = require('../src/core/config');
const { moduleLoadFailureError, MODULE_LOAD_FAILED } = require('../src/core/registry');

/** Run the --module selection: one name keeps runModule, several run as one summary. */
function runNamedModules(gatetest, names) {
  if (names.length === 1) return gatetest.runModule(names[0]);
  return gatetest.runModules(names, { module: names.join(','), requested: names });
}

/** The usage error for a --module / --suite name that does not exist, or null. */
function unknownRunName(gatetest, args) {
  try {
    if (args.modules && args.modules.length) {
      for (const name of args.modules) {
        if (gatetest.registry.get(name)) continue;
        const reason = gatetest.registry.loadFailure(name);
        if (reason) throw moduleLoadFailureError(name, reason);
        throw unknownNameError('module', name, gatetest.registry.list());
      }
    } else if (args.suite) {
      gatetest.config.getSuite(args.suite);
    }
    return null;
  } catch (err) {
    if (err && (err.code === 'GATETEST_UNKNOWN_NAME' || err.code === MODULE_LOAD_FAILED)) return err.message;
    throw err;
  }
}

/**
 * `--project <path>` must name an existing directory, or the run is a usage
 * error — never a green scan of a directory this process created to have
 * somewhere to write the report (reproduced 2026-09-14). Shared by the scan
 * flow and `gatetest fix`, which resolve the root separately.
 */
function requireProjectDir(projectRoot) {
  const problem = projectPathProblem(projectRoot);
  if (!problem) return;
  console.error(`[GateTest] Error: ${problem}`);
  console.error('[GateTest] Nothing was scanned. Check the --project path (it is resolved against the current directory).');
  process.exit(USAGE_EXIT_CODE);
}

const HELP = `
  GateTest - Advanced QA Gate System
  Nothing ships unless it's pristine.

  USAGE
    gatetest [options]
    gatetest sweep [sweep-options]   Run the Bible's pre-merge sweep (tests +
                                     build + module load + gate + secrets +
                                     TODOs + self-scan) and exit 0 if green,
                                     1 if any blocking step failed. See
                                     "gatetest sweep --help" for details.
    gatetest scan  [options]         Explicit alias for the default scan flow
                                     (same as running gatetest with no
                                     subcommand). Useful for unambiguous
                                     scripts.
    gatetest verify-report <file>    Check a report's signature + findings digest
    gatetest grade | comment-summary | check-run | ci-fix | suggestions | track-non-fixable
                                     The CI Action's helper steps (grade, PR
                                     summary comment, check run, AI auto-repair, inline
                                     suggestions, issue tracking). They read
                                     the job's env and post to the git host
                                     named by GITHUB_API_URL (GitHub or
                                     Gluecron); each exits 0 and says why when
                                     it posts nothing.
                                     'grade' prints "<letter> <score>" on stdout
                                     for a full, enforced scan and NOTHING on
                                     stdout for a report-only run, a run cut
                                     short by --budget, or a missing report; a
                                     "not checked" line on stderr says why.
    gatetest replay <run-url>        Reproduce a failing CI run locally
                                     (run 'gatetest replay --help' for detail)
    gatetest fix --apply [options]   Run AI fix engine and apply changes directly
                                     to files on disk. No git branch, no PR.
                                     Works entirely locally. Requires
                                     ANTHROPIC_API_KEY. See 'gatetest fix --help'.
    gatetest train [options]         Run all flywheel trainers locally —
                                     pattern miner, recipe promoter,
                                     regression-test generator, cross-repo
                                     promoter, adversarial mutator. Outputs
                                     land at ~/.gatetest/trainers/. See
                                     'gatetest train --help' for options.
    gatetest trace <file|-> [opts]   Resolve a minified/bundled stack trace
                                     back to original file:line:column via
                                     source maps. Same engine as the MCP
                                     resolve_stack_trace tool. See
                                     'gatetest trace --help'.
    gatetest blame <file> --line <n> Find which git commit introduced a
                                     specific line — read-only, never
                                     checks out or mutates the working
                                     tree. Same engine as the MCP
                                     blame_regression tool. See
                                     'gatetest blame --help'.
    gatetest usage [options]         Your usage meter: scans, fixes,
                                     findings, AI tokens and estimated cost
                                     across every surface, BYOK and metered
                                     runs listed separately. Reads
                                     GATETEST_API_KEY (a gt_live_ REST key);
                                     --json for the raw report. See
                                     'gatetest usage --help'.
    gatetest report-fp <id> --reason "<text>"
                                     Print a prefilled GitHub issue URL
                                     reporting a false positive. Sends
                                     nothing. <id> is the module:rule id
                                     .gatetestignore uses. See
                                     'gatetest report-fp --help'.
    gatetest baseline --init        Onboarding wizard: scans, captures
                                     .gatetest/baseline.json, and prints the
                                     per-module count, the .gatetest.json
                                     snippet for a --report-only-until grace
                                     period, and the CI line that enforces on
                                     NEW findings only. See
                                     'gatetest baseline --help'.

  OPTIONS
    --suite <name>     Run a test suite: quick, standard, full (default: standard)
                       "full" is the ${DEFAULT_CONFIG.suites.full.length}-module engine. It deliberately does
                       NOT run mutation testing, which re-runs your whole
                       test suite once per mutant — minutes, not seconds.
                       Every scan prints what it deferred. Run it directly
                       with "gatetest --module mutation", or via --suite
                       nuclear / the GitHub Action, where a CI runner can
                       afford a complete pass.
    --module <name>    Run a specific module by name
                       Licensed modules (noSlop, the No-Slop Gate, $49/mo
                       per org) run only with a key in GATETEST_API_KEY;
                       without one they report "not checked" and the exit
                       code is unaffected. ${publicSiteUrl('/pricing')}
    --skip-module <name>
                       Skip a specific module within the chosen suite.
                       Repeatable. Useful for CI gates that want most of
                       the suite but want to defer slow modules (e.g.
                       mutation testing) to a nightly run.
    --validate         Validate the CLAUDE.md file
    --report           Display the latest test report
    --all              Show every finding. By default the scan ends with a
                       short ranked list of what matters plus a count of
                       what was not shown — 800 streamed warnings is not a
                       report, it is a wall.
    --noise            Show which modules are noisy for this repo (fire-rate +
                       dismissals, learned from scan history) and which have
                       been auto-softened. Silence noise via .gatetestignore.
    --standing         Show how many rules are proven / warning / unproven
                       (ADR-021). Read-only: it labels rules, it does not change
                       what blocks. "unproven" means not yet proven.
    --list             List all available test modules
    --init             Initialize GateTest in the current project
    --init-claude-md   Generate CLAUDE.md for this project, install the Claude Code
                       hooks (.claude/settings.json) and write gatetest-scan.js
    --health           Check the GitHub API connection (reachability, latency,
                       rate-limit budget) without running a scan
    --parallel         Run modules in parallel
    --stop-first       Stop on first module failure
    --fix              Auto-fix safe issues (formatting, imports, etc.)
    --auto-pr          After a failed gate, AI-fix every finding with a file path
                       and open a pull request on your git host with the fixes.
                       Needs ANTHROPIC_API_KEY plus the host's credentials:
                       GitHub remote -> gh CLI authenticated (or GH_TOKEN);
                       Merjax remote -> MERJAX_API_TOKEN (alias GLUECRON_API_TOKEN). Any other host:
                       the fix branch is pushed and the PR is left for you
                       ("PR not opened: <reason>" is printed).
                       Use this in CI to turn "gate blocked" into "gate blocked
                       BUT here is a PR to merge."
    --auto-pr-base <ref>    Base branch for the auto-PR (default: current branch)
    --auto-pr-branch <name> Override the auto-generated branch name
    --model <name>     AI model for fixes (fix --apply and --auto-pr):
                       sonnet (default) | opus | fable — or a full model id
                       from your provider. Env fallback: GATETEST_FIX_MODEL.
                       Runs on YOUR OWN ANTHROPIC_API_KEY (bring-your-own-key):
                       calls go straight from your machine to the provider, you
                       control the spend. fable is the most capable at ~3.3x
                       the default's cost per token.
    --since <ref>      Incremental scan: only check files changed since <ref>
                       (branch, tag, or commit SHA). Skips full-graph modules
                       (importCycle, deadCode, crossFileTaint, openapiDrift).
                       Security and PR-meta modules always run in full.
    --pr               Incremental scan: auto-detect base branch from
                       GITHUB_BASE_REF (CI) or fall back to origin/main.
                       Shortcut for --since in pull-request workflows.
    --diff             Only scan git-changed files (fast pre-commit mode), and
                       run only the project's test files that transitively
                       import a changed file (import graph). Falls back to
                       the full test set, and says why, when a change cannot
                       be mapped (config, deleted or non-JS files, a test
                       script it cannot pass files to). Tests that reach a
                       computed require are kept and named.
    --all-tests        With --diff: run every test file, not just the ones
                       the diff touches.
    --report-only      Report findings but NEVER fail the gate. Use this
                       on a fresh GateTest install so CI stays green from
                       day 1 while the team triages pre-existing findings.
                       Default for new installs; opt INTO strict mode.
    --report-only-until <YYYY-MM-DD>
                       Time-boxed --report-only (move 15, onboarding mode):
                       report findings but never fail the gate BEFORE this
                       UTC date; on or after it the flag is ignored and the
                       gate enforces automatically — no second flag to
                       remember to remove. Same as the .gatetest.json
                       "reportOnlyUntil" key (this flag wins when both are
                       set); --strict wins over either. The console, --format
                       json (summary.reportOnlyUntil / summary.enforcing) and
                       the PR comment all say which mode ran and why. An
                       invalid date is a usage error (exit 2); 'gatetest
                       baseline --init' prints a ready-to-paste snippet dated
                       14 days out.
    --strict           Force blocking behaviour even when --report-only,
                       --report-only-until, or a report-only env/config flag
                       is set. Use once you've triaged the baseline and want
                       the gate to enforce. Wins over both when they conflict.
    --model-verdicts-block
                       A model-judged finding (one whose verdict came from
                       asking an AI to review the code, not from a
                       deterministic rule) never blocks the gate by default
                       — it's reported as a warning with the block it would
                       have caused preserved. Pass this flag (or set
                       gate.modelVerdictsBlock in .gatetest.json, or
                       GATETEST_MODEL_VERDICTS_BLOCK=1) to opt model-judged
                       findings INTO blocking like a deterministic one.
    --enforce-standing Let each rule's measured precision decide whether it
                       blocks (ADR-021): a proven rule (Wilson lower bound
                       >= 0.95) blocks, 0.80 to 0.95 is a warning, below
                       that is reported as not checked. A rule without
                       enough judged findings is advisory ("unproven —
                       advisory until measured"), never blocking; there is
                       no grace period (ended 2026-11-29). Hosted scans enforce
                       by default; or set gate.enforceStanding, or
                       GATETEST_ENFORCE_STANDING=1 (=0 forces it off).
    --sovereign        Sovereign appliance mode: activates strict rule-standing
                       enforcement (zero unproven rules may block), air-gapped
                       offline mode (--offline), and telemetry suppression in
                       a single flag.
    --baseline         Snapshot every CURRENT finding into
                       .gatetest/baseline.json ("clean as you code").
                       Commit the file; later runs only fail on NEW
                       findings — pre-existing ones stay visible but never
                       block. Onboard a mature repo without eating the
                       backlog on day one. Re-run to refresh; delete the
                       file to see everything again. Respects --suite. For a
                       guided first run with a printed recap (per-module
                       count, .gatetest.json snippet, CI line), use
                       'gatetest baseline --init' instead.
    --accept-risk <finding-id> --reason "<text>" [--until YYYY-MM-DD] [--by <name>]
                       Recorded, expiring override for ONE finding (repeatable —
                       repeat the whole group per finding). Unlike
                       .gatetestignore (a silent, permanent "this rule is
                       wrong"), an accepted risk says "this finding is real,
                       we accept it, here is why, and here is when we stop":
                       it never blocks the gate while active, but it is
                       ALWAYS reported — in a separate "overrides" section of
                       every report/PR comment, as a SARIF suppression with
                       your reason attached, never silently dropped from
                       view. <finding-id> is the id shown in --format json
                       (issues[].id) and the PR comment, "<module>:<check>".
                       --reason is required — without it the override is a
                       loud warning (exit 2 under --strict/CI) and is not
                       applied. --until expires it: past that date the
                       finding blocks again, with a message naming the
                       expired override. Without --until it expires 90
                       days from today (printed); nothing is accepted
                       forever. One defect reported by several modules is
                       covered by one override. Without --persist an override
                       applies to this run only; --persist also writes it to
                       .gatetest/accepted-risks.json, reviewed in PRs like
                       any other file.
    --watch            Watch for file changes and re-scan continuously
    --format <json|text>
                       Output format for a scan (--suite / --module runs).
                       "json" prints ONE JSON document on stdout and nothing
                       else there — progress, warnings and notices go to
                       stderr — so an editor or script can JSON.parse it.
                       The exit code is unchanged: 0 gate passed (or
                       --report-only: gateStatus REPORT_ONLY, gate not
                       applied; or PARTIAL, a --budget cut where nothing
                       that ran blocked), 1 gate blocked, 2 usage error
                       (also --strict on a PARTIAL / NOT_CHECKED run),
                       3 NOT_CHECKED (a --budget cut before any module
                       ran, or a licensed module you asked for by name
                       that has no entitlement). A licensed module in the
                       suite you did not ask for by name (noSlop in
                       the full suite) and that has no entitlement is listed as
                       not checked (summary.licensedNotRun) and changes
                       neither the verdict nor the exit code. Shape:
                         { version, generatedAt, suite, module, project,
                           files, passed, gateStatus, exitCode, summary,
                           counts: { errors, warnings, notes, blocking,
                                     total, duplicatesCollapsed },
                           modules, checks, duration, deferred, budget,
                           failedModules, report,
                           issues: [ { id, module, ruleId,
                                       severity: error|warning|info,
                                       message, file (repo-relative, '/'),
                                       line, column (1-based; null when
                                       unknown), blocking, confidence,
                                       fixable, suggestion, ignoreLine } ] }
                       Cross-module duplicates are folded into one issue,
                       as the console does; the folded count is reported.
                       Default: text.
    --json             Same as --format json.
    --file <path>      Scan only the named file(s). Repeatable, or one
                       comma-separated list; relative paths are taken from
                       --project (absolute paths work). Same narrowing as
                       --diff: modules that walk the tree see only these
                       files and findings anchored in other files are
                       dropped. Modules that read a fixed file
                       (package.json, the lockfile, CI config) still run,
                       so repo-level findings — which carry no file — can
                       still appear. A path outside the project, a
                       directory or a missing file is reported on stderr;
                       when nothing scannable remains the run is a usage
                       error (exit 2), never a green scan of nothing.
                       Alias: --files.
    --sarif            Output results in SARIF format (for GitHub Security)
    --junit            Output results in JUnit XML format (for CI)
    --gitlab           Write GitLab Code Quality (gl-code-quality-report.json) and
                       SAST (gl-sast-report.json) reports for the merge request widget
    --offline          Air-gapped mode: nothing leaves this machine. No
                       telemetry upload, no AI calls (--fix / --auto-pr are
                       refused with a message, not silently skipped), no
                       live API ping from --doctor. The summary and the signed
                       provenance record it. Same as GATETEST_OFFLINE=1.
    --compliance       Write the compliance evidence pack: findings filed
                       under OWASP Top 10 2021 / CIS Controls v8, control by
                       control, with the raw results and the signed
                       provenance (${DEFAULT_REPORT_DIR}/gatetest-compliance-*).
                       A control is PASS only when a mapped module ran and
                       found nothing; "not checked" is printed, never hidden.
    --cra              Write the EU Cyber Resilience Act evidence pack: a
                       CycloneDX 1.5 SBOM from package-lock.json, signed like
                       every report (${DEFAULT_REPORT_DIR}/gatetest-cra-*).
                       Other lockfiles are listed as not checked; conformity
                       is not certified.
    --eaa              Write the European Accessibility Act evidence pack from
                       the accessibility module (add --module accessibility):
                       findings mapped to WCAG 2.1 AA criteria, a DRAFT
                       accessibility statement, and what is not covered
                       (manual and assistive-technology testing, non-web
                       content), signed like every report
                       (${DEFAULT_REPORT_DIR}/gatetest-eaa-*). Evidence, not a
                       verdict; not run means "not checked".
    --pci <url>        Write the PCI DSS 6.4.3 / 11.6.1 payment-page script
                       evidence pack for one page: every script (external,
                       inline, and runtime-added when a browser is present)
                       with its sha256, SRI, CSP coverage and first/third
                       party, signed like every report
                       (${DEFAULT_REPORT_DIR}/gatetest-pci-*). Change detection
                       compares to --pci-baseline <file> (default: the
                       previous gatetest-pci-latest.json); with none it says
                       "not checked". Not a QSA assessment or certification.
    --github-annotations
                       Emit GitHub Actions workflow commands so findings
                       appear as inline annotations on the PR diff (red
                       squiggles on the changed line). Auto-on when the
                       GITHUB_ACTIONS env var is set, so CI workflows
                       get this for free. Pass explicitly to force it
                       on outside Actions (e.g. local debugging).
    --ci-init <type>   Generate CI config: ${CI_HOST_IDS.join(', ')} (also accepted: ${Object.keys(CI_HOST_ALIASES).join(', ')}).
                       Never overwrites a different existing file.
    --project <path>   Set project root (default: cwd)
    --report-dir <path>
                       Redirect everything a scan writes — every report
                       (JSON/HTML/SARIF/JUnit/compliance/mutation/crawl),
                       scan history, the memory stores, the lint cache,
                       the SBOM — into this one flat directory, away from
                       the default .gatetest/ inside the scanned checkout.
                       Absolute, or relative to --project. Same as
                       GATETEST_REPORT_DIR; this flag wins when both are
                       set. Files you commit never move: .gatetest/baseline.json,
                       accepted-risks.json and config.json are always read
                       from <project>/.gatetest, and --baseline writes there.
                       Default: ${DEFAULT_REPORT_DIR} (reports) and
                       ${DEFAULT_ROOT_DIR}/ (memory, caches), inside the scanned checkout —
                       add ".gatetest/" to that repo's .gitignore, or use
                       this flag / --no-artifacts, so "git status" stays
                       clean on a CI runner, a monorepo, or a read-only tree.
    --no-artifacts     Write nothing to disk — no reports, no scan history,
                       no memory, no lint cache, no SBOM file. The console
                       summary still prints and --format json still emits
                       its document on stdout; exit codes are unchanged.
                       (--crawl keeps its own report in the OS temp dir: its
                       exit code is read back from it.) Same as
                       GATETEST_NO_ARTIFACTS=1.
    --no-quarantine    Block on every failing test. By default a test the
                       engine has measured as flaky (passed and failed on
                       one commit, or flipped 2+ times in its last 10 runs)
                       has its failure reported as a warning for 14 days
                       instead of blocking — listed in the report, the JSON
                       (flaky[]) and the PR comment, and blocking again once
                       the quarantine expires. A test that fails on every
                       run is never quarantined. Tune with "flaky":
                       { flips, window, quarantineDays, quarantine } in
                       .gatetest.json.
    --include-ignored Also scan paths matched by the repo's .gitignore
                       (root + nested, negation-aware) and the built-in
                       build-output name set (.next/.next-*, dist, build,
                       out, coverage, .turbo, .cache, .nuxt, .svelte-kit,
                       target). Off by default (issue #767) — a customer's
                       committed build output is not their code, and
                       scanning it was 300 of 600 findings on one real
                       monorepo. Untracked-but-not-ignored files are always
                       scanned either way.
    --confidence-threshold <0..1>
                       Confidence threshold below which error-severity
                       findings are downgraded to "soft errors" (visible
                       in the report, don't block the gate). Default 0.7.
                       Lower = stricter (more findings block). Higher =
                       more lenient (more findings downgrade). Findings
                       in test files, fixtures, docs, and inside string
                       literals get a confidence multiplier <1 so they
                       fall below threshold by default.
    --budget <seconds> Whole-run wall-clock budget (move 4, time-to-verdict
                       contract). Modules not yet started when it runs out
                       are DEFERRED — reported in the console, JSON
                       (summary.deferred / budgetLimited) and the PR
                       comment, same as SUITE_DEFERRALS. Never a fake pass:
                       a cut run is gateStatus PARTIAL (some modules ran,
                       none blocked; exit 0) or NOT_CHECKED (none ran;
                       exit 3), never PASSED; a blocking finding in a
                       module that ran is still BLOCKED (exit 1). A licensed
                       module without its entitlement is not a budget cut: it
                       is listed as not checked and changes neither. Under
                       --strict, an exceeded budget is itself a usage
                       failure (exit 2). JSON: summary.budget lists the
                       modules it never started. Also settable via
                       GATETEST_BUDGET_S; --budget wins when both are set.
    --timings          Print every module's own elapsed plus a running total
                       after the run (issue #770). Default output already
                       shows each module's elapsed inline and a top-5
                       "Slowest:" line; this adds the full accounting for a
                       "where did the time go" run. Off by default.
    --help, -h         Show this help message
    --doctor           Audit your environment — checks every prerequisite for
                       auto-fix to work (Node version, gh CLI, ANTHROPIC_API_KEY,
                       workflow file version, etc.) and reports what's missing
                       with copy-paste fix commands. Run this any time you
                       suspect something isn't working.
    --doctor-quick     Same but skips the live AI provider API ping (offline mode)
    --telemetry-status Print whether anonymized scan telemetry is on or off, which
                       setting decided it, and the host an upload would go to
    --version, -v      Show version

    --server <url>     Scan a live server: SSL, headers, DNS, performance.
                       Exit code follows severity: errors fail the gate,
                       warnings alone do not unless --strict is also given.
                       With --format json (or --json), prints ONE JSON
                       document on stdout and nothing else there — progress
                       and the human report go to stderr instead. Shape:
                         { target, startedAt, durationMs, exitCode,
                           groups: [ { name, checks: [ { name, passed,
                                       severity, message } ] } ],
                           summary }
                       Default (no flag): unchanged text output.
    --crawl <url>      Crawl a live website and test every page. The exit
                       code comes only from this run's own report: broken
                       links/images/scripts/stylesheets and page errors
                       always fail; a page that timed out or was skipped by
                       the crawl budget only fails once the not-checked
                       share of pages exceeds 20% (the report always says
                       "N pages not checked (reason)" either way).
                       With --format json (or --json), prints ONE JSON
                       document on stdout and nothing else there — progress
                       and the human report go to stderr instead. Shape:
                         { url, pagesScanned, generatedAt, result, exitCode,
                           findings: [ { type, severity, message, url, pages? } ],
                           timing?, pageTimings?, indexability?, politeness?,
                           pageChecks?: { crawled, checked, notChecked, cap } }
                       Default (no flag): unchanged text output.
                       --crawl alone runs the crawl (liveCrawler) only.
                       --crawl <url> --module X / --suite S also runs the
                       crawl-capable members of the selection against the
                       site: ${require('../src/core/config').CRAWL_CAPABLE_MODULES.join(', ')}
                       (webHeaders, cookieSecurity, accessibility and seo
                       audit EVERY crawled HTML page, up to
                       --crawl-check-pages, each finding citing its page —
                       one finding listing N pages when N pages share it;
                       links reads the crawl's own result).
                       --suite web gives the hosted /web scan's set. Members
                       that cannot run on a live site are named on one line,
                       "not crawl-capable, skipped: a, b", and listed in the
                       summary. A selection with no crawl-capable member is
                       a usage error (exit 2) under --strict or in CI, a
                       warning otherwise. To add a module, list it in
                       CRAWL_CAPABLE_MODULES (src/core/config.js).
    --crawl-loop <url> Crawl, report failures, wait for fixes, repeat until clean
    --crawl-max <n>    Max pages to crawl (default: 100)
    --crawl-page-timeout <ms>  Per-page fetch budget (default: 15000). A
                       stalled page costs at most this much, not the whole
                       crawl's wall-clock ceiling.
    --crawl-check-pages <n>  How many crawled pages the page-level modules
                       audit (default: 25). Pages past the cap are named
                       on the "N pages not checked" line, never silently
                       skipped. Only with --module / --suite beside --crawl.
    --crawl-header "Name: value"   Send a header on same-origin requests so the
                       crawler can reach pages behind auth (repeatable;
                       values support \${ENV_VAR} expansion)
    --crawl-cookie "name=value; n2=v2"  Send session cookies (same-origin only)
    --crawl-storage-state <file>   Playwright storage-state JSON for a fully
                       logged-in browser crawl (export via
                       npx playwright codegen --save-storage=state.json <url>)
    --crawl-allow-sensitive-auth  Also request the sensitive auth URLs a crawl never
                       touches by default (password reset, forgot-password,
                       magic link, 2FA/OTP, verify-email, unsubscribe, logout,
                       delete-account). For the owner's own authenticated runs;
                       a link that requires POST is never requested. Without it
                       the report says "N sensitive auth URLs not fetched".
                       robots.txt Disallow is always honoured for fetching
                       ("N pages not fetched (robots.txt Disallow)", assets as
                       "N assets not checked"); skipped URLs make the result
                       "ALL CLEAR (N URLs not fetched: ...)", never a bare
                       ALL CLEAR. A Crawl-delay is applied up to 10s and
                       reported. With the browser engine, what Chromium loads
                       for a page itself is outside this policy and reported
                       as not checked.
    --hosts a.example,b.example  Extra hosts for the estate module (--module estate; URL from
                       modules.estate.url in .gatetest.json)
    --feedback         Show the latest crawl feedback report

    --diagnose <url>   Full real-time diagnosis: availability, response time, cache, bottleneck, action plan
    --monitor <url>    Continuous monitoring: polls every 60s, alerts on downtime/slowness/stale content
    --monitor-interval <n>  Polling interval in seconds (default: 60)
    --monitor-heal     Auto-apply safe fixes (cache flush) when issues detected
    --flush <url>      Flush CDN cache: tries common CDN/hosting purge APIs, then a custom webhook, then gives manual steps

  EXAMPLES
    gatetest                          Run standard checks
    gatetest sweep                    Run the Bible's full pre-merge sweep
    gatetest sweep --fast             Sweep gate-only (skip tests + build)
    gatetest --suite full             Run every single check
    gatetest --module security        Security scan only
    gatetest --module visual          Visual regression only
    gatetest --suite quick            Fast pre-commit checks
    gatetest --server https://example.com    Scan server SSL, headers, DNS
    gatetest --crawl https://example.com   Crawl and test live site
    gatetest --crawl https://app.example.com --crawl-cookie "session=\${SESSION}"
                                      Authenticated crawl (reaches /dashboard/*)
    gatetest --diagnose https://example.com  Full real-time diagnosis + action plan
    gatetest --monitor https://example.com   Start continuous monitoring (60s poll)
    gatetest --monitor https://example.com --monitor-interval 30 --monitor-heal
    gatetest --flush https://example.com     Flush CDN cache
    gatetest --crawl-loop https://example.com  Continuous test-fix loop

  MODULES
    Run "gatetest --list" for every module with its description
    (the list is generated from the registry, so it is always current).
`;

async function main() {
  // Subcommand routing (backwards-compatible).
  //   gatetest sweep [...]   → run the Bible's pre-merge sweep locally
  //   gatetest replay <url>  → reproduce a failing GitHub Actions run locally
  //   gatetest scan  [...]   → alias for the default scan flow (current
  //                            behavior; the word "scan" is consumed and the
  //                            rest of the flags are parsed as usual)
  //   gatetest <other>       → if the first arg is not a recognised
  //                            subcommand, fall through to flag parsing so
  //                            every existing invocation keeps working.
  const rawArgs = process.argv.slice(2);
  const first = rawArgs[0];
  const { ACTION_STEPS, isActionStep, runActionStep } = require('../src/core/action-steps');
  const KNOWN_SUBCOMMANDS = new Set(['sweep', 'replay', 'scan', 'train', 'fix', 'trace', 'blame', 'verify-report', 'usage', 'report-fp', 'baseline', 'gitlab-mr-note', ...Object.keys(ACTION_STEPS)]);
  if (isActionStep(first)) {
    // gatetest grade | comment-summary | ci-fix | suggestions | track-non-fixable
    // — the Action's helper steps, defined once in src/core/action-steps.js
    // so action.yml and the public thin action run the same entry point.
    const code = await runActionStep(first, rawArgs.slice(1));
    process.exit(code);
  }
  if (first === 'gitlab-mr-note') {
    // gatetest gitlab-mr-note: post/update the merge request note (GitLab component); never fails the job
    process.exit(await require('../src/reporters/gitlab-mr-note').main(rawArgs.slice(1)));
  }
  if (first === 'verify-report') {
    // gatetest verify-report <report.json> [--key <key>]
    // Checks the HMAC signature over the provenance block and that the
    // findings still match the digest the provenance recorded (move 21).
    const { verifyReport, signingKeyProblem } = require('../src/core/report-provenance');
    const file = rawArgs.slice(1).find((a) => !a.startsWith('--'));
    const kidx = rawArgs.indexOf('--key');
    const key = kidx >= 0 ? rawArgs[kidx + 1] : process.env.GATETEST_REPORT_SIGNING_KEY;
    if (!file) { console.error('usage: gatetest verify-report <report.json> [--key <key>]  (or GATETEST_REPORT_SIGNING_KEY)'); process.exit(2); }
    // The file is checked first: "file not found" is the real problem when both are wrong.
    let report;
    try { report = JSON.parse(require('fs').readFileSync(file, 'utf8')); } catch (err) { console.error(`verify-report: cannot read ${file}: ${err.code === 'ENOENT' ? 'file not found' : err.message}`); process.exit(2); }
    if (!key) { console.error('verify-report: no key — pass --key or set GATETEST_REPORT_SIGNING_KEY'); process.exit(2); }
    const keyProblem = signingKeyProblem(key);
    if (keyProblem) { console.error(`verify-report: ${keyProblem}`); process.exit(2); }
    const v = verifyReport(report, key);
    const p = report.provenance || {};
    console.log(`${v.ok ? 'VERIFIED' : 'NOT VERIFIED'}: ${v.reason}`);
    if (p.engine) console.log(`  engine ${p.engine.name} v${p.engine.version}${p.engine.commit ? ` @ ${p.engine.commit}` : ''} · gate ${p.gateStatus} · ${p.findings ? p.findings.count : '?'} findings · digest ${p.findings ? p.findings.sha256.slice(0, 12) : '?'}…`);
    // The policy the run was judged under — so two reports that disagree
    // can be told apart by policy, not only by engine (move 26).
    if (p.policy) {
      const d = (f) => (!f || !f.present ? 'absent' : f.sha256 ? `${f.sha256.slice(0, 12)}…` : 'unreadable');
      console.log(`  policy .gatetest.json ${d(p.policy.configFile)} · .gatetestignore ${d(p.policy.ignoreFile)}`);
    }
    process.exit(v.ok ? 0 : 1);
  }
  if (first === 'sweep') {
    const { runSweep } = require('./gatetest-sweep');
    const code = await runSweep(rawArgs.slice(1));
    process.exit(code);
  }
  if (first === 'replay') {
    const replay = require('./gatetest-replay');
    const code = await replay.main(rawArgs.slice(1));
    process.exit(code || 0);
  }
  if (first === 'train') {
    const train = require('./gatetest-train');
    const code = await train.main(rawArgs.slice(1));
    process.exit(code || 0);
  }
  if (first === 'trace') {
    const trace = require('./gatetest-trace');
    const code = await trace.main(rawArgs.slice(1));
    process.exit(code || 0);
  }
  if (first === 'blame') {
    const blame = require('./gatetest-blame');
    const code = await blame.main(rawArgs.slice(1));
    process.exit(code || 0);
  }
  if (first === 'usage') {
    // gatetest usage — the customer usage meter (GET /api/v1/usage) rendered
    // as a table or --json. Reads GATETEST_API_KEY; no key → one line, exit 2.
    const usage = require('./gatetest-usage');
    const code = await usage.main(rawArgs.slice(1));
    process.exit(code || 0);
  }
  if (first === 'report-fp') {
    // gatetest report-fp <module:rule> --reason "<text>" — prints a
    // prefilled GitHub issue URL for a false positive; sends nothing itself
    // (the Fifty, move 20 — false-positive SLA, entrance 1 of 2).
    const reportFp = require('./gatetest-report-fp');
    const code = await reportFp.main(rawArgs.slice(1));
    process.exit(code || 0);
  }
  if (first === 'baseline') {
    // gatetest baseline --init — the onboarding wizard (LAUNCH_BOARD row 15
    // / the Fifty, move 15): scans, captures .gatetest/baseline.json, and
    // prints the per-module recap + the --report-only-until snippet.
    const baselineCmd = require('./gatetest-baseline');
    const code = await baselineCmd.main(rawArgs.slice(1));
    process.exit(code || 0);
  }
  if (first === 'fix') {
    if (require('../src/core/offline').isOffline() || rawArgs.includes('--offline')) {
      console.error('[GateTest] offline mode: `gatetest fix` needs the AI provider API. Unset GATETEST_OFFLINE to use it.');
      process.exit(2);
    }
    const projectRoot = (() => {
      const pidx = rawArgs.indexOf('--project');
      return path.resolve(pidx !== -1 && rawArgs[pidx + 1] ? rawArgs[pidx + 1] : process.cwd());
    })();
    requireProjectDir(projectRoot);
    const code = await runFixApply(rawArgs.slice(1), projectRoot);
    process.exit(code || 0);
  }
  // A bare first word that is not a subcommand (`gatetest doctor`) used to be
  // warned about and then ignored, and a full scan started. Refuse it: exit 2.
  if (first && !first.startsWith('-') && first !== 'scan' && !KNOWN_SUBCOMMANDS.has(first)) {
    const asFlag = `--${first}`;
    const known = require('../src/core/cli-args').suggestFlag(asFlag);
    console.error(`[GateTest] Error: unknown command "${first}".${known ? ` Did you mean "${known}"?` : ''} Nothing was scanned.`);
    console.error('[GateTest] Run "gatetest --help" for the full option list.');
    process.exit(2);
  }
  // 'scan' is an explicit alias for the default behavior. Consume it.
  const effectiveArgv = first === 'scan' ? rawArgs.slice(1) : rawArgs;
  // Accepted-risk overrides (move 3, docs/LAUNCH_BOARD.md): `--accept-risk`
  // and its trailing `--reason` / `--until` / `--by` / `--persist` are
  // pulled out BEFORE the generic table-driven parser sees the rest — they
  // are grouped/repeatable in a way FLAG_SPEC does not model. Everything
  // else goes on to parseArgs exactly as before.
  const { parseAcceptRiskArgs } = require('../src/core/accept-risk');
  const acceptRiskParse = parseAcceptRiskArgs(effectiveArgv);
  const args = parseArgs(acceptRiskParse.remainingArgv);
  // Anything the parser could not use is reported before the scan starts.
  // Advisory on a developer's machine — a stray argument from a wrapper
  // script must not cost someone their scan (Forbidden #25). But it must not
  // be SILENT either: an ignored `--report-only` blocks a build nobody meant
  // to gate, and an ignored `--strict` is a green that cannot turn red.
  // Under --strict or in CI it is a usage error (exit 2): there, a scan that
  // ran on a command line it only partly understood is not a pass. See
  // argProblemsAreFatal in src/core/cli-args.js.
  // (`--help` / `--version` still answer: the operator is asking what the
  // flags are, which is the one time a wrong one should not end the run.)
  for (const e of (args.emptyLists || [])) {
    if (args.help || args.version) break;
    console.error(`[GateTest] Error: ${e.arg} ${e.reason} (got "${e.value}"). Nothing was scanned.`);
    process.exit(USAGE_EXIT_CODE);
  }
  const fatalArgs = argProblemsAreFatal(args) && !args.help && !args.version;
  for (const line of describeArgProblems(args, { fatal: fatalArgs })) console.error(line);
  if (fatalArgs) process.exit(USAGE_EXIT_CODE);
  // A `--accept-risk` group with no `--reason` is never silently applied
  // (Bible Forbidden #16) — same fatal-vs-advisory rule as every other
  // unusable argument (argProblemsAreFatal), reused rather than a second
  // "is this CI/--strict" check (doctrine #4).
  const acceptRiskFatal = acceptRiskParse.errors.length > 0
    && argProblemsAreFatal({ strict: args.strict, unknownArgs: acceptRiskParse.errors.map((arg) => ({ arg })) })
    && !args.help && !args.version;
  for (const err of acceptRiskParse.errors) {
    console.error(`[GateTest] ${acceptRiskFatal ? 'Error' : 'Warning'}: ${err} — ${acceptRiskFatal ? 'refused' : 'ignored, override not applied'}.`);
  }
  if (acceptRiskFatal) process.exit(USAGE_EXIT_CODE);
  // --offline: one switch, recorded everywhere (src/core/offline.js). The
  // AI-backed paths need api.anthropic.com, so they are refused out loud
  // rather than run against a network that is not there.
  const { isOffline, enableOffline } = require('../src/core/offline');
  if (args.offline) enableOffline();
  // --include-ignored (issue #767): opt back into scanning paths matched by
  // the repo's .gitignore and the built-in build-output name set. Same
  // process-wide-switch shape as --offline above (src/core/gitignore.js
  // `setIncludeIgnored`), read directly by BaseModule._collectFiles.
  const { setIncludeIgnored } = require('../src/core/gitignore');
  setIncludeIgnored(args.includeIgnored === true);
  if (isOffline() && (args.fix || args.autoPr)) {
    console.error('[GateTest] offline mode: --fix / --auto-pr need the AI provider API and are not run. The scan continues without them.');
    args.fix = false;
    args.autoPr = false;
  }
  // Ignore stale "scan" token if it somehow re-appears later.
  if (args._subcommand === 'scan') delete args._subcommand;
  // (KNOWN_SUBCOMMANDS export only used to keep the route table in one place.)
  void KNOWN_SUBCOMMANDS;

  if (args.help) {
    console.log(HELP);
    process.exit(0);
  }

  if (args.version) {
    const pkg = require('../package.json');
    console.log(`GateTest v${pkg.version}`);
    process.exit(0);
  }

  // Absolute from here on: imports and mounts are resolved to absolute paths, so a relative
  // root made the same repository scan differently (tests/project-root-relative.test.js).
  const projectRoot = path.resolve(args.project || process.cwd());
  // A --project that does not exist is a usage error, not an empty repo.
  // Checked before anything below can create it: GateTestConfig, the
  // reporters and `--init` all mkdir under the root on demand.
  requireProjectDir(projectRoot);

  // Complaint C22: --report-dir / --no-artifacts normalize into the env vars
  // GateTestConfig and the memory stores read (src/core/report-paths.js) —
  // ONE place decides precedence (flag > env > .gatetest.json > default)
  // before GateTestConfig or any MemoryStore is constructed below. Resolved
  // against --project, not cwd, so `--project ../other --report-dir out`
  // lands under ../other/out, matching every other path flag on this CLI.
  if (args.reportDir) {
    process.env[ENV_REPORT_DIR] = path.resolve(projectRoot, args.reportDir);
  }
  if (args.noArtifacts) {
    process.env[ENV_NO_ARTIFACTS] = '1';
  }
  // Launch move 6: read by src/core/flaky-ledger.js resolveFlakyConfig, the
  // one place that decides whether a measured flake is quarantined.
  if (args.noQuarantine) {
    process.env.GATETEST_NO_QUARANTINE = '1';
  }

  if (args.init) {
    try {
      initProject(projectRoot);
    } catch (err) { // error-ok — reported below with a non-zero exit
      console.error(`[GateTest] Error: --init could not write to ${projectRoot}: ${err.code || err.message}. Nothing was created.`);
      process.exit(1);
    }
    return;
  }

  // Doctor — full environment audit, plain-English, for non-experts.
  // Designed so Craig (or any customer) can answer "why isn't auto-fix
  // working?" in 30 seconds without needing a developer to interpret.
  if (args.doctor) {
    const { runDoctor, renderDoctor } = require('../src/core/doctor');
    const result = await runDoctor({
      projectRoot,
      probeAnthropic: !args.doctorQuick && !isOffline(),
    });
    console.log(renderDoctor(result));
    process.exit(result.summary.bad > 0 ? 1 : 0);
  }

  // Telemetry status — on/off, which switch decided, and where an upload
  // would go. Reads only; never scans, never uploads.
  if (args.telemetryStatus) {
    const { telemetryStatusLines } = require('../src/core/telemetry-notice');
    console.log(telemetryStatusLines(projectRoot).join('\n'));
    process.exit(0);
  }

  // Health check — verify GitHub API access before starting scans
  if (args.health) {
    const { GitHubBridge } = require('../src/core/github-bridge');
    const bridge = new GitHubBridge({ projectRoot });
    console.log('\n[GateTest] GitHub API Health Check\n');

    const health = await bridge.healthCheck();
    if (health.available) {
      console.log(`  Status:     CONNECTED`);
      console.log(`  Latency:    ${health.latencyMs}ms`);
      console.log(`  Rate Limit: ${health.rateLimit.remaining}/${health.rateLimit.limit} remaining`);
      if (health.rateLimit.resetsAt) {
        console.log(`  Resets At:  ${health.rateLimit.resetsAt}`);
      }
    } else {
      console.log(`  Status:     UNREACHABLE`);
      console.log(`  Error:      ${health.error || `HTTP ${health.statusCode}`}`);
    }

    console.log(`  Circuit:    ${health.circuitBreaker.status} (${health.circuitBreaker.failures} failures)`);

    const status = bridge.getAccessStatus();
    console.log(`  Retry:      ${status.retryConfig.maxRetries} retries, ${status.retryConfig.baseDelayMs}ms base delay\n`);

    // Try auth verification
    try {
      const auth = await bridge.verifyAuth();
      console.log(`  Auth:       ${auth.type} — ${auth.login || auth.name}`);
    } catch (err) { // error-ok — auth check in CLI health output; failure message shown to user
      console.log(`  Auth:       ${err.message}`);
    }

    console.log('');
    process.exit(health.available ? 0 : 1);
  }

  if (args.initClaudeMd) {
    const { ClaudeMdGenerator } = require('../src/core/claude-md-generator');
    const siteUrl = args.crawl || args.crawlLoop || null;
    const generator = new ClaudeMdGenerator(projectRoot, { siteUrl });
    const outPath = await generator.generateAndWrite();
    console.log(`\n[GateTest] CLAUDE.md generated at: ${outPath}`);
    const hooks = generator.settingsReport;
    // "Installed" only when settings.json was actually written; an unparseable one is left
    // untouched, and a run that did not install the hooks must not say it did (or exit 0).
    if (hooks && hooks.status === 'written') console.log('[GateTest] Hooks installed at: .claude/settings.json');
    console.log('[GateTest] Scan script created: gatetest-scan.js\n');
    if (!hooks || hooks.status !== 'written') {
      console.error(`[GateTest] Hooks NOT installed: ${hooks ? hooks.reason : 'settings.json was not written'}\n`);
      process.exit(1);
    }
    return;
  }

  // CI config generation
  if (args.ciInit) {
    const { CiGenerator } = require('../src/core/ci-generator');
    let result;
    try {
      result = new CiGenerator(projectRoot).generate(args.ciInit);
    } catch (err) {
      // An unknown host, or a different pipeline file already there: nothing
      // was written, and the operator decides what happens next.
      console.error(`\n[GateTest] ${err.message}\n`);
      process.exit(USAGE_EXIT_CODE);
    }
    const verb = result.status === 'written' ? 'generated' : 'already up to date';
    console.log(`\n[GateTest] CI config ${verb}: ${result.outPath}\n`);
    return;
  }

  // Resolve the incremental base ref for --since / --pr. In a merge queue
  // (GITHUB_EVENT_NAME=merge_group) the base is the queue's, named in the
  // event payload — not GITHUB_BASE_REF, which is empty there (the Fifty,
  // move 27). Everything else the modules decide through src/core/diff-base.js.
  const { mergeGroupBase } = require('../src/core/diff-base');
  const incrementalSince = args.since
    || (args.pr
      ? ((mergeGroupBase() || [])[0]
          || (process.env.GITHUB_BASE_REF
            ? `origin/${process.env.GITHUB_BASE_REF}`
            : 'origin/main'))
      : undefined);

  // --report-only-until <date> (move 15, onboarding mode): a malformed date
  // on the command line is a usage error — never a silent "ignored, so the
  // default applies" like the rest of cli-args.js's advisory-by-default
  // problems (this one has no sensible default to fall back to: running
  // enforcing when the operator asked for a time-boxed grace period is the
  // exact "green that cannot turn red" / silently-wrong-mode failure the
  // module header warns about). A malformed `.gatetest.json` value is
  // handled separately, as a warning, inside GateTestRunner's constructor.
  if (typeof args.reportOnlyUntil === 'string' && !isValidIsoDate(args.reportOnlyUntil)) {
    console.error(`[GateTest] Error: --report-only-until expects an ISO date (YYYY-MM-DD), got "${args.reportOnlyUntil}".`);
    console.error('[GateTest] Nothing was scanned.');
    process.exit(USAGE_EXIT_CODE);
  }

  // --file: narrow the scan to named files. Same wire as --diff (runner.js
  // `diffOnly` + `changedFiles`): BaseModule._collectFiles intersects with
  // the set, and the runner drops findings anchored elsewhere at the seam
  // every module passes through. Resolved before anything runs so a list
  // that names nothing scannable is a usage error, not a green empty scan.
  let fileFilter = null;
  if (Array.isArray(args.files) && args.files.length > 0) {
    const resolved = resolveFileFilter(args.files, projectRoot);
    for (const problem of resolved.problems) console.error(`[GateTest] Warning: ${problem}`);
    if (resolved.files.length === 0) {
      console.error('[GateTest] Error: --file named nothing under the project root that can be scanned. Nothing was scanned.');
      process.exit(USAGE_EXIT_CODE);
    }
    fileFilter = resolved.files;
  }

  // --format json: stdout belongs to the one JSON document. The console
  // reporter is not attached (`silent`), and everything else that would
  // reach stdout during the run — a module's console.log, a reporter's
  // notice, the telemetry notice — is routed to stderr until the document
  // is written. Only the scan flow honours it; --list, --report, --crawl
  // and friends keep their own output. (--module / --suite ARE honoured beside
  // --crawl — see crawlSelectionFromArgs, #802.)
  const jsonMode = args.format === 'json';

  // Accepted-risk overrides: merge `.gatetest/accepted-risks.json` (reviewed
  // in PRs like any other repo file) with any valid `--accept-risk` groups
  // from this invocation (CLI wins on a shared id). `--persist` writes the
  // merged set back to the file; without it, CLI overrides apply to this
  // run only. A group with no reason was already reported above and is
  // dropped here rather than silently applied.
  const { loadAcceptedRisks, saveAcceptedRisks, mergeOverrides, expiryNotices } = require('../src/core/accept-risk');
  const validAcceptRisk = acceptRiskParse.overrides.filter((o) => o.reason && !o.untilInvalid);
  const acceptRiskOverrides = mergeOverrides(loadAcceptedRisks(projectRoot), validAcceptRisk);
  // Every expiry nobody chose is printed (stderr — `--format json` keeps
  // stdout to the one document; the same facts ride in `overrides[].untilSource`).
  for (const line of expiryNotices(acceptRiskOverrides)) console.error(`[GateTest] Notice: ${line}`);
  if (acceptRiskParse.persist && validAcceptRisk.length > 0) {
    const written = saveAcceptedRisks(projectRoot, acceptRiskOverrides);
    console.error(`[GateTest] ${validAcceptRisk.length} accepted risk(s) written to ${written}`);
  }

  // Whole-run wall-clock budget (move 4, time-to-verdict contract):
  // `--budget <seconds>` wins over `GATETEST_BUDGET_S`, the same
  // explicit-flag-beats-env precedence every other override in this file
  // uses. Neither set means unlimited (today's behaviour, unchanged).
  const envBudgetS = Number(process.env.GATETEST_BUDGET_S);
  const budgetS = typeof args.budget === 'number'
    ? args.budget
    : (Number.isFinite(envBudgetS) ? envBudgetS : null);
  // `budgetS === 0` is a real, valid budget (defer every module — nothing
  // has "started yet" at t=0) — checked with `>= 0`, never plain truthiness.
  const budgetMs = typeof budgetS === 'number' && budgetS >= 0 ? budgetS * 1000 : null;

  const gatetest = new GateTest(projectRoot, {
    acceptRiskOverrides,
    parallel: args.parallel || false,
    stopOnFirstFailure: args['stop-first'] || false,
    autoFix: args.fix || false,
    diffOnly: args.diff || fileFilter !== null,
    allTests: args.allTests === true,
    ...(fileFilter ? { changedFiles: fileFilter } : {}),
    silent: jsonMode,
    sarif: args.sarif || false,
    gitlab: args.gitlab || false,
    // --all restores the full per-module finding dump. Default output is a
    // ranked shortlist: 813 streamed warnings reads as noise and the
    // developer stops running the tool.
    showAll: args.all || false,
    // Issue #770 — every module's elapsed plus a running total, printed
    // once after the run. Default output (no flag) is unchanged.
    timings: args.timings || false,
    junit: args.junit || false,
    compliance: args.compliance || false,
    cra: args.cra || false,
    eaa: args.eaa || false,
    githubAnnotations: args.githubAnnotations || false,
    // Report-only mode — gate reports findings but never fails the
    // workflow on them. Strict mode (default OFF) reverses this and
    // blocks on confident errors. See `runner.js` for the mechanism.
    reportOnly: args.reportOnly === true && args.strict !== true,
    // --strict also makes an EMPTY scan (no source files under the root) a
    // failed gate — see runner.js `nothingChecked`.
    strict: args.strict === true,
    // Move 15 (onboarding mode) — already validated above; the
    // `.gatetest.json` `reportOnlyUntil` fallback is read inside
    // GateTestRunner's constructor when this is absent.
    ...(typeof args.reportOnlyUntil === 'string' ? { reportOnlyUntil: args.reportOnlyUntil } : {}),
    // The Fifty, move 14 — CLI flag wins; config key / env var are read
    // inside GateTestRunner's constructor when this is absent.
    ...(args.modelVerdictsBlock === true ? { modelVerdictsBlock: true } : {}),
    // ADR-021 Stage 1 — the flag wins; config key / env are read in the runner.
    ...(args.enforceStanding === true ? { enforceStanding: true } : {}),
    // Sovereign appliance posture — strict standing (zero unproven blocking).
    ...(args.sovereign === true ? { sovereign: true } : {}),
    ...(args.baseline ? { captureBaseline: true } : {}),
    ...(incrementalSince ? { incrementalSince } : {}),
    ...(typeof args.confidenceThreshold === 'number'
      ? { confidenceThreshold: args.confidenceThreshold }
      : {}),
    // Whole-run wall-clock budget (move 4) — see budgetMs resolution above.
    // `!== null`, not truthiness: `--budget 0` is a real budget of zero.
    ...(budgetMs !== null ? { budgetMs } : {}),
  });

  interrupts.attach(gatetest);
  gatetest.init();

  // An unknown --module or --suite is a usage error before anything runs:
  // it used to scan nothing (or the `standard` suite) under a green gate.
  const nameProblem = unknownRunName(gatetest, args);
  if (nameProblem) {
    console.error(`[GateTest] Error: ${nameProblem}`);
    console.error(nameProblem.includes('NOT CHECKED')
      ? '[GateTest] Nothing was scanned. Fix the load error above, or run `gatetest --list` for the modules that do load.'
      : '[GateTest] Nothing was scanned. `gatetest --list` shows every module and suite.');
    process.exit(USAGE_EXIT_CODE);
  }

  // Watch mode
  if (args.watch) {
    await runWatchMode(gatetest, args);
    return;
  }

  if (args.validate) {
    const validation = gatetest.validateClaudeMd();
    console.log('\nCLAUDE.md Validation:');
    console.log(`  Valid: ${validation.valid}`);
    console.log(`  Sections: ${validation.stats.sections}`);
    console.log(`  Checklist Items: ${validation.stats.totalItems}`);
    console.log(`  Gate Rules: ${validation.stats.gateRules}`);
    console.log(`  Version: ${validation.stats.version}`);
    if (validation.issues.length > 0) {
      console.log('\n  Issues:');
      for (const issue of validation.issues) {
        console.log(`    - ${issue}`);
      }
    }
    process.exit(validation.valid ? 0 : 1);
  }

  if (args.list) {
    const modules = gatetest.registry.list();
    console.log('\nAvailable GateTest Modules:\n');
    for (const name of modules) {
      console.log(`  ${name.padEnd(20)} ${gatetest.registry.describe(name)}`);
    }
    console.log('');
    process.exit(0);
  }

  if (args.report) {
    showLatestReport(gatetest.config);
    return;
  }

  if (args.noise) {
    showNoiseReport(projectRoot);
    return;
  }

  if (args.standing) {
    process.exit(require('../src/core/rule-standing-report').printStanding(console.log));
  }

  if (args.feedback) {
    showCrawlFeedback(projectRoot);
    return;
  }

  // estate module: --hosts a,b joins modules.estate.hosts (config / hosts.txt still apply)
  if (args.hosts) {
    const estate = gatetest.config.config.modules.estate || {};
    gatetest.config.config.modules.estate = { ...estate, hosts: [...(estate.hosts || []), ...args.hosts] };
  }

  // PCI DSS payment-page script inventory (GT-D.14 part B)
  if (args.pci) {
    const { writePciPack, printPciSummary } = require('../src/reporters/pci-reporter');
    const { isHosted } = require('../src/core/hosted-mode');
    const { report, jsonPath } = await writePciPack(gatetest.config, args.pci, { baseline: args.pciBaseline, hosted: isHosted(gatetest.options) });
    printPciSummary(report, jsonPath, projectRoot);
    process.exit(report.inventory.status === 'inventoried' ? 0 : 1);
  }

  // Live site crawl
  if (args.crawl) {
    // --module / --suite beside --crawl are honoured (or refused) here,
    // never silently ignored (#802).
    const selection = crawlSelectionFromArgs(args, gatetest);
    await runCrawl(gatetest, args.crawl, args.crawlMax || 100,
      {
        ...crawlAuthFromArgs(args),
        ...(args.crawlPageTimeout ? { pageTimeout: args.crawlPageTimeout } : {}),
        ...(args.crawlCheckPages ? { checkPages: args.crawlCheckPages } : {}),
      },
      jsonMode, selection);
    return;
  }

  // Continuous crawl-fix loop
  if (args.crawlLoop) {
    await runCrawlLoop(gatetest, args.crawlLoop, args.crawlMax || 100,
      { ...crawlAuthFromArgs(args), ...(args.crawlPageTimeout ? { pageTimeout: args.crawlPageTimeout } : {}) });
    return;
  }

  // Full real-time diagnosis
  if (args.diagnose) {
    const Diagnostics = require('../src/runtime/diagnostics');
    const diag = new Diagnostics();
    const url = args.diagnose.startsWith('http') ? args.diagnose : `https://${args.diagnose}`;
    console.log(`\n  GATETEST — Real-Time Diagnosis\n  Target: ${url}\n`);
    try {
      const r = await diag.diagnose(url);
      const icon = { healthy: '\x1b[32m✓ HEALTHY\x1b[0m', warning: '\x1b[33m! WARNING\x1b[0m', degraded: '\x1b[33m⚠ DEGRADED\x1b[0m', critical: '\x1b[31m✗ CRITICAL\x1b[0m' }[r.status] || r.status;
      console.log(`  Status: ${icon}`);
      if (r.checks.responseTime) console.log(`  Response: p50=${r.checks.responseTime.p50}ms, p95=${r.checks.responseTime.p95}ms`);
      if (r.checks.cache) console.log(`  Cache: ${r.checks.cache.strategy || 'unknown'} | CDN: ${r.checks.cache.cdnStatus || 'n/a'}`);
      if (r.checks.bottleneck?.classification !== 'none') console.log(`  Bottleneck: ${r.checks.bottleneck?.classification || 'none'}`);
      if (r.issues.length > 0) {
        console.log('\n  Issues found:');
        for (const i of r.issues) console.log(`    ${i.severity === 'critical' ? '\x1b[31m✗\x1b[0m' : i.severity === 'error' ? '\x1b[33m!\x1b[0m' : '·'} [${i.code}] ${i.message}`);
      }
      if (r.actions.length > 0) {
        console.log('\n  Recommended actions:');
        for (const a of r.actions) console.log(`    → ${a}`);
      }
      console.log('');
      process.exit(r.status === 'healthy' ? 0 : 1);
    } catch (err) {
      console.error(`\n  \x1b[31mDiagnosis failed: ${err.message}\x1b[0m\n`);
      process.exit(1);
    }
  }

  // Continuous monitoring
  if (args.monitor) {
    const Monitor = require('../src/runtime/monitor');
    const url = args.monitor.startsWith('http') ? args.monitor : `https://${args.monitor}`;
    const monitor = new Monitor({
      autoHeal: args.monitorHeal || false,
      webhook: process.env.GATETEST_ALERT_WEBHOOK,
      logFile: require('path').join(process.cwd(), '.gatetest', 'monitor', 'monitor.log'),
    });
    monitor.addTarget(url, { interval: args.monitorInterval || 60, label: url });
    monitor.start();
    return;
  }

  // Cache flush
  if (args.flush) {
    const CacheManager = require('../src/runtime/cache-manager');
    const cm = new CacheManager();
    const url = args.flush.startsWith('http') ? args.flush : `https://${args.flush}`;
    console.log(`\n  GATETEST — Cache Flush\n  Target: ${url}\n`);
    try {
      const r = await cm.flush(url);
      for (const a of r.actions) {
        const icon = a.success ? '\x1b[32m✓\x1b[0m' : '\x1b[31m✗\x1b[0m';
        console.log(`  ${icon} ${a.provider}: ${a.message}`);
      }
      if (r.manualSteps.length > 0) {
        console.log('\n  Manual steps:');
        for (const s of r.manualSteps) console.log(`    ${s}`);
      }
      console.log('');
      process.exit(r.actions.some(a => a.success) ? 0 : 1);
    } catch (err) {
      console.error(`\n  \x1b[31mFlush failed: ${err.message}\x1b[0m\n`);
      process.exit(1);
    }
  }

  // Server scan — check SSL, headers, DNS, performance on a live URL
  if (args.server) {
    const ServerScanner = require('../src/scanners/server-scanner');
    const scanner = new ServerScanner();
    const url = args.server.startsWith('http') ? args.server : `https://${args.server}`;
    // --format json: stdout is the one JSON document, so progress and the
    // human-readable report go to stderr instead (same convention as the
    // suite scan's jsonMode, and as --crawl above).
    const log = jsonMode ? console.error : console.log;
    log(`\n  GATETEST — Server Scan\n  Target: ${url}\n`);

    try {
      const startedAt = new Date().toISOString();
      const result = await scanner.scan(url);
      for (const mod of result.modules) {
        const icon = mod.status === 'passed' ? '\x1b[32m✓\x1b[0m' : mod.status === 'warning' ? '\x1b[33m!\x1b[0m' : '\x1b[31m✗\x1b[0m';
        log(`  ${icon} ${mod.label || mod.name} — ${mod.checks} checks, ${mod.issues} issues`);
        for (const d of (mod.details || [])) {
          const color = d.startsWith('error') ? '\x1b[31m' : d.startsWith('warning') ? '\x1b[33m' : d.startsWith('pass') ? '\x1b[32m' : '\x1b[90m';
          log(`      ${color}${d}\x1b[0m`);
        }
      }
      // Severity-based gate (issue #677 item 3): `result.totalIssues`
      // conflated errors and warnings into one count, so a single warning
      // (e.g. a CSP 'unsafe-inline' warning) failed the gate the same way
      // an SSL failure would. ServerScanner.exitCode/summaryLabel are the
      // one definition of the severity split, shared with the test suite.
      const exitCode = ServerScanner.exitCode(result, { strict: args.strict === true });
      const { errors } = ServerScanner.countSeverities(result);
      const summaryText = `SERVER: ${ServerScanner.summaryLabel(result)} — ${result.totalChecks} checks, ${result.duration}ms`;

      if (jsonMode) {
        const doc = {
          target: url,
          startedAt,
          durationMs: result.duration,
          exitCode,
          groups: ServerScanner.toJsonGroups(result),
          summary: summaryText,
        };
        // Never process.exit() right after a stdout write: a piped stdout is
        // asynchronous on POSIX (synchronous only on Windows — see Node's own
        // docs on process.stdout), so a forced exit can race the write and
        // hand the consumer a truncated or empty document even from inside
        // the write's own callback (reproduced in CI on Linux, not on
        // Windows). Setting exitCode and returning lets the event loop drain
        // naturally — nothing else is scheduled once a --server scan is
        // done, so the process exits on its own right after the write
        // actually completes.
        process.stdout.write(`${JSON.stringify(doc)}\n`);
        process.exitCode = exitCode;
        return;
      }

      const summaryColor = exitCode === 0 ? '\x1b[32m' : (errors > 0 ? '\x1b[31m' : '\x1b[33m');
      console.log(`\n  ${summaryColor}${summaryText}\x1b[0m\n`);
      process.exit(exitCode);
    } catch (err) {
      console.error(`\n  \x1b[31mError: ${err.message}\x1b[0m\n`);
      process.exit(1);
    }
  }

  // Progress and ETA (issue #630, extended for move 4 — the time-to-verdict
  // contract): a customer on a large tree saw no file count and no ETA
  // before the CLI went quiet, so a slow-but-healthy scan read identically
  // to a hang. Every number comes from a real walk, the resolved suite
  // (src/core/scan-scope.js `scanInventory`, one definition, the same
  // exclude set every module honours) and the median of this repo's own
  // measured runs (src/core/scan-history.js), or "not measured" — never
  // typed (onboarding PR 11). Printed within ~2s of start, before any
  // module runs. Always stderr, unconditionally: a `--format json` run's
  // stdout is the one JSON document, and this line must never land inside
  // it either way.
  const etaMode = { suite: args.suite || 'standard', parallel: Boolean(args.parallel) };
  if (!args.module) {
    const { scanInventory } = require('../src/core/scan-scope');
    const { readPathFilter } = require('../src/core/scan-paths');
    const { loadHistory } = require('../src/core/scan-history');
    const { measuredEta, formatEta } = require('../src/core/scan-eta');
    const pathFilter = readPathFilter(gatetest.config);
    const inventory = scanInventory(projectRoot, pathFilter);
    const suiteModules = gatetest.config.getSuite(etaMode.suite);
    const estimate = measuredEta(loadHistory(projectRoot), etaMode);
    // A module whose file will not load does not run: it is not one of the "M modules" and is named instead.
    const unloadable = gatetest.registry.unloadableAmong(suiteModules);
    const unloadableNote = unloadable.length > 0
      ? ` · NOT CHECKED: ${unloadable.map((n) => `${n} (${gatetest.registry.loadFailure(n)})`).join(', ')}`
      : '';
    console.error(
      // One pre-scan line, two contracts: issue #630's
      // "Scanning N files in P packages across M modules" and move 4's
      // in-scope count + ETA. tests/cli-prescan-line + tests/time-to-verdict.
      `[GateTest] Scanning ${inventory.fileCount} files in ${inventory.packageCount} packages ` +
      `across ${suiteModules.length - unloadable.length} modules (${inventory.inScopeCount} in scope) ` +
      `· suite ${etaMode.suite} · ${formatEta(estimate)}${unloadableNote}`
    );
  }

  // Run tests
  const realStdoutWrite = process.stdout.write;
  if (jsonMode) {
    process.stdout.write = function redirectedToStderr(chunk, encoding, cb) {
      return process.stderr.write(chunk, encoding, cb);
    };
  }
  // The one way a scan ends. Human mode exits with the code; JSON mode
  // writes the document (with that same code inside it) and then exits with
  // it — computed once, so the two can never disagree.
  const finish = (summary, exitCode) => {
    if (!jsonMode) process.exit(exitCode);
    const reportDir = resolveReportDir(gatetest.config);
    const latest = path.join(reportDir, 'gatetest-report-latest.json');
    const doc = buildJsonOutput(summary, {
      projectRoot,
      suite: args.module ? null : (args.suite || 'standard'),
      module: args.module || null,
      files: fileFilter,
      exitCode,
      reportPath: fs.existsSync(latest) ? latest : null,
    });
    process.stdout.write = realStdoutWrite;
    // Exit from the write callback, not after it: a pipe write is
    // asynchronous on Windows and process.exit() would cut the document off.
    process.stdout.write(`${JSON.stringify(doc)}\n`, () => process.exit(exitCode));
  };

  let summary;
  if (args.module) {
    summary = await runNamedModules(gatetest, args.modules);
  } else {
    summary = await gatetest.runSuite(args.suite || 'standard', { skipModules: args.skipModules });
  }

  // --baseline: the run above executed with captureBaseline (old baseline
  // ignored, full failure surface visible) and the runner wrote the
  // snapshot. Capturing is setup, not a gate run — exit green so a team
  // can baseline a red repo, which is the entire point.
  if (args.baseline) {
    const b = summary.baseline || {};
    if (b.error) {
      console.error(`\n  \x1b[31m[GateTest] Baseline capture failed: ${b.error}\x1b[0m\n`);
      return finish(summary, scanExitCode(summary, { baseline: true }));
    }
    console.log(`\n  \x1b[32m[GateTest] Baseline captured: ${b.captured} pre-existing finding(s) grandfathered.\x1b[0m`);
    console.log(`  File: ${b.path}`);
    console.log('  Commit this file. From now on the gate only fails on NEW findings.');
    const { BASELINE_INIT, cliPrefix } = require('../src/core/cli-invocation');
    console.log(`  Refresh after paying down debt: ${cliPrefix(process.env)} ${BASELINE_INIT}`);
    console.log('  See everything again: delete .gatetest/baseline.json\n');
    return finish(summary, scanExitCode(summary, { baseline: true }));
  }

  // Feed this run's measured duration back into the ETA history so the
  // NEXT scan's line has one more real sample. A --module run is not a
  // sample of a suite, and a --budget run that was cut short is not one of
  // a full run. Best-effort — recordRun never throws.
  if (!args.module && !summary.budgetLimited) {
    require('../src/core/scan-history').recordRun(projectRoot, { ...etaMode, durationMs: summary.duration });
  }

  // Flywheel: record this scan's anonymized finding signal (module names +
  // counts only, no code/paths) and kick a best-effort central flush. Both
  // are no-ops under GATETEST_NO_TELEMETRY / .gatetest.json telemetry:false,
  // and neither can throw or block the exit. First-run gets a one-line notice.
  try {
    const scanTelemetry = require('../src/core/scan-telemetry');
    const uploader = require('../src/core/telemetry-uploader');
    if (scanTelemetry.telemetryEnabled(projectRoot)) {
      scanTelemetry.recordScanFindings(summary, {
        source: 'cli',
        projectRoot,
        suite: args.module ? 'module' : (args.suite || 'standard'),
      });
      maybeNoticeTelemetry();
      uploader.flushInBackground({ projectRoot });
    }
  } catch { /* telemetry is best-effort — never affects the gate */ } // error-ok

  // --auto-pr: when the gate fails AND the customer wants automated fixes,
  // invoke the AI fix engine for every finding with a file path and open a
  // pull request. Closes the long-standing "gate finds errors but doesn't
  // fix them" UX gap.
  // Same trigger as before the budget states existed (BLOCKED or
  // REPORT_ONLY): a PARTIAL / NOT_CHECKED run blocked nothing, exactly like
  // the PASSED it used to be mislabelled as, so it opens no fix PR.
  if (args.autoPr && (summary.gateStatus === 'BLOCKED' || summary.gateStatus === 'REPORT_ONLY')) {
    const autoPrResult = await runAutoPr(summary, projectRoot, args);
    // The summary's gate verdict still drives the exit code so the original
    // PR remains blocked until reviewed — but the fix-PR is now waiting.
    if (autoPrResult.prUrl) {
      console.log(`\n  \x1b[36m[GateTest auto-PR] Fix PR opened: ${autoPrResult.prUrl}\x1b[0m\n`);
    } else if (autoPrResult.error) {
      console.log(`\n  \x1b[33m[GateTest auto-PR] Could not open fix PR: ${autoPrResult.error}\x1b[0m\n`);
    }
  }

  // Plain-English recap + the single next command — the approachability layer
  // for entry-level users. Suppressed for machine-readable output modes and
  // when the developer opted into automation (--auto-pr / --sarif / --junit).
  if (!jsonMode && !args.sarif && !args.gitlab && !args.junit && !args.githubAnnotations && !args.reportOnly) {
    printPlainSummary(summary, projectRoot);
  }

  // Complaint C22 first-time hint — after the summary, never in --format
  // json (stdout is the one JSON document), never under --no-artifacts
  // (nothing was written), never when --report-dir moved reports outside
  // the default `.gatetest/` (the hint is specifically about that path).
  if (!jsonMode && process.env[ENV_NO_ARTIFACTS] !== '1' && !process.env[ENV_REPORT_DIR]) {
    maybeNoticeGitignore(projectRoot);
  }

  // Move 4 — a budget cut is never a pass (src/core/gate-status.js):
  // PARTIAL exits 0, NOT_CHECKED (nothing ran) exits 3, and under --strict
  // either is a USAGE failure (exit 2, same family as a bad --project path).
  // One exit-code definition: src/core/json-output.js `scanExitCode`.
  const exitCode = interrupts.exitCode() !== null ? interrupts.exitCode() : scanExitCode(summary, { strict: args.strict === true });
  if (exitCode === USAGE_EXIT_CODE) {
    // Say the actual cause: a budget cut, or a licensed module the caller asked for that could not run.
    const unlicensed = Array.isArray(summary.licenseNotChecked) ? summary.licenseNotChecked : [];
    const cause = summary.budgetDeferredCount > 0
      ? `--budget ${budgetS}s was exhausted after ${summary.budgetDeferredCount} module(s) were deferred`
      : (unlicensed.length > 0
        ? `${unlicensed.map((l) => l.module).join(', ')} was asked for but could not run (${unlicensed.map((l) => l.reason).join('; ')})`
        : `the run finished ${summary.gateStatus}, not checked in full`);
    console.error(
      `[GateTest] Usage error: ${cause}, and --strict treats an incomplete run as a usage failure ` +
      `(exit ${USAGE_EXIT_CODE}).`
    );
  }
  return finish(summary, exitCode);
}

/**
 * The plain-English recap lives in src/core/plain-summary.js so its copy is
 * tested without running a scan; this only decides the context and prints.
 */
function printPlainSummary(summary, projectRoot) {
  const { plainSummaryLines, plainSummaryContext } = require('../src/core/plain-summary');
  const { colorEnabled } = require('../src/core/color');
  for (const line of plainSummaryLines(summary, plainSummaryContext(summary, projectRoot), { color: colorEnabled() })) {
    console.log(line);
  }
}

/**
 * Show the anonymized-telemetry notice exactly once per machine, before the
 * first upload. The copy and the marker live in src/core/telemetry-notice.js
 * (shared with the MCP server); this only routes it to the console.
 */
function maybeNoticeTelemetry() {
  const { maybeNoticeTelemetry: notice } = require('../src/core/telemetry-notice');
  notice({ write: (text) => console.log(text) });
}

/**
 * Complaint C22 hint — one stderr line when a scan just wrote into a git
 * repo whose OWN .gitignore does not cover `.gatetest/`, so `git status`
 * goes dirty every run with no signal that a flag exists to stop it.
 * Self-clearing, unlike maybeNoticeTelemetry: once `.gatetest/` is
 * gitignored the condition is false and the hint stops for good, so no
 * "shown once" marker is needed. Best-effort — never throws.
 */
function maybeNoticeGitignore(projectRoot) {
  try {
    const { gatetestDirIsGitignored, isGitRepo } = require('../src/core/gitignore-hint');
    if (!isGitRepo(projectRoot) || gatetestDirIsGitignored(projectRoot)) return;
    console.error('hint: add .gatetest/ to .gitignore, or use --report-dir / --no-artifacts');
  } catch { /* best-effort hint */ } // error-ok
}

/**
 * Print what the fix engine proved about one accepted fix (MOVE 8): the
 * failing-test verdict, then the before/after of the same test command,
 * with the after-output tail when it is still red — the re-run output the
 * PR body carries, surfaced in the terminal too.
 */
function printFixProof(fix) {
  if (fix.result?.testName) {
    console.log(fix.result.verified
      ? `      failing test ${fix.result.testName} → fixed and re-verified`
      : `      failing test ${fix.result.testName} → fix applied but re-verification failed (test still red)`);
  }
  const proof = fix.result?.testProof;
  if (!proof) {
    console.log('      tests: not run for this change');
    return;
  }
  const before = proof.before ? (proof.before.passed ? 'passed' : 'failed') : 'not run';
  const after = proof.after.passed ? 'passed' : 'FAILED';
  console.log(`      ${proof.command}: before ${before} → after ${after}`);
  if (!proof.after.passed && proof.after.output) {
    for (const line of proof.after.output.split(/\r?\n/).slice(-12)) console.log(`        | ${line}`);
  }
}

/** Print each change the symptom-patch check withheld, with the reason. */
function printWithheld(orchestration) {
  for (const w of orchestration.withheld || []) {
    console.log(`  [■] ${w.file} withheld — ${w.reason}`);
  }
}

/**
 * Auto-PR runner — applies AI-driven fixes to every finding that has a file
 * path, then opens a pull request on the git host
 * `origin` points at (src/core/auto-pr-host.js: GitHub via `gh`, Gluecron via
 * GluecronBridge).
 *
 * Uses the full production fix pipeline (iterative retry loop, syntax gate,
 * regression test generation, rich PR body) — same pipeline as /api/scan/fix.
 *
 * Returns { prUrl, fixesApplied, error }. Never throws — the gate's exit
 * code is the authoritative signal; the auto-PR is a value-add on top.
 *
 * Pre-conditions checked at runtime:
 *   - We're inside a git repository
 *   - GitHub remote: `gh` CLI is on PATH and authenticated (or GH_TOKEN is set)
 *   - Merjax remote: MERJAX_API_TOKEN (alias GLUECRON_API_TOKEN) is set (else the PR is not opened and
 *     the pushed branch is reported)
 *   - ANTHROPIC_API_KEY is set
 */
async function runAutoPr(summary, projectRoot, args) {
  const { execFileSync } = require('child_process');
  const { runFixBatch } = require('../src/core/cli-fix-orchestrator');
  const { resolveModelChoice, CHEAP_MODEL } = require('../src/core/engine-models');

  // An argv, never a shell string: branch names come from the repo and a PR
  // body carries finding text from the repo, and a `$(`, a backtick or a `"`
  // in either would run as shell syntax inside JSON.stringify's quotes.
  function sh(file, args, opts) {
    return execFileSync(file, args, { cwd: projectRoot, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], ...opts });
  }

  // Model choice: --model flag > GATETEST_FIX_MODEL env > CHEAP_MODEL.
  // Validated BEFORE the key check so a bad name fails fast and keyless.
  let fixModel = CHEAP_MODEL;
  const rawModel = args.model || process.env.GATETEST_FIX_MODEL;
  if (rawModel) {
    const choice = resolveModelChoice(rawModel);
    if (!choice.ok) return { error: choice.error };
    fixModel = choice.model;
  }

  // Pre-flight checks
  try { sh('git', ['rev-parse', '--git-dir']); }
  catch { return { error: 'Not a git repository — auto-PR skipped' }; }

  // Which git host does `origin` point at? Only the GitHub path needs `gh`
  // (src/core/auto-pr-host.js is the one remote-URL parser).
  const { classifyRemote, parseGitRemote, openPullRequest, describeRemote } = require('../src/core/auto-pr-host');
  let remoteUrl = '';
  try { remoteUrl = sh('git', ['remote', 'get-url', 'origin']).trim(); }
  catch { return { error: 'No `origin` remote — auto-PR needs one to push the fix branch to' }; }
  if (classifyRemote(parseGitRemote(remoteUrl)) === 'github') {
    try { sh('gh', ['--version']); }
    catch { return { error: 'gh CLI not found on PATH. Install: https://cli.github.com/' }; }
  }

  // BYOK: this is the user's own Anthropic key — calls go straight from this
  // machine to api.anthropic.com; the user controls the spend.
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return { error: 'ANTHROPIC_API_KEY not set — AI fix engine cannot run' };
  }

  // Capture original branch so we can return to it if needed
  let originalBranch = 'main';
  try { originalBranch = sh('git', ['rev-parse', '--abbrev-ref', 'HEAD']).trim(); }
  catch { /* error-ok — no git repo or detached HEAD — main is the documented default base */ }

  const baseBranch = args.autoPrBase || originalBranch;
  const ts = new Date().toISOString().replace(/[-:T.]/g, '').slice(0, 14);
  const fixBranch = args.autoPrBranch || `gatetest/auto-fix-${ts}`;
  // Return to the original branch and drop the fix branch after a failed
  // run. A cleanup that itself fails leaves the user checked out on the fix
  // branch, so it is reported in the error rather than erased (self-scan
  // 2026-09-13 — two `catch { /* ignore */ }` here).
  const abandonFixBranch = () => {
    try {
      sh('git', ['checkout', originalBranch]);
      sh('git', ['branch', '-D', fixBranch]);
      return '';
    } catch (cleanupErr) {
      return ` (cleanup failed: ${cleanupErr.message?.slice(0, 120) || cleanupErr} — you may still be on ${fixBranch})`;
    }
  };

  // Collect every fixable finding from the summary (one definition, shared
  // with `fix --apply` — src/core/fix-collector.js).
  const { collectFixableFindings } = require('../src/core/fix-collector');
  const { fixable, needsManualReview } = collectFixableFindings(summary, projectRoot);

  if (fixable.length === 0 && needsManualReview.length === 0) {
    return { error: 'No actionable findings — nothing to fix automatically' };
  }
  if (fixable.length === 0) {
    return { error: `No findings with file paths — ${needsManualReview.length} config-level finding(s) need manual review (see workflow log).`, needsManualReview };
  }

  console.log(`\n  [GateTest auto-PR] ${fixable.length} fixable finding(s). Running production fix pipeline...\n`);

  // Create fix branch off the current branch
  try {
    sh('git', ['checkout', '-b', fixBranch]);
  } catch (err) {
    return { error: `Could not create branch ${fixBranch}: ${err.message?.slice(0, 200) || err}` };
  }

  // Run the full production fix pipeline
  let orchestration;
  try {
    orchestration = await runFixBatch(fixable, projectRoot, apiKey, {
      maxAttempts: 3,
      fileCap: 50,
      model: fixModel,
    });
  } catch (err) {
    return { error: `Fix orchestration failed: ${err.message?.slice(0, 200) || err}${abandonFixBranch()}` };
  }

  const { accepted, testFiles, allFixes, prBody } = orchestration;
  printWithheld(orchestration);
  if (orchestration.recipe) console.log(`  ${orchestration.recipe.line}`);

  if (accepted.length === 0) {
    const why = (orchestration.withheld || []).length > 0
      ? 'Every fix was withheld by the symptom-patch check'
      : 'No fixes passed the syntax gate';
    return { error: `${why} — nothing to commit${abandonFixBranch()}` };
  }

  // Write accepted fixes to disk
  const require_path = require('path');
  for (const fix of accepted) {
    const absPath = require_path.isAbsolute(fix.file) ? fix.file : require_path.join(projectRoot, fix.file);
    require('fs').writeFileSync(absPath, fix.fixed, 'utf-8');
    console.log(`  [\x1b[32m✓\x1b[0m] ${fix.file} (${fix.issues.length} issue${fix.issues.length !== 1 ? 's' : ''})`);
    printFixProof(fix);
  }

  // Write generated test files
  for (const testFile of testFiles) {
    const absPath = require_path.join(projectRoot, testFile.path);
    const dir = require_path.dirname(absPath);
    require('fs').mkdirSync(dir, { recursive: true });
    require('fs').writeFileSync(absPath, testFile.content, 'utf-8');
    console.log(`  [\x1b[36m+\x1b[0m] ${testFile.path} (regression test)`);
  }

  // Commit + push + open PR
  try {
    sh('git', ['add', '-A']);
    const filesFixed = accepted.length;
    const testsAdded = testFiles.length;
    const subject = `fix: GateTest auto-fixes (${filesFixed} file${filesFixed !== 1 ? 's' : ''}${testsAdded > 0 ? `, ${testsAdded} regression test${testsAdded !== 1 ? 's' : ''}` : ''})`;
    sh('git', ['commit', '-m', subject]);
    sh('git', ['push', '-u', 'origin', fixBranch]);

    const totalActionable = fixable.length + needsManualReview.length;

    // Prepend config-level manual-review items to the pr-composer body
    let fullPrBody = prBody;
    if (needsManualReview.length > 0) {
      const manualSection = [
        ``,
        `## Config-level findings (manual review required)`,
        ``,
        `These findings have no file path — the auto-fix engine can't apply a code change. Review them by hand:`,
        ``,
        ...needsManualReview.slice(0, 30).map((f) => `- ⚠️ \`${f.moduleName}:${f.checkName}\` — ${(f.message || '').slice(0, 200)}`),
        ...(needsManualReview.length > 30 ? [`- _… plus ${needsManualReview.length - 30} more — see the workflow log_`] : []),
      ].join('\n');
      fullPrBody = prBody + '\n' + manualSection;
    }

    const prTitle = `GateTest auto-fix — ${allFixes.length} fix${allFixes.length !== 1 ? 'es' : ''} (${totalActionable} findings total)`;
    const pr = await openPullRequest({
      remoteUrl,
      base: baseBranch,
      head: fixBranch,
      title: prTitle,
      body: fullPrBody,
      // An argv (see `sh` above): the body quotes finding text from the repo.
      runGh: (base, head, title, body) => sh('gh', ['pr', 'create', '--base', base, '--head', head, '--title', title, '--body', body]),
    });
    if (!pr.opened) {
      // Three-state: the branch IS pushed; say exactly where and why no PR.
      return {
        error: `PR not opened: ${pr.reason}. Branch ${fixBranch} was pushed to origin (${describeRemote(remoteUrl)}).`,
        branch: fixBranch,
        fixesApplied: accepted.length,
      };
    }

    return { prUrl: pr.prUrl, fixesApplied: accepted.length, fixesAttempted: fixable.length };
  } catch (err) {
    return { error: `Commit/push/PR step failed: ${err.message?.slice(0, 200) || err}`, fixesApplied: accepted.length };
  }
}

/**
 * `gatetest fix --apply` — run the AI fix engine and write changes directly
 * to disk. Same pipeline as `--auto-pr` but without any git/PR operations.
 * Safe to run on a working directory with uncommitted changes.
 */
async function runFixApply(argv, rootDir) {
  const { GateTest } = require('../src/index');
  const { runFixBatch, formatDryRunPlan } = require('../src/core/cli-fix-orchestrator');
  const { resolveModelChoice, CHEAP_MODEL, ALLOWED_FIX_MODELS } = require('../src/core/engine-models');

  const localArgs = { suite: 'standard' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') localArgs.help = true;
    else if (a === '--apply') localArgs.apply = true;
    else if (a === '--dry-run') localArgs.dryRun = true;
    else if (a === '--suite' && argv[i + 1]) localArgs.suite = argv[++i];
    else if (a === '--model' && argv[i + 1]) localArgs.model = argv[++i];
    else if (a === '--recipe' && argv[i + 1]) localArgs.recipe = argv[++i];
    else if (a === '--project' && argv[i + 1]) { rootDir = path.resolve(argv[++i]); }
  }

  if (localArgs.help) {
    console.log(`
  gatetest fix --apply

    Run GateTest's AI fix engine and apply changes directly to files on disk.
    No git branch is created, no PR is opened. This is the "local dev" mode —
    run it before committing, review the diff, commit manually.

  USAGE
    gatetest fix --apply [options]

  OPTIONS
    --apply               Required guard flag (prevents accidental invocation)
    --suite <name>        Suite to scan (default: standard)
    --project <path>      Project root (default: cwd)
    --dry-run             Print the plan (per-file diff) and write NOTHING —
                          no fixes, no temp files, no test swap-in
    --recipe <file>       Recipe store to play back (default: recipes.json in
                          the GateTest home, ~/.gatetest). A stable recipe is
                          applied with no model call; the report says when
                          none was played back. New fixes are saved into the
                          default store only when telemetry is on; an explicit
                          --recipe file is your own choice and is saved into.
    --model <name>        AI model for the fix engine. One of:
${Object.entries(ALLOWED_FIX_MODELS)
    .map(([id, m]) => `                            ${m.aliases[0]}${id === CHEAP_MODEL ? ' [default]' : ''}`)
    .join('\n')}
                          — or a full model id from your provider.
                          Env fallback: GATETEST_FIX_MODEL.

  REQUIRES
    ANTHROPIC_API_KEY — YOUR OWN AI provider key (bring-your-own-key). Fix calls
    go straight from this machine to the provider — you control the spend,
    and nothing is proxied through GateTest servers.
`);
    return 0;
  }

  if (!localArgs.apply) {
    console.error('\n  [GateTest fix] Requires --apply flag. Run: gatetest fix --apply\n');
    console.error('  Use --help for full options.\n');
    return 1;
  }

  // Model choice: --model flag > GATETEST_FIX_MODEL env > CHEAP_MODEL.
  // Validated BEFORE the key check so a bad name fails fast and keyless.
  let fixModel = CHEAP_MODEL;
  const rawModel = localArgs.model || process.env.GATETEST_FIX_MODEL;
  if (rawModel) {
    const choice = resolveModelChoice(rawModel);
    if (!choice.ok) {
      console.error(`\n  [GateTest fix] ${choice.error}\n`);
      for (const [id, m] of Object.entries(ALLOWED_FIX_MODELS)) {
        console.error(`    ${m.aliases[0].padEnd(8)} ${id.padEnd(18)} ${m.label}`);
      }
      console.error('');
      return 1;
    }
    fixModel = choice.model;
  }

  // BYOK: this is the user's own Anthropic key — calls go straight from this
  // machine to api.anthropic.com; the user controls the spend.
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.error('\n  [GateTest fix] ANTHROPIC_API_KEY is not set.\n');
    console.error('  Bring your own key: https://console.anthropic.com/ → API keys, then');
    console.error('  export ANTHROPIC_API_KEY=sk-ant-... (you pay the provider directly).\n');
    return 1;
  }

  console.log(`\n  \x1b[36m[GateTest fix]\x1b[0m Scanning ${rootDir} (suite: ${localArgs.suite})...\n`);

  const gt = new GateTest(rootDir, {});
  gt.init();
  const summary = await gt.runSuite(localArgs.suite);

  if (summary.gateStatus === 'PASSED') {
    console.log('\n  \x1b[32m[GateTest fix]\x1b[0m Gate passed — nothing to fix.\n');
    return 0;
  }

  // Collect every finding that has a file path (one definition, shared with
  // --auto-pr — src/core/fix-collector.js).
  const { collectFixableFindings } = require('../src/core/fix-collector');
  const { fixable, needsManualReview: noFile } = collectFixableFindings(summary, rootDir);

  if (fixable.length === 0) {
    console.log(`\n  \x1b[33m[GateTest fix]\x1b[0m No file-level findings to fix.`);
    if (noFile.length > 0) console.log(`  ${noFile.length} config-level finding(s) need manual review.\n`);
    return 1;
  }

  console.log(`  \x1b[36m[GateTest fix]\x1b[0m ${fixable.length} finding(s). Running AI fix engine...\n`);

  // --dry-run is decided HERE, before the orchestrator runs: until KI #112
  // the flag was only consulted after runFixBatch had already written every
  // winning hypothesis (and swapped candidates in for test runs), so the
  // "would apply" plan described changes that were already on disk.
  let orchestration;
  try {
    orchestration = await runFixBatch(fixable, rootDir, apiKey, {
      maxAttempts: 3, fileCap: 50, model: fixModel, dryRun: Boolean(localArgs.dryRun),
      recipePath: localArgs.recipe || undefined,
    });
  } catch (err) {
    console.error(`\n  \x1b[31m[GateTest fix]\x1b[0m Fix engine error: ${err.message?.slice(0, 300) || err}\n`);
    return 1;
  }

  const { accepted, testFiles } = orchestration;
  printWithheld(orchestration);
  if (orchestration.recipe) console.log(`  ${orchestration.recipe.line}`);

  if (accepted.length === 0) {
    const testChangeProposed = (orchestration.failed || []).find((f) => f.reason === 'test-change proposed');
    if (testChangeProposed) {
      console.log(`\n  \x1b[33m[GateTest fix]\x1b[0m Refused: the model proposed changing the test, not the implementation (${testChangeProposed.file}) — nothing applied.\n`);
    } else if ((orchestration.withheld || []).length > 0) {
      console.log('\n  \x1b[33m[GateTest fix]\x1b[0m Every fix was withheld by the symptom-patch check — nothing applied.\n');
    } else {
      console.log('\n  \x1b[33m[GateTest fix]\x1b[0m No fixes passed the syntax gate.\n');
    }
    return 1;
  }

  if (localArgs.dryRun) {
    console.log(`\n  \x1b[36m[GateTest fix --dry-run]\x1b[0m Would apply ${accepted.length} fix(es):\n`);
    console.log(formatDryRunPlan(accepted));
    if (testFiles.length > 0) console.log(`\n  Would write ${testFiles.length} regression test(s).`);
    console.log('');
    return 0;
  }

  // Write fixes
  for (const fix of accepted) {
    const absPath = path.isAbsolute(fix.file) ? fix.file : path.join(rootDir, fix.file);
    fs.writeFileSync(absPath, fix.fixed, 'utf-8');
    console.log(`  [\x1b[32m✓\x1b[0m] ${fix.file} (${fix.issues.length} issue${fix.issues.length !== 1 ? 's' : ''} fixed)`);
    printFixProof(fix);
  }

  // Write regression tests
  for (const testFile of testFiles) {
    const absPath = path.join(rootDir, testFile.path);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, testFile.content, 'utf-8');
    console.log(`  [\x1b[36m+\x1b[0m] ${testFile.path} (regression test)`);
  }

  console.log(`\n  \x1b[32m[GateTest fix]\x1b[0m Applied ${accepted.length} fix(es) to disk.`);
  console.log('  Run \x1b[1mgit diff\x1b[0m to review, then commit.\n');
  return 0;
}

function initProject(projectRoot) {
  const configDir = path.join(projectRoot, '.gatetest');
  if (!fs.existsSync(configDir)) {
    fs.mkdirSync(configDir, { recursive: true });
  }

  const dirs = ['reports', 'screenshots', 'baselines', 'modules'];
  for (const dir of dirs) {
    const fullPath = path.join(configDir, dir);
    if (!fs.existsSync(fullPath)) {
      fs.mkdirSync(fullPath, { recursive: true });
    }
  }

  // Create default config at the loader's canonical location: the root
  // `.gatetest.json` (src/core/config.js `_loadConfig` reads it first;
  // `.gatetest/config.json` is the legacy path and is left alone if present).
  const legacyPath = path.join(configDir, 'config.json');
  let configPath = path.join(projectRoot, '.gatetest.json');
  if (fs.existsSync(legacyPath) && !fs.existsSync(configPath)) {
    configPath = legacyPath;
  } else if (!fs.existsSync(configPath)) {
    fs.writeFileSync(configPath, JSON.stringify({
      thresholds: {},
      modules: {},
    }, null, 2) + '\n');
  }

  console.log('\nGateTest initialized successfully!');
  console.log(`  Config: ${configPath}`);
  console.log(`  Reports: ${configDir}/reports/`);
  console.log('\nRun "gatetest --suite quick" to test your setup.\n');
}

/**
 * `gatetest --noise` — show which modules are noisy for this repo, learned
 * from the flywheel (fire-rate + dismissals). This is both the customer's
 * transparency view and our tuning worklist. Modules marked "softened" have
 * had their findings auto-downgraded below the block threshold.
 */
function showNoiseReport(projectRoot) {
  let rows = [];
  try {
    rows = require('../src/core/noise-model').getNoiseReport(projectRoot);
  } catch (err) {
    console.log(`\n  Could not read flywheel history: ${err.message}\n`);
    process.exit(1);
  }

  console.log('\n  \x1b[1mGateTest — module noise report\x1b[0m');
  // The file it actually read (move 17: this printed the default even under --report-dir).
  const memoryFile = path.relative(projectRoot, path.join(resolveMemoryRoot(projectRoot), 'memory.json')).split(path.sep).join('/');
  console.log(`  \x1b[2m(learned from this repo's scan history: ${memoryFile})\x1b[0m\n`);

  const withHistory = rows.filter((r) => r.runs > 0 || r.dismissals > 0);
  if (withHistory.length === 0) {
    console.log('  No scan history yet — run a few scans, then check back.\n');
    console.log('  Silence a noisy check any time by adding a line to \x1b[1m.gatetestignore\x1b[0m:');
    console.log('    \x1b[2mmodule:rule            # silence one rule in a module\x1b[0m');
    console.log('    \x1b[2mmodule                 # silence a whole module\x1b[0m');
    console.log('    \x1b[2msecrets:apiKey@test/**  # silence only under test/\x1b[0m\n');
    return;
  }

  console.log('  ' + 'module'.padEnd(22) + 'fires'.padEnd(9) + 'dismissed'.padEnd(11) + 'status');
  console.log('  ' + '─'.repeat(52));
  for (const r of withHistory.slice(0, 30)) {
    const firePct = `${Math.round((r.fireRate || 0) * 100)}%`;
    const status = r.noisy
      ? `\x1b[33msoftened (×${r.penalty})\x1b[0m`
      : (r.fireRate >= 0.5 ? '\x1b[2mhigh-fire\x1b[0m' : '\x1b[32mok\x1b[0m');
    console.log(
      '  ' + r.module.padEnd(22) +
      `${firePct} (${r.fires}/${r.runs})`.padEnd(9 + 6) +
      String(r.dismissals).padEnd(11) +
      status
    );
  }
  const softened = withHistory.filter((r) => r.noisy).length;
  console.log('');
  if (softened > 0) {
    console.log(`  \x1b[33m${softened}\x1b[0m module(s) auto-softened after repeated dismissals — findings still`);
    console.log('  show up, but no longer block the gate. Permanently silence with \x1b[1m.gatetestignore\x1b[0m.\n');
  } else {
    console.log('  No modules softened yet. Add a line to \x1b[1m.gatetestignore\x1b[0m to silence noise:');
    console.log('    \x1b[2mmodule:rule   |   module   |   secrets:apiKey@test/**\x1b[0m\n');
  }
}

// Reads where the scan wrote (move 17: this hardcoded the default, so
// `gatetest --report --report-dir OUT` said "No reports found" over a report).
function showLatestReport(config) {
  const reportPath = path.join(resolveReportDir(config), 'gatetest-report-latest.json');
  if (!fs.existsSync(reportPath)) {
    console.log('\nNo reports found. Run "gatetest" first.\n');
    process.exit(1);
  }

  const report = JSON.parse(fs.readFileSync(reportPath, 'utf-8'));
  console.log('\nLatest GateTest Report:');
  console.log(`  Status: ${report.gatetest.gateStatus}`);
  console.log(`  Time: ${report.gatetest.timestamp}`);
  console.log(`  Modules: ${report.summary.modules.passed}/${report.summary.modules.total} passed`);
  // Info-only findings (markdown nits, missing Stylelint config, etc.) never
  // block and are never a warning — excluded from the denominator so this
  // doesn't read as "half failed" on a healthy repo (see console-reporter.js).
  const infoFindings = report.summary.checks.infoFindings || 0;
  console.log(`  Checks: ${report.summary.checks.passed}/${report.summary.checks.total - infoFindings} passed`);
  console.log(`  Duration: ${report.summary.duration}ms`);

  if (report.failures.length > 0) {
    console.log('\n  Failures:');
    for (const f of report.failures) {
      console.log(`    - ${f.module}: ${f.error}`);
    }
  }
  console.log('');
}

/** Translate --crawl-header/--crawl-cookie/--crawl-storage-state into liveCrawler config. */
function crawlAuthFromArgs(args) {
  const auth = {};
  if (args.crawlHeaders) {
    auth.headers = {};
    for (const raw of args.crawlHeaders) {
      const sep = raw.indexOf(':');
      if (sep > 0) auth.headers[raw.slice(0, sep).trim()] = raw.slice(sep + 1).trim();
      else console.warn(`[GateTest] Ignoring malformed --crawl-header "${raw}" — expected "Name: value"`);
    }
  }
  if (args.crawlCookie) auth.cookie = args.crawlCookie;
  if (args.crawlStorageState) auth.storageState = args.crawlStorageState;
  if (args.crawlAllowSensitiveAuth) auth.allowSensitiveAuth = true;
  return auth;
}

/**
 * A run's own crawl report, keyed by pid + target origin (crawlReportPaths,
 * same definition the module writes with) so two concurrent `--crawl`
 * processes from the same project root never read each other's file. Belt
 * and suspenders on top of the path keying: also refuse to print a file
 * whose own "# URL:" header does not match the URL this run just crawled —
 * a leftover file from a crashed/reused pid must never be presented as this
 * run's result (reproduced 2026-09-21/22: a tallrig run printed gluecron's
 * report; a timed-out run printed a stale report from an earlier crawl).
 */
function readOwnCrawlReport(mdPath, url) {
  if (!fs.existsSync(mdPath)) return null;
  const content = fs.readFileSync(mdPath, 'utf-8');
  const urlLine = content.split(/\r?\n/).find((l) => l.startsWith('# URL: '));
  if (!urlLine || urlLine.slice('# URL: '.length).trim() !== url) return null;
  return content;
}

/** If the liveCrawler module hit its wall-clock timeout, the message to show instead of any report. */
function crawlTimeoutMessage(summary) {
  const failed = (summary.failedModules || []).find((m) => m.module === 'liveCrawler');
  if (!failed) return null;
  const match = /timed out after (\d+)ms/.exec(failed.error || '');
  if (!match) return null;
  return `No crawl report: module timed out after ${match[1]}ms — no data was collected for this run.`;
}

/** This run's own crawl JSON data (the same file generateFeedbackReport writes the .md report from), or null if absent/mismatched. */
function readOwnCrawlJsonData(jsonPath, url) {
  if (!fs.existsSync(jsonPath)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(jsonPath, 'utf-8'));
    if (!data || data.baseUrl !== url) return null;
    return data;
  } catch {
    return null;
  }
}

/**
 * Print this run's own crawl report (or say plainly why there isn't one).
 * Shared by runCrawl/runCrawlLoop.
 *
 * Checks for an actual report FIRST, ahead of the runner's timeout verdict:
 * an outer wall-clock race can mark the module "failed" moments after its
 * (abandoned, still-running) run() call already finished writing a clean
 * report to disk (issue #677 item 2) — a genuine report on disk, keyed to
 * THIS run's pid+origin and carrying THIS run's own URL, is never stale by
 * construction, so there is nothing to lose by trusting it over the
 * runner's crash flag. Only when no such report exists do we explain why,
 * via the timeout message when the module truly never got that far.
 */
function printOwnCrawlReport(gatetest, url) {
  const { mdPath } = crawlReportPaths(gatetest.projectRoot, url);
  const report = readOwnCrawlReport(mdPath, url);
  if (report) {
    console.log('\n' + report);
    return report;
  }
  const timeoutMessage = crawlTimeoutMessage(gatetest._lastCrawlSummary);
  console.log(`\n[GateTest] ${timeoutMessage || `No crawl report was produced for ${url} this run.`}\n`);
  return null;
}

/**
 * This run's own crawl data — the real report if `generateFeedbackReport`
 * wrote one for this exact pid+origin+URL, or an honest "nothing was
 * verified" fallback when the module's run() never got that far (its own
 * outer wall-clock timeout fired first). Both the exit code and the
 * `--format json` document are built from this SAME object, so they can
 * never disagree (issue #677 item 2, reproduced once on a 40-page crawl of
 * tallrig.com — the report said ALL CLEAR, the process still exited 1 with
 * nothing anywhere explaining why, because the exit code used to come from
 * the runner's generic module status instead of the report's findings).
 */
function crawlDataForRun(gatetest, url, maxPages) {
  const { jsonPath } = crawlReportPaths(gatetest.projectRoot, url);
  const data = readOwnCrawlJsonData(jsonPath, url);
  if (data) return data;
  return {
    baseUrl: url, pagesScanned: 0, maxPages,
    errors: [], brokenLinks: [], brokenImages: [], brokenScripts: [], brokenStylesheets: [],
    timedOutPages: [], budgetExhausted: false,
  };
}

/**
 * Point the crawl-capable modules at the crawl target the way the hosted /web
 * scan does: targetUrl/webUrl plus the entry page fetched once as
 * `config.livePage` (src/core/live-scan-config.js, the one definition). The
 * fetch carries the same-origin --crawl-header/--crawl-cookie session. A
 * failed fetch leaves livePage null and each module reports itself
 * not-checked with its own reason; it never fabricates a pass.
 */
async function wireCrawlTarget(gatetest, url, authConfig) {
  const { fetchLivePage, applyLiveScanConfig } = require('../src/core/live-scan-config');
  const { resolveAuth, authHeadersFor } = require('../src/modules/live-crawler-auth');
  const headers = authHeadersFor(url, resolveAuth(authConfig, url));
  // The CLI runs on the operator's own machine and `--crawl http://localhost:3000` is its main
  // use, so it opts out of the hosted scan's SSRF validation (src/core/guarded-fetch.js).
  const livePage = await fetchLivePage(url, { ...(headers ? { headers } : {}), timeoutMs: authConfig.pageTimeout, allowPrivateNetwork: true });
  applyLiveScanConfig(gatetest, { targetUrl: url, livePage });
}

/**
 * What `--module` / `--suite` mean beside `--crawl` (#802). The selection's
 * crawl-capable members (CRAWL_CAPABLE_MODULES, src/core/config.js, the one
 * list) run against the crawl target; the rest are reported as skipped. A
 * selection with NO crawl-capable member is ignored: a usage error (exit 2)
 * under --strict / in CI, a loud warning otherwise. Never silent.
 * No selection gives `{ requestedBy: null }`: today's crawl, unchanged.
 */
function crawlSelectionFromArgs(args, gatetest) {
  const requestedBy = args.module ? `--module ${args.module}` : (args.suite ? `--suite ${args.suite}` : null);
  if (!requestedBy) return { requestedBy: null, modules: [], skipped: [] };
  const { CRAWL_CAPABLE_MODULES, partitionCrawlSelection } = require('../src/core/config');
  const requested = args.module ? args.modules : gatetest.config.getSuite(args.suite);
  const { capable, skipped } = partitionCrawlSelection(requested);
  if (capable.length === 0) {
    const why = `${requestedBy} is ignored with --crawl: ${skipped.join(', ')} cannot run against a crawled site ` +
      `(crawl-capable: ${CRAWL_CAPABLE_MODULES.join(', ')}).`;
    if (argProblemsAreFatal({ strict: args.strict, unknownArgs: [{ arg: requestedBy }] })) {
      console.error(`[GateTest] Error: ${why} Refused under --strict and in CI (exit ${USAGE_EXIT_CODE}). Nothing was crawled.`);
      process.exit(USAGE_EXIT_CODE);
    }
    console.error(`[GateTest] Warning: ${why} Running the crawl alone.`);
  }
  return { requestedBy, modules: capable, skipped };
}

/**
 * The crawl's own "which pages did the page-level modules get" counts
 * (`crawl:page-checks`, LiveCrawlerModule#_retainPagesForChecks — the one
 * computation), read back from the run's summary. Null when no page-level
 * module ran (bare --crawl, or a selection without one).
 */
function crawlPageChecks(summary) {
  const crawl = (summary && summary.results || []).find((r) => r && r.module === 'liveCrawler');
  const check = crawl && (crawl.checks || []).find((c) => c && c.name === 'crawl:page-checks');
  return check && check.details ? check.details : null;
}

async function runCrawl(gatetest, url, maxPages, crawlOptions = {}, jsonMode = false, selection = { requestedBy: null, modules: [], skipped: [] }) {
  const { CRAWL_PAGE_MODULES, DEFAULT_CRAWL_CHECK_PAGES } = require('../src/core/config');
  const { checkPages: requestedCheckPages, ...authConfig } = crawlOptions;
  // Per-page checks (#815): only when the selection has a page-level
  // module does the crawler keep its pages for them, capped by
  // --crawl-check-pages. A bare --crawl keeps nothing (unchanged).
  const pageModules = selection.modules.filter((m) => CRAWL_PAGE_MODULES.includes(m));
  const checkPages = pageModules.length > 0 ? (requestedCheckPages || DEFAULT_CRAWL_CHECK_PAGES) : undefined;
  // Inject crawl URL into config — merged over any .gatetest config so
  // file-based crawl settings (headers, cookie, thresholds) still apply
  gatetest.config.config.modules.liveCrawler = {
    ...(gatetest.config.config.modules.liveCrawler || {}),
    url,
    maxPages,
    timeout: 10000,
    checkExternal: true,
    ...authConfig,
    ...(checkPages ? { checkPages } : {}),
  };

  // --format json: stdout is the one JSON document, so progress goes to
  // stderr instead (same convention as the suite scan's jsonMode, and as
  // --server below).
  const log = jsonMode ? console.error : console.log;
  log(`\n[GateTest] Crawling ${url} (max ${maxPages} pages)...\n`);
  // The crawl always runs; the selection's other crawl-capable modules run
  // after it, against the same target (`links` reads the crawl's result).
  const extraModules = selection.modules.filter((m) => m !== 'liveCrawler');
  let summary;
  if (extraModules.length === 0 && selection.skipped.length === 0) {
    summary = await gatetest.runModule('liveCrawler', { noRepositoryFileSet: true });
  } else {
    if (extraModules.length > 0) await wireCrawlTarget(gatetest, url, authConfig);
    summary = await gatetest.runModules(['liveCrawler', ...extraModules], {
      module: 'liveCrawler',
      noRepositoryFileSet: true,
      deferred: selection.skipped.map((module) => ({
        module,
        reason: `not crawl-capable (${selection.requestedBy} with --crawl)`,
        runsIn: `gatetest ${selection.requestedBy} on the project, without --crawl`,
      })),
    });
  }
  gatetest._lastCrawlSummary = summary;

  const data = crawlDataForRun(gatetest, url, maxPages);
  // The crawl's verdict comes from its own report (#677). Every OTHER module
  // the selection added decides for itself: a blocking finding or a crash
  // fails the run. liveCrawler is excluded so its runner-level status can
  // never override the report.
  const moduleFindings = (summary.findings || []).filter((f) => f.module !== 'liveCrawler' && !f.duplicateOf && f.severity !== 'info');
  const moduleFailed = moduleFindings.some((f) => f.blocking)
    || (summary.failedModules || []).some((f) => f.module !== 'liveCrawler');
  const exitCode = crawlExitCode(data) || (moduleFailed ? 1 : 0);
  if (selection.skipped.length > 0) log(`[GateTest] not crawl-capable, skipped: ${selection.skipped.join(', ')}`);
  // Where the page-level findings came from (#815): "on K of M crawled
  // pages", and how many pages were NOT checked and why — never silent.
  const pageChecks = crawlPageChecks(summary);
  const pagesNote = pageChecks
    ? ` on ${pageChecks.checked} of ${pageChecks.crawled} crawled page${pageChecks.crawled === 1 ? '' : 's'}`
      + (pageChecks.notChecked > 0
        ? `; ${pageChecks.notChecked} page${pageChecks.notChecked === 1 ? '' : 's'} not checked (--crawl-check-pages ${pageChecks.cap}${pageChecks.oversize > 0 ? ', per-page size cap' : ''})`
        : '')
    : '';
  if (extraModules.length > 0) log(`[GateTest] ran against ${url}: ${extraModules.join(', ')} (${moduleFindings.length} finding${moduleFindings.length === 1 ? '' : 's'}${pagesNote})`);

  if (jsonMode) {
    const doc = {
      url: data.baseUrl || url,
      pagesScanned: data.pagesScanned || 0,
      generatedAt: new Date().toISOString(),
      result: crawlResultLabel(data),
      exitCode,
      findings: [
        ...buildCrawlFindings(data),
        // A page-level finding cites the crawled page it was found on
        // (#815) — `file` is that page's URL — and lists every page it was
        // folded from; a finding with no page of its own cites the target.
        ...moduleFindings.map((f) => ({
          type: f.id,
          severity: f.severity,
          message: f.message || null,
          url: typeof f.file === 'string' && /^https?:\/\//i.test(f.file) ? f.file : url,
          ...(Array.isArray(f.pages) ? { pages: f.pages } : {}),
        })),
      ],
      // Where the crawl's time went, per page and in total, and what the SEO indexability checks skipped.
      ...(data.timing ? { timing: data.timing, pageTimings: data.pageTimings || [] } : {}),
      ...(data.indexability ? { indexability: data.indexability } : {}),
      // What the crawl chose not to request: robots.txt Disallow, sensitive auth URLs, and any Crawl-delay applied.
      ...(data.politeness ? { politeness: data.politeness } : {}),
      ...(selection.requestedBy ? { modules: { ran: ['liveCrawler', ...extraModules], notCrawlCapable: selection.skipped } } : {}),
      ...(pageChecks ? { pageChecks: { crawled: pageChecks.crawled, checked: pageChecks.checked, notChecked: pageChecks.notChecked, cap: pageChecks.cap } } : {}),
    };
    // Never process.exit() right after a stdout write — see the matching
    // comment on the --server JSON path above. A piped stdout is
    // asynchronous on POSIX, so a forced exit (even from inside the write's
    // own callback) can race the write and hand the consumer a truncated or
    // empty document; reproduced in CI on Linux against this exact code
    // path, not on Windows. Setting exitCode and returning lets the event
    // loop drain naturally instead.
    process.stdout.write(`${JSON.stringify(doc)}\n`);
    process.exitCode = exitCode;
    return;
  }

  printOwnCrawlReport(gatetest, url);
  process.exit(exitCode);
}

async function runCrawlLoop(gatetest, url, maxPages, authConfig = {}) {
  gatetest.config.config.modules.liveCrawler = {
    ...(gatetest.config.config.modules.liveCrawler || {}),
    url,
    maxPages,
    timeout: 10000,
    checkExternal: true,
    ...authConfig,
  };

  const maxRounds = 20;
  // Convergence guard (complaint C23, src/core/convergence-guard.js): every
  // round's findings — the SAME array `--format json` and the exit code
  // both read (crawlDataForRun + buildCrawlFindings), so this can never
  // disagree with what the human report shows — feed the guard. It decides
  // converged / no-progress / oscillating / max-iterations, so the loop
  // always ends with a stated reason instead of a bare round counter.
  const guard = createConvergenceGuard({ maxIterations: maxRounds });
  let round = 1;

  while (round <= maxRounds) {
    console.log(`\n${'='.repeat(50)}`);
    console.log(`[GateTest] CRAWL LOOP — Round ${round}/${maxRounds}`);
    console.log(`[GateTest] Testing: ${url}`);
    console.log(`${'='.repeat(50)}\n`);

    const summary = await gatetest.runModule('liveCrawler', { noRepositoryFileSet: true });
    gatetest._lastCrawlSummary = summary;
    printOwnCrawlReport(gatetest, url);

    const data = crawlDataForRun(gatetest, url, maxPages);
    const step = guard.step({ findingIds: crawlFindingIds(data) });

    if (step.done) {
      console.log(`\n[GateTest] ${step.message}\n`);
      // `converged` is the only reason that means the site actually came up
      // clean — every other reason is a stated stop, not a pass.
      process.exit(step.reason === CONVERGENCE_REASONS.CONVERGED ? 0 : 1);
    }

    console.log(`\n[GateTest] Issues found. Waiting for fixes...`);
    console.log(`[GateTest] Fix the issues above, then press ENTER to re-test.`);
    console.log(`[GateTest] Or press Ctrl+C to exit.\n`);

    // Wait for user input (or for Claude to signal it's done fixing)
    await new Promise((resolve) => {
      process.stdin.once('data', resolve);
    });

    round++;
  }
}

function showCrawlFeedback(projectRoot) {
  // The writer's own path definition (move 17: this hardcoded the default).
  const feedbackPath = crawlReportPaths(projectRoot, '').latestMdPath;
  if (!fs.existsSync(feedbackPath)) {
    console.log('\nNo crawl feedback found. Run "gatetest --crawl <url>" first.\n');
    process.exit(1);
  }
  console.log('\n' + fs.readFileSync(feedbackPath, 'utf-8'));
}

/**
 * Watch mode — monitors file changes and re-runs GateTest continuously.
 * Uses fs.watch for near-instant feedback during development.
 */
async function runWatchMode(gatetest, args) {
  const watchDirs = ['src', 'lib', 'app', 'pages', 'components', 'website', 'tests', 'test'];
  const projectRoot = gatetest.projectRoot;
  const debounceMs = 500;
  let timer = null;
  let running = false;
  let round = 0;

  const runScan = async () => {
    if (running) return;
    running = true;
    round++;

    console.log(`\n${'='.repeat(50)}`);
    console.log(`[GateTest] WATCH MODE — Scan #${round}`);
    console.log(`[GateTest] ${new Date().toLocaleTimeString()}`);
    console.log(`${'='.repeat(50)}\n`);

    try {
      if (args.module) {
        await runNamedModules(gatetest, args.modules);
      } else {
        await gatetest.runSuite(args.suite || 'quick');
      }
    } catch (err) { // error-ok — watch mode must keep running after a scan error
      console.error(`[GateTest] Error: ${err.message}`);
    }

    running = false;
    console.log(`\n${'-'.repeat(50)}`);
    console.log(`[GateTest] Watching for changes... (Ctrl+C to exit)`);
  };

  // Initial scan
  await runScan();

  // Watch directories. A watcher that cannot be attached is reported, and a
  // session that attached none exits: "Watching for changes..." over zero
  // watchers is the report-success-while-doing-nothing shape (doctrine §1;
  // self-scan 2026-09-13 found the failure erased by an empty catch).
  const unwatchable = [];
  let watching = 0;
  for (const dir of watchDirs) {
    const fullPath = path.join(projectRoot, dir);
    if (!fs.existsSync(fullPath)) continue;

    try {
      fs.watch(fullPath, { recursive: true }, (eventType, filename) => {
        if (!filename) return;
        // Ignore generated files — by path segment, not substring: an edit
        // to `.gatetestignore` SHOULD trigger a rescan, and `.gatetest`
        // matched it (2026-09-05).
        const segments = String(filename).split(/[\\/]/);
        if (segments.includes('.gatetest') || segments.includes('node_modules')) return;
        if (filename.endsWith('.map') || filename.endsWith('.d.ts')) return;

        if (timer) clearTimeout(timer);
        timer = setTimeout(runScan, debounceMs);
      });
      watching += 1;
    } catch (watchErr) {
      // fs.watch may not support recursive on all platforms — say so.
      unwatchable.push(`${dir} (${watchErr.message})`);
      console.error(`[GateTest] Cannot watch ${dir}: ${watchErr.message}`);
    }
  }
  if (watching === 0) {
    console.error(`[GateTest] Watch mode attached no watchers${unwatchable.length ? ` — ${unwatchable.join(', ')}` : ''}. Exiting.`);
    process.exit(1);
  }

  // Keep process alive
  await new Promise(() => {});
}

main().catch(err => {
  console.error(`\n[GateTest] Fatal error: ${err.message}\n`);
  process.exit(1);
});
