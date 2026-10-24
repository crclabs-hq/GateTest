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
// tree, keyed by spec file and the project each failure ran in.
//
// Exit codes: 0 printed a summary; 2 the report was missing or not a
// Playwright JSON report (the caller writes NOT CHECKED, never a count of 0).

const fs = require('node:fs');
const path = require('node:path');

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
 *   failingTests: Array<{file: string, line: number, title: string, project: string}>}}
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
      failingTests.push({ file: spec.file, line: spec.line, title: spec.title, project });
      const row = byFile.get(spec.file) || { file: spec.file, unexpected: 0, projects: new Set() };
      row.unexpected += 1;
      row.projects.add(project);
      byFile.set(spec.file, row);
    }
  }
  const failingFiles = [...byFile.values()]
    .map((r) => ({ file: r.file, unexpected: r.unexpected, projects: [...r.projects].sort() }))
    .sort((a, b) => b.unexpected - a.unexpected || a.file.localeCompare(b.file));
  return { counts, durationMs: Number(s.duration) || 0, failingFiles, failingTests };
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
  return lines.join('\n');
}

/** Per-test lines printed under the failing files; the files themselves are never cut. */
const MAX_TEST_LINES = 40;

/**
 * @param {string[]} argv
 * @param {{stdout?: (s: string) => void, stderr?: (s: string) => void}} [io]
 * @returns {number} exit code
 */
function main(argv, io = {}) {
  const stdout = io.stdout || ((s) => process.stdout.write(`${s}\n`));
  const stderr = io.stderr || ((s) => process.stderr.write(`${s}\n`));
  const file = argv[0];
  if (!file) {
    stderr('usage: e2e-summary.js <results.json>');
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
  return 0;
}

module.exports = { summarize, render, main, MAX_TEST_LINES };

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
