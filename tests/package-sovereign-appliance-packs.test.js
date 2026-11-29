'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { generateAttestationKeypair } = require('../src/core/merge-attestation');

const ROOT = path.resolve(__dirname, '..');
const PACKAGER_SCRIPT = path.join(ROOT, 'scripts', 'package-sovereign-appliance.mjs');

function runPackager(args, cwd = ROOT) {
  return spawnSync(process.execPath, [PACKAGER_SCRIPT, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 45000,
  });
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('Sovereign appliance v3 commercial packs & offline CLI inventory', () => {
  it('v3 Appliance packager control: bundles >= 6 live commercial packs and >= 25 offline sovereign CLIs with Ed25519 DSSE inventory and --inspect verification', () => {
    const tmp = makeTempDir('gt-wn5d-v3-pos-');
    try {
      const kp = generateAttestationKeypair();
      const [privPath, pubPath, bundleDir] = [path.join(tmp, 'v3.priv.pem'), path.join(tmp, 'v3.pub.pem'), path.join(tmp, 'v3-bundle')];
      fs.writeFileSync(privPath, kp.privateKeyPem, 'utf8');
      fs.writeFileSync(pubPath, kp.publicKeyPem, 'utf8');

      const pkgRes = runPackager(['--out', bundleDir, '--source-dir', ROOT, '--key', privPath, '--json']);
      assert.strictEqual(pkgRes.status, 0, `v3 package failed:\n${pkgRes.stderr}\n${pkgRes.stdout}`);
      const pkgJson = JSON.parse(pkgRes.stdout);
      assert.ok(pkgJson.ok && pkgJson.signed);

      const manifest = JSON.parse(fs.readFileSync(path.join(bundleDir, 'release-manifest.json'), 'utf8'));
      const caps = manifest.applianceCapabilities;
      const bundledPaths = new Set(manifest.files.map((f) => f.path));

      assert.strictEqual(caps.applianceVersion, '3.0.0');
      assert.ok(caps.packCount >= 6 && caps.packInventory.length === caps.packCount);
      assert.deepStrictEqual(caps.packInventory, caps.includedPacks);
      assert.ok(!caps.packInventory.includes('_sdk') && bundledPaths.has('packs/_sdk/pack-contract.js'));
      for (const packId of ['ai-app-rescue', 'cloud-iac-supply-chain', 'compliance-posture', 'polyglot-appsec', 'tech-dd-license', 'wordpress-agency']) {
        assert.ok(caps.packInventory.includes(packId) && bundledPaths.has(`packs/${packId}/pack.json`) && bundledPaths.has(`packs/${packId}/index.js`), `incomplete pack: ${packId}`);
      }

      assert.ok(caps.cliCount >= 25 && caps.cliInventory.length === caps.cliCount && caps.binaryCount === caps.cliCount);
      for (const cliName of ['gatetest-api-audit', 'gatetest-ci-audit', 'gatetest-db-audit', 'gatetest-env-audit', 'gatetest-iac-audit', 'gatetest-model-verify', 'gatetest-pki-audit', 'gatetest-ratchet', 'gatetest-redact', 'gatetest-sarif-gate', 'gatetest-sbom-diff', 'gatetest-sovereign', 'gatetest-supply-chain', 'gatetest-verify-chain']) {
        assert.ok(caps.cliInventory.includes(cliName) && bundledPaths.has(`bin/${cliName}.js`), `missing offline CLI: ${cliName}`);
      }
      for (const excluded of ['bin/gatetest-replay.js', 'bin/gatetest-sweep.js', 'bin/gatetest-promote.js', 'bin/gatetest-baseline.js', 'bin/gatetest-overview.js']) {
        assert.strictEqual(bundledPaths.has(excluded), false, `non-airgap CLI should not be bundled: ${excluded}`);
      }

      const dsse = JSON.parse(fs.readFileSync(path.join(bundleDir, 'release-manifest.dsse.json'), 'utf8'));
      assert.deepStrictEqual(JSON.parse(Buffer.from(dsse.payload, 'base64').toString('utf8')).predicate.applianceCapabilities, caps);

      const inspJsonRes = runPackager(['--inspect', bundleDir, '--pubkey', pubPath, '--require-signature', '--json']);
      assert.strictEqual(inspJsonRes.status, 0, `v3 inspect --json failed:\n${inspJsonRes.stderr}`);
      const inspJson = JSON.parse(inspJsonRes.stdout);
      assert.ok(inspJson.ok && inspJson.signature.verified && inspJson.smokeChecks.verifiedCliCount === caps.cliCount && inspJson.smokeChecks.verifiedPackCount === caps.packCount);

      const inspTextRes = runPackager(['--inspect', bundleDir, '--pubkey', pubPath, '--require-signature']);
      assert.strictEqual(inspTextRes.status, 0, `v3 inspect text failed:\n${inspTextRes.stderr}`);
      assert.match(inspTextRes.stdout, new RegExp(`PASSED: ${manifest.fileCount} files, ${caps.cliCount} CLIs, ${caps.packCount} packs, ${manifest.totalBytes} bytes, DSSE PASSED`));

      for (const cliRel of ['bin/gatetest-iac-audit.js', 'bin/gatetest-supply-chain.js', 'bin/gatetest-api-audit.js', 'bin/gatetest-sarif-gate.js', 'bin/gatetest-verify-chain.js']) {
        const helpRes = spawnSync(process.execPath, [path.join(bundleDir, ...cliRel.split('/')), '--help'], { cwd: bundleDir, encoding: 'utf8', timeout: 15000, env: { PATH: process.env.PATH || '', GATETEST_AIRGAP: '1', GATETEST_OFFLINE: '1', GATETEST_NO_TELEMETRY: '1' } });
        assert.strictEqual(helpRes.status, 0, `bundled ${cliRel} --help failed:\n${helpRes.stderr}\n${helpRes.stdout}`);
      }
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  it('v3 dynamic discovery & tamper control: auto-discovers newly added packs/CLIs, skips incomplete dirs, and blocks forged cliInventory', () => {
    const tmp = makeTempDir('gt-wn5d-v3-dyn-');
    try {
      const fakeRepo = path.join(tmp, 'repo');
      const bundleDir = path.join(tmp, 'bundle');
      for (const dir of ['bin', 'benchmarks', 'src/core', 'packs/_sdk', 'packs/future-pack-seven', 'packs/frozen-placeholder']) fs.mkdirSync(path.join(fakeRepo, ...dir.split('/')), { recursive: true });
      const fixtures = [
        ['package.json', JSON.stringify({ name: 'gatetest', version: '3.0.0' }), 0o644],
        ['benchmarks/sovereign-suite-benchmark.mjs', 'export default {};\n', 0o644],
        ['src/core/stub.js', 'module.exports = {};\n', 0o644],
        ['packs/_sdk/pack-contract.js', 'module.exports = {};\n', 0o644],
        ['packs/future-pack-seven/pack.json', JSON.stringify({ id: 'future-pack-seven', version: '1.0.0' }), 0o644],
        ['packs/future-pack-seven/index.js', 'module.exports = {};\n', 0o644],
        ['bin/gatetest-sovereign.js', '#!/usr/bin/env node\nconsole.log("ok");\n', 0o755],
        ['bin/gatetest-custom-offline.js', '#!/usr/bin/env node\nconsole.log("custom");\n', 0o755],
        ['bin/gatetest-dev-only.js', '#!/usr/bin/env node\nrequire("../lib/dev");\n', 0o755],
      ];
      for (const [rel, body, mode] of fixtures) fs.writeFileSync(path.join(fakeRepo, ...rel.split('/')), body, { mode });

      const pkgRes = runPackager(['--out', bundleDir, '--source-dir', fakeRepo, '--json']);
      assert.strictEqual(pkgRes.status, 0, `dynamic package failed:\n${pkgRes.stderr}`);
      const pkgJson = JSON.parse(pkgRes.stdout);
      assert.deepStrictEqual(pkgJson.applianceCapabilities.packInventory, ['future-pack-seven']);
      assert.strictEqual(pkgJson.applianceCapabilities.packCount, 1);
      assert.deepStrictEqual(pkgJson.applianceCapabilities.cliInventory, ['gatetest-custom-offline', 'gatetest-sovereign']);
      assert.strictEqual(pkgJson.applianceCapabilities.cliCount, 2);

      const manifestPath = path.join(bundleDir, 'release-manifest.json');
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      manifest.applianceCapabilities.cliInventory.push('gatetest-forged-cli');
      manifest.applianceCapabilities.cliCount = manifest.applianceCapabilities.cliInventory.length;
      fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

      const verRes = runPackager(['--inspect', bundleDir, '--json']);
      assert.strictEqual(verRes.status, 1, `expected exit 1 BLOCKED for forged cliInventory, got ${verRes.status}`);
      assert.strictEqual(JSON.parse(verRes.stderr).status, 'BLOCKED');
      assert.match(JSON.parse(verRes.stderr).reason, /applianceCapabilities mismatch/i);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
});
