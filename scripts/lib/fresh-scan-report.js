'use strict';
/**
 * Run one GateTest scan and read back ONLY a report that scan just wrote
 * (GT-F.28) — the one helper every corpus / fleet runner goes through
 * (Doctrine #4: real-world-precision, determinism-check, head-to-head).
 *
 * The defect: every runner spawned the CLI and then read
 * `<project>/.gatetest/reports/gatetest-report-latest.json`. A repo that
 * COMMITS that file (or a previous run's leftover in a reused checkout)
 * made a scan that crashed before its reporter ran look like a scan that
 * had measured the stale numbers: the runner printed a verdict about a
 * file the scan never wrote. A pass from a report nobody just made is the
 * "reports success while doing nothing" bug (Doctrine #1).
 *
 * The root fix is that the runner never reads the repo at all. The scan is
 * given a brand-new empty report directory (`isolatedChildReport`, which
 * passes `--report-dir <fresh mkdtemp>`; the flag beats the env and
 * `.gatetest.json`), so a file in it can only have been written by this
 * child. No report there means the scan wrote none: `report` is null and
 * `crash` says why. Callers treat that as NOT CHECKED, never as zero
 * findings.
 */

const fs = require('fs');
const { spawnSync } = require('child_process');
const { isolatedChildReport } = require('../../src/core/report-paths');

const ANSI_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

/**
 * Why a finished spawn does not count as a scan that ran to its end, or
 * null. A non-zero exit is NOT a crash by itself (a gate that blocks exits
 * 1 on purpose); a spawn error, a signal or a timeout is.
 * @param {{ error?: Error, status: number|null, signal?: string|null }} res
 * @returns {string|null}
 */
function crashReason(res) {
  if (res.error) return `the scan did not complete: ${res.error.message}`;
  if (res.status === null) return `the scan was killed${res.signal ? ` by ${res.signal}` : ''} before it finished`;
  return null;
}

/**
 * @param {string[]} argv full argv for `process.execPath`: the CLI script
 *   first, then its args (the helper appends `--report-dir <fresh dir>`)
 * @param {object} [spawnOptions] passed to spawnSync (cwd, env, timeout, ...)
 * @param {{ label?: string, spawn?: Function }} [opts] `spawn` is injectable for tests
 * @returns {{
 *   res: object,
 *   output: string,
 *   report: object|null,
 *   reportText: string|null,
 *   crash: string|null,
 *   noReport: string|null,
 * }} `report` / `reportText` are non-null only when THIS scan wrote a report
 *   that parses; `crash` is set when the process did not run to its end;
 *   `noReport` says why `report` is null (absent or unreadable), else null.
 */
function runFreshScan(argv, spawnOptions = {}, opts = {}) {
  const isolated = isolatedChildReport(opts.label || 'corpus');
  const spawn = opts.spawn || spawnSync;
  try {
    const env = { ...(spawnOptions.env || process.env), ...isolated.env };
    const res = spawn(process.execPath, [...argv, ...isolated.args], { encoding: 'utf8', ...spawnOptions, env });
    const output = `${res.stdout || ''}${res.stderr || ''}`.replace(ANSI_RE, '');
    const crash = crashReason(res);
    let reportText = null;
    let report = null;
    let noReport = null;
    try {
      reportText = fs.readFileSync(isolated.latestReport, 'utf8');
    } catch (err) { // error-ok — an absent report is the answer: noReport, reported by the caller as NOT CHECKED
      noReport = err && err.code === 'ENOENT'
        ? `the scan wrote no report (exit ${res.status})`
        : `the scan's report could not be read: ${err && err.message}`;
    }
    if (reportText !== null) {
      try {
        report = JSON.parse(reportText);
      } catch (err) { // error-ok — an unparseable report is NOT CHECKED, never "no findings"
        noReport = `the scan's report is not valid JSON: ${err.message}`;
        reportText = null;
      }
    }
    return { res, output, report, reportText, crash, noReport };
  } finally {
    isolated.cleanup();
  }
}

module.exports = { runFreshScan, crashReason, ANSI_RE };
