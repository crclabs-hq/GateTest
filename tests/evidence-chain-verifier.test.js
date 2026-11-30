'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('../src/core/merge-attestation');
const { canonicalJson } = require('../src/core/report-provenance');
const {
  EVIDENCE_CHAIN_SCHEMA,
  REPORT_PREDICATE_TYPE,
  loadKeyring,
  verifyDsseEnvelope,
  verifyEvidenceDirectory,
  signVerificationReport,
} = require('../src/core/evidence-chain-verifier');

const CLI_PATH = path.resolve(__dirname, '../bin/gatetest-verify-chain.js');
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const makeTempDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix || 'gt-w42c-'));

function makeKeypair(label) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { keyId: keyIdForPublicKey(publicKey), publicKeyPem: publicKey, privateKeyPem: privateKey, label: label || 'signer' };
}

function signStatement(statement, keypairs) {
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  const pae = dssePae(DSSE_PAYLOAD_TYPE, payloadBuf);
  const signatures = keypairs.map((kp) => ({
    keyid: kp.keyId,
    sig: crypto.sign(null, pae, crypto.createPrivateKey(kp.privateKeyPem)).toString('base64'),
  }));
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures };
}

function buildStatement(subjects, predicate = { verdict: 'PASSED' }) {
  return { _type: IN_TOTO_STATEMENT_TYPE, subject: subjects, predicateType: 'https://gatetest.io/attestation/evidence/v1', predicate };
}

function writeEvidenceFile(dir, relPath, content) {
  const full = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return { relPath, absPath: full, sha256: sha256(Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8')) };
}

describe('Sovereign Evidence Chain & M-of-N Quorum Verifier', () => {
  it('1. Single-key valid DSSE + in-toto subject SHA-256 match -> PASSED', () => {
    const dir = makeTempDir('gt-w42c-single-');
    try {
      const k1 = makeKeypair('primary');
      const art = writeEvidenceFile(dir, 'artifacts/sbom.cdx.json', '{"bomFormat":"CycloneDX","components":[]}\n');
      fs.writeFileSync(path.join(dir, 'release.dsse.json'), JSON.stringify(signStatement(buildStatement([{ name: art.relPath, digest: { sha256: art.sha256 } }]), [k1])));
      const report = verifyEvidenceDirectory({ dir, trustedKeys: [{ publicKeyPem: k1.publicKeyPem, label: k1.label }], nowIso: '2026-11-28T00:00:00Z' });
      assert.equal(report.schema, EVIDENCE_CHAIN_SCHEMA);
      assert.equal(report.verdict, 'PASSED');
      assert.equal(report.ok, true);
      assert.equal(report.counts.envelopesVerified, 1);
      assert.equal(report.counts.subjectsVerified, 1);
      assert.equal(report.envelopes[0].verifiedSigners[0].keyId, k1.keyId);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('2. M-of-N quorum (2-of-3): passes with 2 distinct keys, blocks with 1 key or same-key spoofing', () => {
    const dir = makeTempDir('gt-w42c-quorum-');
    try {
      const [k1, k2, k3] = [makeKeypair('a1'), makeKeypair('a2'), makeKeypair('a3')];
      const trustedKeys = [k1, k2, k3].map((k) => ({ publicKeyPem: k.publicKeyPem, label: k.label }));
      const art = writeEvidenceFile(dir, 'report.json', '{"gate":"PASSED"}\n');
      const stmt = buildStatement([{ name: 'report.json', digest: { sha256: art.sha256 } }]);

      const passRes = verifyDsseEnvelope(signStatement(stmt, [k1, k2]), { trustedKeys }, { quorum: 2, rootDir: dir });
      assert.equal(passRes.verdict, 'PASSED');
      assert.equal(passRes.verifiedSigners.length, 2);

      const oneRes = verifyDsseEnvelope(signStatement(stmt, [k1]), { trustedKeys }, { quorum: 2, rootDir: dir });
      assert.equal(oneRes.verdict, 'BLOCKED');
      assert.ok(oneRes.issues.some((i) => i.code === 'quorum-not-met'));

      const spoofRes = verifyDsseEnvelope(signStatement(stmt, [k1, k1]), { trustedKeys }, { quorum: 2, rootDir: dir });
      assert.equal(spoofRes.verdict, 'BLOCKED');
      assert.equal(spoofRes.verifiedSigners.length, 1);
      assert.ok(spoofRes.issues.some((i) => i.code === 'duplicate-signer'));
      assert.ok(spoofRes.issues.some((i) => i.code === 'quorum-not-met'));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('3. Tampered subject file on disk (1 byte changed) -> BLOCKED (subject-digest-mismatch)', () => {
    const dir = makeTempDir('gt-w42c-tamper-');
    try {
      const k1 = makeKeypair('signer');
      const art = writeEvidenceFile(dir, 'evidence.json', '{"findings":0}\n');
      fs.writeFileSync(path.join(dir, 'bundle.attestation.json'), JSON.stringify(signStatement(buildStatement([{ name: 'evidence.json', digest: { sha256: art.sha256 } }]), [k1])));
      assert.equal(verifyEvidenceDirectory({ dir, trustedKeys: [{ publicKeyPem: k1.publicKeyPem }] }).verdict, 'PASSED');

      fs.writeFileSync(art.absPath, '{"findings":1}\n');
      const badReport = verifyEvidenceDirectory({ dir, trustedKeys: [{ publicKeyPem: k1.publicKeyPem }] });
      assert.equal(badReport.verdict, 'BLOCKED');
      assert.ok(badReport.issues.some((i) => i.code === 'subject-digest-mismatch'));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('4. Tampered DSSE payload or signature bit-flip -> BLOCKED (invalid-signature)', () => {
    const k1 = makeKeypair('signer');
    const trustedKeys = [{ publicKeyPem: k1.publicKeyPem }];
    const env = signStatement(buildStatement([{ name: 'commit', digest: { gitCommit: 'abc1234' } }]), [k1]);
    assert.equal(verifyDsseEnvelope(env, { trustedKeys }).verdict, 'PASSED');

    const payloadTampered = { ...env, payload: Buffer.from(canonicalJson(buildStatement([{ name: 'commit', digest: { gitCommit: 'def5678' } }])), 'utf8').toString('base64') };
    assert.ok(verifyDsseEnvelope(payloadTampered, { trustedKeys }).issues.some((i) => i.code === 'invalid-signature'));

    const sigBytes = Buffer.from(env.signatures[0].sig, 'base64');
    sigBytes[0] ^= 0xff;
    const sigTampered = { ...env, signatures: [{ keyid: env.signatures[0].keyid, sig: sigBytes.toString('base64') }] };
    const res2 = verifyDsseEnvelope(sigTampered, { trustedKeys });
    assert.equal(res2.verdict, 'BLOCKED');
    assert.ok(res2.issues.some((i) => i.code === 'invalid-signature'));
  });

  it('5. Revoked key (entry.revoked=true or revokedKeyIds) -> BLOCKED (key-revoked)', () => {
    const k1 = makeKeypair('compromised');
    const env = signStatement(buildStatement([{ name: 'commit', digest: { gitCommit: '1111111' } }]), [k1]);
    assert.equal(verifyDsseEnvelope(env, { trustedKeys: [{ publicKeyPem: k1.publicKeyPem }] }).verdict, 'PASSED');

    const resFlag = verifyDsseEnvelope(env, { trustedKeys: [{ publicKeyPem: k1.publicKeyPem, revoked: true, revokedReason: 'compromised' }] });
    assert.equal(resFlag.verdict, 'BLOCKED');
    assert.ok(resFlag.issues.some((i) => i.code === 'key-revoked'));

    const resList = verifyDsseEnvelope(env, { trustedKeys: [{ publicKeyPem: k1.publicKeyPem }], revokedKeyIds: [k1.keyId] });
    assert.equal(resList.verdict, 'BLOCKED');
    assert.ok(resList.issues.some((i) => i.code === 'key-revoked'));
  });

  it('6. Expired or not-yet-valid key (notBefore / notAfter) -> BLOCKED', () => {
    const k1 = makeKeypair('windowed');
    const env = signStatement(buildStatement([{ name: 'commit', digest: { gitCommit: '2222222' } }]), [k1]);
    const trustedKeys = [{ publicKeyPem: k1.publicKeyPem, notBefore: '2026-06-01T00:00:00Z', notAfter: '2026-12-01T00:00:00Z' }];

    assert.equal(verifyDsseEnvelope(env, { trustedKeys, nowIso: '2026-11-01T00:00:00Z' }).verdict, 'PASSED');
    const early = verifyDsseEnvelope(env, { trustedKeys, nowIso: '2026-05-31T23:59:59Z' });
    assert.equal(early.verdict, 'BLOCKED');
    assert.ok(early.issues.some((i) => i.code === 'key-not-yet-valid'));

    const late = verifyDsseEnvelope(env, { trustedKeys, nowIso: '2026-12-02T00:00:00Z' });
    assert.equal(late.verdict, 'BLOCKED');
    assert.ok(late.issues.some((i) => i.code === 'key-expired'));
  });

  it('7. Unknown/untrusted key -> BLOCKED (key-untrusted) and duplicate keyring keyId fails closed', () => {
    const [trusted, rogue] = [makeKeypair('trusted'), makeKeypair('rogue')];
    const rogueEnv = signStatement(buildStatement([{ name: 'commit', digest: { gitCommit: '3333333' } }]), [rogue]);
    const res = verifyDsseEnvelope(rogueEnv, { trustedKeys: [{ publicKeyPem: trusted.publicKeyPem }] });
    assert.equal(res.verdict, 'BLOCKED');
    assert.ok(res.issues.some((i) => i.code === 'key-untrusted'));

    const dupRes = loadKeyring({ trustedKeys: [{ publicKeyPem: trusted.publicKeyPem }, { publicKeyPem: trusted.publicKeyPem, revoked: true }] });
    assert.equal(dupRes.ok, false);
    assert.equal(dupRes.code, 'duplicate-keyid');
  });

  it('8. Path traversal (../secret) & file/dir symlink escapes -> BLOCKED', () => {
    const parentDir = makeTempDir('gt-w42c-escape-');
    const evDir = path.join(parentDir, 'evidence');
    fs.mkdirSync(evDir, { recursive: true });
    try {
      const k1 = makeKeypair('signer');
      const outside = writeEvidenceFile(parentDir, 'secret.txt', 'sensitive-outside-data\n');
      const trustedKeys = [{ publicKeyPem: k1.publicKeyPem }];

      const travRes = verifyDsseEnvelope(signStatement(buildStatement([{ name: '../secret.txt', digest: { sha256: outside.sha256 } }]), [k1]), { trustedKeys }, { rootDir: evDir });
      assert.equal(travRes.verdict, 'BLOCKED');
      assert.ok(travRes.issues.some((i) => i.code === 'path-traversal'));

      fs.symlinkSync(outside.absPath, path.join(evDir, 'linked.txt'));
      const symRes = verifyDsseEnvelope(signStatement(buildStatement([{ name: 'linked.txt', digest: { sha256: outside.sha256 } }]), [k1]), { trustedKeys }, { rootDir: evDir });
      assert.equal(symRes.verdict, 'BLOCKED');
      assert.ok(symRes.issues.some((i) => i.code === 'symlink-disallowed'));

      fs.symlinkSync(parentDir, path.join(evDir, 'dir-escape'));
      const dirSymRes = verifyDsseEnvelope(signStatement(buildStatement([{ name: 'dir-escape/secret.txt', digest: { sha256: outside.sha256 } }]), [k1]), { trustedKeys }, { rootDir: evDir });
      assert.equal(dirSymRes.verdict, 'BLOCKED');
      assert.ok(dirSymRes.issues.some((i) => i.code === 'symlink-disallowed'));
    } finally { fs.rmSync(parentDir, { recursive: true, force: true }); }
  });

  it('9. Strict sealed-directory mode catches unattested stray file; clean sealed dir passes', () => {
    const dir = makeTempDir('gt-w42c-strict-');
    try {
      const k1 = makeKeypair('sealer');
      const a1 = writeEvidenceFile(dir, 'sbom.json', '{"components":[]}\n');
      fs.writeFileSync(path.join(dir, 'seal.dsse.json'), JSON.stringify(signStatement(buildStatement([{ name: 'sbom.json', digest: { sha256: a1.sha256 } }]), [k1])));

      const clean = verifyEvidenceDirectory({ dir, trustedKeys: [{ publicKeyPem: k1.publicKeyPem }], forbidUnattestedFiles: true });
      assert.equal(clean.verdict, 'PASSED');
      assert.equal(clean.unattestedFiles.length, 0);

      writeEvidenceFile(dir, 'injected-stray.txt', 'unauthorized\n');
      const dirty = verifyEvidenceDirectory({ dir, trustedKeys: [{ publicKeyPem: k1.publicKeyPem }], forbidUnattestedFiles: true });
      assert.equal(dirty.verdict, 'BLOCKED');
      assert.deepEqual(dirty.unattestedFiles, ['injected-stray.txt']);
      assert.ok(dirty.issues.some((i) => i.code === 'unattested-file'));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('10. Four-state honesty: empty directory, missing keyring, or missing dir -> NOT CHECKED', () => {
    const emptyDir = makeTempDir('gt-w42c-empty-');
    try {
      const k1 = makeKeypair('signer');
      const emptyRes = verifyEvidenceDirectory({ dir: emptyDir, trustedKeys: [{ publicKeyPem: k1.publicKeyPem }] });
      assert.equal(emptyRes.verdict, 'NOT CHECKED');
      assert.ok(emptyRes.issues.some((i) => i.code === 'no-envelopes-found'));

      const noKeyRes = verifyEvidenceDirectory({ dir: emptyDir, trustedKeys: [] });
      assert.equal(noKeyRes.verdict, 'NOT CHECKED');
      assert.ok(noKeyRes.issues.some((i) => i.code === 'missing-keyring'));

      const missingDir = verifyEvidenceDirectory({ dir: path.join(emptyDir, 'missing'), trustedKeys: [{ publicKeyPem: k1.publicKeyPem }] });
      assert.equal(missingDir.verdict, 'NOT CHECKED');
    } finally { fs.rmSync(emptyDir, { recursive: true, force: true }); }
  });

  it('11. CLI subprocess exits 0 (PASSED), 1 (BLOCKED), 2 (NOT CHECKED) with --json and --out', () => {
    const work = makeTempDir('gt-w42c-cli-');
    const [evDir, emptyDir] = [path.join(work, 'bundle'), path.join(work, 'empty')];
    fs.mkdirSync(evDir, { recursive: true });
    fs.mkdirSync(emptyDir, { recursive: true });
    try {
      const [k1, k2, k3] = [makeKeypair('a1'), makeKeypair('a2'), makeKeypair('a3')];
      const keyringPath = path.join(work, 'keyring.json');
      fs.writeFileSync(keyringPath, JSON.stringify({ trustedKeys: [k1, k2, k3].map(({ keyId, publicKeyPem, label }) => ({ keyId, publicKeyPem, label })) }));
      const subj = writeEvidenceFile(evDir, 'verdict.json', '{"status":"PASSED"}\n');
      fs.writeFileSync(path.join(evDir, 'chain.dsse.json'), JSON.stringify(signStatement(buildStatement([{ name: 'verdict.json', digest: { sha256: subj.sha256 } }]), [k1, k2])));

      const outPath = path.join(work, 'out', 'report.json');
      const passRun = spawnSync(process.execPath, [CLI_PATH, '--dir', evDir, '--keyring', keyringPath, '--quorum', '2', '--strict', '--now', '2026-11-28T08:00:00Z', '--json', '--out', outPath], { encoding: 'utf8', timeout: 15000 });
      assert.equal(passRun.status, 0, passRun.stderr || passRun.stdout);
      assert.equal(JSON.parse(passRun.stdout).verdict, 'PASSED');
      assert.equal(JSON.parse(fs.readFileSync(outPath, 'utf8')).verdict, 'PASSED');

      const blockedRun = spawnSync(process.execPath, [CLI_PATH, '--dir', evDir, '--keyring', keyringPath, '--revoked', k2.keyId, '--quorum', '2', '--json'], { encoding: 'utf8', timeout: 15000 });
      assert.equal(blockedRun.status, 1, blockedRun.stderr || blockedRun.stdout);
      assert.ok(JSON.parse(blockedRun.stdout).issues.some((i) => i.code === 'key-revoked'));

      const emptyRun = spawnSync(process.execPath, [CLI_PATH, '--dir', emptyDir, '--keyring', keyringPath, '--json'], { encoding: 'utf8', timeout: 15000 });
      assert.equal(emptyRun.status, 2, emptyRun.stderr || emptyRun.stdout);
      assert.equal(JSON.parse(emptyRun.stdout).verdict, 'NOT CHECKED');
    } finally { fs.rmSync(work, { recursive: true, force: true }); }
  });

  it('12. Self-signed verification summary round-trip (signVerificationReport -> verifyDsseEnvelope)', () => {
    const dir = makeTempDir('gt-w42c-selfsign-');
    try {
      const [k1, auditor] = [makeKeypair('bundle'), makeKeypair('auditor')];
      const subj = writeEvidenceFile(dir, 'sbom.json', '{"specVersion":"1.6"}\n');
      fs.writeFileSync(path.join(dir, 'sbom.sig.json'), JSON.stringify(signStatement(buildStatement([{ name: 'sbom.json', digest: { sha256: subj.sha256 } }]), [k1])));
      const report = verifyEvidenceDirectory({ dir, trustedKeys: [{ publicKeyPem: k1.publicKeyPem }], nowIso: '2026-11-28T08:00:00Z' });
      assert.equal(report.verdict, 'PASSED');

      const signed = signVerificationReport(report, auditor.privateKeyPem, auditor.keyId);
      const verified = verifyDsseEnvelope(signed, { trustedKeys: [{ publicKeyPem: auditor.publicKeyPem, label: 'auditor' }] });
      assert.equal(verified.verdict, 'PASSED');
      assert.equal(verified.payload.predicateType, REPORT_PREDICATE_TYPE);
      assert.equal(verified.payload.predicate.verdict, 'PASSED');
      assert.throws(() => signVerificationReport(report, auditor.privateKeyPem, k1.keyId), /does not match/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('13. Manifest envelope loading + CLI --pubkey / --envelope / --root flags', () => {
    const work = makeTempDir('gt-w42c-manifest-');
    const evDir = path.join(work, 'evidence');
    fs.mkdirSync(evDir, { recursive: true });
    try {
      const k1 = makeKeypair('manifest-signer');
      const pubPath = path.join(work, 'signer.pub.pem');
      fs.writeFileSync(pubPath, k1.publicKeyPem, 'utf8');
      const subj = writeEvidenceFile(evDir, 'sub/artifact.txt', 'deterministic-evidence-payload\n');
      const customEnv = path.join(evDir, 'custom-receipt.json');
      fs.writeFileSync(customEnv, JSON.stringify(signStatement(buildStatement([{ name: 'sub/artifact.txt', digest: { sha256: subj.sha256 } }]), [k1])));
      fs.writeFileSync(path.join(evDir, 'manifest.json'), JSON.stringify({ envelopes: ['custom-receipt.json'] }));

      const manifestReport = verifyEvidenceDirectory({ dir: evDir, trustedKeys: [{ publicKeyPem: k1.publicKeyPem }] });
      assert.equal(manifestReport.verdict, 'PASSED');
      assert.equal(manifestReport.counts.subjectsVerified, 1);

      const cliRun = spawnSync(process.execPath, [CLI_PATH, '--envelope', customEnv, '--pubkey', pubPath, '--root', evDir, '--json'], { encoding: 'utf8', timeout: 15000 });
      assert.equal(cliRun.status, 0, cliRun.stderr || cliRun.stdout);
      assert.equal(JSON.parse(cliRun.stdout).verdict, 'PASSED');
    } finally { fs.rmSync(work, { recursive: true, force: true }); }
  });
});
