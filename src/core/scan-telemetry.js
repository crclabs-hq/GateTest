'use strict';
/**
 * Scan Telemetry — anonymized per-scan finding signal for the flywheel.
 *
 * Every scan (CLI, website, MCP, Action) emits ONE record: which modules ran,
 * how many errors/warnings each fired, gate status, duration. This is the
 * feedback loop that lets us see which modules are noisy across the whole
 * customer base and tune the engine continuously.
 *
 * CONTRACTS (identical privacy bar to flywheel-playback-engine.js):
 *   - NEVER throws. A failure here must never block or slow a scan.
 *   - No PII, ever: no file paths, no code, no repo name, no finding text, no
 *     dependency, host or variable name from the scanned tree. Only built-in
 *     module and suite names and rule CLASS ids (rule-identity.js) + integer
 *     counts. Anything else is dropped, never sent raw.
 *   - Opt-out honored: GATETEST_NO_TELEMETRY=1 (env) or .gatetest.json
 *     { "telemetry": false } silences ALL writes and the persistent-memory
 *     update in one place, so every entry point inherits the same guard.
 *   - Zero new npm dependencies — Node.js built-ins only.
 *
 * Local capture is unconditional-on-consent; the central upload is a separate
 * best-effort step (see telemetry-uploader.js) so this recorder has no network
 * dependency and works fully offline.
 */

const fs   = require('fs');
const path = require('path');
const os   = require('os');
const crypto = require('crypto');

const SCAN_FINDINGS_FILE = path.join(os.homedir(), '.gatetest', 'telemetry', 'scan-findings.jsonl');
const MAX_MODULE_LEN = 100;
const { ruleIdentity, classRuleId, classListAvailable, CLASS_LIST_NOT_CHECKED } = require('./rule-identity');
const { narrowRecord, surfaceOf: _surface, count: _int, SURFACES, MAX_MODULES_PER_RECORD } = require('./telemetry-record');
const { buildActedOnByRule } = require('./acted-on-rate');
const { redactText } = require('./redact');

/**
 * Per-rule signal for the flywheel leaderboard (the Fifty, move 07; GT-F.128):
 * fired, silenced, and optional fixed/dismissed integer counts keyed strictly
 * to validated classRuleId (zero PII). A baselined finding is not silenced.
 */
function _buildRules(results, ruleOutcomes) {
  const byRule = new Map();
  const ensure = (id) => {
    let e = byRule.get(id);
    if (!e) { e = { id, fired: 0, silenced: 0 }; byRule.set(id, e); }
    return e;
  };
  for (const r of results) {
    for (const c of (r && r.checks) || []) {
      if (!c) continue;
      const id = classRuleId(ruleIdentity(c));
      if (!id) continue;
      if (c.outcome === 'fixed' || c.fixed === true) {
        const e = ensure(id);
        e.fixed = (e.fixed || 0) + 1;
      } else if (c.outcome === 'dismissed' || c.dismissed === true) {
        const e = ensure(id);
        e.dismissed = (e.dismissed || 0) + 1;
      }
      if (c.passed) continue;
      const entry = ensure(id);
      if (c.suppressed) {
        if (c.suppressReason !== 'baseline') entry.silenced++;
      } else {
        entry.fired++;
      }
    }
  }
  for (const row of buildActedOnByRule(ruleOutcomes)) {
    const entry = ensure(row.id);
    if (row.fixed > 0) entry.fixed = (entry.fixed || 0) + row.fixed;
    if (row.dismissed > 0) entry.dismissed = (entry.dismissed || 0) + row.dismissed;
  }
  return [...byRule.values()]
    .filter((e) => e.fired + e.silenced + (e.fixed || 0) + (e.dismissed || 0) > 0)
    .sort((a, b) => (a.id < b.id ? -1 : 1));
}

/**
 * Which local surface ran this scan. First match wins:
 *   1. an explicit `surface` (the MCP server passes 'mcp')
 *   2. GATETEST_SURFACE in the environment — the composite Action writes
 *      'action' into its job env (action.yml), and the editor extension's
 *      worker is started with 'vscode' (engine-bridge.js editorScanEnv)
 *   3. the recorder's `source`, when it is itself a surface name
 *   4. 'cli'
 * Bare GITHUB_ACTIONS is deliberately NOT a signal: every CI sets it, and a
 * plain `gatetest` run in someone's workflow is the CLI, not the Action.
 *
 * @param {{ surface?: string, source?: string }} [opts]
 * @param {Record<string,string|undefined>} [env]
 * @returns {'cli'|'mcp'|'action'|'vscode'}
 */
function detectSurface(opts = {}, env = process.env) {
  return _surface(opts.surface) || _surface(env.GATETEST_SURFACE) || _surface(opts.source) || 'cli';
}

let persistentMemory = null;
try { persistentMemory = require('./persistent-memory'); } catch { /* optional */ } // error-ok

// ── Consent ─────────────────────────────────────────────────────────────────

/**
 * The owner's default for a machine with no switch set: 'on' (opt-out) or
 * 'off' (opt-in). ONE definition — flipping it is this one line. Everything
 * that reports or enforces the default (telemetryEnabled, --telemetry-status,
 * the first-run notice, the README) reads it from here.
 */
const TELEMETRY_DEFAULT = 'on';

function _truthy(v) {
  return typeof v === 'string' && v !== '' && v !== '0' && v.toLowerCase() !== 'false';
}

/** '1'|'true'|'on' -> true, '0'|'false'|'off' -> false, anything else -> null. */
function _parseSwitch(v) {
  if (typeof v !== 'string') return null;
  const t = v.trim().toLowerCase();
  if (t === '1' || t === 'true' || t === 'on') return true;
  if (t === '0' || t === 'false' || t === 'off') return false;
  return null;
}

/**
 * Decide whether telemetry is on, and say which switch decided. Precedence,
 * first match wins:
 *   1. GATETEST_NO_TELEMETRY truthy  -> off, source 'env'  (legacy alias; also
 *      what --offline sets, so offline can never be overridden upward)
 *   2. GATETEST_TELEMETRY=1|0        -> source 'env'
 *   3. .gatetest.json "telemetry": true|false -> source 'project config'
 *   4. TELEMETRY_DEFAULT             -> source 'default'
 *
 * @param {string} [projectRoot]
 * @param {Record<string,string|undefined>} [env]
 * @returns {{ enabled: boolean, source: 'env'|'project config'|'default', detail: string }}
 */
function resolveTelemetry(projectRoot, env = process.env) {
  if (_truthy(env.GATETEST_NO_TELEMETRY)) {
    return { enabled: false, source: 'env', detail: 'GATETEST_NO_TELEMETRY' };
  }
  const explicit = _parseSwitch(env.GATETEST_TELEMETRY);
  if (explicit !== null) {
    return { enabled: explicit, source: 'env', detail: 'GATETEST_TELEMETRY' };
  }
  if (projectRoot) {
    try {
      const cfgPath = path.join(projectRoot, '.gatetest.json');
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
      if (cfg && typeof cfg.telemetry === 'boolean') {
        return { enabled: cfg.telemetry, source: 'project config', detail: '.gatetest.json' };
      }
    } catch { /* no config / unreadable → default */ } // error-ok
  }
  return { enabled: TELEMETRY_DEFAULT === 'on', source: 'default', detail: 'nothing set' };
}

/**
 * Is anonymized telemetry allowed? See resolveTelemetry for the precedence.
 *
 * @param {string} [projectRoot]
 * @returns {boolean}
 */
function telemetryEnabled(projectRoot) {
  return resolveTelemetry(projectRoot).enabled;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function _sanitiseModuleName(s) {
  if (typeof s !== 'string') return null;
  // Module names are our own identifiers, but redact secret shapes and strip
  // path separators defensively so a malformed result can never leak secrets or paths.
  return redactText(s).replace(/[/\\]/g, '-').slice(0, MAX_MODULE_LEN);
}

function _sanitiseSuppressedRules(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const p of raw) {
    if (!p || typeof p !== 'object') continue;
    const mod = _sanitiseModuleName(p.module);
    const ruleKey = typeof p.ruleKey === 'string' ? redactText(p.ruleKey) : '';
    if (!mod || !ruleKey) continue;
    out.push({
      ...p,
      module: mod,
      ruleKey,
      ...(typeof p.pattern === 'string' ? { pattern: redactText(p.pattern) } : {}),
    });
  }
  return out;
}

/** Per-module counts, custom modules included: the local memory reads all of them. */
function _moduleRows(summary) {
  const results = Array.isArray(summary && summary.results) ? summary.results : [];
  const modules = [];
  for (const r of results.slice(0, MAX_MODULES_PER_RECORD)) {
    const name = _sanitiseModuleName(r && r.module);
    if (!name) continue;
    modules.push({
      name,
      errors:   _int(r.errors),
      warnings: _int(r.warnings),
      soft:     _int(r.softErrors),
      // Carried so recordScan can count a silenced module as still firing.
      suppressed: _int(r.suppressedChecks),
      status:   r.status === 'failed' || r.status === 'skipped' ? r.status : 'ok',
    });
  }
  return modules;
}

/**
 * Reduce a runner summary to the anonymized signal: counts, built-in module names and rule
 * class ids; never a check's message, file or line, or a custom module's (file) name.
 */
function _buildRecord(summary, { source, suite, surface }, env = process.env) {
  const results = Array.isArray(summary && summary.results) ? summary.results : [];
  return narrowRecord({
    // A random UUID minted per scan. It carries nothing about the scan or the
    // machine; it exists so the server can recognise a batch that was re-sent
    // after a lost response and book the usage row once (usage-ledger.js
    // source_event_id). Stays on the record, not in the usage view.
    eventId: crypto.randomUUID(),
    ts: new Date().toISOString(),
    source,
    surface: detectSurface({ surface, source }, env),
    suite: suite || (summary && summary.suite),
    gateStatus: summary && summary.gateStatus,
    durationMs: summary && summary.duration,
    totalErrors: summary && summary.checks && summary.checks.errors,
    totalWarnings: summary && summary.checks && summary.checks.warnings,
    modules: _moduleRows(summary),
    rules: _buildRules(results, summary && (summary.ruleOutcomes || summary.actedOnByRule)),
  });
}

/**
 * The names of the fields one upload carries, no values — the first-run
 * notice prints this list. Derived from a real record built by _buildRecord,
 * so the notice can never drift from what is actually sent.
 *
 * @returns {{ record: string[], module: string[], rule: string[] }}
 */
function recordFieldNames() {
  const sample = _buildRecord({
    results: [{ module: 'secrets', errors: 1, checks: [{ name: 'secrets:not-checked', passed: false, severity: 'error' }] }],
    ruleOutcomes: [{ id: 'secrets:not-checked', fixed: 1, dismissed: 1 }],
  }, { source: 'cli', suite: 'quick' });
  return {
    record: Object.keys(sample),
    module: Object.keys(sample.modules[0] || {}),
    rule: Object.keys(sample.rules[0] || {}),
  };
}

// ── Public API ──────────────────────────────────────────────────────────────

/**
 * Record one scan's anonymized finding signal. Writes the JSONL line locally
 * and updates persistent-memory (per-module fireRate). NEVER throws.
 *
 * @param {object} summary                 — the runner summary (_buildSummary output)
 * @param {object} opts
 * @param {string}  opts.source            — 'cli' | 'website' | 'mcp' | 'action'
 * @param {string} [opts.surface]          — 'cli' | 'mcp' | 'action' | 'vscode' (default: detectSurface)
 * @param {string} [opts.projectRoot]      — for consent + persistent-memory
 * @param {string} [opts.suite]            — suite name if not on the summary
 * @param {string} [opts.filePath]         — override JSONL path (tests)
 * @returns {{ recorded: boolean, reason?: string }}
 */
function recordScanFindings(summary, opts = {}) {
  try {
    const { source = 'unknown', surface, projectRoot, suite, filePath = SCAN_FINDINGS_FILE } = opts;
    if (!telemetryEnabled(projectRoot)) return { recorded: false, reason: 'opted-out' };
    if (!summary || typeof summary !== 'object') return { recorded: false, reason: 'no-summary' };

    const record = _buildRecord(summary, { source, suite, surface });

    // Without the class list nothing can be told apart from a customer's name: record nothing.
    const listed = classListAvailable();
    if (listed) {
      try {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.appendFileSync(filePath, redactText(JSON.stringify(record)) + '\n', 'utf-8');
      } catch { /* best-effort local write */ } // error-ok
    }

    // Update per-repo compounding memory (fireRate etc.) — this is the piece
    // that was exposed but never auto-called by the runner. Map the summary
    // into the shape persistent-memory.recordScan expects.
    if (persistentMemory && projectRoot) {
      try {
        persistentMemory.recordScan(projectRoot, {
          modules:     _moduleRows(summary),
          totalIssues: record.totalErrors + record.totalWarnings,
          duration:    record.durationMs,
          suite:       record.suite,
        });
      } catch { /* best-effort */ } // error-ok

      // Feed the noise model its missing input (KI #76). Every rule the user
      // silenced in .gatetestignore this run is a declared false positive.
      // Without this, recordSuppression had ZERO callers, dismissCount was
      // permanently 0, and computePenalties() could only ever return {} —
      // `gatetest --noise` said "No modules softened yet" forever.
      //
      // MUST run after recordScan: recordSuppressions only increments
      // modules[m].suppressions for modules that already exist in memory, and
      // recordScan is what creates them on a first-ever scan.
      try {
        const suppressed = _sanitiseSuppressedRules(summary.suppressedRules);
        if (suppressed.length > 0 && typeof persistentMemory.recordSuppressions === 'function') {
          persistentMemory.recordSuppressions(projectRoot, suppressed);
        }
      } catch { /* best-effort */ } // error-ok
    }

    return listed ? { recorded: true } : { recorded: false, reason: CLASS_LIST_NOT_CHECKED };
  } catch {
    return { recorded: false, reason: 'exception' };
  }
}

module.exports = {
  recordScanFindings,
  telemetryEnabled,
  resolveTelemetry,
  TELEMETRY_DEFAULT,
  SURFACES,
  detectSurface,
  recordFieldNames,
  narrowRecord,
  SCAN_FINDINGS_FILE,
  // Exposed for tests.
  _buildRecord,
  _sanitiseModuleName,
  _sanitiseSuppressedRules,
};
