'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  EMPTY_SHA256,
  hashPayload,
  isCacheableResult,
  buildSnapshotCacheKey,
  buildResultCacheKey,
  verifyCachedEntryIntegrity,
  planCacheEviction,
} = require('../src/core/content-addressed-cache');

const H1 = 'a'.repeat(64);
const H2 = 'b'.repeat(64);
const H3 = 'c'.repeat(64);
const H4 = 'd'.repeat(64);
const H5 = 'e'.repeat(64);
const NOW = 1_700_000_000_000;
const TTL = 3_600_000;

function makeValidEntry(overrides = {}) {
  const snap = buildSnapshotCacheKey({ tenantId: 'tenant-alpha', repoDigestSha256: H1, treeHashSha256: H2, excludeRulesHash: H3 });
  const res = buildResultCacheKey({
    tenantId: 'tenant-alpha', snapshotKey: snap.key, engineVersion: '2.4.0',
    rulesetSha256: H4, suite: 'quick', configSha256: H5,
  });
  const payload = overrides.payload !== undefined ? overrides.payload : { findings: [], unparsedFiles: 0, verdict: 'PASSED' };
  const entry = {
    key: res.key,
    tenantId: 'tenant-alpha',
    tenantHash: res.tenantHash,
    engineVersion: '2.4.0',
    createdAtMs: NOW - 60_000,
    verdict: 'PASSED',
    partial: false,
    unparsedFiles: 0,
    payload,
    payloadSha256: hashPayload(payload),
    ...overrides,
  };
  return { snap, res, entry };
}

describe('GT-S.25 content-addressed snapshot and result cache contract', () => {
  it('derives deterministic tenant-scoped snapshot and result keys and normalizes hex case', () => {
    const s1 = buildSnapshotCacheKey({ tenantId: 'tenant-alpha', repoDigestSha256: H1, treeHashSha256: H2, excludeRulesHash: H3 });
    const s2 = buildSnapshotCacheKey({ tenantId: 'tenant-alpha', repoDigestSha256: H1.toUpperCase(), treeHashSha256: H2, excludeRulesHash: H3 });
    assert.strictEqual(s1.ok, true);
    assert.strictEqual(s1.status, 'PASSED');
    assert.strictEqual(s1.key, s2.key);
    assert.match(s1.key, /^cas\/v1\/snapshots\/[0-9a-f]{64}\/[0-9a-f]{64}$/);

    const defaultExcl = buildSnapshotCacheKey({ tenantId: 'tenant-alpha', repoDigestSha256: H1, treeHashSha256: H2 });
    const explicitEmpty = buildSnapshotCacheKey({ tenantId: 'tenant-alpha', repoDigestSha256: H1, treeHashSha256: H2, excludeRulesHash: EMPTY_SHA256 });
    assert.strictEqual(defaultExcl.key, explicitEmpty.key);

    const r1 = buildResultCacheKey({ tenantId: 'tenant-alpha', snapshotKey: s1.key, engineVersion: '2.4.0', rulesetSha256: H4, suite: 'quick', configSha256: H5 });
    const r2 = buildResultCacheKey({ tenantId: 'tenant-alpha', snapshotKey: s1.key, engineVersion: '2.4.0', rulesetSha256: H4, suite: 'quick', configSha256: H5 });
    assert.strictEqual(r1.ok, true);
    assert.strictEqual(r1.key, r2.key);
    assert.match(r1.key, /^cas\/v1\/results\/[0-9a-f]{64}\/[0-9a-f]{64}$/);
  });

  it('automatically invalidates result keys on engineVersion, rulesetSha256, suite, configSha256, or tenantId change', () => {
    const baseSnap = buildSnapshotCacheKey({ tenantId: 'tenant-alpha', repoDigestSha256: H1, treeHashSha256: H2, excludeRulesHash: H3 });
    const otherSnap = buildSnapshotCacheKey({ tenantId: 'tenant-beta', repoDigestSha256: H1, treeHashSha256: H2, excludeRulesHash: H3 });
    assert.notStrictEqual(baseSnap.key, otherSnap.key);

    const base = buildResultCacheKey({ tenantId: 'tenant-alpha', snapshotKey: baseSnap.key, engineVersion: '2.4.0', rulesetSha256: H4, suite: 'quick', configSha256: H5 });
    const diffEngine = buildResultCacheKey({ tenantId: 'tenant-alpha', snapshotKey: baseSnap.key, engineVersion: '2.4.1', rulesetSha256: H4, suite: 'quick', configSha256: H5 });
    const diffRules = buildResultCacheKey({ tenantId: 'tenant-alpha', snapshotKey: baseSnap.key, engineVersion: '2.4.0', rulesetSha256: H1, suite: 'quick', configSha256: H5 });
    const diffSuite = buildResultCacheKey({ tenantId: 'tenant-alpha', snapshotKey: baseSnap.key, engineVersion: '2.4.0', rulesetSha256: H4, suite: 'full', configSha256: H5 });
    const diffConfig = buildResultCacheKey({ tenantId: 'tenant-alpha', snapshotKey: baseSnap.key, engineVersion: '2.4.0', rulesetSha256: H4, suite: 'quick', configSha256: H2 });
    const diffTenant = buildResultCacheKey({ tenantId: 'tenant-beta', snapshotKey: otherSnap.key, engineVersion: '2.4.0', rulesetSha256: H4, suite: 'quick', configSha256: H5 });

    const keys = new Set([base.key, diffEngine.key, diffRules.key, diffSuite.key, diffConfig.key, diffTenant.key]);
    assert.strictEqual(keys.size, 6);
  });

  it('rejects missing/traversal tenantId, invalid digests, and cross-tenant snapshotKey binding', () => {
    assert.strictEqual(buildSnapshotCacheKey({ tenantId: '', repoDigestSha256: H1, treeHashSha256: H2 }).status, 'BLOCKED');
    assert.strictEqual(buildSnapshotCacheKey({ tenantId: '../tenant-beta', repoDigestSha256: H1, treeHashSha256: H2 }).code, 'INVALID_TENANT_ID');
    assert.strictEqual(buildSnapshotCacheKey({ tenantId: 'a/b', repoDigestSha256: H1, treeHashSha256: H2 }).status, 'BLOCKED');
    assert.strictEqual(buildSnapshotCacheKey({ tenantId: 'tenant-alpha', repoDigestSha256: 'deadbeef', treeHashSha256: H2 }).status, 'NOT CHECKED');
    assert.strictEqual(buildSnapshotCacheKey({ tenantId: 'tenant-alpha', repoDigestSha256: H1, treeHashSha256: H2, excludeRulesHash: 'bad' }).code, 'INVALID_DIGEST');

    const alphaSnap = buildSnapshotCacheKey({ tenantId: 'tenant-alpha', repoDigestSha256: H1, treeHashSha256: H2 });
    const crossBind = buildResultCacheKey({
      tenantId: 'tenant-beta', snapshotKey: alphaSnap.key, engineVersion: '2.4.0', rulesetSha256: H4, suite: 'quick', configSha256: H5,
    });
    assert.strictEqual(crossBind.ok, false);
    assert.strictEqual(crossBind.status, 'BLOCKED');
    assert.strictEqual(crossBind.code, 'CROSS_TENANT_CACHE_VIOLATION');
  });

  it('negative control: accepts intact, fresh, same-tenant cached result and snapshot entries as PASSED', () => {
    const { res, snap, entry } = makeValidEntry();
    const check = verifyCachedEntryIntegrity(entry, {
      expectedKey: res.key, expectedTenantId: 'tenant-alpha', nowMs: NOW, maxTtlMs: TTL, expectedEngineVersion: '2.4.0',
    });
    assert.strictEqual(check.ok, true);
    assert.strictEqual(check.status, 'PASSED');
    assert.strictEqual(check.verdict, 'PASSED');

    const snapBuf = Buffer.from('snapshot-tar-bytes', 'utf8');
    const snapCheck = verifyCachedEntryIntegrity({
      key: snap.key, tenantId: 'tenant-alpha', createdAtMs: NOW - 1000, payload: snapBuf, payloadSha256: hashPayload(snapBuf),
    }, { expectedKey: snap.key, expectedTenantId: 'tenant-alpha', nowMs: NOW, maxTtlMs: TTL });
    assert.strictEqual(snapCheck.ok, true);
    assert.strictEqual(snapCheck.status, 'PASSED');
  });

  it('blocks cross-tenant cache reuse and missing ownership with CROSS_TENANT_CACHE_VIOLATION', () => {
    const { res, entry } = makeValidEntry();
    const wrongCaller = verifyCachedEntryIntegrity(entry, {
      expectedKey: res.key, expectedTenantId: 'tenant-beta', nowMs: NOW, maxTtlMs: TTL, expectedEngineVersion: '2.4.0',
    });
    assert.strictEqual(wrongCaller.ok, false);
    assert.strictEqual(wrongCaller.status, 'BLOCKED');
    assert.strictEqual(wrongCaller.code, 'CROSS_TENANT_CACHE_VIOLATION');

    const forgedOwner = verifyCachedEntryIntegrity({ ...entry, tenantId: 'tenant-beta' }, {
      expectedKey: res.key, expectedTenantId: 'tenant-alpha', nowMs: NOW, maxTtlMs: TTL,
    });
    assert.strictEqual(forgedOwner.status, 'BLOCKED');
    assert.strictEqual(forgedOwner.code, 'CROSS_TENANT_CACHE_VIOLATION');

    const noOwner = { ...entry };
    delete noOwner.tenantId;
    delete noOwner.tenantHash;
    assert.strictEqual(verifyCachedEntryIntegrity(noOwner, { expectedKey: res.key, expectedTenantId: 'tenant-alpha', nowMs: NOW, maxTtlMs: TTL }).code, 'CROSS_TENANT_CACHE_VIOLATION');
  });

  it('blocks corrupted payload or tampered digest with PAYLOAD_DIGEST_MISMATCH', () => {
    const { res, entry } = makeValidEntry();
    const tamperedPayload = { ...entry, payload: { findings: [{ id: 'injected' }], unparsedFiles: 0, verdict: 'PASSED' } };
    const r1 = verifyCachedEntryIntegrity(tamperedPayload, {
      expectedKey: res.key, expectedTenantId: 'tenant-alpha', nowMs: NOW, maxTtlMs: TTL, expectedEngineVersion: '2.4.0',
    });
    assert.strictEqual(r1.ok, false);
    assert.strictEqual(r1.status, 'BLOCKED');
    assert.strictEqual(r1.code, 'PAYLOAD_DIGEST_MISMATCH');

    const badDigest = verifyCachedEntryIntegrity({ ...entry, payloadSha256: '0'.repeat(64) }, {
      expectedKey: res.key, expectedTenantId: 'tenant-alpha', nowMs: NOW, maxTtlMs: TTL,
    });
    assert.strictEqual(badDigest.status, 'BLOCKED');
    assert.strictEqual(badDigest.code, 'PAYLOAD_DIGEST_MISMATCH');
  });

  it('returns NOT CHECKED for expired TTL, stale engineVersion, and partial/NOT CHECKED verdicts', () => {
    const { res, entry } = makeValidEntry();
    const expired = verifyCachedEntryIntegrity(entry, {
      expectedKey: res.key, expectedTenantId: 'tenant-alpha', nowMs: entry.createdAtMs + TTL, maxTtlMs: TTL, expectedEngineVersion: '2.4.0',
    });
    assert.strictEqual(expired.status, 'NOT CHECKED');
    assert.strictEqual(expired.code, 'CACHE_EXPIRED');

    const staleEngine = verifyCachedEntryIntegrity(entry, {
      expectedKey: res.key, expectedTenantId: 'tenant-alpha', nowMs: NOW, maxTtlMs: TTL, expectedEngineVersion: '2.5.0',
    });
    assert.strictEqual(staleEngine.status, 'NOT CHECKED');
    assert.strictEqual(staleEngine.code, 'ENGINE_VERSION_MISMATCH');

    for (const badPatch of [{ verdict: 'NOT CHECKED' }, { partial: true }, { unparsedFiles: 2 }, { unparsedFiles: ['a.py'] }]) {
      const { res: r, entry: bad } = makeValidEntry(badPatch);
      const checked = verifyCachedEntryIntegrity(bad, { expectedKey: r.key, expectedTenantId: 'tenant-alpha', nowMs: NOW, maxTtlMs: TTL });
      assert.strictEqual(checked.ok, false);
      assert.strictEqual(checked.status, 'NOT CHECKED');
      assert.strictEqual(checked.code, 'PARTIAL_OR_UNCHECKED_VERDICT');
      assert.strictEqual(isCacheableResult(bad).ok, false);
    }
    assert.strictEqual(isCacheableResult({ verdict: 'PASSED', partial: false, unparsedFiles: 0 }).ok, true);
  });

  it('plans deterministic TTL and LRU byte-budget evictions', () => {
    const entries = [
      { key: 'k-expired', sizeBytes: 400, createdAtMs: NOW - TTL - 1, lastAccessedAtMs: NOW - 10 },
      { key: 'k-lru', sizeBytes: 300, createdAtMs: NOW - 500, lastAccessedAtMs: NOW - 400 },
      { key: 'k-mid', sizeBytes: 300, createdAtMs: NOW - 400, lastAccessedAtMs: NOW - 200 },
      { key: 'k-hot', sizeBytes: 250, createdAtMs: NOW - 600, lastAccessedAtMs: NOW - 50 },
    ];
    const plan = planCacheEviction(entries, { nowMs: NOW, maxBytes: 600, maxTtlMs: TTL });
    assert.deepStrictEqual(plan.keep.map((e) => e.key), ['k-mid', 'k-hot']);
    assert.deepStrictEqual(plan.evict.map((e) => [e.key, e.reason]), [
      ['k-expired', 'TTL_EXPIRED'],
      ['k-lru', 'SIZE_BUDGET'],
    ]);
    assert.strictEqual(plan.reclaimedBytes, 700);
    assert.strictEqual(plan.totalKeptBytes, 550);
  });
});
