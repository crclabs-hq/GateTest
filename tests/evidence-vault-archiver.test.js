'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { generateAttestationKeypair, IN_TOTO_STATEMENT_TYPE } = require('../src/core/merge-attestation');
const { VAULT_PREDICATE_TYPE, INDEX_FILE, DSSE_FILE, ARTIFACTS_DIR, computeMerkleRoot, sealEvidenceVault, verifyEvidenceVault } = require('../src/core/evidence-vault-archiver');
const CLI_BIN = path.resolve(__dirname, '../bin/gatetest-evidence-vault.js');
const FIXED_NOW = '2026-11-28T14:00:00.000Z';
const seedAuditDir = (dir) => {
  fs.mkdirSync(path.join(dir, 'reports'), { recursive: true }); fs.mkdirSync(path.join(dir, 'sbom'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'reports', 'audit.json'), '{"verdict":"PASSED","findings":[]}\n');
  fs.writeFileSync(path.join(dir, 'sbom', 'bom.cdx.json'), '{"bomFormat":"CycloneDX","specVersion":"1.6"}\n');
  fs.writeFileSync(path.join(dir, 'summary.txt'), 'sovereign audit summary\n');
};

describe('evidence-vault-archiver: 7-year regulatory archiver & Merkle verifier', () => {
  const temps = [];
  const mkDir = (p) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); temps.push(d); return d; };
  const mkSealed = (p, opts = {}) => {
    const inDir = mkDir(`${p}-in-`); const outDir = path.join(mkDir(`${p}-out-`), 'vault');
    seedAuditDir(inDir); return { inDir, outDir, sealed: sealEvidenceVault({ inDir, outDir, now: FIXED_NOW, ...opts }) };
  };
  after(() => { for (const d of temps) fs.rmSync(d, { recursive: true, force: true }); });

  it('1. positive control: seals 7-year signed Ed25519 DSSE vault and verifies PASSED', () => {
    const keys = generateAttestationKeypair();
    const { outDir, sealed } = mkSealed('gt-va-pos', { org: 'Acme Bank', signKeyPem: keys.privateKeyPem });
    assert.equal(sealed.verdict, 'PASSED'); assert.equal(sealed.exitCode, 0); assert.equal(sealed.fileCount, 3);
    assert.equal(sealed.retentionYears, 7); assert.equal(sealed.retainUntil, '2033-11-28T14:00:00.000Z');
    assert.equal(sealed.signed, true); assert.equal(sealed.keyId, keys.keyId);
    const stmt = JSON.parse(Buffer.from(JSON.parse(fs.readFileSync(path.join(outDir, DSSE_FILE), 'utf8')).payload, 'base64').toString('utf8'));
    assert.equal(stmt._type, IN_TOTO_STATEMENT_TYPE); assert.equal(stmt.predicateType, VAULT_PREDICATE_TYPE);
    const ver = verifyEvidenceVault({ vaultDir: outDir, verifyPubPem: keys.publicKeyPem, requireSignature: true });
    assert.equal(ver.verdict, 'PASSED'); assert.equal(ver.exitCode, 0); assert.equal(ver.signature.verified, true);
    assert.deepEqual(ver.findings, []); assert.equal(ver.verifiedFiles.length, 3);
  });
  it('2. determinism control: identical inputs and timestamp produce identical Merkle root and index', () => {
    const inDir = mkDir('gt-va-det-in-'); seedAuditDir(inDir);
    const out1 = path.join(mkDir('gt-va-det-1-'), 'v'); const out2 = path.join(mkDir('gt-va-det-2-'), 'v');
    const r1 = sealEvidenceVault({ inDir, outDir: out1, org: 'Bank', now: FIXED_NOW });
    const r2 = sealEvidenceVault({ inDir, outDir: out2, org: 'Bank', now: FIXED_NOW });
    assert.equal(r1.merkleRootSha256, r2.merkleRootSha256);
    assert.equal(r1.merkleRootSha256, computeMerkleRoot(r1.index.files));
    assert.equal(fs.readFileSync(path.join(out1, INDEX_FILE), 'utf8'), fs.readFileSync(path.join(out2, INDEX_FILE), 'utf8'));
  });
  it('3. walk-excludes control: skips excluded dirs while preserving nested audit files', () => {
    const inDir = mkDir('gt-va-exc-in-'); const outDir = path.join(mkDir('gt-va-exc-out-'), 'vault'); seedAuditDir(inDir);
    fs.mkdirSync(path.join(inDir, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(inDir, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n');
    fs.mkdirSync(path.join(inDir, '.git'), { recursive: true }); fs.writeFileSync(path.join(inDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    const sealed = sealEvidenceVault({ inDir, outDir, now: FIXED_NOW });
    assert.equal(sealed.verdict, 'PASSED'); assert.equal(sealed.fileCount, 3);
    assert.equal(fs.existsSync(path.join(outDir, ARTIFACTS_DIR, 'node_modules')), false);
    assert.equal(fs.existsSync(path.join(outDir, ARTIFACTS_DIR, '.git')), false);
  });
  it('4. byte-tamper control: mutating 1 byte emits BLOCKED with vault-file-hash-mismatch', () => {
    const { outDir } = mkSealed('gt-va-tamp');
    fs.appendFileSync(path.join(outDir, ARTIFACTS_DIR, 'reports', 'audit.json'), ' ');
    const ver = verifyEvidenceVault({ vaultDir: outDir });
    assert.equal(ver.verdict, 'BLOCKED'); assert.equal(ver.exitCode, 1);
    assert.ok(ver.findings.some((f) => f.code === 'vault-file-hash-mismatch' && f.path === 'reports/audit.json'));
    assert.ok(ver.findings.some((f) => f.code === 'vault-merkle-root-mismatch'));
  });
  it('5. missing-file control: deleting an archived artifact emits BLOCKED with vault-file-missing', () => {
    const { outDir } = mkSealed('gt-va-miss');
    fs.rmSync(path.join(outDir, ARTIFACTS_DIR, 'summary.txt'));
    const ver = verifyEvidenceVault({ vaultDir: outDir });
    assert.equal(ver.verdict, 'BLOCKED'); assert.equal(ver.exitCode, 1);
    assert.ok(ver.findings.some((f) => f.code === 'vault-file-missing' && f.path === 'summary.txt'));
  });
  it('6. injected-file control: adding an unlisted file emits BLOCKED with vault-unexpected-file', () => {
    const { outDir } = mkSealed('gt-va-inj');
    fs.writeFileSync(path.join(outDir, ARTIFACTS_DIR, 'injected.json'), '{"evil":true}\n');
    const ver = verifyEvidenceVault({ vaultDir: outDir });
    assert.equal(ver.verdict, 'BLOCKED'); assert.equal(ver.exitCode, 1);
    assert.ok(ver.findings.some((f) => f.code === 'vault-unexpected-file' && f.path === 'injected.json'));
  });
  it('7. merkle-root tamper control: altering merkleRootSha256 emits vault-merkle-root-mismatch', () => {
    const { outDir } = mkSealed('gt-va-mr'); const idxPath = path.join(outDir, INDEX_FILE);
    const idx = JSON.parse(fs.readFileSync(idxPath, 'utf8')); idx.merkleRootSha256 = '0'.repeat(64);
    fs.writeFileSync(idxPath, `${JSON.stringify(idx, null, 2)}\n`);
    const ver = verifyEvidenceVault({ vaultDir: outDir });
    assert.equal(ver.verdict, 'BLOCKED'); assert.equal(ver.exitCode, 1);
    assert.ok(ver.findings.some((f) => f.code === 'vault-merkle-root-mismatch'));
  });
  it('8. signature controls: wrong key -> invalid, missing sig -> missing, unchecked sig -> ADVISORY', () => {
    const keys = generateAttestationKeypair(); const other = generateAttestationKeypair();
    const { outDir } = mkSealed('gt-va-sig', { signKeyPem: keys.privateKeyPem });
    const adv = verifyEvidenceVault({ vaultDir: outDir });
    assert.equal(adv.verdict, 'NOT CHECKED'); assert.equal(adv.exitCode, 2);
    const advOk = verifyEvidenceVault({ vaultDir: outDir, allowUnsigned: true });
    assert.equal(advOk.verdict, 'ADVISORY'); assert.equal(advOk.exitCode, 0);
    const wrong = verifyEvidenceVault({ vaultDir: outDir, verifyPubPem: other.publicKeyPem, requireSignature: true });
    assert.equal(wrong.verdict, 'BLOCKED'); assert.ok(wrong.findings.some((f) => f.code === 'vault-signature-invalid'));
    fs.rmSync(path.join(outDir, DSSE_FILE));
    const missing = verifyEvidenceVault({ vaultDir: outDir, verifyPubPem: keys.publicKeyPem, requireSignature: true });
    assert.equal(missing.verdict, 'BLOCKED'); assert.ok(missing.findings.some((f) => f.code === 'vault-signature-missing'));
  });
  it('9. four-state honesty & symlink containment: empty, missing, symlinked inputs -> NOT CHECKED (exit 2)', () => {
    const emptyDir = mkDir('gt-va-emp-'); const out1 = path.join(mkDir('gt-va-emp-o-'), 'v');
    assert.equal(sealEvidenceVault({ inDir: emptyDir, outDir: out1 }).verdict, 'NOT CHECKED');
    assert.equal(sealEvidenceVault({ inDir: path.join(emptyDir, 'missing'), outDir: out1 }).exitCode, 2);
    const realTarget = mkDir('gt-va-sym-real-'); seedAuditDir(realTarget);
    const symDir = path.join(mkDir('gt-va-sym-link-'), 'linked-in'); fs.symlinkSync(realTarget, symDir);
    assert.equal(sealEvidenceVault({ inDir: symDir, outDir: path.join(mkDir('gt-va-sym-o1-'), 'v') }).exitCode, 2);
    const mixedIn = mkDir('gt-va-mix-in-'); const outside = mkDir('gt-va-mix-ext-');
    seedAuditDir(mixedIn); fs.writeFileSync(path.join(outside, 'secret.txt'), 'do-not-archive\n');
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(mixedIn, 'leak.txt'));
    const mixedOut = path.join(mkDir('gt-va-mix-out-'), 'v');
    const mixRes = sealEvidenceVault({ inDir: mixedIn, outDir: mixedOut, now: FIXED_NOW });
    assert.equal(mixRes.verdict, 'NOT CHECKED'); assert.equal(mixRes.exitCode, 2);
    assert.equal(fs.existsSync(path.join(mixedOut, ARTIFACTS_DIR, 'leak.txt')), false);
  });
  it('10. CLI end-to-end control: --help (0), seal & verify (0), tamper (1), bad args & symlink key (2)', () => {
    const runCli = (args) => spawnSync(process.execPath, [CLI_BIN, ...args], { encoding: 'utf8', timeout: 15000 });
    assert.equal(runCli(['--help']).status, 0);
    const inDir = mkDir('gt-va-cli-in-'); const keyDir = mkDir('gt-va-cli-k-'); const outDir = path.join(mkDir('gt-va-cli-out-'), 'vault');
    const keys = generateAttestationKeypair(); seedAuditDir(inDir);
    const privPath = path.join(keyDir, 'ed25519.priv.pem'); const pubPath = path.join(keyDir, 'ed25519.pub.pem');
    fs.writeFileSync(privPath, keys.privateKeyPem); fs.writeFileSync(pubPath, keys.publicKeyPem);
    const sealProc = runCli(['seal', '--in-dir', inDir, '--out-dir', outDir, '--org', 'CLI Org', '--retention-years', '7', '--sign-key', privPath, '--now', FIXED_NOW, '--json']);
    assert.equal(sealProc.status, 0, sealProc.stderr); assert.equal(JSON.parse(sealProc.stdout).verdict, 'PASSED');
    const verProc = runCli(['verify', '--verify-vault', outDir, '--verify-pub', pubPath, '--require-signature', '--json']);
    assert.equal(verProc.status, 0, verProc.stderr); assert.equal(JSON.parse(verProc.stdout).verdict, 'PASSED');
    const symPub = path.join(keyDir, 'sym-pub.pem'); fs.symlinkSync(pubPath, symPub);
    assert.equal(runCli(['--verify-vault', outDir, '--verify-pub', symPub]).status, 2);
    fs.appendFileSync(path.join(outDir, ARTIFACTS_DIR, 'summary.txt'), 'tampered');
    const tampProc = runCli(['--verify-vault', outDir, '--verify-pub', pubPath, '--require-signature', '--json']);
    assert.equal(tampProc.status, 1); assert.equal(JSON.parse(tampProc.stdout).verdict, 'BLOCKED');
    assert.equal(runCli(['--unknown-flag']).status, 2);
  });
  it('11. unverified-signature controls: unsigned, deleted DSSE, signed-but-no-key are NOT CHECKED; allowUnsigned is ADVISORY; verified stays PASSED', () => {
    const unsigned = mkSealed('gt-va-uns');
    const u = verifyEvidenceVault({ vaultDir: unsigned.outDir });
    assert.equal(u.verdict, 'NOT CHECKED'); assert.equal(u.exitCode, 2);
    assert.equal(verifyEvidenceVault({ vaultDir: unsigned.outDir, allowUnsigned: true }).verdict, 'ADVISORY');
    const keys = generateAttestationKeypair();
    const signed = mkSealed('gt-va-sgn', { signKeyPem: keys.privateKeyPem });
    assert.equal(verifyEvidenceVault({ vaultDir: signed.outDir }).verdict, 'NOT CHECKED');
    assert.equal(verifyEvidenceVault({ vaultDir: signed.outDir, verifyPubPem: keys.publicKeyPem }).verdict, 'PASSED');
    fs.rmSync(path.join(signed.outDir, DSSE_FILE));
    const del = verifyEvidenceVault({ vaultDir: signed.outDir });
    assert.equal(del.verdict, 'NOT CHECKED'); assert.equal(del.exitCode, 2);
    const runCli = (args) => spawnSync(process.execPath, [CLI_BIN, ...args], { encoding: 'utf8', timeout: 15000 });
    assert.equal(runCli(['verify', '--verify-vault', unsigned.outDir]).status, 2);
    assert.equal(runCli(['verify', '--verify-vault', unsigned.outDir, '--allow-unsigned']).status, 0);
  });
});
