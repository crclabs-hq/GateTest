'use strict';
/**
 * Free-scan progress — the ONE definition of "how far along is this scan"
 * for the /playground stream (docs/onboarding-audit/05-synthesis.md §3
 * Progress, §7 PR 3).
 *
 * Progress counts finished modules and nothing else: a module counts once,
 * when its `module:end` arrives. Measured 2026-10-08: the bar counted
 * `module:end` PLUS every `module:locked` event, and the stream sends the
 * locked catalogue first, so a scan with nothing finished read "118/122
 * modules · 97%" before the first real result. Locked modules are not in
 * the free suite; they are never progress.
 *
 * The state is append-only: a repeated `module:end` for a module already
 * counted changes nothing, so `now` never decreases and never exceeds the
 * number of distinct modules that finished. No timer, no percentage.
 */

/** @typedef {'pass'|'blocking'|'medium'|'low'|'notChecked'|'failed'|'running'} RowGlyph */
/** @typedef {{ name: string, status?: string, checks?: number, issues?: number, severity?: string, skipped?: string }} ModuleEnd */
/** @typedef {{ expected: string[], max: number, finished: ModuleEnd[], notInSuite: number }} ProgressState */

/** @returns {ProgressState} */
function initialProgress() {
  return { expected: [], max: 0, finished: [], notInSuite: 0 };
}

/** @param {unknown} v */
const count = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);

/**
 * Fold one stream event into the progress. Pure: returns the same object
 * when the event changes nothing, so React skips the render.
 * @param {ProgressState} state
 * @param {string} event
 * @param {unknown} data
 * @returns {ProgressState}
 */
function reduceProgress(state, event, data) {
  const d = data && typeof data === 'object' ? /** @type {Record<string, unknown>} */ (data) : {};
  if (event === 'start') {
    const expected = Array.isArray(d.modules) ? d.modules.filter((m) => typeof m === 'string' && m.length > 0) : state.expected;
    const free = Math.max(count(d.freeModules), expected.length);
    const total = count(d.totalModules);
    return {
      ...state,
      expected,
      max: Math.max(free, state.finished.length),
      notInSuite: total > free ? total - free : 0,
    };
  }
  if (event === 'module:end') {
    const name = typeof d.name === 'string' ? d.name : '';
    if (!name || state.finished.some((m) => m.name === name)) return state;
    /** @type {ModuleEnd} */
    const row = {
      name,
      status: typeof d.status === 'string' ? d.status : undefined,
      checks: typeof d.checks === 'number' ? d.checks : undefined,
      issues: typeof d.issues === 'number' ? d.issues : undefined,
      severity: typeof d.severity === 'string' ? d.severity : undefined,
      skipped: typeof d.skipped === 'string' ? d.skipped : undefined,
    };
    const finished = [...state.finished, row];
    return { ...state, finished, max: Math.max(state.max, finished.length) };
  }
  return state;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * The glyph and word for a finished module. A module that ran no check is
 * never "passed": a thrown module is "failed to run", a skipped one is "not
 * checked". Warnings and info are never "blocking".
 * @param {ModuleEnd} m
 * @returns {{ glyph: RowGlyph, word: string }}
 */
function moduleOutcome(m) {
  const issues = count(m.issues);
  if (m.status === 'passed') return { glyph: 'pass', word: 'passed' };
  if (m.status === 'skipped') return { glyph: 'notChecked', word: m.skipped ? `not checked: ${m.skipped}` : 'not checked' };
  if (m.status === 'failed' && count(m.checks) === 0) return { glyph: 'failed', word: 'failed to run' };
  if (m.status === 'failed') {
    if (m.severity === 'warning') return { glyph: 'medium', word: plural(issues, 'warning') };
    if (m.severity === 'info') return { glyph: 'low', word: `${issues} info` };
    return { glyph: 'blocking', word: `${issues} blocking` };
  }
  return { glyph: 'notChecked', word: 'cannot tell' };
}

/**
 * What the progress panel renders: the progressbar numbers, its text, and
 * one row per module (expected order first, then any the server finished
 * that it did not announce).
 * @param {ProgressState} state
 */
function progressView(state) {
  const now = state.finished.length;
  const max = Math.max(state.max, now);
  const byName = new Map(state.finished.map((m) => [m.name, m]));
  const names = [...state.expected, ...state.finished.map((m) => m.name).filter((n) => !state.expected.includes(n))];
  const rows = names.map((name) => {
    const m = byName.get(name);
    return m ? { name, ...moduleOutcome(m) } : { name, glyph: /** @type {RowGlyph} */ ('running'), word: 'running' };
  });
  return {
    now,
    max,
    text: `${now} of ${max} modules done`,
    rows,
    notInSuite: state.notInSuite,
  };
}

module.exports = { initialProgress, reduceProgress, moduleOutcome, progressView };
