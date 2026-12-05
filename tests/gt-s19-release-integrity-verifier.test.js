'use strict';

// GT-S.19 (ADR-015 section 4): Control-pair and real-repo verification tests
// for signed SHA256SUMS manifests, CycloneDX SBOM validation, and release bundles.

const { describe, it } = require('node:test');
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const {
  buildSha256SumsManifest, verifySignedSha256Sums, validateCycloneDxSbom,
  verifyReleaseBundle, hashFileSha256, sha256Hex,
} = require('../src/core/release-integrity-verifier');

const REPO_ROOT = path.resolve(__dirname, '..');
const genKeyPair = () => crypto.generateKeyPairSync('ed25519', {
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const signManifest = (text, privPem) => crypto.sign(null, Buffer.from(text, 'utf8'), privPem).toString('base64');

function makeSbom(over = {}) {
  return {
    bomFormat: 'CycloneDX',
    specVersion: '1.6',
    version: 1,
    metadata: { component: { name: 'gatetest', version: '2.4.0', 'bom-ref': 'pkg:npm/gatetest@2.4.0' } },
    components: [
      { name: 'acorn', version: '8.14.0', purl: 'pkg:npm/acorn@8.14.0', 'bom-ref': 'pkg:npm/acorn@8.14.0', hashes: [{ alg: 'SHA-256', content: sha256Hex('acorn-8.14.0') }] },
      { name: 'yaml', version: '2.6.0', purl: 'pkg:npm/yaml@2.6.0', 'bom-ref': 'pkg:npm/yaml@2.6.0', hashes: [{ alg: 'SHA-256', content: sha256Hex('yaml-2.6.0') }] },
    ],
    ...over,
  };
}

function makeSignedRelease(extraFiles = {}) {
  const keys = genKeyPair();
  const sbomObj = makeSbom();
  const tarball = Buffer.from('gatetest-release-tarball-payload-v2.4.0\n', 'utf8');
  const actualFiles = { 'dist/gatetest-2.4.0.tgz': tarball, 'sbom.cdx.json': Buffer.from(`${JSON.stringify(sbomObj, null, 2)}\n`, 'utf8'), ...extraFiles };
  const manifestText = buildSha256SumsManifest(actualFiles);
  return { keys, sbomObj, tarball, actualFiles, manifestText, signatureBase64: signManifest(manifestText, keys.privateKey) };
}

describe('GT-S.19 buildSha256SumsManifest', () => {
  it('formats canonical sorted SHA256SUMS deterministically across input orders', () => {
    const a = buildSha256SumsManifest([
      { path: 'sbom.cdx.json', content: '{"a":1}' },
      { path: 'dist/app.tgz', content: 'tarball-bytes' },
    ]);
    const b = buildSha256SumsManifest({ 'dist/app.tgz': 'tarball-bytes', 'sbom.cdx.json': '{"a":1}' });
    assert.strictEqual(a, b);
    assert.ok(a.endsWith('\n'));
    const lines = a.trim().split('\n');
    assert.strictEqual(lines.length, 2);
    assert.ok(lines[0].endsWith('  dist/app.tgz') && lines[1].endsWith('  sbom.cdx.json'));
  });

  it('rejects path traversal, absolute paths, backslashes, and duplicates', () => {
    for (const badPath of ['../etc/passwd', 'dist/../secret', '/abs/file.tgz', 'C:/win.tgz', 'dir\\file.tgz']) {
      assert.throws(() => buildSha256SumsManifest([{ path: badPath, content: 'x' }]), /Unsafe artifact path/);
    }
    assert.throws(() => buildSha256SumsManifest([{ path: 'dist/a.tgz', content: '1' }, { path: 'dist/a.tgz', content: '2' }]), /Duplicate artifact path/);
  });
});

describe('GT-S.19 verifySignedSha256Sums control pairs', () => {
  it('passes on valid Ed25519 signature and matching artifact digests', () => {
    const rel = makeSignedRelease();
    const res = verifySignedSha256Sums({
      manifestText: rel.manifestText, signatureBase64: rel.signatureBase64,
      publicKeyPem: rel.keys.publicKey, actualFiles: rel.actualFiles,
    });
    assert.strictEqual(res.status, 'PASSED');
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.signatureVerified, true);
    assert.strictEqual(res.verifiedCount, 2);
  });

  it('blocks on 1-byte tampered artifact, forged signature, or unlisted artifact', () => {
    const rel = makeSignedRelease();
    const tamperedTar = Buffer.from(rel.tarball);
    tamperedTar[0] ^= 0x01;
    const tampered = verifySignedSha256Sums({
      manifestText: rel.manifestText, signatureBase64: rel.signatureBase64,
      publicKeyPem: rel.keys.publicKey, actualFiles: { ...rel.actualFiles, 'dist/gatetest-2.4.0.tgz': tamperedTar },
    });
    assert.strictEqual(tampered.status, 'BLOCKED');
    assert.ok(tampered.violations.some((v) => v.code === 'digest-mismatch'));

    const forged = verifySignedSha256Sums({
      manifestText: rel.manifestText, signatureBase64: signManifest(rel.manifestText, genKeyPair().privateKey),
      publicKeyPem: rel.keys.publicKey, actualFiles: rel.actualFiles,
    });
    assert.strictEqual(forged.status, 'BLOCKED');
    assert.ok(forged.violations.some((v) => v.code === 'invalid-signature'));

    const smuggled = verifySignedSha256Sums({
      manifestText: rel.manifestText, signatureBase64: rel.signatureBase64,
      publicKeyPem: rel.keys.publicKey, actualFiles: { ...rel.actualFiles, 'dist/injected.js': Buffer.from('evil') },
    });
    assert.strictEqual(smuggled.status, 'BLOCKED');
    assert.ok(smuggled.violations.some((v) => v.code === 'unlisted-artifact'));
  });

  it('returns NOT CHECKED for missing key, missing signature, or unreadable file', () => {
    const rel = makeSignedRelease();
    assert.strictEqual(verifySignedSha256Sums({ manifestText: rel.manifestText, signatureBase64: rel.signatureBase64, actualFiles: rel.actualFiles }).status, 'NOT CHECKED');
    assert.strictEqual(verifySignedSha256Sums({ manifestText: rel.manifestText, publicKeyPem: rel.keys.publicKey, actualFiles: rel.actualFiles }).status, 'NOT CHECKED');
    const unreadable = verifySignedSha256Sums({
      manifestText: rel.manifestText, signatureBase64: rel.signatureBase64, publicKeyPem: rel.keys.publicKey,
      actualFiles: { ...rel.actualFiles, 'dist/gatetest-2.4.0.tgz': { filePath: path.join(REPO_ROOT, 'does-not-exist-gt-s19.tgz') } },
    });
    assert.strictEqual(unreadable.status, 'NOT CHECKED');
    assert.ok(unreadable.violations.some((v) => v.code === 'artifact-unreadable'));
  });

  it('refuses private keys passed as publicKeyPem or privateKeyPem', () => {
    const rel = makeSignedRelease();
    const viaPub = verifySignedSha256Sums({ manifestText: rel.manifestText, signatureBase64: rel.signatureBase64, publicKeyPem: rel.keys.privateKey, actualFiles: rel.actualFiles });
    assert.strictEqual(viaPub.status, 'BLOCKED');
    assert.ok(viaPub.violations.some((v) => v.code === 'verifier-refuses-private-key'));
    const viaOpt = verifySignedSha256Sums({ manifestText: rel.manifestText, signatureBase64: rel.signatureBase64, publicKeyPem: rel.keys.publicKey, privateKeyPem: rel.keys.privateKey, actualFiles: rel.actualFiles });
    assert.strictEqual(viaOpt.status, 'BLOCKED');
  });
});

describe('GT-S.19 validateCycloneDxSbom & verifyReleaseBundle', () => {
  it('validates clean SBOM and rejects duplicate bom-ref, missing hash, or missing SBOM', () => {
    const good = validateCycloneDxSbom(makeSbom());
    assert.strictEqual(good.status, 'PASSED');
    assert.strictEqual(good.componentCount, 2);
    assert.strictEqual(validateCycloneDxSbom(null).status, 'NOT CHECKED');
    const dup = makeSbom();
    dup.components[1]['bom-ref'] = dup.components[0]['bom-ref'];
    assert.ok(validateCycloneDxSbom(dup).violations.some((v) => v.code === 'sbom-duplicate-bom-ref'));
    const noHash = makeSbom();
    delete noHash.components[0].hashes;
    assert.strictEqual(validateCycloneDxSbom(noHash).status, 'BLOCKED');
    assert.strictEqual(validateCycloneDxSbom(noHash, { requireHashes: false }).status, 'PASSED');
  });

  it('verifies complete signed release bundle and blocks when SBOM is absent from SHA256SUMS', () => {
    const rel = makeSignedRelease();
    const passed = verifyReleaseBundle({
      manifestText: rel.manifestText, signatureBase64: rel.signatureBase64,
      publicKeyPem: rel.keys.publicKey, sbom: rel.sbomObj, actualFiles: rel.actualFiles,
    });
    assert.strictEqual(passed.status, 'PASSED');
    assert.strictEqual(passed.sbomPath, 'sbom.cdx.json');

    const manifestNoSbom = buildSha256SumsManifest({ 'dist/gatetest-2.4.0.tgz': rel.tarball });
    const uncovered = verifyReleaseBundle({
      manifestText: manifestNoSbom, signatureBase64: signManifest(manifestNoSbom, rel.keys.privateKey),
      publicKeyPem: rel.keys.publicKey, sbom: rel.sbomObj, actualFiles: { 'dist/gatetest-2.4.0.tgz': rel.tarball },
    });
    assert.strictEqual(uncovered.status, 'BLOCKED');
    assert.ok(uncovered.violations.some((v) => v.code === 'sbom-not-in-sha256sums'));
  });

  it('real-repo smoke check: hashes package.json and bin/gatetest.js and catches 1-byte tamper', () => {
    const pkgPath = path.join(REPO_ROOT, 'package.json');
    const binPath = path.join(REPO_ROOT, 'bin', 'gatetest.js');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const sbom = makeSbom({
      metadata: { component: { name: pkg.name, version: pkg.version, 'bom-ref': `pkg:npm/${pkg.name}@${pkg.version}` } },
      components: [
        { name: 'package-manifest', version: pkg.version, purl: `pkg:generic/package.json@${pkg.version}`, 'bom-ref': 'file:package.json', hashes: [{ alg: 'SHA-256', content: hashFileSha256(pkgPath) }] },
        { name: 'gatetest-cli', version: pkg.version, purl: `pkg:generic/bin-gatetest.js@${pkg.version}`, 'bom-ref': 'file:bin/gatetest.js', hashes: [{ alg: 'SHA-256', content: hashFileSha256(binPath) }] },
      ],
    });
    const actualFiles = { 'package.json': { filePath: pkgPath }, 'bin/gatetest.js': { filePath: binPath }, 'sbom.cdx.json': Buffer.from(JSON.stringify(sbom, null, 2), 'utf8') };
    const manifestText = buildSha256SumsManifest(actualFiles);
    const keys = genKeyPair();
    const signatureBase64 = signManifest(manifestText, keys.privateKey);
    const clean = verifyReleaseBundle({ manifestText, signatureBase64, publicKeyPem: keys.publicKey, sbom, actualFiles });
    assert.strictEqual(clean.status, 'PASSED');
    assert.strictEqual(clean.checksums.verifiedCount, 3);
    const tamperedBin = Buffer.from(fs.readFileSync(binPath));
    tamperedBin[0] ^= 0x01;
    const tampered = verifyReleaseBundle({ manifestText, signatureBase64, publicKeyPem: keys.publicKey, sbom, actualFiles: { ...actualFiles, 'bin/gatetest.js': tamperedBin } });
    assert.strictEqual(tampered.status, 'BLOCKED');
    assert.ok(tampered.violations.some((v) => v.code === 'digest-mismatch' && v.path === 'bin/gatetest.js'));
  });
});
