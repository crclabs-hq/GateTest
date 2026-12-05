'use strict';

/**
 * Unified Suite Derivation (GT-1.4)
 *
 * Derives a target suite verdict (default: `quick`) from a single `--suite full`
 * scan result so CI runs GateTest once instead of twice, enforcing three-state
 * honesty (`PASSED` / `BLOCKED` / `NOT CHECKED`) with zero full-only leakage.
 */

const { DEFAULT_CONFIG } = require('./config');

const VERDICT = Object.freeze({
  PASSED: 'PASSED',
  BLOCKED: 'BLOCKED',
  NOT_CHECKED: 'NOT CHECKED',
});

function normalizeModuleList(list) {
  if (!Array.isArray(list)) return null;
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const name = item.trim();
    if (name && !seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  }
  return out;
}

/** Verifies every module in `suites[subsetName]` is present in `suites[supersetName]`. */
function verifySuiteSubset(subsetName, supersetName, suites = DEFAULT_CONFIG.suites) {
  const valid = suites && typeof suites === 'object';
  const subset = valid ? normalizeModuleList(suites[subsetName]) : null;
  const superset = valid ? normalizeModuleList(suites[supersetName]) : null;
  if (!subset || !superset) {
    return {
      isSubset: false,
      subsetName: String(subsetName || ''),
      supersetName: String(supersetName || ''),
      subsetCount: subset ? subset.length : 0,
      supersetCount: superset ? superset.length : 0,
      missingFromSuperset: [],
      extraInSuperset: [],
      error: `Missing or invalid suite definition for "${subsetName}" or "${supersetName}"`,
    };
  }
  const supersetSet = new Set(superset);
  const subsetSet = new Set(subset);
  const missingFromSuperset = subset.filter((m) => !supersetSet.has(m));
  const extraInSuperset = superset.filter((m) => !subsetSet.has(m));
  return {
    isSubset: subset.length > 0 && missingFromSuperset.length === 0,
    subsetName,
    supersetName,
    subsetCount: subset.length,
    supersetCount: superset.length,
    missingFromSuperset,
    extraInSuperset,
    ...(subset.length === 0 ? { error: `Suite "${subsetName}" is empty` } : {}),
  };
}

/** Verifies every module in `suites.quick` is included in `suites.full`. */
function verifyQuickIsSubsetOfFull(suites = DEFAULT_CONFIG.suites) {
  const check = verifySuiteSubset('quick', 'full', suites);
  return {
    isSubset: check.isSubset,
    quickCount: check.subsetCount,
    fullCount: check.supersetCount,
    missingFromFull: check.missingFromSuperset,
    fullOnlyModules: check.extraInSuperset,
    ...(check.error ? { error: check.error } : {}),
  };
}

function countNonNegative(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, value);
  if (Array.isArray(value)) return value.length;
  return null;
}

function blockingErrorsOf(entry) {
  const direct = countNonNegative(entry.errors);
  if (direct !== null) return direct;
  if (Array.isArray(entry.blockingErrorChecks)) return entry.blockingErrorChecks.length;
  if (!Array.isArray(entry.checks)) return 0;
  return entry.checks.filter(
    (c) => c && c.passed === false && !c.suppressed && c.notChecked !== true
      && (c.severity === 'error' || !c.severity),
  ).length;
}

function warningsOf(entry) {
  const direct = countNonNegative(entry.warnings);
  if (direct !== null) return direct;
  if (Array.isArray(entry.warningChecks)) return entry.warningChecks.length;
  if (!Array.isArray(entry.checks)) return 0;
  return entry.checks.filter(
    (c) => c && c.passed === false && !c.suppressed && c.severity === 'warning',
  ).length;
}

function isNotApplicableSkip(entry) {
  return entry.status === 'skipped' && (entry.skipKind || entry.kind) === 'not_applicable';
}

function isWholeModuleNotChecked(entry) {
  if (isNotApplicableSkip(entry)) return false;
  if (entry.notChecked === true || entry.licenseNotChecked) return true;
  return entry.status === 'skipped' || entry.status === 'pending' || entry.status === 'running';
}

function classifySingleEntry(entry) {
  const errors = blockingErrorsOf(entry);
  const warnings = warningsOf(entry);
  const unparsed = countNonNegative(entry.unparsedFiles) || 0;
  const wholeNotChecked = isWholeModuleNotChecked(entry);
  const partialNotChecked = Array.isArray(entry.checks)
    && entry.checks.some((c) => c && c.notChecked === true && c.partial === true);
  const blocked = entry.crashed === true || (!wholeNotChecked && (
    entry.passed === false || entry.status === 'failed' || errors > 0
  ));
  const clearlyPassed = entry.passed === true || entry.status === 'passed' || isNotApplicableSkip(entry);
  const notChecked = wholeNotChecked || partialNotChecked || unparsed > 0 || (!blocked && !clearlyPassed);
  return { blocked, notChecked, blockingCount: blocked ? Math.max(errors, 1) : 0, warningCount: warnings };
}

function extractResultEntries(fullScanResult) {
  if (!fullScanResult || typeof fullScanResult !== 'object') return null;
  if (Array.isArray(fullScanResult.results)) return fullScanResult.results;
  if (!fullScanResult.modules || !Array.isArray(fullScanResult.modules.list)) return null;
  const issues = Array.isArray(fullScanResult.issues) ? fullScanResult.issues : [];
  const countsByMod = new Map();
  for (const issue of issues) {
    if (!issue || typeof issue.module !== 'string') continue;
    const rec = countsByMod.get(issue.module) || { errors: 0, warnings: 0 };
    if (issue.blocking === true) rec.errors += 1;
    else if (issue.severity === 'warning') rec.warnings += 1;
    countsByMod.set(issue.module, rec);
  }
  return fullScanResult.modules.list.map((item) => {
    const rec = item && countsByMod.get(item.module);
    return rec ? { ...item, errors: rec.errors, warnings: rec.warnings } : item;
  });
}

function indexResultsByModule(entries) {
  const byModule = new Map();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const raw = typeof entry.module === 'string' ? entry.module : entry.name;
    const name = typeof raw === 'string' ? raw.trim() : '';
    if (!name) continue;
    const bucket = byModule.get(name);
    if (bucket) bucket.push(entry);
    else byModule.set(name, [entry]);
  }
  return byModule;
}

function evaluateModuleBucket(bucket) {
  let blocked = false;
  let notChecked = false;
  let blockingCount = 0;
  let warningCount = 0;
  for (const entry of bucket) {
    const c = classifySingleEntry(entry);
    blocked = blocked || c.blocked;
    notChecked = notChecked || c.notChecked;
    blockingCount += c.blockingCount;
    warningCount += c.warningCount;
  }
  return { blocked, notChecked, blockingCount, warningCount };
}

function emptyVerdict(targetSuite, missingModules = []) {
  return {
    status: VERDICT.NOT_CHECKED,
    targetSuite: String(targetSuite || ''),
    includedModules: [],
    missingModules,
    notCheckedModules: [],
    blockingModules: [],
    blockingCount: 0,
    warningCount: 0,
    derivedFrom: 'full',
  };
}

/** Projects a single `--suite full` scan output down to `targetSuite` (default `'quick'`). */
function deriveSuiteVerdictFromFull(fullScanResult, options = {}) {
  const { targetSuite = 'quick', suites = DEFAULT_CONFIG.suites } = options || {};
  const targetModules = suites && typeof suites === 'object' ? normalizeModuleList(suites[targetSuite]) : null;
  if (!targetModules || targetModules.length === 0) return emptyVerdict(targetSuite);
  const entries = extractResultEntries(fullScanResult);
  if (!entries) return emptyVerdict(targetSuite, targetModules.slice());

  const byModule = indexResultsByModule(entries);
  const includedModules = [];
  const missingModules = [];
  const notCheckedModules = [];
  const blockingModules = [];
  let blockingCount = 0;
  let warningCount = 0;

  for (const mod of targetModules) {
    const bucket = byModule.get(mod);
    if (!bucket) {
      missingModules.push(mod);
      continue;
    }
    includedModules.push(mod);
    const v = evaluateModuleBucket(bucket);
    if (v.blocked) blockingModules.push(mod);
    if (v.notChecked) notCheckedModules.push(mod);
    blockingCount += v.blockingCount;
    warningCount += v.warningCount;
  }

  let status = VERDICT.PASSED;
  if (blockingModules.length > 0) status = VERDICT.BLOCKED;
  else if (missingModules.length > 0 || notCheckedModules.length > 0) status = VERDICT.NOT_CHECKED;

  return {
    status,
    targetSuite,
    includedModules,
    missingModules,
    notCheckedModules,
    blockingModules,
    blockingCount,
    warningCount,
    derivedFrom: 'full',
  };
}

module.exports = { VERDICT, verifySuiteSubset, verifyQuickIsSubsetOfFull, deriveSuiteVerdictFromFull };
