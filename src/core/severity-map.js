'use strict';

/**
 * The severity map — ONE answer to "what severity does this finding show?"
 * on every surface that prints a finding: the CLI, the hosted free suite
 * (/playground and the preview API), and the PR comment.
 *
 * Why (onboarding audit 2026-10-08, docs/onboarding-audit/05-synthesis.md
 * §6 and PR 12): one console.log was an ERROR in the CLI, a WARNING on
 * /playground and INFO on /scan/preview. Three surfaces, three answers:
 *   - the CLI read the engine's per-finding severity and confidence;
 *   - /playground ran a second, in-memory scanner and stamped every finding
 *     with a per-MODULE severity (`codeQuality` → warning, whatever the
 *     line was), from a private table in website/app/lib/scan-grade.js;
 *   - the preview ran the engine but folded a held-back error into
 *     "warning", while the PR comment kept it apart.
 * A reader comparing two surfaces could not tell which one was lying.
 *
 * The engine already decides two facts per finding, in one place each:
 * `severity` (the module's check, finalised in runner.js TestResult.addCheck
 * — rule demotions included) and `blocking` (finding-registry.js, from
 * confidence and verdict source via confidence.js). This file adds no third
 * judgement. It names the four outcomes those two facts produce, and gives
 * each one shape and word (design law: severity is shape plus word, never
 * hue):
 *
 *   blocking  ■  error the gate enforces
 *   held      ◆  error the gate shows but does not enforce (low confidence,
 *                 or a model-judged verdict the gate has not opted into)
 *   warning   ◐  counted, never fails the gate
 *   info      ○  disclosed, not counted against the repo
 *
 * `glyphState` is the website's StateGlyph state for the same mark, so the
 * page, the PR comment and the CLI draw the same shape.
 *
 * Pure. No I/O. The website imports this file through
 * website/app/lib/severity-map.js; it never keeps a copy.
 */

/** @typedef {'blocking'|'held'|'warning'|'info'} SeverityBand */

const SEVERITY_BANDS = Object.freeze({
  blocking: Object.freeze({ band: 'blocking', rank: 0, glyph: '■', word: 'blocking', glyphState: 'blocking', apiSeverity: 'error' }),
  held: Object.freeze({ band: 'held', rank: 1, glyph: '◆', word: 'error, not blocking', glyphState: 'high', apiSeverity: 'warning' }),
  warning: Object.freeze({ band: 'warning', rank: 2, glyph: '◐', word: 'warning', glyphState: 'medium', apiSeverity: 'warning' }),
  info: Object.freeze({ band: 'info', rank: 3, glyph: '○', word: 'info', glyphState: 'low', apiSeverity: 'info' }),
});

/** Most severe first — the one order every list of findings is sorted in. */
const BAND_ORDER = Object.freeze(['blocking', 'held', 'warning', 'info']);

/**
 * The band of one finding. Reads the engine's two facts, never the message,
 * the module name or the path (a path once decided severity on the preview:
 * `examples/error/index.js` made a `var` an error, 2026-08-29).
 *
 * An unknown severity is `info`, as finding-registry.js normalises it. An
 * `error` is `blocking` only when the engine said `blocking: true`: a
 * missing flag is never read as enforcement.
 *
 * @param {{ severity?: string, blocking?: boolean } | null | undefined} finding
 * @returns {SeverityBand}
 */
function bandOf(finding) {
  const sev = String((finding && finding.severity) || '').toLowerCase();
  if (sev === 'error') return finding && finding.blocking === true ? 'blocking' : 'held';
  if (sev === 'warning') return 'warning';
  return 'info';
}

/** @param {string} band @returns {(typeof SEVERITY_BANDS)[SeverityBand]} */
function bandInfo(band) {
  return Object.prototype.hasOwnProperty.call(SEVERITY_BANDS, band) ? SEVERITY_BANDS[band] : SEVERITY_BANDS.info;
}

/** "■ blocking" — the glyph and its word, never one without the other. */
function bandLabel(band) {
  const b = bandInfo(band);
  return `${b.glyph} ${b.word}`;
}

/**
 * Count a list of findings by band. Duplicates (`duplicateOf`) are folded,
 * as every reporter folds them.
 * @param {Array<{ severity?: string, blocking?: boolean, duplicateOf?: string|null }>} findings
 */
function countBands(findings) {
  const out = { blocking: 0, held: 0, warning: 0, info: 0, total: 0 };
  for (const f of Array.isArray(findings) ? findings : []) {
    if (!f || f.duplicateOf) continue;
    out[bandOf(f)] += 1;
    out.total += 1;
  }
  return out;
}

/**
 * Band counts for ONE module result (`TestResult.toJSON()`), using the
 * runner's own classification of its checks — for progress events that
 * arrive before the ranked list exists. `errors` includes both blocking and
 * held errors; the difference is the held count.
 * @param {{ errors?: number, blockingErrors?: number, warnings?: number, infoFindings?: number } | null | undefined} result
 */
function bandCountsOfResult(result) {
  const n = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);
  const r = result || {};
  const errors = n(r.errors);
  const blocking = Math.min(errors, n(r.blockingErrors));
  return { blocking, held: errors - blocking, warning: n(r.warnings), info: n(r.infoFindings) };
}

module.exports = {
  SEVERITY_BANDS,
  BAND_ORDER,
  bandOf,
  bandInfo,
  bandLabel,
  countBands,
  bandCountsOfResult,
};
