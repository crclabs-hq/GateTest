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
    rule: String(f.rule || f.module || 'unknown'),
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

module.exports = {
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
};
