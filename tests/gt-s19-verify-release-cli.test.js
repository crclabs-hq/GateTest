'use strict';
// GT-S.19: End-to-end CLI and library tests for `gatetest verify-release`.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { parseArgs, runVerifyRelease } = require('../src/core/verify-release-cli');
const { buildSha256SumsManifest, hashFileSha256, sha256Hex } = require('../src/core/release-integrity-verifier');

const REPO_ROOT = path.resolve(__dirname, '..');
const BIN = path.join(REPO_ROOT, 'bin', 'gatetest.js');
const genKeyPair = () => crypto.generateKeyPairSync('ed25519', {
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const signText = (text, privPem) => crypto.sign(null, Buffer.from(text, 'utf8'), privPem).toString('base64');
const runCli = (args, cwd = REPO_ROOT) => spawnSync(process.execPath, [BIN, 'verify-release', ...args], {
  cwd, encoding: 'utf8', env: { PATH: process.env.PATH, GATETEST_NO_TELEMETRY: '1' },
});
const makeTempDir = (prefix = 'gt-s19-cli-') => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const makeSbom = (components, meta = { name: 'gatetest', version: '1.64.1' }) => ({
  bomFormat: 'CycloneDX', specVersion: '1.5', version: 1,
  metadata: { component: { name: meta.name, version: meta.version, 'bom-ref': `pkg:npm/${meta.name}@${meta.version}` } },
  components,
});

function createSignedBundle(opts = {}) {
  const dir = makeTempDir();
  const keys = genKeyPair();
  const artifactRel = opts.artifactRel || 'dist/gatetest-release.tgz';
  const artifactBytes = opts.artifactBytes || Buffer.from('gatetest-release-tarball-binary-payload-v1.64.1\0\x01\x02\n');
  const sbomRel = opts.sbomRel === undefined ? 'sbom.cdx.json' : opts.sbomRel;
  const sbomObj = opts.sbomObj || makeSbom([
    { name: 'gatetest-tarball', version: '1.64.1', purl: 'pkg:generic/gatetest-release@1.64.1', 'bom-ref': 'artifact:tarball', hashes: [{ alg: 'SHA-256', content: sha256Hex(artifactBytes) }] },
  ]);
  const writeRel = (rel, data) => {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, data);
    return full;
  };
  const artifactPath = writeRel(artifactRel, artifactBytes);
  const manifestInput = { [artifactRel]: artifactBytes };
  let sbomPath = null;
  if (sbomRel) {
    const sbomBytes = Buffer.from(`${JSON.stringify(sbomObj, null, 2)}\n`, 'utf8');
    sbomPath = writeRel(sbomRel, sbomBytes);
    if (opts.includeSbomInSums !== false) manifestInput[sbomRel] = sbomBytes;
  }
  const manifestText = buildSha256SumsManifest(manifestInput);
  const sumsPath = path.join(dir, 'SHA256SUMS');
  const sigPath = path.join(dir, 'SHA256SUMS.sig');
  const pubkeyPath = path.join(dir, 'release.pub.pem');
  const privkeyPath = path.join(dir, 'release.priv.pem');
  fs.writeFileSync(sumsPath, manifestText, 'utf8');
  fs.writeFileSync(sigPath, `${signText(manifestText, keys.privateKey)}\n`, 'utf8');
  fs.writeFileSync(pubkeyPath, keys.publicKey, 'utf8');
  fs.writeFileSync(privkeyPath, keys.privateKey, 'utf8');
  return {
    dir, keys, artifactRel, artifactPath, sbomRel, sbomPath, sumsPath, sigPath, pubkeyPath, privkeyPath, manifestText,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

describe('GT-S.19 gatetest verify-release CLI', () => {
  it('positive control: passes via runVerifyRelease and CLI subprocess with valid --json and --help', () => {
    const b = createSignedBundle();
    try {
      const lib = runVerifyRelease({ dir: b.dir, pubkey: b.pubkeyPath });
      assert.equal(lib.status, 'PASSED');
      assert.equal(lib.exitCode, 0);
      assert.equal(lib.ok, true);
      assert.equal(lib.entriesChecked, 2);
      assert.equal(lib.sbomPath, 'sbom.cdx.json');

      const cli = runCli(['--dir', b.dir, '--pubkey', b.pubkeyPath, '--json']);
      assert.equal(cli.status, 0, cli.stderr);
      const parsed = JSON.parse(cli.stdout);
      assert.equal(parsed.status, 'PASSED');
      assert.equal(parsed.ok, true);
      assert.equal(parsed.entriesChecked, 2);
      assert.equal(parsed.sbomPath, 'sbom.cdx.json');
      assert.deepEqual(parsed.violations, []);

      const inferred = runCli(['--sums', b.sumsPath, '--pubkey', b.pubkeyPath, '--sbom', 'sbom.cdx.json']);
      assert.equal(inferred.status, 0, inferred.stderr);
      assert.match(inferred.stdout, /PASSED/);

      const help = runCli(['--help']);
      assert.equal(help.status, 0);
      assert.match(help.stdout, /Usage: gatetest verify-release/);
    } finally { b.cleanup(); }
  });

  it('negative control 1: 1-byte tampered artifact exits 1 BLOCKED with digest mismatch', () => {
    const b = createSignedBundle();
    try {
      const buf = fs.readFileSync(b.artifactPath);
      buf[0] ^= 0x01;
      fs.writeFileSync(b.artifactPath, buf);
      const cli = runCli(['--dir', b.dir, '--pubkey', b.pubkeyPath, '--json']);
      assert.equal(cli.status, 1);
      const parsed = JSON.parse(cli.stdout);
      assert.equal(parsed.status, 'BLOCKED');
      assert.ok(parsed.violations.some((v) => v.code === 'digest-mismatch' && /mismatch/i.test(v.message)));
    } finally { b.cleanup(); }
  });

  it('negative control 2: tampered manifest, forged signature, and wrong public key exit 1 BLOCKED', () => {
    const b = createSignedBundle();
    try {
      const otherKeys = genKeyPair();
      const wrongPub = path.join(b.dir, 'wrong.pub.pem');
      fs.writeFileSync(wrongPub, otherKeys.publicKey, 'utf8');
      assert.equal(runCli(['--dir', b.dir, '--pubkey', wrongPub, '--json']).status, 1);

      const forgedSig = path.join(b.dir, 'forged.sig');
      fs.writeFileSync(forgedSig, signText(b.manifestText, otherKeys.privateKey), 'utf8');
      const rForged = runCli(['--dir', b.dir, '--sig', forgedSig, '--pubkey', b.pubkeyPath, '--json']);
      assert.equal(rForged.status, 1);
      assert.ok(JSON.parse(rForged.stdout).violations.some((v) => v.code === 'invalid-signature'));

      fs.appendFileSync(b.sumsPath, '# tampered\n', 'utf8');
      const rManifest = runVerifyRelease({ dir: b.dir, pubkey: b.pubkeyPath });
      assert.equal(rManifest.status, 'BLOCKED');
      assert.equal(rManifest.exitCode, 1);
    } finally { b.cleanup(); }
  });

  it('negative control 3: tampered SBOM, missing SBOM, and uncovered SBOM exit 1 BLOCKED', () => {
    const b1 = createSignedBundle();
    const b2 = createSignedBundle({ includeSbomInSums: false });
    try {
      fs.appendFileSync(b1.sbomPath, ' ', 'utf8');
      assert.equal(runCli(['--dir', b1.dir, '--pubkey', b1.pubkeyPath, '--json']).status, 1);
      fs.unlinkSync(b1.sbomPath);
      const missing = runCli(['--dir', b1.dir, '--pubkey', b1.pubkeyPath, '--json']);
      assert.equal(missing.status, 1);
      assert.equal(JSON.parse(missing.stdout).status, 'BLOCKED');

      const uncovered = runCli(['--dir', b2.dir, '--pubkey', b2.pubkeyPath, '--sbom', 'sbom.cdx.json', '--json']);
      assert.equal(uncovered.status, 1);
      assert.ok(JSON.parse(uncovered.stdout).violations.some((v) => v.code === 'sbom-not-in-sha256sums'));
    } finally { b1.cleanup(); b2.cleanup(); }
  });

  it('negative control 4: symlink attacks on --sums, --sig, --pubkey, --sbom, --dir, and covered artifact fail closed', () => {
    const b = createSignedBundle();
    const linkDir = makeTempDir('gt-s19-links-');
    try {
      const mkLink = (name, target) => { const p = path.join(linkDir, name); fs.symlinkSync(target, p); return p; };
      for (const args of [
        ['--dir', b.dir, '--sums', mkLink('SHA256SUMS', b.sumsPath), '--sig', b.sigPath, '--pubkey', b.pubkeyPath],
        ['--dir', b.dir, '--sums', b.sumsPath, '--sig', mkLink('SHA256SUMS.sig', b.sigPath), '--pubkey', b.pubkeyPath],
        ['--dir', b.dir, '--pubkey', mkLink('pub.pem', b.pubkeyPath)],
        ['--dir', b.dir, '--pubkey', b.pubkeyPath, '--sbom', mkLink('sbom.cdx.json', b.sbomPath)],
        ['--dir', mkLink('reldir', b.dir), '--sums', b.sumsPath, '--sig', b.sigPath, '--pubkey', b.pubkeyPath],
      ]) {
        const res = runCli([...args, '--json']);
        assert.notEqual(res.status, 0);
        assert.equal(JSON.parse(res.stdout).status, 'BLOCKED');
      }
      const decoy = path.join(linkDir, 'decoy.tgz');
      fs.copyFileSync(b.artifactPath, decoy);
      fs.unlinkSync(b.artifactPath);
      fs.symlinkSync(decoy, b.artifactPath);
      const artLink = runCli(['--dir', b.dir, '--pubkey', b.pubkeyPath, '--json']);
      assert.equal(artLink.status, 1);
      assert.ok(JSON.parse(artLink.stdout).violations.some((v) => v.code === 'artifact-symlink'));
    } finally { b.cleanup(); fs.rmSync(linkDir, { recursive: true, force: true }); }
  });

  it('negative control 5: private key passed to --pubkey fails closed with exit 1 BLOCKED', () => {
    const b = createSignedBundle();
    try {
      const cli = runCli(['--dir', b.dir, '--pubkey', b.privkeyPath, '--json']);
      assert.equal(cli.status, 1);
      assert.ok(JSON.parse(cli.stdout).violations.some((v) => v.code === 'verifier-refuses-private-key'));
    } finally { b.cleanup(); }
  });

  it('negative control 6: missing --pubkey, unknown flag, missing value, and missing --dir exit 2 NOT CHECKED', () => {
    const b = createSignedBundle();
    try {
      assert.throws(() => parseArgs(['--bogus']), /Unknown option/);
      assert.throws(() => parseArgs(['--pubkey']), /requires a value/);
      assert.equal(runCli(['--dir', b.dir]).status, 2);
      assert.equal(runCli(['--dir', b.dir, '--pubkey', b.pubkeyPath, '--bogus-flag']).status, 2);
      const missingDir = runCli(['--dir', path.join(b.dir, 'does-not-exist'), '--pubkey', b.pubkeyPath, '--json']);
      assert.equal(missingDir.status, 2);
      assert.equal(JSON.parse(missingDir.stdout).status, 'NOT CHECKED');
    } finally { b.cleanup(); }
  });

  it('real-repo smoke: signs real package.json and bin/gatetest.js, passes clean, blocks on 1-byte tamper', () => {
    const dir = makeTempDir('gt-s19-real-');
    try {
      const pkgSrc = path.join(REPO_ROOT, 'package.json');
      const binSrc = path.join(REPO_ROOT, 'bin', 'gatetest.js');
      const pkg = JSON.parse(fs.readFileSync(pkgSrc, 'utf8'));
      fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
      fs.copyFileSync(pkgSrc, path.join(dir, 'package.json'));
      fs.copyFileSync(binSrc, path.join(dir, 'bin', 'gatetest.js'));
      const sbom = makeSbom([
        { name: 'package-manifest', version: pkg.version, purl: `pkg:generic/package.json@${pkg.version}`, 'bom-ref': 'file:package.json', hashes: [{ alg: 'SHA-256', content: hashFileSha256(pkgSrc) }] },
        { name: 'gatetest-cli', version: pkg.version, purl: `pkg:generic/bin-gatetest.js@${pkg.version}`, 'bom-ref': 'file:bin/gatetest.js', hashes: [{ alg: 'SHA-256', content: hashFileSha256(binSrc) }] },
      ], { name: pkg.name, version: pkg.version });
      const sbomBytes = Buffer.from(`${JSON.stringify(sbom, null, 2)}\n`, 'utf8');
      fs.writeFileSync(path.join(dir, 'sbom.cdx.json'), sbomBytes);
      const manifest = buildSha256SumsManifest({ 'package.json': { filePath: path.join(dir, 'package.json') }, 'bin/gatetest.js': { filePath: path.join(dir, 'bin', 'gatetest.js') }, 'sbom.cdx.json': sbomBytes });
      const keys = genKeyPair();
      fs.writeFileSync(path.join(dir, 'SHA256SUMS'), manifest, 'utf8');
      fs.writeFileSync(path.join(dir, 'SHA256SUMS.sig'), signText(manifest, keys.privateKey), 'utf8');
      fs.writeFileSync(path.join(dir, 'pub.pem'), keys.publicKey, 'utf8');

      const clean = runCli(['--dir', dir, '--pubkey', path.join(dir, 'pub.pem'), '--json']);
      assert.equal(clean.status, 0, clean.stderr);
      assert.equal(JSON.parse(clean.stdout).entriesChecked, 3);

      const binCopy = path.join(dir, 'bin', 'gatetest.js');
      const bytes = fs.readFileSync(binCopy);
      bytes[10] ^= 0x01;
      fs.writeFileSync(binCopy, bytes);
      const tampered = runCli(['--dir', dir, '--pubkey', path.join(dir, 'pub.pem'), '--json']);
      assert.equal(tampered.status, 1);
      assert.ok(JSON.parse(tampered.stdout).violations.some((v) => v.code === 'digest-mismatch' && v.path === 'bin/gatetest.js'));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
