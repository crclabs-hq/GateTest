'use strict';
/**
 * Flywheel Playback Engine
 *
 * Records dense fix telemetry, clusters bug lineages by fingerprint,
 * replays historical fixes without a Claude call, and distills high-
 * confidence patterns into permanent recipe JSON files.
 *
 * ARCHITECTURE:
 *   recordFixEvent   → ~/ .gatetest/telemetry/fix-events.jsonl
 *   clusterBugLineages → reads fix-events.jsonl, returns ranked clusters
 *   executePlaybackSimulation → auto-distill local recipe lookup (zero API)
 *   distillRecipes   → auto-distill.distillClaudeFix for certified fixes
 *
 * KNOWN ISSUE #74f (the "promotion deadlock", RESOLVED in auto-distill.js):
 *   executePlaybackSimulation deliberately asks for STABLE recipes only
 *   (`includeLowConfidence: false` below) — never auto-apply an unproven
 *   patch to customer code. That gate is correct and unchanged here. The
 *   bug was that a freshly-distilled recipe had no path to EVER become
 *   stable: promotion only happened on a playback hit, and a playback hit
 *   requires already being stable. auto-distill.js now also promotes on
 *   independent, certified re-derivations of the same fix (the
 *   `distillClaudeFix` "duplicate" branch) — see `derivationCount` and
 *   `_promoteIfReady` there. This file's replay path did not change: it was
 *   already correct, which is why the fix could land without touching it.
 *
 * CONTRACTS:
 *   - All four public functions NEVER throw. A failure in recording or
 *     playback must never block the underlying fix operation.
 *   - No PII: no file paths, no repo names, no file contents reach the JSONL.
 *     Only anonymised shape metadata (ruleKey, module, fileExt, layer, success).
 *   - Zero new npm dependencies — Node.js built-ins only.
 *   - Website lib deps (auto-distill, fix-telemetry) are loaded defensively;
 *     the engine degrades gracefully when they aren't available.
 */

const fs       = require('fs');
const path     = require('path');
const { telemetryDir } = require('./telemetry-home');
const crypto   = require('crypto');
const readline = require('readline');

// ── Constants ─────────────────────────────────────────────────────────────────

// Resolved per call, through telemetryDir(): ~/.gatetest in production, a
// temp dir inside a test run (src/core/telemetry-home.js).
const eventsFile        = () => path.join(telemetryDir(), 'telemetry', 'fix-events.jsonl');
const MAX_RULE_KEY_LEN  = 200;
const MAX_MODULE_LEN    = 100;
const CLUSTER_MIN_COUNT = 3;
const CLUSTER_MIN_CONF  = 0.85;

// ── Flywheel dependencies ─────────────────────────────────────────────────────
//
// These are required DIRECTLY and at module load, not behind a try/catch.
//
// They used to be loaded from `../../website/app/lib/…` through a `_safeRequire`
// that returned null on failure. `package.json` `files` ships `bin/ src/ lib/`
// and `.npmignore` excludes `website/`, so in the published package those files
// did not exist — every `npm i -g @gatetest/cli` user got null, and the catch
// turned "the flywheel is not installed" into "the flywheel found nothing".
// Recipe playback and distillation were both silently dead for months while the
// product marketed them by name (Known Issue #74).
//
// A swallowed require is how that hid. Now they are siblings in src/core and a
// missing one throws at load, which is the correct blast radius for a
// dependency the engine genuinely needs: loud on the first run, not invisible
// forever.
const autoDistillMod = require('./auto-distill');
const fixTelemetryMod = require('./fix-telemetry');

function _loadAutoDistill() {
  return autoDistillMod;
}

function _loadTelemetry() {
  return fixTelemetryMod;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function _ensureDir(filePath) {
  try { fs.mkdirSync(path.dirname(filePath), { recursive: true }); } catch { /* best-effort */ } // error-ok
}

function _sanitiseStr(s, max) {
  if (typeof s !== 'string') return null;
  // Strip path separators — never let a file path slip through
  return s.replace(/[/\\]/g, '-').slice(0, max);
}

/**
 * Stable fingerprint for a (module, ruleKey, fileExt) triple.
 * Used as the cluster key — the same bug pattern in the same module
 * always maps to the same fingerprint regardless of order.
 */
function _fingerprint(module, ruleKey, fileExt) {
  const canonical = [
    typeof module  === 'string' ? module.slice(0, 100)  : '',
    typeof ruleKey === 'string' ? ruleKey.slice(0, 200) : '',
    typeof fileExt === 'string' ? fileExt.slice(0, 20)  : '',
  ].join('\x00');
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

// ── recordFixEvent ────────────────────────────────────────────────────────────

/**
 * Record a fix event to the dense fix-events JSONL and forward standard
 * fields to fix-telemetry.recordFixAttempt (the admin-dashboard feed).
 *
 * @param {object} opts
 * @param {string}  [opts.ruleKey]                — finding rule identifier
 * @param {string}  [opts.module]                 — GateTest module name
 * @param {string}  [opts.fileExt]                — file extension (.js, .ts …)
 * @param {string}  [opts.layer]                  — 'claude' | 'recipe' | …
 * @param {boolean} [opts.success]                — fix applied successfully
 * @param {number}  [opts.durationMs]             — wall-clock ms for the fix
 * @param {boolean|null} [opts.bidirectionalCertified] — gate result
 * @param {string}  [opts.hypothesisName]         — Alpha | Beta | Gamma
 * @param {number}  [opts.lineDelta]              — |lines_fixed - lines_original|
 * @param {number}  [opts.attempt]                — 1-based attempt number
 * @param {string}  [opts.eventsPath]             — override JSONL path (tests)
 * @returns {{ recorded: boolean, reason?: string }}
 */
function recordFixEvent(opts) {
  try {
    const {
      ruleKey     = '',
      module: mod = '',
      fileExt     = '',
      layer       = 'claude',
      success     = false,
      durationMs  = 0,
      bidirectionalCertified = null,
      hypothesisName         = null,
      lineDelta   = 0,
      attempt     = 1,
      eventsPath  = eventsFile(),
    } = opts || {};

    // ── 1. Forward standard fields to fix-telemetry for admin dashboard ──────
    const telemetry = _loadTelemetry();
    if (telemetry && typeof telemetry.recordFixAttempt === 'function') {
      try {
        telemetry.recordFixAttempt({
          layer:        layer || 'claude',
          success:      !!success,
          issueRuleKey: _sanitiseStr(ruleKey, MAX_RULE_KEY_LEN) || null,
          module:       _sanitiseStr(mod, MAX_MODULE_LEN) || null,
          durationMs:   Number.isFinite(durationMs) ? Math.max(0, Math.round(durationMs)) : 0,
          costUsd:      0,
          reason:       hypothesisName ? _sanitiseStr(hypothesisName, 100) : null,
        });
      } catch { /* telemetry is best-effort */ } // error-ok
    }

    // ── 2. Append dense event to fix-events.jsonl ────────────────────────────
    const record = {
      ts:          new Date().toISOString(),
      fingerprint: _fingerprint(mod, ruleKey, fileExt),
      ruleKey:     _sanitiseStr(ruleKey, MAX_RULE_KEY_LEN),
      module:      _sanitiseStr(mod, MAX_MODULE_LEN),
      fileExt:     _sanitiseStr(fileExt, 20),
      layer:       typeof layer === 'string' ? layer.slice(0, 20) : null,
      success:     !!success,
      certified:   typeof bidirectionalCertified === 'boolean' ? bidirectionalCertified : null,
      hypothesis:  hypothesisName ? _sanitiseStr(hypothesisName, 20) : null,
      lineDelta:   Number.isFinite(lineDelta) ? Math.max(0, lineDelta) : 0,
      attempt:     Number.isFinite(attempt)   ? Math.max(1, attempt)   : 1,
    };

    _ensureDir(eventsPath);
    fs.appendFileSync(eventsPath, JSON.stringify(record) + '\n', 'utf-8');
    return { recorded: true };
  } catch {
    return { recorded: false, reason: 'exception' };
  }
}

// ── clusterBugLineages ────────────────────────────────────────────────────────

/**
 * Read the fix-events JSONL and cluster events by fingerprint (module + ruleKey
 * + fileExt). Returns clusters sorted by confidence descending, total count
 * descending.
 *
 * A cluster reaches Rank 1 when:
 *   confidence ≥ CLUSTER_MIN_CONF (0.85) AND totalCount ≥ CLUSTER_MIN_COUNT (3)
 *
 * @param {object} [opts]
 * @param {string} [opts.eventsPath]  — override JSONL path (tests)
 * @param {Date}   [opts.since]       — only events after this date
 * @returns {Promise<{
 *   clusters: Array<{
 *     fingerprint: string,
 *     ruleKey: string,
 *     module: string,
 *     fileExt: string,
 *     successCount: number,
 *     certifiedCount: number,
 *     totalCount: number,
 *     confidence: number,
 *     rank: number,
 *   }>,
 *   totalEvents: number,
 * }>}
 */
async function clusterBugLineages(opts) {
  try {
    const { eventsPath = eventsFile(), since } = opts || {};
    const sinceMs = since instanceof Date ? since.getTime() : -Infinity;

    const byFingerprint = new Map();

    let exists = false;
    try { fs.accessSync(eventsPath, fs.constants.R_OK); exists = true; } catch { /* ok */ } // error-ok
    if (!exists) return { clusters: [], totalEvents: 0 };

    let totalEvents = 0;

    await new Promise((resolve) => {
      let stream;
      try {
        stream = fs.createReadStream(eventsPath, { encoding: 'utf-8', highWaterMark: 64 * 1024 });
      } catch {
        resolve();
        return;
      }
      const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
      rl.on('line', (line) => {
        if (!line || !line.trim()) return;
        let rec;
        try { rec = JSON.parse(line); } catch { return; }
        if (!rec || typeof rec !== 'object') return;

        const t = rec.ts ? Date.parse(rec.ts) : NaN;
        if (Number.isFinite(t) && t < sinceMs) return;

        totalEvents++;
        const fp = rec.fingerprint;
        if (!fp) return;

        if (!byFingerprint.has(fp)) {
          byFingerprint.set(fp, {
            fingerprint:    fp,
            ruleKey:        rec.ruleKey || '',
            module:         rec.module  || '',
            fileExt:        rec.fileExt || '',
            successCount:   0,
            certifiedCount: 0,
            totalCount:     0,
          });
        }
        const cluster = byFingerprint.get(fp);
        cluster.totalCount++;
        if (rec.success)              cluster.successCount++;
        if (rec.certified === true)   cluster.certifiedCount++;
        // Keep the most representative ruleKey / module (first non-empty wins)
        if (!cluster.ruleKey && rec.ruleKey) cluster.ruleKey = rec.ruleKey;
        if (!cluster.module  && rec.module)  cluster.module  = rec.module;
        if (!cluster.fileExt && rec.fileExt) cluster.fileExt = rec.fileExt;
      });
      rl.on('error', () => resolve());
      rl.on('close', () => resolve());
    });

    const clusters = Array.from(byFingerprint.values()).map((c) => {
      const confidence = c.totalCount > 0 ? c.successCount / c.totalCount : 0;
      const rank = (confidence >= CLUSTER_MIN_CONF && c.totalCount >= CLUSTER_MIN_COUNT) ? 1 : 2;
      return { ...c, confidence, rank };
    });

    // Sort: rank ASC (1=best), confidence DESC, totalCount DESC
    clusters.sort((a, b) =>
      a.rank - b.rank || b.confidence - a.confidence || b.totalCount - a.totalCount
    );

    return { clusters, totalEvents };
  } catch {
    return { clusters: [], totalEvents: 0 };
  }
}

// ── executePlaybackSimulation ─────────────────────────────────────────────────

/**
 * Before calling Claude, check whether a stable recipe in the local store
 * can handle this fix. Returns the patched content when a recipe hits.
 *
 * @param {object} opts
 * @param {string}   opts.content        — current file content
 * @param {string[]} opts.issues         — issue descriptions / ruleKeys
 * @param {string}   [opts.fileExt]      — file extension
 * @param {string}   [opts.module]       — GateTest module name
 * @param {string}   [opts.recipePath]   — path to local recipe store JSON
 * @returns {{ hit: boolean, code?: string, recipeId?: string, layer: string }}
 */
function executePlaybackSimulation(opts) {
  try {
    const {
      content,
      issues,
      fileExt = '',
      module: mod = '',
      recipePath,
      dryRun = false,
    } = opts || {};

    if (typeof content !== 'string' || !Array.isArray(issues) || issues.length === 0) {
      return { hit: false, layer: 'recipe' };
    }

    const autoDistill = _loadAutoDistill();
    if (!autoDistill || typeof autoDistill.findMatchingRecipeLocal !== 'function') {
      return { hit: false, layer: 'recipe' };
    }
    if (!autoDistill.applyRecipe) {
      return { hit: false, layer: 'recipe' };
    }

    // Try each issue as a potential ruleKey
    for (const issue of issues) {
      // The lookup key is built exactly as distillRecipes builds the stored
      // one (same sanitiser, same 'unknown' default, same lower-cased
      // extension); before this, a recipe distilled with no module was stored
      // as module 'unknown' and looked up as '', so it could never match.
      const ruleKey = (typeof issue === 'string' ? _sanitiseStr(issue, MAX_RULE_KEY_LEN) : '') || 'unknown';
      const recipe = autoDistill.findMatchingRecipeLocal({
        ruleKey,
        module:       _sanitiseStr(mod, MAX_MODULE_LEN) || 'unknown',
        fileExt:      String(fileExt || '').toLowerCase(),
        content,
        recipeStorePath:    recipePath || null,
        includeLowConfidence: false, // only "stable" recipes
      });
      if (!recipe) continue;

      // The flagged line is not known here, so a `before` that occurs more
      // than once is ambiguous: do not guess which one, fall through to the model.
      if (content.indexOf(recipe.before) !== content.lastIndexOf(recipe.before)) continue;

      const patched = autoDistill.applyRecipe(content, recipe);
      if (!patched || patched === content) continue;

      // Bump the application counter (promotes to stable at count=3)
      // A dry run writes nothing, the recipe store included.
      if (!dryRun && recipePath && typeof autoDistill.incrementApplicationCount === 'function') {
        try { autoDistill.incrementApplicationCount(recipe.id, recipePath); } catch { /* best-effort */ } // error-ok
      }

      return { hit: true, code: patched, recipeId: recipe.id, layer: 'recipe' };
    }

    return { hit: false, layer: 'recipe' };
  } catch {
    return { hit: false, layer: 'recipe' };
  }
}

// ── distillRecipes ────────────────────────────────────────────────────────────

/**
 * Distill a successful, bidirectionally-certified Claude fix into the local
 * recipe store so future identical patterns can be replayed without API cost.
 *
 * @param {object} opts
 * @param {string}  opts.originalContent  — buggy file content (before fix)
 * @param {string}  opts.fixedContent     — fixed file content (after fix)
 * @param {string}  [opts.ruleKey]        — finding rule identifier
 * @param {string}  [opts.module]         — GateTest module name
 * @param {string}  [opts.fileExt]        — file extension
 * @param {string}  [opts.recipePath]     — local recipe store path (JSON)
 * @param {string}  [opts.modelId]        — Claude model that produced the fix
 * @returns {{ distilled: boolean, recipeId?: string, reason?: string }}
 */
function distillRecipes(opts) {
  try {
    const {
      originalContent,
      fixedContent,
      ruleKey  = '',
      module: mod = '',
      fileExt  = '',
      recipePath,
      modelId  = 'claude-sonnet-5',
    } = opts || {};

    if (typeof originalContent !== 'string' || typeof fixedContent !== 'string') {
      return { distilled: false, reason: 'invalid-content' };
    }
    if (originalContent === fixedContent) {
      return { distilled: false, reason: 'no-change' };
    }
    if (!recipePath) {
      return { distilled: false, reason: 'no-recipe-path' };
    }

    const autoDistill = _loadAutoDistill();
    if (!autoDistill || typeof autoDistill.distillClaudeFix !== 'function') {
      return { distilled: false, reason: 'auto-distill-unavailable' };
    }

    // The parameter names matter: distillClaudeFix's contract is
    // ({ issue, originalContent, patchedContent, recipeStorePath, originalModel }).
    // This used to pass `fixedContent` / `ruleKey` / `module` / `fileExt` /
    // `modelId` — five names it does not read — so `issue` and `patchedContent`
    // both arrived undefined and it bailed at its first guard, every time.
    const safeRuleKey = _sanitiseStr(ruleKey, MAX_RULE_KEY_LEN) || 'unknown';
    const safeModule = _sanitiseStr(mod, MAX_MODULE_LEN) || 'unknown';
    const safeExt = _sanitiseStr(fileExt, 20) || '';

    const result = autoDistill.distillClaudeFix({
      // distillClaudeFix derives the extension via fileExtOf(issue.file), so the
      // extension has to travel as a filename. `recipe` is a placeholder stem —
      // only the extension is read, and no real path is stored in the recipe.
      issue: { ruleKey: safeRuleKey, module: safeModule, file: safeExt ? `recipe${safeExt}` : '' },
      originalContent,
      patchedContent:  fixedContent,
      recipeStorePath: recipePath,
      originalModel:   modelId,
      // Local only. distillClaudeFix pushes the recipe (source snippets) to
      // GATETEST_RECIPE_STORE_URL when set; this path must never upload.
      env: { ...process.env, GATETEST_RECIPE_STORE_URL: '' },
      remoteStoreUrl:  undefined,
    });

    // Check `written`, not truthiness. distillClaudeFix signals every failure as
    // `{ written: false, reason }` — an OBJECT, which is truthy — so `if (!result)`
    // classified opt-out, bad-content, duplicate and not-templatey as successes
    // and returned `{ distilled: true, recipeId: undefined }`. Reporting a write
    // that did not happen is the failure mode this engine is supposed to detect
    // in other people's code.
    if (!result || result.written !== true) {
      return { distilled: false, reason: (result && result.reason) || 'not-written' };
    }
    return { distilled: true, recipeId: result.recipe && result.recipe.id };
  } catch {
    return { distilled: false, reason: 'exception' };
  }
}

// ── Exports ───────────────────────────────────────────────────────────────────

module.exports = {
  recordFixEvent,
  clusterBugLineages,
  executePlaybackSimulation,
  distillRecipes,
  // Exposed for testing
  _fingerprint,
};
