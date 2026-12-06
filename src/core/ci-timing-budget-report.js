'use strict';

/**
 * CI Numbers — per-file test duration aggregation, LPT shard planning,
 * and CI step-timing budget evaluation (GT-0.2).
 *
 * Strict three-state honesty (PASSED / BLOCKED / NOT CHECKED): empty,
 * missing, negative, or malformed inputs always report NOT CHECKED.
 */

const DEFAULT_TOP_N = 10;
const DEFAULT_SLOW_FILE_MS = 15000;
const DEFAULT_SHARD_COUNT = 4;
const DEFAULT_DURATION_MS = 500;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNonNegNumber = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const isNonNegInt = (v) => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const compareStrings = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const bySlowest = (a, b) => (b.durationMs - a.durationMs) || compareStrings(a.file, b.file);
const toPublicEntry = (e) => ({ file: e.file, durationMs: e.durationMs, passed: e.passed, failed: e.failed });

function percentile(sortedAsc, p) {
  if (!sortedAsc.length) return null;
  return sortedAsc[Math.max(0, Math.ceil((p / 100) * sortedAsc.length) - 1)];
}

function parseOutcome(record) {
  const hasPassed = record.passed !== undefined;
  const hasFailed = record.failed !== undefined;
  const hasStatus = record.status !== undefined;
  if (hasPassed && typeof record.passed !== 'boolean' && !isNonNegInt(record.passed)) {
    return { ok: false, reason: 'invalid passed value' };
  }
  if (hasFailed && typeof record.failed !== 'boolean' && !isNonNegInt(record.failed)) {
    return { ok: false, reason: 'invalid failed value' };
  }
  if (hasStatus && record.status !== 'pass' && record.status !== 'fail' && record.status !== 'unfinished') {
    return { ok: false, reason: `invalid status "${String(record.status)}"` };
  }
  const failedFromField = hasFailed && (record.failed === true || (typeof record.failed === 'number' && record.failed > 0));
  const isFailed = failedFromField || (!hasFailed && record.passed === false) || (hasStatus && record.status !== 'pass');
  const passed = hasPassed ? record.passed : (hasStatus ? (record.status === 'pass' ? 1 : 0) : (isFailed ? 0 : 1));
  const failed = hasFailed ? record.failed : (isFailed ? 1 : 0);
  return { ok: true, passed, failed, isFailed };
}

function normalizeTimingRecord(record, index) {
  if (!isPlainObject(record)) return { ok: false, reason: `record[${index}] is not an object` };
  if (typeof record.file !== 'string' || !record.file.trim()) {
    return { ok: false, reason: `record[${index}] has missing or empty file path` };
  }
  const rawDuration = record.durationMs !== undefined ? record.durationMs : record.ms;
  if (!isNonNegNumber(rawDuration)) {
    return { ok: false, reason: `record[${index}] (${record.file}) has invalid or negative duration` };
  }
  const outcome = parseOutcome(record);
  if (!outcome.ok) return { ok: false, reason: `record[${index}] (${record.file}): ${outcome.reason}` };
  return {
    ok: true,
    entry: {
      file: record.file.trim(),
      durationMs: rawDuration,
      passed: outcome.passed,
      failed: outcome.failed,
      isFailed: outcome.isFailed,
    },
  };
}

function emptyTimingSummary(reason) {
  return {
    status: 'NOT CHECKED', reason, totalFiles: 0, totalDurationMs: 0,
    p50Ms: null, p95Ms: null, slowestFiles: [], overThresholdFiles: [], failedFiles: [],
  };
}

/** Aggregate per-file test durations and outcomes into percentiles, slow files, and failures. */
function summarizeTestTimings(records, options = {}) {
  if (!isPlainObject(options)) return emptyTimingSummary('options must be a plain object');
  const topN = options.topN === undefined ? DEFAULT_TOP_N : options.topN;
  const slowFileMs = options.slowFileMs === undefined ? DEFAULT_SLOW_FILE_MS : options.slowFileMs;
  if (!isNonNegInt(topN)) return emptyTimingSummary('topN must be a non-negative integer');
  if (!isNonNegNumber(slowFileMs)) return emptyTimingSummary('slowFileMs must be a non-negative finite number');
  if (!Array.isArray(records) || records.length === 0) {
    return emptyTimingSummary('no per-file test timing records were provided');
  }
  const entries = [];
  for (let i = 0; i < records.length; i += 1) {
    const parsed = normalizeTimingRecord(records[i], i);
    if (!parsed.ok) return emptyTimingSummary(parsed.reason);
    entries.push(parsed.entry);
  }
  const durationsAsc = entries.map((e) => e.durationMs).sort((a, b) => a - b);
  const totalDurationMs = entries.reduce((sum, e) => sum + e.durationMs, 0);
  const slowestFiles = entries.slice().sort(bySlowest).slice(0, topN).map(toPublicEntry);
  const overThresholdFiles = entries.filter((e) => e.durationMs > slowFileMs).sort(bySlowest).map(toPublicEntry);
  const failedFiles = entries.filter((e) => e.isFailed).sort(bySlowest).map(toPublicEntry);
  const reasons = [];
  if (failedFiles.length > 0) reasons.push(`${failedFiles.length} test file(s) failed`);
  if (overThresholdFiles.length > 0) reasons.push(`${overThresholdFiles.length} test file(s) exceeded ${slowFileMs}ms`);
  return {
    status: reasons.length > 0 ? 'BLOCKED' : 'PASSED',
    reason: reasons.length > 0 ? reasons.join('; ') : null,
    totalFiles: entries.length,
    totalDurationMs,
    p50Ms: percentile(durationsAsc, 50),
    p95Ms: percentile(durationsAsc, 95),
    slowestFiles,
    overThresholdFiles,
    failedFiles,
  };
}

function emptyShardPlan(reason, shardCount) {
  return {
    status: 'NOT CHECKED', reason, shardCount, totalFiles: 0, totalDurationMs: 0,
    makespanMs: 0, idealMs: 0, imbalanceRatio: null, shards: [],
  };
}

function normalizeShardItem(record, index, defaultDurationMs) {
  if (typeof record === 'string') {
    const trimmed = record.trim();
    if (!trimmed) return { ok: false, reason: `record[${index}] has empty file path` };
    return { ok: true, item: { file: trimmed, durationMs: defaultDurationMs, estimated: true, index } };
  }
  if (!isPlainObject(record)) return { ok: false, reason: `record[${index}] is not an object or file path` };
  if (typeof record.file !== 'string' || !record.file.trim()) {
    return { ok: false, reason: `record[${index}] has missing or empty file path` };
  }
  const hasDuration = record.durationMs !== undefined && record.durationMs !== null;
  const hasMs = record.ms !== undefined && record.ms !== null;
  if (!hasDuration && !hasMs) {
    return { ok: true, item: { file: record.file.trim(), durationMs: defaultDurationMs, estimated: true, index } };
  }
  const raw = hasDuration ? record.durationMs : record.ms;
  if (!isNonNegNumber(raw)) {
    return { ok: false, reason: `record[${index}] (${record.file}) has invalid or negative duration` };
  }
  return { ok: true, item: { file: record.file.trim(), durationMs: raw, estimated: false, index } };
}

function packLptShards(items, shardCount) {
  const sorted = items.slice().sort(
    (a, b) => (b.durationMs - a.durationMs) || compareStrings(a.file, b.file) || (a.index - b.index),
  );
  const shards = Array.from({ length: shardCount }, (_, index) => ({
    index, totalDurationMs: 0, fileCount: 0, estimatedCount: 0, files: [],
  }));
  for (const item of sorted) {
    let target = shards[0];
    for (let s = 1; s < shards.length; s += 1) {
      if (shards[s].totalDurationMs < target.totalDurationMs) target = shards[s];
    }
    target.files.push(item.file);
    target.totalDurationMs += item.durationMs;
    target.fileCount += 1;
    if (item.estimated) target.estimatedCount += 1;
  }
  return shards;
}

/** Deterministic Longest Processing Time first (LPT) shard planner across shardCount bins. */
function planBalancedTestShards(records, options = {}) {
  if (!isPlainObject(options)) return emptyShardPlan('options must be a plain object', DEFAULT_SHARD_COUNT);
  const shardCount = options.shardCount === undefined ? DEFAULT_SHARD_COUNT : options.shardCount;
  const defaultDurationMs = options.defaultDurationMs === undefined ? DEFAULT_DURATION_MS : options.defaultDurationMs;
  if (!isNonNegInt(shardCount) || shardCount < 1) {
    return emptyShardPlan('shardCount must be an integer >= 1', shardCount);
  }
  if (!isNonNegNumber(defaultDurationMs) || defaultDurationMs <= 0) {
    return emptyShardPlan('defaultDurationMs must be a positive finite number', shardCount);
  }
  if (!Array.isArray(records) || records.length === 0) {
    return emptyShardPlan('no test files were provided for shard planning', shardCount);
  }
  const items = [];
  for (let i = 0; i < records.length; i += 1) {
    const parsed = normalizeShardItem(records[i], i, defaultDurationMs);
    if (!parsed.ok) return emptyShardPlan(parsed.reason, shardCount);
    items.push(parsed.item);
  }
  const shards = packLptShards(items, shardCount);
  const totalDurationMs = items.reduce((sum, item) => sum + item.durationMs, 0);
  const makespanMs = shards.reduce((max, s) => Math.max(max, s.totalDurationMs), 0);
  const idealMs = totalDurationMs / shardCount;
  const imbalanceRatio = idealMs > 0 ? makespanMs / idealMs : 1;
  return {
    status: 'PASSED', reason: null, shardCount, totalFiles: items.length,
    totalDurationMs, makespanMs, idealMs, imbalanceRatio, shards,
  };
}

function emptyBudgetResult(reason, missingSteps = []) {
  return {
    status: 'NOT CHECKED', reason, overBudget: [], missingSteps, invalidSteps: [], totalObservedMs: 0,
  };
}

/** Evaluate observed CI step timings against explicit millisecond budgets. */
function evaluateStepTimingBudgets(stepTimings, budgetsMs) {
  if (!isPlainObject(budgetsMs)) return emptyBudgetResult('budgetsMs must be a non-empty plain object');
  const budgetKeys = Object.keys(budgetsMs).sort(compareStrings);
  if (budgetKeys.length === 0) return emptyBudgetResult('budgetsMs has no configured step budgets');
  for (const step of budgetKeys) {
    if (!isNonNegNumber(budgetsMs[step])) {
      return emptyBudgetResult(`budget for step "${step}" must be a non-negative finite number`);
    }
  }
  if (!isPlainObject(stepTimings)) return emptyBudgetResult('stepTimings must be a plain object', budgetKeys);
  const invalidSteps = [];
  let totalObservedMs = 0;
  for (const step of Object.keys(stepTimings).sort(compareStrings)) {
    const val = stepTimings[step];
    if (val === undefined || val === null) continue;
    if (!isNonNegNumber(val)) invalidSteps.push(step);
    else totalObservedMs += val;
  }
  const missingSteps = [];
  const overBudget = [];
  for (const step of budgetKeys) {
    const val = Object.prototype.hasOwnProperty.call(stepTimings, step) ? stepTimings[step] : undefined;
    if (val === undefined || val === null) missingSteps.push(step);
    else if (isNonNegNumber(val) && val > budgetsMs[step]) {
      overBudget.push({ step, observedMs: val, budgetMs: budgetsMs[step], excessMs: val - budgetsMs[step] });
    }
  }
  overBudget.sort((a, b) => (b.excessMs - a.excessMs) || compareStrings(a.step, b.step));
  if (overBudget.length > 0) {
    const names = overBudget.map((o) => `${o.step} (${o.observedMs}ms > ${o.budgetMs}ms)`).join(', ');
    return { status: 'BLOCKED', reason: `step timing budget exceeded: ${names}`, overBudget, missingSteps, invalidSteps, totalObservedMs };
  }
  if (missingSteps.length > 0 || invalidSteps.length > 0) {
    const parts = [];
    if (missingSteps.length > 0) parts.push(`missing required step(s): ${missingSteps.join(', ')}`);
    if (invalidSteps.length > 0) parts.push(`invalid timing for step(s): ${invalidSteps.join(', ')}`);
    return { status: 'NOT CHECKED', reason: parts.join('; '), overBudget, missingSteps, invalidSteps, totalObservedMs };
  }
  return { status: 'PASSED', reason: null, overBudget, missingSteps, invalidSteps, totalObservedMs };
}

module.exports = { summarizeTestTimings, planBalancedTestShards, evaluateStepTimingBudgets };
