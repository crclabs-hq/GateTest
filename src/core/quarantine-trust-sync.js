'use strict';
/**
 * Quarantine Trust Sync (GT-F.105 / GT-F.93 residuals).
 * Aligns flaky-test quarantine with the scan's canonical trust decision:
 * fail-closed in hosted/untrusted/ambiguous modes, expiry-enforced when
 * trusted, and transparent reporting (never silently pass-washing failures).
 */

const { TRUST } = require('./trust-context');

const HONESTY_STATUS = Object.freeze({ PASSED: 'PASSED', BLOCKED: 'BLOCKED', NOT_CHECKED: 'NOT CHECKED' });
const QUARANTINE_TRUST_REASONS = Object.freeze({
  HOSTED_MODE_UNTRUSTED: 'hosted_mode_untrusted',
  SCAN_TRUST_UNTRUSTED: 'scan_trust_untrusted',
  ENV_TRUST_UNTRUSTED: 'env_trust_untrusted',
  REPO_TRUST_UNTRUSTED: 'repo_trust_untrusted',
  TRUST_UNDETERMINED: 'trust_undetermined',
  SCAN_TRUSTED: 'scan_trusted',
  INVALID_ENTRIES: 'invalid_quarantine_entries',
  INVALID_CLOCK: 'invalid_clock',
});
const UNTRUSTED_REPO_LEVELS = new Set(['untrusted', 'public', 'fork', 'external', 'third-party']);

function parseTrustObject(obj) {
  const signals = [];
  if (obj.mode !== undefined) {
    const m = typeof obj.mode === 'string' ? obj.mode.trim().toLowerCase() : '';
    if (m === TRUST.TRUSTED || m === TRUST.UNTRUSTED) signals.push(m);
    else return 'ambiguous';
  }
  if (obj.trusted !== undefined) {
    if (typeof obj.trusted === 'boolean') signals.push(obj.trusted ? TRUST.TRUSTED : TRUST.UNTRUSTED);
    else return 'ambiguous';
  }
  if (obj.untrusted !== undefined) {
    if (typeof obj.untrusted === 'boolean') signals.push(obj.untrusted ? TRUST.UNTRUSTED : TRUST.TRUSTED);
    else return 'ambiguous';
  }
  if (signals.length === 0) return 'missing';
  return signals.includes(TRUST.UNTRUSTED) ? TRUST.UNTRUSTED : TRUST.TRUSTED;
}

function parseTrustSignal(value, extraUntrusted) {
  if (value === undefined || value === null) return 'missing';
  if (typeof value === 'boolean') return value ? TRUST.TRUSTED : TRUST.UNTRUSTED;
  if (typeof value === 'string') {
    const norm = value.trim().toLowerCase();
    if (norm === '') return 'missing';
    if (norm === TRUST.TRUSTED || norm === TRUST.UNTRUSTED) return norm;
    if (extraUntrusted && extraUntrusted.has(norm)) return TRUST.UNTRUSTED;
    return 'ambiguous';
  }
  if (!extraUntrusted && typeof value === 'object' && !Array.isArray(value)) return parseTrustObject(value);
  return 'ambiguous';
}

const untrustedDecision = (reason, source) => ({
  trusted: false, mode: TRUST.UNTRUSTED, status: HONESTY_STATUS.NOT_CHECKED, reason, source,
});

/** Resolve canonical trust for flaky-test quarantine handling (fail-closed). */
function resolveEffectiveQuarantineTrust(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return untrustedDecision(QUARANTINE_TRUST_REASONS.TRUST_UNDETERMINED, 'missing_input');
  }
  const { scanTrust, envTrust, isHosted, repoTrustLevel } = input;
  if (isHosted === true) return untrustedDecision(QUARANTINE_TRUST_REASONS.HOSTED_MODE_UNTRUSTED, 'hosted');
  if (isHosted !== undefined && typeof isHosted !== 'boolean') {
    return untrustedDecision(QUARANTINE_TRUST_REASONS.TRUST_UNDETERMINED, 'hosted');
  }

  const scan = parseTrustSignal(scanTrust);
  const env = parseTrustSignal(envTrust);
  const repo = parseTrustSignal(repoTrustLevel, UNTRUSTED_REPO_LEVELS);

  if (scan === TRUST.UNTRUSTED) return untrustedDecision(QUARANTINE_TRUST_REASONS.SCAN_TRUST_UNTRUSTED, 'scan');
  if (repo === TRUST.UNTRUSTED) return untrustedDecision(QUARANTINE_TRUST_REASONS.REPO_TRUST_UNTRUSTED, 'repo');
  if (env === TRUST.UNTRUSTED) return untrustedDecision(QUARANTINE_TRUST_REASONS.ENV_TRUST_UNTRUSTED, 'env');
  if (scan === 'ambiguous' || env === 'ambiguous' || repo === 'ambiguous' || scan === 'missing') {
    return untrustedDecision(QUARANTINE_TRUST_REASONS.TRUST_UNDETERMINED, 'ambiguous');
  }
  return {
    trusted: true, mode: TRUST.TRUSTED, status: HONESTY_STATUS.PASSED,
    reason: QUARANTINE_TRUST_REASONS.SCAN_TRUSTED, source: 'scan',
  };
}

function parseTimestamp(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function extractEntryId(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  for (const field of ['testId', 'id', 'key', 'name']) {
    if (typeof entry[field] === 'string' && entry[field].trim() !== '') return entry[field].trim();
  }
  return null;
}

const rejectedFilter = (entries, reason) => ({
  status: HONESTY_STATUS.NOT_CHECKED, trusted: false, reason,
  applied: [], rejected: Array.isArray(entries) ? entries.slice() : [], expired: [], invalid: [],
});

/** Filter repo quarantine entries by resolved trust and strict `expiresAt > now`. */
function filterQuarantineEntriesByTrust(entries, trustDecision, options = {}) {
  if (!Array.isArray(entries)) return rejectedFilter([], QUARANTINE_TRUST_REASONS.INVALID_ENTRIES);
  const isTrusted = Boolean(trustDecision && typeof trustDecision === 'object' && trustDecision.trusted === true);
  if (!isTrusted) {
    const reason = (trustDecision && typeof trustDecision.reason === 'string' && trustDecision.reason)
      ? trustDecision.reason : QUARANTINE_TRUST_REASONS.TRUST_UNDETERMINED;
    return rejectedFilter(entries, reason);
  }
  const opts = options && typeof options === 'object' ? options : {};
  const nowMs = opts.now === undefined ? Date.now() : parseTimestamp(opts.now);
  if (nowMs === null) return rejectedFilter(entries, QUARANTINE_TRUST_REASONS.INVALID_CLOCK);

  const applied = [];
  const expired = [];
  const invalid = [];
  for (const entry of entries) {
    const id = extractEntryId(entry);
    const expiresAtMs = entry && typeof entry === 'object' ? parseTimestamp(entry.expiresAt) : null;
    if (!id || expiresAtMs === null) invalid.push(entry);
    else if (expiresAtMs <= nowMs) expired.push(entry);
    else applied.push(entry);
  }
  return {
    status: HONESTY_STATUS.PASSED, trusted: true,
    reason: trustDecision.reason || QUARANTINE_TRUST_REASONS.SCAN_TRUSTED,
    applied, expired, invalid, rejected: [],
  };
}

function collectIdSet(list) {
  const ids = new Set();
  if (!Array.isArray(list)) return ids;
  for (const item of list) {
    const id = extractEntryId(item);
    if (id) ids.add(id);
  }
  return ids;
}

function classifyTestResult(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    return { valid: false, id: null, failed: false, markedQuarantined: false, claimedPassed: false, suppressedAsPassed: false };
  }
  const id = extractEntryId(item);
  const st = typeof item.status === 'string' ? item.status.trim().toLowerCase() : '';
  const markedQuarantined = st === 'quarantined' || item.quarantined === true;
  const claimedPassed = st === 'passed' || (st === '' && item.passed === true);
  const failed = st === 'failed' || item.passed === false || item.ok === false || item.originalStatus === 'failed';
  const suppressedAsPassed = claimedPassed && (
    item.quarantined === true || item.suppressedByQuarantine === true || item.originalStatus === 'failed'
  );
  return { valid: Boolean(id), id, failed, markedQuarantined, claimedPassed, suppressedAsPassed };
}

function auditSingleTest(item, ctx, out) {
  const c = classifyTestResult(item);
  if (!c.valid) {
    const rec = { status: 'failed', passed: false, quarantined: false, raw: item };
    out.records.push(rec);
    out.blockingFailures.push(rec);
    out.violations.push({ code: 'MALFORMED_TEST_RESULT', testId: null });
    return;
  }
  if (!c.failed && !c.markedQuarantined && !c.suppressedAsPassed) {
    const rec = c.claimedPassed ? { ...item, status: 'passed', passed: true, quarantined: false } : { ...item, quarantined: false };
    out.records.push(rec);
    if (c.claimedPassed) out.passed.push(rec);
    return;
  }
  if (ctx.trustHonoured && ctx.appliedIds.has(c.id)) {
    const rec = { ...item, status: 'quarantined', passed: false, quarantined: true };
    out.records.push(rec);
    out.quarantined.push(rec);
    if (c.suppressedAsPassed) out.violations.push({ code: 'QUARANTINE_SILENT_PASS_REWRITTEN', testId: c.id });
    return;
  }
  const rec = { ...item, status: 'failed', passed: false, quarantined: false };
  out.records.push(rec);
  out.blockingFailures.push(rec);
  const untrustedAttempt = !ctx.trustHonoured && (ctx.rejectedIds.has(c.id) || c.markedQuarantined || c.suppressedAsPassed);
  if (untrustedAttempt) {
    const finding = { code: 'UNTRUSTED_QUARANTINE_BLOCKED', testId: c.id, reason: ctx.decisionReason };
    out.untrustedSuppressionAttempts.push(finding);
    out.violations.push(finding);
  } else if (ctx.expiredIds.has(c.id) && (c.markedQuarantined || c.suppressedAsPassed)) {
    out.violations.push({ code: 'EXPIRED_QUARANTINE_BLOCKED', testId: c.id, reason: 'quarantine_expired' });
  } else if (c.markedQuarantined || c.suppressedAsPassed) {
    out.violations.push({ code: 'UNAPPROVED_QUARANTINE_BLOCKED', testId: c.id, reason: 'not_in_applied_quarantine' });
  }
}

/** Audit test results so quarantined failures stay transparent and untrusted suppression blocks. */
function auditQuarantineHonesty(testResults, quarantineDecision) {
  const out = { records: [], passed: [], quarantined: [], blockingFailures: [], untrustedSuppressionAttempts: [], violations: [] };
  if (!Array.isArray(testResults) || testResults.length === 0) {
    return {
      status: HONESTY_STATUS.NOT_CHECKED, blocked: false, trustHonoured: false,
      reason: Array.isArray(testResults) ? 'no_test_results' : 'invalid_test_results', ...out,
      counts: { total: 0, passed: 0, quarantined: 0, blockingFailures: 0, untrustedSuppressionAttempts: 0 },
    };
  }
  const decision = quarantineDecision && typeof quarantineDecision === 'object' ? quarantineDecision : null;
  const trustHonoured = Boolean(decision && decision.trusted === true && decision.status === HONESTY_STATUS.PASSED);
  const ctx = {
    trustHonoured,
    decisionReason: (decision && typeof decision.reason === 'string' && decision.reason)
      ? decision.reason : QUARANTINE_TRUST_REASONS.TRUST_UNDETERMINED,
    appliedIds: trustHonoured ? collectIdSet(decision.applied) : new Set(),
    rejectedIds: collectIdSet(decision && decision.rejected),
    expiredIds: collectIdSet(decision && decision.expired),
  };
  for (const item of testResults) auditSingleTest(item, ctx, out);

  const blocked = out.blockingFailures.length > 0 || out.untrustedSuppressionAttempts.length > 0;
  const checked = out.passed.length + out.quarantined.length + out.blockingFailures.length;
  const status = blocked ? HONESTY_STATUS.BLOCKED : (checked === 0 ? HONESTY_STATUS.NOT_CHECKED : HONESTY_STATUS.PASSED);
  return {
    status, blocked, trustHonoured, ...out,
    counts: {
      total: out.records.length, passed: out.passed.length, quarantined: out.quarantined.length,
      blockingFailures: out.blockingFailures.length, untrustedSuppressionAttempts: out.untrustedSuppressionAttempts.length,
    },
  };
}

module.exports = {
  HONESTY_STATUS, QUARANTINE_TRUST_REASONS,
  resolveEffectiveQuarantineTrust, filterQuarantineEntriesByTrust, auditQuarantineHonesty,
};
