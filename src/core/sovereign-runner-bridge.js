'use strict';

/**
 * Unified Sovereign Standing Bridge (`sovereign-runner-bridge.js`).
 *
 * Bridges `bin/gatetest.js --sovereign` (`src/core/runner.js`) to the canonical
 * fail-closed policy evaluator (`src/core/sovereign-policy.js`) and calibrated
 * AST/CFG provers in `artifacts/sovereign-calibration-proof.json`.
 */

const fs = require('node:fs');
const path = require('node:path');
const { evaluateSovereignPolicyDecision } = require('./sovereign-policy');
const { ruleIdentity } = require('./rule-identity');

const DEFAULT_CALIBRATION_PATH = path.join(__dirname, '..', '..', 'artifacts', 'sovereign-calibration-proof.json');
const MAX_CALIBRATION_BYTES = 2 * 1024 * 1024;

const TAINT_SINK_ALIASES = Object.freeze({
  'sql-query': 'taint:sql-query',
  eval: 'taint:code-eval',
  'new-function': 'taint:code-eval',
  'vm-run': 'taint:code-eval',
  exec: 'taint:shell-exec',
  spawn: 'taint:shell-exec',
  'child-process': 'taint:shell-exec',
  'file-read': 'taint:path-traversal',
  'file-write': 'taint:path-traversal',
  'path-join': 'taint:path-traversal',
  'dom-inject': 'taint:xss',
  redirect: 'taint:open-redirect',
});

let _cachedCalibration = undefined;

function readJsonAtomic(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_CALIBRATION_BYTES) return null;
    return JSON.parse(fs.readFileSync(fd, 'utf8'));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* best-effort close */ }
    }
  }
}

function loadSovereignCalibration(filePath = DEFAULT_CALIBRATION_PATH) {
  if (filePath === DEFAULT_CALIBRATION_PATH && _cachedCalibration !== undefined) {
    return _cachedCalibration;
  }
  const fromDisk = readJsonAtomic(filePath);
  if (fromDisk && fromDisk.syntheticControlSuite && Array.isArray(fromDisk.syntheticControlSuite.rules)) {
    if (filePath === DEFAULT_CALIBRATION_PATH) _cachedCalibration = fromDisk;
    return fromDisk;
  }
  let computed = null;
  try {
    computed = require('./sovereign-calibration').calibrateSovereignProvers();
  } catch {
    computed = null;
  }
  if (filePath === DEFAULT_CALIBRATION_PATH) _cachedCalibration = computed;
  return computed;
}

function _resetCalibrationCache() { _cachedCalibration = undefined; }

function normalizeSovereignRuleId(rawRuleId) {
  const id = String(rawRuleId || '').trim();
  if (!id) return '';
  const m = /^(?:cross-file-)?taint:sink:([a-z-]+)$/.exec(id);
  if (m && Object.prototype.hasOwnProperty.call(TAINT_SINK_ALIASES, m[1])) {
    return TAINT_SINK_ALIASES[m[1]];
  }
  return id;
}

function applyUnifiedSovereignStanding(check, options = {}) {
  if (!check || check.passed === true) {
    return { effect: 'unchanged', basis: 'passing', reason: 'passing check' };
  }
  const rawRuleId = options.ruleId || ruleIdentity({ name: check.name, file: check.file || check.filePath });
  const canonicalRuleId = normalizeSovereignRuleId(rawRuleId);
  const calibration = options.calibration !== undefined ? options.calibration : loadSovereignCalibration();

  const decision = evaluateSovereignPolicyDecision(
    { ruleId: canonicalRuleId, module: options.moduleName || null },
    {
      ledger: options.ledger,
      ledgerPath: options.ledgerPath,
      calibration,
      customInvariants: options.customInvariants,
      allowVerifiedProvers: options.allowVerifiedProvers !== false,
    },
  );

  const state = decision.effect === 'block'
    ? 'proven'
    : (decision.effect === 'warn' ? 'warning' : 'unproven');

  if (decision.effect === 'warn') {
    if (check.severity === 'error') { check.severity = 'warning'; check.standingDowngraded = true; }
    check.standingEffect = { effect: 'warn', label: `not blocking: ${decision.reason}` };
  } else if (decision.effect !== 'block') {
    if (check.severity === 'error' || check.severity === 'warning') {
      check.severity = 'info';
      check.standingDowngraded = true;
    }
    check.notChecked = true;
    check.standingEffect = { effect: 'not-checked', label: `not checked: ${decision.reason}` };
  }

  check.standing = {
    ...(check.standing || {}),
    state,
    basis: decision.basis,
    enforced: true,
    effect: decision.effect,
    reason: decision.reason,
  };
  return decision;
}

module.exports = {
  DEFAULT_CALIBRATION_PATH,
  normalizeSovereignRuleId,
  loadSovereignCalibration,
  applyUnifiedSovereignStanding,
  _resetCalibrationCache,
};
