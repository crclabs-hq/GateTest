'use strict';

/**
 * ADR-001 Stage-1a cutover checklist, DNS-flip split-brain guard, rollback
 * readiness verifier, and runbook coverage auditor.
 * Returns three-state { status: 'PASSED' | 'BLOCKED' | 'NOT CHECKED', violations }.
 */

const STATUS = Object.freeze({
  PASSED: 'PASSED',
  BLOCKED: 'BLOCKED',
  NOT_CHECKED: 'NOT CHECKED',
});

const MAX_ROLLBACK_DNS_TTL_SECONDS = 300;
const MIN_DB_COMPAT_WINDOW_DAYS = 7;

const TIMER_UNITS = Object.freeze({
  tick: 'gatetest-tick.timer',
  pullDeploy: 'gatetest-pull-deploy.timer',
});

const STOPPED_TIMER_STATES = new Set(['inactive', 'stopped', 'disabled', 'dead', 'masked']);
const ACTIVE_TIMER_STATES = new Set(['active', 'running', 'enabled', 'activating', 'reloading', 'waiting']);
const HEX_CHARS = new Set('0123456789abcdefABCDEF');

const PRE_CUTOVER_BOOL_CHECKS = [
  ['gatewayHealthy', 'GATEWAY_HEALTH_NOT_CHECKED', 'GATEWAY_UNHEALTHY', 'new host gateway health'],
  ['workerReachable', 'WORKER_REACHABILITY_NOT_CHECKED', 'WORKER_UNREACHABLE', 'worker tier reachability'],
  ['workerIsolated', 'WORKER_ISOLATION_NOT_CHECKED', 'WORKER_NOT_ISOLATED', 'worker tier host isolation'],
  ['dbParityVerified', 'DB_PARITY_NOT_CHECKED', 'DB_PARITY_UNVERIFIED', 'database parity'],
  ['dbBackupVerified', 'DB_BACKUP_NOT_CHECKED', 'DB_BACKUP_UNVERIFIED', 'database backup'],
  ['oldHostDrainPlanRecorded', 'OLD_HOST_DRAIN_PLAN_NOT_CHECKED', 'OLD_HOST_DRAIN_PLAN_MISSING', 'old-host drain plan'],
];

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isValidCommitSha(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed.length < 7 || trimmed.length > 40) return false;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (!HEX_CHARS.has(trimmed[i])) return false;
  }
  return true;
}

function makeViolation(code, field, message) {
  return { code, field, message };
}

function buildResult(blocking, notChecked, extra) {
  const base = extra ? { ...extra } : {};
  if (blocking.length > 0) return { ...base, status: STATUS.BLOCKED, violations: [...blocking, ...notChecked] };
  if (notChecked.length > 0) return { ...base, status: STATUS.NOT_CHECKED, violations: notChecked };
  return { ...base, status: STATUS.PASSED, violations: [] };
}

function verifyDeploySha(state, blocking, notChecked) {
  const { targetSha, deployedSha, deployVerified } = state;
  if (targetSha === undefined || targetSha === null || deployedSha === undefined || deployedSha === null) {
    notChecked.push(makeViolation('DEPLOY_SHA_NOT_CHECKED', 'deployedSha', 'targetSha and deployedSha must both be observed'));
  } else if (!isValidCommitSha(targetSha) || !isValidCommitSha(deployedSha)) {
    blocking.push(makeViolation('DEPLOY_SHA_INVALID', 'deployedSha', 'targetSha and deployedSha must be valid 7-40 hex git SHAs'));
  } else if (deployedSha.trim().toLowerCase() !== targetSha.trim().toLowerCase()) {
    blocking.push(makeViolation('DEPLOY_SHA_MISMATCH', 'deployedSha', 'new host deployedSha does not match targetSha'));
  }
  if (deployVerified === false) {
    blocking.push(makeViolation('DEPLOY_NOT_VERIFIED', 'deployVerified', 'new host deploy verification reported false'));
  }
}

function verifyStage1aPreCutover(state) {
  if (!isPlainObject(state)) {
    return buildResult([], [makeViolation('PRE_CUTOVER_STATE_MISSING', 'state', 'pre-cutover state object was not provided')]);
  }
  const blocking = [];
  const notChecked = [];
  verifyDeploySha(state, blocking, notChecked);
  for (const [field, notCheckedCode, blockedCode, label] of PRE_CUTOVER_BOOL_CHECKS) {
    const value = state[field];
    if (value === undefined || value === null) {
      notChecked.push(makeViolation(notCheckedCode, field, `${label} was not observed`));
    } else if (value !== true) {
      blocking.push(makeViolation(blockedCode, field, `${label} check failed`));
    }
  }
  return buildResult(blocking, notChecked);
}

function classifyTimerObservation(raw) {
  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase();
    if (STOPPED_TIMER_STATES.has(normalized)) return 'stopped';
    if (ACTIVE_TIMER_STATES.has(normalized)) return 'active';
    return 'unobserved';
  }
  if (isPlainObject(raw)) {
    if (typeof raw.state === 'string') return classifyTimerObservation(raw.state);
    if (raw.active === true || raw.enabled === true) return 'active';
    if (raw.active === false && raw.enabled !== true) return 'stopped';
  }
  return 'unobserved';
}

function readTimerInput(cutoverState, key, unitName, fallbackKey) {
  const timers = isPlainObject(cutoverState.oldHostTimers) ? cutoverState.oldHostTimers : null;
  if (timers) {
    if (Object.prototype.hasOwnProperty.call(timers, unitName)) return timers[unitName];
    if (Object.prototype.hasOwnProperty.call(timers, key)) return timers[key];
  }
  return cutoverState[fallbackKey];
}

function parseTimestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function verifyDnsFlipSplitBrainGuard(cutoverState) {
  if (!isPlainObject(cutoverState)) {
    return buildResult([], [makeViolation('CUTOVER_STATE_MISSING', 'cutoverState', 'cutover state object was not provided')]);
  }
  const blocking = [];
  const notChecked = [];
  const liveObserved = typeof cutoverState.newHostLive === 'boolean' || typeof cutoverState.dnsFlipped === 'boolean';
  const isLive = cutoverState.newHostLive === true || cutoverState.dnsFlipped === true;
  if (!liveObserved) {
    notChecked.push(makeViolation('CUTOVER_LIVE_STATE_NOT_CHECKED', 'newHostLive', 'newHostLive/dnsFlipped state was not observed'));
  }

  const checks = [
    [readTimerInput(cutoverState, 'tick', TIMER_UNITS.tick, 'oldTickTimer'), TIMER_UNITS.tick, 'OLD_TICK_TIMER_NOT_CHECKED', 'SPLIT_BRAIN_OLD_TICK_ACTIVE'],
    [readTimerInput(cutoverState, 'pullDeploy', TIMER_UNITS.pullDeploy, 'oldPullDeployTimer'), TIMER_UNITS.pullDeploy, 'OLD_PULL_DEPLOY_TIMER_NOT_CHECKED', 'SPLIT_BRAIN_OLD_DEPLOY_ACTIVE'],
  ];
  for (const [raw, unit, notCheckedCode, activeCode] of checks) {
    const state = classifyTimerObservation(raw);
    if (state === 'unobserved') notChecked.push(makeViolation(notCheckedCode, unit, `old host ${unit} state was not observed`));
    else if (state === 'active' && isLive) blocking.push(makeViolation(activeCode, unit, `old host ${unit} is still active while new host is live`));
  }

  const stoppedMs = parseTimestampMs(cutoverState.oldHostStoppedAt);
  const flippedMs = parseTimestampMs(cutoverState.dnsFlippedAt);
  if (stoppedMs !== null && flippedMs !== null && stoppedMs > flippedMs) {
    blocking.push(makeViolation('SPLIT_BRAIN_STOPPED_AFTER_DNS_FLIP', 'oldHostStoppedAt', 'old host timers were stopped after DNS flip rather than before or atomically'));
  }
  return buildResult(blocking, notChecked);
}

function verifyStage1aRollbackPlan(plan) {
  if (!isPlainObject(plan)) {
    return buildResult([], [makeViolation('ROLLBACK_PLAN_MISSING', 'plan', 'rollback plan object was not provided')]);
  }
  const blocking = [];
  const notChecked = [];

  if (typeof plan.lastKnownGoodSha !== 'string' || plan.lastKnownGoodSha.trim().length === 0) {
    blocking.push(makeViolation('ROLLBACK_SHA_MISSING', 'lastKnownGoodSha', 'rollback plan must record a lastKnownGoodSha'));
  } else if (!isValidCommitSha(plan.lastKnownGoodSha)) {
    blocking.push(makeViolation('ROLLBACK_SHA_INVALID', 'lastKnownGoodSha', 'lastKnownGoodSha must be a valid 7-40 hex git SHA'));
  }

  if (plan.dnsTtlSeconds === undefined || plan.dnsTtlSeconds === null) {
    notChecked.push(makeViolation('ROLLBACK_DNS_TTL_NOT_CHECKED', 'dnsTtlSeconds', 'DNS TTL for rollback was not observed'));
  } else if (typeof plan.dnsTtlSeconds !== 'number' || !Number.isFinite(plan.dnsTtlSeconds) || plan.dnsTtlSeconds <= 0) {
    blocking.push(makeViolation('ROLLBACK_DNS_TTL_INVALID', 'dnsTtlSeconds', 'dnsTtlSeconds must be a positive finite number'));
  } else if (plan.dnsTtlSeconds > MAX_ROLLBACK_DNS_TTL_SECONDS) {
    blocking.push(makeViolation('ROLLBACK_DNS_TTL_TOO_HIGH', 'dnsTtlSeconds', `dnsTtlSeconds (${plan.dnsTtlSeconds}s) exceeds ${MAX_ROLLBACK_DNS_TTL_SECONDS}s limit`));
  }

  if (plan.oldHostReenableSteps === undefined || plan.oldHostReenableSteps === null) {
    notChecked.push(makeViolation('ROLLBACK_REENABLE_STEPS_NOT_CHECKED', 'oldHostReenableSteps', 'old-host re-enable steps were not observed'));
  } else if (!Array.isArray(plan.oldHostReenableSteps)) {
    blocking.push(makeViolation('ROLLBACK_REENABLE_STEPS_INVALID', 'oldHostReenableSteps', 'oldHostReenableSteps must be an array of steps'));
  } else {
    const joined = plan.oldHostReenableSteps.filter((s) => typeof s === 'string' && s.trim().length > 0).join('\n').toLowerCase();
    if (!joined) blocking.push(makeViolation('ROLLBACK_REENABLE_STEPS_EMPTY', 'oldHostReenableSteps', 'oldHostReenableSteps must contain at least one step'));
    else if (!joined.includes('tick') || !joined.includes('pull-deploy')) {
      blocking.push(makeViolation('ROLLBACK_REENABLE_STEPS_INCOMPLETE', 'oldHostReenableSteps', 'oldHostReenableSteps must cover re-enabling tick and pull-deploy timers'));
    }
  }

  if (plan.dbCompatibilityWindowDays === undefined || plan.dbCompatibilityWindowDays === null) {
    notChecked.push(makeViolation('ROLLBACK_DB_COMPAT_NOT_CHECKED', 'dbCompatibilityWindowDays', 'DB compatibility window was not observed'));
  } else if (typeof plan.dbCompatibilityWindowDays !== 'number' || !Number.isFinite(plan.dbCompatibilityWindowDays) || plan.dbCompatibilityWindowDays < MIN_DB_COMPAT_WINDOW_DAYS) {
    blocking.push(makeViolation('ROLLBACK_DB_COMPAT_WINDOW_TOO_SHORT', 'dbCompatibilityWindowDays', `dbCompatibilityWindowDays must be at least ${MIN_DB_COMPAT_WINDOW_DAYS} days per ADR-001`));
  }
  if (plan.dbBackwardCompatible === false) {
    blocking.push(makeViolation('ROLLBACK_DB_NOT_BACKWARD_COMPATIBLE', 'dbBackwardCompatible', 'database schema changes must remain backward-compatible during cutover window'));
  }
  return buildResult(blocking, notChecked);
}

function hasAnyKeyword(text, keywords) {
  return keywords.some((kw) => text.includes(kw));
}

function auditStage1aRunbookDoc(markdownText) {
  if (markdownText === undefined || markdownText === null) {
    return buildResult([], [makeViolation('RUNBOOK_TEXT_MISSING', 'markdownText', 'runbook markdown text was not provided')]);
  }
  if (typeof markdownText !== 'string' || markdownText.trim().length === 0) {
    return buildResult([makeViolation('RUNBOOK_TEXT_EMPTY', 'markdownText', 'runbook markdown text is empty')], []);
  }

  const lower = markdownText.toLowerCase();
  const hasGateway = lower.includes('gateway') && hasAnyKeyword(lower, ['install', 'bootstrap', 'systemd', 'tallrig', 'proxy']);
  const hasDeploy = hasAnyKeyword(lower, ['deploy']) && hasAnyKeyword(lower, ['pull-deploy', 'deploy-on-box', 'systemd', 'sha', 'verify']);
  const hasWorkerTier = lower.includes('worker') && hasAnyKeyword(lower, ['worker tier', 'queue-drain', 'scan_queue', 'scan-execution', 'sandbox']);
  const hasDnsFlip = lower.includes('dns flip') || lower.includes('dns cutover') || (lower.includes('dns') && lower.includes('cutover'));
  const hasCutoverStopRule = hasDnsFlip && hasAnyKeyword(lower, ['stop', 'disable', 'quiesce'])
    && (lower.includes('gatetest-tick.timer') || lower.includes('worker tick') || lower.includes('tick'))
    && (lower.includes('gatetest-pull-deploy.timer') || lower.includes('pull-deploy'));

  const blocking = [];
  if (!hasGateway) blocking.push(makeViolation('RUNBOOK_MISSING_GATEWAY', 'gateway', 'runbook must document gateway installation'));
  if (!hasDeploy) blocking.push(makeViolation('RUNBOOK_MISSING_DEPLOY', 'deploy', 'runbook must document host deploy steps'));
  if (!hasWorkerTier) blocking.push(makeViolation('RUNBOOK_MISSING_WORKER_TIER', 'workerTier', 'runbook must document the worker tier'));
  if (!hasCutoverStopRule) {
    blocking.push(makeViolation('RUNBOOK_MISSING_CUTOVER_STOP_RULE', 'dnsFlipStopRule', 'runbook must document stopping old-host tick and pull-deploy timers at DNS flip'));
  }
  return buildResult(blocking, [], {
    sections: { gateway: hasGateway, deploy: hasDeploy, workerTier: hasWorkerTier, dnsFlipStopRule: hasCutoverStopRule },
  });
}

module.exports = {
  STATUS,
  MAX_ROLLBACK_DNS_TTL_SECONDS,
  MIN_DB_COMPAT_WINDOW_DAYS,
  TIMER_UNITS,
  verifyStage1aPreCutover,
  verifyDnsFlipSplitBrainGuard,
  verifyStage1aRollbackPlan,
  auditStage1aRunbookDoc,
};
