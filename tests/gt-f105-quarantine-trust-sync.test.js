'use strict';
/**
 * GT-F.105: Quarantine trust propagation — aligns flaky quarantine with
 * canonical scan trust decision, hosted fail-closed boundaries, strict
 * expiry enforcement, and transparent reporting (control-pair coverage).
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { resolveTrust } = require('../src/core/trust-context');
const {
  HONESTY_STATUS,
  QUARANTINE_TRUST_REASONS,
  resolveEffectiveQuarantineTrust,
  filterQuarantineEntriesByTrust,
  auditQuarantineHonesty,
} = require('../src/core/quarantine-trust-sync');

const NOW = Date.parse('2026-12-04T12:00:00.000Z');
const FUTURE = NOW + 86400_000;
const PAST = NOW - 1000;

describe('GT-F.105: resolveEffectiveQuarantineTrust', () => {
  it('fails closed in hosted mode regardless of permissive envTrust or scanTrust', () => {
    const res = resolveEffectiveQuarantineTrust({
      scanTrust: 'trusted', envTrust: 'trusted', isHosted: true, repoTrustLevel: 'trusted',
    });
    assert.equal(res.trusted, false);
    assert.equal(res.status, HONESTY_STATUS.NOT_CHECKED);
    assert.equal(res.reason, QUARANTINE_TRUST_REASONS.HOSTED_MODE_UNTRUSTED);
  });

  it('explicit untrusted scanTrust always overrides permissive envTrust', () => {
    for (const scanTrust of ['untrusted', { trusted: false }, { mode: 'untrusted', untrusted: true }, { mode: 'trusted', untrusted: true }]) {
      const res = resolveEffectiveQuarantineTrust({ scanTrust, envTrust: 'trusted', isHosted: false });
      assert.equal(res.trusted, false);
      assert.equal(res.status, HONESTY_STATUS.NOT_CHECKED);
      assert.equal(res.reason, QUARANTINE_TRUST_REASONS.SCAN_TRUST_UNTRUSTED);
    }
  });

  it('envTrust=untrusted and untrusted repoTrustLevel lower trust fail-closed', () => {
    const fromEnv = resolveEffectiveQuarantineTrust({ scanTrust: 'trusted', envTrust: 'untrusted', isHosted: false });
    assert.equal(fromEnv.trusted, false);
    assert.equal(fromEnv.reason, QUARANTINE_TRUST_REASONS.ENV_TRUST_UNTRUSTED);

    const fromRepo = resolveEffectiveQuarantineTrust({ scanTrust: 'trusted', envTrust: 'trusted', isHosted: false, repoTrustLevel: 'fork' });
    assert.equal(fromRepo.trusted, false);
    assert.equal(fromRepo.reason, QUARANTINE_TRUST_REASONS.REPO_TRUST_UNTRUSTED);
  });

  it('fails closed with trust_undetermined on missing or ambiguous inputs', () => {
    for (const bad of [undefined, {}, { envTrust: 'trusted' }, { scanTrust: 'maybe' }, { scanTrust: 'trusted', isHosted: 'yes' }]) {
      const res = resolveEffectiveQuarantineTrust(bad);
      assert.equal(res.trusted, false);
      assert.equal(res.status, HONESTY_STATUS.NOT_CHECKED);
      assert.equal(res.reason, QUARANTINE_TRUST_REASONS.TRUST_UNDETERMINED);
    }
  });

  it('control: explicit trusted scanTrust (local non-hosted) resolves trusted and matches trust-context', () => {
    const canonicalTrusted = resolveTrust({ trust: 'trusted' }, {});
    const ok = resolveEffectiveQuarantineTrust({ scanTrust: canonicalTrusted, isHosted: false, repoTrustLevel: 'trusted' });
    assert.equal(ok.trusted, true);
    assert.equal(ok.status, HONESTY_STATUS.PASSED);
    assert.equal(ok.reason, QUARANTINE_TRUST_REASONS.SCAN_TRUSTED);

    const canonicalUntrusted = resolveTrust({ trust: 'untrusted' }, { GATETEST_TRUST: 'trusted' });
    const denied = resolveEffectiveQuarantineTrust({ scanTrust: canonicalUntrusted, envTrust: 'trusted', isHosted: false });
    assert.equal(denied.trusted, false);
    assert.equal(denied.reason, QUARANTINE_TRUST_REASONS.SCAN_TRUST_UNTRUSTED);
  });
});

describe('GT-F.105: filterQuarantineEntriesByTrust', () => {
  const sampleEntries = [
    { testId: 'flake-active', expiresAt: FUTURE },
    { testId: 'flake-iso', expiresAt: new Date(FUTURE).toISOString() },
    { testId: 'flake-expired', expiresAt: PAST },
    { testId: 'flake-boundary', expiresAt: NOW },
    { testId: 'flake-no-expiry' },
    { expiresAt: FUTURE },
  ];

  it('rejects all repo-supplied entries when trustDecision is untrusted', () => {
    const trust = resolveEffectiveQuarantineTrust({ isHosted: true, envTrust: 'trusted' });
    const res = filterQuarantineEntriesByTrust(sampleEntries, trust, { now: NOW });
    assert.equal(res.status, HONESTY_STATUS.NOT_CHECKED);
    assert.equal(res.reason, QUARANTINE_TRUST_REASONS.HOSTED_MODE_UNTRUSTED);
    assert.deepEqual(res.applied, []);
    assert.deepEqual(res.rejected, sampleEntries);
  });

  it('control: trusted decision applies only unexpired valid entries and separates expired/invalid', () => {
    const trust = resolveEffectiveQuarantineTrust({ scanTrust: 'trusted', isHosted: false });
    const res = filterQuarantineEntriesByTrust(sampleEntries, trust, { now: NOW });
    assert.equal(res.status, HONESTY_STATUS.PASSED);
    assert.deepEqual(res.applied.map((e) => e.testId), ['flake-active', 'flake-iso']);
    assert.deepEqual(res.expired.map((e) => e.testId), ['flake-expired', 'flake-boundary']);
    assert.equal(res.invalid.length, 2);
    assert.deepEqual(res.rejected, []);
  });

  it('fails closed on non-array entries or invalid clock', () => {
    const trust = resolveEffectiveQuarantineTrust({ scanTrust: 'trusted', isHosted: false });
    assert.equal(filterQuarantineEntriesByTrust(null, trust, { now: NOW }).status, HONESTY_STATUS.NOT_CHECKED);
    const badClock = filterQuarantineEntriesByTrust(sampleEntries, trust, { now: Number.NaN });
    assert.equal(badClock.status, HONESTY_STATUS.NOT_CHECKED);
    assert.deepEqual(badClock.applied, []);
    assert.equal(badClock.rejected.length, sampleEntries.length);
  });
});

describe('GT-F.105: auditQuarantineHonesty', () => {
  it('records trusted quarantined failure as quarantined (never passed) and rewrites silent pass-washing', () => {
    const trust = resolveEffectiveQuarantineTrust({ scanTrust: 'trusted', isHosted: false });
    const filtered = filterQuarantineEntriesByTrust([
      { testId: 'flake-a', expiresAt: FUTURE },
      { testId: 'flake-b', expiresAt: FUTURE },
    ], trust, { now: NOW });

    const audit = auditQuarantineHonesty([
      { testId: 'clean-1', status: 'passed' },
      { testId: 'flake-a', status: 'failed' },
      { testId: 'flake-b', status: 'passed', suppressedByQuarantine: true },
    ], filtered);

    assert.equal(audit.status, HONESTY_STATUS.PASSED);
    assert.equal(audit.blocked, false);
    assert.equal(audit.counts.passed, 1);
    assert.equal(audit.counts.quarantined, 2);
    assert.equal(audit.counts.blockingFailures, 0);
    assert.ok(audit.quarantined.every((r) => r.status === 'quarantined' && r.passed === false && r.quarantined === true));
    assert.ok(audit.violations.some((v) => v.code === 'QUARANTINE_SILENT_PASS_REWRITTEN' && v.testId === 'flake-b'));
  });

  it('blocks the run when untrusted quarantine tries to hide a failure', () => {
    const trust = resolveEffectiveQuarantineTrust({ scanTrust: 'untrusted', envTrust: 'trusted', isHosted: false });
    const filtered = filterQuarantineEntriesByTrust([{ testId: 'flake-a', expiresAt: FUTURE }], trust, { now: NOW });

    const audit = auditQuarantineHonesty([
      { testId: 'clean-1', status: 'passed' },
      { testId: 'flake-a', status: 'passed', suppressedByQuarantine: true },
      { testId: 'flake-x', status: 'quarantined' },
    ], filtered);

    assert.equal(audit.status, HONESTY_STATUS.BLOCKED);
    assert.equal(audit.blocked, true);
    assert.equal(audit.counts.quarantined, 0);
    assert.equal(audit.counts.blockingFailures, 2);
    assert.equal(audit.counts.untrustedSuppressionAttempts, 2);
    assert.ok(audit.untrustedSuppressionAttempts.every((u) => u.code === 'UNTRUSTED_QUARANTINE_BLOCKED'));
  });

  it('blocks when an expired quarantine entry fails and stays quiet on clean untrusted runs', () => {
    const trusted = resolveEffectiveQuarantineTrust({ scanTrust: 'trusted', isHosted: false });
    const expiredFilter = filterQuarantineEntriesByTrust([{ testId: 'old-flake', expiresAt: PAST }], trusted, { now: NOW });
    const blockedRun = auditQuarantineHonesty([{ testId: 'old-flake', status: 'failed' }], expiredFilter);
    assert.equal(blockedRun.status, HONESTY_STATUS.BLOCKED);
    assert.equal(blockedRun.counts.blockingFailures, 1);

    const hosted = resolveEffectiveQuarantineTrust({ isHosted: true, envTrust: 'trusted' });
    const rejectedFilter = filterQuarantineEntriesByTrust([{ testId: 'flake-a', expiresAt: FUTURE }], hosted, { now: NOW });
    const cleanRun = auditQuarantineHonesty([{ testId: 'flake-a', status: 'passed' }], rejectedFilter);
    assert.equal(cleanRun.status, HONESTY_STATUS.PASSED);
    assert.equal(cleanRun.blocked, false);
    assert.equal(cleanRun.counts.untrustedSuppressionAttempts, 0);
  });

  it('reports NOT CHECKED when zero tests ran or all tests were skipped (three-state honesty)', () => {
    const trust = resolveEffectiveQuarantineTrust({ scanTrust: 'trusted', isHosted: false });
    const filtered = filterQuarantineEntriesByTrust([], trust, { now: NOW });
    assert.equal(auditQuarantineHonesty([], filtered).status, HONESTY_STATUS.NOT_CHECKED);
    assert.equal(auditQuarantineHonesty([{ testId: 'skip-1', status: 'skipped' }], filtered).status, HONESTY_STATUS.NOT_CHECKED);
  });
});
