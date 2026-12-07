'use strict';

/**
 * Sweep deadline & timings-file helpers for `scripts/run-tests.js` (KI 216 / GT-F.278).
 * Wires `src/core/sweep-shard-reporter.js` so wall-clock cutoffs and signal kills
 * always emit an honest per-file partial summary instead of hanging or passing silently.
 */

const fs = require('fs');
const { VERDICT, summarizeSweepExecution, formatSweepSummaryLine } = require('../../src/core/sweep-shard-reporter');

function loadTimingsMap(timingsPath) {
  let raw;
  try { raw = fs.readFileSync(timingsPath, 'utf8'); } catch (err) {
    throw new Error(`--timings-in could not read ${timingsPath}: ${err.message}`);
  }
  let parsed;
  try { parsed = JSON.parse(raw); } catch (err) {
    throw new Error(`--timings-in invalid JSON in ${timingsPath}: ${err.message}`);
  }
  const map = {};
  if (Array.isArray(parsed)) {
    for (const rec of parsed) {
      if (rec && typeof rec.file === 'string' && typeof rec.ms === 'number' && Number.isFinite(rec.ms) && rec.ms > 0) {
        map[rec.file] = rec.ms;
      }
    }
    return map;
  }
  if (parsed && typeof parsed === 'object') {
    for (const [k, v] of Object.entries(parsed)) {
      const ms = v && typeof v === 'object' ? v.ms : v;
      if (typeof ms === 'number' && Number.isFinite(ms) && ms > 0) map[k] = ms;
    }
    return map;
  }
  throw new Error(`--timings-in expected a JSON array or object in ${timingsPath}`);
}

function buildPartialSummary(runState, inFlightFiles, verdictFn) {
  const fileResults = runState.completed.map((r) => ({ file: r.file, status: !verdictFn(r) ? 'passed' : 'failed' }));
  for (const file of inFlightFiles) fileResults.push({ file, status: 'timedOut' });
  return summarizeSweepExecution({
    totalFiles: runState.files.length,
    expectedFiles: runState.files,
    fileResults,
    timedOut: true,
    deadlineMs: runState.deadlineMs,
  });
}

function emitPartialSweepReport(runState, inFlightFiles, verdictFn, printFailureFn) {
  if (runState.reported) return null;
  runState.reported = true;
  if (printFailureFn) {
    for (const r of runState.completed) {
      const reason = verdictFn(r);
      if (reason) printFailureFn(r, reason);
    }
  }
  const summary = buildPartialSummary(runState, inFlightFiles, verdictFn);
  process.stdout.write(`\n${formatSweepSummaryLine(summary, { multiline: true })}\n`);
  return summary.verdict === VERDICT.FAILED ? 1 : 2;
}

module.exports = { VERDICT, loadTimingsMap, buildPartialSummary, emitPartialSweepReport };
