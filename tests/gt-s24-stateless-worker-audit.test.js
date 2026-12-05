'use strict';

const { describe, it } = require('node:test');
const assert = require('assert/strict');

const {
  DEFAULT_ALLOWED_TMP_ROOT,
  DEFAULT_MAX_RESULT_BYTES,
  ALL_ENVELOPE_CONTROLS,
  auditStatelessWorkerEnvelope,
  verifyEphemeralWorkerResultHandoff,
} = require('../src/core/stateless-worker-audit');

function cleanEnvelope(overrides = {}) {
  return {
    workerEnv: {
      NODE_ENV: 'production',
      PATH: '/usr/bin:/bin',
      TMPDIR: '/tmp',
      GATETEST_JOB_ID: 'job-2026-001',
      GATETEST_NO_TELEMETRY: '1',
    },
    mounts: [
      { type: 'tmpfs', source: 'tmpfs', target: '/tmp', readOnly: false },
      { type: 'snapshot', source: '/snapshots/repo-001', target: '/workspace', readOnly: true },
    ],
    networkEgress: 'none',
    persistentStatePaths: ['/tmp/job-2026-001/work', '/tmp/job-2026-001/cache'],
    allowedTmpRoot: DEFAULT_ALLOWED_TMP_ROOT,
    ...overrides,
  };
}

function cleanHandoff(overrides = {}) {
  return {
    jobId: 'job-2026-001',
    signedUploadUrl: 'https://objects.example.com/results/job-2026-001.json?X-Amz-Signature=deadbeef&X-Amz-Expires=300',
    resultBytes: 4096,
    maxResultBytes: DEFAULT_MAX_RESULT_BYTES,
    containsLocalFileRefs: false,
    ...overrides,
  };
}

describe('GT-S.24 auditStatelessWorkerEnvelope (ADR-010 Stage 4)', () => {
  it('control: clean stateless worker envelope passes with all 4 controls checked', () => {
    for (const networkEgress of ['none', 'broker-signed-only']) {
      const res = auditStatelessWorkerEnvelope(cleanEnvelope({ networkEgress }));
      assert.equal(res.status, 'PASSED');
      assert.deepEqual(res.violations, []);
      assert.deepEqual(res.checkedControls, [...ALL_ENVELOPE_CONTROLS]);
    }
  });

  it('blocks platform secrets and runtime-injection keys in workerEnv without leaking values', () => {
    const sentinel = 'super-sensitive-value-9911';
    const forbiddenKeys = [
      'DATABASE_URL', 'SESSION_SECRET', 'GITHUB_TOKEN', 'DB_PASSWORD',
      'APP_PRIVATE_KEY', 'PROVIDER_API_KEY', 'AWS_ACCESS_KEY_ID', 'SSH_AUTH_SOCK', 'NODE_OPTIONS',
    ];
    for (const key of forbiddenKeys) {
      const res = auditStatelessWorkerEnvelope(cleanEnvelope({
        workerEnv: { NODE_ENV: 'production', [key]: sentinel },
      }));
      assert.equal(res.status, 'BLOCKED', `expected BLOCKED for ${key}`);
      assert.ok(res.violations.some((v) => v.control === 'worker-env-secrets' && v.code === 'forbidden-env-key'));
      assert.ok(!JSON.stringify(res).includes(sentinel), `must never leak env value for ${key}`);
    }
  });

  it('blocks sensitive host mounts even when read-only and blocks writable non-tmpfs mounts', () => {
    const badMounts = [
      { type: 'snapshot', source: '/var/lib/postgresql/16/main', target: '/pg', readOnly: true },
      { type: 'snapshot', source: '/etc/ssl/private', target: '/certs', readOnly: true },
      { type: 'snapshot', source: '~/.ssh', target: '/keys', readOnly: true },
      { type: 'snapshot', source: '/home/ubuntu', target: '/u', readOnly: true },
      { type: 'snapshot', source: '/snapshots/repo-001', target: '/workspace', readOnly: false },
      { type: 'volume', source: 'shared-cache', target: '/cache', readOnly: true },
      { type: 'tmpfs', source: '/etc', target: '/tmp', readOnly: false },
    ];
    for (const mount of badMounts) {
      const res = auditStatelessWorkerEnvelope(cleanEnvelope({ mounts: [mount] }));
      assert.equal(res.status, 'BLOCKED', `expected BLOCKED for mount ${JSON.stringify(mount)}`);
      assert.ok(res.violations.some((v) => v.control === 'ephemeral-mounts'));
    }
  });

  it('blocks persistent state paths outside allowedTmpRoot including prefix collisions and traversal', () => {
    for (const badPath of ['/var/lib/gatetest/state', '/tmp-evil/work', '/tmp/../etc/state', './local', '~/.cache']) {
      const res = auditStatelessWorkerEnvelope(cleanEnvelope({ persistentStatePaths: [badPath] }));
      assert.equal(res.status, 'BLOCKED', `expected BLOCKED for ${badPath}`);
      assert.ok(res.violations.some((v) => v.code === 'persistent-state-outside-tmp'));
    }
    const customOk = auditStatelessWorkerEnvelope(cleanEnvelope({
      allowedTmpRoot: '/ephemeral',
      persistentStatePaths: ['/ephemeral/job-1/out'],
    }));
    assert.equal(customOk.status, 'PASSED');
    const rootTmp = auditStatelessWorkerEnvelope(cleanEnvelope({ allowedTmpRoot: '/' }));
    assert.equal(rootTmp.status, 'BLOCKED');
  });

  it('blocks unrestricted network egress modes', () => {
    for (const networkEgress of ['unrestricted', 'public', 'direct', 'vpc']) {
      const res = auditStatelessWorkerEnvelope(cleanEnvelope({ networkEgress }));
      assert.equal(res.status, 'BLOCKED', `expected BLOCKED for egress=${networkEgress}`);
      assert.ok(res.violations.some((v) => v.code === 'unrestricted-egress'));
    }
  });

  it('returns NOT CHECKED when envelope or controls are missing and never fakes PASSED', () => {
    assert.equal(auditStatelessWorkerEnvelope(null).status, 'NOT CHECKED');
    const partial = auditStatelessWorkerEnvelope(cleanEnvelope({ workerEnv: undefined }));
    assert.equal(partial.status, 'NOT CHECKED');
    assert.ok(!partial.checkedControls.includes('worker-env-secrets'));
    const blockedWins = auditStatelessWorkerEnvelope(cleanEnvelope({
      workerEnv: undefined,
      networkEgress: 'unrestricted',
    }));
    assert.equal(blockedWins.status, 'BLOCKED');
  });
});

describe('GT-S.24 verifyEphemeralWorkerResultHandoff (ADR-010 Stage 4)', () => {
  it('control: passes for valid HTTPS time-limited signed URLs and stdout envelope mode', () => {
    const cases = [
      cleanHandoff(),
      cleanHandoff({
        signedUploadUrl: 'https://storage.googleapis.com/bucket/job-1.json?X-Goog-Signature=abcd&X-Goog-Expires=600',
      }),
      cleanHandoff({
        signedUploadUrl: 'https://acct.blob.core.windows.net/out/job-1.json?sig=abcd&se=2026-12-05T03:00:00Z',
      }),
      cleanHandoff({ signedUploadUrl: null }),
    ];
    for (const input of cases) {
      const res = verifyEphemeralWorkerResultHandoff(input);
      assert.equal(res.status, 'PASSED', JSON.stringify(res));
      assert.deepEqual(res.violations, []);
    }
  });

  it('blocks non-HTTPS, direct DB/file protocols, unsigned, unbounded TTL, credentials, and non-public hosts', () => {
    const badUrls = [
      ['http://objects.example.com/j.json?X-Amz-Signature=a&X-Amz-Expires=300', 'insecure-upload-protocol'],
      ['postgres://worker@db.internal/gatetest', 'forbidden-handoff-protocol'],
      ['file:///var/lib/gatetest/results/job-1.json', 'forbidden-handoff-protocol'],
      ['https://objects.example.com/j.json?X-Amz-Expires=300', 'unsigned-upload-url'],
      ['https://objects.example.com/j.json?X-Amz-Signature=deadbeef', 'unbounded-upload-url-expiry'],
      ['https://objects.example.com/j.json?X-Amz-Signature=deadbeef&X-Amz-Expires=86400', 'upload-url-ttl-out-of-bounds'],
      ['https://user:pass@objects.example.com/j.json?X-Amz-Signature=a&X-Amz-Expires=60', 'embedded-url-credentials'],
      ['https://169.254.169.254/latest?X-Amz-Signature=a&X-Amz-Expires=60', 'non-public-upload-host'],
      ['https://127.0.0.1/upload?X-Amz-Signature=a&X-Amz-Expires=60', 'non-public-upload-host'],
      ['not a url', 'invalid-upload-url'],
    ];
    for (const [signedUploadUrl, expectedCode] of badUrls) {
      const res = verifyEphemeralWorkerResultHandoff(cleanHandoff({ signedUploadUrl }));
      assert.equal(res.status, 'BLOCKED', `expected BLOCKED for ${signedUploadUrl}`);
      assert.ok(res.violations.some((v) => v.code === expectedCode), `missing ${expectedCode} in ${JSON.stringify(res.violations)}`);
    }
  });

  it('blocks oversized payloads, local file references, and unsafe jobIds', () => {
    const big = verifyEphemeralWorkerResultHandoff(cleanHandoff({ resultBytes: DEFAULT_MAX_RESULT_BYTES + 1 }));
    assert.equal(big.status, 'BLOCKED');
    assert.ok(big.violations.some((v) => v.code === 'result-size-exceeded'));

    const localRef = verifyEphemeralWorkerResultHandoff(cleanHandoff({ containsLocalFileRefs: true }));
    assert.equal(localRef.status, 'BLOCKED');
    assert.ok(localRef.violations.some((v) => v.code === 'local-file-refs-present'));

    const badJob = verifyEphemeralWorkerResultHandoff(cleanHandoff({ jobId: '../escape' }));
    assert.equal(badJob.status, 'BLOCKED');
    assert.ok(badJob.violations.some((v) => v.code === 'invalid-job-id'));
  });

  it('returns NOT CHECKED when required handoff verification inputs are absent', () => {
    assert.equal(verifyEphemeralWorkerResultHandoff(null).status, 'NOT CHECKED');
    assert.equal(verifyEphemeralWorkerResultHandoff(cleanHandoff({ resultBytes: undefined })).status, 'NOT CHECKED');
    assert.equal(verifyEphemeralWorkerResultHandoff(cleanHandoff({ containsLocalFileRefs: undefined })).status, 'NOT CHECKED');
    assert.equal(verifyEphemeralWorkerResultHandoff(cleanHandoff({ jobId: undefined })).status, 'NOT CHECKED');
  });
});
