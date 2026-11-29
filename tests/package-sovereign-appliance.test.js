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

describe('Sovereign air-gap appliance packager & offline verifier', () => {
  it('positive control: packages repo with Ed25519 DSSE signature, verifies offline, and executes bundled gatetest-sovereign status', () => {
    const tmp = makeTempDir('gt-w24d-pos-');
    try {
      const kp = generateAttestationKeypair();
      const privPath = path.join(tmp, 'appliance.priv.pem');
      const pubPath = path.join(tmp, 'appliance.pub.pem');
      const bundleA = path.join(tmp, 'bundle-a');
      const bundleB = path.join(tmp, 'bundle-b');
      fs.writeFileSync(privPath, kp.privateKeyPem, 'utf8');
      fs.writeFileSync(pubPath, kp.publicKeyPem, 'utf8');

      const pkgResA = runPackager(['--out-dir', bundleA, '--source-dir', ROOT, '--key', privPath, '--json']);
      assert.strictEqual(pkgResA.status, 0, `package failed:\n${pkgResA.stderr}\n${pkgResA.stdout}`);
      const pkgJsonA = JSON.parse(pkgResA.stdout);
      assert.strictEqual(pkgJsonA.ok, true);
      assert.strictEqual(pkgJsonA.status, 'PASSED');
      assert.strictEqual(pkgJsonA.signed, true);
      assert.strictEqual(pkgJsonA.keyId, kp.keyId);
      assert.ok(pkgJsonA.fileCount > 50, `expected >50 bundled files, got ${pkgJsonA.fileCount}`);
      assert.match(pkgJsonA.sha256sumsDigest, /^[0-9a-f]{64}$/);

      // Determinism check: packaging a second time produces identical SHA256SUMS, manifest, and DSSE envelope
      const pkgResB = runPackager(['--out-dir', bundleB, '--source-dir', ROOT, '--key', privPath, '--json']);
      assert.strictEqual(pkgResB.status, 0, pkgResB.stderr);
      const pkgJsonB = JSON.parse(pkgResB.stdout);
      assert.strictEqual(pkgJsonB.sha256sumsDigest, pkgJsonA.sha256sumsDigest);
      assert.strictEqual(pkgJsonB.manifestSha256, pkgJsonA.manifestSha256);
      assert.strictEqual(
        fs.readFileSync(path.join(bundleA, 'release-manifest.dsse.json'), 'utf8'),
        fs.readFileSync(path.join(bundleB, 'release-manifest.dsse.json'), 'utf8'),
      );

      // Verify manifest schema & canonical payload files
      const manifest = JSON.parse(fs.readFileSync(path.join(bundleA, 'release-manifest.json'), 'utf8'));
      assert.strictEqual(manifest.schemaVersion, '1.0.0');
      assert.strictEqual(manifest.fileCount, manifest.files.length);
      assert.strictEqual(manifest.sha256sumsDigest, pkgJsonA.sha256sumsDigest);
      const bundledPaths = new Set(manifest.files.map((f) => f.path));
      for (const req of [
        'package.json',
        'bin/gatetest-sovereign.js',
        'bin/gatetest-audit.js',
        'bin/gatetest-lsp.js',
        'bin/gatetest-console.js',
        'src/core/merge-attestation.js',
        'src/core/walk-excludes.js',
        'packs/_sdk/pack-contract.js',
      ]) {
        assert.ok(bundledPaths.has(req), `missing canonical file in manifest: ${req}`);
      }
      assert.strictEqual(bundledPaths.has('node_modules'), false);

      // Verify DSSE predicateType & offline signature verification
      const verRes = runPackager(['--verify', bundleA, '--pubkey', pubPath, '--require-signature', '--json']);
      assert.strictEqual(verRes.status, 0, `verify failed:\n${verRes.stderr}\n${verRes.stdout}`);
      const verJson = JSON.parse(verRes.stdout);
      assert.strictEqual(verJson.ok, true);
      assert.strictEqual(verJson.status, 'PASSED');
      assert.strictEqual(verJson.signature.verified, true);
      assert.strictEqual(verJson.signature.keyId, kp.keyId);
      assert.strictEqual(verJson.signature.predicateType, 'https://gatetest.io/attestations/airgap-appliance-release/v1');

      // Execute bundled bin/gatetest-sovereign.js status from INSIDE the extracted bundle dir
      const statusRes = spawnSync(
        process.execPath,
        [path.join(bundleA, 'bin', 'gatetest-sovereign.js'), 'status'],
        {
          cwd: bundleA,
          encoding: 'utf8',
          timeout: 20000,
          env: {
            PATH: process.env.PATH || '',
            GATETEST_AIRGAP: '1',
            GATETEST_OFFLINE: '1',
            GATETEST_NO_TELEMETRY: '1',
            GATETEST_ENFORCE_STANDING: '1',
          },
        },
      );
      assert.strictEqual(statusRes.status, 0, `bundled gatetest-sovereign status failed:\n${statusRes.stderr}\n${statusRes.stdout}`);
      const statusJson = JSON.parse(statusRes.stdout);
      assert.strictEqual(statusJson.ok, true);
      assert.strictEqual(statusJson.status, 'compliant');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('negative tamper control 1: 1-byte flip in bundled src/core/*.js exits 1 BLOCKED with SHA-256 mismatch', () => {
    const tmp = makeTempDir('gt-w24d-tamper-file-');
    try {
      const bundleDir = path.join(tmp, 'bundle');
      const pkgRes = runPackager(['--out-dir', bundleDir, '--source-dir', ROOT, '--json']);
      assert.strictEqual(pkgRes.status, 0, pkgRes.stderr);

      const targetFile = path.join(bundleDir, 'src', 'core', 'walk-excludes.js');
      const raw = fs.readFileSync(targetFile);
      const mutated = Buffer.from(raw);
      mutated[mutated.length - 1] ^= 0x01;
      fs.writeFileSync(targetFile, mutated);

      const verRes = runPackager(['--verify', bundleDir, '--json']);
      assert.strictEqual(verRes.status, 1, `expected exit 1 BLOCKED, got ${verRes.status}`);
      const verJson = JSON.parse(verRes.stderr);
      assert.strictEqual(verJson.ok, false);
      assert.strictEqual(verJson.status, 'BLOCKED');
      assert.match(verJson.reason, /SHA-256 mismatch/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('negative tamper control 2: 1-byte tamper in release-manifest.dsse.json exits 1 BLOCKED with signature invalid', () => {
    const tmp = makeTempDir('gt-w24d-tamper-dsse-');
    try {
      const kp = generateAttestationKeypair();
      const privPath = path.join(tmp, 'priv.pem');
      const pubPath = path.join(tmp, 'pub.pem');
      const bundleDir = path.join(tmp, 'bundle');
      fs.writeFileSync(privPath, kp.privateKeyPem, 'utf8');
      fs.writeFileSync(pubPath, kp.publicKeyPem, 'utf8');

      const pkgRes = runPackager(['--out-dir', bundleDir, '--source-dir', ROOT, '--key', privPath, '--json']);
      assert.strictEqual(pkgRes.status, 0, pkgRes.stderr);

      const dssePath = path.join(bundleDir, 'release-manifest.dsse.json');
      const env = JSON.parse(fs.readFileSync(dssePath, 'utf8'));
      const sigStr = env.signatures[0].sig;
      env.signatures[0].sig = (sigStr[0] === 'A' ? 'B' : 'A') + sigStr.slice(1);
      fs.writeFileSync(dssePath, `${JSON.stringify(env, null, 2)}\n`, 'utf8');

      const verRes = runPackager(['--verify', bundleDir, '--pubkey', pubPath, '--require-signature', '--json']);
      assert.strictEqual(verRes.status, 1, `expected exit 1 BLOCKED, got ${verRes.status}`);
      const verJson = JSON.parse(verRes.stderr);
      assert.strictEqual(verJson.ok, false);
      assert.strictEqual(verJson.status, 'BLOCKED');
      assert.match(verJson.reason, /signature invalid/i);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('security control: rejects planted symlink and unexpected extra file inside bundle dir fail-closed (exit 1 BLOCKED)', () => {
    const tmp = makeTempDir('gt-w24d-sec-');
    try {
      const bundleDir = path.join(tmp, 'bundle');
      const pkgRes = runPackager(['--out-dir', bundleDir, '--source-dir', ROOT, '--json']);
      assert.strictEqual(pkgRes.status, 0, pkgRes.stderr);

      // Plant a symlink inside bundle dir
      const outsideFile = path.join(tmp, 'outside.txt');
      fs.writeFileSync(outsideFile, 'escape-target', 'utf8');
      const linkPath = path.join(bundleDir, 'src', 'core', 'evil-link.js');
      fs.symlinkSync(outsideFile, linkPath);

      const symRes = runPackager(['--verify', bundleDir, '--json']);
      assert.strictEqual(symRes.status, 1, `expected exit 1 BLOCKED for symlink, got ${symRes.status}`);
      const symJson = JSON.parse(symRes.stderr);
      assert.strictEqual(symJson.status, 'BLOCKED');
      assert.match(symJson.reason, /Symlink not permitted/i);
      fs.unlinkSync(linkPath);

      // Plant an unexpected extra file inside bundle dir
      const roguePath = path.join(bundleDir, 'bin', 'rogue.js');
      fs.writeFileSync(roguePath, 'console.log("rogue");\n', 'utf8');
      const extraRes = runPackager(['--verify', bundleDir, '--json']);
      assert.strictEqual(extraRes.status, 1, `expected exit 1 BLOCKED for extra file, got ${extraRes.status}`);
      const extraJson = JSON.parse(extraRes.stderr);
      assert.strictEqual(extraJson.status, 'BLOCKED');
      assert.match(extraJson.reason, /Unexpected extra file/i);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('honesty control: missing bundle dir and --require-signature without --pubkey exit 2 NOT CHECKED', () => {
    const tmp = makeTempDir('gt-w24d-honesty-');
    try {
      const missingDir = path.join(tmp, 'does-not-exist');
      const missRes = runPackager(['--verify', missingDir, '--json']);
      assert.strictEqual(missRes.status, 2, `expected exit 2 NOT CHECKED, got ${missRes.status}`);
      const missJson = JSON.parse(missRes.stderr);
      assert.strictEqual(missJson.ok, false);
      assert.strictEqual(missJson.status, 'NOT CHECKED');

      const bundleDir = path.join(tmp, 'bundle');
      const pkgRes = runPackager(['--out-dir', bundleDir, '--source-dir', ROOT, '--json']);
      assert.strictEqual(pkgRes.status, 0, pkgRes.stderr);

      const noKeyRes = runPackager(['--verify', bundleDir, '--require-signature', '--json']);
      assert.strictEqual(noKeyRes.status, 2, `expected exit 2 NOT CHECKED, got ${noKeyRes.status}`);
      const noKeyJson = JSON.parse(noKeyRes.stderr);
      assert.strictEqual(noKeyJson.ok, false);
      assert.strictEqual(noKeyJson.status, 'NOT CHECKED');
      assert.match(noKeyJson.reason, /--pubkey/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('pure API export control: packageSovereignAppliance & verifySovereignApplianceBundle work with PEM strings', async () => {
    const tmp = makeTempDir('gt-w24d-api-');
    try {
      const { pathToFileURL } = require('node:url');
      const mod = await import(pathToFileURL(PACKAGER_SCRIPT).href);
      const kp = generateAttestationKeypair();
      const bundleDir = path.join(tmp, 'api-bundle');

      const pkg = mod.packageSovereignAppliance({ outDir: bundleDir, sourceDir: ROOT, privateKeyPem: kp.privateKeyPem });
      assert.strictEqual(pkg.ok, true);
      assert.strictEqual(pkg.signed, true);
      assert.strictEqual(pkg.keyId, kp.keyId);

      const ver = mod.verifySovereignApplianceBundle({ bundleDir, publicKeyPem: kp.publicKeyPem, requireSignature: true });
      assert.strictEqual(ver.ok, true);
      assert.strictEqual(ver.status, 'PASSED');
      assert.strictEqual(ver.exitCode, 0);
      assert.strictEqual(ver.signature.verified, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('v2 Sovereign packager control: bundles all v2 Sovereign CLIs, benchmark, compliance-posture pack, portal docs, and CI templates with Ed25519-signed applianceCapabilities', () => {
    const tmp = makeTempDir('gt-w37d-v2-pos-');
    try {
      const kp = generateAttestationKeypair();
      const privPath = path.join(tmp, 'v2.priv.pem');
      const pubPath = path.join(tmp, 'v2.pub.pem');
      const bundleDir = path.join(tmp, 'v2-bundle');
      fs.writeFileSync(privPath, kp.privateKeyPem, 'utf8');
      fs.writeFileSync(pubPath, kp.publicKeyPem, 'utf8');

      const pkgRes = runPackager(['--out-dir', bundleDir, '--source-dir', ROOT, '--key', privPath, '--json']);
      assert.strictEqual(pkgRes.status, 0, `v2 package failed:\n${pkgRes.stderr}\n${pkgRes.stdout}`);
      const pkgJson = JSON.parse(pkgRes.stdout);
      assert.strictEqual(pkgJson.ok, true);
      assert.strictEqual(pkgJson.signed, true);
      assert.ok(pkgJson.applianceCapabilities, 'expected applianceCapabilities on package output');

      const manifest = JSON.parse(fs.readFileSync(path.join(bundleDir, 'release-manifest.json'), 'utf8'));
      const bundledPaths = new Set(manifest.files.map((f) => f.path));
      assert.strictEqual(bundledPaths.size, manifest.files.length, 'manifest.files must contain no duplicate paths');

      const expectedV2Binaries = [
        'bin/gatetest-agent-policy.js',
        'bin/gatetest-audit.js',
        'bin/gatetest-board-brief.js',
        'bin/gatetest-console.js',
        'bin/gatetest-cra-notify.js',
        'bin/gatetest-dataroom.js',
        'bin/gatetest-lsp.js',
        'bin/gatetest-notices.js',
        'bin/gatetest-oci-attest.js',
        'bin/gatetest-portal.js',
        'bin/gatetest-sovereign.js',
        'bin/gatetest-trend.js',
        'bin/gatetest-wp-certify.js',
      ];
      for (const binRel of expectedV2Binaries) {
        assert.ok(bundledPaths.has(binRel), `missing v2 CLI binary in bundle: ${binRel}`);
      }
      const bundledV2Binaries = manifest.applianceCapabilities.includedBinaries.filter((b) => expectedV2Binaries.includes(b));
      assert.deepStrictEqual(bundledV2Binaries, expectedV2Binaries);
      assert.strictEqual(bundledV2Binaries.length, expectedV2Binaries.length);
      assert.strictEqual(manifest.applianceCapabilities.binaryCount, manifest.applianceCapabilities.includedBinaries.length);

      for (const reqExtra of [
        'benchmarks/sovereign-suite-benchmark.mjs',
        'packs/compliance-posture/index.js',
        'packs/compliance-posture/pack.json',
        'docs/ops/sovereign-portal.md',
        'integrations/forgejo/sovereign-portal.yml',
        'integrations/github-actions/sovereign-portal.yml',
        'integrations/gitlab/sovereign-portal.gitlab-ci.yml',
      ]) {
        assert.ok(bundledPaths.has(reqExtra), `missing v2 asset in bundle: ${reqExtra}`);
      }
      for (const packId of ['ai-app-rescue', 'compliance-posture', 'tech-dd-license', 'wordpress-agency']) {
        assert.ok(manifest.applianceCapabilities.includedPacks.includes(packId), `missing pack in applianceCapabilities: ${packId}`);
      }
      assert.strictEqual(manifest.applianceCapabilities.packCount, manifest.applianceCapabilities.includedPacks.length);

      // Verify DSSE envelope binds applianceCapabilities under Ed25519 signature
      const dsse = JSON.parse(fs.readFileSync(path.join(bundleDir, 'release-manifest.dsse.json'), 'utf8'));
      const dsseStmt = JSON.parse(Buffer.from(dsse.payload, 'base64').toString('utf8'));
      assert.deepStrictEqual(dsseStmt.predicate.applianceCapabilities, manifest.applianceCapabilities);

      // Verify CLI --inspect enforces Ed25519 signature and offline smoke checks
      const inspRes = runPackager(['--inspect', bundleDir, '--pubkey', pubPath, '--require-signature', '--json']);
      assert.strictEqual(inspRes.status, 0, `inspect failed:\n${inspRes.stderr}\n${inspRes.stdout}`);
      const inspJson = JSON.parse(inspRes.stdout);
      assert.strictEqual(inspJson.ok, true);
      assert.strictEqual(inspJson.status, 'PASSED');
      assert.strictEqual(inspJson.signature.verified, true);
      assert.strictEqual(inspJson.smokeChecks.executablesVerified, true);
      assert.strictEqual(inspJson.smokeChecks.packsVerified, true);
      assert.deepStrictEqual(inspJson.applianceCapabilities, manifest.applianceCapabilities);

      // Execute newly bundled Sovereign CLI binaries offline from inside the extracted bundle
      for (const cliRel of ['bin/gatetest-portal.js', 'bin/gatetest-dataroom.js', 'bin/gatetest-notices.js', 'bin/gatetest-oci-attest.js']) {
        const helpRes = spawnSync(process.execPath, [path.join(bundleDir, ...cliRel.split('/')), '--help'], {
          cwd: bundleDir,
          encoding: 'utf8',
          timeout: 15000,
          env: {
            PATH: process.env.PATH || '',
            GATETEST_AIRGAP: '1',
            GATETEST_OFFLINE: '1',
            GATETEST_NO_TELEMETRY: '1',
          },
        });
        assert.strictEqual(helpRes.status, 0, `bundled ${cliRel} --help failed:\n${helpRes.stderr}\n${helpRes.stdout}`);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('v2 tamper control: forging applianceCapabilities in release-manifest.json fails closed (exit 1 BLOCKED)', () => {
    const tmp = makeTempDir('gt-w37d-v2-tamper-');
    try {
      const bundleDir = path.join(tmp, 'bundle');
      const pkgRes = runPackager(['--out-dir', bundleDir, '--source-dir', ROOT, '--json']);
      assert.strictEqual(pkgRes.status, 0, pkgRes.stderr);

      const manifestPath = path.join(bundleDir, 'release-manifest.json');
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      manifest.applianceCapabilities.includedPacks.push('forged-unbundled-pack');
      manifest.applianceCapabilities.packCount = manifest.applianceCapabilities.includedPacks.length;
      fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

      const verRes = runPackager(['--verify', bundleDir, '--json']);
      assert.strictEqual(verRes.status, 1, `expected exit 1 BLOCKED for forged applianceCapabilities, got ${verRes.status}`);
      const verJson = JSON.parse(verRes.stderr);
      assert.strictEqual(verJson.ok, false);
      assert.strictEqual(verJson.status, 'BLOCKED');
      assert.match(verJson.reason, /applianceCapabilities mismatch/i);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('v2 API smoke helper control: inspectSovereignApplianceBundle verifies signed bundle and blocks missing signature fail-closed', async () => {
    const tmp = makeTempDir('gt-w37d-v2-api-');
    try {
      const { pathToFileURL } = require('node:url');
      const mod = await import(pathToFileURL(PACKAGER_SCRIPT).href);
      const kp = generateAttestationKeypair();
      const signedDir = path.join(tmp, 'signed-bundle');
      const unsignedDir = path.join(tmp, 'unsigned-bundle');

      const pkg = mod.packageSovereignAppliance({ outDir: signedDir, sourceDir: ROOT, privateKeyPem: kp.privateKeyPem });
      assert.strictEqual(pkg.ok, true);
      assert.ok(pkg.applianceCapabilities.includedPacks.includes('compliance-posture'));
      assert.ok(pkg.applianceCapabilities.includedBinaries.includes('bin/gatetest-portal.js'));

      const insp = mod.inspectSovereignApplianceBundle({ bundleDir: signedDir, publicKeyPem: kp.publicKeyPem, requireSignature: true });
      assert.strictEqual(insp.ok, true);
      assert.strictEqual(insp.status, 'PASSED');
      assert.strictEqual(insp.signature.verified, true);
      assert.strictEqual(insp.smokeChecks.executablesVerified, true);
      assert.strictEqual(insp.smokeChecks.packsVerified, true);

      // Negative control: unsigned bundle with requireSignature fails closed
      mod.packageSovereignAppliance({ outDir: unsignedDir, sourceDir: ROOT });
      const blockedRes = mod.inspectSovereignApplianceBundle({ bundleDir: unsignedDir, publicKeyPem: kp.publicKeyPem, requireSignature: true });
      assert.strictEqual(blockedRes.ok, false);
      assert.strictEqual(blockedRes.status, 'BLOCKED');
      assert.strictEqual(blockedRes.exitCode, 1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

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

describe('Sovereign appliance bundle vendors the parsers the engine needs at runtime', () => {
  const { builtinModules } = require('node:module');
  const REQUIRE_RE = /require\(\s*(['"])([^'"\n]+)\1\s*\)/g;

  function buildBundle(tmp) {
    const out = path.join(tmp, 'bundle');
    const res = runPackager(['--out-dir', out, '--source-dir', ROOT, '--json']);
    assert.strictEqual(res.status, 0, `package failed:\n${res.stderr}\n${res.stdout}`);
    return { out, result: JSON.parse(res.stdout), manifest: JSON.parse(fs.readFileSync(path.join(out, 'release-manifest.json'), 'utf8')) };
  }

  // Static walk of literal require() calls from every bundled CLI; returns what cannot resolve inside the bundle.
  function unresolvedFromClis(bundle, manifest) {
    const unresolved = [];
    const seen = new Set();
    const bundled = new Set(manifest.files.map((f) => f.path));
    const walk = (rel) => {
      if (seen.has(rel) || !/\.(js|cjs)$/.test(rel)) return;
      seen.add(rel);
      const src = fs.readFileSync(path.join(bundle, ...rel.split('/')), 'utf8');
      for (const m of src.matchAll(REQUIRE_RE)) {
        const spec = m[2];
        if (spec.startsWith('node:') || builtinModules.includes(spec.split('/')[0])) continue;
        if (spec.startsWith('.')) {
          const base = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec));
          const hit = [base, `${base}.js`, `${base}.json`, `${base}/index.js`].find((c) => bundled.has(c));
          if (hit) walk(hit); else unresolved.push(`${rel} -> ${spec}`);
        } else {
          const pkg = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
          if (bundled.has(`node_modules/${pkg}/package.json`)) continue;
          // typescript is an allowed unresolved optional peer ONLY while the manifest records it as not bundled
          const rec = (manifest.vendoredPackages || []).find((p) => p.name === pkg);
          if (pkg === 'typescript' && rec && rec.vendored === false) continue;
          unresolved.push(`${rel} -> ${spec}`);
        }
      }
    };
    for (const bin of manifest.applianceCapabilities.includedBinaries) walk(bin);
    return { unresolved, visited: seen.size };
  }

  it('bundles acorn with its LICENSE and records every vendored parser in the manifest', () => {
    const tmp = makeTempDir('gt-vendor-parsers-');
    try {
      const { out, manifest } = buildBundle(tmp);
      const acorn = manifest.vendoredPackages.find((p) => p.name === 'acorn');
      assert.ok(acorn && acorn.vendored === true && /^\d+\.\d+\.\d+/.test(acorn.version) && acorn.license, 'acorn recorded as vendored');
      for (const f of ['node_modules/acorn/LICENSE', 'node_modules/acorn/dist/acorn.js', 'node_modules/acorn/package.json']) {
        assert.ok(manifest.files.some((e) => e.path === f), `${f} listed in the manifest`);
        assert.ok(fs.existsSync(path.join(out, f)), `${f} present in the bundle`);
      }
      const ts = manifest.vendoredPackages.find((p) => p.name === 'typescript');
      assert.ok(ts, 'typescript is always recorded');
      assert.strictEqual(ts.vendored, false, 'typescript is never bundled');
      assert.match(ts.reason, /not bundled/, 'an unbundled typescript states why');
      assert.ok(!fs.existsSync(path.join(out, 'node_modules', 'typescript')), 'no typescript in the bundle');
      assert.strictEqual(spawnSync(process.execPath, [PACKAGER_SCRIPT, '--verify', out, '--json'], { encoding: 'utf8', timeout: 45000 }).status, 0, 'vendored bundle still verifies');
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  it('every bundled CLI require graph resolves inside the bundle, not only --help', () => {
    const tmp = makeTempDir('gt-vendor-graph-');
    try {
      const { manifest, out } = buildBundle(tmp);
      const { unresolved, visited } = unresolvedFromClis(out, manifest);
      assert.ok(visited > 50, `walk reached ${visited} files`);
      assert.deepStrictEqual(unresolved, []);
      // probe control: with acorn removed from the manifest the same walk must report it missing
      const stripped = { ...manifest, files: manifest.files.filter((f) => !f.path.startsWith('node_modules/acorn/')) };
      assert.ok(unresolvedFromClis(out, stripped).unresolved.some((u) => u.endsWith('-> acorn')), 'the probe sees a missing parser');
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  it('the bundled gatetest-audit parses JS with the network blocked; without the vendored parser it reports parser_unavailable', () => {
    const tmp = makeTempDir('gt-vendor-run-');
    try {
      const { out } = buildBundle(tmp);
      const target = path.join(tmp, 'repo');
      fs.mkdirSync(target);
      fs.writeFileSync(path.join(target, 'index.js'), "'use strict';\nconst a = 1;\nmodule.exports = { a };\n");
      const env = { ...process.env, HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9', GATETEST_NO_TELEMETRY: '1' };
      const audit = () => {
        const dir = path.join(tmp, `report-${Math.random().toString(36).slice(2)}`);
        spawnSync(process.execPath, [path.join(out, 'bin', 'gatetest-audit.js'), target, '--profile=tech-dd-license', '--format=json', `--out-dir=${dir}`], { env, encoding: 'utf8', timeout: 60000 });
        return JSON.parse(fs.readFileSync(path.join(dir, 'report.json'), 'utf8'));
      };
      const ok = audit();
      assert.ok(ok.summary.filesScanned > 0);
      assert.ok(!JSON.stringify(ok.notChecked).includes('parser_unavailable'), 'no parser_unavailable with the vendored parsers');
      fs.rmSync(path.join(out, 'node_modules', 'acorn'), { recursive: true });
      const broken = audit();
      assert.ok(JSON.stringify(broken.notChecked).includes('parser_unavailable'), 'control: removing acorn reproduces the defect');
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  it('without typescript in the bundle a .ts/.tsx file is NOT CHECKED with a parser reason, never PASSED or a crash', () => {
    const tmp = makeTempDir('gt-vendor-ts-');
    try {
      const { out, manifest } = buildBundle(tmp);
      assert.ok(!fs.existsSync(path.join(out, 'node_modules', 'typescript')));
      const target = path.join(tmp, 'repo');
      fs.mkdirSync(target);
      fs.writeFileSync(path.join(target, 'a.ts'), 'export const a: number = 1;\n');
      fs.writeFileSync(path.join(target, 'b.tsx'), 'export const B = () => <div />;\n');
      const env = { ...process.env, GATETEST_NO_TELEMETRY: '1' };
      const dir = path.join(tmp, 'report-ts');
      const r = spawnSync(process.execPath, [path.join(out, 'bin', 'gatetest-audit.js'), target, '--profile=tech-dd-license', '--format=json', `--out-dir=${dir}`], { env, encoding: 'utf8', timeout: 60000 });
      assert.ok(!/TypeError|ReferenceError|Cannot find module|at .*\.js:\d+/.test(r.stderr), `no crash: ${r.stderr}`);
      const report = JSON.parse(fs.readFileSync(path.join(dir, 'report.json'), 'utf8'));
      const nc = JSON.stringify(report.notChecked);
      assert.ok(/a\.ts/.test(nc) && /b\.tsx/.test(nc), `both TS files are NOT CHECKED: ${nc}`);
      assert.ok(/parser_unavailable|typescript/.test(nc), 'with a parser reason');
      assert.strictEqual(report.verdict, 'NOT_CHECKED');
      // quiet control: the same bundle still parses plain JS
      fs.writeFileSync(path.join(target, 'ok.js'), "'use strict';\nmodule.exports = 1;\n");
      const ok = path.join(tmp, 'report-js');
      spawnSync(process.execPath, [path.join(out, 'bin', 'gatetest-audit.js'), path.join(tmp, 'repo'), '--profile=tech-dd-license', '--format=json', `--out-dir=${ok}`], { env, encoding: 'utf8', timeout: 60000 });
      assert.ok(!/ok\.js/.test(JSON.stringify(JSON.parse(fs.readFileSync(path.join(ok, 'report.json'), 'utf8')).notChecked)), 'ok.js is parsed');
      assert.ok(manifest.vendoredPackages.some((p) => p.name === 'typescript' && p.vendored === false));
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  it('NOT CHECKED (exit 2) when the engine is bundled but acorn is not installed in the source tree', () => {
    const tmp = makeTempDir('gt-vendor-missing-');
    try {
      const repo = path.join(tmp, 'repo');
      for (const dir of ['bin', 'benchmarks', 'src/core']) fs.mkdirSync(path.join(repo, ...dir.split('/')), { recursive: true });
      fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'gatetest', version: '3.0.0' }));
      fs.writeFileSync(path.join(repo, 'benchmarks', 'sovereign-suite-benchmark.mjs'), 'export default {};\n');
      fs.writeFileSync(path.join(repo, 'bin', 'gatetest-sovereign.js'), '#!/usr/bin/env node\n', { mode: 0o755 });
      fs.writeFileSync(path.join(repo, 'src', 'core', 'parse-index.js'), "module.exports = require('acorn');\n");
      const res = runPackager(['--out-dir', path.join(tmp, 'bundle'), '--source-dir', repo, '--json']);
      assert.strictEqual(res.status, 2, res.stdout + res.stderr);
      assert.match(JSON.parse(res.stderr).reason, /Required parser package "acorn" is not installed/);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
});
