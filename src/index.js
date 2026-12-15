/**
 * GateTest - Advanced QA Gate System
 *
 * Nothing ships unless it's pristine.
 * This is the main entry point for the GateTest library.
 */

const path = require('path');
const { GateTestConfig, unknownNameError, DEFAULT_CONFIG } = require('./core/config');
const { GateTestRunner, TestResult, Severity } = require('./core/runner');
const { ModuleRegistry, BUILT_IN_MODULES, moduleLoadFailureError } = require('./core/registry');
const { isHosted } = require('./core/hosted-mode');
const { hasExplicitReportDir } = require('./core/report-paths');
const { ClaudeMdParser } = require('./core/claude-md-parser');
const { ConsoleReporter } = require('./reporters/console-reporter');
const { JsonReporter } = require('./reporters/json-reporter');
const { HtmlReporter } = require('./reporters/html-reporter');
const { SarifReporter } = require('./reporters/sarif-reporter');
const { GitlabReporter } = require('./reporters/gitlab-reporter');
const { JunitReporter } = require('./reporters/junit-reporter');
const { BitbucketReporter } = require('./reporters/bitbucket-reporter');
const { AzureDevOpsReporter } = require('./reporters/azure-devops-reporter');
const { ComplianceReporter } = require('./reporters/compliance-reporter');
const { CraReporter } = require('./reporters/cra-reporter');
const { EaaReporter } = require('./reporters/eaa-reporter');
const { GithubAnnotationsReporter } = require('./reporters/github-annotations-reporter');
const { CiSummaryReporter } = require('./reporters/ci-summary-reporter');
const { GateTestCache } = require('./core/cache');
const {
  HostBridge,
  NotImplemented,
  CANONICAL_COMMIT_STATES,
  registerBridge,
  createBridge,
  listBridges,
} = require('./core/host-bridge');
// Importing github-bridge + gluecron-bridge registers both 'github' and
// 'gluecron' bridges in the HostBridge registry so callers of
// createBridge(host, ...) get a concrete implementation without needing
// to import them manually.
const { GitHubBridge } = require('./core/github-bridge');
const { GluecronBridge } = require('./core/gluecron-bridge');

const { resolveTrust, applyToConfig: applyTrustToConfig } = require('./core/trust-context');

class GateTest {
  constructor(projectRoot, options = {}) {
    this.projectRoot = path.resolve(projectRoot || process.cwd()); // absolute: one root, however it was written
    this.config = new GateTestConfig(this.projectRoot);
    // AUDIT-1 A: suites and `enabled` are read here, before any runner exists,
    // so an untrusted scan withholds committed softening config at the facade too.
    applyTrustToConfig(this.config, resolveTrust(options), DEFAULT_CONFIG);
    this.registry = new ModuleRegistry();
    this.options = options;
  }

  /**
   * Initialize GateTest with all built-in modules.
   */
  init() {
    this.registry.loadBuiltIn();

    // Load custom modules from project. NEVER on a hosted scan: loadCustom
    // require()s the repository's own JavaScript on our box (GT-3.7). What was
    // left unloaded is recorded and reaches the report as `deferred`.
    const customDir = `${this.projectRoot}/.gatetest/modules`;
    // An UNTRUSTED scan (AUDIT-1) never loads them either: repository code would run, or replace a built-in of the same name.
    this.untrustedCustomModules = resolveTrust(this.options).untrusted ? this.registry.listCustom(customDir) : [];
    if (isHosted(this.options)) {
      this.skippedCustomModules = this.registry.listCustom(customDir);
    } else if (this.untrustedCustomModules.length > 0) {
      // not loaded; counted and named in summary.trust by the runner
    } else {
      this.registry.loadCustom(customDir);
    }

    return this;
  }

  /**
   * Run a specific suite of tests.
   *
   * Special case: suiteName === 'smart' invokes the diff-aware module
   * selector which analyses changed files and picks the most relevant
   * 15-25 modules automatically. Falls back to 'quick' when no diff
   * is detected (e.g. running on a clean checkout).
   */
  async runSuite(suiteName = 'standard', opts = {}) {
    let modules;
    if (suiteName === 'smart') {
      const { computeSmartSuite } = require('./core/smart-suite-selector');
      const { getSmartSuiteBoosts } = require('./core/persistent-memory');
      const memoryBoosts = getSmartSuiteBoosts(this.projectRoot);
      const smart = computeSmartSuite({
        projectRoot: this.projectRoot,
        files:       opts.changedFiles || undefined,
        base:        opts.diffBase     || undefined,
        max:         opts.maxModules   || undefined,
        memoryBoosts,
        hosted:      isHosted(this.options),
      });
      if (smart.modules) {
        modules = smart.modules;
        this.emit && this.emit('smart:selected', {
          changedFiles:    smart.changedFiles,
          selectionReason: smart.selectionReason,
          scores:          smart.scores,
        });
      } else {
        // No diff detected — fall back to quick suite
        modules = this.config.getSuite('quick');
        this.emit && this.emit('smart:fallback', { reason: smart.selectionReason });
      }
    } else {
      modules = this.config.getSuite(suiteName);
    }

    let skippedByFlag = [];
    // The hosted run passes its own ordering (src/core/hosted-priority.js); the CLI never does.
    if (typeof opts.orderModules === 'function') modules = opts.orderModules(modules);
    if (opts.skipModules && opts.skipModules.length > 0) {
      const skip = new Set(opts.skipModules);
      skippedByFlag = modules.filter((m) => skip.has(m));
      modules = modules.filter((m) => !skip.has(m));
    }
    // What this suite deliberately does NOT run travels with the result, so
    // no consumer (CLI, MCP, website, JSON report) can present a deferred
    // suite as if it were exhaustive. Forbidden #16 — never silently fail.
    // `suite` also feeds the root-cause replay command (move 12) — the exact
    // local command that reproduces this run.
    // `.gatetest.json` modules.<name>.enabled: false — the owner turned the
    // module off. It is not run, and it is reported as not checked (with the
    // reason) rather than silently missing. An explicit --module still runs it.
    const disabled = modules.filter((m) => (this.config.getModuleConfig(m) || {}).enabled === false);
    if (disabled.length > 0) modules = modules.filter((m) => !disabled.includes(m));
    const deferred = [
      ...this.config.getSuiteDeferrals(suiteName),
      // A module the operator excluded on the command line was not expected to run: listed, never a licence cut.
      ...skippedByFlag.map((m) => ({ module: m, reason: 'excluded with --skip-module', runsIn: 'a run without --skip-module' })),
      ...disabled.map((m) => ({ module: m, reason: `disabled in .gatetest.json (modules.${m}.enabled: false)`, runsIn: 'nowhere until re-enabled' })),
    ];
    return this._run(modules, { deferred, suite: suiteName, cacheOpts: opts });
  }

  /**
   * Run a specific module by name.
   */
  async runModule(moduleName, opts = {}) {
    // Unregistered used to become a [SKIP] under GATE: PASSED with 0 checks.
    if (!this.registry.get(moduleName)) {
      const reason = this.registry.loadFailure(moduleName);
      if (reason) throw moduleLoadFailureError(moduleName, reason);
      throw unknownNameError('module', moduleName, this.registry.list());
    }
    return this._run([moduleName], { module: moduleName, noRepositoryFileSet: opts.noRepositoryFileSet === true });
  }

  /**
   * Run an explicit module list under one summary (`gatetest --crawl` with a
   * selection, #802). `deferred` is the same {module, reason, runsIn} shape
   * `summary.deferred` carries for suites, so what a caller deliberately did
   * not run reaches every consumer the way a suite's deferrals do.
   */
  async runModules(moduleNames, opts = {}) {
    return this._run(moduleNames, {
      deferred: opts.deferred || [],
      suite: opts.suite || null,
      module: opts.module || null,
      requested: opts.requested || null,
      noRepositoryFileSet: opts.noRepositoryFileSet === true,
    });
  }

  /**
   * Run all registered modules.
   */
  async runAll() {
    const modules = this.registry.list();
    return this._run(modules);
  }

  /**
   * Validate the CLAUDE.md file.
   */
  validateClaudeMd() {
    const parser = new ClaudeMdParser(this.projectRoot);
    return parser.validate();
  }

  /**
   * Parse the CLAUDE.md file and return structured data.
   */
  parseClaudeMd() {
    const parser = new ClaudeMdParser(this.projectRoot);
    return parser.parse();
  }

  /** `deferred` entries for custom modules a hosted scan refused to load (never silent). */
  _hostedCustomDeferrals() {
    return (this.skippedCustomModules || []).map((file) => ({
      module: file.replace(/\.js$/, ''),
      reason: 'custom module in .gatetest/modules — hosted scans never load JavaScript from the scanned repository',
      runsIn: 'the CLI or the GitHub Action, in your own environment',
    }));
  }

  /** Cut the run in flight short (SIGTERM / SIGINT): the report is still written, the rest is not checked. */
  interrupt(signal) {
    this._interruptedBy = this._interruptedBy || signal || 'SIGTERM';
    if (this._runner) this._runner.interrupt(this._interruptedBy);
  }

  /** The signal that interrupted this run, or null. */
  interruptedBy() { return this._interruptedBy || null; }

  /** Instant re-check (GT-C.33): opt-in via options.verdictCache or GATETEST_VERDICT_CACHE=1; never on hosted runs. */
  _verdictCacheKey(moduleNames, runOpts) {
    // off-by-default: 2026-12-10 a cached verdict skips the scan and its reports, so serving one is an explicit per-run choice (--verdict-cache / GATETEST_VERDICT_CACHE=1)
    const on = this.options.verdictCache === true || process.env.GATETEST_VERDICT_CACHE === '1';
    if (!on || isHosted(this.options) || !runOpts.suite) return null;
    const vc = require('./core/verdict-cache');
    const { DEFAULT_LEDGER_PATH } = require('./core/rule-standing');
    const o = runOpts.cacheOpts || {};
    return vc.buildKey({
      projectRoot: this.projectRoot, engineVersion: require('../package.json').version, suite: runOpts.suite,
      // off-by-default: 2026-12-10 owner escape hatch (admin-override.js); only keyed here so an admin run never shares a cached verdict
      config: { config: this.config.config, modules: moduleNames, admin: process.env.GATETEST_ADMIN === '1', opts: { changedFiles: o.changedFiles, diffBase: o.diffBase, maxModules: o.maxModules, skip: o.skipModules } },
      ledgerPath: DEFAULT_LEDGER_PATH,
    });
  }

  async _run(moduleNames, runOpts = {}) {
    const cacheKey = this._verdictCacheKey(moduleNames, runOpts);
    const version = require('../package.json').version;
    if (cacheKey) {
      const hit = require('./core/verdict-cache').lookup(this.projectRoot, cacheKey, version);
      if (hit) {
        if (!this.options.silent) process.stderr.write(`GateTest: cached result for an unchanged tree (originally scanned ${hit.cached.originalScanAt}); change a file or unset GATETEST_VERDICT_CACHE to re-scan.\n`);
        if (hit.gateStatus === 'BLOCKED' && this.config.get('gate.blockOnFailure')) process.exitCode = 1;
        return hit;
      }
    }
    const summary = await this._runUncached(moduleNames, runOpts);
    if (cacheKey && !this._interruptedBy) require('./core/verdict-cache').store(this.projectRoot, cacheKey, version, summary);
    return summary;
  }

  async _runUncached(moduleNames, runOpts = {}) {
    const runner = new GateTestRunner(this.config, {
      ...this.options,
      deferredModules: [...(runOpts.deferred || []), ...this._hostedCustomDeferrals()],
      customModulesNotLoaded: this.untrustedCustomModules || [],
      // Carried through to the root-cause block's local replay command
      // (move 12) — never re-derived, since this is the exact invocation
      // that actually ran.
      suite: runOpts.suite || null,
      moduleName: runOpts.module || null,
      requestedModules: runOpts.requested || null,
      // A crawl scans a URL, not the repository: the summary does not count the working directory's ignored files.
      ...(runOpts.noRepositoryFileSet ? { noRepositoryFileSet: true } : {}),
    });

    this._runner = runner;
    if (this._interruptedBy) runner.interrupt(this._interruptedBy);

    // Register modules
    // Only the modules this run names are required (GT-F.106): the rest stay
    // unloaded. A name the registry cannot load is simply not registered, as
    // before, and the runner reports it as not run.
    for (const name of moduleNames || this.registry.list()) {
      const mod = this.registry.get(name);
      if (mod) runner.register(name, mod);
      else if (this.registry.loadFailure(name)) runner.registerLoadFailure(name, this.registry.loadFailure(name));
    }

    // Attach reporters — skip ConsoleReporter in silent mode (e.g. MCP server).
    // --no-artifacts / GATETEST_NO_ARTIFACTS=1 (complaint C22) suppresses
    // every on-disk reporter: the console summary and --format json's stdout
    // document are built from the in-memory summary either way, so nothing
    // else depends on these having run.
    if (!this.options.silent) new ConsoleReporter(runner, { showAll: this.options.showAll, timings: this.options.timings });
    const noArtifacts = Boolean(this.config.get('reporting.noArtifacts')) || (this.options.hosted === true && !hasExplicitReportDir(this.options));
    if (!noArtifacts) {
      new JsonReporter(runner, this.config);
      new HtmlReporter(runner, this.config);
    }
    if (this.options.sarif && !noArtifacts) new SarifReporter(runner, this.config);
    if (this.options.gitlab && !noArtifacts) new GitlabReporter(runner, this.config);
    if (this.options.junit && !noArtifacts) new JunitReporter(runner, this.config);
    if (this.options.bitbucket && !noArtifacts) new BitbucketReporter(runner, this.config);
    if (this.options.azureDevops && !noArtifacts) new AzureDevOpsReporter(runner, this.config);
    if (this.options.compliance && !noArtifacts) new ComplianceReporter(runner, this.config);
    if (this.options.cra && !noArtifacts) new CraReporter(runner, this.config);
    if (this.options.eaa && !noArtifacts) new EaaReporter(runner, this.config);
    // Inline PR annotations — auto-on when running inside GitHub Actions
    // (the GITHUB_ACTIONS env var is set by every Actions runner). Customers
    // get red squiggles on the PR diff with zero configuration. Can be
    // forced on via options.githubAnnotations for non-Actions hosts that
    // also consume workflow commands.
    //
    // Both write raw `::group::`/`::notice::`/`::error ...::` workflow
    // commands straight to process.stdout.write — never gated on `silent`
    // before this fix, unlike ConsoleReporter above. A caller running under
    // GITHUB_ACTIONS=true with silent:true (bin/gatetest.js's --format json
    // for --suite/--module/--crawl, or any embedder — MCP server, website —
    // that wants a quiet run) got these annotation lines interleaved with
    // its own output: `gatetest --crawl --format json` under Actions CI
    // printed `::notice ...` INSIDE what was supposed to be one JSON
    // document on stdout, breaking JSON.parse for every consumer (issue
    // #677). `silent` already means "no reporter output on stdout" for
    // ConsoleReporter; these two are stdout reporters too and now honour
    // the same contract.
    if (!this.options.silent && (this.options.githubAnnotations || process.env.GITHUB_ACTIONS === 'true')) {
      new GithubAnnotationsReporter(runner);
      // Same gating — CiSummaryReporter emits a collapsible timing table
      // and a top-line ::notice:: summary so the PR shows the verdict
      // without expanding the run log.
      new CiSummaryReporter(runner);
    }

    // onProgress hook — lets a caller (e.g. SSE-streaming route) observe
    // module-level events as they happen. Pass a function `(event, payload)`
    // and we forward suite:start, module:start, module:end, module:skip,
    // and suite:end from the runner's EventEmitter. Failures inside the
    // hook are swallowed so they can never crash the scan.
    if (typeof this.options.onProgress === 'function') {
      const hook = this.options.onProgress;
      const safe = (event, payload) => {
        try { hook(event, payload); } catch { /* error-ok — a throwing progress hook is the caller's bug and must never crash the scan */ }
      };
      runner.on('suite:start', (p) => safe('suite:start', p));
      runner.on('suite:end', (p) => safe('suite:end', p));
      runner.on('module:start', (p) => safe('module:start', p));
      runner.on('module:end', (p) => safe('module:end', p));
      runner.on('module:skip', (p) => safe('module:skip', p));
    }

    // Run and return summary
    const summary = await runner.run(moduleNames);

    // Exit with non-zero if gate is blocked
    if (summary.gateStatus === 'BLOCKED' && this.config.get('gate.blockOnFailure')) {
      process.exitCode = 1;
    }

    return summary;
  }
}

/**
 * Static lazy loaders for internal core helpers consumed by official host
 * integrations (such as the editor extension) when running against the
 * compiled `dist/index.js` bundle where `src/core/` is absent.
 */
const INTERNAL_CORE_LOADERS = Object.freeze({
  'engine-models.js': () => require('./core/engine-models.js'),
  'budget-tracker.js': () => require('./core/budget-tracker.js'),
  'cli-fix-orchestrator.js': () => require('./core/cli-fix-orchestrator.js'),
  'scan-telemetry.js': () => require('./core/scan-telemetry.js'),
  'telemetry-notice.js': () => require('./core/telemetry-notice.js'),
  'telemetry-uploader.js': () => require('./core/telemetry-uploader.js'),
  'ai-gateway.js': () => require('./core/ai-gateway.js'),
  'diff-base.js': () => require('./core/diff-base.js'),
  'src/core/diff-base.js': () => require('./core/diff-base.js'),
  'src/modules/fake-fix-detector.js': () => require('./modules/fake-fix-detector.js'),
});

function loadInternalModule(rel) {
  const key = typeof rel === 'string' ? rel.trim() : '';
  const loader = INTERNAL_CORE_LOADERS[key];
  return typeof loader === 'function' ? loader() : null;
}

module.exports = {
  GateTest,
  GateTestConfig,
  GateTestRunner,
  TestResult,
  Severity,
  ModuleRegistry,
  BUILT_IN_MODULES,
  loadInternalModule,
  ClaudeMdParser,
  GateTestCache,
  ConsoleReporter,
  JsonReporter,
  HtmlReporter,
  SarifReporter,
  GitlabReporter,
  JunitReporter,
  BitbucketReporter,
  AzureDevOpsReporter,
  GithubAnnotationsReporter,
  CiSummaryReporter,
  // Host abstraction — Gluecron-first (CLAUDE.md → STRATEGIC DIRECTION).
  HostBridge,
  GitHubBridge,
  GluecronBridge,
  NotImplemented,
  CANONICAL_COMMIT_STATES,
  registerBridge,
  createBridge,
  listBridges,
};
