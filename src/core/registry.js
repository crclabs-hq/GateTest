/**
 * GateTest Module Registry - Discovers and loads all test modules.
 */

const path = require('path');
const fs = require('fs');

// The generator rebuilds this file by loading the registry, so a missing manifest
// must not stop the registry loading (GT-F.151); descriptions are then empty.
let MANIFEST = {};
try {
  MANIFEST = require('./module-manifest');
} catch (err) { // error-ok — only a missing manifest is tolerated; anything else is a real defect
  if (!(err && err.code === 'MODULE_NOT_FOUND' && /^Cannot find module '\.\/module-manifest'/.test(String(err.message)))) throw err;
}

const BUILT_IN_MODULES = {
  syntax: '../modules/syntax.js',
  lint: '../modules/lint.js',
  secrets: '../modules/secrets.js',
  codeQuality: '../modules/code-quality.js',
  unitTests: '../modules/unit-tests.js',
  integrationTests: '../modules/integration-tests.js',
  e2e: '../modules/e2e.js',
  visual: '../modules/visual.js',
  accessibility: '../modules/accessibility.js',
  performance: '../modules/performance.js',
  security: '../modules/security.js',
  seo: '../modules/seo.js',
  links: '../modules/links.js',
  compatibility: '../modules/compatibility.js',
  dataIntegrity: '../modules/data-integrity.js',
  documentation: '../modules/documentation.js',
  liveCrawler: '../modules/live-crawler.js',
  explorer: '../modules/explorer.js',
  chaos: '../modules/chaos.js',
  runtimeErrors: '../modules/runtime-errors.js',
  visualRegression: '../modules/visual-regression.js',
  interactiveElements: '../modules/interactive-elements.js',
  apiHealth: '../modules/api-health.js',
  performanceBudget: '../modules/performance-budget.js',
  mobileRendering: '../modules/mobile-rendering.js',
  formTesting: '../modules/form-testing.js',
  consoleErrors: '../modules/console-errors.js',
  designSystemCompliance: '../modules/design-system-compliance.js',
  crossBrowser: '../modules/cross-browser.js',
  mutation: '../modules/mutation.js',
  aiReview: '../modules/ai-review.js',
  fakeFixDetector: '../modules/fake-fix-detector.js',
  memory: '../modules/memory.js',
  agentic: '../modules/agentic.js',
  python: '../modules/python.js',
  go: '../modules/go-lang.js',
  rust: '../modules/rust-lang.js',
  java: '../modules/java.js',
  ruby: '../modules/ruby.js',
  php: '../modules/php.js',
  csharp: '../modules/csharp.js',
  kotlin: '../modules/kotlin.js',
  swift: '../modules/swift.js',
  dependencies: '../modules/dependencies.js',
  cveFeed: '../modules/cve-feed.js',
  sbom: '../modules/sbom.js',
  dockerfile: '../modules/dockerfile.js',
  ciSecurity: '../modules/ci-security.js',
  shell: '../modules/shell.js',
  sqlMigrations: '../modules/sql-migrations.js',
  terraform: '../modules/terraform.js',
  kubernetes: '../modules/kubernetes.js',
  promptSafety: '../modules/prompt-safety.js',
  aiGuardrails: '../modules/ai-guardrails.js',
  deadCode: '../modules/dead-code.js',
  secretRotation: '../modules/secret-rotation.js',
  webHeaders: '../modules/web-headers.js',
  estate: '../modules/estate.js',
  forensicStub: '../modules/forensic-stub.js',
  noSlop: '../modules/no-slop.js',
  typescriptStrictness: '../modules/typescript-strictness.js',
  undefinedRef: '../modules/undefined-ref.js',
  flakyTests: '../modules/flaky-tests.js',
  errorSwallow: '../modules/error-swallow.js',
  nPlusOne: '../modules/n-plus-one.js',
  retryHygiene: '../modules/retry-hygiene.js',
  raceCondition: '../modules/race-condition.js',
  resourceLeak: '../modules/resource-leak.js',
  ssrf: '../modules/ssrf.js',
  hardcodedUrl: '../modules/hardcoded-url.js',
  envVars: '../modules/env-vars.js',
  asyncIteration: '../modules/async-iteration.js',
  homoglyph: '../modules/homoglyph.js',
  openapiDrift: '../modules/openapi-drift.js',
  prSize: '../modules/pr-size.js',
  prQuality: '../modules/pr-quality.js',
  wpExposedFiles: '../modules/wp-exposed-files.js',
  wpVersionLeak: '../modules/wp-version-leak.js',
  wpXmlrpcExposed: '../modules/wp-xmlrpc-exposed.js',
  wpPluginCveCheck: '../modules/wp-plugin-cve-check.js',
  wpMalwarePatterns: '../modules/wp-malware-patterns.js',
  wpUserEnumerate: '../modules/wp-user-enumerate.js',
  wpAdminProtection: '../modules/wp-admin-protection.js',
  wpPhpVersionEol: '../modules/wp-php-version-eol.js',
  wpThemeAbandonment: '../modules/wp-theme-abandonment.js',
  wpBackupValidation: '../modules/wp-backup-validation.js',
  redos: '../modules/redos.js',
  cronExpression: '../modules/cron-expression.js',
  datetimeBug: '../modules/datetime-bug.js',
  importCycle: '../modules/import-cycle.js',
  spineHealth: '../modules/spine-health.js',
  moneyFloat: '../modules/money-float.js',
  logPii: '../modules/log-pii.js',
  featureFlag: '../modules/feature-flag.js',
  tlsSecurity: '../modules/tls-security.js',
  cookieSecurity: '../modules/cookie-security.js',
  crossFileTaint: '../modules/cross-file-taint.js',
  // P0 — deploy & CI integrity
  deployScriptValidator: '../modules/deploy-script-validator.js',
  serviceConsistency: '../modules/service-consistency.js',
  nativeBundlerGuard: '../modules/native-bundler-guard.js',
  ciParamValidator: '../modules/ci-param-validator.js',
  // P1 — security & correctness
  authBypass: '../modules/auth-bypass.js',
  // P2 — code quality (AI-specific)
  aiHallucination: '../modules/ai-hallucination.js',
  claudeCompliance: '../modules/claude-compliance.js',
  // Dormant live probes — reserved for a future, separate penetration-testing
  // product (Craig 2026-10-01: not sold today; there is no Pen Test tier).
  // Registered so they're discoverable + testable, NOT in any suite. They refuse to send a payload unless the
  // authorization-gate grants — see src/core/authorization-gate.js.
  // Will ship customer-facing once the legal layer (lawyer-drafted ToS +
  // RoE template + cyber insurance + DNS-TXT verification) is built.
  liveSqlInjection: '../modules/live-sql-injection.js',
  liveXss: '../modules/live-xss.js',
  livePathTraversal: '../modules/live-path-traversal.js',
  liveAuthBypass: '../modules/live-auth-bypass.js',
  liveIdor: '../modules/live-idor.js',
  monorepoConstraints: '../modules/monorepo-constraints.js',
  zodSchemaPresence: '../modules/zod-schema.js',
  bundleSize: '../modules/bundle-size.js',
  duplicateCode: '../modules/duplicate-code.js',
  // P2/P3 — contract drift
  trpcContract: '../modules/trpc-contract.js',
  webhookPayload: '../modules/webhook-payload.js',
  // AI intelligence layer
  intentVerification: '../modules/intent-verification.js',
  regressionPredictor: '../modules/regression-predictor.js',
  architectureDrift: '../modules/architecture-drift.js',
  deployReadiness: '../modules/deploy-readiness.js',
  // Runtime contract & cache layer
  deployContract: '../modules/deploy-contract.js',
  cacheHeaders: '../modules/cache-headers.js',
  // Infrastructure truth oracles
  bashSafety: '../modules/bash-safety.js',
  envIntegrity: '../modules/env-integrity.js',
  systemd: '../modules/systemd.js',
  rollbackHonesty: '../modules/rollback-honesty.js',
};

/** "ErrorClass: message" with absolute paths cut to their last segment and no stack. */
function describeLoadError(err) {
  const name = (err && err.name) || 'Error';
  const raw = String((err && err.message) || err || 'unknown error').split('\n')[0];
  const message = raw.replace(/(?:[A-Za-z]:)?[\\/](?:[^\s'"\\/:]+[\\/])+([^\s'"\\/:]+)/g, '$1');
  return `${name}: ${message}`;
}

/**
 * The reason a module file did not load, in the one wording every surface
 * prints: "could not load: pngjs" for a missing package, "could not load:
 * TypeError: msg" for anything else (Doctrine 1 and 6). A relative or absolute
 * path in a MODULE_NOT_FOUND message is a file, not a package, so it keeps the
 * full description.
 */
function loadFailureReason(err) {
  const raw = String((err && err.message) || '');
  const m = err && err.code === 'MODULE_NOT_FOUND' ? /Cannot find module '([^']+)'/.exec(raw) : null;
  if (m && !/^[./\\]/.test(m[1]) && !/^[A-Za-z]:/.test(m[1])) return `could not load: ${m[1]}`;
  return `could not load: ${describeLoadError(err)}`;
}

const MODULE_LOAD_FAILED = 'GATETEST_MODULE_LOAD_FAILED';

/** The usage error for a registered module whose file threw on load: NOT CHECKED, never "unknown module". */
function moduleLoadFailureError(name, reason) {
  const err = new Error(`Module "${name}" is registered but failed to load, so it was NOT CHECKED: ${reason}`);
  err.code = MODULE_LOAD_FAILED;
  return err;
}

class ModuleRegistry {
  constructor() {
    // paths: built-in name -> file, in registration order; nothing is required
    // until get(). modules: name -> loaded instance (custom modules, anything
    // set by a caller, and built-ins once used). An instance in `modules`
    // always wins over the path, so a custom module reusing a built-in name
    // replaces it as it did when every module loaded up front.
    this.paths = new Map();
    this.modules = new Map();
    this.failed = new Set();
    // name -> reason ("TypeError: msg", no stack, no absolute paths) for every
    // module whose file could not be loaded. The engine hands these to the run
    // so the module is reported NOT CHECKED, not only warned about.
    this.loadFailures = new Map();
  }

  /** Why `name` could not be loaded, or undefined (Doctrine 1 and 6). */
  loadFailure(name) {
    return this.loadFailures.get(name);
  }

  /**
   * Register every built-in module WITHOUT requiring its file (GT-F.106: the
   * eager load of ~120 files was about half of a short CLI call). A module's
   * code loads on its first get(); descriptions come from module-manifest.js,
   * generated by scripts/generate-module-manifest.js.
   */
  loadBuiltIn() {
    for (const [name, relativePath] of Object.entries(BUILT_IN_MODULES)) {
      const modulePath = path.resolve(__dirname, relativePath);
      if (fs.existsSync(modulePath)) this.paths.set(name, modulePath);
    }
    return this;
  }

  /** Instance for `name`, requiring its file the first time. Undefined when unknown or unloadable (warned once). */
  get(name) {
    if (this.modules.has(name)) return this.modules.get(name);
    const modulePath = this.paths.get(name);
    if (!modulePath || this.failed.has(name)) return undefined;
    try {
      // turbopackIgnore: see the note in loadCustom; this resolves one of the
      // BUILT_IN_MODULES files at Node runtime only.
      const ModuleClass = require(/* turbopackIgnore: true */ modulePath);
      const instance = new ModuleClass();
      this.modules.set(name, instance);
      return instance;
    } catch (err) { // error-ok — failed module load is non-fatal; the run reports the module as not registered
      this.failed.add(name);
      this.loadFailures.set(name, loadFailureReason(err));
      console.warn(`[GateTest] Warning: Could not load module "${name}": ${err.message}`);
      return undefined;
    }
  }

  /** Of `names`, the registered modules whose file would not load (loads each one, as the run is about to). */
  unloadableAmong(names) {
    return names.filter((n) => this.paths.has(n) && !this.get(n) && this.loadFailures.has(n));
  }

  /** One-line description without loading the module: a loaded instance wins, else the generated manifest. */
  describe(name) {
    if (this.modules.has(name)) return this.modules.get(name).description || '';
    return MANIFEST[name] || '';
  }

  loadCustom(modulesDir) {
    if (!fs.existsSync(modulesDir)) return this;

    const files = fs.readdirSync(modulesDir).filter(f => f.endsWith('.js'));
    for (const file of files) {
      try {
        // turbopackIgnore — same reasoning as loadBuiltIn above; this require
        // resolves dynamically at runtime.
        const ModuleClass = require(/* turbopackIgnore: true */ path.join(modulesDir, file));
        const name = path.basename(file, '.js');
        this.modules.set(name, new ModuleClass());
      } catch (err) { // error-ok — failed custom module load is non-fatal; suite runs without it
        this.loadFailures.set(path.basename(file, '.js'), loadFailureReason(err));
        console.warn(`[GateTest] Warning: Could not load custom module "${file}": ${err.message}`);
      }
    }
    return this;
  }

  /**
   * The custom-module files `loadCustom` WOULD load, without loading them.
   * Hosted scans use this: a `.gatetest/modules/*.js` file in a customer's
   * repository is code, and `require()` runs it.
   */
  listCustom(modulesDir) {
    try {
      return fs.readdirSync(modulesDir).filter((f) => f.endsWith('.js')).sort();
    } catch { return []; } // error-ok — no custom modules directory: nothing to list
  }

  /** Every module, loaded (the old eager shape; the engine loads only what a run names). */
  getAll() {
    const all = new Map();
    for (const name of this.list()) {
      const mod = this.get(name);
      if (mod) all.set(name, mod);
    }
    return all;
  }

  list() {
    return Array.from(new Set([...this.paths.keys(), ...this.modules.keys()]));
  }
}

module.exports = { ModuleRegistry, BUILT_IN_MODULES, moduleLoadFailureError, MODULE_LOAD_FAILED, loadFailureReason };
