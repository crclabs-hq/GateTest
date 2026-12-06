'use strict';

const { describe, it } = require('node:test');
const assert = require('assert').strict;

const {
  REQUIRED_ISOLATION_BACKEND, SCHEMA_VERSION, TIER_PROFILES,
  computePayloadDigest, buildMicroVmScanJobSpec, verifyMicroVmDispatchResult,
} = require('../src/core/microvm-job-contract');

const VALID_SHA = 'a'.repeat(64);
const BASE_SPEC = Object.freeze({
  scanId: 'scan_2026_001',
  tenantId: 'tenant-acme-01',
  snapshotSha256: VALID_SHA,
  snapshotUri: 's3://gatetest-snapshots/tenant-acme-01/snap-001.tar.zst',
  suite: 'quick',
  tier: 'small',
  networkPolicy: 'none',
  env: { GATETEST_NO_TELEMETRY: '1', NODE_ENV: 'production' },
  allowContainerFallback: false,
});

function makeDispatch(overrides = {}) {
  const resultPayload = overrides.resultPayload !== undefined
    ? overrides.resultPayload
    : { gateStatus: 'PASSED', errors: 0, warnings: 0 };
  const outputDigestSha256 = overrides.outputDigestSha256 !== undefined
    ? overrides.outputDigestSha256
    : computePayloadDigest(resultPayload);
  return {
    backendUsed: REQUIRED_ISOLATION_BACKEND, exitCode: 0, killedByOom: false, timedOut: false,
    outputDigestSha256, resultPayload, ...overrides,
  };
}

describe('buildMicroVmScanJobSpec — clean controls and physical isolation', () => {
  it('accepts a clean Firecracker microVM job spec with zero egress and safe guest env', () => {
    const res = buildMicroVmScanJobSpec(BASE_SPEC);
    assert.equal(res.ok, true);
    assert.equal(res.status, 'PASSED');
    assert.deepEqual(res.violations, []);
    assert.equal(res.spec.schemaVersion, SCHEMA_VERSION);
    assert.equal(res.spec.isolationBackend, 'firecracker-microvm');
    assert.equal(res.spec.allowContainerFallback, false);
    assert.equal(res.spec.noProductionHostFiles, true);
    assert.equal(res.spec.zeroHostSecrets, true);
    assert.equal(res.spec.zeroEgress, true);
    assert.equal(res.spec.snapshot.mountMode, 'read-only');
    assert.deepEqual(res.spec.resources, { vcpu: 1, memoryMb: 512, diskMb: 1024, timeoutMs: 180000 });
    assert.match(res.spec.specDigestSha256, /^[0-9a-f]{64}$/);
  });

  it('allows allowlist-probe networkPolicy only on the explicit live-probe tier', () => {
    const probeOk = buildMicroVmScanJobSpec({ ...BASE_SPEC, tier: 'live-probe', networkPolicy: 'allowlist-probe' });
    assert.equal(probeOk.ok, true);
    assert.equal(probeOk.status, 'PASSED');
    assert.equal(probeOk.spec.zeroEgress, false);

    const standardBlocked = buildMicroVmScanJobSpec({ ...BASE_SPEC, tier: 'medium', networkPolicy: 'allowlist-probe' });
    assert.equal(standardBlocked.ok, false);
    assert.equal(standardBlocked.status, 'BLOCKED');
    assert.ok(standardBlocked.violations.some((v) => v.code === 'NETWORK_EGRESS_FORBIDDEN'));
  });

  it('always blocks allowContainerFallback=true and non-Firecracker backends (zero silent downgrade)', () => {
    const fallback = buildMicroVmScanJobSpec({ ...BASE_SPEC, allowContainerFallback: true });
    assert.equal(fallback.ok, false);
    assert.equal(fallback.status, 'BLOCKED');
    assert.equal(fallback.spec, null);
    assert.ok(fallback.violations.some((v) => v.code === 'CONTAINER_FALLBACK_FORBIDDEN'));

    for (const backend of ['shared-container', 'docker', 'in-process', '']) {
      const res = buildMicroVmScanJobSpec({ ...BASE_SPEC, isolationBackend: backend });
      assert.equal(res.ok, false);
      assert.equal(res.status, 'BLOCKED');
      assert.ok(res.violations.some((v) => v.code === 'ISOLATION_BACKEND_FORBIDDEN'), backend);
    }
  });

  it('blocks open egress, unknown tiers, bad identifiers, host file URIs, and out-of-bounds resources', () => {
    assert.equal(buildMicroVmScanJobSpec({ ...BASE_SPEC, networkPolicy: 'open' }).status, 'BLOCKED');
    assert.equal(buildMicroVmScanJobSpec({ ...BASE_SPEC, tier: 'xlarge' }).status, 'BLOCKED');
    assert.equal(buildMicroVmScanJobSpec({ ...BASE_SPEC, snapshotSha256: 'not-a-sha' }).status, 'BLOCKED');
    assert.equal(buildMicroVmScanJobSpec({ ...BASE_SPEC, scanId: '../escape' }).status, 'BLOCKED');
    assert.equal(buildMicroVmScanJobSpec({ ...BASE_SPEC, tenantId: 'a' }).status, 'BLOCKED');
    assert.equal(buildMicroVmScanJobSpec({ ...BASE_SPEC, snapshotUri: 'file:///var/repos/app' }).status, 'BLOCKED');
    assert.equal(buildMicroVmScanJobSpec({ ...BASE_SPEC, snapshotUri: 'https://u:p@host/snap.tar' }).status, 'BLOCKED');

    const badResources = [
      { vcpu: 0 }, { vcpu: 5 }, { vcpu: 1.5 }, { memoryMb: 128 }, { memoryMb: 8192 },
      { diskMb: 0 }, { diskMb: 4097 }, { timeoutMs: 500 }, { timeoutMs: 600001 },
    ];
    for (const override of badResources) {
      const res = buildMicroVmScanJobSpec({ ...BASE_SPEC, ...override });
      assert.equal(res.status, 'BLOCKED', JSON.stringify(override));
      assert.ok(res.violations.some((v) => v.code === 'RESOURCE_OUT_OF_BOUNDS'));
    }
    assert.equal(buildMicroVmScanJobSpec(null).status, 'NOT CHECKED');
  });

  it('blocks platform secrets, DB URLs, admin credentials, and SSH/PEM keys from guest env without leaking values', () => {
    for (const key of ['DATABASE_URL', 'ADMIN_PASSWORD', 'SSH_PRIVATE_KEY', 'SESSION_SECRET', 'AWS_ACCESS_KEY_ID']) {
      const res = buildMicroVmScanJobSpec({ ...BASE_SPEC, env: { [key]: 'dummy-value' } });
      assert.equal(res.status, 'BLOCKED', key);
      assert.ok(res.violations.some((v) => v.code === 'HOST_SECRET_IN_GUEST_ENV'));
    }
    const pemHeader = ['-----BEGIN', 'PRIVATE', 'KEY-----'].join(' ');
    const smuggledValues = [
      'postgres://app:hunter22@db.internal:5432/prod',
      `${pemHeader}\nMIIEvQIBADANBgkqhkiG9w0BAQE`,
      `ssh-ed25519 ${'A'.repeat(40)} ops@box`,
      ['ghp_', 'a'.repeat(24)].join(''),
    ];
    for (const secretVal of smuggledValues) {
      const res = buildMicroVmScanJobSpec({ ...BASE_SPEC, env: { SCAN_OPT: secretVal } });
      assert.equal(res.status, 'BLOCKED');
      assert.ok(res.violations.some((v) => v.code === 'HOST_SECRET_VALUE_IN_GUEST_ENV'));
      assert.ok(!JSON.stringify(res.violations).includes(secretVal), 'violation must not echo secret value');
    }
    assert.ok(TIER_PROFILES.large.vcpu === 4 && TIER_PROFILES.large.timeoutMs === 600000);
  });
});

describe('verifyMicroVmDispatchResult — control pairs and fail-closed verification', () => {
  it('passes cleanly for verified Firecracker microVM dispatch with object or JSON string payload', () => {
    const objRes = verifyMicroVmDispatchResult(makeDispatch());
    assert.equal(objRes.ok, true);
    assert.equal(objRes.status, 'PASSED');
    assert.deepEqual(objRes.violations, []);
    assert.equal(objRes.payload.gateStatus, 'PASSED');
    assert.match(objRes.verifiedDigestSha256, /^[0-9a-f]{64}$/);

    const rawJson = JSON.stringify({ gateStatus: 'PASSED', checks: 12 });
    const strRes = verifyMicroVmDispatchResult(makeDispatch({
      resultPayload: rawJson, outputDigestSha256: computePayloadDigest(rawJson),
    }));
    assert.equal(strRes.ok, true);
    assert.equal(strRes.status, 'PASSED');
    assert.equal(strRes.payload.checks, 12);
  });

  it('blocks any silent isolation downgrade even when exitCode is 0 and payload is valid', () => {
    for (const badBackend of ['shared-container', 'docker', 'in-process', '', null, undefined]) {
      const res = verifyMicroVmDispatchResult(makeDispatch({ backendUsed: badBackend }));
      assert.equal(res.ok, false);
      assert.equal(res.status, 'BLOCKED');
      assert.match(res.reason, /Silent isolation downgrade detected/);
      assert.equal(res.violations[0].code, 'SILENT_ISOLATION_DOWNGRADE');
    }
  });

  it('returns NOT CHECKED with exact reason on OOM, timeout, non-zero exit, or missing/corrupt payload', () => {
    const oom = verifyMicroVmDispatchResult(makeDispatch({ killedByOom: true }));
    assert.equal(oom.status, 'NOT CHECKED');
    assert.ok(oom.violations.some((v) => v.code === 'MICROVM_OOM_KILLED'));

    const timeout = verifyMicroVmDispatchResult(makeDispatch({ timedOut: true }));
    assert.equal(timeout.status, 'NOT CHECKED');
    assert.ok(timeout.violations.some((v) => v.code === 'MICROVM_TIMED_OUT'));

    const badExit = verifyMicroVmDispatchResult(makeDispatch({ exitCode: 137 }));
    assert.equal(badExit.status, 'NOT CHECKED');
    assert.ok(badExit.violations.some((v) => v.code === 'MICROVM_NONZERO_EXIT'));

    for (const badPayload of [null, undefined, '', '{corrupt-json', {}, []]) {
      const res = verifyMicroVmDispatchResult(makeDispatch({ resultPayload: badPayload, outputDigestSha256: VALID_SHA }));
      assert.equal(res.ok, false);
      assert.equal(res.status, 'NOT CHECKED');
      assert.ok(res.reason.length > 0);
    }
    const tampered = verifyMicroVmDispatchResult(makeDispatch({ outputDigestSha256: 'b'.repeat(64) }));
    assert.equal(tampered.status, 'NOT CHECKED');
    assert.ok(tampered.violations.some((v) => v.code === 'OUTPUT_DIGEST_MISMATCH'));
    assert.equal(verifyMicroVmDispatchResult(null).status, 'NOT CHECKED');
  });
});
