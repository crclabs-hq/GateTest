'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const {
  DEFAULT_ENTERPRISE_POLICY,
  validateOrgPolicy,
  mergePoliciesMonotonic,
  evaluateScanAgainstPolicy,
  loadPolicyFileSafe,
} = require('../src/core/policy-engine');

function buildOrgPolicy(overrides = {}) {
  return {
    schemaVersion: '1.0.0',
    orgId: 'acme-financial',
    tier: 'tier-0-critical',
    minStandingBound: 0.97,
    maxFpRate: 0.03,
    requireAttestation: true,
    allowedSignerKeyIds: ['key-prod-01', 'key-prod-02'],
    forbiddenLicenseCategories: ['strong-copyleft'],
    forbiddenRuleIds: ['taint:sql-injection'],
    requiredProvers: ['cfg-taint', 'ast-php', 'ast-python'],
    notCheckedAction: 'block',
    maxBaselineTtlDays: 30,
    zeroEgress: true,
    ...overrides,
  };
}

function buildCompliantScan(overrides = {}) {
  return {
    verdict: 'PASSED',
    zeroEgress: true,
    provers: ['cfg-taint', 'ast-php', 'ast-python'],
    attestation: {
      verified: true,
      signatures: [{ keyid: 'key-prod-01', sig: 'AAAA' }],
    },
    licenses: [{ component: 'zod', category: 'permissive' }],
    findings: [],
    blockingFindings: [],
    advisoryFindings: [],
    notChecked: [],
    standing: { minLowerBound: 0.98, maxFpRate: 0.01 },
    suppressions: [{ id: 'sup-1', ttlDays: 14 }],
    ...overrides,
  };
}

describe('Enterprise Policy-as-Code: Monotonic Inheritance', () => {
  it('Positive control 1: rejects all 6 child repo policy weakenings and preserves parent strict policy', () => {
    const parent = buildOrgPolicy();
    const weakeningOverride = {
      requireAttestation: false,
      notCheckedAction: 'warn',
      forbiddenLicenseCategories: [],
      minStandingBound: 0.95,
      maxBaselineTtlDays: 60,
      requiredProvers: ['cfg-taint', 'ast-php'],
    };

    const res = mergePoliciesMonotonic(parent, weakeningOverride);
    assert.equal(res.valid, true);
    assert.equal(res.accepted, false);
    assert.equal(res.errors.length, 0);
    assert.equal(res.weakeningViolations.length, 6);

    const codes = new Set(res.weakeningViolations.map((v) => v.code));
    assert.ok(codes.has('WEAKEN_REQUIRE_ATTESTATION'));
    assert.ok(codes.has('WEAKEN_NOT_CHECKED_ACTION'));
    assert.ok(codes.has('WEAKEN_FORBIDDEN_LICENSES'));
    assert.ok(codes.has('WEAKEN_MIN_STANDING_BOUND'));
    assert.ok(codes.has('WEAKEN_MAX_BASELINE_TTL'));
    assert.ok(codes.has('WEAKEN_REQUIRED_PROVERS'));

    assert.equal(res.effectivePolicy.requireAttestation, true);
    assert.equal(res.effectivePolicy.notCheckedAction, 'block');
    assert.deepEqual(res.effectivePolicy.forbiddenLicenseCategories, ['strong-copyleft']);
    assert.equal(res.effectivePolicy.minStandingBound, 0.97);
    assert.equal(res.effectivePolicy.maxBaselineTtlDays, 30);
    assert.deepEqual(res.effectivePolicy.requiredProvers, ['cfg-taint', 'ast-php', 'ast-python']);
  });

  it('also rejects child attempts to raise maxFpRate, downgrade tier, widen signer allowlist, or set zeroEgress=false', () => {
    const parent = buildOrgPolicy();
    const res = mergePoliciesMonotonic(parent, {
      tier: 'tier-2-internal',
      maxFpRate: 0.05,
      allowedSignerKeyIds: ['key-prod-01', 'rogue-key'],
      zeroEgress: false,
    });
    assert.equal(res.valid, true);
    assert.equal(res.accepted, false);
    assert.equal(res.weakeningViolations.length, 4);
    assert.equal(res.effectivePolicy.tier, 'tier-0-critical');
    assert.equal(res.effectivePolicy.maxFpRate, 0.03);
    assert.deepEqual(res.effectivePolicy.allowedSignerKeyIds, ['key-prod-01', 'key-prod-02']);
    assert.equal(res.effectivePolicy.zeroEgress, true);
  });

  it('Positive control 2: accepts child repo tightening with 0 violations', () => {
    const parent = buildOrgPolicy({
      tier: 'tier-2-internal',
      minStandingBound: 0.95,
      maxFpRate: 0.05,
      requireAttestation: false,
      notCheckedAction: 'warn',
      maxBaselineTtlDays: 90,
      forbiddenLicenseCategories: ['strong-copyleft'],
      requiredProvers: ['cfg-taint'],
    });
    const tighteningOverride = {
      tier: 'tier-0-critical',
      minStandingBound: 0.98,
      maxFpRate: 0.02,
      requireAttestation: true,
      allowedSignerKeyIds: ['key-prod-01'],
      forbiddenLicenseCategories: ['strong-copyleft', 'weak-copyleft'],
      requiredProvers: ['cfg-taint', 'ast-php', 'ast-python'],
      notCheckedAction: 'block',
      maxBaselineTtlDays: 30,
    };

    const res = mergePoliciesMonotonic(parent, tighteningOverride);
    assert.equal(res.valid, true);
    assert.equal(res.accepted, true);
    assert.equal(res.weakeningViolations.length, 0);
    assert.equal(res.errors.length, 0);
    assert.equal(res.effectivePolicy.tier, 'tier-0-critical');
    assert.equal(res.effectivePolicy.minStandingBound, 0.98);
    assert.equal(res.effectivePolicy.maxFpRate, 0.02);
    assert.equal(res.effectivePolicy.requireAttestation, true);
    assert.deepEqual(res.effectivePolicy.allowedSignerKeyIds, ['key-prod-01']);
    assert.deepEqual(res.effectivePolicy.forbiddenLicenseCategories, ['strong-copyleft', 'weak-copyleft']);
    assert.deepEqual(res.effectivePolicy.requiredProvers, ['cfg-taint', 'ast-php', 'ast-python']);
    assert.equal(res.effectivePolicy.notCheckedAction, 'block');
    assert.equal(res.effectivePolicy.maxBaselineTtlDays, 30);
  });
});

describe('Enterprise Policy-as-Code: Compliance Evaluation (4-State Honesty)', () => {
  it('Positive control 3: blocks scans with untrusted signer, missing required prover, forbidden license, standing breach, or NOT CHECKED under tier-0-critical', () => {
    const policy = buildOrgPolicy();

    const wrongSigner = evaluateScanAgainstPolicy(
      buildCompliantScan({ attestation: { verified: true, signatures: [{ keyid: 'untrusted-key', sig: 'BBBB' }] } }),
      policy,
    );
    assert.equal(wrongSigner.verdict, 'BLOCKED');
    assert.ok(wrongSigner.violations.some((v) => v.code === 'ATTESTATION_UNTRUSTED_SIGNER'));

    const missingProver = evaluateScanAgainstPolicy(
      buildCompliantScan({ provers: ['cfg-taint', 'ast-php'] }),
      policy,
    );
    assert.equal(missingProver.verdict, 'BLOCKED');
    assert.ok(missingProver.violations.some((v) => v.code === 'MISSING_REQUIRED_PROVER'));

    const notCheckedEscalated = evaluateScanAgainstPolicy(
      buildCompliantScan({ verdict: 'NOT_CHECKED', notChecked: [{ path: 'src/a.js', reason: 'parse failed' }] }),
      policy,
    );
    assert.equal(notCheckedEscalated.verdict, 'BLOCKED');
    assert.ok(notCheckedEscalated.violations.some((v) => v.code === 'NOT_CHECKED_ESCALATED'));

    const licenseAndStanding = evaluateScanAgainstPolicy(
      buildCompliantScan({
        licenses: [{ component: 'gpl-lib', category: 'strong-copyleft' }],
        standing: { minLowerBound: 0.91, maxFpRate: 0.08 },
        suppressions: [{ id: 'old-sup', ttlDays: 75 }],
      }),
      policy,
    );
    assert.equal(licenseAndStanding.verdict, 'BLOCKED');
    const codes = new Set(licenseAndStanding.violations.map((v) => v.code));
    assert.ok(codes.has('FORBIDDEN_LICENSE_CATEGORY'));
    assert.ok(codes.has('STANDING_BOUND_BELOW_FLOOR'));
    assert.ok(codes.has('FP_RATE_EXCEEDS_CEILING'));
    assert.ok(codes.has('BASELINE_TTL_EXCEEDED'));
  });

  it('emits NOT CHECKED (never fake PASSED) when notCheckedAction is "warn" and emits ADVISORY on advisory-only findings', () => {
    const warnPolicy = buildOrgPolicy({ notCheckedAction: 'warn' });
    const notCheckedRes = evaluateScanAgainstPolicy(
      buildCompliantScan({ verdict: 'NOT_CHECKED', notChecked: [{ path: 'src/x.php', reason: 'exceeds byte cap' }] }),
      warnPolicy,
    );
    assert.equal(notCheckedRes.verdict, 'NOT CHECKED');
    assert.equal(notCheckedRes.passed, false);
    assert.equal(notCheckedRes.blocked, false);

    const advisoryRes = evaluateScanAgainstPolicy(
      buildCompliantScan({ advisoryFindings: [{ ruleId: 'style:minor', message: 'note' }] }),
      warnPolicy,
    );
    assert.equal(advisoryRes.verdict, 'ADVISORY');
    assert.equal(advisoryRes.passed, false);
    assert.equal(advisoryRes.blocked, false);
  });

  it('Negative control: compliant attested scan with all required provers green and 0 forbidden licenses emits PASSED', () => {
    const policy = buildOrgPolicy();
    const res = evaluateScanAgainstPolicy(buildCompliantScan(), policy);
    assert.equal(res.verdict, 'PASSED');
    assert.equal(res.passed, true);
    assert.equal(res.blocked, false);
    assert.equal(res.violations.length, 0);
    assert.equal(validateOrgPolicy(DEFAULT_ENTERPRISE_POLICY).valid, true);
  });
});

describe('Enterprise Policy-as-Code: Security & Fail-Closed Controls', () => {
  it('Security control: rejects prototype-pollution keys, invalid minStandingBound, zeroEgress=false, and unknown tiers', () => {
    const polluted = JSON.parse(JSON.stringify(buildOrgPolicy()).replace('{', '{"__proto__":{"polluted":true},'));
    const pollRes = validateOrgPolicy(polluted);
    assert.equal(pollRes.valid, false);
    assert.ok(pollRes.errors.some((e) => e.code === 'PROTOTYPE_POLLUTION_KEY'));

    const overridePoll = mergePoliciesMonotonic(buildOrgPolicy(), JSON.parse('{"constructor":{"x":1}}'));
    assert.equal(overridePoll.valid, false);
    assert.ok(overridePoll.errors.some((e) => e.code === 'PROTOTYPE_POLLUTION_KEY'));

    const lowBound = validateOrgPolicy(buildOrgPolicy({ minStandingBound: 0.50 }));
    assert.equal(lowBound.valid, false);
    assert.ok(lowBound.errors.some((e) => e.code === 'INVALID_MIN_STANDING_BOUND'));

    const egressOff = validateOrgPolicy(buildOrgPolicy({ zeroEgress: false }));
    assert.equal(egressOff.valid, false);
    assert.ok(egressOff.errors.some((e) => e.code === 'ZERO_EGRESS_REQUIRED'));

    const badTier = validateOrgPolicy(buildOrgPolicy({ tier: 'tier-99-yolo', maxFpRate: 0.25, maxBaselineTtlDays: 180 }));
    assert.equal(badTier.valid, false);
    const badCodes = new Set(badTier.errors.map((e) => e.code));
    assert.ok(badCodes.has('INVALID_TIER'));
    assert.ok(badCodes.has('INVALID_MAX_FP_RATE'));
    assert.ok(badCodes.has('INVALID_MAX_BASELINE_TTL'));
  });

  it('Security control: loadPolicyFileSafe rejects symlinks (O_NOFOLLOW), oversized files, and loads valid policies offline', () => {
    const dir = makeTempDir('gt-policy-');
    const validPath = path.join(dir, 'org-policy.json');
    const linkPath = path.join(dir, 'policy-link.json');
    const hugePath = path.join(dir, 'huge-policy.json');

    fs.writeFileSync(validPath, JSON.stringify(buildOrgPolicy(), null, 2), 'utf8');
    fs.symlinkSync(validPath, linkPath);
    fs.writeFileSync(hugePath, ' '.repeat(260 * 1024), 'utf8');

    const okRes = loadPolicyFileSafe(validPath);
    assert.equal(okRes.ok, true);
    assert.equal(okRes.policy.orgId, 'acme-financial');
    assert.equal(okRes.policy.zeroEgress, true);

    const symRes = loadPolicyFileSafe(linkPath);
    assert.equal(symRes.ok, false);
    assert.equal(symRes.code, 'ELOOP');
    assert.ok(symRes.errors.some((e) => e.code === 'SYMLINK_REJECTED'));

    const bigRes = loadPolicyFileSafe(hugePath);
    assert.equal(bigRes.ok, false);
    assert.equal(bigRes.code, 'EFBIG');
    assert.ok(bigRes.errors.some((e) => e.code === 'POLICY_FILE_TOO_LARGE'));
  });
});
