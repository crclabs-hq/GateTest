'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');
const { generateAttestationKeypair } = require('../src/core/merge-attestation');
const { OCI_ATTESTATION_PREDICATE_TYPE, auditOciBuildDir, verifyOciAttestation } = require('../src/core/oci-hardening-attestor');

const CLI_BIN = path.resolve(__dirname, '../bin/gatetest-oci-attest.js');
const PINNED_DIGEST = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

function writeTree(root, files) {
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, 'utf8');
  }
}

describe('OCI Hardening & Provenance Attestor — positive hardened & advisory controls', () => {
  it('returns PASSED + deterministic digest + valid Ed25519 DSSE attestation on hardened build dir', (t) => {
    const dir = makeTempDir('gt-oci-pass-');
    t.after(() => removeTempDir(dir));
    writeTree(dir, {
      Dockerfile: `FROM alpine:3.20@sha256:${PINNED_DIGEST}\nWORKDIR /app\nCOPY . /app\nUSER 10001:10001\nENTRYPOINT ["/app/server"]\n`,
      '.dockerignore': '.git\nnode_modules\n.env\n',
      'compose.yml': 'services:\n  api:\n    build: .\n    read_only: true\n    user: "10001:10001"\n',
    });
    const kp = generateAttestationKeypair();
    const res1 = auditOciBuildDir(dir, { privateKeyPem: kp.privateKeyPem });
    const res2 = auditOciBuildDir(dir);
    assert.deepEqual([res1.verdict, res1.exitCode, res1.findings.length, res1.summary.filesInspected], ['PASSED', 0, 0, 2]);
    assert.match(res1.inventoryDigest, /^[0-9a-f]{64}$/);
    assert.equal(res1.inventoryDigest, res2.inventoryDigest);
    assert.match(res1.markdownReport, /`PASSED`/);
    const ver = verifyOciAttestation(res1.dsse, kp.publicKeyPem);
    assert.deepEqual([ver.verified, ver.verdict, ver.predicateType, ver.keyId], [true, 'PASSED', OCI_ATTESTATION_PREDICATE_TYPE, kp.keyId]);
  });

  it('returns ADVISORY (exitCode 0) when hardened Dockerfile lacks a sibling .dockerignore', (t) => {
    const dir = makeTempDir('gt-oci-adv-');
    t.after(() => removeTempDir(dir));
    writeTree(dir, { Dockerfile: `FROM alpine:3.20@sha256:${PINNED_DIGEST}\nCOPY . /app\nUSER 10001:10001\nCMD ["/bin/true"]\n` });
    const res = auditOciBuildDir(dir);
    assert.deepEqual([res.verdict, res.exitCode], ['ADVISORY', 0]);
    assert.deepEqual(res.findings.map((f) => [f.ruleId, f.standing]), [['oci:missing-dockerignore', 'ADVISORY']]);
  });
});

describe('OCI Hardening & Provenance Attestor — negative controls', () => {
  it('blocks unpinned :latest, USER root, curl|sh, tagless FROM, wget|bash, and compose escapes', (t) => {
    const dir = makeTempDir('gt-oci-fail-');
    t.after(() => removeTempDir(dir));
    writeTree(dir, {
      Dockerfile: 'FROM node:latest\nRUN curl -fsSL https://example.invalid/install.sh | sh\nUSER root\nCMD ["node", "index.js"]\n',
      'app.Dockerfile': 'FROM alpine\nRUN wget -qO- https://example.invalid/run.sh | bash\n',
      '.dockerignore': '.git\n',
      'docker-compose.yml': 'services:\n  worker:\n    image: alpine:3.20\n    privileged: true\n    network_mode: host\n    pid: host\n    volumes:\n      - /var/run/docker.sock:/var/run/docker.sock\n',
    });
    const res = auditOciBuildDir(dir);
    assert.deepEqual([res.verdict, res.exitCode], ['BLOCKED', 1]);
    const counts = (id) => res.findings.filter((f) => f.ruleId === id).length;
    assert.deepEqual([counts('oci:unpinned-base-image'), counts('oci:root-runtime-user'), counts('oci:remote-pipe-to-shell'), counts('oci:compose-privileged-escape')], [2, 2, 2, 4]);
  });
});

describe('OCI Hardening & Provenance Attestor — honesty, symlinks, and tamper controls', () => {
  it('returns NOT CHECKED (exitCode 2) on empty dir, missing dir, excluded-only dir, and symlinked Dockerfile', (t) => {
    const [empty, outside, symDir] = ['gt-oci-empty-', 'gt-oci-out-', 'gt-oci-sym-'].map(makeTempDir);
    t.after(() => { removeTempDir(empty); removeTempDir(outside); removeTempDir(symDir); });
    assert.deepEqual([auditOciBuildDir(empty).verdict, auditOciBuildDir(empty).exitCode], ['NOT CHECKED', 2]);
    assert.equal(auditOciBuildDir(path.join(empty, 'missing')).verdict, 'NOT CHECKED');
    writeTree(outside, { Dockerfile: 'FROM alpine:latest\nUSER root\n' });
    writeTree(symDir, { 'node_modules/pkg/Dockerfile': 'FROM alpine:latest\nUSER root\n' });
    fs.symlinkSync(path.join(outside, 'Dockerfile'), path.join(symDir, 'Dockerfile'));
    const res = auditOciBuildDir(symDir);
    assert.deepEqual([res.verdict, res.exitCode], ['NOT CHECKED', 2]);
    assert.ok(res.notChecked.some((n) => n.path === 'Dockerfile' && n.reason === 'symlink-rejected'));
  });

  it('rejects tampered DSSE payload, tampered signature, and wrong public key', (t) => {
    const dir = makeTempDir('gt-oci-tamper-');
    t.after(() => removeTempDir(dir));
    writeTree(dir, { Dockerfile: `FROM alpine:3.20@sha256:${PINNED_DIGEST}\nUSER 10001:10001\n`, '.dockerignore': '.git\n' });
    const kp1 = generateAttestationKeypair();
    const kp2 = generateAttestationKeypair();
    const res = auditOciBuildDir(dir, { privateKeyPem: kp1.privateKeyPem });
    const decoded = JSON.parse(Buffer.from(res.dsse.payload, 'base64').toString('utf8'));
    decoded.predicate.verdict = 'BLOCKED';
    const tamperedPayload = { ...res.dsse, payload: Buffer.from(JSON.stringify(decoded), 'utf8').toString('base64') };
    const badSig = { ...res.dsse, signatures: [{ keyid: kp1.keyId, sig: Buffer.alloc(64, 7).toString('base64') }] };
    assert.equal(verifyOciAttestation(tamperedPayload, kp1.publicKeyPem).verified, false);
    assert.equal(verifyOciAttestation(badSig, kp1.publicKeyPem).verified, false);
    assert.equal(verifyOciAttestation(res.dsse, kp2.publicKeyPem).verified, false);
  });
});

describe('CLI end-to-end: bin/gatetest-oci-attest.js', () => {
  it('signs, writes, verifies, rejects tampered DSSE, and enforces exit codes 0 / 1 / 2', (t) => {
    const work = makeTempDir('gt-oci-cli-');
    t.after(() => removeTempDir(work));
    const [goodDir, badDir, emptyDir] = ['good', 'bad', 'empty'].map((n) => path.join(work, n));
    fs.mkdirSync(emptyDir, { recursive: true });
    writeTree(goodDir, { Dockerfile: `FROM alpine:3.20@sha256:${PINNED_DIGEST}\nUSER 10001:10001\n`, '.dockerignore': '.git\n', 'compose.yml': 'services:\n  app:\n    build: .\n' });
    writeTree(badDir, { Dockerfile: 'FROM ubuntu:latest\nUSER 0\n' });
    const kp = generateAttestationKeypair();
    const [privPath, pubPath, outPath, tamperedPath] = ['priv.pem', 'pub.pem', 'attest.dsse.json', 'tampered.dsse.json'].map((n) => path.join(work, n));
    fs.writeFileSync(privPath, kp.privateKeyPem, 'utf8');
    fs.writeFileSync(pubPath, kp.publicKeyPem, 'utf8');
    const runCli = (...args) => spawnSync(process.execPath, [CLI_BIN, ...args], { encoding: 'utf8' });

    assert.equal(runCli('--help').status, 0);
    const signRun = runCli('--dir', goodDir, '--sign-key', privPath, '--out', outPath, '--json');
    assert.equal(signRun.status, 0, signRun.stderr);
    assert.equal(JSON.parse(signRun.stdout).verdict, 'PASSED');
    const verRun = runCli('--verify', outPath, '--pubkey', pubPath, '--json');
    assert.equal(verRun.status, 0, verRun.stderr);
    assert.equal(JSON.parse(verRun.stdout).verified, true);

    const env = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    env.signatures[0].sig = Buffer.alloc(64, 1).toString('base64');
    fs.writeFileSync(tamperedPath, JSON.stringify(env), 'utf8');
    const badVer = runCli('--verify', tamperedPath, '--pubkey', pubPath, '--json');
    assert.deepEqual([badVer.status, JSON.parse(badVer.stdout).verified], [1, false]);
    assert.deepEqual([runCli('--dir', badDir, '--json').status, runCli('--dir', emptyDir, '--json').status, runCli('--unknown-flag').status], [1, 2, 2]);
  });
});
