'use strict';

const { describe, it } = require('node:test');
const assert = require('assert').strict;
const crypto = require('crypto');

const {
  ALLOWED_ARTIFACT_KINDS,
  parseArtifactKey,
  buildContentAddressedArtifactKey,
  verifyArtifactIntegrity,
  planArtifactRetentionLifecycle,
} = require('../src/core/object-storage-artifacts');

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

describe('GT-4.5 buildContentAddressedArtifactKey (control pairs)', () => {
  it('builds deterministic content-addressed keys for valid tenants, kinds, and payloads', () => {
    const payload = JSON.stringify({ gate: 'PASSED', findings: [], note: 'café' });
    const expectedHash = sha256(Buffer.from(payload, 'utf8'));
    const built = buildContentAddressedArtifactKey({ tenantId: 'acme_prod-01', kind: 'scan-report', content: payload });
    assert.equal(built.ok, true);
    assert.equal(built.sha256, expectedHash);
    assert.equal(built.bytes, Buffer.byteLength(payload, 'utf8'));
    assert.equal(built.key, `tenants/acme_prod-01/scan-report/${expectedHash.slice(0, 2)}/${expectedHash}.json`);
    assert.deepEqual(parseArtifactKey(built.key), {
      tenantId: 'acme_prod-01', kind: 'scan-report', shard: expectedHash.slice(0, 2), sha256: expectedHash, extension: 'json',
    });

    const rawBuf = Buffer.from([0xde, 0xad, 0xbe, 0xef]);
    for (const kind of ALLOWED_ARTIFACT_KINDS) {
      const res = buildContentAddressedArtifactKey({ tenantId: 'tenant-1', kind, content: rawBuf, extension: 'tar.gz' });
      assert.equal(res.ok, true, kind);
      assert.equal(res.bytes, 4);
      assert.ok(res.key.endsWith(`/${sha256(rawBuf)}.tar.gz`));
    }
  });

  it('rejects tenant path traversal, slash injection, unknown kinds, bad extensions, and missing content', () => {
    const badTenants = ['../victim', 'acme/../victim', 'acme/sub', 'acme\\sub', 'acme\0x', '', '-bad', null];
    for (const tenantId of badTenants) {
      const res = buildContentAddressedArtifactKey({ tenantId, kind: 'sbom', content: '{}' });
      assert.equal(res.ok, false, `tenant ${String(tenantId)} must be rejected`);
      assert.equal(res.reason, 'invalid_tenant_id');
      assert.equal(res.key, null);
    }

    assert.equal(buildContentAddressedArtifactKey({ tenantId: 'acme', kind: 'arbitrary', content: '{}' }).reason, 'invalid_artifact_kind');
    assert.equal(buildContentAddressedArtifactKey({ tenantId: 'acme', kind: 'sbom', content: '{}', extension: '../sh' }).reason, 'invalid_extension');
    assert.equal(buildContentAddressedArtifactKey({ tenantId: 'acme', kind: 'sbom', content: null }).reason, 'missing_content');
    assert.equal(buildContentAddressedArtifactKey({ tenantId: 'acme', kind: 'sbom', content: 42 }).reason, 'invalid_content_type');
  });
});

describe('GT-4.5 verifyArtifactIntegrity (three-state control pairs)', () => {
  const payload = Buffer.from('{"suite":"full","status":"PASSED"}', 'utf8');
  const built = buildContentAddressedArtifactKey({
    tenantId: 'tenant-alpha',
    kind: 'evidence-pack',
    content: payload,
  });

  it('PASSED: verifies matching tenant prefix, content SHA-256, and key digest', () => {
    const out = verifyArtifactIntegrity({
      key: built.key, expectedSha256: built.sha256.toUpperCase(), content: payload, expectedTenantId: 'tenant-alpha',
    });
    assert.deepEqual(out, { status: 'PASSED', sha256: built.sha256, bytes: payload.byteLength, reason: 'verified' });
  });

  it('BLOCKED: blocks cross-tenant key substitution, tampered/truncated content, and malformed keys', () => {
    const crossTenant = verifyArtifactIntegrity({ key: built.key, expectedSha256: built.sha256, content: payload, expectedTenantId: 'tenant-beta' });
    assert.deepEqual([crossTenant.status, crossTenant.reason], ['BLOCKED', 'cross_tenant_key_substitution']);

    const tampered = verifyArtifactIntegrity({ key: built.key, expectedSha256: built.sha256, content: Buffer.from('{"suite":"full","status":"TAMPER"}', 'utf8'), expectedTenantId: 'tenant-alpha' });
    assert.deepEqual([tampered.status, tampered.reason], ['BLOCKED', 'digest_mismatch']);

    const truncated = verifyArtifactIntegrity({ key: built.key, expectedSha256: built.sha256, content: '', expectedTenantId: 'tenant-alpha' });
    assert.deepEqual([truncated.status, truncated.reason], ['BLOCKED', 'digest_mismatch']);

    const otherPayload = Buffer.from('{"other":true}', 'utf8');
    const swappedDigest = verifyArtifactIntegrity({ key: built.key, expectedSha256: sha256(otherPayload), content: otherPayload, expectedTenantId: 'tenant-alpha' });
    assert.deepEqual([swappedDigest.status, swappedDigest.reason], ['BLOCKED', 'key_digest_mismatch']);

    const traversal = verifyArtifactIntegrity({
      key: `tenants/tenant-alpha/../tenant-beta/evidence-pack/${built.sha256.slice(0, 2)}/${built.sha256}.json`,
      expectedSha256: built.sha256, content: payload, expectedTenantId: 'tenant-alpha',
    });
    assert.deepEqual([traversal.status, traversal.reason], ['BLOCKED', 'invalid_artifact_key']);
    const wrongShard = built.sha256.slice(0, 2) === '00' ? 'ff' : '00';
    const badShardKey = built.key.replace(`/${built.sha256.slice(0, 2)}/`, `/${wrongShard}/`);
    assert.equal(verifyArtifactIntegrity({ key: badShardKey, expectedSha256: built.sha256, content: payload, expectedTenantId: 'tenant-alpha' }).status, 'BLOCKED');
  });

  it('NOT CHECKED: returns honest NOT CHECKED when content, expected digest, tenant, or key is missing/invalid', () => {
    assert.equal(verifyArtifactIntegrity({
      key: built.key, expectedSha256: built.sha256, content: undefined, expectedTenantId: 'tenant-alpha',
    }).status, 'NOT CHECKED');
    assert.equal(verifyArtifactIntegrity({
      key: built.key, expectedSha256: 'not-a-sha256', content: payload, expectedTenantId: 'tenant-alpha',
    }).status, 'NOT CHECKED');
    assert.equal(verifyArtifactIntegrity({
      key: built.key, expectedSha256: built.sha256, content: payload, expectedTenantId: '',
    }).status, 'NOT CHECKED');
    assert.equal(verifyArtifactIntegrity({
      key: '', expectedSha256: built.sha256, content: payload, expectedTenantId: 'tenant-alpha',
    }).status, 'NOT CHECKED');
  });
});

describe('GT-4.5 planArtifactRetentionLifecycle (control pairs)', () => {
  const now = '2026-12-01T00:00:00.000Z';
  const policy = { 'scan-report': 30, sbom: 90, 'evidence-pack': 365, snapshot: 7 };
  const makeKey = (kind, seed) => buildContentAddressedArtifactKey({ tenantId: 'acme', kind, content: seed }).key;

  it('PASSED: deletes oldest expired items up to maxDeleteBatch, retains fresh items, and honours legalHold', () => {
    const objects = [
      { key: makeKey('snapshot', 'old-2'), kind: 'snapshot', createdAt: '2026-11-10T00:00:00Z' },
      { key: makeKey('snapshot', 'old-1'), kind: 'snapshot', createdAt: '2026-11-01T00:00:00Z' },
      { key: makeKey('scan-report', 'old-3'), kind: 'scan-report', createdAt: '2026-10-01T00:00:00Z' },
      { key: makeKey('scan-report', 'fresh'), kind: 'scan-report', createdAt: '2026-11-25T00:00:00Z' },
      { key: makeKey('sbom', 'held'), kind: 'sbom', createdAt: '2025-01-01T00:00:00Z', legalHold: true },
    ];
    const plan = planArtifactRetentionLifecycle({ objects, retentionDaysByKind: policy, now, maxDeleteBatch: 2 });
    assert.equal(plan.status, 'PASSED');
    assert.equal(plan.skippedInvalid.length, 0);
    assert.deepEqual(plan.toDelete.map((x) => x.key), [objects[2].key, objects[1].key]);
    assert.deepEqual(plan.heldByLegalHold.map((x) => x.key), [objects[4].key]);
    assert.equal(plan.retained.some((x) => x.key === objects[3].key && x.reason === 'within_retention'), true);
    assert.equal(plan.retained.some((x) => x.key === objects[0].key && x.reason === 'deferred_by_batch_limit'), true);
  });

  it('NOT CHECKED: refuses deletion on missing timestamps, corrupted legalHold, or malformed inventory/policy', () => {
    const badObjects = [
      { key: makeKey('snapshot', 'no-ts'), kind: 'snapshot' },
      { key: makeKey('snapshot', 'bad-ts'), kind: 'snapshot', createdAt: 'not-a-timestamp' },
      { key: makeKey('snapshot', 'bad-hold'), kind: 'snapshot', createdAt: '2020-01-01T00:00:00Z', legalHold: 'yes' },
    ];
    const partial = planArtifactRetentionLifecycle({ objects: badObjects, retentionDaysByKind: policy, now });
    assert.equal(partial.status, 'NOT CHECKED');
    assert.equal(partial.toDelete.length, 0);
    assert.equal(partial.skippedInvalid.length, 3);

    assert.equal(planArtifactRetentionLifecycle({ objects: null, retentionDaysByKind: policy, now }).status, 'NOT CHECKED');
    assert.equal(planArtifactRetentionLifecycle({ objects: [], retentionDaysByKind: { snapshot: 0 }, now }).status, 'NOT CHECKED');
    assert.equal(planArtifactRetentionLifecycle({ objects: [], retentionDaysByKind: policy, now: 'invalid' }).status, 'NOT CHECKED');
    assert.equal(planArtifactRetentionLifecycle({ objects: [], retentionDaysByKind: policy, now, maxDeleteBatch: 0 }).status, 'NOT CHECKED');
  });
});
