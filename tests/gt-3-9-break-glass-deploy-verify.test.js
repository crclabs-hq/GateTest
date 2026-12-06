'use strict';

// Control-pair tests for [GT-3.9] offline break-glass deploy verification,
// last-known-good rollback selection, and atomic symlink-swap planning.

const { describe, it } = require('node:test');
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { verifyOfflineDeployBundle, selectLastKnownGoodRelease, buildBreakGlassSwitchPlan } = require('../src/core/break-glass-deploy-verify');

function makeSignedFixture(overrides = {}) {
  const dir = makeTempDir('gt-3-9-');
  const bundlePath = path.join(dir, 'release-2026-12-01.tar.gz');
  const manifestPath = path.join(dir, 'manifest.json');
  const bundleBytes = Buffer.from(overrides.bundleText || 'offline-release-tarball-payload-v1');
  fs.writeFileSync(bundlePath, bundleBytes);
  const sha256 = crypto.createHash('sha256').update(bundleBytes).digest('hex');
  const manifest = {
    commitSha: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
    builtAt: '2026-12-01T10:00:00Z',
    version: '1.4.2',
    nodeVersion: 'v22.11.0',
    sha256,
    ...(overrides.manifest || {}),
  };
  const manifestRaw = overrides.manifestRaw !== undefined ? overrides.manifestRaw : JSON.stringify(manifest, null, 2);
  fs.writeFileSync(manifestPath, manifestRaw);
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' });
  const signatureBase64 = crypto.sign(null, Buffer.from(manifestRaw), privateKey).toString('base64');
  return { dir, bundlePath, manifestPath, sha256, publicKeyPem, signatureBase64 };
}

describe('[GT-3.9] verifyOfflineDeployBundle', () => {
  it('NEGATIVE CONTROL: valid offline bundle with Ed25519 signature returns PASSED', () => {
    const f = makeSignedFixture();
    const res = verifyOfflineDeployBundle({
      bundlePath: f.bundlePath, manifestPath: f.manifestPath, expectedSha256: f.sha256.toUpperCase(),
      publicKeyPem: f.publicKeyPem, signatureBase64: f.signatureBase64,
    });
    assert.strictEqual(res.status, 'PASSED');
    assert.strictEqual(res.networkCallsRequired, 0);
    assert.strictEqual(res.signatureVerified, true);
    assert.strictEqual(res.sha256, f.sha256);
    assert.strictEqual(res.metadata.version, '1.4.2');
    assert.strictEqual(res.metadata.nodeVersion, 'v22.11.0');
  });

  it('NEGATIVE CONTROL: valid offline bundle without optional signature returns PASSED with signatureVerified false', () => {
    const f = makeSignedFixture();
    const res = verifyOfflineDeployBundle({ bundlePath: f.bundlePath, manifestPath: f.manifestPath, expectedSha256: f.sha256 });
    assert.strictEqual(res.status, 'PASSED');
    assert.strictEqual(res.signatureVerified, false);
  });

  it('POSITIVE CONTROL: tampered bundle or digest mismatch returns BLOCKED', () => {
    const f = makeSignedFixture();
    fs.writeFileSync(f.bundlePath, 'tampered-tarball-payload');
    const res = verifyOfflineDeployBundle({ bundlePath: f.bundlePath, manifestPath: f.manifestPath, expectedSha256: f.sha256 });
    assert.strictEqual(res.status, 'BLOCKED');
    assert.strictEqual(res.reason, 'sha256_mismatch');
  });

  it('POSITIVE CONTROL: tampered manifest or incomplete/invalid Ed25519 signature returns BLOCKED', () => {
    const f = makeSignedFixture();
    fs.appendFileSync(f.manifestPath, ' ');
    const tampered = verifyOfflineDeployBundle({
      bundlePath: f.bundlePath, manifestPath: f.manifestPath, expectedSha256: f.sha256,
      publicKeyPem: f.publicKeyPem, signatureBase64: f.signatureBase64,
    });
    assert.strictEqual(tampered.status, 'BLOCKED');
    assert.strictEqual(tampered.reason, 'invalid_signature');

    const incomplete = verifyOfflineDeployBundle({
      bundlePath: f.bundlePath, manifestPath: f.manifestPath, expectedSha256: f.sha256, publicKeyPem: f.publicKeyPem,
    });
    assert.strictEqual(incomplete.status, 'BLOCKED');
    assert.strictEqual(incomplete.reason, 'incomplete_signature_inputs');
  });

  it('POSITIVE CONTROL: invalid metadata, path traversal, and symlink targets return BLOCKED', () => {
    const badMeta = makeSignedFixture({ manifest: { commitSha: 'not-a-sha', nodeVersion: '' } });
    const metaRes = verifyOfflineDeployBundle({ bundlePath: badMeta.bundlePath, manifestPath: badMeta.manifestPath, expectedSha256: badMeta.sha256 });
    assert.strictEqual(metaRes.status, 'BLOCKED');
    assert.strictEqual(metaRes.reason, 'invalid_manifest_metadata');
    assert.deepStrictEqual(metaRes.invalidFields, ['commitSha', 'nodeVersion']);

    const f = makeSignedFixture();
    const linkPath = path.join(f.dir, 'bundle-link.tar.gz');
    fs.symlinkSync(f.bundlePath, linkPath);
    const linkRes = verifyOfflineDeployBundle({ bundlePath: linkPath, manifestPath: f.manifestPath, expectedSha256: f.sha256 });
    assert.strictEqual(linkRes.status, 'BLOCKED');
    assert.strictEqual(linkRes.reason, 'bundle_symlink_not_allowed');

    const escapeRes = verifyOfflineDeployBundle({ bundlePath: `${f.dir}/../escape.tar.gz`, manifestPath: f.manifestPath, expectedSha256: f.sha256 });
    assert.strictEqual(escapeRes.status, 'BLOCKED');
    assert.strictEqual(escapeRes.reason, 'bundle_unsafe_path');
  });

  it('THREE-STATE HONESTY: missing bundle, missing manifest, or missing expected digest returns NOT CHECKED', () => {
    const f = makeSignedFixture({ manifest: { sha256: undefined } });
    assert.strictEqual(verifyOfflineDeployBundle({ bundlePath: path.join(f.dir, 'missing.tar.gz'), manifestPath: f.manifestPath, expectedSha256: f.sha256 }).status, 'NOT CHECKED');
    assert.strictEqual(verifyOfflineDeployBundle({ bundlePath: f.bundlePath, manifestPath: path.join(f.dir, 'missing.json'), expectedSha256: f.sha256 }).status, 'NOT CHECKED');
    const noDigest = verifyOfflineDeployBundle({ bundlePath: f.bundlePath, manifestPath: f.manifestPath });
    assert.strictEqual(noDigest.status, 'NOT CHECKED');
    assert.strictEqual(noDigest.reason, 'missing_expected_sha256');
  });
});

describe('[GT-3.9] selectLastKnownGoodRelease', () => {
  const now = '2026-12-04T00:00:00Z';

  it('NEGATIVE CONTROL: picks the most recent verified healthy non-current release', () => {
    const releases = [
      { id: 'rel-current', builtAt: '2026-12-03T12:00:00Z', verified: true, healthPassed: true },
      { id: 'rel-unverified', builtAt: '2026-12-03T10:00:00Z', verified: false, healthPassed: true },
      { id: 'rel-unhealthy', builtAt: '2026-12-03T09:00:00Z', verified: true, healthPassed: false },
      { id: 'rel-older-good', builtAt: '2026-11-10T00:00:00Z', verified: true, healthPassed: true },
      { id: 'rel-lkg', builtAt: '2026-11-28T00:00:00Z', verified: true, healthPassed: true },
      { id: 'rel-expired', builtAt: '2026-01-01T00:00:00Z', verified: true, healthPassed: true },
    ];
    const res = selectLastKnownGoodRelease(releases, { currentReleaseId: 'rel-current', maxAgeDays: 90, now });
    assert.strictEqual(res.status, 'PASSED');
    assert.strictEqual(res.networkCallsRequired, 0);
    assert.strictEqual(res.release.id, 'rel-lkg');
    assert.strictEqual(res.rejected.find((r) => r.id === 'rel-expired').reason, 'expired');
  });

  it('POSITIVE CONTROL: refuses unverified, unhealthy, or expired releases with BLOCKED', () => {
    const releases = [
      { id: 'rel-current', builtAt: '2026-12-03T00:00:00Z', verified: true, healthPassed: true },
      { id: 'rel-unverified', builtAt: '2026-12-02T00:00:00Z', verified: false, healthPassed: true },
      { id: 'rel-expired', builtAt: '2025-05-01T00:00:00Z', verified: true, healthPassed: true },
    ];
    const res = selectLastKnownGoodRelease(releases, { currentReleaseId: 'rel-current', maxAgeDays: 90, now });
    assert.strictEqual(res.status, 'BLOCKED');
    assert.strictEqual(res.release, null);
    assert.strictEqual(res.reason, 'no_eligible_release');
  });

  it('THREE-STATE HONESTY: empty list or only-current release returns NOT CHECKED', () => {
    assert.strictEqual(selectLastKnownGoodRelease([], { currentReleaseId: 'rel-1', now }).status, 'NOT CHECKED');
    const onlyCurr = selectLastKnownGoodRelease([{ id: 'rel-1', builtAt: '2026-12-01T00:00:00Z', verified: true, healthPassed: true }], { currentReleaseId: 'rel-1', now });
    assert.strictEqual(onlyCurr.status, 'NOT CHECKED');
    assert.strictEqual(onlyCurr.reason, 'no_rollback_candidates');
  });
});

describe('[GT-3.9] buildBreakGlassSwitchPlan', () => {
  it('NEGATIVE CONTROL: emits atomic ln -sfn + mv -Tf plan inside releasesDir with zero network calls', () => {
    const root = makeTempDir('gt-3-9-plan-');
    const releasesDir = path.join(root, 'releases');
    const targetDir = path.join(releasesDir, 'rel-lkg');
    const currentSymlinkPath = path.join(root, 'current');
    fs.mkdirSync(targetDir, { recursive: true });

    const plan = buildBreakGlassSwitchPlan({ targetRelease: { id: 'rel-lkg' }, releasesDir, currentSymlinkPath });
    assert.strictEqual(plan.status, 'PASSED');
    assert.strictEqual(plan.networkCallsRequired, 0);
    assert.strictEqual(plan.steps.length, 2);
    assert.strictEqual(plan.steps[0].command, `ln -sfn ${targetDir} ${currentSymlinkPath}.next`);
    assert.strictEqual(plan.steps[1].command, `mv -Tf ${currentSymlinkPath}.next ${currentSymlinkPath}`);
    assert.strictEqual(path.dirname(plan.tmpSymlinkPath), path.dirname(currentSymlinkPath));
  });

  it('POSITIVE CONTROL: blocks path traversal, outside targets, and symlink escapes', () => {
    const root = makeTempDir('gt-3-9-escape-');
    const releasesDir = path.join(root, 'releases');
    const outsideDir = path.join(root, 'outside');
    const currentSymlinkPath = path.join(root, 'current');
    fs.mkdirSync(releasesDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.symlinkSync(outsideDir, path.join(releasesDir, 'sneaky-link'));

    assert.strictEqual(buildBreakGlassSwitchPlan({ targetRelease: '../outside', releasesDir, currentSymlinkPath }).status, 'BLOCKED');
    assert.strictEqual(buildBreakGlassSwitchPlan({ targetRelease: outsideDir, releasesDir, currentSymlinkPath }).status, 'BLOCKED');
    assert.strictEqual(buildBreakGlassSwitchPlan({ targetRelease: releasesDir, releasesDir, currentSymlinkPath }).status, 'BLOCKED');
    const symRes = buildBreakGlassSwitchPlan({ targetRelease: 'sneaky-link', releasesDir, currentSymlinkPath });
    assert.strictEqual(symRes.status, 'BLOCKED');
    assert.strictEqual(symRes.reason, 'target_escapes_releases_dir');
  });

  it('THREE-STATE HONESTY: missing inputs returns NOT CHECKED', () => {
    const res = buildBreakGlassSwitchPlan({ releasesDir: '/srv/app/releases' });
    assert.strictEqual(res.status, 'NOT CHECKED');
    assert.deepStrictEqual(res.steps, []);
  });
});
