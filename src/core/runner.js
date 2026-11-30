/**
 * GateTest Runner - Orchestrates test module execution.
 * Enforces zero-tolerance: any single error blocks the entire pipeline.
 * Supports severity levels: error (blocks), warning (reports), info (informational).
 */

const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const { ParseIndex } = require('./parse-index');
const { repoRelative, toPosix } = require('./repo-path');
const { historyGate } = require('./git-history');
const { NO_MODULE_RAN } = require('./history-checks');
const { countFixable } = require('./fixable');
const { normalizeSeverity } = require('./config-keys');

// AI Fix Engine — injected after all modules run, before the autoFix pass.
// Adds autoFix closures to any check that has a file path + fix hint but
// no existing autoFix function. This makes every module AI-fixable.
let _aiFix;
try { _aiFix = require('./ai-fix-engine'); } catch { _aiFix = null; }

// Confidence scoring — each finding gets a 0..1 score from context.
// Low-confidence error-severity findings are soft-blocked (downgraded
// to warning-equivalent at gate time) so doc-string examples, fixture
// files, and example data don't cause noise.
const {
  DEFAULT_CONFIDENCE,
  BLOCK_THRESHOLD,
  scoreFinding,
  isBlockingCheck,
  wouldBlockFinding,
  foldBlockingChecks,
} = require('./confidence');
const { notCheckedVerdict, noChecksVerdict } = require('./not-checked');
const _inlineMarkers = require('./inline-markers');
const licensed = require('./licensed-modules');

// verdictSource classification (the Fifty, move 14) — ONE table (doctrine
// #4) of which modules' findings are a model's judgment call rather than a
// deterministic rule. Set once here, in `TestResult.addCheck`, the single
// place every finding is created/normalised; every reporter reads the field
// off the check, never this table.
const { defaultVerdictSource } = require('./model-judged-modules');
const VALID_VERDICT_SOURCES = new Set(['deterministic', 'model', 'mixed']);

// Onboarding mode (LAUNCH_BOARD row 15 / the Fifty, move 15): time-boxed
// --report-only. See src/core/onboarding-mode.js for the one definition of
// "is this date in the report-only window".
const { resolveReportOnlyUntil } = require('./onboarding-mode');

// .gatetestignore suppression + flywheel-learned confidence penalties.
// Both loaded defensively — a missing file / memory yields a no-op so the
// runner behaves exactly as before when neither is present.
let _ignoreFile = null;
try { _ignoreFile = require('./ignore-file'); } catch { _ignoreFile = null; }
let _noiseModel = null;
try { _noiseModel = require('./noise-model'); } catch { _noiseModel = null; }
// Accepted-risk overrides (src/core/accept-risk.js) — a recorded, expiring
// alternative to .gatetestignore. Loaded defensively like the two above.
let _acceptRisk = null;
try { _acceptRisk = require('./accept-risk'); } catch { _acceptRisk = null; }
// Trust context (GT-F.93): whether committed softening may be believed at all.
const _trustContext = require('./trust-context');

function _loadBaselineMatcher(projectRoot) {
  try {
    const baseline = require('./baseline');
    const matcher = baseline.load(projectRoot);
    return matcher.isEmpty ? null : matcher;
  } catch { return null; }
}

/**
 * Reduce a check name to the RULE it came from, dropping the file and line.
 *
 * Module check names are commonly built as `<rule>:<detail>:<file>:<line>`,
 * so using the raw name as the suppression key produced one entry per file
 * per line — `hardcodedUrl:hardcoded-url:localhost:src\cfg.js:1` — and the
 * store grew without bound instead of counting "this rule was silenced".
 * Observed in an end-to-end CLI run (KI #76).
 *
 * @param {{name?: string, file?: string, filePath?: string}} check
 * @returns {string} the rule identity, e.g. `hardcoded-url:localhost`
 */
const { readPathFilter: _readPathFilter, pathInScope: _pathInScope } = require('./scan-paths');
const { ScanLimits } = require('./scan-limits');
const { ruleIdentity: _ruleIdentity } = require('./rule-identity');
const _foreignMarkers = require('./foreign-markers');
const { isOffline: _isOffline } = require('./offline');
const { resolveGateStatus } = require('./gate-status');

// Field-measured demotions (the Fifty, move 08) — a rule the field has
// silenced past the retirement line, with enough findings to trust the
// rate, ships as a warning instead of an error. Loaded defensively so a
// missing/malformed data/rule-demotions.json never blocks a scan.
let _ruleDemotion = null;
try { _ruleDemotion = require('./rule-demotion'); } catch { _ruleDemotion = null; }
// Rule standing (ADR-021 Stage 0): a read-only label stamped on each failing
// check. It never touches severity or `blocking`; see src/core/rule-standing.js.
let _ruleStanding = null;
try { _ruleStanding = require('./rule-standing'); } catch { _ruleStanding = null; }
// Unified Sovereign policy bridge: connects `--sovereign` to `sovereign-policy.js`
// and calibrated AST/CFG provers without altering non-sovereign behavior.
let _sovereignBridge = null;
try { _sovereignBridge = require('./sovereign-runner-bridge'); } catch { _sovereignBridge = null; }

/**
 * `.gatetest.json`'s `ignore` key (KI #112 G4, widened issue #657) feeds the
 * SAME .gatetestignore parser — never a second matcher. `config` may be a
 * GateTestConfig instance (`.get('ignore')`), a plain object some callers
 * construct directly (direct-repair.js), or absent; all three read as "no
 * extra lines" rather than throwing.
 *
 * Two shapes are accepted, both rendered as bare path-glob lines (the same
 * grammar `.gatetestignore` uses for a directory exclude):
 *   - a top-level array:        `ignore: ["scripts/**", "module:rule"]`
 *   - a nested `paths` object:  `ignore: { paths: ["scripts/**"] }`
 * A customer's build tooling templating `.gatetest.json` produced the
 * second shape (issue #657: `ignore.paths` was read into the merged config
 * by config.js but this function only ever recognised the first, so 754
 * findings under two glob patterns kept firing with no error anywhere —
 * Bible Forbidden #16, a config key that looks live and does nothing).
 */
function _configIgnoreLines(config) {
  try {
    const raw = typeof config?.get === 'function' ? config.get('ignore') : config?.ignore;
    if (Array.isArray(raw)) return raw;
    if (raw && typeof raw === 'object' && Array.isArray(raw.paths)) return raw.paths;
    return [];
  } catch { return []; }
}

function _loadIgnoreMatcher(projectRoot, config) {
  try { return _ignoreFile ? _ignoreFile.load(projectRoot, _configIgnoreLines(config)) : null; }
  catch { return null; }
}

function _noiseModelStatus(projectRoot) {
  try { return _noiseModel ? _noiseModel.noiseStatus(projectRoot) : { checked: false, reason: 'noise model unavailable' }; }
  catch { return { checked: false, reason: 'noise model failed to load' }; }
}

function _loadConfidencePenalties(projectRoot) {
  try { return _noiseModel ? _noiseModel.computePenalties(projectRoot) : null; }
  catch { return null; }
}

/** Severity levels — only 'error' blocks the gate. */
const Severity = {
  ERROR: 'error',
  WARNING: 'warning',
  INFO: 'info',
};

// Per-module wall-clock timeout. A module that hangs — infinite loop, a
// stuck subprocess, a pathological repo shape it wasn't tested against —
// must never hang the whole suite. Known Issue #40 (docs/ROADMAP.md): a
// full-suite scan hung indefinitely (45+ min, zero output) on a specific
// customer repo shape, twice reproduced. A hang with no result is exactly
// what a paying customer must never hit, so the runner now races every
// module against a timeout and records "timed out" as that module's
// result instead of blocking the whole process forever. Most modules
// finish in well under a second; a handful genuinely run real subprocess
// work (mutation testing spawns the customer's test suite N times, e2e/
// visual drive a real browser, chaos does fuzzing) and need a longer
// budget than the default.
const DEFAULT_MODULE_TIMEOUT_MS = 120_000; // 2 minutes
const HEAVY_MODULE_TIMEOUT_MS = 600_000;   // 10 minutes
const HEAVY_MODULES = new Set(['mutation', 'e2e', 'visual', 'visualRegression', 'chaos']);

const { SourceCache } = require('./source-cache'); const { stampLiveFormat } = require('./live-format-line');

/** `{ module: impact }` for every module that narrowed its tests, or null. */
function _testImpactOf(resultsJson) {
  const out = {};
  for (const r of resultsJson) if (r && r.testImpact) out[r.module] = r.testImpact;
  return Object.keys(out).length ? out : null;
}

class TestResult {
  constructor(moduleName, options = {}) {
    this.module = moduleName;
    this.status = 'pending';  // pending | running | passed | failed | skipped
    this.checks = [];
    this.fixes = [];          // auto-fix records
    this.startTime = null;
    this.endTime = null;
    this.duration = 0;
    this.error = null;
    // Confidence-scoring context — injected by the runner. When absent
    // (e.g. tests that build TestResult directly) confidence defaults
    // to DEFAULT_CONFIDENCE so callers see the legacy "always block"
    // behaviour.
    this._sourceCache = options.sourceCache || null;
    this._blockThreshold = typeof options.blockThreshold === 'number'
      ? options.blockThreshold
      : BLOCK_THRESHOLD;
    // .gatetestignore matcher (from the runner) — a matched finding is
    // suppressed: excluded from block/soft/warning counts, kept visible in
    // the suppressed list. Null → nothing suppressed.
    this._ignoreMatcher = options.ignoreMatcher || null;
    // Baseline matcher (KI #66) — grandfathered findings suppress the same
    // way, with suppressReason 'baseline' so reporters can distinguish.
    this._baselineMatcher = options.baselineMatcher || null;
    // Accepted-risk matcher (src/core/accept-risk.js) — a matched, unexpired
    // finding stops blocking but is NEVER suppressed/hidden: it stays in the
    // ranked findings list and is recorded on `check.overriddenBy` so the
    // summary can carry it in a separate `overrides[]` array. An EXPIRED
    // match does the opposite of a suppression — it blocks, with the
    // override named in the message (`check.expiredOverride`).
    this._acceptRiskMatcher = options.acceptRiskMatcher || null;
    // `.gatetest.json` modules.<name>.severity — the owner's call on how hard
    // this module's findings land (error | warning | info). Until 2026-10-02
    // it was documented but never read: Tallrig set it and nothing changed.
    // "warn" is an alias for "warning" (config-keys.js, the one definition); any
    // other value is reported there as config:unknown-keys.
    this._severityOverride = normalizeSeverity(options.severityOverride);
    this._projectRoot = options.projectRoot || null;
    // Per-module confidence penalty (0..1) learned from the flywheel: a module
    // that fires constantly AND gets dismissed repeatedly has its findings
    // softened below the block threshold until reviewed. 1 = no penalty.
    this._confidencePenalties = options.confidencePenalties || null;
    // Gate policy (the Fifty, move 14): a model-judged finding never blocks
    // unless the operator opted in. Default false everywhere this option is
    // absent (e.g. tests that build TestResult directly) so legacy callers
    // keep today's behaviour for deterministic findings and get the safer
    // (non-blocking) behaviour for model ones.
    this._modelVerdictsBlock = options.modelVerdictsBlock === true;
    // ADR-021 Stage 1: rule standing gates blocking (src/core/rule-standing.js
    // `standingDecision`, the one decision). Off when absent, so a TestResult
    // built directly keeps today's behaviour.
    this._sovereign = options.sovereign === true;
    this._sovereignCalibration = options.sovereignCalibration;
    this._sovereignInvariants = options.sovereignInvariants;
    this._enforceStanding = options.enforceStanding === true || this._sovereign;
    this._standingNoGrace = this._sovereign || options.noGrace === true;
    // ADR-034: the standing mode (report-first | grace | strict). A TestResult
    // built directly keeps today's behaviour (strict) unless it is told otherwise.
    this._standingMode = options.standingMode || (this._enforceStanding ? 'grace' : 'strict');
    this._standingNow = options.now;
  }

  start() {
    this.status = 'running';
    this.startTime = Date.now();
  }

  /**
   * Add a check result.
   * @param {string} name - Check identifier
   * @param {boolean} passed - Whether the check passed
   * @param {object} details - Additional details
   * @param {string} [details.severity='error'] - Severity: 'error', 'warning', or 'info'
   * @param {string} [details.fix] - Human-readable fix suggestion
   * @param {Function} [details.autoFix] - Function that auto-fixes the issue
   * @param {number} [details.confidence] - Explicit confidence 0..1. If
   *   absent, computed from path + source context. Errors below
   *   `blockThreshold` (default 0.7) do not block the gate.
   */
  addCheck(name, passed, details = {}) {
    let severity = details.severity || (passed ? Severity.INFO : Severity.ERROR);
    // A ROLLUP summarises per-file findings that are already counted on their
    // own ("Found 6 potential SQL injection pattern(s)"). Counting it too made
    // one defect two blocking units, so a failing rollup is a note: it keeps
    // the count visible and never adds a blocker (report honesty, 2026-10-31).
    if (!passed && details.rollup === true) severity = Severity.INFO;
    let severityFloor = null;
    // Only a failing error/warning is re-levelled; an info note stays a note.
    if (!passed && this._severityOverride && (severity === Severity.ERROR || severity === Severity.WARNING)) {
      severity = this._severityOverride;
      // Doctrine 16: a protected family is never below warning, whatever the
      // config says. The family list has one home (rule-standing.js).
      const family = _ruleStanding ? _ruleStanding.protectedFamilyFor({ module: this.module }) : null;
      if (family && severity === Severity.INFO) {
        severity = Severity.WARNING;
        severityFloor = `modules.${this.module}.severity "info" raised to warning: protected family "${family}" is never below warning`;
      }
    }

    // Field-measured demotion (the Fifty, move 08): applied here — the one
    // place every module's severity is finalised — so no individual module
    // has to know about field data. Only a failing 'error' can be demoted,
    // and only down to 'warning'; the finding still appears, with the
    // reason attached as `check.demotedBy` below.
    let demotedBy = null;
    if (!passed && severity === Severity.ERROR && _ruleDemotion) {
      const filePath = details.file || details.filePath;
      const ruleId = _ruleIdentity({ name, file: filePath });
      const applied = _ruleDemotion.applyDemotion(ruleId, severity);
      severity = applied.severity;
      demotedBy = applied.demotion;
    }

    // Compute confidence ONLY for failing error/warning checks — passing
    // checks and info-level checks don't need scoring (they never block).
    let confidence;
    let confidenceSignals;
    if (typeof details.confidence === 'number') {
      // Explicit caller value wins
      confidence = details.confidence;
      confidenceSignals = details.confidenceSignals || [];
    } else if (!passed && (severity === Severity.ERROR || severity === Severity.WARNING)) {
      const filePath = details.file || details.filePath;
      let sourceText = null;
      if (filePath && this._sourceCache) {
        sourceText = this._sourceCache.read(filePath);
      }
      const scored = scoreFinding({
        filePath,
        ruleKey: name,
        module: this.module,
        message: details.message,
        line: details.line,
        column: details.column,
        sourceText,
      });
      confidence = scored.confidence;
      confidenceSignals = scored.signals;
      // Flywheel-learned softening: multiply in the module's penalty so a
      // chronically-dismissed noisy module drops below the block threshold.
      const penalty = this._confidencePenalties && this._confidencePenalties[this.module];
      if (typeof penalty === 'number' && penalty < 1) {
        confidence *= penalty;
        confidenceSignals = [...confidenceSignals, 'flywheel-softened'];
      }
    } else {
      confidence = DEFAULT_CONFIDENCE;
      confidenceSignals = [];
    }

    // verdictSource (the Fifty, move 14): a module that calls the AI client
    // for SOME of its findings and derives others deterministically (e.g.
    // fakeFixDetector's pattern engine vs its AI engine) passes an explicit
    // `details.verdictSource` per finding; anything else defaults from the
    // one module table (`model-judged-modules.js`). An invalid explicit
    // value is never trusted silently — it falls back to the module default
    // rather than letting a typo like 'ai' exempt a finding from the gate
    // count it belongs in.
    const verdictSource = VALID_VERDICT_SOURCES.has(details.verdictSource)
      ? details.verdictSource
      : defaultVerdictSource(this.module);

    const check = {
      name,
      passed,
      timestamp: Date.now(),
      ...details,
      // These MUST win over `...details` — `severity` may have just been
      // demoted above, and re-applying `details.severity` here would
      // silently undo it (the original bug: `severity` used to sit BEFORE
      // the spread, a no-op only because nothing ever mutated it after
      // being read from `details` in the first place). `verdictSource` is
      // validated above and must win over an unvalidated caller value for
      // the same reason.
      severity,
      confidence,
      confidenceSignals,
      verdictSource,
      // What a stricter policy (`--model-verdicts-block`) would decide on
      // confidence alone — preserved even when the gate itself does not act
      // on it, so the report always shows what a model-judged finding would
      // do under a stricter setting (the Fifty, move 14).
      wouldBlock: wouldBlockFinding({ severity, confidence, passed }, this._blockThreshold),
    };
    if (demotedBy) check.demotedBy = demotedBy;
    if (severityFloor) {
      check.severityFloor = severityFloor;
      if (typeof check.message === 'string') check.message += ` [${severityFloor}]`;
    }
    // ADR-021: stamp the rule's standing after `severity` and `wouldBlock`
    // are final; under enforcement (Stage 1) the one decision lowers a
    // finding of a rule that has not earned blocking, or labels it as
    // blocking under grace. Every reader below sees the resulting severity.
    if (!passed && _ruleStanding) {
      // The defect class (finding-registry's taxonomy, same input as `finding.class`) lets a
      // protected family's floor follow what the finding IS, whichever module emitted it.
      const ruleId = _ruleIdentity({ name, file: details.file || details.filePath });
      const cls = require('./finding-registry').classify(`${typeof details.classMessage === 'string' ? details.classMessage : (details.message || '')} ${name || ''}`);
      const stamp = _ruleStanding.standingFor(ruleId, this.module, { cls });
      if (stamp) check.standing = stamp;
      if (severity === Severity.ERROR && this._standingMode === 'report-first') stampLiveFormat(check, _ruleStanding.protectedFamilyFor({ module: this.module, rule: ruleId, cls }), this.module, this._sourceCache);
      if (this._sovereign && _sovereignBridge) {
        _sovereignBridge.applyUnifiedSovereignStanding(check, {
          moduleName: this.module,
          ruleId,
          calibration: this._sovereignCalibration,
          customInvariants: this._sovereignInvariants,
        });
      } else if (stamp) {
        _ruleStanding.applyStanding(check, {
          mode: this._standingMode,
          now: this._standingNow,
          noGrace: this._standingNoGrace,
        });
      }
    }

    // .gatetestignore suppression — mark, don't drop, so it stays auditable.
    // The path-glob lines (`scripts/**`, from a bare .gatetestignore line OR
    // from .gatetest.json's `ignore.paths`) are anchored (`^…$`) against a
    // REPO-RELATIVE, posix-joined path — the exact form a hand-written
    // .gatetestignore line is written against. A module that reports an
    // absolute path (or one already relative-but-backslashed on Windows)
    // must be normalised the same way before matching, or a glob that is
    // provably correct never matches anything (issue #657).
    if (!passed && this._ignoreMatcher) {
      const filePath = details.file || details.filePath;
      const relFile = filePath
        ? (this._projectRoot && path.isAbsolute(filePath)
          ? repoRelative(this._projectRoot, filePath)
          : toPosix(filePath).replace(/^\.\//, ''))
        : filePath;
      const finding = { module: this.module, ruleKey: name, name, file: relFile };
      const kind = typeof this._ignoreMatcher.matchKind === 'function'
        ? this._ignoreMatcher.matchKind(finding)
        : (this._ignoreMatcher.matches(finding) ? 'moduleRule' : null);
      if (kind) {
        check.suppressed = true;
        check.suppressReason = 'gatetestignore';
        // Which kind of rule silenced it — the noise model may only learn
        // from module-scoped entries. See ignore-file.matchKind().
        check.suppressKind = kind;
      }
    }

    // Baseline suppression (KI #66) — a finding grandfathered by
    // `gatetest --baseline` doesn't block; only NEW findings do. Count-aware:
    // an aggregated per-file check resurfaces when it grows MORE instances
    // than were baselined (e.g. a second secret lands in a file that had one).
    if (!passed && !check.suppressed && this._baselineMatcher) {
      const filePath = details.file || details.filePath;
      const instances = Array.isArray(details.details) && details.details.length > 0
        ? details.details.length
        : 1;
      if (this._baselineMatcher.has(this.module, name, filePath, instances)) {
        check.suppressed = true;
        check.suppressReason = 'baseline';
      }
    }

    // Accepted-risk override (src/core/accept-risk.js) — identity is the
    // SAME finding id every other surface uses, `${module}:${name}`
    // (src/core/finding-registry.js `f.id`, `--format json` `issues[].id`;
    // doctrine #4, one definition). Never suppresses: an active override
    // only stops the finding from blocking (see blockingErrorChecks below);
    // an expired one changes nothing about blocking and instead names
    // itself in the message so the block is never a silent surprise
    // (Bible Forbidden #16).
    if (!passed && !check.suppressed && this._acceptRiskMatcher) {
      const matched = this._acceptRiskMatcher.match(`${this.module}:${name}`);
      if (matched && !matched.expired) {
        check.overriddenBy = matched.override;
      } else if (matched && matched.expired) {
        check.expiredOverride = matched.override;
        const who = matched.override.by ? ` by ${matched.override.by}` : '';
        check.message = `${check.message || name} [accepted-risk override${who} expired ${matched.override.until} — now blocking]`;
      }
    }

    this.checks.push(check);
  }

  /**
   * Record an applied auto-fix.
   */
  addFix(checkName, description, filesChanged = []) {
    this.fixes.push({
      check: checkName,
      description,
      filesChanged,
      timestamp: Date.now(),
    });
  }

  /**
   * After a change that can only REMOVE blocking findings from a module
   * whose run already ended — an accepted-risk override reaching it through
   * a duplicate in another module (finding-registry `propagateOverrides`),
   * or an applied auto-fix — a module that failed ON FINDINGS and has none
   * left blocking passes. A module that failed for any other reason (it
   * threw, it timed out) never does: a crash with no findings is not a
   * clean run (Forbidden #16). Returns whether the status changed.
   */
  resettleAfterFindingsChange() {
    if (this.status !== 'failed' || this.failedOnFindings !== true) return false;
    if (this.blockingErrorChecks.length > 0) return false;
    this.status = 'passed';
    this.error = null;
    this.failedOnFindings = false;
    return true;
  }

  pass() {
    this.status = 'passed';
    this.endTime = Date.now();
    this.duration = this.endTime - this.startTime;
  }

  fail(error) {
    this.status = 'failed';
    this.error = error;
    this.endTime = Date.now();
    this.duration = this.endTime - this.startTime;
  }

  skip(reason) {
    this.status = 'skipped';
    this.error = reason;
  }

  /** Checks suppressed via .gatetestignore — visible, but silenced. */
  get suppressedChecks() {
    return this.checks.filter(c => c.suppressed === true);
  }

  /** Checks that failed with severity 'error' — these block the gate. */
  get errorChecks() {
    return this.checks.filter(c => !c.passed && !c.suppressed && c.severity === Severity.ERROR);
  }

  /**
   * Errors that are CONFIDENT enough to actually block the gate.
   * (severity === 'error' AND confidence >= blockThreshold, not suppressed,
   * AND — the Fifty, move 14 — not a model-judged finding held back by gate
   * policy: see `isBlockingFinding` / `gate.modelVerdictsBlock`.)
   */
  get blockingErrorChecks() {
    const t = this._blockThreshold;
    // An active (unexpired) accepted-risk override is the one thing besides
    // suppression that keeps an otherwise-confident error off the gate — it
    // still shows up in errorChecks/findings, just never here.
    return this.checks.filter(c => isBlockingCheck(c, t, this._modelVerdictsBlock));
  }

  /**
   * Errors that fell below the confidence threshold — reported but
   * don't block. Confidence-only, deliberately: a model-judged finding held
   * back by GATE POLICY (not by low confidence) is a different reason to be
   * non-blocking and is counted separately by `modelJudgedChecks`, so this
   * bucket keeps meaning exactly what it always meant.
   */
  get softErrorChecks() {
    const t = this._blockThreshold;
    return this.checks.filter(c =>
      !c.passed && !c.suppressed && c.severity === Severity.ERROR
        && c.verdictSource !== 'model' && !wouldBlockFinding(c, t)
        && !(c.standingEffect && c.standingEffect.effect === 'report'),
    );
  }

  /**
   * Errors a rule that has not earned blocking reported without blocking
   * (ADR-034 report-first). Their own bucket: they are neither low-confidence
   * ("soft") nor blocking, and a report that hid them in either would lie.
   */
  get standingReportedChecks() {
    return this.checks.filter(c => !c.passed && !c.suppressed && c.severity === Severity.ERROR
      && c.standingEffect && c.standingEffect.effect === 'report');
  }

  /**
   * Model-judged findings (verdictSource === 'model') that failed — reported
   * as warnings for gate purposes unless `gate.modelVerdictsBlock` is on
   * (the Fifty, move 14). Each retains `wouldBlock` so the report can say
   * what a stricter policy would decide.
   */
  get modelJudgedChecks() {
    return this.checks.filter(c => !c.passed && !c.suppressed && c.verdictSource === 'model');
  }

  /** Checks that failed with severity 'warning' — reported but don't block. */
  get warningChecks() {
    return this.checks.filter(c => !c.passed && !c.suppressed && c.severity === Severity.WARNING);
  }

  /**
   * Warnings whose confidence fell below the block threshold.
   *
   * Errors have had a confident/soft split since confidence shipped;
   * warnings never did. They ARE scored — `addCheck` runs `scoreFinding`
   * for warnings as well as errors, and applies the flywheel penalty — but
   * nothing downstream ever read the number, so for the 76 modules that
   * emit warnings the score, and the noise model's softening with it, was
   * computed and thrown away (KI #77).
   *
   * This is a REPORTED sub-count, not a filter. Every warning still appears
   * in `warningChecks`; low-confidence ones are merely also countable here
   * so the summary can say how much of the pile is shaky. Silently dropping
   * warnings would be the false-NEGATIVE direction, which is the one a
   * security tool must never take on its own initiative.
   */
  get softWarningChecks() {
    const t = this._blockThreshold;
    return this.warningChecks.filter((c) => {
      const conf = typeof c.confidence === 'number' ? c.confidence : DEFAULT_CONFIDENCE;
      return conf < t;
    });
  }

  /**
   * Findings softened by the flywheel — i.e. modules the user has put in
   * `.gatetestignore` enough times that `noise-model` penalised them.
   *
   * Surfacing this closes the disclosure gap noted on KI #76: softening was
   * only observable by inspecting `confidenceSignals` on an individual
   * check, so the scan output gave no hint that findings had been quieted.
   */
  get flywheelSoftenedChecks() {
    return this.checks.filter(
      c => !c.passed && !c.suppressed
        && Array.isArray(c.confidenceSignals)
        && c.confidenceSignals.includes('flywheel-softened'),
    );
  }

  /**
   * Findings demoted error -> warning by field silence data (the Fifty,
   * move 08, src/core/rule-demotion.js). Reported, not hidden — the same
   * disclosure reasoning as `flywheelSoftenedChecks`: a scan output must
   * never let a softened finding pass as if no field data existed.
   */
  get demotedChecks() {
    return this.checks.filter(c => !c.passed && !c.suppressed && c.demotedBy);
  }

  /** Informational checks. */
  get infoChecks() {
    return this.checks.filter(c => c.severity === Severity.INFO);
  }

  /**
   * Info-severity findings that "failed" (markdown whitespace nits, missing
   * Stylelint config, etc.) — never block, never even a warning, but each
   * one still counts as one failed check in the raw total/passed ratio.
   * On a healthy, actively-maintained repo this can be the majority of
   * "failed" checks, making `passed/total` read as "half this repo is
   * broken" when it's actually clean. Reported separately so the headline
   * ratio reflects things that actually matter (self-scan 2026-07-15:
   * 2506 total checks, 1272 passed looked alarming — most of the gap was
   * this bucket).
   */
  get infoFindingChecks() {
    return this.checks.filter(c => !c.passed && !c.suppressed && c.severity === Severity.INFO);
  }

  get failedChecks() {
    // A .gatetestignore-suppressed finding is not a failure — it's visible in
    // suppressedChecks but excluded from every failure count/detail so a
    // customer who silenced it doesn't keep seeing it reported as a failure.
    return this.checks.filter(c => !c.passed && !c.suppressed);
  }

  get passedChecks() {
    return this.checks.filter(c => c.passed);
  }

  toJSON() {
    return {
      module: this.module,
      status: this.status,
      duration: this.duration,
      // Where a licensed module's entitlement came from (hosted | key | owner).
      ...(this.licensedVia ? { licensedVia: this.licensedVia } : {}),
      totalChecks: this.checks.length,
      passedChecks: this.passedChecks.length,
      failedChecks: this.failedChecks.length,
      errors: this.errorChecks.length,
      blockingErrors: this.blockingErrorChecks.length,
      softErrors: this.softErrorChecks.length,
      reportedErrors: this.standingReportedChecks.length,
      warnings: this.warningChecks.length,
      softWarnings: this.softWarningChecks.length,
      flywheelSoftened: this.flywheelSoftenedChecks.length,
      // Model-judged findings (the Fifty, move 14) — never blocking by
      // default; see `checks[].verdictSource` / `wouldBlock` for the detail
      // a reporter needs per finding.
      modelJudged: this.modelJudgedChecks.length,
      infoFindings: this.infoFindingChecks.length,
      // Suppressed findings are excluded from every count above, which is
      // right for the gate but wrong for the noise model: a module whose
      // findings are all silenced looks like it never fires. Expose the
      // count so fireRate can stay honest (KI #76).
      suppressedChecks: this.suppressedChecks.length,
      // Findings a narrowed scan (--diff / --pr) dropped because they sat in
      // files the diff never touched. Zero on a full scan.
      scopedOut: this.scopedOut || 0,
      // Which of the customer's test files a narrowed scan ran (unitTests /
      // integrationTests, src/core/test-impact.js). Absent on every module
      // that does not run tests and on any scan that was not narrowed.
      ...(this.testImpact ? { testImpact: this.testImpact } : {}),
      fixes: this.fixes.length,
      checks: this.checks,
      appliedFixes: this.fixes,
      error: this.error ? String(this.error) : null,
      ...(this.skipKind ? { skipKind: this.skipKind } : {}),
    };
  }
}

const { configPending, configCounts, NOT_COUNTED_NO_REPO_SCAN } = require('./runner-config-helpers');

class GateTestRunner extends EventEmitter {
  constructor(config, options = {}) {
    super();
    this.config = config;
    this.modules = new Map();
    this.results = [];
    this.options = {
      stopOnFirstFailure: false,
      parallel: false,
      concurrency: undefined, // parallel only: max modules in flight; undefined = all
      autoFix: false,           // --fix: automatically apply safe fixes
      diffOnly: false,          // --diff: only scan git-changed files
      changedFiles: null,       // list of changed files (populated by diff mode)
      confidenceThreshold: BLOCK_THRESHOLD,
      reportOnly: false,        // --report-only: never block, just report
      ...options,
    };
    // Resolved blockThreshold — accounts for reportOnly mode (Infinity →
    // nothing blocks) and the alias between `blockThreshold` (internal)
    // and `confidenceThreshold` (CLI flag name). Used everywhere the
    // gate / module-fail / summary logic checks "is this finding
    // confident enough to block?".
    //
    // Why reportOnly exists: a fresh GateTest install on a mature
    // codebase surfaces dozens of pre-existing findings. Blocking the
    // customer's CI on day 1 — before they've triaged any of them — is
    // the canonical noisy-scanner anti-pattern. The new-customer install
    // path defaults to reportOnly so CI stays green from day 1; customers
    // opt INTO blocking via `block: true` input on the Action / `--strict`
    // flag on the CLI.
    //
    // Onboarding mode (move 15): time-boxed --report-only. Precedence is the
    // same explicit-flag-beats-config pattern as `_modelVerdictsBlock` right
    // below — the constructor option (bin/gatetest.js's `--report-only-until`,
    // already validated as a real ISO date before it gets here) wins over the
    // `.gatetest.json` `reportOnlyUntil` key. `--strict` wins over an active
    // window exactly as it wins over `--report-only` (bin/gatetest.js applies
    // that to `options.reportOnly` directly; here it's applied to the
    // config-file fallback path since this constructor is the one place that
    // reads it).
    // AUDIT-1 A: committed config that softens the gate (severity, report-only
    // window, thresholds, suites, ...) is applied only when the scan is trusted.
    // One function (trust-context.js applyToConfig) withholds it and names it.
    this._trust = _trustContext.resolveTrust(options);
    this._configWithheld = _trustContext.applyToConfig(config, this._trust, require('./config').DEFAULT_CONFIG);
    this._markerLedger = _inlineMarkers.newLedger();
    this._customWithheld = (Array.isArray(options.customModulesNotLoaded) ? options.customModulesNotLoaded : []).map((f) => ({ id: 'customModule', key: `.gatetest/modules/${f}` }));
    const rawReportOnlyUntil = (options.reportOnlyUntil !== undefined && options.reportOnlyUntil !== null)
      ? options.reportOnlyUntil
      : (config && typeof config.get === 'function' ? config.get('reportOnlyUntil') : null);
    this._reportOnlyUntil = resolveReportOnlyUntil(rawReportOnlyUntil, options.now);
    // A malformed `.gatetest.json` value warns and is treated as absent —
    // never a crash over a typo in a committed config file (a malformed CLI
    // flag is instead a usage error, exit 2, refused by bin/gatetest.js
    // before the runner is ever constructed).
    if (this._reportOnlyUntil && this._reportOnlyUntil.valid === false) {
      console.error(`[GateTest] Warning: "reportOnlyUntil" in .gatetest.json is not a valid ISO date (YYYY-MM-DD): "${this._reportOnlyUntil.raw}" — ignored.`);
      this._reportOnlyUntil = null;
    }
    this._reportOnlyUntilActive = Boolean(
      this._reportOnlyUntil && this._reportOnlyUntil.valid && this._reportOnlyUntil.active
    ) && this.options.strict !== true;
    // "a past date warns once and enforces" — once per run, here, since this
    // is the one place both sources (CLI + config) converge.
    if (this._reportOnlyUntil && this._reportOnlyUntil.valid && this._reportOnlyUntil.expired) {
      console.error(`[GateTest] Warning: --report-only-until ${this._reportOnlyUntil.date} has passed — the gate is enforcing.`);
    }
    this._blockThreshold = (this.options.reportOnly === true || this._reportOnlyUntilActive)
      ? Number.POSITIVE_INFINITY
      : (typeof options.blockThreshold === 'number'
          ? options.blockThreshold
          : this.options.confidenceThreshold);
    // Gate policy (the Fifty, move 14): does a model-judged finding block by
    // itself? Default false. Precedence: explicit constructor option (CLI
    // `--model-verdicts-block` arrives here via bin/gatetest.js) > config key
    // `gate.modelVerdictsBlock` (`.gatetest.json`) > env
    // `GATETEST_MODEL_VERDICTS_BLOCK=1`.
    this._modelVerdictsBlock = options.modelVerdictsBlock === true
      || (config && typeof config.get === 'function' && config.get('gate.modelVerdictsBlock') === true)
      // off-by-default: 2026-11-19 policy (class b): a model-judged finding has no measured precision standing (Doctrine 16), so it never blocks alone unless asked
      || process.env.GATETEST_MODEL_VERDICTS_BLOCK === '1';
    // ADR-021 Stage 1 / ADR-034: rule standing gates blocking. The mode is
    // `resolveStandingMode`'s answer (src/core/rule-standing.js, the one
    // switch): env GATETEST_STANDING_MODE > GATETEST_ENFORCE_STANDING 1/0 >
    // option / `.gatetest.json` "standing" > `gate.enforceStanding` > the
    // default, `report-first`, on every surface. Sovereign mode (--sovereign)
    // enforces strict standing with zero grace: `grace` mode with no grace left.
    this._sovereign = options.sovereign === true;
    this._standingResolved = this._sovereign ? { mode: 'grace', source: '--sovereign' } : (_ruleStanding ? _ruleStanding.resolveStandingMode({
      explicit: options.standingMode || (config && typeof config.get === 'function' ? config.get('standing') : null),
      enforceBoolean: options.enforceStanding === true ? true
        : (config && typeof config.get === 'function' && typeof config.get('gate.enforceStanding') === 'boolean'
          ? config.get('gate.enforceStanding') : (typeof options.enforceStanding === 'boolean' ? options.enforceStanding : null)),
    }) : { mode: 'strict', source: 'rule-standing unavailable' });
    this._standingMode = this._standingResolved.mode;
    this._enforceStanding = this._standingMode !== 'strict';
    // Shared source cache and single-pass AST parse index across all modules
    const projectRoot = (config && config.projectRoot) || process.cwd();
    this._sourceCache = new SourceCache(projectRoot);
    this._parseIndex = new ParseIndex(projectRoot, { sourceCache: this._sourceCache });
    // .gatetestignore matcher + flywheel-learned per-module confidence
    // penalties. Both are loaded once here (best-effort — a missing file or
    // memory just yields an empty matcher / no penalties) and threaded into
    // every TestResult so suppression and softening apply uniformly.
    //
    // GT-F.93: every one of these is a COMMITTED input, so each is applied only
    // when the scan is trusted (src/core/trust-context.js). An untrusted scan
    // (public comment, public grade, hosted scan of an unproven repository)
    // loads them only to COUNT what it did not apply, and says so in
    // `summary.trust`.
    const ignoreLoaded = _loadIgnoreMatcher(projectRoot, config);
    const penaltiesLoaded = _loadConfidencePenalties(projectRoot);
    this._noiseStatus = _noiseModelStatus(projectRoot);
    // Accepted-risk overrides (move 3, docs/LAUNCH_BOARD.md): the caller
    // (bin/gatetest.js) already merged the `.gatetest/accepted-risks.json`
    // file with any `--accept-risk` CLI flags — this only builds the
    // lookup, so there is one merge, not one per module.
    const overridesLoaded = Array.isArray(options.acceptRiskOverrides) ? options.acceptRiskOverrides : [];
    // Baseline ("only fail on NEW issues", KI #66). When capturing a fresh
    // baseline the old one must NOT suppress anything — the snapshot has to
    // see the full current state.
    this._captureBaseline = options.captureBaseline === true;
    const baselineLoaded = this._captureBaseline ? null : _loadBaselineMatcher(projectRoot);
    const trusted = !this._trust.untrusted;
    this._notApplied = trusted ? null : {
      ignore: ignoreLoaded && Array.isArray(ignoreLoaded.rules) ? ignoreLoaded.rules.length : 0,
      baseline: baselineLoaded ? baselineLoaded.count : 0,
      acceptedRisks: overridesLoaded.length,
      noise: penaltiesLoaded ? Object.keys(penaltiesLoaded).length : 0,
      ...configCounts([...this._configWithheld, ...this._customWithheld]),
    };
    this._ignoreMatcher = trusted ? ignoreLoaded : null;
    this._confidencePenalties = trusted ? penaltiesLoaded : null;
    this._acceptRiskOverrides = trusted ? overridesLoaded : [];
    this._acceptRiskMatcher = _acceptRisk ? _acceptRisk.buildOverrideMatcher(this._acceptRiskOverrides) : null;
    this._baselineMatcher = trusted ? baselineLoaded : null;
    this._projectRoot = projectRoot;
    // Incremental mode state — set at construction when a pre-resolved file
    // Set is supplied (test / external caller), or set at run() time when
    // incrementalSince resolves successfully.
    this._incrementalMode = options.incrementalFiles instanceof Set;
    this._incrementalFileSet = this._incrementalMode ? options.incrementalFiles : null;
    // Whole-run wall-clock budget (move 4, time-to-verdict contract). A
    // module already dispatched keeps its own per-module timeout — this
    // only stops modules that have not started yet. `null` means no budget
    // (today's unlimited behaviour, unchanged).
    this._budgetMs = typeof options.budgetMs === 'number' && options.budgetMs >= 0
      ? options.budgetMs
      : null;
    this._budgetDeferredModules = [];
    this._stoppedEarlyModules = [];
    // A kill (SIGTERM / SIGINT) is a cut like the budget: modules not yet
    // started and the ones in flight become NOT CHECKED, the rest report.
    this._interrupted = null;
    this._interruptedRunning = new Set();
    this._interruptedNotStarted = [];
    this._interruptGate = new Promise((resolve) => { this._interruptNow = resolve; });
  }

  /** Cut the run short: report what finished, mark the rest not checked (GT-F.263). */
  interrupt(signal) {
    if (this._interrupted) return;
    this._interrupted = signal || 'SIGTERM';
    this._interruptNow();
  }

  /** The signal that cut this run, or null. */
  interruptedBy() { return this._interrupted; }

  /** Run one module unless the run is interrupted first; an abandoned module is deferred, never dropped. */
  async _runModuleUnlessInterrupted(name) {
    const INTERRUPTED = Symbol('interrupted');
    const result = await Promise.race([this._runModule(name), this._interruptGate.then(() => INTERRUPTED)]);
    if (result !== INTERRUPTED) return result;
    this._interruptedRunning.add(name);
    return undefined;
  }

  /** Why a module did not run: the kill, or the whole-run budget. */
  _deferralReason(module) {
    if (this._interrupted && this._interruptedRunning.has(module)) return `interrupted by ${this._interrupted} while running`;
    if (this._interrupted && this._interruptedNotStarted.includes(module)) return `interrupted by ${this._interrupted} before it started`;
    return `budget ${Math.round(this._budgetMs / 1000)}s exhausted after ${this.results.length} of ${this._intendedModuleCount} modules`;
  }

  /** The kill as data: which signal, which module was in flight, which never started (null when not interrupted). */
  _interruptedSummary() {
    if (!this._interrupted) return null;
    return {
      signal: this._interrupted,
      running: [...this._interruptedRunning],
      notStarted: this._interruptedNotStarted.slice(),
    };
  }

  /** Modules the kill cut off, in flight or never started. */
  _interruptedCount() {
    return this._interruptedRunning.size + this._interruptedNotStarted.length;
  }

  /**
   * What rule standing did in this run (ADR-021 Stage 1), for the console, the
   * JSON provenance and the PR comment: never silent about a finding it kept
   * blocking under grace, lowered to a warning, or reported as not checked.
   */
  _standingSummary() {
    const live = this.results.flatMap(r => r.checks).filter(c => c.standingEffect && !c.suppressed);
    const by = (pred) => live.filter(pred).length;
    const resolved = this._standingResolved || { mode: this._standingMode || 'strict', source: 'unknown' };
    const counts = _ruleStanding && _ruleStanding.loadLedger().status === 'ok' ? _ruleStanding.loadLedger().ledger.counts : null;
    const proven = counts ? counts.proven : null;
    // Every error-severity finding standing kept from blocking: reported at its own severity, lowered to a
    // warning (a protected family's floor, a warning standing), or lowered to info. A green is never silent about any of them.
    const reported = by(c => ['report', 'warn', 'not-checked'].includes(c.standingEffect.effect));
    return {
      mode: resolved.mode,
      modeSource: resolved.source,
      ...(resolved.ignored ? { ignoredMode: resolved.ignored } : {}),
      enforced: this._enforceStanding === true,
      graceUntil: _ruleStanding ? _ruleStanding.graceEnd() : null,
      blockingUnderGrace: by(c => c.standingEffect.grace === true),
      notBlockingWarning: by(c => c.standingEffect.effect === 'warn'),
      notChecked: by(c => c.standingEffect.effect === 'not-checked'),
      reportedNotBlocking: reported,
      // Findings that block under report-first although their rule is not proven: a live-format credential always blocks.
      alwaysEnforced: by(c => c.standingEffect.enforced === true),
      ...(resolved.mode === 'report-first' && _ruleStanding ? {
        provenRules: proven,
        blockingLine: _ruleStanding.blockingLine(proven),
        // Error-severity findings that did not block: a green is never silent about them.
        ...(reported > 0 ? { passedLine: _ruleStanding.passedLine(reported) } : {}),
      } : {}),
    };
  }

  register(name, moduleInstance) {
    this.modules.set(name, moduleInstance);
  }

  /** A module whose file would not load: reported NOT CHECKED with the reason, never dropped. */
  registerLoadFailure(name, reason) {
    if (!this._loadFailures) this._loadFailures = new Map();
    this._loadFailures.set(name, reason);
  }

  /**
   * Resolve the wall-clock timeout for a given module, in ms.
   * Precedence: explicit per-module override (config.moduleTimeouts /
   * constructor option) > env var override > the module's OWN declared
   * estimate (optional `estimateTimeoutMs(moduleConfig)` instance method) >
   * heavy-module default > the general default. Kept a plain method (not a
   * constant lookup) so tests can inject a short timeout via the constructor
   * without touching env.
   *
   * The module-declared tier (added #640) lets a module size its own budget
   * from its own configured workload instead of inheriting the generic
   * ceiling meant for a lint pass — liveCrawler sizes itself from
   * crawlMax × pageTimeout rather than dying at the flat 120s default with
   * zero pages recorded. It sits BELOW the env var (an operator who set
   * GATETEST_MODULE_TIMEOUT_MS made a deliberate, if global, choice and it
   * still wins) but ABOVE the flat default, which is what actually mattered
   * for #640: nobody had set that env var for the customer's slow-host
   * crawl, so the flat 120s default was all that stood between "zero pages
   * recorded" and a budget shaped like the crawl's own configured workload.
   * `mod` is optional so existing callers/tests that only pass `name` keep
   * working — they just skip this tier.
   */
  _moduleTimeoutMs(name, mod, moduleConfig) {
    const overrides = this.options.moduleTimeouts
      || (this.config && this.config.config && this.config.config.moduleTimeouts)
      || {};
    if (typeof overrides[name] === 'number' && overrides[name] > 0) return overrides[name];

    const isHeavy = HEAVY_MODULES.has(name);
    const envKey = isHeavy ? 'GATETEST_HEAVY_MODULE_TIMEOUT_MS' : 'GATETEST_MODULE_TIMEOUT_MS';
    const envMs = Number(process.env[envKey]);
    if (Number.isFinite(envMs) && envMs > 0) return envMs;

    if (mod && typeof mod.estimateTimeoutMs === 'function') {
      const estimated = mod.estimateTimeoutMs(moduleConfig);
      if (typeof estimated === 'number' && estimated > 0) return estimated;
    }

    return isHeavy ? HEAVY_MODULE_TIMEOUT_MS : DEFAULT_MODULE_TIMEOUT_MS;
  }

  /**
   * Race a module's run() promise against its timeout. On timeout, throws
   * a descriptive error so the caller's existing crash-handling path
   * (result.fail(err) → module counted as failed, same as any other
   * runtime exception) applies unchanged. The module's own promise is
   * abandoned, not cancelled — Node has no way to forcibly stop an
   * in-flight async function — but the runner stops waiting on it and
   * moves on to the next module, which is the actual customer-facing bug
   * this fixes (see Known Issue #40).
   */
  _runModuleWithTimeout(name, promise, timeoutMs) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`Module "${name}" timed out after ${timeoutMs}ms — skipped, scan continues`));
      }, timeoutMs);
      // Deliberately NOT unref()'d: if the module's promise never settles and
      // nothing else is keeping the event loop alive, an unref'd timer lets
      // the process drain and exit BEFORE the timeout fires — the exact
      // no-result hang this race exists to prevent (Known Issue #40). The
      // .finally(clearTimeout) below already stops the timer from holding a
      // finished scan open, so a referenced timer costs nothing on the happy
      // path.
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }

  async run(moduleNames) {
    const startTime = Date.now();
    this._runStartTime = startTime;
    this._budgetDeferredModules = [];
    this._stoppedEarlyModules = [];
    this._plannedModules = null;
    this._interruptedRunning = new Set();
    this._interruptedNotStarted = [];
    this._historyNotChecked = [];
    this._nothingCheckedWhy = null;
    this._licenseGrant = null;
    this.results = [];

    // Is there anything here to check? A tree with no source file passes
    // every module by default, and the summary must say so rather than
    // print "You're good" (src/core/scan-scope.js hasSourceFiles). Under
    // --strict an empty scan is a failed gate: the operator asked for
    // enforcement, and a gate that enforced nothing did not enforce.
    try {
      this._nothingChecked = !require('./scan-scope').hasSourceFiles(this._projectRoot);
    } catch { // error-ok — the inventory is a disclosure, never a reason to skip the scan
      this._nothingChecked = false;
    }

    // If diff mode, resolve changed files before running modules
    if (this.options.diffOnly && !this.options.changedFiles) {
      this.options.changedFiles = this._getChangedFiles();
    }

    // Incremental mode (--since <ref> / --pr): resolve changed files against
    // a specific ref. Pre-resolved incrementalFiles (Set) from the constructor
    // is already wired; here we handle the runtime resolution case.
    if (this.options.incrementalSince && !this._incrementalMode) {
      const resolved = this._resolveIncrementalFiles(this.options.incrementalSince);
      if (resolved.error) {
        console.warn(
          `[GateTest] Incremental scan unavailable: ${resolved.error}. Falling back to full scan.`,
        );
        // _incrementalMode stays false — full scan proceeds
      } else if (resolved.files.length === 0 && (!resolved.rawFiles || resolved.rawFiles.length === 0)) {
        console.error('[GateTest] No relevant files changed since base. Nothing to scan.');
        const endTime = Date.now();
        const summary = {
          gateStatus: 'PASSED',
          timestamp: new Date().toISOString(),
          duration: endTime - startTime,
          diffOnly: this.options.diffOnly,
          changedFiles: this.options.changedFiles,
          confidenceThreshold: this._blockThreshold,
          modules: { total: 0, passed: 0, failed: 0, skipped: 0 },
          checks: { total: 0, passed: 0, failed: 0, errors: 0, blockingErrors: 0, softErrors: 0, warnings: 0 },
          fixes: { total: 0, details: [] },
          results: [],
          failedModules: [],
          incremental: { fileCount: 0 },
        };
        this.emit('suite:end', summary);
        return summary;
      } else {
        // Note: when rawFiles is non-empty but files is empty (e.g. a deletion-only
        // PR or non-listed file change), do NOT short-circuit to PASSED: stay in
        // incremental mode with an empty file set so alwaysRunList (secrets,
        // ciSecurity, prSize, prQuality, secretRotation) and fakeFixDetector run.
        this._incrementalMode = true;
        this._incrementalFileSet = new Set(resolved.files);
      }
    }

    // Repository path filter (.gatetest.json `paths`): stamped on every
    // module so _collectFiles decides scope in one place; findings from
    // modules with their own lookups are scoped at the runner below.
    this._pathFilter = _readPathFilter(this.config);
    this._pathFilterDropped = 0;
    for (const mod of this.modules.values()) mod._scanPathFilter = this._pathFilter;

    // File-size ceiling: one ledger per run, stamped like the path filter so
    // BaseModule._collectFiles applies it and the summary reports what it
    // refused (src/core/scan-limits.js; .gatetest.json `maxFileSize`).
    this._scanLimits = new ScanLimits({
      // `options.maxFileSizeOverride` is the embedding host's own ceiling (the hosted runner, which hands the
      // engine the changed text files it read past the 1 MiB default, oversize-read.js); never a repository's.
      maxFileSize: this.options.maxFileSizeOverride !== undefined
        ? this.options.maxFileSizeOverride
        : (this.config && typeof this.config.get === 'function' ? this.config.get('maxFileSize') : undefined),
      projectRoot: this._projectRoot,
    });
    for (const mod of this.modules.values()) mod._scanLimits = this._scanLimits;
    // Files each module read through _collectFiles (normalised module -> Set of repo-relative paths); read by the ignore-file usage report.
    this._filesRead = new Map();
    for (const mod of this.modules.values()) mod._filesRead = this._filesRead;

    // Build an absolute-path Set of changed files once per run, then
    // stamp it onto each module so BaseModule._collectFiles can filter.
    // Bigger picture: this is the one wire that turns the whole engine
    // incremental — modules don't need any per-module change to gain
    // the speedup, just to keep using _collectFiles.
    if (
      this.options.diffOnly &&
      Array.isArray(this.options.changedFiles) &&
      this.options.changedFiles.length > 0 &&
      this.config &&
      this.config.projectRoot
    ) {
      const path = require('path');
      const root = this.config.projectRoot;
      const changedAbs = new Set(
        this.options.changedFiles.map((f) => path.resolve(root, f))
      );
      for (const mod of this.modules.values()) {
        mod._incrementalContext = {
          changedFilesAbs: changedAbs,
          changedFilesRel: this.options.changedFiles.slice(),
          projectRoot: root,
        };
      }
    } else if (this.options.diffOnly && Array.isArray(this.options.changedFiles)) {
      // `--diff` with nothing changed is still a diff run. Walking modules keep scanning the tree (an empty
      // set has always meant "no narrowing"), but a module that judges NEW against APPLIED code
      // (src/core/migration-history.js) must not read the whole repo as new: it reads this as an empty set.
      for (const mod of this.modules.values()) mod._emptyDiffScope = true;
    }

    // History checks with no history to read (a one-commit repository, a
    // depth-1 clone) are not run and are reported as not checked — one git
    // call decides it for all of them (src/core/git-history.js, onboarding
    // PR 11: they were 15 s of a 17 s quick run, then passed on nothing).
    const history = historyGate({
      moduleNames: moduleNames || Array.from(this.modules.keys()),
      projectRoot: this._projectRoot,
      runnerOptions: this.options,
      moduleConfigOf: (name) => (this.config && typeof this.config.getModuleConfig === 'function'
        ? this.config.getModuleConfig(name)
        : {}),
    });
    this._historyNotChecked = history.notChecked;
    const modulesToRun = history.run;
    // Every module asked for was a history check that could not run: zero
    // modules ran, and a pass over zero modules is the empty scan above in
    // another shape (review of PR #6493: "Modules: 0/0 passed", "You're
    // good", nothingChecked false). Same flag, so --strict fails it too.
    if (modulesToRun.length === 0 && history.notChecked.length > 0 && !this._nothingChecked) {
      this._nothingChecked = true;
      this._nothingCheckedWhy = NO_MODULE_RAN;
    }
    this._intendedModuleCount = modulesToRun.length;
    this._plannedModules = modulesToRun.slice();

    this.emit('suite:start', { modules: modulesToRun, diffOnly: this.options.diffOnly });

    if (this.options.parallel) {
      await this._runParallel(modulesToRun);
    } else {
      await this._runSequential(modulesToRun);
    }

    this._settleOverridesAcrossDuplicates();

    // Every module that ran found nothing to check or could not check: the
    // run checked nothing, and "You're good" over it is the lie Doctrine 1
    // forbids. Same flag as the empty scan above, so --strict fails it too.
    // A licence-gated module the caller asked for is reported by its own
    // NOT CHECKED verdict (licenseNotChecked, #19550), not by this flag, whose
    // sentences blame --strict.
    const licenseCut = this.results.some((r) => r.licenseNotChecked);
    if (!this._nothingChecked && !licenseCut && this.results.length > 0 && this.results.every((r) => r.status === 'skipped')) {
      this._nothingChecked = true;
      this._nothingCheckedWhy = 'every module that ran had nothing to check or could not check: each is listed as skipped with its reason';
    }

    // Inject AI autoFix closures onto checks that lack one (requires API key + file ref)
    if (this.config && this.config.projectRoot && _aiFix) {
      try { _aiFix.injectAutoFixes(this.results, this.config.projectRoot); } catch { /* error-ok — AI auto-fix injection is an enrichment; the scan result stands without it */ }
    }

    // Auto-fix pass: if enabled, run fixable checks
    if (this.options.autoFix) {
      await this._runAutoFixes();
    }

    const endTime = Date.now();
    const summary = this._buildSummary(startTime, endTime);

    this.emit('suite:end', summary);

    return summary;
  }

  /**
   * Has the whole-run budget already run out? `false` when no budget is
   * set. `this._budgetMs === 0` is a real, valid budget (defer everything
   * that has not started yet) — checked with `=== null`, not truthiness,
   * so a `--budget 0` is not silently treated as "no budget".
   */
  _budgetExhausted() {
    if (this._budgetMs === null) return false;
    return (Date.now() - this._runStartTime) >= this._budgetMs;
  }

  async _runSequential(moduleNames) {
    for (let idx = 0; idx < moduleNames.length; idx++) {
      const name = moduleNames[idx];
      if (this._interrupted) {
        this._interruptedNotStarted.push(name);
        continue;
      }
      if (this._budgetExhausted()) {
        this._budgetDeferredModules.push(name);
        continue;
      }
      const result = await this._runModuleUnlessInterrupted(name);
      if (!result) continue;
      this.results.push(result);

      if (result.status === 'failed' && this.options.stopOnFirstFailure) {
        this._stoppedEarlyModules.push(...moduleNames.slice(idx + 1));
        break;
      }
    }
  }

  async _runParallel(moduleNames) {
    // A bounded pool: at most `options.concurrency` modules in flight (all of
    // them when unset, the historical behaviour). A module is dispatched only
    // after the budget check, so a budget cut leaves exactly the modules that
    // never started in `_budgetDeferredModules`, in suite order (the queue is
    // drained in order, so the deferred set is a suffix of the list, never a
    // scheduling accident). Results keep suite order whatever finishes first.
    const limit = Number.isInteger(this.options.concurrency) && this.options.concurrency > 0
      ? this.options.concurrency : moduleNames.length;
    const slots = new Array(moduleNames.length);
    let next = 0;
    const lane = async () => {
      while (next < moduleNames.length) {
        const i = next++;
        if (this._interrupted) {
          this._interruptedNotStarted.push(moduleNames[i]);
          continue;
        }
        if (this._budgetExhausted()) {
          this._budgetDeferredModules.push(moduleNames[i]);
          continue;
        }
        slots[i] = await this._runModuleUnlessInterrupted(moduleNames[i]);
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, moduleNames.length) }, lane));
    this.results = slots.filter((r) => r !== undefined);
    this._budgetDeferredModules.sort((x, y) => moduleNames.indexOf(x) - moduleNames.indexOf(y));
    this._interruptedNotStarted.sort((x, y) => moduleNames.indexOf(x) - moduleNames.indexOf(y));
  }

  /** One licence resolution per run, shared by every licensed module (also under --parallel). */
  _licenseFor() {
    if (!this._licenseGrant) {
      this._licenseGrant = licensed.resolveEntitlements({
        config: this.config,
        hosted: this.options,
        fetch: this.options.licenseFetch,
        baseUrl: this.options.licenseBaseUrl,
      });
    }
    return this._licenseGrant;
  }

  async _runModule(name) {
    const mod = this.modules.get(name);
    // GT-3.7: a hosted scan tells every module so, and BaseModule then refuses
    // to execute anything but git (src/core/hosted-mode.js).
    // Explicit both ways: `hosted === false` is how a module knows it runs on the operator's own
    // machine (the CLI) and may reach private addresses; undefined (not run by this runner) is
    // treated as hosted by every egress guard.
    if (mod) mod.hosted = require('./hosted-mode').isHosted(this.options);
    // GT-F.105: modules that read repository-committed state (the flaky ledger) take the scan's one trust decision.
    if (mod) mod.untrusted = this._trust.untrusted === true;
    const result = new TestResult(name, {
      sourceCache: this._sourceCache,
      // Use the runner's resolved _blockThreshold (which reflects
      // reportOnly + explicit override + default cascade) rather than
      // the raw options.confidenceThreshold. Otherwise reportOnly's
      // Infinity threshold is silently dropped here and modules still
      // see the default 0.7 threshold.
      blockThreshold: this._blockThreshold,
      ignoreMatcher: this._ignoreMatcher,
      baselineMatcher: this._baselineMatcher,
      acceptRiskMatcher: this._acceptRiskMatcher,
      projectRoot: this._projectRoot,
      confidencePenalties: this._confidencePenalties,
      modelVerdictsBlock: this._modelVerdictsBlock,
      enforceStanding: this._enforceStanding,
      sovereign: this._sovereign,
      standingMode: this._standingMode,
      now: this.options.now,
      severityOverride: this.config && typeof this.config.getModuleConfig === 'function'
        ? (this.config.getModuleConfig(name) || {}).severity
        : null,
    });

    if (!mod) {
      // A name that matches no module ran nothing. It used to be a [SKIP]
      // that left GATE: PASSED over zero checks (`--module doesNotExist`,
      // or an MCP scan_local `modules` typo). It is a failed module now, so
      // the gate blocks: zero work is never a pass (Doctrine #1).
      const loadFailure = this._loadFailures && this._loadFailures.get(name);
      const message = loadFailure
        ? `Module "${name}" ${loadFailure} — NOT CHECKED, nothing was checked`
        : `Module "${name}" not registered — nothing was checked`;
      result.start();
      result.addCheck('module:not-registered', false, { severity: 'error', message });
      result.fail(message);
      // A load failure is the module crashing before it began: same NOT CHECKED
      // plumbing (console, JSON notCheckedModules, SARIF), and the gate closes.
      if (loadFailure) { result.crashed = true; result.loadFailed = true; }
      this.emit('module:end', result);
      return result;
    }

    result.start();
    this.emit('module:start', result);

    // Licensed modules (ADR-011) run only with their entitlement; without it
    // they are NOT CHECKED, never a pass and never an error.
    if (licensed.isLicensed(name)) {
      const grant = await this._licenseFor();
      if (!grant.entitlements.has(licensed.entitlementFor(name))) {
        result.addCheck(`${name}:summary`, true, { severity: 'info', notChecked: true, message: grant.notChecked || licensed.NOT_CHECKED_NO_KEY });
        const verdict = notCheckedVerdict(result.checks);
        result.skip(verdict.reason);
        result.skipKind = verdict.kind;
        result.licenseNotChecked = grant.notChecked || licensed.NOT_CHECKED_NO_KEY;
        result.endTime = Date.now();
        result.duration = result.endTime - result.startTime;
        this.emit('module:end', result);
        return result;
      }
      result.licensedVia = grant.source;
    }

    // Incremental skip / alwaysRun logic
    if (this._incrementalMode && this._incrementalFileSet) {
      const incCfg = (this.config && this.config.config && this.config.config.incremental) || {};
      const skipList = incCfg.skipList || [];
      if (skipList.includes(name)) {
        result.start();
        result.addCheck('incremental:skipped', true, {
          severity: 'info',
          notChecked: true,
          message: `Module "${name}" skipped in incremental mode (full-graph analysis requires full scan)`,
        });
        // Skipped, never passed: it looked at nothing (AUDIT-1 B).
        const incVerdict = notCheckedVerdict(result.checks);
        result.skip(incVerdict.reason);
        result.skipKind = incVerdict.kind;
        result.endTime = Date.now();
        result.duration = result.endTime - result.startTime;
        this.emit('module:end', result);
        return result;
      }
      // alwaysRunList modules run without the file filter (don't inject _incrementalFiles)
    }

    try {
      // Pass diff-mode context and shared single-pass caches to module
      const moduleConfig = Object.create(this.config);
      moduleConfig._runnerOptions = this.options;
      moduleConfig._sourceCache = this._sourceCache;
      moduleConfig._parseIndex = this._parseIndex;
      moduleConfig._plannedModules = this._plannedModules;
      moduleConfig._budgetDeferredModules = this._budgetDeferredModules;
      // deployReadiness reads all prior results to compute the aggregate score
      moduleConfig._allResults = this.results;
      // Incremental: pass file filter to normal modules (not alwaysRunList ones)
      if (this._incrementalMode && this._incrementalFileSet) {
        const incCfg = (this.config && this.config.config && this.config.config.incremental) || {};
        const alwaysRunList = incCfg.alwaysRunList || [];
        if (!alwaysRunList.includes(name)) {
          moduleConfig._incrementalFiles = this._incrementalFileSet;
        }
      }
      const timeoutMs = this._moduleTimeoutMs(name, mod, moduleConfig);
      // Let the module read back the exact wall-clock budget it's racing
      // against, so a module that paces its own work (liveCrawler, #640)
      // can hand back a partial result instead of losing everything to the
      // timeout below.
      moduleConfig._moduleTimeoutMs = timeoutMs;
      // Every inline suppression marker the module tests goes through inline-markers.js `honoured`, which reads
      // this scope: an untrusted scan does not honour it and counts it (AUDIT-1, review blocker 2).
      await _trustContext.runWithMarkerScope(
        { untrusted: this._trust.untrusted === true, module: name, ledger: this._markerLedger },
        () => this._runModuleWithTimeout(name, mod.run(result, moduleConfig), timeoutMs),
      );
      this._scopeResultToChangedFiles(result, name);
      this._scopeResultToPathFilter(result);
      // A defensive second pass, run AFTER every module regardless of how it
      // walked its own files (issue #657: the customer's hypothesis was that
      // a module with its own file lookup, rather than the shared
      // `_collectFiles`, could bypass suppression — TestResult.addCheck
      // already checks every finding as it's added, but it does so before
      // this module's checks have been through `_scopeResultToPathFilter`'s
      // repo-relative normalisation. This sweep re-checks anything the
      // per-check pass left unsuppressed using the same repo-relative path
      // every other scoping step in the runner uses, so no module's walker
      // shape can leave the config's `ignore.paths` globs unapplied.
      this._scopeResultToIgnoreConfig(result);
      // Inline markers from other tools (gitleaks:allow, nosec, ...): trusted scans only.
      _foreignMarkers.applyToResult(result, { read: (f) => this._sourceCache.read(f), trusted: !this._trust.untrusted });

      // Only CONFIDENT errors block — soft errors (below threshold) are
      // surfaced in the report but don't fail the module. Warnings always
      // pass through. This kills the false-positive friction Craig hit
      // on PR #85: doc-string examples and example fixtures still show
      // up, they just don't fail CI.
      if (result.blockingErrorChecks.length > 0) {
        result.fail(
          `${result.blockingErrorChecks.length} error(s): ${result.blockingErrorChecks.map(c => c.name).join(', ')}`
        );
        // The ONLY failure `resettleAfterFindingsChange` may undo.
        result.failedOnFindings = true;
      } else {
        // Nothing to look at, or unable to look: never a green tick (the one
        // definition is src/core/not-checked.js).
        // A run that recorded no check at all proved nothing: skipped, never passed (AUDIT-1 B).
        const verdict = notCheckedVerdict(result.checks) || noChecksVerdict(result.checks);
        if (verdict) {
          result.skip(verdict.reason);
          result.skipKind = verdict.kind;
          result.endTime = Date.now();
          result.duration = result.endTime - result.startTime;
        } else {
          result.pass();
        }
      }
    } catch (err) {
      result.fail(err);
      // A throw is not a finding: reporters must say the module did not finish
      // (NOT CHECKED), whatever it had already recorded before it threw.
      // Every crash closes the gate: what a module recorded before it threw
      // proves nothing about the files it never reached. (Advisory crash
      // handling needs ONE module-level severity definition, e.g. a declared
      // maxSeverity in the registry; the runner has none, so a crash fails closed.)
      result.crashed = true;
    }

    this.emit('module:end', result);
    return result;
  }

  /**
   * An accepted-risk override is a decision about a DEFECT, not about one
   * module's copy of it: once every module has run, extend each active
   * override to the other modules' reports of the same defect (one
   * identity — finding-registry `defectKey`) and settle those modules'
   * pass/fail again. Before this (move 3 audit, 2026-10-15), accepting the
   * one eval() id `--format json` shows left codeQuality's folded copy
   * blocking the gate. Runs after ALL modules because modules finish in
   * any order under --parallel; the matcher alone cannot see a duplicate
   * that has not been reported yet.
   */
  _settleOverridesAcrossDuplicates() {
    if (!this._acceptRiskMatcher || this._acceptRiskOverrides.length === 0) return;
    try {
      const { propagateOverrides } = require('./finding-registry');
      const { modules } = propagateOverrides(this.results, {
        threshold: this._blockThreshold,
        modelVerdictsBlock: this._modelVerdictsBlock,
      });
      if (modules.length === 0) return;
      const touched = new Set(modules);
      for (const result of this.results) {
        if (touched.has(result.module)) result.resettleAfterFindingsChange();
      }
    } catch (err) { // error-ok — never fatal, never silent: the override then covers only the id it names, and the gate stays BLOCKED on the duplicate
      console.error('[GateTest] accepted-risk duplicate settlement failed:', err && err.message ? err.message : err);
    }
  }

  /**
   * Run auto-fixes for all fixable failed checks.
   *
   * Every successful fix is also recorded into the persistent MemoryStore so
   * future scans see this project's auto-fix history. This is what makes
   * memory-aware auto-fix a compounding moat: aiReview and agentic can
   * condition on "GateTest fixed this pattern N times before in this repo"
   * rather than re-suggesting the same fix in a vacuum.
   */
  async _runAutoFixes() {
    let totalFixed = 0;
    const memoryStore = this._getMemoryStoreSafe();
    for (const result of this.results) {
      for (const check of result.failedChecks) {
        if (typeof check.autoFix === 'function') {
          try {
            const fixResult = await check.autoFix();
            if (fixResult && fixResult.fixed) {
              check.passed = true;
              check.autoFixed = true;
              result.addFix(check.name, fixResult.description, fixResult.filesChanged || []);
              totalFixed++;

              if (memoryStore) {
                try {
                  memoryStore.recordFix({
                    checkName: check.name,
                    description: fixResult.description,
                    filesChanged: fixResult.filesChanged || [],
                  });
                } catch {
                  // error-ok — memory recording must never break an otherwise-good fix; the fix itself is already applied and recorded on the check
                }
              }
            }
          } catch (fixErr) {
            // The check stays failed, and the reason the fix could not be
            // applied travels with it — a fixer that threw used to be
            // indistinguishable from one that declined (self-scan 2026-09-13).
            check.autoFixError = (fixErr && fixErr.message) || String(fixErr);
          }
        }
      }

      // Re-evaluate module status after fixes — only confident errors
      // can re-fail the module. Until 2026-10-15 this flipped ANY failed
      // module with no blocking checks to passed, so under --fix a module
      // that crashed (fail(err), zero checks) read as a clean pass.
      result.resettleAfterFindingsChange();
    }

    if (totalFixed > 0) {
      this.emit('autofix:complete', { totalFixed });
    }
  }

  /**
   * Best-effort MemoryStore accessor. Runner never hard-depends on memory
   * being present — if projectRoot or the memory module is missing, fix
   * recording silently no-ops.
   */
  _getMemoryStoreSafe() {
    try {
      const projectRoot = this.config && this.config.projectRoot;
      if (!projectRoot) return null;
      const { MemoryStore } = require('./memory');
      return new MemoryStore(projectRoot);
    } catch {
      return null;
    }
  }

  /**
   * The repo-relative, forward-slash paths a scan was narrowed to
   * (`--diff`, `--since`, `--pr`), or null for a full scan.
   */
  _scopedFileSet() {
    const root = this.config && this.config.projectRoot;
    const rel = (f) => {
      return (root && path.isAbsolute(f) ? repoRelative(root, f) : toPosix(f)).replace(/^\.\//, '');
    };
    if (this.options.diffOnly && Array.isArray(this.options.changedFiles) && this.options.changedFiles.length > 0) {
      return new Set(this.options.changedFiles.map(rel));
    }
    if (this._incrementalMode && this._incrementalFileSet) {
      return new Set(Array.from(this._incrementalFileSet, rel));
    }
    return null;
  }

  /**
   * Hold a narrowed scan to its own promise: only findings in changed files.
   *
   * Measured 2026-09-05 on PR #422: "Mode: diff-only (20 changed files)",
   * and a SARIF with 961 results across 379 files — 945 of them in files the
   * PR never touched. `_collectFiles` honours the changed set, but 22 of the
   * 25 quick-suite modules carry their own copy of the directory walk and
   * never see it, so `--diff` narrowed a handful of modules and reported
   * the rest as if it had narrowed everything. Every pre-existing finding
   * then reached GitHub Code Scanning as something the PR introduced.
   *
   * Filtering here, once, at the seam every module passes through, is the
   * only place the promise can be kept for all of them. Rules:
   *   - a finding with no file (repo-wide, config-level) is kept
   *   - a finding in a changed file is kept
   *   - a finding anchored elsewhere is kept when a changed file caused it —
   *     it names the file in `source` / `related` / its message (cross-file
   *     taint reports at the sink, duplicate-code at the twin)
   *   - modules in `incremental.alwaysRunList` are exempt by configuration
   */
  _scopeResultToChangedFiles(result, moduleName) {
    const scoped = this._scopedFileSet();
    if (!scoped || !result || !Array.isArray(result.checks)) return;
    const incCfg = (this.config && this.config.config && this.config.config.incremental) || {};
    if ((incCfg.alwaysRunList || []).includes(moduleName)) return;

    const root = this.config && this.config.projectRoot;
    const rel = (f) => {
      return (root && path.isAbsolute(f) ? repoRelative(root, f) : toPosix(f)).replace(/^\.\//, '');
    };
    // A changed path cited inside free text: bounded so `a.js` does not
    // match `data.js`, and `src/x.js` still matches `src/x.js:16`.
    const cited = Array.from(scoped, (f) => new RegExp(
      `(?:^|[^\\w/.-])${f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`,
    ));
    const causedByChange = (check) => {
      const text = [check.source, check.related, check.relatedFile, check.otherFile, check.message]
        .filter((v) => typeof v === 'string').join('\n');
      return text.length > 0 && cited.some((re) => re.test(text));
    };

    const before = result.checks.length;
    result.checks = result.checks.filter((check) => {
      if (check.passed) return true;
      const own = check.file || check.filePath;
      if (!own) return true;
      if (scoped.has(rel(own))) return true;
      return causedByChange(check);
    });
    const dropped = before - result.checks.length;
    if (dropped > 0) result.scopedOut = (result.scopedOut || 0) + dropped;
  }

  /**
   * Findings a module reported from outside the repository's path filter
   * (a module with its own lookup rather than _collectFiles). Repo-wide
   * findings (no file) stay. Counted, so the summary can say so.
   */
  _scopeResultToPathFilter(result) {
    if (!this._pathFilter || !result || !Array.isArray(result.checks)) return;
    const root = this.config && this.config.projectRoot;
    const rel = (f) => {
      return (root && path.isAbsolute(f) ? repoRelative(root, f) : toPosix(f)).replace(/^\.\//, '');
    };
    const before = result.checks.length;
    result.checks = result.checks.filter((check) => {
      if (check.passed) return true;
      const own = check.file || check.filePath;
      if (!own) return true;
      return _pathInScope(this._pathFilter, rel(own));
    });
    const dropped = before - result.checks.length;
    if (dropped > 0) {
      result.scopedOut = (result.scopedOut || 0) + dropped;
      this._pathFilterDropped += dropped;
    }
  }

  /**
   * Runner-level safety net for `.gatetestignore` / `.gatetest.json`
   * `ignore` suppression (issue #657), applied after every module returns —
   * so no module's file-walking shape decides whether suppression applies.
   * TestResult.addCheck already marks a match as it is added; this second
   * pass exists because that per-check match runs on whatever `file` string
   * the module happened to report (absolute, backslashed, already-relative),
   * while a hand-written `.gatetestignore` / `ignore.paths` glob is written
   * against the repo-relative, posix form. Re-normalising and re-checking
   * here — the SAME repo-relative conversion `_scopeResultToPathFilter`
   * uses two lines above — closes that gap without a second matcher
   * (Doctrine #4: `ignore-file.js` is still the only parser).
   */
  _scopeResultToIgnoreConfig(result) {
    if (!this._ignoreMatcher || !result || !Array.isArray(result.checks)) return;
    const root = this.config && this.config.projectRoot;
    const rel = (f) => {
      return (root && path.isAbsolute(f) ? repoRelative(root, f) : toPosix(f)).replace(/^\.\//, '');
    };
    for (const check of result.checks) {
      if (check.passed || check.suppressed) continue;
      const own = check.file || check.filePath;
      if (!own) continue;
      const finding = { module: result.module, ruleKey: check.name, name: check.name, file: rel(own) };
      const kind = typeof this._ignoreMatcher.matchKind === 'function'
        ? this._ignoreMatcher.matchKind(finding)
        : (this._ignoreMatcher.matches(finding) ? 'moduleRule' : null);
      if (kind) {
        check.suppressed = true;
        check.suppressReason = 'gatetestignore';
        check.suppressKind = kind;
      }
    }
  }

  /**
   * Get list of files changed relative to the merge-base with the default branch.
   */
  _getChangedFiles() {
    const { gitSync, isHosted } = require('./hosted-mode');
    const { resolveDiffBase } = require('./diff-base');
    const projectRoot = (this.config && this.config.projectRoot) || process.cwd();
    // GT-3.11: every git call here goes through the hosted guard, `hosted` explicit.
    const hosted = isHosted(this.options);
    const opts = { hosted, encoding: 'utf-8', cwd: projectRoot, stdio: ['pipe', 'pipe', 'pipe'] };
    try {
      // The base is ONE decision shared with prSize and fakeFixDetector
      // (src/core/diff-base.js): explicit, --since/--pr, a merge-queue
      // base, GITHUB_BASE_REF, origin/main — a local `main` only when no
      // origin exists. Before this the runner asked for local `main` first
      // and fell back to HEAD~1 on CI, where a PR checkout has no `main`.
      const base = resolveDiffBase({ projectRoot, incrementalSince: this.options.incrementalSince, hosted });
      const diff = gitSync(['diff', '--name-only', base ? base.mergeBase : 'HEAD~1'], opts).trim();

      // Also include staged and unstaged changes
      const staged = gitSync(['diff', '--cached', '--name-only'], opts).trim();

      const unstaged = gitSync(['diff', '--name-only'], opts).trim();

      const allChanged = new Set([
        ...diff.split('\n').filter(Boolean),
        ...staged.split('\n').filter(Boolean),
        ...unstaged.split('\n').filter(Boolean),
      ]);

      return Array.from(allChanged);
    } catch {
      return null; // Fall back to full scan
    }
  }

  /**
   * Resolve the set of source files changed since a given git ref.
   * Returns { files: string[] } on success (may be empty) or { error: string }
   * on failure (bad ref, not a git repo, etc.).
   */
  _resolveIncrementalFiles(ref) {
    const { gitSync, isHosted } = require('./hosted-mode');
    const { isSafeRevision } = require('./diff-base');
    const projectRoot = (this.config && this.config.projectRoot) || process.cwd();
    // A ref from --since/--pr that git would read as an option (`--output=…`).
    if (!isSafeRevision(ref)) return { error: `unsafe ref ignored: ${JSON.stringify(String(ref).slice(0, 60))} is not a plain branch, tag or sha` };
    try {
      const raw = gitSync(['diff', '--name-only', ref, 'HEAD'], {
        hosted: isHosted(this.options),
        encoding: 'utf-8',
        cwd: projectRoot,
        stdio: ['pipe', 'pipe', 'pipe'],
      }).trim();

      const sourceExts = new Set(
        (this.config &&
          this.config.config &&
          this.config.config.incremental &&
          this.config.config.incremental.sourceExtensions) || [],
      );

      const rawFiles = raw.split('\n').filter(Boolean);
      const files = rawFiles
        .filter((rel) => {
          if (!sourceExts.size) return true;
          const ext = path.extname(rel).toLowerCase() || path.basename(rel).toLowerCase();
          return sourceExts.has(ext) || sourceExts.has(path.basename(rel).toLowerCase());
        })
        .map((rel) => path.resolve(projectRoot, rel))
        .filter((abs) => fs.existsSync(abs));

      return { files, rawFiles };
    } catch (err) {
      return { error: err.message || String(err) };
    }
  }

  _buildSummary(startTime, endTime) {
    // Issue #767: one whole-tree count of paths skipped by .gitignore /
    // the built-in build-output name set, done ONCE per summary rather than
    // once per module walk (BaseModule._collectFiles already applies the
    // same matcher per-module for the actual filtering — this is reporting
    // only, so it must not multiply the number by how many modules ran).
    const { includeIgnoredFiles, countIgnoredFiles } = require('./gitignore');
    // A crawl runs against a live URL and reads no repository file: walking the working directory's ignore tree
    // would be slow (a checkout with worktrees beside it is tens of GB) and the count would describe files nobody
    // scanned. It is reported as not counted, never as 0 (Doctrine #1).
    const noRepoFiles = this.options.noRepositoryFileSet === true;
    const gitignoreSkipCount = (!noRepoFiles && !includeIgnoredFiles() && this.config && this.config.projectRoot)
      ? countIgnoredFiles(this.config.projectRoot)
      : 0;

    const inlineTally = _inlineMarkers.runTally(this._markerLedger, this.results);
    const passed = this.results.filter(r => r.status === 'passed');
    const failed = this.results.filter(r => r.status === 'failed');
    // Modules that threw: named NOT CHECKED beside the verdict. They close the gate like any failed module.
    // A module whose file would not load never ran: it is listed (`loadFailed`) and closes the gate, but is
    // not one of the "N modules" that ran (modules.total / modules.failed below).
    const notCheckedModules = failed.filter(r => r.crashed === true).map(r => ({
      module: r.module,
      error: String(r.error),
      ...(r.loadFailed === true ? { loadFailed: true } : {}),
    }));
    const notLoadedCount = notCheckedModules.filter(m => m.loadFailed === true).length;
    const skipped = this.results.filter(r => r.status === 'skipped');
    // Modules that could not look here (not_checked, not "nothing of this kind"): named beside the verdict so a
    // clean run that skipped one is never read as "everything passed" (Doctrine 1 and 6).
    // A module that ran but could not look at part of its job says so with a passing info check marked
    // `notChecked: true, partial: true` (src/core/not-checked.js). Skipped modules are listed above already; the rest
    // are listed here too, so a green or warning-only module is never read as "everything checked" (Doctrine 1 and 6).
    const partialNotChecked = this.results
      .filter(r => r.status !== 'skipped' && r.crashed !== true)
      .flatMap(r => (Array.isArray(r.checks) ? r.checks : [])
        .filter(c => c && c.notChecked === true && c.partial === true && c.passed !== false)
        .map(c => ({ module: r.module, reason: String(c.message || c.name), kind: 'partial' })));
    const skippedNotChecked = skipped.filter(r => r.skipKind === 'not_checked').map(r => ({ module: r.module, reason: String(r.error) })).concat(partialNotChecked);

    const totalChecks = this.results.reduce((sum, r) => sum + r.checks.length, 0);
    const passedChecks = this.results.reduce((sum, r) => sum + r.passedChecks.length, 0);
    const failedChecks = this.results.reduce((sum, r) => sum + r.failedChecks.length, 0);
    const totalErrors = this.results.reduce((sum, r) => sum + r.errorChecks.length, 0);
    // The duplicate fold (src/core/confidence.js `foldBlockingChecks`, the
    // one definition the corpus and the finding registry also use): several
    // modules reporting the SAME defect on one line count once. Every
    // module's finding stays in its result; the folded ones are stamped
    // `foldedInto` the primary's id and listed in `blockingFolds`. A fold
    // never empties a non-empty count (a group keeps its primary), so it
    // never turns BLOCKED into PASSED.
    const blockingEntries = [];
    for (const r of this.results) {
      for (const c of r.blockingErrorChecks) blockingEntries.push({ id: `${r.module}:${c.name}`, module: r.module, check: c });
    }
    const blockingFold = foldBlockingChecks(blockingEntries);
    blockingEntries.forEach((e, i) => {
      const p = blockingFold.primaryOf[i];
      if (p === -1) delete e.check.foldedInto;
      else e.check.foldedInto = blockingEntries[p].id;
    });
    const totalBlockingBeforeFold = blockingEntries.length;
    const totalBlockingErrors = totalBlockingBeforeFold - blockingFold.count;
    // Blocking split by verdictSource (the Fifty, move 14) — "deterministic /
    // model-judged blocking" in the console summary. Model-judged blocking
    // is 0 unless `gate.modelVerdictsBlock` is on, since `blockingErrorChecks`
    // already excludes model findings by default. A model-judged finding
    // never folds, so every fold comes off the deterministic side.
    const totalDeterministicBlocking = this.results.reduce(
      (sum, r) => sum + r.blockingErrorChecks.filter(c => c.verdictSource !== 'model').length, 0,
    ) - blockingFold.count;
    const totalModelJudgedBlocking = totalBlockingErrors - totalDeterministicBlocking;
    const totalSoftErrors = this.results.reduce(
      (sum, r) => sum + r.softErrorChecks.length, 0,
    );
    const totalReportedErrors = this.results.reduce(
      (sum, r) => sum + r.standingReportedChecks.length, 0,
    );
    const totalModelJudged = this.results.reduce(
      (sum, r) => sum + r.modelJudgedChecks.length, 0,
    );
    // Model-judged findings that WOULD block under a stricter policy —
    // `wouldBlock` preserved even though the gate did not act on it.
    const totalModelJudgedWouldBlock = this.results.reduce(
      (sum, r) => sum + r.modelJudgedChecks.filter(c => c.wouldBlock === true).length, 0,
    );
    const totalWarnings = this.results.reduce((sum, r) => sum + r.warningChecks.length, 0);
    // Sub-counts of the warning pile — reported, never subtracted from it.
    const totalSoftWarnings = this.results.reduce((sum, r) => sum + r.softWarningChecks.length, 0);
    const totalFlywheelSoftened = this.results.reduce(
      (sum, r) => sum + r.flywheelSoftenedChecks.length, 0,
    );
    const totalDemoted = this.results.reduce(
      (sum, r) => sum + r.demotedChecks.length, 0,
    );
    const totalInfoFindings = this.results.reduce((sum, r) => sum + r.infoFindingChecks.length, 0);
    const totalFixes = this.results.reduce((sum, r) => sum + r.fixes.length, 0);
    const totalBaselined = this.results.reduce(
      (sum, r) => sum + r.checks.filter(c => c.suppressReason === 'baseline').length, 0,
    );
    // `.gatetestignore` + `.gatetest.json` `ignore` (array or `{paths:[]}`)
    // suppressions, combined — issue #657 asked for one visible count so a
    // customer whose config suppresses findings can see it actually took.
    // Printed by the CLI (bin/gatetest.js), not here: this file is scanned
    // by codeQuality's `console.log` forbidden pattern (it is not in that
    // module's `excludePaths`), so the runner only carries the number on
    // the summary and the CLI is the one thing allowed to print it.
    const totalIgnoreSuppressed = this.results.reduce(
      (sum, r) => sum + r.checks.filter(c => c.suppressReason === 'gatetestignore').length, 0,
    );

    // Distinct module:ruleKey pairs the user silenced via .gatetestignore.
    // This is the noise model's missing input (KI #76): putting a rule in
    // .gatetestignore IS the user declaring it a false positive, so it is the
    // dismissal signal `persistent-memory.recordSuppression` always wanted and
    // never received — it had zero callers, so computePenalties() could only
    // ever return {}.
    //
    // Deliberately EXCLUDES suppressReason === 'baseline': a baselined finding
    // means "real, fix it later", not "wrong". Counting it would soften modules
    // for being accurate.
    //
    // Deduped per scan so one noisy file can't inflate the count — the signal
    // is "the user silenced this rule", once per run, regardless of hit count.
    // What the ignore lines did this run (null when the file was not applied).
    let ignoreUsage = null;
    if (this._ignoreMatcher && typeof this._ignoreMatcher.usage === 'function' && _ignoreFile) {
      const norm = _ignoreFile.normToken;
      const known = new Set([...Object.keys(require('./registry').BUILT_IN_MODULES), ...this.results.map((r) => r.module)].map(norm));
      ignoreUsage = this._ignoreMatcher.usage(known, new Set(this.results.map((r) => norm(r.module))), this._filesRead);
    }
    const suppressedRules = [];
    {
      const seen = new Set();
      for (const r of this.results) {
        for (const c of r.checks) {
          if (c.suppressReason !== 'gatetestignore') continue;
          // Only a rule that NAMES the module is evidence about that module.
          // A bare `path/**` exclude says "this directory is not real code"
          // and implies nothing about accuracy — counting it softened
          // 555 findings across 8 accurate modules on this very repo,
          // purely because two ignore lines were directory excludes.
          if (c.suppressKind && c.suppressKind !== 'moduleRule') continue;
          const module = r.module;
          const ruleKey = _ruleIdentity(c);
          if (!module || !ruleKey) continue;
          const key = `${module}:${ruleKey}`;
          if (seen.has(key)) continue;
          seen.add(key);
          suppressedRules.push({ module, ruleKey });
        }
      }
    }

    // Accepted-risk overrides that applied to at least one finding this run
    // (move 3, docs/LAUNCH_BOARD.md) — active or expired, deduped by id.
    // Never derived from `this._acceptRiskOverrides` directly: only an
    // override that actually matched a real finding is worth reporting,
    // same reasoning as `suppressedRules` above.
    const acceptedRiskOverrides = [];
    {
      const byId = new Map();
      for (const r of this.results) {
        for (const c of r.checks) {
          if (c.suppressed) continue;
          const applied = c.overriddenBy || c.expiredOverride;
          if (!applied) continue;
          const existing = byId.get(applied.id);
          if (existing) {
            existing.findings++;
            if (!existing.modules.includes(r.module)) existing.modules.push(r.module);
            continue;
          }
          const entry = {
            id: applied.id,
            reason: applied.reason || null,
            by: applied.by || null,
            until: applied.until || null,
            // Where `until` came from (src/core/accept-risk.js
            // UNTIL_SOURCES): 'explicit', 'default' (90 days, printed),
            // 'legacy-default' (90 days after `created`, warned) or
            // 'undated' (warned every run — the one never-expiring case).
            untilSource: applied.untilSource || (applied.until ? 'explicit' : 'undated'),
            created: applied.created || null,
            expired: Boolean(c.expiredOverride),
            // Every finding this record covered, across modules — the id
            // it names AND the duplicates it reached (propagateOverrides).
            findings: 1,
            modules: [r.module],
          };
          byId.set(applied.id, entry);
          acceptedRiskOverrides.push(entry);
        }
      }
    }

    // Flaky-test ledger (launch move 6, src/core/flaky-ledger.js). The unit
    // test module attaches `flaky[]` (every measured-flaky test that failed
    // this run, with its state: quarantined / expired / off / unaccounted) and
    // `flake` (the flake rate) to its ledger check. A quarantined failure is a
    // warning, never hidden — it is listed here, in the JSON and in the PR
    // comment. `flake` is `measured: false` with a reason when nothing could
    // be recorded, never a made-up 0%.
    const flaky = [];
    let flake = { measured: false, rate: null, flakyTests: 0, quarantined: 0, expired: 0, tests: 0, runs: 0, state: 'not-run', reason: 'the unit tests were not run in this scan' };
    for (const r of this.results) {
      for (const c of r.checks) {
        if (Array.isArray(c.flaky)) flaky.push(...c.flaky);
        if (c.flake && typeof c.flake === 'object') flake = c.flake;
      }
    }

    // Baseline capture (`gatetest --baseline`) — snapshot the full current
    // failure surface so future runs only fail on NEW findings.
    let baselineInfo = null;
    if (this._captureBaseline) {
      try {
        const baseline = require('./baseline');
        const captured = baseline.capture(this.results, this._projectRoot);
        baselineInfo = { captured: captured.count, path: captured.path, byModule: captured.byModule || {} };
      } catch (err) {
        baselineInfo = { error: err.message || String(err) };
      }
    } else if (this._baselineMatcher) {
      baselineInfo = {
        active: true,
        fingerprints: this._baselineMatcher.count,
        suppressed: totalBaselined,
        capturedAt: this._baselineMatcher.capturedAt,
      };
    }

    // GATE DECISION: only CONFIDENT errors block. Failed modules block
    // unconditionally (runtime exceptions, module crashes). Soft errors
    // are visible in the report but don't fail the gate.
    const nothingChecked = this._nothingChecked === true;
    // Whole-run budget (move 4): deferred modules never entered
    // `this.results`, so a blocking finding in a module that DID run still
    // blocks. What a budget cut can never be is PASSED — zero modules run is
    // NOT_CHECKED, some run is PARTIAL (src/core/gate-status.js, the one
    // decision; 2026-10-15: `--budget 0` over a blocking eval() printed gluecron:allow-static-scan — comment naming the fixture, not code
    // "GATE: PASSED" and exited 0). Under --strict a budget cut is a USAGE
    // failure (exit 2) — src/core/json-output.js `scanExitCode`.
    const budgetDeferredCount = this._budgetDeferredModules.length;
    const budgetLimited = budgetDeferredCount > 0;
    // A kill is a cut of its own (never folded into the budget numbers): the
    // verdict counts it, `summary.interrupted` states it. Modules skipped due
    // to `--stop-first` also count as a cut so auto-fix or GATETEST_ADMIN=1
    // can never turn an incomplete run into PASSED.
    const stoppedEarlyCount = this._stoppedEarlyModules ? this._stoppedEarlyModules.length : 0;
    const cutCount = budgetDeferredCount + this._interruptedCount() + stoppedEarlyCount;
    const strictEmpty = nothingChecked && this.options.strict === true;
    const strictConfigError = Boolean(this.options.strict === true && this.config && this.config.parseError);
    // Report-only (the flag, or an active --report-only-until window) never
    // made a verdict: the block threshold was Infinity, so
    // `totalBlockingErrors` is 0 by construction. Saying PASSED there is
    // the lie issue #842 DR-a reported — `gateStatus: "PASSED"` above 1,974
    // errors. REPORT_ONLY is the third value (src/core/report-schema.js);
    // exit code stays 0 (json-output.js `blocksGate`). A crashed module is
    // still BLOCKED — that is GateTest failing, not a finding.
    const reportOnlyActive = this.options.reportOnly === true || this._reportOnlyUntilActive;
    const gateOpen = failed.length === 0 && totalBlockingErrors === 0 && !strictEmpty && !strictConfigError;
    const rawGateStatus = resolveGateStatus({
      gateOpen,
      reportOnly: reportOnlyActive,
      modulesRan: this.results.length,
      budgetDeferred: cutCount,
    });

    // KI #107 — admin softening, opt-in only, via `GATETEST_ADMIN=1` in the
    // environment of THIS run. `.gatetest.json`'s `admin`/`owner` keys are
    // read by other consumers (see config.js KNOWN_ROOT_KEYS) and never by
    // this decision — see src/core/admin-override.js for why. Never silent:
    // a loud notice here, and `adminOverride`/`rawGateStatus` on the summary
    // for every reporter (Forbidden #16).
    const adminOverride = require('./admin-override');
    const adminOverrideActive = rawGateStatus === 'BLOCKED' && adminOverride.isRequested();
    if (adminOverrideActive) {
      console.error(adminOverride.notice({ totalBlockingErrors, failedModules: failed.length }));
    }
    // Softening opens the gate; it never un-cuts a budget. The softened
    // verdict goes through the same one decision with `gateOpen: true`, so a
    // budget-limited run lands on PARTIAL / NOT_CHECKED, never PASSED
    // (review of PR #6491, head 37be6efe: GATETEST_ADMIN=1 --budget 0
    // --strict printed "GATE: PASSED (budget-limited ...)" and exited 0).
    let gateStatus = adminOverrideActive
      ? resolveGateStatus({ gateOpen: true, reportOnly: reportOnlyActive, modulesRan: this.results.length, budgetDeferred: cutCount })
      : rawGateStatus;

    // #19550: a licensed module the caller asked for (--module noSlop, or the
    // suite named after its entitlement) that could not run is NOT CHECKED, never
    // PASSED. A real blocking finding elsewhere still BLOCKS.
    const required = licensed.requiredLicensedModules({ suite: this.options.suite, moduleName: this.options.moduleName, requestedModules: this.options.requestedModules });
    const licenseNotChecked = this.results
      .filter((r) => r.licenseNotChecked && required.includes(r.module))
      .map((r) => ({ module: r.module, reason: r.licenseNotChecked }));
    if (licenseNotChecked.length > 0 && gateStatus !== 'BLOCKED') gateStatus = 'NOT_CHECKED';
    // AUDIT-1 C: a licensed module the caller did NOT ask for by name that sits in the suite they
    // chose (full, nuclear, standard) and did not run for lack of an entitlement is listed as not
    // checked, with its reason, in `summary.licensedNotRun`. It changes neither the verdict nor the
    // exit code (README: "reports 'not checked' and the exit code is unaffected"): a customer without
    // a key must not turn red, or PARTIAL, because a paid module joined the suite. Only a licensed
    // module REQUESTED by name or by its own suite (above) is NOT_CHECKED.
    // A HOSTED run is chosen by the platform; its entitlement is the tier's and is reported through
    // `entitlementMeta` / the comment footer, so nothing is listed here for it.
    const licensedNotRun = require('./hosted-mode').isHosted(this.options) ? [] : this.results
      .filter((r) => r.licenseNotChecked && !required.includes(r.module))
      .map((r) => ({ module: r.module, reason: r.licenseNotChecked }));

    // Finding registry: one defect = one finding across modules, ranked by
    // blocking → severity → confidence. Counts above are UNTOUCHED (the gate
    // already decided); reporters use `findings`/`findingSummary` to show
    // the ranked, deduped view and to say how many duplicates were folded
    // and how many low-confidence errors were held back (2026-08-18).
    // Budget-deferred modules (move 4) reuse SUITE_DEFERRALS's exact shape —
    // {module, reason, runsIn} — so every consumer that already renders
    // `summary.deferred` (console, JSON, the PR comment) shows these too,
    // with no second code path to keep honest.
    const budgetDeferredEntries = this._budgetDeferredModules.map((module) => ({
      module,
      reason: this._deferralReason(module),
      runsIn: 'a run without --budget, or a higher one',
    }));
    const interruptedEntries = [...this._interruptedRunning, ...this._interruptedNotStarted].map((module) => ({
      module,
      reason: this._deferralReason(module),
      runsIn: 'a run that is not interrupted',
    }));
    const deferred = [...(this.options.deferredModules || []), ...(this._historyNotChecked || []), ...budgetDeferredEntries, ...interruptedEntries];

    // Top-5 slowest modules (move 4) — per-module timing already exists
    // (TestResult.duration, printed since #644/#650); this is just the
    // sorted shortlist so a customer sees where the time went without
    // scanning the full per-module dump.
    const slowestModules = topSlowestModules(this.results);

    const resultsJson = this.results.map(r => r.toJSON());
    let findings = [];
    let findingSummary = null;
    try {
      const registry = require('./finding-registry');
      registry.annotateDuplicates(resultsJson, {
        threshold: this._blockThreshold,
        modelVerdictsBlock: this._modelVerdictsBlock,
      });
      findings = registry.normalizeFindings(resultsJson, {
        threshold: this._blockThreshold,
        modelVerdictsBlock: this._modelVerdictsBlock,
      });
      findingSummary = registry.summarizeFindings(findings);
    } catch (err) { // error-ok — the registry is a presentation layer; a bug in it must never break a scan
      console.error('[GateTest] finding registry failed:', err && err.message ? err.message : err);
    }

    // GT-F.93: what the repository's committed softening hid, from the marks
    // the runner already set (no second pass over the sources). Only a trusted
    // run hid anything; the public comment re-lists it.
    let suppressedInfo = null;
    if (!this._trust.untrusted) {
      try {
        suppressedInfo = require('./finding-registry').suppressedFindings(resultsJson, {
          threshold: this._blockThreshold,
          modelVerdictsBlock: this._modelVerdictsBlock,
        });
      } catch (err) { // error-ok — a presentation layer; the owner's verdict never depends on it, and the record then says nothing was listed
        console.error('[GateTest] suppressed-findings list failed:', err && err.message ? err.message : err);
      }
    }

    // Root cause on every red run (Launch Board move 12 / complaint C21): a
    // BLOCKED verdict says WHY, WHICH COMMIT, and HOW TO REPLAY — one
    // classifier (src/core/root-cause.js), never computed on a PASSED run.
    let rootCause = null;
    if (gateStatus === 'BLOCKED') {
      try {
        rootCause = require('./root-cause').buildRootCause({
          results: resultsJson,
          failedModules: failed.map(r => ({ module: r.module, error: String(r.error), failedChecks: r.failedChecks, crashed: r.crashed === true })),
          diffOnly: this.options.diffOnly,
          changedFiles: this.options.changedFiles,
          confidenceThreshold: this._blockThreshold,
          projectRoot: this._projectRoot,
          suite: this.options.suite || null,
          moduleName: this.options.moduleName || null,
          env: process.env,
          hosted: require('./hosted-mode').isHosted(this.options),
        });
      } catch (err) { // error-ok — root-cause is a presentation layer; a bug in it must never break a scan
        console.error('[GateTest] root-cause classification failed:', err && err.message ? err.message : err);
      }
    }

    return {
      rootCause,
      gateStatus,
      ...(licenseNotChecked.length ? { licenseNotChecked } : {}),
      ...(licensedNotRun.length ? { licensedNotRun } : {}),
      // KI #107: the pre-override verdict and whether admin softening was
      // applied — always present so no reporter can show "PASSED" with no
      // trace that a blocking result was overridden (Forbidden #16).
      rawGateStatus,
      adminOverride: adminOverrideActive,
      // Gate policy (the Fifty, move 14): whether a model-judged finding is
      // allowed to block on its own. Always present so a reporter can say
      // "N model-judged finding(s) would block under a stricter policy"
      // without guessing which policy actually ran.
      modelVerdictsBlock: this._modelVerdictsBlock,
      // Onboarding mode (move 15): true when the gate is advisory THIS run —
      // either `--report-only` or an active `--report-only-until` window
      // (constructor resolves precedence + the --strict override). Every
      // reporter must say so — Doctrine #6, a pass under a fallback never
      // wears the green tick silently.
      reportOnly: reportOnlyActive,
      // Full resolution of `--report-only-until` / `.gatetest.json`
      // `reportOnlyUntil`, or null when neither was set. `active` already
      // accounts for `--strict`; `overriddenByStrict` says so explicitly so
      // a reporter can explain a BLOCKED gate under a still-future date.
      reportOnlyUntil: (this._reportOnlyUntil && this._reportOnlyUntil.valid)
        ? {
            date: this._reportOnlyUntil.date,
            active: this._reportOnlyUntilActive,
            expired: this._reportOnlyUntil.expired,
            daysLeft: this._reportOnlyUntil.daysLeft,
            overriddenByStrict: this._reportOnlyUntil.active && !this._reportOnlyUntilActive,
          }
        : null,
      // No source file under the root: every module passed by default.
      // Reporters print it beside the verdict; the JSON carries it so no
      // consumer can read an empty scan as a clean one. `strict` turns it
      // into the verdict itself (see the gate decision above).
      nothingChecked,
      // Why, when it is not the default (no source file under the root):
      // reporters print this sentence instead of naming the root.
      nothingCheckedWhy: nothingChecked ? (this._nothingCheckedWhy || null) : null,
      // True only when --strict on an empty tree is what closed the gate,
      // so a surface never blames --strict for a verdict it did not decide
      // (src/core/gate-status.js `emptyScanVerdictLine`).
      emptyScanStrict: strictEmpty && failed.length === 0 && totalBlockingErrors === 0,
      projectRoot: this._projectRoot,
      findings,
      findingSummary,
      // Modules this suite deliberately did not run (SUITE_DEFERRALS) PLUS
      // modules the whole-run --budget cut off before they started. Always
      // an array. Carried on the summary so no consumer can present a
      // deferred/budget-limited run as exhaustive — Forbidden #16.
      deferred,
      // Move 4 — whole-run --budget. `budgetLimited` is the one flag every
      // consumer checks before trusting a green verdict; the PASSED case
      // still says so out loud (console-reporter appends the note to the
      // banner) rather than reading identically to a full, unlimited run.
      budgetLimited,
      budgetDeferredCount,
      // The kill (SIGTERM / SIGINT) as data, or null: which signal, the
      // module(s) in flight and the modules that never started. Separate from
      // `budget`, which stays about --budget alone.
      interrupted: this._interruptedSummary(),
      // The budget cut as data, so a script never has to parse `reason`
      // strings or tell budget deferrals from suite ones: null when no
      // --budget was set, else the seconds, how many modules the run meant
      // to start, how many ran, and exactly which ones never started.
      // Always present (2026-11-20): a run with no time budget says so with
      // `seconds: null` and reports intended / ran like a cut one, so a
      // complete run can state that it was complete (Doctrine 1/6). Presence
      // is NOT a cut: every reader judges a cut by `deferredCount > 0`.
      budget: {
        seconds: this._budgetMs === null ? null : this._budgetMs / 1000,
        intended: typeof this._intendedModuleCount === 'number' ? this._intendedModuleCount : this.results.length,
        ran: this.results.length,
        deferredCount: budgetDeferredCount,
        deferred: this._budgetDeferredModules.slice(),
      },
      // Tree coverage (src/core/tree-coverage.js): non-null only when this run
      // was given a tree declared incomplete (a hosted scan over a capped file
      // read). Absence findings were then reported as not checked, not filed.
      coverage: require('./tree-coverage').publicCoverage(this.options),
      slowestModules,
      // KI #112 (issue #633): `.gatetest.json` keys nothing reads used to be
      // a stderr-only warning, invisible to `--format json` and the PR
      // comment. `null` (never emitted) when the config has none — a
      // three-state, never-blocking, printed-once-per-run finding
      // (src/core/config.js `getUnknownKeysCheck` — one definition).
      configCheck: (this.config && typeof this.config.getUnknownKeysCheck === 'function')
        ? this.config.getUnknownKeysCheck()
        : null,
      timestamp: new Date().toISOString(),
      duration: endTime - startTime,
      diffOnly: this.options.diffOnly,
      changedFiles: this.options.changedFiles,
      // Test-impact selection per test-running module (`--diff`): which test
      // files ran, which were not run, and why the full set ran when it did.
      // Null when no module narrowed its tests (a full scan, or no runner).
      testImpact: _testImpactOf(resultsJson),
      // Air-gapped mode (src/core/offline.js): nothing left the machine.
      offline: _isOffline(),
      // The repository's path filter, so every report can say what was
      // deliberately out of scope (Doctrine §6). Null when none is set.
      pathFilter: this._pathFilter
        ? { include: this._pathFilter.raw.include, exclude: this._pathFilter.raw.exclude, findingsDropped: this._pathFilterDropped }
        : null,
      // Issue #767 — three-state, never silent (Doctrine #1): null when
      // nothing was skipped or --include-ignored was passed, a count
      // otherwise, so the console/JSON summary can say gitignored paths
      // were deliberately out of scope rather than leaving it unsaid.
      gitignoreSkip: noRepoFiles
        ? { count: null, notCounted: NOT_COUNTED_NO_REPO_SCAN }
        : (gitignoreSkipCount > 0 ? { count: gitignoreSkipCount } : null),
      confidenceThreshold: this._blockThreshold,
      incremental: this._incrementalMode
        ? { fileCount: this._incrementalFileSet ? this._incrementalFileSet.size : 0 }
        : null,
      baseline: baselineInfo,
      // GT-F.93: whether committed softening was believed, and how much of it
      // was applied (trusted) or present and not applied (untrusted).
      trust: _trustContext.buildTrustRecord(this._trust, this._notApplied ? { ...this._notApplied, inlineMarker: inlineTally.notHonoured.reduce((n, m) => n + m.count, 0) } : {
        ignore: totalIgnoreSuppressed,
        baseline: totalBaselined,
        acceptedRisks: acceptedRiskOverrides.filter(o => !o.expired).reduce((n, o) => n + o.findings, 0),
        noise: totalFlywheelSoftened,
        flaky: flaky.filter(f => f && f.state === 'quarantined').length,
      }, suppressedInfo, _foreignMarkers.summarize(this.results), [...this._configWithheld, ...this._customWithheld], configPending(this), inlineTally),
      suppressedRules,
      // Lines of .gatetestignore / .gatetest.json `ignore` that parsed to no
      // valid pattern (src/core/ignore-file.js). They suppress NOTHING; this
      // is how the user finds out (Doctrine #1 — a dead ignore line must not
      // look like a live one). Always an array.
      // Files the size ceiling kept out of the scan, each with the sentence
      // "not checked: <path> (<size>) exceeds <limit>" (Doctrine #1 / #6 — a
      // file that was not read must not read as a file that was clean).
      // `fileSizeLimit` says which ceiling applied and where it came from.
      notChecked: this._scanLimits ? this._scanLimits.notChecked() : [],
      fileSizeLimit: this._scanLimits
        ? { bytes: Number.isFinite(this._scanLimits.maxFileBytes) ? this._scanLimits.maxFileBytes : null, source: this._scanLimits.source, warning: this._scanLimits.warning }
        : null,
      // `ignoreFile` is the same story as one object: how many lines, how many
      // did something this run, and every line that did not (parse failure,
      // unknown module, matched nothing). `ignoreWarnings` carries those lines
      // to every reporter; null when the scan did not apply the file.
      ignoreWarnings: ignoreUsage ? ignoreUsage.warnings : [],
      ignoreNotJudged: ignoreUsage ? ignoreUsage.notJudged : [],
      ignoreFile: ignoreUsage ? { path: '.gatetestignore', lines: ignoreUsage.lines, applied: ignoreUsage.applied, warnings: ignoreUsage.warnings, notApplied: ignoreUsage.notApplied, notJudged: ignoreUsage.notJudged } : null,
      overrides: acceptedRiskOverrides,
      flaky,
      flake,
      modules: {
        total: this.results.length - notLoadedCount,
        passed: passed.length,
        failed: failed.length - notLoadedCount,
        skipped: skipped.length,
        notLoaded: notLoadedCount,
      },
      checks: {
        total: totalChecks,
        passed: passedChecks,
        failed: failedChecks,
        errors: totalErrors,
        blockingErrors: totalBlockingErrors,
        // The duplicate fold: blocking reports before it, and how many were
        // folded into another module's report of the same defect (listed,
        // with module and rule, in `summary.blockingFolds`).
        blockingErrorsBeforeFold: totalBlockingBeforeFold,
        blockingFolded: blockingFold.count,
        // Blocking split by verdictSource (the Fifty, move 14) — the
        // console prints these as "N deterministic, M model-judged blocking".
        blockingErrorsDeterministic: totalDeterministicBlocking,
        blockingErrorsModelJudged: totalModelJudgedBlocking,
        softErrors: totalSoftErrors,
        // ADR-034: errors of rules that have not earned blocking (report-first).
        reportedErrors: totalReportedErrors,
        // Model-judged findings that failed — never blocking by default
        // (verdictSource === 'model'); `modelJudgedWouldBlock` is the subset
        // that would block under `gate.modelVerdictsBlock`.
        modelJudged: totalModelJudged,
        modelJudgedWouldBlock: totalModelJudgedWouldBlock,
        warnings: totalWarnings,
        softWarnings: totalSoftWarnings,
        flywheelSoftened: totalFlywheelSoftened,
        // Doctrine #6: the softened count AND whether the noise model could be read.
        noiseModel: { softened: totalFlywheelSoftened, checked: this._noiseStatus.checked, reason: this._noiseStatus.reason },
        demoted: totalDemoted,
        infoFindings: totalInfoFindings,
        baselined: totalBaselined,
        ignoreSuppressed: totalIgnoreSuppressed,
        // Open findings whose own module attached a fixer — what
        // `gatetest --fix` can apply with no key (src/core/fixable.js).
        fixable: countFixable(this.results),
      },
      // Every fold of the blocking count: the primary (module, rule, id),
      // the reports folded into it, and the file:line they share. Empty when
      // nothing folded. Each folded check also carries `foldedInto`.
      blockingFolds: blockingFold.folds,
      // The active demotion list (the Fifty, move 08) — a static fact about
      // this run's data/rule-demotions.json, independent of whether any
      // rule on it actually fired this scan. `checks.demoted` above is the
      // per-scan count of findings it actually softened.
      demotedRuleCount: _ruleDemotion ? _ruleDemotion.activeDemotionCount() : 0,
      // ADR-021 Stage 1: what rule standing did to this run's findings.
      standing: this._standingSummary(),
      fixes: {
        total: totalFixes,
        details: this.results.flatMap(r => r.fixes),
      },
      results: resultsJson,
      failedModules: failed.map(r => ({
        module: r.module,
        error: String(r.error),
        failedChecks: r.failedChecks,
        crashed: r.crashed === true,
      })),
      notCheckedModules,
      skippedNotChecked,
    };
  }
}

/**
 * The top-5 slowest modules from a results list — pure, so the exact
 * ordering is unit-tested on hand-built durations instead of real sleeps
 * (issue #1011: the sleep-based test flaked under CI load when 30ms gaps
 * reordered; the integration test now pins only load-tolerant invariants
 * and THIS function owns the ordering).
 */
function topSlowestModules(results, cap = 5) {
  return (Array.isArray(results) ? results : [])
    .filter((r) => typeof r.duration === 'number')
    .slice()
    .sort((a, b) => b.duration - a.duration)
    .slice(0, cap)
    .map((r) => ({ module: r.module, durationMs: r.duration }));
}

module.exports = {
  GateTestRunner,
  topSlowestModules,
  TestResult,
  Severity,
  _ruleIdentity,
  DEFAULT_MODULE_TIMEOUT_MS,
  HEAVY_MODULE_TIMEOUT_MS,
  HEAVY_MODULES,
};
