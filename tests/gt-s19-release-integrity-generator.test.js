'use strict';

// GT-S.19 (ADR-015 section 4): Control-pair, determinism, and round-trip CLI tests
// for scripts/release/generate-release-integrity.js and `npm-release.js integrity`
// verified directly by src/core/release-integrity-verifier.js and `gatetest verify-release`.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  generateReleaseIntegrity,
  resolveDeterministicTimestamp,
  DEFAULT_DETERMINISTIC_TIMESTAMP,
} = require('../scripts/release/generate-release-integrity');
const npmRelease = require('../scripts/release/npm-release');
const {
  verifyReleaseBundle,
  validateCycloneDxSbom,
} = require('../src/core/release-integrity-verifier');
const { validateSbomDocument } = require('../src/core/sbom-ntia-validator');

const REPO_ROOT = path.resolve(__dirname, '..');
const BIN_GATETEST = path.join(REPO_ROOT, 'bin', 'gatetest.js');
const NPM_RELEASE_CLI = path.join(REPO_ROOT, 'scripts', 'release', 'npm-release.js');

const genEphemeralEd25519 = () => crypto.generateKeyPairSync('ed25519', {
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

const runVerifyReleaseCli = (args) => spawnSync(process.execPath, [BIN_GATETEST, 'verify-release', ...args], {
  cwd: REPO_ROOT,
  encoding: 'utf8',
  env: { PATH: process.env.PATH, GATETEST_NO_TELEMETRY: '1' },
});

const runNpmReleaseIntegrityCli = (args, extraEnv = {}) => {
  const cleanEnv = { PATH: process.env.PATH, GATETEST_NO_TELEMETRY: '1', ...extraEnv };
  return spawnSync(process.execPath, [NPM_RELEASE_CLI, 'integrity', ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: cleanEnv,
  });
};

describe('GT-S.19 release integrity bundle generator + verify-release round-trip', () => {
  it('positive control: generates real CycloneDX 1.6 SBOM + SHA256SUMS + Ed25519 sig and passes verifier + CLI', () => {
    withTempDir('gt-s19-gen-pos-', (tmp) => {
      const bundleDir = path.join(tmp, 'bundle');
      const keys = genEphemeralEd25519();
      const privPath = path.join(tmp, 'ephemeral.priv.pem');
      const pubPath = path.join(tmp, 'ephemeral.pub.pem');
      fs.writeFileSync(privPath, keys.privateKey, { mode: 0o600 });
      fs.writeFileSync(pubPath, keys.publicKey, { mode: 0o644 });

      const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
      const genCli = runNpmReleaseIntegrityCli([
        '--dir', REPO_ROOT,
        '--artifact', 'package.json',
        '--artifact', 'bin/gatetest.js',
        '--out-dir', bundleDir,
        '--key', privPath,
        '--json',
      ]);
      assert.equal(genCli.status, 0, genCli.stderr || genCli.stdout);
      const gen = JSON.parse(genCli.stdout);
      assert.equal(gen.ok, true);
      assert.equal(gen.status, 'PASSED');
      assert.equal(gen.signed, true);
      assert.equal(gen.signatureStatus, 'SIGNED');
      assert.equal(gen.artifactCount, 2);
      assert.equal(gen.manifestEntryCount, 3);
      assert.ok(gen.sbomComponentCount >= 50, `expected real package-lock components, got ${gen.sbomComponentCount}`);
      assert.deepEqual(gen.sbomParsedLockfiles, ['package-lock.json']);

      const bomText = fs.readFileSync(path.join(bundleDir, 'bom.cdx.json'), 'utf8');
      const bom = JSON.parse(bomText);
      assert.equal(bom.bomFormat, 'CycloneDX');
      assert.equal(bom.specVersion, '1.6');
      assert.equal(bom.metadata.component.name, pkg.name);
      assert.equal(bom.metadata.component.version, pkg.version);
      assert.equal(bom.metadata.timestamp, DEFAULT_DETERMINISTIC_TIMESTAMP);
      assert.equal(validateSbomDocument(bomText, 'bom.cdx.json').findings.filter((f) => f.severity === 'error').length, 0);

      // Direct library verification via src/core/release-integrity-verifier.js
      const libRes = verifyReleaseBundle({
        manifestText: fs.readFileSync(path.join(bundleDir, 'SHA256SUMS'), 'utf8'),
        signatureBase64: fs.readFileSync(path.join(bundleDir, 'SHA256SUMS.sig'), 'utf8'),
        publicKeyPem: keys.publicKey,
        rootDir: bundleDir,
      });
      assert.equal(libRes.status, 'PASSED');
      assert.equal(libRes.ok, true);
      assert.equal(libRes.sbomPath, 'bom.cdx.json');
      assert.equal(libRes.checksums.verifiedCount, 3);
      assert.deepEqual(libRes.violations, []);

      // End-to-end verification via `gatetest verify-release` CLI
      const verifyCli = runVerifyReleaseCli(['--dir', bundleDir, '--pubkey', pubPath, '--json']);
      assert.equal(verifyCli.status, 0, verifyCli.stderr || verifyCli.stdout);
      const verified = JSON.parse(verifyCli.stdout);
      assert.equal(verified.status, 'PASSED');
      assert.equal(verified.ok, true);
      assert.equal(verified.signatureVerified, true);
      assert.equal(verified.entriesChecked, 3);
      assert.equal(verified.sbomPath, 'bom.cdx.json');
      assert.equal(verified.sbomComponents, gen.sbomComponentCount);
      assert.deepEqual(verified.violations, []);
    });
  });

  it('negative controls: 1-byte tamper of artifact, SBOM, or signature is BLOCKED by verifier and CLI', () => {
    withTempDir('gt-s19-gen-tamper-', (tmp) => {
      const bundleDir = path.join(tmp, 'bundle');
      const keys = genEphemeralEd25519();
      const pubPath = path.join(tmp, 'pub.pem');
      fs.writeFileSync(pubPath, keys.publicKey, 'utf8');

      npmRelease.runIntegrity({
        projectRoot: REPO_ROOT,
        artifacts: ['package.json', 'bin/gatetest.js'],
        outDir: bundleDir,
        privateKeyPem: keys.privateKey,
      });

      // 1. Tamper 1 byte of artifact -> BLOCKED (digest-mismatch)
      const binFile = path.join(bundleDir, 'bin', 'gatetest.js');
      const origBin = fs.readFileSync(binFile);
      const badBin = Buffer.from(origBin);
      badBin[0] ^= 0x01;
      fs.writeFileSync(binFile, badBin);
      const rArtCli = runVerifyReleaseCli(['--dir', bundleDir, '--pubkey', pubPath, '--json']);
      assert.equal(rArtCli.status, 1);
      assert.ok(JSON.parse(rArtCli.stdout).violations.some((v) => v.code === 'digest-mismatch' && v.path === 'bin/gatetest.js'));
      fs.writeFileSync(binFile, origBin);

      // 2. Tamper 1 byte of CycloneDX SBOM -> BLOCKED (digest-mismatch)
      const sbomFile = path.join(bundleDir, 'bom.cdx.json');
      const origSbom = fs.readFileSync(sbomFile);
      const badSbom = Buffer.from(origSbom);
      badSbom[badSbom.length - 2] ^= 0x01;
      fs.writeFileSync(sbomFile, badSbom);
      const rSbomCli = runVerifyReleaseCli(['--dir', bundleDir, '--pubkey', pubPath, '--json']);
      assert.equal(rSbomCli.status, 1);
      assert.ok(JSON.parse(rSbomCli.stdout).violations.some((v) => v.code === 'digest-mismatch' && v.path === 'bom.cdx.json'));
      fs.writeFileSync(sbomFile, origSbom);

      // 3. Tamper 1 byte of detached signature -> BLOCKED (invalid-signature)
      const sigFile = path.join(bundleDir, 'SHA256SUMS.sig');
      const origSigBytes = Buffer.from(fs.readFileSync(sigFile, 'utf8').trim(), 'base64');
      origSigBytes[0] ^= 0x01;
      fs.writeFileSync(sigFile, `${origSigBytes.toString('base64')}\n`, 'utf8');
      const rSigCli = runVerifyReleaseCli(['--dir', bundleDir, '--pubkey', pubPath, '--json']);
      assert.equal(rSigCli.status, 1);
      assert.ok(JSON.parse(rSigCli.stdout).violations.some((v) => v.code === 'invalid-signature'));
    });
  });

  it('negative controls: --sign without key, non-Ed25519/public key, symlinked key/artifact, and missing lockfile fail closed', () => {
    withTempDir('gt-s19-gen-fail-', (tmp) => {
      const outDir = path.join(tmp, 'no-key-out');
      const noKeyCli = runNpmReleaseIntegrityCli([
        '--dir', REPO_ROOT, '--artifact', 'package.json', '--out-dir', outDir, '--sign', '--json',
      ], { GATETEST_RELEASE_SIGNING_KEY: '' });
      assert.equal(noKeyCli.status, 1);
      const parsed = JSON.parse(noKeyCli.stdout);
      assert.equal(parsed.status, 'BLOCKED');
      assert.equal(parsed.code, 'signing-key-missing');
      assert.equal(fs.existsSync(outDir), false, 'fail-closed: must not create output files when signing key is missing');

      // Refuses public key passed as signing key
      const keys = genEphemeralEd25519();
      assert.throws(() => generateReleaseIntegrity({
        projectRoot: REPO_ROOT,
        artifacts: ['package.json'],
        outDir: path.join(tmp, 'pub-as-priv'),
        privateKeyPem: keys.publicKey,
      }), /Invalid Ed25519 private key|must be an Ed25519 private key/);

      // Refuses symlinked private key file
      const realKey = path.join(tmp, 'real.priv.pem');
      const linkKey = path.join(tmp, 'link.priv.pem');
      fs.writeFileSync(realKey, keys.privateKey, { mode: 0o600 });
      fs.symlinkSync(realKey, linkKey);
      assert.throws(() => generateReleaseIntegrity({
        projectRoot: REPO_ROOT,
        artifacts: ['package.json'],
        outDir: path.join(tmp, 'sym-key-out'),
        privateKeyPath: linkKey,
      }), /Unable to read Ed25519 signing key/);

      // Refuses symlinked artifact inside artifactDir
      const artDir = path.join(tmp, 'arts');
      fs.mkdirSync(artDir);
      fs.writeFileSync(path.join(tmp, 'outside.txt'), 'secret');
      fs.symlinkSync(path.join(tmp, 'outside.txt'), path.join(artDir, 'escape.txt'));
      assert.throws(() => generateReleaseIntegrity({
        projectRoot: REPO_ROOT,
        artifactDir: artDir,
      }), /Refusing symlink artifact/);

      // Missing lockfile project -> honest NOT CHECKED (exit 2), never fabricates empty SBOM
      const emptyProj = path.join(tmp, 'empty-proj');
      const emptyOut = path.join(tmp, 'empty-out');
      fs.mkdirSync(emptyProj);
      fs.writeFileSync(path.join(emptyProj, 'package.json'), '{"name":"empty","version":"1.0.0"}');
      const noLockCli = runNpmReleaseIntegrityCli([
        '--dir', emptyProj, '--artifact', 'package.json', '--out-dir', emptyOut, '--json',
      ]);
      assert.equal(noLockCli.status, 2);
      assert.equal(JSON.parse(noLockCli.stdout).status, 'NOT CHECKED');
      assert.equal(fs.existsSync(emptyOut), false);
    });
  });

  it('determinism & unsigned honesty: two runs produce byte-identical SHA256SUMS, bom.cdx.json, and SHA256SUMS.sig', () => {
    withTempDir('gt-s19-gen-det-', (tmp) => {
      const keys = genEphemeralEd25519();
      const outA = path.join(tmp, 'run-a');
      const outB = path.join(tmp, 'run-b');
      const env = { SOURCE_DATE_EPOCH: '1765756800' };
      assert.equal(resolveDeterministicTimestamp({ env }), '2025-12-15T00:00:00.000Z');

      const a = generateReleaseIntegrity({
        projectRoot: REPO_ROOT,
        artifacts: ['package.json', 'bin/gatetest.js'],
        outDir: outA,
        privateKeyPem: keys.privateKey,
        env,
      });
      const b = generateReleaseIntegrity({
        projectRoot: REPO_ROOT,
        artifacts: ['bin/gatetest.js', 'package.json'],
        outDir: outB,
        privateKeyPem: keys.privateKey,
        env,
      });
      assert.equal(a.manifestText, b.manifestText);
      assert.equal(a.sbomText, b.sbomText);
      assert.equal(a.signatureBase64, b.signatureBase64);
      assert.equal(fs.readFileSync(path.join(outA, 'SHA256SUMS'), 'utf8'), fs.readFileSync(path.join(outB, 'SHA256SUMS'), 'utf8'));
      assert.equal(fs.readFileSync(path.join(outA, 'bom.cdx.json'), 'utf8'), fs.readFileSync(path.join(outB, 'bom.cdx.json'), 'utf8'));
      assert.equal(fs.readFileSync(path.join(outA, 'SHA256SUMS.sig'), 'utf8'), fs.readFileSync(path.join(outB, 'SHA256SUMS.sig'), 'utf8'));

      // Re-run in-place on outA stays byte-identical (excludes generated SHA256SUMS / sig / bom.cdx.json)
      const c = generateReleaseIntegrity({
        projectRoot: REPO_ROOT,
        artifactDir: outA,
        privateKeyPem: keys.privateKey,
        env,
      });
      assert.equal(c.manifestText, a.manifestText);
      assert.equal(c.sbomText, a.sbomText);

      // Unsigned mode omits SHA256SUMS.sig and reports signatureStatus: NOT CHECKED
      const unsignedDir = path.join(tmp, 'unsigned');
      const unsigned = generateReleaseIntegrity({
        projectRoot: REPO_ROOT,
        artifacts: ['package.json'],
        outDir: unsignedDir,
        env: {},
      });
      assert.equal(unsigned.signed, false);
      assert.equal(unsigned.signatureStatus, 'NOT CHECKED');
      assert.equal(unsigned.sigPath, null);
      assert.equal(fs.existsSync(path.join(unsignedDir, 'SHA256SUMS.sig')), false);
      assert.equal(fs.existsSync(path.join(unsignedDir, 'SHA256SUMS')), true);
      assert.equal(fs.existsSync(path.join(unsignedDir, 'bom.cdx.json')), true);
    });
  });

  it('SBOM hash validation control pair: accepts SHA-256/384/512, rejects malformed SHA-512 and weak SHA-1', () => {
    const base = (hashes) => ({
      bomFormat: 'CycloneDX',
      specVersion: '1.6',
      version: 1,
      metadata: { component: { name: 'demo', version: '1.0.0', 'bom-ref': 'root' } },
      components: [{ name: 'pkg', version: '1.0.0', purl: 'pkg:npm/pkg@1.0.0', 'bom-ref': 'pkg:npm/pkg@1.0.0', hashes }],
    });
    assert.equal(validateCycloneDxSbom(base([{ alg: 'SHA-512', content: 'a'.repeat(128) }])).status, 'PASSED');
    assert.equal(validateCycloneDxSbom(base([{ alg: 'SHA-384', content: 'b'.repeat(96) }])).status, 'PASSED');
    assert.equal(validateCycloneDxSbom(base([{ alg: 'SHA-256', content: 'c'.repeat(64) }])).status, 'PASSED');
    assert.ok(validateCycloneDxSbom(base([{ alg: 'SHA-512', content: 'deadbeef' }])).violations.some((v) => v.code === 'sbom-invalid-component-hash'));
    assert.ok(validateCycloneDxSbom(base([{ alg: 'SHA-1', content: 'd'.repeat(40) }])).violations.some((v) => v.code === 'sbom-missing-component-hash'));
  });
});
