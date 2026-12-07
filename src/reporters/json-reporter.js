/**
 * JSON Reporter - Produces machine-readable reports for CI/CD integration.
 */

const fs = require('fs');
const path = require('path');
// Tool version, grouped with the run's timestamp and gateStatus. It read
// '1.0.0' regardless of what actually ran. Nothing consumes this field
// (consumers read gateStatus/timestamp) and no schema version is documented,
// so deriving it makes it meaningful rather than decorative.
const PKG_VERSION = require('../../package.json').version;
const { buildProvenance, signatureFor, packClaimDigests, REPORT_CLAIM_FIELDS } = require('../core/report-provenance');
const { writableReportDir, REPORT_FILE_NAMES } = require('../core/report-paths');
const { REPORT_SCHEMA_VERSION, REPORT_DEPRECATED } = require('../core/report-schema');

class JsonReporter {
  constructor(runner, config) {
    this.runner = runner;
    this.config = config;
    this._attach();
  }

  _attach() {
    this.runner.on('suite:end', (summary) => this._onSuiteEnd(summary));
  }

  _onSuiteEnd(summary) {
    const absDir = writableReportDir(this.config);
    if (!absDir) return;

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = `gatetest-report-${timestamp}.json`;
    const filepath = path.join(absDir, filename);

    const report = {
      // Report shape version (issue #803, docs/api/report-schema.md) — the one
      // field a consumer checks before trusting the rest of this file.
      schemaVersion: REPORT_SCHEMA_VERSION,
      gatetest: {
        version: PKG_VERSION,
        timestamp: summary.timestamp,
        gateStatus: summary.gateStatus,
      },
      summary: {
        duration: summary.duration,
        modules: summary.modules,
        checks: summary.checks,
        // The duplicate fold (src/core/confidence.js foldBlockingChecks):
        // each entry names the primary and the reports folded into it.
        blockingFolds: Array.isArray(summary.blockingFolds) ? summary.blockingFolds : [],
        // The Fifty, move 14: whether `gate.modelVerdictsBlock` was on for
        // this run — a consumer reading `checks.blockingErrorsModelJudged: 0`
        // needs this to tell "no model findings qualified" from "the policy
        // held them back".
        modelVerdictsBlock: summary.modelVerdictsBlock === true,
        // True when no source file was found under the root: every module
        // passed by default. A consumer reading `gateStatus: PASSED` must be
        // able to tell an inspected repo from an empty directory.
        nothingChecked: summary.nothingChecked === true,
        // Move 4 (time-to-verdict contract) — deferred always carries both
        // SUITE_DEFERRALS and --budget cuts (runner.js `_buildSummary`), so
        // this is the one field the PR-comment script needs to disclose
        // either kind honestly (Forbidden #16 — never a fake pass).
        deferred: Array.isArray(summary.deferred) ? summary.deferred : [],
        budgetLimited: summary.budgetLimited === true,
        // Which modules the --budget never started, as data — null when no
        // budget was set (runner.js `_buildSummary`; `gateStatus` is then
        // PARTIAL or NOT_CHECKED, never PASSED).
        budget: summary.budget || null,
        // A signal (SIGTERM / SIGINT) cut this run short: { signal, running, notStarted }, or null.
        interrupted: summary.interrupted || null,
        // `.gatetest.json` keys this scan ignored; always an array.
        config: { ignoredKeys: (summary.configCheck && summary.configCheck.keys) || [] },
        // Root cause on every red run (move 12) — why, which commit
        // introduced the first blocking finding (or an honest "not
        // checked"/"unknown"), and the exact replay command. Null on a
        // PASSED run and never fabricated.
        rootCause: summary.rootCause || null,
        // ADR-021 Stage 1: what rule standing did to this run's findings.
        standing: summary.standing || null,
        ...(summary.aiReferee ? { aiReferee: summary.aiReferee } : {}),
        // Onboarding mode (move 15): `enforcing: false` is the one field a
        // consumer must check before trusting `gateStatus: PASSED` as "no
        // blocking findings" — under an active --report-only(-until) window
        // the gate is advisory, and this says so instead of letting a green
        // status read as identical to a real pass (Forbidden #16). Null
        // `reportOnlyUntil` means neither the flag nor the config key was set.
        enforcing: summary.reportOnly !== true,
        reportOnlyUntil: summary.reportOnlyUntil || null,
        flake: summary.flake || null,
        // Ignore lines that suppress nothing (always an array) — see runner.js.
        ignoreWarnings: Array.isArray(summary.ignoreWarnings) ? summary.ignoreWarnings : [],
        ignoreNotJudged: Array.isArray(summary.ignoreNotJudged) ? summary.ignoreNotJudged : [],
        ignoreFile: summary.ignoreFile || null,
        // GT-F.93: whether the repository's committed softening was believed
        // (`mode`), how much was applied or not applied (`counts`, `total`)
        // and the sentence to print (`disclosure`). Never omitted.
        trust: summary.trust || null,
        // Files the size ceiling kept out of the scan (always an array) and
        // the ceiling that applied — see src/core/scan-limits.js.
        notChecked: Array.isArray(summary.notChecked) ? summary.notChecked : [],
        // Modules that could not look here ({ module, reason }); always an array.
        skippedNotChecked: Array.isArray(summary.skippedNotChecked) ? summary.skippedNotChecked : [],
        fileSizeLimit: summary.fileSizeLimit || null,
      },
      results: summary.results,
      failures: summary.failedModules,
      // Ranked, cross-module-deduped view (src/core/finding-registry.js).
      // Counts in `summary.checks` are the gate's truth; this is what to
      // SHOW — consumers should render `findings` and mention
      // `findingSummary.duplicatesCollapsed` / `.hiddenLowConfidence`.
      findings: Array.isArray(summary.findings) ? summary.findings : [],
      findingSummary: summary.findingSummary || null,
      // Accepted-risk overrides that applied this run (move 3,
      // docs/LAUNCH_BOARD.md) — never merged into `findings`/`summary.checks`:
      // an override is reported, not hidden (Forbidden #16), and a reviewer
      // reading this file must be able to see it without cross-referencing
      // every finding's `overriddenBy`.
      overrides: Array.isArray(summary.overrides) ? summary.overrides : [],
      // Flaky tests measured by the ledger that FAILED this run (launch move
      // 6, src/core/flaky-ledger.js): each carries its state — quarantined
      // (its failure is a warning), expired (blocking again), off / unaccounted
      // (blocking, listed for information). Always an array: a run with none
      // says "none", it does not omit the key (Forbidden #16). The flake rate
      // is `summary.flake`, `measured: false` with a reason when nothing could
      // be recorded — never a made-up 0%.
      flaky: Array.isArray(summary.flaky) ? summary.flaky : [],
      // Fields scheduled for removal (src/core/report-schema.js). Always an
      // array; a field is removed only one minor after it is listed here.
      deprecated: REPORT_DEPRECATED,
    };
    // Provenance + signature (move 21): which engine, which modules ran,
    // what was skipped, deferred or suppressed, and a digest of the
    // findings — signed with GATETEST_REPORT_SIGNING_KEY when set, and
    // explicitly unsigned otherwise. `gatetest verify-report <file>` checks
    // both the signature and that the findings match the digest.
    const provenance = buildProvenance(summary, { projectRoot: this.config.projectRoot });
    provenance.artifacts = { ...(provenance.artifacts || {}), reportClaims: packClaimDigests(report, REPORT_CLAIM_FIELDS) };
    report.provenance = provenance;
    report.signature = signatureFor(report.provenance);

    fs.writeFileSync(filepath, JSON.stringify(report, null, 2));

    // Also write a "latest" symlink / copy
    const latestPath = path.join(absDir, REPORT_FILE_NAMES.latestJson);
    fs.writeFileSync(latestPath, JSON.stringify(report, null, 2));
  }
}

module.exports = { JsonReporter };
