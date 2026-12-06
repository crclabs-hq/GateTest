'use strict';

// Control-pair tests for [GT-F.164] ADR-024 Server & Runtime Contract Verifier:
// Firecracker microVM isolation layer, Tetragon Wilson >= 0.95 promotion gate,
// consented defensive server checks, ADR-017 AND gate, and real-repo audit.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  verifyMicroVmProfile,
  evaluateTetragonPolicyPromotion,
  verifyConsentedServerCheck,
  auditRepoRuntimeLayer,
} = require('../src/core/firecracker-microvm-layer');

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const NOW = '2026-12-05T00:00:00Z';

function makeValidProfile(overrides = {}) {
  return {
    id: 'detonate-job-1', consumer: 'detonation',
    kernelImage: 'vmlinux-6.1-fc.bin', kernelSha256: SHA_A,
    rootfsImage: 'detonate-rootfs.ext4', rootfsSha256: SHA_B,
    vcpu: 2, memMib: 512, rootfsMode: 'read-only',
    noContainerFallback: true, useJailer: true, egress: 'none',
    mounts: [{ hostPath: '/srv/inputs/pkg.tar', guestPath: '/mnt/input', readOnly: true }],
    ...overrides,
  };
}

function makeValidConsent(overrides = {}) {
  return {
    consentId: 'consent-2026-001', targetHost: 'box1.example.test',
    proofMethod: 'dns-txt', expiresAt: '2026-12-31T23:59:59Z',
    scopes: ['ssh', 'firewall', 'suid-capabilities', 'kernel-age'],
    readOnly: true, controlPairPassed: true,
    ...overrides,
  };
}

describe('[GT-F.164] ADR-024 Firecracker microVM profile verification', () => {
  it('POSITIVE CONTROL: valid shared microVM profiles pass across all 3 consumer modes', () => {
    const profiles = [
      makeValidProfile({ consumer: 'detonation', egress: 'none' }),
      makeValidProfile({ consumer: 'sandboxed-probe', egress: 'allowlist', egressAllowlist: ['198.51.100.10:443'] }),
      makeValidProfile({ consumer: 'server-check', rootfsMode: 'ephemeral-overlay', egress: 'none' }),
    ];
    for (const p of profiles) {
      const res = verifyMicroVmProfile(p);
      assert.equal(res.status, 'PASSED');
      assert.equal(res.passed, true);
      assert.deepEqual(res.violations, []);
      assert.equal(res.verdict.schema, 'verdict.v1');
      assert.equal(res.verdict.adr017AndGate.admitted, true);
      assert.equal(res.verdict.adr017AndGate.queueOnly, true);
    }
  });

  it('NEGATIVE CONTROLS: container fallback, credential mount, and unrestricted egress are BLOCKED', () => {
    const fallback = verifyMicroVmProfile(makeValidProfile({ noContainerFallback: false }));
    assert.equal(fallback.status, 'BLOCKED');
    assert.ok(fallback.violations.some((v) => v.includes('noContainerFallback')));

    const credMount = verifyMicroVmProfile(makeValidProfile({
      mounts: [{ hostPath: '/home/ops/.ssh/id_ed25519', guestPath: '/mnt/key', readOnly: true }],
    }));
    assert.equal(credMount.status, 'BLOCKED');
    assert.ok(credMount.violations.some((v) => v.includes('credential mount')));

    const openDetonation = verifyMicroVmProfile(makeValidProfile({ consumer: 'detonation', egress: 'allowlist', egressAllowlist: ['1.1.1.1'] }));
    assert.equal(openDetonation.status, 'BLOCKED');
    assert.ok(openDetonation.violations.some((v) => v.includes('egress policy "none"')));

    const wildcardProbe = verifyMicroVmProfile(makeValidProfile({ consumer: 'sandboxed-probe', egress: 'allowlist', egressAllowlist: ['*'] }));
    assert.equal(wildcardProbe.status, 'BLOCKED');

    const badDigest = verifyMicroVmProfile(makeValidProfile({ kernelSha256: 'not-a-sha', vcpu: 32, rootfsMode: 'read-write' }));
    assert.equal(badDigest.status, 'BLOCKED');
    assert.ok(badDigest.violations.length >= 3);
    assert.equal(verifyMicroVmProfile(null).status, 'NOT CHECKED');
  });
});

describe('[GT-F.164] ADR-024 Tetragon eBPF policy promotion (Wilson >= 0.95)', () => {
  it('POSITIVE + NEGATIVE CONTROLS: proven sample promotes; small, noisy, skipped, or kill-switched stay AUDIT_ONLY', () => {
    const proven = evaluateTetragonPolicyPromotion({ policyId: 'P2', tp: 200, fp: 0, unjudgedSkips: 0, consecutiveDays: 30 });
    assert.equal(proven.decision, 'PROMOTABLE');
    assert.equal(proven.recommendedMode, 'enforce');
    assert.equal(proven.canEnforce, true);
    assert.ok(proven.lowerBound >= 0.95);

    const smallSample = evaluateTetragonPolicyPromotion({ policyId: 'P1', tp: 80, fp: 0, unjudgedSkips: 0, consecutiveDays: 30 });
    assert.equal(smallSample.decision, 'AUDIT_ONLY');
    assert.equal(smallSample.recommendedMode, 'audit-only');
    assert.equal(smallSample.canEnforce, false);

    const noisy = evaluateTetragonPolicyPromotion({ policyId: 'P3', tp: 185, fp: 15, unjudgedSkips: 0, consecutiveDays: 30 });
    assert.equal(noisy.decision, 'AUDIT_ONLY');
    assert.ok(noisy.lowerBound < 0.95);

    const skipped = evaluateTetragonPolicyPromotion({ policyId: 'P4', tp: 220, fp: 0, unjudgedSkips: 1, consecutiveDays: 30 });
    assert.equal(skipped.decision, 'AUDIT_ONLY');
    assert.equal(skipped.canEnforce, false);

    const killed = evaluateTetragonPolicyPromotion({ policyId: 'P2', tp: 220, fp: 0, unjudgedSkips: 0, consecutiveDays: 30, killSwitchActive: true });
    assert.equal(killed.decision, 'AUDIT_ONLY');
    assert.equal(killed.canEnforce, false);
  });

  it('HONESTY CONTROL: missing or invalid Tetragon stats yield NOT CHECKED and audit-only', () => {
    const invalidInputs = [null, {}, { policyId: 'P1', tp: 0, fp: 0 }, { policyId: 'P1', tp: -1, fp: 0 }, { policyId: 'P1', engine: 'falco', tp: 250, fp: 0 }];
    for (const bad of invalidInputs) {
      const res = evaluateTetragonPolicyPromotion(bad);
      assert.equal(res.decision, 'NOT CHECKED');
      assert.equal(res.status, 'NOT CHECKED');
      assert.equal(res.recommendedMode, 'audit-only');
      assert.equal(res.lowerBound, null);
    }
  });
});

describe('[GT-F.164] ADR-024 consented server pen-checks & ADR-017 AND gate', () => {
  it('POSITIVE + NEGATIVE CONTROLS: valid consent passes; missing, expired, or out-of-scope checks block', () => {
    const ok = verifyConsentedServerCheck(makeValidConsent(), { now: NOW });
    assert.equal(ok.status, 'PASSED');
    assert.equal(ok.verdict.adr017AndGate.admitted, true);

    const rubricOnly = verifyConsentedServerCheck(makeValidConsent({ controlPairPassed: false, humanAccepted: false }), { now: NOW });
    assert.equal(rubricOnly.status, 'PASSED');
    assert.equal(rubricOnly.verdict.adr017AndGate.admitted, false);

    const unreachable = verifyConsentedServerCheck(makeValidConsent({ executionStatus: 'NOT CHECKED' }), { now: NOW });
    assert.equal(unreachable.status, 'NOT CHECKED');
    assert.equal(unreachable.verdict.adr017AndGate.admitted, false);

    const expired = verifyConsentedServerCheck(makeValidConsent({ expiresAt: '2026-12-01T00:00:00Z' }), { now: NOW });
    assert.equal(expired.status, 'BLOCKED');
    assert.ok(expired.violations.some((v) => v.includes('expired')));

    assert.equal(verifyConsentedServerCheck(makeValidConsent({ consentId: '' }), { now: NOW }).status, 'BLOCKED');
    const offensive = verifyConsentedServerCheck(makeValidConsent({ scopes: ['ssh', 'exploit-rce'] }), { now: NOW });
    assert.equal(offensive.status, 'BLOCKED');
    assert.ok(offensive.violations.some((v) => v.includes('allowlist')));
  });
});

describe('[GT-F.164] Real-repo & manifest runtime layer audit', () => {
  it('audits real GateTest repo read-only as NOT CHECKED when Stage 0 manifests are absent', () => {
    const report = auditRepoRuntimeLayer(path.join(__dirname, '..'));
    assert.equal(report.adr024DocPresent, true);
    assert.ok(report.hostHardeningDirs.includes('auditd'));
    assert.ok(report.hostHardeningDirs.includes('nftables'));
    assert.equal(report.status, 'NOT CHECKED');
    assert.equal(report.summary.blocked, 0);
    assert.equal(report.summary.notChecked, 3);
  });

  it('distinguishes clean manifests (PASSED) from unsafe manifests (BLOCKED) in a fixture repo', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f164-'));
    try {
      const writeJson = (rel, obj) => {
        const dest = path.join(tmp, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, JSON.stringify(obj));
      };
      writeJson('infra/firecracker/profile.json', makeValidProfile());
      writeJson('infra/tetragon/policy-standing.json', { policyId: 'P2', tp: 210, fp: 0, unjudgedSkips: 0, consecutiveDays: 30 });
      writeJson('infra/server-checks/consent.json', makeValidConsent({ expiresAt: '2099-01-01T00:00:00Z' }));
      assert.equal(auditRepoRuntimeLayer(tmp).status, 'PASSED');

      writeJson('infra/firecracker/profile.json', makeValidProfile({ noContainerFallback: false }));
      assert.equal(auditRepoRuntimeLayer(tmp).status, 'BLOCKED');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
