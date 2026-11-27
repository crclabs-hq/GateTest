'use strict';

/**
 * The hosted FREE SUITE — one definition of what /playground and the preview
 * API (`POST /api/scan/preview`) read, run and report.
 *
 * Why (onboarding audit 2026-10-08, docs/onboarding-audit/05-synthesis.md
 * §6 and PR 12), measured on expressjs/express:
 *   - "quick" meant three things: 42 modules in the CLI, 4 on /playground,
 *     3 on the preview (which called itself "4 modules");
 *   - /playground ran a second, in-memory scanner while the preview ran the
 *     engine, so secrets found 0 on one and 3 on the other;
 *   - the two routes read different files (50 vs 60, and only the preview
 *     read the dotfiles the secrets rule judges by content).
 * Both free surfaces now run the engine through `runEngineForTier` on the
 * same file selection, and shape findings here, through the severity map.
 *
 * Words: the hosted run is the "free suite". "quick" is the CLI suite only
 * (`gatetest --suite quick`); `FREE_SUITE_TIER` is the internal tier key the
 * dispatcher and the checkout table use, never copy.
 */

const { bandOf, bandInfo } = require('./severity-map');
const { budgetDeferredNamesOf, checkedOf } = require('./gate-verdict');
const { customerRuleId } = require('./not-checked-copy');

/** The free hosted run's name in every sentence a visitor reads. */
const FREE_SUITE_LABEL = 'free suite';

/** The dispatcher tier it runs under (scan-engine-dispatch.ts, checkout-tiers). Not copy. */
const FREE_SUITE_TIER = 'quick';

/**
 * Files read per free run. 60 is the preview's budget: it answers within a
 * 12 s deadline for an MCP client. /playground read 50 before 2026-10-15,
 * so the same repository could be judged on different files.
 */
const FREE_SUITE_MAX_FILES = 60;

const SOURCE_EXTENSIONS = Object.freeze(['.ts', '.tsx', '.js', '.jsx', '.py', '.go', '.java', '.rb', '.md', '.json', '.yml', '.yaml']);

/**
 * Dotfiles the engine judges BY CONTENT: a config-only `.npmrc` is clean,
 * one carrying `_authToken` is a leaked credential; `.gitignore` decides
 * whether an `.env` beside it is tracked. Without them the secrets module
 * can only infer from the path (the preview's false positive until
 * 2026-09-13), and /playground, which never read them, reported a
 * different secrets count for the same repository.
 */
const CONTENT_JUDGED_NAMES = Object.freeze(['.npmrc', '.gitignore', '.nvmrc', '.env', '.env.example', '.env.sample']);

/** Directories a free run never reads: dependencies and build output. */
const SKIPPED_SEGMENTS = Object.freeze(['node_modules', '.next', 'dist']);

/**
 * Does the free suite read this repository path? Segments, not substrings
 * (Doctrine #5): `dist/` must not exclude `xdist/`, and `node_modules` must
 * not exclude `my_node_modules_notes.md`.
 * @param {string} filePath repository-relative, `/`-joined
 */
function isFreeSuiteSource(filePath) {
  const p = String(filePath || '');
  const segments = p.split('/');
  if (segments.some((s) => SKIPPED_SEGMENTS.includes(s))) return false;
  const name = segments[segments.length - 1] || '';
  return CONTENT_JUDGED_NAMES.includes(name) || SOURCE_EXTENSIONS.some((ext) => name.endsWith(ext));
}

/**
 * One engine finding (the ranked list from src/core/finding-registry.js) as
 * a free-suite finding. `band` is the severity map's answer; `severity` is
 * that band's three-value projection (`error` only when the gate enforces
 * it), kept because API clients already read the field.
 *
 * @param {{ module?: string, rule?: string, severity?: string, blocking?: boolean,
 *           file?: string|null, line?: number|null, message?: string }} f
 */
function shapeFinding(f) {
  const band = bandOf(f);
  const info = bandInfo(band);
  return {
    module: String(f.module || 'unknown'),
    rule: customerRuleId(f.rule, f.module) || 'unknown',
    band,
    severity: info.apiSeverity,
    file: f.file || null,
    line: typeof f.line === 'number' && f.line > 0 ? f.line : null,
    message: String(f.message || '').trim(),
  };
}

/** Most severe band first, then file, then line: one order, every run. */
function byBandThenPlace(a, b) {
  return (bandInfo(a.band).rank - bandInfo(b.band).rank) ||
    String(a.file || '').localeCompare(String(b.file || '')) ||
    ((a.line || 0) - (b.line || 0));
}

/** Sort already-shaped findings (both engines' paths) in the one order. */
function sortShaped(shaped) {
  return (Array.isArray(shaped) ? shaped : []).slice().sort(byBandThenPlace);
}

/**
 * The engine's ranked findings → the free suite's list: duplicates folded,
 * every finding banded, most severe first, so the top of the list is the
 * same on every run of the same tree.
 * @param {Array<object>} findings
 */
function freeSuiteFindings(findings) {
  return sortShaped((Array.isArray(findings) ? findings : [])
    .filter((f) => f && !f.duplicateOf)
    .map(shapeFinding));
}

/** Count shaped findings by band — every finding, not only the ones shown. */
function tallyBands(shaped) {
  const out = { blocking: 0, held: 0, warning: 0, info: 0 };
  for (const f of Array.isArray(shaped) ? shaped : []) {
    if (f && Object.prototype.hasOwnProperty.call(out, f.band)) out[f.band] += 1;
  }
  return out;
}

/**
 * Which engine judged a free run, in the visitor's words. Only `cli` is the
 * engine; anything else (the in-memory `runTier` fallback the dispatcher
 * drops to when the engine cannot be loaded, or a missing value) is "not the
 * engine" — its verdict must never be shown as the engine's (Doctrine #6).
 * @param {string|null|undefined} engineUsed  runEngineForTier's `engineUsed`
 * @returns {{ engine: boolean, note: string|null }}
 */
function engineVerdictOf(engineUsed) {
  if (engineUsed === 'cli') return { engine: true, note: null };
  return {
    engine: false,
    note: 'The engine could not run this scan, so a fallback scanner did. ' +
      'It judges some files by name rather than by content, so no grade is given: ' +
      "its findings are listed, but they are not the engine's verdict. Scan again, or run the CLI locally.",
  };
}

/**
 * Did this module produce a result? The ONE definition of "checked" that the
 * module card ("not checked" when false), the counts, the upgrade note and
 * the grade (scan-grade.js) all read. A module the run returned with status
 * "skipped" — whether the host held it back (`skipped` carries why), the
 * fallback found no matching files (`skipped` carries why), or the engine
 * ran it and it had nothing to check (no reason) — produced no result, and
 * its card says "not checked"; counting it anywhere as checked would make
 * the page disagree with itself (onboarding PR 12 review, 2026-10-16).
 * @param {{ status?: string } | null | undefined} m  one returned module
 */
function moduleWasChecked(m) {
  return Boolean(m && typeof m === 'object' && m.status && m.status !== 'skipped');
}

/**
 * What a free run actually did, read from the modules it RETURNED — never
 * from the list it was expected to run. Until 2026-10-16 /playground took
 * these numbers from `hostedModulesForTier("quick")` computed when the route
 * loaded: when the engine could not be resolved that list was `[]`, the run
 * fell back to runTier and ran four modules, and the page said "0 of 122",
 * listed the four that ran as locked, and drew a "4/122" bar beside them.
 *
 * Two questions, two predicates, never mixed:
 *   - LOCKED = a catalogue module the run did not return at all. Only those
 *     get a "unlock with a paid scan" chip. A returned module has its own
 *     card; locking it too would tell the visitor that paying unlocks a
 *     module that is already in the free suite (the fallback's skip reasons
 *     are "no matching files", not "not in the free suite").
 *   - CHECKED = `moduleWasChecked`, the card's predicate. `freeModules`,
 *     the progress bar and the upgrade note count exactly the cards that do
 *     not say "not checked".
 *
 * @param {{ modules?: Array<{ name?: string, status?: string, skipped?: unknown }>, engineUsed?: string, engineMeta?: object }} run
 * @param {Array<{ title: string, modules: Array<{ name: string }> }>} catalogue  MODULE_CATEGORIES
 * @param {number} totalModules  the catalogue's size (totalModuleCount())
 */
function describeFreeRun(run, catalogue, totalModules) {
  const modules = (Array.isArray(run && run.modules) ? run.modules : []).filter((m) => m && m.name);
  const returned = new Set(modules.map((m) => String(m.name)));
  // A module the time budget stopped before it started was not returned, but
  // it was not held back for being paid either: it is never "locked" (GT-3.12).
  // `run.engineMeta` is the dispatcher's, absent for the fallback.
  const reached = new Set(budgetDeferredNamesOf(run));
  const modulesChecked = modules.filter(moduleWasChecked).map((m) => String(m.name));
  const locked = [];
  for (const category of Array.isArray(catalogue) ? catalogue : []) {
    for (const mod of category.modules || []) {
      if (!returned.has(mod.name) && !reached.has(mod.name)) locked.push({ name: mod.name, category: category.title });
    }
  }
  const total = Number.isFinite(totalModules) ? totalModules : 0;
  const notChecked = Math.max(0, total - modulesChecked.length);
  const verdict = engineVerdictOf(run && run.engineUsed);
  return {
    modulesChecked,
    freeModules: modulesChecked.length,
    notChecked,
    locked,
    engine: verdict.engine,
    engineNote: verdict.note,
    upgradeNote: `The ${FREE_SUITE_LABEL} checked ${modulesChecked.length} of ${total} modules. ${notChecked} were not checked.`,
  };
}

/**
 * Why a free run scanned NOTHING, or null when at least one module ran. The ONE definition both free surfaces
 * (preview, playground stream) read, so neither answers a zero-module run as a clean 200 (doctrine 1).
 * 'busy' = every engine slot was held until the deadline (engine:busy); 'budget' = any other run that checked nothing.
 * @param {{ modules?: unknown[], engineMeta?: Record<string, unknown> }} scanResult
 * @returns {'busy'|'budget'|null}
 */
function emptyRunReasonOf(scanResult) {
  const modules = scanResult && Array.isArray(scanResult.modules) ? scanResult.modules : [];
  if (modules.length > 0 || checkedOf(scanResult) !== 'not_checked') return null;
  const meta = (scanResult && scanResult.engineMeta) || {};
  return meta.engineReason === 'engine:busy' || meta.notCheckedReason === 'engine:busy' ? 'busy' : 'budget';
}

module.exports = {
  emptyRunReasonOf,
  FREE_SUITE_LABEL,
  FREE_SUITE_TIER,
  FREE_SUITE_MAX_FILES,
  SOURCE_EXTENSIONS,
  CONTENT_JUDGED_NAMES,
  isFreeSuiteSource,
  shapeFinding,
  sortShaped,
  freeSuiteFindings,
  tallyBands,
  engineVerdictOf,
  moduleWasChecked,
  describeFreeRun,
};
