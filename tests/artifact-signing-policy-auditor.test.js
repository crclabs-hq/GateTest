'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const { PREDICATE_TYPE, auditArtifactSigning, formatMarkdown, formatSarif, signDsse, verifyDsse } = require('../src/core/artifact-signing-policy-auditor');

const CLI = path.resolve(__dirname, '../bin/gatetest-signing-audit.js');
const SHA64_A = 'a'.repeat(64), SHA64_B = 'b'.repeat(64);
const runCli = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 15000 });
const genKeypair = () => crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const writeFile = (root, rel, content) => { const full = path.join(root, rel); fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, content, 'utf8'); return full; };
function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-signing-audit-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

const VULN_POLICY = JSON.stringify({ default: [{ type: 'insecureAcceptAnything' }], transports: { docker: { 'registry.example.internal': [{ type: 'insecureAcceptAnything' }] } } }, null, 2);
const HARDENED_POLICY = JSON.stringify({ default: [{ type: 'reject' }], transports: { docker: { 'registry.example.internal/prod': [{ type: 'sigstoreSigned', keyPath: '/etc/pki/cosign.pub' }] } } }, null, 2);

const VULN_COSIGN = [
  'apiVersion: policy.sigstore.dev/v1beta1', 'kind: ClusterImagePolicy', 'metadata:', '  name: loose-policy',
  'spec:', '  authorities:', '    - keyless:', '        identities:', '          - issuerRegExp: ".*"', '            subjectRegExp: ".*"',
].join('\n');

const HARDENED_COSIGN = [
  'apiVersion: policy.sigstore.dev/v1beta1', 'kind: ClusterImagePolicy', 'metadata:', '  name: strict-policy',
  'spec:', '  authorities:', '    - keyless:', '        identities:', '          - issuer: https://token.actions.githubusercontent.com',
  '            subject: https://github.com/acme/app/.github/workflows/release.yml@refs/tags/v1.0.0',
].join('\n');

const VULN_RELEASE = 'version: 2\nchecksum:\n  algorithm: md5\n  disable: true\n';
const ADVISORY_RELEASE = 'version: 2\nchecksum:\n  algorithm: sha256\n';
const HARDENED_RELEASE = 'version: 2\nchecksum:\n  algorithm: sha256\nsigns:\n  - cmd: cosign\n    artifacts: checksum\nsboms:\n  - artifacts: archive\n';
const VULN_SUMS = [`${'deadbeef'.repeat(4)}  app-linux.tar.gz`, `${SHA64_A}  ../escape.tar.gz`, `${SHA64_B}  /etc/passwd`, `${SHA64_A}  dup.tar.gz`, `${SHA64_B}  dup.tar.gz`].join('\n');
const HARDENED_SUMS = `${SHA64_A}  app-linux-amd64.tar.gz\n${SHA64_B}  app-darwin-arm64.tar.gz\n`;

describe('artifact-signing-policy-auditor: control pairs, honesty & DSSE CLI', () => {
  it('fires all 4 rules and returns BLOCKED on vulnerable signing/policy fixtures', () => withTempDir((dir) => {
    writeFile(dir, 'containers/policy.json', VULN_POLICY);
    writeFile(dir, 'k8s/image-policy.yaml', VULN_COSIGN);
    writeFile(dir, '.goreleaser.yaml', VULN_RELEASE);
    writeFile(dir, 'release/SHA256SUMS', VULN_SUMS);
    const report = auditArtifactSigning(dir);
    assert.equal(report.status, 'BLOCKED');
    assert.equal(report.summary.filesAudited, 4);
    assert.equal(report.summary.containerPolicies, 1);
    assert.equal(report.summary.cosignPolicies, 1);
    assert.equal(report.summary.releaseConfigs, 1);
    assert.equal(report.summary.checksumManifests, 1);
    assert.deepEqual([...new Set(report.findings.map((f) => f.rule))].sort(), [
      'security:checksum-manifest-invalid', 'security:container-policy-accept-anything',
      'security:cosign-unconstrained-identity', 'security:release-unsigned-or-weak-hash',
    ]);
    assert.ok(report.summary.blocking >= 7);
    assert.equal(report.summary.advisory, 2);
  }));

  it('returns PASSED with 0 findings on hardened control fixtures', () => withTempDir((dir) => {
    writeFile(dir, 'containers/policy.json', HARDENED_POLICY);
    writeFile(dir, 'k8s/image-policy.yaml', HARDENED_COSIGN);
    writeFile(dir, '.goreleaser.yaml', HARDENED_RELEASE);
    writeFile(dir, 'release/SHA256SUMS', HARDENED_SUMS);
    const report = auditArtifactSigning(dir);
    assert.equal(report.status, 'PASSED');
    assert.equal(report.summary.filesAudited, 4);
    assert.equal(report.findings.length, 0);
    assert.equal(formatSarif(report).version, '2.1.0');
    assert.match(formatMarkdown(report), /Status.*`PASSED`/);
  }));

  it('returns NOT CHECKED for empty dir, rejects symlinks, and handles ADVISORY + --strict', () => withTempDir((dir) => {
    assert.equal(auditArtifactSigning(dir).status, 'NOT CHECKED');
    const symDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-signing-sym-'));
    try {
      const real = writeFile(symDir, 'outside.json', HARDENED_POLICY);
      fs.symlinkSync(real, path.join(symDir, 'policy.json'));
      const symRes = auditArtifactSigning(symDir);
      assert.equal(symRes.status, 'NOT CHECKED');
      assert.equal(symRes.notChecked[0].code, 'SYMLINK_REJECTED');
    } finally { fs.rmSync(symDir, { recursive: true, force: true }); }

    writeFile(dir, '.goreleaser.yaml', ADVISORY_RELEASE);
    const adv = auditArtifactSigning(dir);
    assert.equal(adv.status, 'ADVISORY');
    assert.equal(adv.summary.blocking, 0);
    assert.equal(adv.summary.advisory, 2);
    assert.equal(runCli(['--target', dir]).status, 0);
    assert.equal(runCli(['--target', dir, '--strict']).status, 1);
  }));

  it('CLI supports json, md, sarif, Ed25519 DSSE signing, verification, and tamper rejection', () => withTempDir((dir) => {
    writeFile(dir, 'policy.json', HARDENED_POLICY);
    const { publicKey, privateKey } = genKeypair();
    const keyPath = writeFile(dir, 'keys/ed25519.pem', privateKey);
    const outPath = path.join(dir, 'out/report.json');
    const jsonRun = runCli(['--target', dir, '--format', 'json', '--sign-key', keyPath, '--out', outPath]);
    assert.equal(jsonRun.status, 0);
    const parsed = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.equal(parsed.status, 'PASSED');
    const verified = verifyDsse(parsed.dsse, publicKey);
    assert.equal(verified.ok, true);
    assert.equal(verified.auditStatus, 'PASSED');
    assert.equal(verified.statement.predicateType, PREDICATE_TYPE);
    assert.equal(verifyDsse({ ...parsed.dsse, payload: Buffer.from('{"tampered":true}').toString('base64') }, publicKey).ok, false);
    assert.equal(verifyDsse(signDsse(parsed, privateKey), genKeypair().publicKey).ok, false);
    assert.match(runCli(['--target', dir, '--format', 'md']).stdout, /GateTest Artifact Signing/);
    assert.equal(JSON.parse(runCli(['--target', dir, '--format', 'sarif']).stdout).version, '2.1.0');
    assert.equal(runCli(['--help']).status, 0);
  }));
});
