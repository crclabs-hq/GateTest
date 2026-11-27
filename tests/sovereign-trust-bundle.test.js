'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  generateAttestationKeypair,
  buildMergeAttestation,
  createMergeAttestation,
} = require('../src/core/merge-attestation');
const {
  TRUST_BUNDLE_SCHEMA,
  createTrustBundle,
  rotateTrustBundle,
  revokeTrustKey,
  validateTrustBundle,
  verifyWithTrustBundle,
} = require('../src/core/trust-bundle');
const { startSovereignConsole } = require('../src/core/sovereign-console');

const CLI = path.join(__dirname, '..', 'bin', 'gatetest-sovereign.js');

function runCli(args) {
  const env = { ...process.env, GATETEST_NO_TELEMETRY: '1', GATETEST_ENFORCE_STANDING: '1' };
  for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
    delete env[k];
  }
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env, timeout: 15000 });
}

function makeReceipt(privateKeyPem, issuedAt, commitSha = 'abc1234', repo = 'acme/sovereign-app') {
  const stmt = buildMergeAttestation(
    { gateStatus: 'PASSED', passed: true, results: [] },
    { commitSha, repo, issuedAt },
  );
  return createMergeAttestation(stmt, privateKeyPem);
}

describe('sovereign Ed25519 multi-key trust bundle: core verification, rotation, and revocation', () => {
  it('verifies active key and keeps historical receipts valid after rotation while rejecting post-retirement receipts', () => {
    const kp1 = generateAttestationKeypair();
    const kp2 = generateAttestationKeypair();
    const bundleV1 = createTrustBundle(kp1, { createdAt: '2026-01-01T00:00:00.000Z', label: 'q1-primary' });
    assert.equal(bundleV1.schemaVersion, 1);
    assert.equal(bundleV1.schema, TRUST_BUNDLE_SCHEMA);
    assert.equal(validateTrustBundle(bundleV1).ok, true);

    const historicalReceipt = makeReceipt(kp1.privateKeyPem, '2026-02-15T12:00:00.000Z');
    const activeRes = verifyWithTrustBundle(historicalReceipt, bundleV1, { commitSha: 'abc1234', requireVerdict: 'PASSED' });
    assert.equal(activeRes.ok, true);
    assert.equal(activeRes.status, 'verified');
    assert.equal(activeRes.keyStatus, 'active');
    assert.equal(activeRes.keyId, kp1.keyId);

    const retiredAt = '2026-03-01T00:00:00.000Z';
    const bundleV2 = rotateTrustBundle(bundleV1, kp2, { rotatedAt: retiredAt, label: 'q2-primary' });
    assert.equal(bundleV1.keys.length, 1, 'rotateTrustBundle must not mutate input bundle');
    assert.equal(bundleV2.keys.length, 2);
    assert.equal(bundleV2.keys[0].status, 'retired');
    assert.equal(bundleV2.keys[0].retiredAt, retiredAt);
    assert.equal(bundleV2.keys[1].status, 'active');

    // Positive control: historical receipt timestamp <= retiredAt still verifies as retired
    const histRes = verifyWithTrustBundle(historicalReceipt, bundleV2, { commitSha: 'abc1234' });
    assert.equal(histRes.ok, true);
    assert.equal(histRes.status, 'verified');
    assert.equal(histRes.keyStatus, 'retired');

    // Negative control: post-retirement receipt timestamp > retiredAt fails closed
    const postRetiredReceipt = makeReceipt(kp1.privateKeyPem, '2026-03-01T00:00:01.000Z');
    const postRes = verifyWithTrustBundle(postRetiredReceipt, bundleV2);
    assert.equal(postRes.ok, false);
    assert.equal(postRes.status, 'invalid');
    assert.match(postRes.reason, /post-dates key retirement/i);

    // Positive control: new active key verifies new receipts
    const newReceipt = makeReceipt(kp2.privateKeyPem, '2026-03-02T00:00:00.000Z', 'def5678');
    const newRes = verifyWithTrustBundle(newReceipt, bundleV2, { commitSha: 'def5678' });
    assert.equal(newRes.ok, true);
    assert.equal(newRes.keyStatus, 'active');
  });

  it('fails closed on revoked keys (even with valid crypto signature), unknown keyId, tampered payload, and malformed bundles', () => {
    const kp1 = generateAttestationKeypair();
    const kp2 = generateAttestationKeypair();
    const kpUnknown = generateAttestationKeypair();
    const bundleV1 = createTrustBundle(kp1, { createdAt: '2026-01-01T00:00:00.000Z' });
    const receipt1 = makeReceipt(kp1.privateKeyPem, '2026-01-10T00:00:00.000Z');

    // Revoke directly via revokeTrustKey
    const revokedBundle = revokeTrustKey(bundleV1, kp1.keyId, 'compromised build host', { revokedAt: '2026-01-11T00:00:00.000Z' });
    assert.equal(bundleV1.keys[0].status, 'active', 'revokeTrustKey must be immutable');
    const revRes = verifyWithTrustBundle(receipt1, revokedBundle);
    assert.equal(revRes.ok, false);
    assert.equal(revRes.status, 'revoked');
    assert.equal(revRes.keyId, kp1.keyId);
    assert.match(revRes.reason, /revoked/i);

    // Rotate with revokePrevious revokes prior active key immediately
    const rotatedRevoked = rotateTrustBundle(bundleV1, kp2, { revokePrevious: true, reason: 'emergency rotation' });
    assert.equal(rotatedRevoked.keys[0].status, 'revoked');
    assert.equal(verifyWithTrustBundle(receipt1, rotatedRevoked).status, 'revoked');

    // Unknown keyId fails closed
    const unknownReceipt = makeReceipt(kpUnknown.privateKeyPem, '2026-01-10T00:00:00.000Z');
    const unkRes = verifyWithTrustBundle(unknownReceipt, bundleV1);
    assert.equal(unkRes.ok, false);
    assert.equal(unkRes.status, 'invalid');
    assert.match(unkRes.reason, /unknown signing keyid/i);

    // Tampered DSSE payload fails closed
    const tampered = JSON.parse(JSON.stringify(receipt1));
    const decoded = JSON.parse(Buffer.from(tampered.payload, 'base64').toString('utf8'));
    decoded.predicate.verdict = 'BLOCKED';
    tampered.payload = Buffer.from(JSON.stringify(decoded), 'utf8').toString('base64');
    const tampRes = verifyWithTrustBundle(tampered, bundleV1);
    assert.equal(tampRes.ok, false);
    assert.equal(tampRes.status, 'invalid');

    // Fail-closed validation on duplicate key, invalid PEM, missing keyId on revoke, malformed bundle
    assert.throws(() => rotateTrustBundle(bundleV1, kp1), /Duplicate keyId/);
    assert.throws(() => rotateTrustBundle(bundleV1, 'not-a-pem'), /Invalid Ed25519/);
    assert.throws(() => revokeTrustKey(bundleV1, '0'.repeat(64), 'missing'), /not found/);
    const rsaPub = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ type: 'spki', format: 'pem' }).toString();
    assert.throws(() => createTrustBundle(rsaPub), /expected ed25519/i);

    const badBundle = { ...bundleV1, keys: [{ ...bundleV1.keys[0], keyId: 'f'.repeat(64) }] };
    assert.equal(validateTrustBundle(badBundle).ok, false);
    assert.equal(verifyWithTrustBundle(receipt1, badBundle).ok, false);
  });
});

describe('CLI keygen, rotate-key, revoke-key, verify-attestation --trust-bundle, and sovereign-console', () => {
  const tempDirs = [];
  const mkDir = (prefix) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); tempDirs.push(d); return d; };
  after(() => { for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true }); });

  it('runs end-to-end CLI key lifecycle (keygen -> verify -> rotate-key -> revoke-key) with strict file permissions', () => {
    const dir = mkDir('gt-trust-cli-');
    const keysDir = path.join(dir, 'keys');

    const rGen = runCli(['keygen', '--out-dir', keysDir, '--label', 'prod-2026']);
    assert.equal(rGen.status, 0, rGen.stdout + rGen.stderr);
    const gen = JSON.parse(rGen.stdout);
    assert.equal(gen.ok, true);
    assert.equal(gen.keyId.length, 64);
    assert.equal(fs.statSync(gen.privateKeyPath).mode & 0o777, 0o600);
    assert.equal(fs.statSync(gen.publicKeyPath).mode & 0o777, 0o644);
    assert.equal(fs.statSync(gen.trustBundlePath).mode & 0o777, 0o644);

    // Sign a historical receipt (10s in the past) with key 1 and verify with --trust-bundle
    const priv1 = fs.readFileSync(gen.privateKeyPath, 'utf8');
    const histTs = new Date(Date.now() - 10_000).toISOString();
    const receiptPath = path.join(dir, 'receipt-1.json');
    fs.writeFileSync(receiptPath, JSON.stringify(makeReceipt(priv1, histTs, 'sha0001'), null, 2));

    const rVer1 = runCli(['verify-attestation', '--file', receiptPath, '--trust-bundle', gen.trustBundlePath, '--commit', 'sha0001']);
    assert.equal(rVer1.status, 0, rVer1.stdout + rVer1.stderr);
    const ver1 = JSON.parse(rVer1.stdout);
    assert.equal(ver1.ok, true);
    assert.equal(ver1.keyStatus, 'active');

    // Rotate key; key 1 becomes retired, historical receipt still verifies
    const rRot = runCli(['rotate-key', '--bundle', gen.trustBundlePath, '--out-dir', keysDir, '--label', 'prod-2026-q2']);
    assert.equal(rRot.status, 0, rRot.stdout + rRot.stderr);
    const rot = JSON.parse(rRot.stdout);
    assert.equal(rot.ok, true);
    assert.deepEqual(rot.previousKeys, [gen.keyId]);
    assert.equal(fs.statSync(rot.privateKeyPath).mode & 0o777, 0o600);

    const rVerHist = runCli(['verify-attestation', '--file', receiptPath, '--trust-bundle', gen.trustBundlePath]);
    assert.equal(rVerHist.status, 0, rVerHist.stdout + rVerHist.stderr);
    assert.equal(JSON.parse(rVerHist.stdout).keyStatus, 'retired');

    // Revoke key 1; verification must now fail closed with status 'revoked'
    const rRev = runCli(['revoke-key', '--bundle', gen.trustBundlePath, '--key-id', gen.keyId, '--reason', 'key-compromise']);
    assert.equal(rRev.status, 0, rRev.stdout + rRev.stderr);
    assert.equal(JSON.parse(rRev.stdout).revokedKeyId, gen.keyId);

    const rVerRev = runCli(['verify-attestation', '--file', receiptPath, '--trust-bundle', gen.trustBundlePath]);
    assert.equal(rVerRev.status, 1);
    const verRev = JSON.parse(rVerRev.stdout);
    assert.equal(verRev.ok, false);
    assert.equal(verRev.status, 'revoked');
  });

  it('verifies DSSE attestations in sovereign-console using trustBundlePath and reflects active/retired/revoked live', async () => {
    const dir = mkDir('gt-trust-console-');
    const kp1 = generateAttestationKeypair();
    const kp2 = generateAttestationKeypair();
    const bundlePath = path.join(dir, 'trust-bundle.json');
    const bundleV1 = createTrustBundle(kp1, { createdAt: '2026-01-01T00:00:00.000Z', label: 'console-key' });
    fs.writeFileSync(bundlePath, JSON.stringify(bundleV1, null, 2));
    fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify({ gatetest: { gateStatus: 'PASSED', timestamp: '2026-02-01T00:00:00.000Z' }, findings: [] }));
    fs.writeFileSync(
      path.join(dir, 'attestation.ed25519.json'),
      JSON.stringify(makeReceipt(kp1.privateKeyPem, '2026-02-01T00:00:00.000Z'), null, 2),
    );

    const instance = await startSovereignConsole({ evidenceDir: dir, host: '127.0.0.1', port: 0, trustBundlePath: bundlePath });
    try {
      // Active key
      const ev1 = await (await fetch(`${instance.url}/api/evidence`)).json();
      assert.equal(ev1.attestation.status, 'VERIFIED');
      assert.equal(ev1.attestation.verified, true);
      assert.equal(ev1.attestation.keyStatus, 'active');
      const html1 = await (await fetch(`${instance.url}/`)).text();
      assert.ok(html1.includes('VERIFIED') && html1.includes('active'));

      // Rotate key on disk -> live reload reflects 'retired' for historical receipt
      const bundleV2 = rotateTrustBundle(bundleV1, kp2, { rotatedAt: '2026-03-01T00:00:00.000Z' });
      fs.writeFileSync(bundlePath, JSON.stringify(bundleV2, null, 2));
      const ev2 = await (await fetch(`${instance.url}/api/evidence`)).json();
      assert.equal(ev2.attestation.status, 'VERIFIED');
      assert.equal(ev2.attestation.keyStatus, 'retired');
      const html2 = await (await fetch(`${instance.url}/`)).text();
      assert.ok(html2.includes('retired'));

      // Revoke key on disk -> console immediately fails closed with REVOKED
      const bundleV3 = revokeTrustKey(bundleV2, kp1.keyId, 'incident-99', { revokedAt: '2026-04-01T00:00:00.000Z' });
      fs.writeFileSync(bundlePath, JSON.stringify(bundleV3, null, 2));
      const ev3 = await (await fetch(`${instance.url}/api/evidence`)).json();
      assert.equal(ev3.attestation.status, 'REVOKED');
      assert.equal(ev3.attestation.verified, false);
      assert.equal(ev3.attestation.keyStatus, 'revoked');
      const html3 = await (await fetch(`${instance.url}/`)).text();
      assert.ok(html3.includes('REVOKED') && html3.includes('revoked'));
    } finally {
      await instance.close();
    }
  });
});
