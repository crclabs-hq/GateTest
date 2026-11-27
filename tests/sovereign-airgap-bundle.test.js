'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { buildVsixBuffer, writeVsixPackage, readZipEntryNames } = require('../src/core/vsix-packager');
const { generateAttestationKeypair } = require('../src/core/merge-attestation');

const ROOT = path.resolve(__dirname, '..');
const VSCODE_DIR = path.join(ROOT, 'integrations', 'vscode');
const BUILD_SCRIPT = path.join(ROOT, 'scripts', 'build-airgap-bundle.mjs');
const VERIFY_SCRIPT = path.join(ROOT, 'scripts', 'verify-airgap-bundle.mjs');

function runNode(script, args) {
  return spawnSync(process.execPath, [script, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
}

describe('Deterministic zero-dep offline VSIX packager', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-vsix-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('produces a deterministic byte-identical .vsix archive that passes real unzip -t', () => {
    const buf1 = buildVsixBuffer(VSCODE_DIR);
    const buf2 = buildVsixBuffer(VSCODE_DIR);
    assert.ok(Buffer.isBuffer(buf1) && buf1.length > 100);
    assert.strictEqual(Buffer.compare(buf1, buf2), 0, 'two VSIX builds must be byte-for-byte identical');
    assert.deepStrictEqual([...buf1.subarray(0, 4)], [0x50, 0x4b, 0x03, 0x04]);

    const entries = readZipEntryNames(buf1);
    for (const req of ['[Content_Types].xml', 'extension.vsixmanifest', 'extension/package.json', 'extension/extension.js']) {
      assert.ok(entries.includes(req), `missing OPC entry ${req}`);
    }

    const vsixOut = path.join(tmp, 'gatetest-ide.vsix');
    const info = writeVsixPackage(VSCODE_DIR, vsixOut);
    assert.strictEqual(info.outPath, vsixOut);
    assert.strictEqual(info.bytes, buf1.length);
    assert.strictEqual(info.entryCount, entries.length);
    assert.match(info.sha256, /^[0-9a-f]{64}$/);
    assert.match(info.version, /^\d+\.\d+\.\d+/);

    const unzipRes = spawnSync('unzip', ['-t', vsixOut], { encoding: 'utf8', timeout: 15000 });
    assert.strictEqual(unzipRes.error, undefined, 'unzip must be available');
    assert.strictEqual(unzipRes.status, 0, `unzip -t failed:\n${unzipRes.stdout}\n${unzipRes.stderr}`);
  });
});

describe('Sovereign air-gap release bundle builder & offline verifier', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-airgap-bundle-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('positive control: stages, signs, archives, and verifies a complete zero-egress release bundle', () => {
    const bundleDir = path.join(tmp, 'bundle');
    const tarball = path.join(tmp, 'gatetest-sovereign-bundle.tar.gz');
    const fakeOci = path.join(tmp, 'image.tar');
    fs.writeFileSync(fakeOci, Buffer.from('oci-image-placeholder-bytes'));

    const buildRes = runNode(BUILD_SCRIPT, ['--out-dir', bundleDir, '--sign-ephemeral', '--tarball', tarball, '--oci-tar', fakeOci]);
    assert.strictEqual(buildRes.status, 0, `build failed:\n${buildRes.stderr}\n${buildRes.stdout}`);
    const buildJson = JSON.parse(buildRes.stdout);
    assert.strictEqual(buildJson.ok, true);
    assert.strictEqual(buildJson.signed, true);
    assert.strictEqual(buildJson.ociTar, 'appliance/gatetest-appliance-oci.tar');
    assert.match(buildJson.sha256SumsDigest, /^[0-9a-f]{64}$/);
    assert.ok(fs.existsSync(tarball) && fs.statSync(tarball).size > 1000, 'release tarball must exist');

    for (const rel of [
      'appliance/Dockerfile', 'appliance/install.sh', 'appliance/docker-compose.sovereign.yml',
      'appliance/gatetest-appliance.service', 'appliance/gatetest-appliance-oci.tar',
      'ci-templates/github-actions/sovereign-gate.yml', 'ci-templates/gitlab/sovereign-gate.gitlab-ci.yml',
      'ci-templates/forgejo/sovereign-gate.yml', 'demos/sovereign-100k/run-demo.js',
      buildJson.vsix.path, 'compliance/sbom-aibom.cdx.json', 'SHA256SUMS',
      'release-attestation.dsse.json', 'release-signing.pub.pem',
    ]) {
      assert.ok(fs.existsSync(path.join(bundleDir, rel)), `missing staged file: ${rel}`);
    }

    const bom = JSON.parse(fs.readFileSync(path.join(bundleDir, 'compliance', 'sbom-aibom.cdx.json'), 'utf8'));
    assert.strictEqual(bom.bomFormat, 'CycloneDX');
    assert.strictEqual(bom.specVersion, '1.6');
    assert.match(bom.serialNumber, /^urn:uuid:[0-9a-f-]{36}$/i);
    assert.strictEqual('summary' in bom, false);
    assert.strictEqual('notChecked' in bom, false);
    assert.ok(Array.isArray(bom.components) && bom.components.length > 0);

    const pubPath = path.join(bundleDir, 'release-signing.pub.pem');
    const verRes = runNode(VERIFY_SCRIPT, ['--dir', bundleDir, '--pubkey', pubPath]);
    assert.strictEqual(verRes.status, 0, `verify failed:\n${verRes.stderr}\n${verRes.stdout}`);
    const verJson = JSON.parse(verRes.stdout);
    assert.strictEqual(verJson.ok, true);
    assert.strictEqual(verJson.sha256SumsDigest, buildJson.sha256SumsDigest);
    assert.strictEqual(verJson.attestation.verdict, 'PASSED');

    const defaultKeyRes = runNode(VERIFY_SCRIPT, ['--dir', bundleDir]);
    assert.strictEqual(defaultKeyRes.status, 0, `default pubkey verify failed:\n${defaultKeyRes.stderr}`);
  });

  it('positive control: signs with an explicit --key PEM and verifies against its external public key', () => {
    const kp = generateAttestationKeypair();
    const privPath = path.join(tmp, 'release.priv.pem');
    const pubPath = path.join(tmp, 'release.pub.pem');
    fs.writeFileSync(privPath, kp.privateKeyPem, 'utf8');
    fs.writeFileSync(pubPath, kp.publicKeyPem, 'utf8');

    const bundleDir = path.join(tmp, 'bundle-key');
    const buildRes = runNode(BUILD_SCRIPT, ['--out-dir', bundleDir, '--key', privPath]);
    assert.strictEqual(buildRes.status, 0, buildRes.stderr);
    assert.strictEqual(fs.existsSync(path.join(bundleDir, 'release-signing.pub.pem')), false);

    const verRes = runNode(VERIFY_SCRIPT, ['--dir', bundleDir, '--pubkey', pubPath]);
    assert.strictEqual(verRes.status, 0, verRes.stderr);
    assert.strictEqual(JSON.parse(verRes.stdout).attestation.keyId, kp.keyId);
  });

  it('negative controls: fails closed on 1-byte file tamper, attestation tamper, wrong pubkey, extra file, or missing pubkey', () => {
    const bundleDir = path.join(tmp, 'bundle');
    const buildRes = runNode(BUILD_SCRIPT, ['--out-dir', bundleDir, '--sign-ephemeral']);
    assert.strictEqual(buildRes.status, 0, buildRes.stderr);
    const pubPath = path.join(bundleDir, 'release-signing.pub.pem');

    // 1. Tamper 1 byte in appliance/install.sh
    const installPath = path.join(bundleDir, 'appliance', 'install.sh');
    const origInstall = fs.readFileSync(installPath);
    const tampered = Buffer.from(origInstall);
    tampered[tampered.length - 1] ^= 0x01;
    fs.writeFileSync(installPath, tampered);
    const r1 = runNode(VERIFY_SCRIPT, ['--dir', bundleDir, '--pubkey', pubPath]);
    assert.strictEqual(r1.status, 1, 'tampered appliance/install.sh must fail');
    assert.match(r1.stderr, /SHA-256 mismatch/);
    fs.writeFileSync(installPath, origInstall);

    // 2. Tamper 1 byte in release-attestation.dsse.json
    const attPath = path.join(bundleDir, 'release-attestation.dsse.json');
    const origAtt = fs.readFileSync(attPath, 'utf8');
    const parsed = JSON.parse(origAtt);
    parsed.signatures[0].sig = (parsed.signatures[0].sig[0] === 'A' ? 'B' : 'A') + parsed.signatures[0].sig.slice(1);
    fs.writeFileSync(attPath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
    const r2 = runNode(VERIFY_SCRIPT, ['--dir', bundleDir, '--pubkey', pubPath]);
    assert.strictEqual(r2.status, 1, 'tampered attestation must fail');
    assert.match(r2.stderr, /Attestation verification failed/);
    fs.writeFileSync(attPath, origAtt, 'utf8');

    // 3. Wrong public key
    const wrongPubPath = path.join(tmp, 'wrong.pub.pem');
    fs.writeFileSync(wrongPubPath, generateAttestationKeypair().publicKeyPem, 'utf8');
    const r3 = runNode(VERIFY_SCRIPT, ['--dir', bundleDir, '--pubkey', wrongPubPath]);
    assert.strictEqual(r3.status, 1, 'wrong public key must fail');
    assert.match(r3.stderr, /keyid mismatch/i);

    // 4. Planted extra unmanifested file
    const roguePath = path.join(bundleDir, 'appliance', 'rogue.sh');
    fs.writeFileSync(roguePath, '#!/bin/sh\necho rogue\n');
    const r4 = runNode(VERIFY_SCRIPT, ['--dir', bundleDir, '--pubkey', pubPath]);
    assert.strictEqual(r4.status, 1, 'extra unmanifested file must fail');
    assert.match(r4.stderr, /Unexpected unmanifested file/);
    fs.unlinkSync(roguePath);

    // 5. Missing public key
    fs.unlinkSync(pubPath);
    const r5 = runNode(VERIFY_SCRIPT, ['--dir', bundleDir]);
    assert.strictEqual(r5.status, 1, 'missing public key must fail closed');
    assert.match(r5.stderr, /public key missing/i);
  });
});
