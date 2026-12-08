'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dsse = require('../src/core/dsse-envelope');
const merge = require('../src/core/merge-attestation');
const evChain = require('../src/core/evidence-chain-verifier');
const iac = require('../src/core/iac-policy-suite');
const model = require('../src/core/model-artifact-verifier');
const oci = require('../src/core/oci-hardening-attestor');
const sbomDiff = require('../src/core/sbom-vex-diff');
const ratchet = require('../src/core/security-baseline-ratchet');
const soc2 = require('../src/core/soc2-audit');
const ssh = require('../src/core/ssh-host-auditor');
const staging = require('../src/core/staging-integrity-verifier');

const ROOT = path.resolve(__dirname, '..');
const MIGRATED = Object.freeze([
  'src/core/evidence-chain-verifier.js', 'src/core/iac-policy-suite.js',
  'src/core/merge-attestation.js', 'src/core/model-artifact-verifier.js',
  'src/core/oci-hardening-attestor.js', 'src/core/sbom-vex-diff.js',
  'src/core/security-baseline-ratchet.js', 'src/core/soc2-audit.js',
  'src/core/ssh-host-auditor.js', 'src/core/staging-integrity-verifier.js',
]);
const FORBIDDEN = [
  /\bfunction\s+decodeStrictBase64\s*\(/, /\bfunction\s+safeHexEqual\s*\(/,
  /\bfunction\s+safeEqualText\s*\(/, /\bfunction\s+dssePae\s*\(/,
  /\bfunction\s+keyIdForPublicKey\s*\(/, /\bfunction\s+canonicalJson\s*\(/,
];

describe('[GT-S.0] Wave 4B canonical dsse-envelope helpers (final 10 core files)', () => {
  it('anti-accretion: all 10 files import ./dsse-envelope with zero local DSSE/base64/hex duplicates', () => {
    for (const rel of MIGRATED) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.match(src, /require\(['"]\.\/dsse-envelope['"]\)/, `${rel} must import ./dsse-envelope`);
      for (const re of FORBIDDEN) assert.equal(re.test(src), false, `${rel} must not define ${re}`);
    }
    assert.equal(merge.dssePae, dsse.dssePae);
    assert.equal(merge.keyIdForPublicKey, dsse.keyIdForPublicKey);
    assert.equal(merge.DSSE_PAYLOAD_TYPE, dsse.DSSE_PAYLOAD_TYPE);
    assert.equal(merge.IN_TOTO_STATEMENT_TYPE, dsse.IN_TOTO_STATEMENT_TYPE);
  });

  it('round-trips & rejects malleable base64 (AB==) / tamper across all 10 migrated modules', () => {
    const kp = merge.generateAttestationKeypair();
    const h = dsse.sha256Hex('wave4b');
    const check = (env, verify) => {
      assert.equal(verify(env).ok, true);
      assert.equal(verify({ ...env, payload: 'AB==' }).ok, false);
      assert.equal(verify({ ...env, payload: `${env.payload}\n` }).ok, false);
      assert.equal(verify({ ...env, signatures: [{ keyid: kp.keyId, sig: 'AB==' }] }).ok, false);
    };
    const mEnv = merge.createMergeAttestation({ gateStatus: 'PASSED', passed: true, results: [] }, kp.privateKeyPem, { repo: 'acme/app', commitSha: 'a'.repeat(40) });
    check(mEnv, (e) => merge.verifyMergeAttestation(e, kp.publicKeyPem, { repo: 'acme/app', commitSha: 'a'.repeat(40) }));
    check(mEnv, (e) => evChain.verifyDsseEnvelope(e, [{ publicKeyPem: kp.publicKeyPem }]));
    check(iac.signIacPolicyReport({ verdict: 'PASSED', iacDigestSha256: h, summary: { filesScanned: 1, blocked: 0, advisory: 0 }, domains: {}, scannedFiles: ['a.tf'], notChecked: [], findings: [] }, kp.privateKeyPem), (e) => iac.verifyIacPolicyDsse(e, kp.publicKeyPem));
    check(model.signModelVerificationReport({ auditedAt: '2026-12-08T00:00:00Z', verdict: 'PASSED', exitCode: 0, reportDigestSha256: h, artifacts: [{ path: 'm.safetensors', sha256: h }], findings: [], notChecked: [], manifestVerified: true }, kp.privateKeyPem), (e) => model.verifyModelVerificationEnvelope(e, kp.publicKeyPem));
    check(sbomDiff.diffCycloneDxBundles({ bomFormat: 'CycloneDX', components: [] }, { bomFormat: 'CycloneDX', components: [] }, { privateKeyPem: kp.privateKeyPem }).dsse, (e) => sbomDiff.verifySbomVexDiffEnvelope(e, kp.publicKeyPem));
    const base = ratchet.createSignedBaseline({ version: '2.1.0', runs: [{ results: [] }] }, { privateKeyPem: kp.privateKeyPem });
    check(base.envelope, (e) => ({ ok: ratchet.evaluateRatchet({ baselineInput: e, currentSarifInput: { version: '2.1.0', runs: [{ results: [] }] }, publicKeyPem: kp.publicKeyPem, requireSignature: true }).verdict === 'PASSED' }));
    check(ssh.signHostAuditReport({ status: 'PASSED', target: 'host', files: [{ path: 'sshd_config', sha256: h }], findings: [], notChecked: [] }, kp.privateKeyPem), (e) => ssh.verifyHostAuditDsse(e, kp.publicKeyPem));
    check(staging.signStagingVerification({ status: 'PASSED', target: 'stg' }, kp.privateKeyPem), (e) => staging.verifyStagingVerification(e, kp.publicKeyPem));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-w4b-'));
    try {
      fs.writeFileSync(path.join(tmp, 'Dockerfile'), 'FROM node:22@sha256:' + 'a'.repeat(64) + '\nUSER node\n');
      fs.writeFileSync(path.join(tmp, 'SECURITY.md'), '# Security Policy\n');
      check(oci.auditOciBuildDir(tmp, { privateKeyPem: kp.privateKeyPem }).dsse, (e) => oci.verifyOciAttestation(e, kp.publicKeyPem));
      check(soc2.auditSoc2({ dir: tmp, privateKeyPem: kp.privateKeyPem }).dsse, (e) => soc2.verifySoc2Envelope(e, kp.publicKeyPem));
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
});
