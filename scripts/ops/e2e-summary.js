#!/usr/bin/env node
'use strict';

// ============================================================================
// e2e-summary — pass/fail/skip/flaky counts and the failing files of one
// Playwright JSON report (`--reporter=json`, PLAYWRIGHT_JSON_OUTPUT_NAME).
// ============================================================================
// Read by .gluecron/workflows/e2e.yml's "Summarise" step and printed again
// by its verdict, so a red nightly names its failing files in the log tail
// instead of asking the reader to open the HTML report. The report's own
// `stats` block is the count of record (expected / unexpected / flaky /
// skipped, Playwright's words); the failing files are walked from the suite
// tree, keyed by spec file and the project each failure ran in, and each
// distinct failing assertion is printed once (its message and where it threw).
//
// A failure whose error's FIRST LINE is one of scripts/ops/e2e-not-checked.js's
// host-gap messages (the spec could not measure on this host — no colour
// emoji font, measured on nightly run 2) is listed under NOT CHECKED, with
// the fix, and `--not-checked-file <path>` appends one line per gap to the
// workflow's not-checked.txt so the verdict goes red naming the runner gap
// instead of reading the failure as the code's (docs/DOCTRINE.md #1, #6).
//
// Exit codes: 0 printed a summary; 2 the report was missing or not a
// Playwright JSON report (the caller writes NOT CHECKED, never a count of 0).

const fs = require('node:fs');
const path = require('node:path');
const { HOST_GAPS } = require('./e2e-not-checked');

/** Terminal escapes in a message: OSC (title, link), CSI (colour, cursor, erase), any other ESC pair. */
const ESCAPE_RE = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]|\u001b[ -/]*[0-~]?/g;
const CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/** The printable lines of a reported text: nothing in it can move, hide or recolour the log's own lines. */
function cleanLines(text) {
  return String(text).replace(ESCAPE_RE, '').split(/\r\n|\r|\n/).map((l) => l.replace(CONTROL_RE, '').trim()).filter(Boolean);
}

/**
 * The first line of a failed test's error, as a reader would quote it:
 * from the last attempt that recorded an error, colour codes stripped, the
 * `Error: ` / `TimeoutError: ` prefix dropped. '' when no attempt recorded one
 * (never a guessed line).
 * @param {{results?: Array<{error?: {message?: string}, errors?: Array<{message?: string}>}>}} test
 * @returns {string}
 */
function errorFirstLine(test) {
  const attempts = Array.isArray(test.results) ? test.results : [];
  for (let i = attempts.length - 1; i >= 0; i -= 1) {
    const r = attempts[i] || {};
    const errs = [r.error, ...(Array.isArray(r.errors) ? r.errors : [])].filter((e) => e && typeof e.message === 'string');
    for (const e of errs) {
      const [line] = cleanLines(e.message);
      if (line) return line.replace(/^(?:[A-Za-z]*Error|AssertionError):\s*/, '');
    }
  }
  return '';
}

/** How much of one failure's message is printed. */
const MAX_DETAIL_LINES = 12;
const MAX_DETAIL_WIDTH = 200;

/**
 * The failing assertion of a test: the message of the last attempt that
 * recorded one (its Locator / Expected / Received lines included, colour codes
 * stripped, bounded) and where it threw; [] when none was recorded. Only the
 * message and the location are read: never the stack, snippet or attachments.
 * @param {{results?: Array<{error?: {message?: string, location?: object}, errors?: Array<{message?: string, location?: object}>}>}} test
 * @returns {string[]}
 */
function errorDetail(test) {
  const attempts = Array.isArray(test.results) ? test.results : [];
  for (let i = attempts.length - 1; i >= 0; i -= 1) {
    const r = attempts[i] || {};
    const err = [r.error, ...(Array.isArray(r.errors) ? r.errors : [])].find((e) => e && typeof e.message === 'string' && e.message.trim());
    if (!err) continue;
    const all = cleanLines(err.message);
    const lines = all.slice(0, MAX_DETAIL_LINES).map((l) => (l.length > MAX_DETAIL_WIDTH ? `${l.slice(0, MAX_DETAIL_WIDTH)}…` : l));
    if (all.length > lines.length) lines.push(`… ${all.length - lines.length} more line(s) in results.json`);
    const at = err.location || r.errorLocation;
    if (at && at.file) lines.push(`at ${path.basename(at.file)}:${at.line}`);
    return lines;
  }
  return [];
}

/**
 * Walk a report's suite tree and collect every spec (leaf) with its file.
 * @param {object} report
 * @returns {Array<{file: string, title: string, line: number, ok: boolean, tests: object[]}>}
 */
function collectSpecs(report) {
  const out = [];
  const walk = (suite, file) => {
    const here = suite.file || file;
    for (const spec of suite.specs || []) out.push({ ...spec, file: spec.file || here });
    for (const child of suite.suites || []) walk(child, here);
  };
  for (const suite of report.suites || []) walk(suite, suite.file);
  return out;
}

/**
 * Summarise a parsed Playwright JSON report.
 * @param {object} report
 * @returns {{counts: {expected: number, unexpected: number, flaky: number, skipped: number, total: number},
 *   durationMs: number, failingFiles: Array<{file: string, unexpected: number, projects: string[]}>,
 *   failingTests: Array<{file: string, line: number, title: string, project: string, error: string, detail: string[]}>,
 *   notChecked: Array<{key: string, message: string, fix: string,
 *     tests: Array<{file: string, line: number, title: string, project: string, error: string}>}>}}
 */
function summarize(report) {
  if (!report || typeof report !== 'object' || !report.stats || !Array.isArray(report.suites)) {
    throw new TypeError('not a Playwright JSON report (no stats / suites)');
  }
  const s = report.stats;
  const counts = {
    expected: Number(s.expected) || 0,
    unexpected: Number(s.unexpected) || 0,
    flaky: Number(s.flaky) || 0,
    skipped: Number(s.skipped) || 0,
  };
  counts.total = counts.expected + counts.unexpected + counts.flaky + counts.skipped;
  const byFile = new Map();
  const failingTests = [];
  for (const spec of collectSpecs(report)) {
    for (const test of spec.tests || []) {
      if (test.status !== 'unexpected') continue;
      const project = test.projectName || test.projectId || 'default';
      failingTests.push({ file: spec.file, line: spec.line, title: cleanLines(spec.title).join(' '), project, error: errorFirstLine(test), detail: errorDetail(test) });
      const row = byFile.get(spec.file) || { file: spec.file, unexpected: 0, projects: new Set() };
      row.unexpected += 1;
      row.projects.add(project);
      byFile.set(spec.file, row);
    }
  }
  const failingFiles = [...byFile.values()]
    .map((r) => ({ file: r.file, unexpected: r.unexpected, projects: [...r.projects].sort() }))
    .sort((a, b) => b.unexpected - a.unexpected || a.file.localeCompare(b.file));
  // Host gaps: a failure whose first line IS a spec's not-checked message
  // (startsWith — the message is the whole line; a line that merely
  // mentions it later is a code failure that happened to quote it).
  const notChecked = HOST_GAPS
    .map((gap) => ({ ...gap, tests: failingTests.filter((t) => t.error.startsWith(gap.message)) }))
    .filter((gap) => gap.tests.length > 0);
  return { counts, durationMs: Number(s.duration) || 0, failingFiles, failingTests, notChecked };
}

/**
 * One line per host gap in the workflow's not-checked.txt shape
 * (`<area>: <sentence>`), naming how many tests and which files it covers
 * and the fix. Empty when the run reported no host gap.
 * @param {ReturnType<typeof summarize>} summary
 * @returns {string[]}
 */
function notCheckedLines(summary) {
  return summary.notChecked.map((gap) => {
    const files = [...new Set(gap.tests.map((t) => t.file))].sort();
    return `${gap.key}: ${gap.message} (${gap.tests.length} test(s) in ${files.join(', ')} failed with this message, so what they measure is unknown on this runner; ${gap.fix})`;
  });
}

/**
 * Every distinct failing assertion once, with the projects it failed in: the
 * counts say how much is red, this says why, without opening the artifact.
 * @param {ReturnType<typeof summarize>} summary
 * @returns {string[]}
 */
function assertionLines(summary) {
  const groups = new Map();
  for (const t of summary.failingTests) {
    const key = JSON.stringify([t.file, t.line, t.title, t.detail]);
    if (!groups.has(key)) groups.set(key, { ...t, projects: new Set() });
    groups.get(key).projects.add(t.project);
  }
  if (groups.size === 0) return [];
  const all = [...groups.values()];
  const out = [`failing assertions (${all.length} distinct):`];
  for (const g of all.slice(0, MAX_TEST_LINES)) {
    out.push(`  * ${g.file}:${g.line} [${[...g.projects].sort().join(', ')}] ${g.title}`);
    for (const l of g.detail.length ? g.detail : ['no error was recorded by any attempt']) out.push(`      | ${l}`);
  }
  if (all.length > MAX_TEST_LINES) out.push(`  … and ${all.length - MAX_TEST_LINES} more distinct failing assertion(s) in results.json`);
  return out;
}

/**
 * The text the workflow prints: one counts line, then the failing files.
 * @param {ReturnType<typeof summarize>} summary
 * @returns {string}
 */
function render(summary) {
  const c = summary.counts;
  const lines = [
    `e2e: passed=${c.expected} failed=${c.unexpected} flaky=${c.flaky} skipped=${c.skipped} total=${c.total} duration=${Math.round(summary.durationMs / 1000)}s`,
  ];
  if (summary.failingFiles.length === 0) {
    lines.push('failing files: none');
  } else {
    lines.push(`failing files (${summary.failingFiles.length}):`);
    for (const f of summary.failingFiles) {
      lines.push(`  - ${f.file}: ${f.unexpected} [${f.projects.join(', ')}]`);
    }
    // Every failing file is always listed; the per-test lines are capped so a
    // 100-failure night does not push the counts out of the log tail. The
    // full list is in results.json in the artifact.
    const shown = summary.failingTests.slice(0, MAX_TEST_LINES);
    for (const t of shown) {
      lines.push(`      ${t.file}:${t.line} [${t.project}] ${t.title}`);
    }
    if (summary.failingTests.length > shown.length) {
      lines.push(`      … and ${summary.failingTests.length - shown.length} more failing test(s); the full list is in results.json`);
    }
  }
  lines.push(...assertionLines(summary));
  if (summary.notChecked.length > 0) {
    lines.push(`NOT CHECKED (${summary.notChecked.length}): failures that say this runner could not measure, not that the code is wrong`);
    for (const line of notCheckedLines(summary)) lines.push(`  - ${line}`);
  }
  return lines.join('\n');
}

/** Per-test lines printed under the failing files; the files themselves are never cut. */
const MAX_TEST_LINES = 40;

/**
 * `e2e-summary.js <results.json> [--not-checked-file <path>]`: prints the
 * summary; with the option, also appends one line per host gap to that file
 * (nothing is appended when there is none).
 * @param {string[]} argv
 * @param {{stdout?: (s: string) => void, stderr?: (s: string) => void}} [io]
 * @returns {number} exit code
 */
function main(argv, io = {}) {
  const stdout = io.stdout || ((s) => process.stdout.write(`${s}\n`));
  const stderr = io.stderr || ((s) => process.stderr.write(`${s}\n`));
  const args = [...argv];
  let notCheckedFile = null;
  const at = args.indexOf('--not-checked-file');
  if (at >= 0) {
    notCheckedFile = args[at + 1] || null;
    if (!notCheckedFile) {
      stderr('usage: e2e-summary.js <results.json> [--not-checked-file <path>]');
      return 2;
    }
    args.splice(at, 2);
  }
  const file = args[0];
  if (!file) {
    stderr('usage: e2e-summary.js <results.json> [--not-checked-file <path>]');
    return 2;
  }
  let report;
  try {
    report = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
  } catch (err) {
    stderr(`e2e-summary: cannot read ${file}: ${err && err.message ? err.message : err}`);
    return 2;
  }
  let summary;
  try {
    summary = summarize(report);
  } catch (err) {
    stderr(`e2e-summary: ${file}: ${err.message}`);
    return 2;
  }
  stdout(render(summary));
  if (notCheckedFile) {
    const lines = notCheckedLines(summary);
    if (lines.length > 0) {
      try {
        fs.appendFileSync(path.resolve(notCheckedFile), `${lines.join('\n')}\n`);
      } catch (err) {
        stderr(`e2e-summary: cannot append to ${notCheckedFile}: ${err && err.message ? err.message : err}`);
        return 2;
      }
    }
  }
  return 0;
}

module.exports = { summarize, render, main, errorFirstLine, errorDetail, notCheckedLines, MAX_TEST_LINES };

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
