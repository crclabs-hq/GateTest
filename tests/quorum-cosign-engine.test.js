'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { IN_TOTO_STATEMENT_TYPE, generateAttestationKeypair } = require('../src/core/merge-attestation');
const { signQuorumPayload, cosignQuorumEnvelope, verifyQuorumEnvelope } = require('../src/core/quorum-cosign-engine');

const BIN = path.join(__dirname, '..', 'bin', 'gatetest-quorum-cosign.js');
const temps = [];
afterEach(() => { for (const d of temps.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const tmpDir = () => { const d = makeTempDir('gt-quorum-'); temps.push(d); return d; };

const makeStatement = (flipped = false) => (flipped
  ? { predicate: { release: 'v2.4.0', gate: 'PASSED' }, predicateType: 'https://gatetest.io/release-promotion/v1', subject: [{ digest: { sha256: 'a'.repeat(64) }, name: 'appliance.tar.gz' }], _type: IN_TOTO_STATEMENT_TYPE }
  : { _type: IN_TOTO_STATEMENT_TYPE, subject: [{ name: 'appliance.tar.gz', digest: { sha256: 'a'.repeat(64) } }], predicateType: 'https://gatetest.io/release-promotion/v1', predicate: { gate: 'PASSED', release: 'v2.4.0' } });

function makeFixture() {
  const [alice, bob, carol] = [generateAttestationKeypair(), generateAttestationKeypair(), generateAttestationKeypair()];
  const trustRoot = {
    version: 1,
    keys: [
      { keyid: alice.keyId, role: 'release-manager', publicKeyPem: alice.publicKeyPem, revoked: false },
      { keyid: bob.keyId, role: 'security', publicKeyPem: bob.publicKeyPem, revoked: false },
      { keyid: carol.keyId, role: 'engineering', publicKeyPem: carol.publicKeyPem, revoked: false },
    ],
  };
  return { alice, bob, carol, trustRoot };
}

function runCli(args) {
  try { return { status: 0, stdout: execFileSync(process.execPath, [BIN, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), stderr: '' }; }
  catch (err) { return { status: err.status, stdout: String(err.stdout || ''), stderr: String(err.stderr || '') }; }
}

describe('quorum-cosign-engine invariants & control pairs', () => {
  it('1. passes valid 2-of-3 dual-control quorum with required roles and deterministic digest', () => {
    const { alice, bob, trustRoot } = makeFixture();
    const env1 = signQuorumPayload({ payloadObj: makeStatement(false), signKeyPem: alice.privateKeyPem, role: 'release-manager' });
    const env2 = cosignQuorumEnvelope({ envelope: env1, signKeyPem: bob.privateKeyPem, role: 'security' });
    const envAlt = cosignQuorumEnvelope({ envelope: signQuorumPayload({ payloadObj: makeStatement(true), signKeyPem: alice.privateKeyPem, role: 'release-manager' }), signKeyPem: bob.privateKeyPem, role: 'security' });
    const r1 = verifyQuorumEnvelope({ envelope: env2, trustRoot, threshold: 2, requiredRoles: ['release-manager', 'security'] });
    const r2 = verifyQuorumEnvelope({ envelope: envAlt, trustRoot, threshold: 2, requiredRoles: ['release-manager', 'security'] });
    assert.equal(r1.verdict, 'PASSED');
    assert.equal(r1.exitCode, 0);
    assert.equal(r1.validSignerCount, 2);
    assert.deepEqual(r1.missingRoles, []);
    assert.equal(r1.payloadDigestSha256, r2.payloadDigestSha256);
    assert.equal(r1.verificationDigestSha256, r2.verificationDigestSha256);
  });

  it('2. blocks tampered payload or corrupted signature (quorum-invalid-signature)', () => {
    const { alice, bob, trustRoot } = makeFixture();
    const env = cosignQuorumEnvelope({ envelope: signQuorumPayload({ payloadObj: makeStatement(), signKeyPem: alice.privateKeyPem, role: 'release-manager' }), signKeyPem: bob.privateKeyPem, role: 'security' });
    const tamperedPayload = { ...env, payload: Buffer.from(JSON.stringify({ ...makeStatement(), predicate: { gate: 'FORGED' } }), 'utf8').toString('base64') };
    const rPayload = verifyQuorumEnvelope({ envelope: tamperedPayload, trustRoot, threshold: 2 });
    assert.equal(rPayload.verdict, 'BLOCKED');
    assert.equal(rPayload.exitCode, 1);
    assert.ok(rPayload.findings.some((f) => f.ruleId === 'quorum-invalid-signature'));
    const badSig = Buffer.from(env.signatures[1].sig, 'base64');
    badSig[0] ^= 0xff;
    const rSig = verifyQuorumEnvelope({ envelope: { ...env, signatures: [env.signatures[0], { ...env.signatures[1], sig: badSig.toString('base64') }] }, trustRoot, threshold: 2 });
    assert.equal(rSig.verdict, 'BLOCKED');
    assert.ok(rSig.findings.some((f) => f.ruleId === 'quorum-invalid-signature'));
  });

  it('3. blocks revoked custodian key and excludes it from quorum count (quorum-revoked-key-used)', () => {
    const { alice, bob, trustRoot } = makeFixture();
    const env = cosignQuorumEnvelope({ envelope: signQuorumPayload({ payloadObj: makeStatement(), signKeyPem: alice.privateKeyPem, role: 'release-manager' }), signKeyPem: bob.privateKeyPem, role: 'security' });
    trustRoot.keys[1].revoked = true;
    const res = verifyQuorumEnvelope({ envelope: env, trustRoot, threshold: 2, requiredRoles: ['security'] });
    assert.equal(res.verdict, 'BLOCKED');
    assert.equal(res.validSignerCount, 1);
    assert.ok(res.findings.some((f) => f.ruleId === 'quorum-revoked-key-used'));
    assert.ok(res.findings.some((f) => f.ruleId === 'quorum-threshold-not-met'));
  });

  it('4. blocks untrusted unknown signer key (quorum-untrusted-key)', () => {
    const { alice, trustRoot } = makeFixture();
    const outsider = generateAttestationKeypair();
    const env = cosignQuorumEnvelope({ envelope: signQuorumPayload({ payloadObj: makeStatement(), signKeyPem: alice.privateKeyPem, role: 'release-manager' }), signKeyPem: outsider.privateKeyPem, role: 'security' });
    const res = verifyQuorumEnvelope({ envelope: env, trustRoot, threshold: 2 });
    assert.equal(res.verdict, 'BLOCKED');
    assert.equal(res.validSignerCount, 1);
    assert.ok(res.findings.some((f) => f.ruleId === 'quorum-untrusted-key'));
  });

  it('5. rejects duplicate custodian in cosignQuorumEnvelope and flags quorum-duplicate-signer on verify', () => {
    const { alice, bob, trustRoot } = makeFixture();
    const env1 = signQuorumPayload({ payloadObj: makeStatement(), signKeyPem: alice.privateKeyPem, role: 'release-manager' });
    assert.throws(() => cosignQuorumEnvelope({ envelope: env1, signKeyPem: alice.privateKeyPem, role: 'security' }), /Duplicate signer/);
    const rDupOnly = verifyQuorumEnvelope({ envelope: { ...env1, signatures: [env1.signatures[0], { ...env1.signatures[0] }] }, trustRoot, threshold: 2 });
    assert.equal(rDupOnly.verdict, 'BLOCKED');
    assert.equal(rDupOnly.validSignerCount, 1);
    assert.ok(rDupOnly.findings.some((f) => f.ruleId === 'quorum-duplicate-signer'));
    assert.ok(rDupOnly.findings.some((f) => f.ruleId === 'quorum-threshold-not-met'));
    const env2 = cosignQuorumEnvelope({ envelope: env1, signKeyPem: bob.privateKeyPem, role: 'security' });
    assert.ok(verifyQuorumEnvelope({ envelope: { ...env2, signatures: [...env2.signatures, { ...env1.signatures[0] }] }, trustRoot, threshold: 2 }).findings.some((f) => f.ruleId === 'quorum-duplicate-signer'));
  });

  it('6. blocks when valid distinct signers are below threshold (quorum-threshold-not-met)', () => {
    const { alice, trustRoot } = makeFixture();
    const res = verifyQuorumEnvelope({ envelope: signQuorumPayload({ payloadObj: makeStatement(), signKeyPem: alice.privateKeyPem, role: 'release-manager' }), trustRoot, threshold: 2 });
    assert.equal(res.verdict, 'BLOCKED');
    assert.equal(res.exitCode, 1);
    assert.ok(res.findings.some((f) => f.ruleId === 'quorum-threshold-not-met'));
  });

  it('7. blocks missing required role and prevents self-claimed role spoofing (quorum-required-role-missing)', () => {
    const { alice, carol, trustRoot } = makeFixture();
    const env = cosignQuorumEnvelope({ envelope: signQuorumPayload({ payloadObj: makeStatement(), signKeyPem: alice.privateKeyPem, role: 'release-manager' }), signKeyPem: carol.privateKeyPem, role: 'security' });
    const blocked = verifyQuorumEnvelope({ envelope: env, trustRoot, threshold: 2, requiredRoles: ['release-manager', 'security'] });
    assert.equal(blocked.verdict, 'BLOCKED');
    assert.ok(blocked.findings.some((f) => f.ruleId === 'quorum-required-role-missing'));
    const advisory = verifyQuorumEnvelope({ envelope: env, trustRoot, threshold: 2 });
    assert.equal(advisory.verdict, 'ADVISORY');
    assert.equal(advisory.exitCode, 0);
  });

  it('8. returns NOT CHECKED (exit 2) for missing, malformed, non-Ed25519, or symlinked inputs', () => {
    const dir = tmpDir();
    const { alice, trustRoot } = makeFixture();
    const env = signQuorumPayload({ payloadObj: makeStatement(), signKeyPem: alice.privateKeyPem });
    const [realEnv, symEnv, realRoot, symRoot] = ['env.json', 'sym-env.json', 'root.json', 'sym-root.json'].map((f) => path.join(dir, f));
    fs.writeFileSync(realEnv, JSON.stringify(env));
    fs.writeFileSync(realRoot, JSON.stringify(trustRoot));
    fs.symlinkSync(realEnv, symEnv);
    fs.symlinkSync(realRoot, symRoot);
    assert.equal(verifyQuorumEnvelope({ envelope: path.join(dir, 'missing.json'), trustRoot: realRoot }).verdict, 'NOT CHECKED');
    assert.equal(verifyQuorumEnvelope({ envelope: symEnv, trustRoot: realRoot }).exitCode, 2);
    assert.equal(verifyQuorumEnvelope({ envelope: realEnv, trustRoot: symRoot }).verdict, 'NOT CHECKED');
    assert.equal(verifyQuorumEnvelope({ envelope: env, trustRoot, threshold: 0 }).verdict, 'NOT CHECKED');
    const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    assert.equal(verifyQuorumEnvelope({ envelope: env, trustRoot: { keys: [{ publicKeyPem: rsa.publicKey }] } }).verdict, 'NOT CHECKED');
  });

  it('9. CLI sign -> cosign -> verify --json and --help exit 0 on valid dual-control release', () => {
    const dir = tmpDir();
    const { alice, bob, trustRoot } = makeFixture();
    const [payloadP, k1P, k2P, rootP, env1P, env2P] = ['payload.json', 'k1.pem', 'k2.pem', 'root.json', 'env1.json', 'env2.json'].map((f) => path.join(dir, f));
    fs.writeFileSync(payloadP, JSON.stringify(makeStatement()));
    fs.writeFileSync(k1P, alice.privateKeyPem);
    fs.writeFileSync(k2P, bob.privateKeyPem);
    fs.writeFileSync(rootP, JSON.stringify(trustRoot));
    assert.equal(runCli(['--help']).status, 0);
    assert.equal(runCli(['sign', '--payload', payloadP, '--sign-key', k1P, '--role', 'release-manager', '--out', env1P, '--json']).status, 0);
    assert.equal(runCli(['cosign', '--envelope', env1P, '--sign-key', k2P, '--role', 'security', '--out', env2P, '--json']).status, 0);
    const verified = runCli(['verify', '--envelope', env2P, '--trust-root', rootP, '--threshold', '2', '--require-role', 'release-manager', '--require-role', 'security', '--json']);
    assert.equal(verified.status, 0, verified.stderr);
    assert.equal(JSON.parse(verified.stdout).verdict, 'PASSED');
  });

  it('10. CLI enforces exit 1 on duplicate cosign / BLOCKED quorum and exit 2 on symlink / usage errors', () => {
    const dir = tmpDir();
    const { alice, trustRoot } = makeFixture();
    const [payloadP, k1P, rootP, env1P, symEnvP] = ['payload.json', 'k1.pem', 'root.json', 'env1.json', 'sym-env.json'].map((f) => path.join(dir, f));
    fs.writeFileSync(payloadP, JSON.stringify(makeStatement()));
    fs.writeFileSync(k1P, alice.privateKeyPem);
    fs.writeFileSync(rootP, JSON.stringify(trustRoot));
    assert.equal(runCli(['sign', '--payload', payloadP, '--sign-key', k1P, '--role', 'release-manager', '--out', env1P]).status, 0);
    fs.symlinkSync(env1P, symEnvP);
    assert.equal(runCli(['cosign', '--envelope', env1P, '--sign-key', k1P, '--role', 'security']).status, 1);
    assert.equal(runCli(['verify', '--envelope', env1P, '--trust-root', rootP, '--threshold', '2', '--json']).status, 1);
    assert.equal(runCli(['verify', '--envelope', symEnvP, '--trust-root', rootP, '--json']).status, 2);
    assert.equal(runCli(['verify', '--unknown-flag']).status, 2);
  });
});
