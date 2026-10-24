'use strict';

/**
 * Scan history — the ETA line's memory (move 4, the time-to-verdict
 * contract; onboarding PR 11). Every completed suite run appends its
 * measured duration to `scan-eta-history.json`, keyed by suite and by
 * parallel/sequential, so `scan-eta.js` can print the median of what this
 * repository actually took. One definition (Doctrine #4): every reader and
 * writer of this file goes through here.
 *
 * Until 2026-10-15 this file held per-module ms-per-file coefficients and
 * the ETA fell back to a typed table on a cold start — "~0.5-1.6 s" printed
 * above a run that took 17 s (docs/onboarding-audit/01-measure.md §1.6). A
 * file in that older shape reads as "no measured runs".
 *
 * Best-effort, always. A corrupt or missing history file must never break a
 * scan — it only means the ETA line says "not measured yet".
 *
 * Filename note: `src/reporters/html-reporter.js` writes
 * `.gatetest/reports/scan-history.json` — an ARRAY of past run summaries.
 * Sharing that path crashed it (`history.push is not a function`), so this
 * file keeps its own name, `scan-eta-history.json`.
 */

const fs = require('fs');
const path = require('path');
const { resolveReportDir, artifactsDisabled, DEFAULT_REPORT_DIR } = require('./report-paths');

const HISTORY_FILE = 'scan-eta-history.json';
/** Default location, relative to the project root (no --report-dir). */
const HISTORY_REL_PATH = path.join(DEFAULT_REPORT_DIR, HISTORY_FILE);

/** Recent runs kept per suite key — enough for a stable median, small enough to follow a changing repo. */
const MAX_RUNS_PER_KEY = 20;

/** The suites/modes the file can hold; a stray key cannot grow it forever. */
const MAX_KEYS = 20;

// Lives in the report dir (`report-paths.js`): `<project>/.gatetest/reports`
// by default, or flat in the directory `--report-dir` / GATETEST_REPORT_DIR
// named. Until 2026-10-15 it joined `reports/` onto the memory root, so under
// --report-dir OUT it alone landed in `OUT/reports/` while every other file
// sat flat in `OUT/` (move 17 audit).
function historyPath(projectRoot) {
  return path.join(resolveReportDir(projectRoot), HISTORY_FILE);
}

/** One key per suite and execution mode: a parallel run is not a sample of a sequential one. */
function runKey(suite, parallel) {
  return `${suite || 'standard'}|${parallel ? 'parallel' : 'sequential'}`;
}

function emptyHistory() {
  return { runs: {} };
}

function validDurations(list) {
  return Array.isArray(list) ? list.filter((ms) => Number.isFinite(ms) && ms >= 0) : [];
}

/**
 * @param {string} projectRoot
 * @returns {{ runs: Object<string, number[]> }}
 */
function loadHistory(projectRoot) {
  try {
    const parsed = JSON.parse(fs.readFileSync(historyPath(projectRoot), 'utf-8'));
    if (!parsed || typeof parsed.runs !== 'object' || parsed.runs === null || Array.isArray(parsed.runs)) {
      return emptyHistory();
    }
    const runs = {};
    for (const [key, list] of Object.entries(parsed.runs)) runs[key] = validDurations(list);
    return { runs };
  } catch {
    return emptyHistory(); // missing file, first run ever, or a corrupt one — same answer
  }
}

/**
 * Record one completed suite run. Never throws — a failure here (read-only
 * filesystem, disk full) must not affect the scan that just finished.
 *
 * @param {string} projectRoot
 * @param {{ suite: string, parallel: boolean, durationMs: number }} run
 */
function recordRun(projectRoot, { suite, parallel, durationMs } = {}) {
  try {
    if (artifactsDisabled()) return; // --no-artifacts / GATETEST_NO_ARTIFACTS=1: write nothing
    if (!projectRoot || !Number.isFinite(durationMs) || durationMs < 0) return;
    const history = loadHistory(projectRoot);
    const key = runKey(suite, parallel);
    const list = [...(history.runs[key] || []), Math.round(durationMs)].slice(-MAX_RUNS_PER_KEY);
    delete history.runs[key];
    history.runs[key] = list; // re-inserted last: the most recently used key survives the cap below
    const keys = Object.keys(history.runs);
    for (const k of keys.slice(0, Math.max(0, keys.length - MAX_KEYS))) delete history.runs[k];

    fs.mkdirSync(path.dirname(historyPath(projectRoot)), { recursive: true });
    fs.writeFileSync(historyPath(projectRoot), JSON.stringify(history, null, 2));
  } catch {
    // error-ok — history only feeds the next run's ETA line, never a reason
    // to fail or even warn about the scan that just completed.
  }
}

module.exports = { loadHistory, recordRun, historyPath, runKey, HISTORY_REL_PATH, MAX_RUNS_PER_KEY };
