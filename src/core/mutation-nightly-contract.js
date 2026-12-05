'use strict';

/**
 * Merjax mutation nightly contract:
 *  - Honest three-state evaluation of nightly mutation runs
 *  - Deterministic wall-clock budget partitioning across workers
 *  - Post-run and post-SIGTERM sandbox cleanliness auditing
 */

const fs = require('fs');
const path = require('path');

const STATUS = Object.freeze({ PASSED: 'PASSED', BLOCKED: 'BLOCKED', NOT_CHECKED: 'NOT CHECKED' });
const DEFAULTS = Object.freeze({
  maxDropPct: 2, minMutants: 10, maxWallClockMs: 1200000,
  perMutantTimeoutMs: 15000, concurrency: 4, maxMutantsPerFile: 50, scanDepth: 4,
});
const DEFAULT_TEMP_PREFIXES = Object.freeze(['gt-mut-', 'gt-mutate-']);

const round2 = (n) => Math.round(n * 100) / 100;
const isNonNegInt = (n) => typeof n === 'number' && Number.isInteger(n) && n >= 0;
const isFiniteNonNeg = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0;

function validateEvalInputs(opts) {
  const errs = [];
  for (const k of ['killed', 'survived', 'timedOut', 'errors', 'skipped']) {
    if (!isNonNegInt(opts[k])) errs.push(`${k} must be a non-negative integer`);
  }
  if (!isFiniteNonNeg(opts.maxDropPct)) errs.push('maxDropPct must be a non-negative finite number');
  if (!isNonNegInt(opts.minMutants) || opts.minMutants < 1) errs.push('minMutants must be a positive integer');
  if (opts.baselineScore !== null && opts.baselineScore !== undefined) {
    if (!isFiniteNonNeg(opts.baselineScore) || opts.baselineScore > 100) {
      errs.push('baselineScore must be between 0 and 100');
    }
  }
  if (!Array.isArray(opts.criticalSurvivors)) errs.push('criticalSurvivors must be an array');
  return errs;
}

function classifyEval(opts, scorePct, deltaPct, totalEvaluated) {
  const notChecked = [];
  if (opts.errors > 0) notChecked.push(`${opts.errors} mutant execution error(s); cannot report PASSED`);
  if (totalEvaluated < opts.minMutants) {
    notChecked.push(`only ${totalEvaluated} mutant(s) evaluated (minMutants=${opts.minMutants})`);
  }
  const blocked = [];
  if (opts.criticalSurvivors.length > 0) {
    blocked.push(`${opts.criticalSurvivors.length} critical security-guard mutant(s) survived`);
  }
  if (deltaPct !== null && deltaPct < -opts.maxDropPct) {
    blocked.push(
      `score ${scorePct}% dropped ${Math.abs(deltaPct)}% below baseline ${opts.baselineScore}% (maxDropPct=${opts.maxDropPct}%)`,
    );
  }
  if (opts.criticalSurvivors.length > 0) return { status: STATUS.BLOCKED, reasons: [...blocked, ...notChecked] };
  if (notChecked.length > 0) return { status: STATUS.NOT_CHECKED, reasons: notChecked };
  if (blocked.length > 0) return { status: STATUS.BLOCKED, reasons: blocked };
  return { status: STATUS.PASSED, reasons: [] };
}

function evaluateMutationNightlyResult(input = {}) {
  const validObj = Boolean(input && typeof input === 'object' && !Array.isArray(input));
  const opts = {
    killed: 0, survived: 0, timedOut: 0, errors: 0, skipped: 0,
    baselineScore: null, maxDropPct: DEFAULTS.maxDropPct,
    minMutants: DEFAULTS.minMutants, criticalSurvivors: [],
    ...(validObj ? input : {}),
  };
  const invalid = validObj ? validateEvalInputs(opts) : ['result payload must be an object'];
  if (invalid.length > 0) {
    return {
      status: STATUS.NOT_CHECKED, scorePct: null, deltaPct: null, totalEvaluated: 0,
      killed: 0, survived: 0, timedOut: 0, errors: 0, skipped: 0, reasons: invalid,
    };
  }
  const totalEvaluated = opts.killed + opts.survived + opts.timedOut;
  const scorePct = totalEvaluated > 0 ? round2((opts.killed / totalEvaluated) * 100) : null;
  const deltaPct = scorePct !== null && typeof opts.baselineScore === 'number'
    ? round2(scorePct - opts.baselineScore)
    : null;
  const { status, reasons } = classifyEval(opts, scorePct, deltaPct, totalEvaluated);
  return {
    status, scorePct, deltaPct, totalEvaluated,
    killed: opts.killed, survived: opts.survived, timedOut: opts.timedOut,
    errors: opts.errors, skipped: opts.skipped, reasons,
  };
}

function normalizeTargetFiles(targetFiles) {
  const seen = new Map();
  for (const item of targetFiles) {
    const raw = typeof item === 'string' ? item : item && item.file;
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const file = raw.trim();
    const priority = item && typeof item === 'object' && Number.isFinite(item.priority) ? item.priority : 0;
    const estimatedMutants = item && typeof item === 'object' && isNonNegInt(item.estimatedMutants)
      ? item.estimatedMutants
      : null;
    const prev = seen.get(file);
    if (!prev || priority > prev.priority) seen.set(file, { file, priority, estimatedMutants });
  }
  return Array.from(seen.values()).sort((a, b) => (
    b.priority !== a.priority ? b.priority - a.priority : (a.file < b.file ? -1 : a.file > b.file ? 1 : 0)
  ));
}

function emptyBudgetPlan(reasons, deferredFiles = []) {
  return {
    status: STATUS.NOT_CHECKED, partitions: [], totalMutantBudget: 0, scheduledMutants: 0,
    maxMutantsPerFile: 0, estimatedWallClockMs: 0, truncated: deferredFiles.length > 0,
    deferredFiles, reasons,
  };
}

function validateBudgetOpts(opts) {
  const errs = [];
  if (!Array.isArray(opts.targetFiles)) errs.push('targetFiles must be an array');
  if (!Number.isFinite(opts.maxWallClockMs) || opts.maxWallClockMs <= 0) errs.push('maxWallClockMs must be > 0');
  if (!Number.isFinite(opts.perMutantTimeoutMs) || opts.perMutantTimeoutMs <= 0) {
    errs.push('perMutantTimeoutMs must be > 0');
  }
  if (!isNonNegInt(opts.concurrency) || opts.concurrency < 1) errs.push('concurrency must be a positive integer');
  if (!isNonNegInt(opts.maxMutantsPerFile) || opts.maxMutantsPerFile < 1) {
    errs.push('maxMutantsPerFile must be a positive integer');
  }
  return errs;
}

function assignPartitions(files, { workerCount, slotsPerWorker, baseCap, perMutantTimeoutMs }) {
  const partitions = Array.from({ length: workerCount }, (_, workerIndex) => ({
    workerIndex, files: [], allocatedMutants: 0, estimatedDurationMs: 0,
  }));
  const deferredFiles = [];
  let scheduledMutants = 0;
  for (const entry of files) {
    let best = partitions[0];
    for (let i = 1; i < partitions.length; i += 1) {
      if (partitions[i].allocatedMutants < best.allocatedMutants) best = partitions[i];
    }
    const remaining = slotsPerWorker - best.allocatedMutants;
    if (remaining <= 0) { deferredFiles.push(entry.file); continue; }
    const wanted = entry.estimatedMutants === null ? baseCap : Math.min(baseCap, entry.estimatedMutants);
    if (wanted <= 0) continue;
    const mutantCap = Math.min(wanted, remaining);
    best.files.push({ file: entry.file, mutantCap });
    best.allocatedMutants += mutantCap;
    best.estimatedDurationMs = best.allocatedMutants * perMutantTimeoutMs;
    scheduledMutants += mutantCap;
  }
  return { partitions: partitions.filter((p) => p.files.length > 0), deferredFiles, scheduledMutants };
}

function planMutationNightlyBudget(input = {}) {
  const validObj = Boolean(input && typeof input === 'object' && !Array.isArray(input));
  const opts = {
    targetFiles: [], maxWallClockMs: DEFAULTS.maxWallClockMs,
    perMutantTimeoutMs: DEFAULTS.perMutantTimeoutMs, concurrency: DEFAULTS.concurrency,
    maxMutantsPerFile: DEFAULTS.maxMutantsPerFile,
    ...(validObj ? input : {}),
  };
  const invalid = validObj ? validateBudgetOpts(opts) : ['budget input must be an object'];
  if (invalid.length > 0) return emptyBudgetPlan(invalid);
  const files = normalizeTargetFiles(opts.targetFiles);
  if (files.length === 0) return emptyBudgetPlan(['no valid target files provided']);
  const slotsPerWorker = Math.floor(opts.maxWallClockMs / opts.perMutantTimeoutMs);
  if (slotsPerWorker < 1) {
    return emptyBudgetPlan(['maxWallClockMs is smaller than perMutantTimeoutMs'], files.map((f) => f.file));
  }
  const workerCount = Math.min(opts.concurrency, files.length);
  const totalMutantBudget = slotsPerWorker * workerCount;
  const baseCap = Math.min(opts.maxMutantsPerFile, Math.max(1, Math.floor(totalMutantBudget / files.length)));
  const { partitions, deferredFiles, scheduledMutants } = assignPartitions(files, {
    workerCount, slotsPerWorker, baseCap, perMutantTimeoutMs: opts.perMutantTimeoutMs,
  });
  const estimatedWallClockMs = partitions.reduce((m, p) => Math.max(m, p.estimatedDurationMs), 0);
  const reasons = deferredFiles.length > 0
    ? [`${deferredFiles.length} file(s) deferred to stay within wall-clock budget`]
    : [];
  return {
    status: scheduledMutants > 0 ? STATUS.PASSED : STATUS.NOT_CHECKED,
    partitions, totalMutantBudget, scheduledMutants, maxMutantsPerFile: baseCap,
    estimatedWallClockMs, truncated: deferredFiles.length > 0, deferredFiles, reasons,
  };
}

function scanSandboxDir(rootDir, currentDir, depth, config, acc) {
  let entries;
  try {
    entries = fs.readdirSync(currentDir, { withFileTypes: true });
  } catch (err) {
    acc.readErrors.push(`cannot read ${path.relative(rootDir, currentDir) || '.'}: ${err.message}`);
    return;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const fullPath = path.join(currentDir, entry.name);
    const relPath = path.relative(rootDir, fullPath).split(path.sep).join('/');
    if (config.prefixes.some((p) => entry.name.startsWith(p))) {
      acc.leftovers.push({ path: relPath, kind: 'temp-sandbox', name: entry.name });
    } else if (entry.name.endsWith('.bak')) {
      acc.leftovers.push({ path: relPath, kind: 'bak-artifact', name: entry.name });
    } else if (!entry.isSymbolicLink() && entry.isDirectory()
      && entry.name !== 'node_modules' && entry.name !== '.git' && depth < config.maxDepth) {
      scanSandboxDir(rootDir, fullPath, depth + 1, config, acc);
    }
  }
}

function auditMutationSandboxCleanliness(sandboxRoot, opts = {}) {
  if (typeof sandboxRoot !== 'string' || !sandboxRoot.trim()) {
    return { status: STATUS.NOT_CHECKED, leftovers: [], reasons: ['sandboxRoot must be a non-empty path'] };
  }
  const prefixes = opts && opts.allowedTempPrefixes !== undefined ? opts.allowedTempPrefixes : DEFAULT_TEMP_PREFIXES;
  if (!Array.isArray(prefixes) || prefixes.length === 0 || prefixes.some((p) => typeof p !== 'string' || !p)) {
    return { status: STATUS.NOT_CHECKED, leftovers: [], reasons: ['allowedTempPrefixes must be a non-empty string array'] };
  }
  const maxDepth = opts && isNonNegInt(opts.maxDepth) ? opts.maxDepth : DEFAULTS.scanDepth;
  let stat;
  try {
    stat = fs.statSync(sandboxRoot);
  } catch (err) {
    return { status: STATUS.NOT_CHECKED, leftovers: [], reasons: [`cannot stat sandboxRoot: ${err.message}`] };
  }
  if (!stat.isDirectory()) {
    return { status: STATUS.NOT_CHECKED, leftovers: [], reasons: ['sandboxRoot is not a directory'] };
  }
  const acc = { leftovers: [], readErrors: [] };
  scanSandboxDir(sandboxRoot, sandboxRoot, 0, { prefixes, maxDepth }, acc);
  if (acc.leftovers.length > 0) {
    return { status: STATUS.BLOCKED, leftovers: acc.leftovers, reasons: [`found ${acc.leftovers.length} leftover mutation artifact(s)`] };
  }
  if (acc.readErrors.length > 0) return { status: STATUS.NOT_CHECKED, leftovers: [], reasons: acc.readErrors };
  return { status: STATUS.PASSED, leftovers: [], reasons: [] };
}

module.exports = {
  STATUS, DEFAULT_TEMP_PREFIXES,
  evaluateMutationNightlyResult, planMutationNightlyBudget, auditMutationSandboxCleanliness,
};
