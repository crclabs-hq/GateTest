'use strict';

/**
 * Deterministic LPT test-suite sharding and honest partial-sweep reporting
 * for loaded machines (KI 216 / GT-F.278).
 *
 * Enforces three-state honesty: a sweep that hits a wall-clock deadline or
 * leaves queued files unstarted can never report PASSED.
 */

const DEFAULT_FILE_MS = 1000;

const VERDICT = Object.freeze({
  PASSED: 'PASSED',
  FAILED: 'FAILED',
  PARTIAL_NOT_CHECKED: 'PARTIAL_NOT_CHECKED',
});

const STATUS_PRECEDENCE = Object.freeze({ passed: 1, notRun: 2, timedOut: 3, failed: 4 });

const compareLex = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function resolveFileWeightMs(file, timingsByFile, defaultMs) {
  if (!timingsByFile || typeof timingsByFile !== 'object') return defaultMs;
  const raw = timingsByFile instanceof Map
    ? timingsByFile.get(file)
    : Object.prototype.hasOwnProperty.call(timingsByFile, file) ? timingsByFile[file] : undefined;
  const ms = raw && typeof raw === 'object' ? raw.ms : raw;
  return typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? ms : defaultMs;
}

function pickLightestShard(shards) {
  let best = shards[0];
  for (let i = 1; i < shards.length; i += 1) {
    const cur = shards[i];
    const lighter = cur.estimatedMs < best.estimatedMs
      || (cur.estimatedMs === best.estimatedMs && cur.files.length < best.files.length)
      || (cur.estimatedMs === best.estimatedMs && cur.files.length === best.files.length && cur.index < best.index);
    if (lighter) best = cur;
  }
  return best;
}

function partitionTestFilesIntoShards(files, options = {}) {
  if (!Array.isArray(files)) throw new TypeError('files must be an array of file paths');
  const { shardCount, timingsByFile = {}, defaultMs = DEFAULT_FILE_MS } = options;
  if (!Number.isInteger(shardCount) || shardCount < 1) {
    throw new RangeError('shardCount must be an integer >= 1');
  }
  if (typeof defaultMs !== 'number' || !Number.isFinite(defaultMs) || defaultMs <= 0) {
    throw new RangeError('defaultMs must be a positive finite number');
  }

  const seen = new Set();
  const weighted = [];
  for (const file of files) {
    if (typeof file !== 'string' || file.trim().length === 0) {
      throw new TypeError('every entry in files must be a non-empty string');
    }
    if (seen.has(file)) continue;
    seen.add(file);
    weighted.push({ file, ms: resolveFileWeightMs(file, timingsByFile, defaultMs) });
  }
  weighted.sort((a, b) => (b.ms !== a.ms ? b.ms - a.ms : compareLex(a.file, b.file)));

  const shards = Array.from({ length: shardCount }, (_, index) => ({
    index,
    shardId: `${index + 1}/${shardCount}`,
    files: [],
    estimatedMs: 0,
  }));
  for (const item of weighted) {
    const target = pickLightestShard(shards);
    target.files.push(item.file);
    target.estimatedMs += item.ms;
  }

  const loads = shards.map((s) => s.estimatedMs);
  const maxShardMs = Math.max(...loads);
  const minShardMs = Math.min(...loads);
  return {
    shardCount,
    totalFiles: weighted.length,
    totalEstimatedMs: loads.reduce((sum, ms) => sum + ms, 0),
    maxShardMs,
    minShardMs,
    imbalanceMs: maxShardMs - minShardMs,
    shards,
  };
}

function normalizeFileStatus(status) {
  if (status === 'passed' || status === 'pass') return 'passed';
  if (status === 'failed' || status === 'fail') return 'failed';
  if (status === 'timedOut' || status === 'timed_out' || status === 'timeout') return 'timedOut';
  return 'notRun';
}

function collectCategorizedFiles(fileResults, expectedFiles) {
  const byFile = new Map();
  for (const entry of fileResults) {
    if (!entry || typeof entry.file !== 'string' || entry.file.trim().length === 0) {
      throw new TypeError('each fileResult must include a non-empty string file');
    }
    const nextStatus = normalizeFileStatus(entry.status);
    const prevStatus = byFile.get(entry.file);
    if (!prevStatus || STATUS_PRECEDENCE[nextStatus] > STATUS_PRECEDENCE[prevStatus]) {
      byFile.set(entry.file, nextStatus);
    }
  }
  if (Array.isArray(expectedFiles)) {
    for (const file of expectedFiles) {
      if (typeof file !== 'string' || file.trim().length === 0) {
        throw new TypeError('expectedFiles must contain non-empty strings');
      }
      if (!byFile.has(file)) byFile.set(file, 'notRun');
    }
  }

  const buckets = { passed: [], failed: [], timedOut: [], notRun: [] };
  for (const [file, status] of byFile.entries()) buckets[status].push(file);
  for (const list of Object.values(buckets)) list.sort(compareLex);
  return { buckets, seenCount: byFile.size };
}

function resolveSweepVerdict({ totalFiles, finishedCount, failedCount, notRunCount, timedOut }) {
  if (failedCount > 0) return VERDICT.FAILED;
  if (totalFiles > 0 && finishedCount === totalFiles && notRunCount === 0 && !timedOut) {
    return VERDICT.PASSED;
  }
  return VERDICT.PARTIAL_NOT_CHECKED;
}

function buildSweepReason(stats) {
  const { verdict, finishedCount, totalFiles, failedCount, timedOutCount, notRunCount, timedOut, deadlineMs } = stats;
  const deadlineNote = deadlineMs != null ? ` after ${deadlineMs}ms deadline` : '';
  const notChecked = notRunCount + timedOutCount;
  if (verdict === VERDICT.PASSED) {
    return `All ${finishedCount}/${totalFiles} test files finished and passed.`;
  }
  if (verdict === VERDICT.FAILED) {
    const partial = notChecked > 0 || timedOut
      ? ` (${finishedCount}/${totalFiles} finished, ${notChecked} not checked${deadlineNote})`
      : ` (${finishedCount}/${totalFiles} finished)`;
    return `${failedCount} test file${failedCount === 1 ? '' : 's'} failed${partial}.`;
  }
  if (totalFiles === 0) {
    return 'No test files were executed (0/0 finished); refusing to report PASSED.';
  }
  return `Sweep incomplete${deadlineNote}: ${finishedCount}/${totalFiles} finished, ${notChecked} not checked (${timedOutCount} timed out, ${notRunCount} not run).`;
}

function summarizeSweepExecution(input = {}) {
  const { totalFiles, fileResults = [], timedOut = false, deadlineMs = null, expectedFiles = null } = input;
  if (!Array.isArray(fileResults)) throw new TypeError('fileResults must be an array');
  if (deadlineMs !== null && (typeof deadlineMs !== 'number' || !Number.isFinite(deadlineMs) || deadlineMs <= 0)) {
    throw new RangeError('deadlineMs must be null or a positive finite number');
  }

  const { buckets, seenCount } = collectCategorizedFiles(fileResults, expectedFiles);
  const resolvedTotal = totalFiles == null && Array.isArray(expectedFiles) ? expectedFiles.length : totalFiles;
  if (!Number.isInteger(resolvedTotal) || resolvedTotal < 0) {
    throw new RangeError('totalFiles must be an integer >= 0');
  }
  if (seenCount > resolvedTotal) {
    throw new RangeError(`fileResults count (${seenCount}) exceeds totalFiles (${resolvedTotal})`);
  }

  const unaccountedNotRunCount = resolvedTotal - seenCount;
  const passedCount = buckets.passed.length;
  const failedCount = buckets.failed.length;
  const timedOutCount = buckets.timedOut.length;
  const notRunCount = buckets.notRun.length + unaccountedNotRunCount;
  const finishedCount = passedCount + failedCount;
  const notCheckedCount = notRunCount + timedOutCount;
  const effectiveTimedOut = Boolean(timedOut) || timedOutCount > 0;
  const verdict = resolveSweepVerdict({
    totalFiles: resolvedTotal, finishedCount, failedCount, notRunCount, timedOut: effectiveTimedOut,
  });

  const summary = {
    verdict, totalFiles: resolvedTotal, finishedCount, passedCount, failedCount, timedOutCount,
    notRunCount, notCheckedCount, unaccountedNotRunCount, timedOut: effectiveTimedOut, deadlineMs,
    passedFiles: buckets.passed, failedFiles: buckets.failed,
    timedOutFiles: buckets.timedOut, notRunFiles: buckets.notRun,
  };
  summary.reason = buildSweepReason(summary);
  return summary;
}

function formatSweepSummaryLine(summary, options = {}) {
  if (!summary || typeof summary !== 'object' || typeof summary.verdict !== 'string') {
    throw new TypeError('summary must be a valid object from summarizeSweepExecution()');
  }
  const notChecked = typeof summary.notCheckedCount === 'number'
    ? summary.notCheckedCount
    : (summary.notRunCount || 0) + (summary.timedOutCount || 0);
  const deadlinePart = summary.deadlineMs != null ? `, deadline ${summary.deadlineMs}ms` : '';
  const head = `SWEEP ${summary.verdict}: ${summary.finishedCount}/${summary.totalFiles} finished, ${notChecked} not checked (${summary.passedCount} passed, ${summary.failedCount} failed, ${summary.timedOutCount} timed out${deadlinePart})`;
  if (!options.multiline) return head;

  const lines = [head, `Reason: ${summary.reason}`];
  const sections = [
    ['Failed', summary.failedFiles],
    ['Timed out', summary.timedOutFiles],
    ['Not run', summary.notRunFiles],
  ];
  for (const [label, list] of sections) {
    if (Array.isArray(list) && list.length > 0) lines.push(`${label} (${list.length}): ${list.join(', ')}`);
  }
  if (summary.unaccountedNotRunCount > 0) {
    lines.push(`Unstarted (unnamed): ${summary.unaccountedNotRunCount}`);
  }
  return lines.join('\n');
}

module.exports = {
  DEFAULT_FILE_MS,
  VERDICT,
  partitionTestFilesIntoShards,
  summarizeSweepExecution,
  formatSweepSummaryLine,
};
