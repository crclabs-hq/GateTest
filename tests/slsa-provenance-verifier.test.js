'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, generateAttestationKeypair } = require('../src/core/merge-attestation');
const { SLSA_PROVENANCE_V1, SLSA_PROVENANCE_V02, verifySlsaProvenance, toSarif, renderMarkdown, signSlsaVerificationReport, verifySlsaVerificationEnvelope } = require('../src/core/slsa-provenance-verifier');

const BIN = path.join(__dirname, '..', 'bin', 'gatetest-slsa-verify.js');
const BUILDER_ID = 'https://builders.example/sovereign-ci/v1';
const SOURCE_REPO = 'https://git.example/acme/payments';
const temps = [];
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

afterEach(() => { for (const d of temps.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const tmpDir = () => { const d = makeTempDir('gt-slsa-'); temps.push(d); return d; };

function makeSlsaV1(name, digestHex, ov = {}) {
  return {
    _type: IN_TOTO_STATEMENT_TYPE, subject: [{ name, digest: { sha256: digestHex } }], predicateType: SLSA_PROVENANCE_V1,
    predicate: {
      buildDefinition: {
        buildType: 'https://slsa.dev/build-types/container/v1',
        externalParameters: { source: ov.source !== undefined ? ov.source : `${SOURCE_REPO}.git` },
        resolvedDependencies: ov.resolvedDependencies !== undefined ? ov.resolvedDependencies : [{ uri: SOURCE_REPO, digest: { gitCommit: 'a'.repeat(40) } }],
      },
      runDetails: { builder: { id: ov.builderId !== undefined ? ov.builderId : BUILDER_ID }, metadata: ov.metadata !== undefined ? ov.metadata : { invocationId: 'run-2026-11-28-01' } },
    },
  };
}

function signDsse(statement, kp) {
  const payloadBuf = Buffer.from(JSON.stringify(statement), 'utf8');
  const sig = crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), crypto.createPrivateKey(kp.privateKeyPem)).toString('base64');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid: kp.keyId, sig }] };
}

function runCli(args) {
  try { return { status: 0, stdout: execFileSync(process.execPath, [BIN, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), stderr: '' }; }
  catch (err) { return { status: err.status, stdout: String(err.stdout || ''), stderr: String(err.stderr || '') }; }
}

describe('slsa-provenance-verifier control pairs', () => {
  it('passes valid signed SLSA v1.0 DSSE at SLSA_BUILD_L3 and round-trips report attestation', () => {
    const dir = tmpDir();
    const kp = generateAttestationKeypair();
    const artPath = path.join(dir, 'release.tar.gz');
    const provPath = path.join(dir, 'prov.intoto.jsonl');
    const body = Buffer.from('sovereign-binary-payload-v1');
    fs.writeFileSync(artPath, body);
    fs.writeFileSync(provPath, JSON.stringify(signDsse(makeSlsaV1('release.tar.gz', sha256(body)), kp)));

    const opts = { artifactPath: artPath, publicKeyPem: kp.publicKeyPem, requireSignature: true, allowedBuilders: [BUILDER_ID], expectedRepo: SOURCE_REPO };
    const r1 = verifySlsaProvenance(provPath, opts);
    assert.equal(r1.verdict, 'PASSED');
    assert.equal(r1.exitCode, 0);
    assert.equal(r1.slsaLevel, 'SLSA_BUILD_L3');
    assert.equal(r1.verificationDigestSha256, verifySlsaProvenance(provPath, opts).verificationDigestSha256);
    assert.match(renderMarkdown(r1), /SLSA Provenance Verification: PASSED/);

    const env = signSlsaVerificationReport(r1, kp.privateKeyPem);
    const verified = verifySlsaVerificationEnvelope(env, kp.publicKeyPem);
    assert.equal(verified.ok, true);
    const tampered = { ...env, payload: Buffer.from(JSON.stringify({ ...verified.statement, predicate: { ...r1, verdict: 'BLOCKED' } })).toString('base64') };
    assert.equal(verifySlsaVerificationEnvelope(tampered, kp.publicKeyPem).ok, false);
  });

  it('blocks untrusted builder, forked repo, tampered/missing artifact, forged/missing signature', () => {
    const dir = tmpDir();
    const kp = generateAttestationKeypair();
    const otherKp = generateAttestationKeypair();
    const artPath = path.join(dir, 'app.bin');
    const body = Buffer.from('good-release');
    fs.writeFileSync(artPath, body);

    const untrusted = verifySlsaProvenance(signDsse(makeSlsaV1('app.bin', sha256(body), { builderId: 'https://evil.example/b' }), kp), { publicKeyPem: kp.publicKeyPem, allowedBuilders: [BUILDER_ID] });
    assert.equal(untrusted.verdict, 'BLOCKED');
    assert.ok(untrusted.findings.some((f) => f.ruleId === 'security:slsa-untrusted-builder'));

    const forked = verifySlsaProvenance(signDsse(makeSlsaV1('app.bin', sha256(body), { source: 'https://git.example/fork/payments' }), kp), { publicKeyPem: kp.publicKeyPem, expectedRepo: SOURCE_REPO });
    assert.equal(forked.verdict, 'BLOCKED');
    assert.ok(forked.findings.some((f) => f.ruleId === 'security:slsa-source-repo-mismatch'));

    fs.writeFileSync(artPath, Buffer.from('tampered-release'));
    assert.ok(verifySlsaProvenance(signDsse(makeSlsaV1('app.bin', sha256(body)), kp), { artifactPath: artPath }).findings.some((f) => f.ruleId === 'security:slsa-subject-digest-mismatch'));
    assert.ok(verifySlsaProvenance(signDsse(makeSlsaV1('app.bin', sha256(body)), kp), { artifactPath: path.join(dir, 'missing.bin') }).findings.some((f) => f.ruleId === 'security:slsa-subject-digest-mismatch'));
    assert.ok(verifySlsaProvenance(signDsse(makeSlsaV1('app.bin', sha256(body)), otherKp), { publicKeyPem: kp.publicKeyPem, requireSignature: true }).findings.some((f) => f.ruleId === 'security:slsa-invalid-dsse-signature'));
    assert.ok(verifySlsaProvenance(makeSlsaV1('app.bin', sha256(body)), { requireSignature: true }).findings.some((f) => f.ruleId === 'security:slsa-invalid-dsse-signature'));
  });

  it('emits ADVISORY on missing metadata, supports SLSA v0.2, and refuses missing/malformed/symlink', () => {
    const dir = tmpDir();
    const kp = generateAttestationKeypair();
    const adv = verifySlsaProvenance(signDsse(makeSlsaV1('a.bin', 'b'.repeat(64), { resolvedDependencies: [] }), kp), { publicKeyPem: kp.publicKeyPem });
    assert.equal(adv.verdict, 'ADVISORY');
    assert.equal(adv.exitCode, 0);
    assert.equal(adv.slsaLevel, 'SLSA_BUILD_L2');
    assert.ok(adv.findings.some((f) => f.ruleId === 'security:slsa-incomplete-build-metadata'));

    const v02 = { _type: IN_TOTO_STATEMENT_TYPE, subject: [{ name: 'pkg.tgz', digest: { sha256: 'c'.repeat(64) } }], predicateType: SLSA_PROVENANCE_V02, predicate: { builder: { id: BUILDER_ID }, invocation: { configSource: { uri: SOURCE_REPO } }, metadata: { buildInvocationId: 'v02-1' }, materials: [{ uri: SOURCE_REPO, digest: { sha1: 'd'.repeat(40) } }] } };
    const v02Res = verifySlsaProvenance(v02, { allowedBuilders: [BUILDER_ID], expectedRepo: SOURCE_REPO });
    assert.equal(v02Res.verdict, 'PASSED');
    assert.equal(v02Res.slsaVersion, '0.2');

    assert.equal(verifySlsaProvenance(path.join(dir, 'nope.json')).verdict, 'NOT CHECKED');
    const badJson = path.join(dir, 'bad.json');
    fs.writeFileSync(badJson, '{not-json');
    assert.equal(verifySlsaProvenance(badJson).verdict, 'NOT CHECKED');
    const realFile = path.join(dir, 'real.json');
    const symFile = path.join(dir, 'sym.json');
    fs.writeFileSync(realFile, JSON.stringify(v02));
    fs.symlinkSync(realFile, symFile);
    assert.equal(verifySlsaProvenance(symFile).exitCode, 2);
  });

  it('produces SARIF 2.1.0 and enforces CLI exit codes 0 / 1 / 2', () => {
    const dir = tmpDir();
    const kp = generateAttestationKeypair();
    const [artPath, provPath, pubPath, privPath, sarifPath, outPath] = ['pkg.bin', 'prov.json', 'pub.pem', 'priv.pem', 'out.sarif', 'out.json'].map((f) => path.join(dir, f));
    const body = Buffer.from('cli-payload');
    fs.writeFileSync(artPath, body);
    fs.writeFileSync(pubPath, kp.publicKeyPem);
    fs.writeFileSync(privPath, kp.privateKeyPem);
    fs.writeFileSync(provPath, JSON.stringify(signDsse(makeSlsaV1('pkg.bin', sha256(body)), kp)));

    const ok = runCli(['--provenance', provPath, '--artifact', artPath, '--pubkey', pubPath, '--require-signature', '--allowed-builder', BUILDER_ID, '--expected-repo', SOURCE_REPO, '--sign-key', privPath, '--out', outPath, '--sarif', sarifPath, '--json']);
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(JSON.parse(fs.readFileSync(sarifPath, 'utf8')).version, '2.1.0');
    assert.equal(verifySlsaVerificationEnvelope(JSON.parse(fs.readFileSync(outPath, 'utf8')).dsse, kp.publicKeyPem).ok, true);

    const blocked = runCli(['--provenance', provPath, '--allowed-builder', 'https://other.example/builder', '--json']);
    assert.equal(blocked.status, 1);
    assert.equal(toSarif(JSON.parse(blocked.stdout)).runs[0].results[0].level, 'error');
    assert.equal(runCli(['--unknown-flag']).status, 2);
  });
});
