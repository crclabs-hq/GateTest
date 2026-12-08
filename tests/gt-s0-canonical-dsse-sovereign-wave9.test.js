'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DSSE_PAYLOAD_TYPE, sha256Hex, signDsseStatement } = require('../src/core/dsse-envelope');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.resolve(__dirname, '..');
const WAVE9 = Object.freeze([
  'src/core/agent-policy-verifier.js', 'src/core/appliance-bundle-verifier.js',
  'src/core/audit-evidence-redactor.js', 'src/core/baseline-suppression.js',
  'src/core/model-artifact-verifier.js', 'src/core/oci-hardening-attestor.js',
  'src/core/sbom-vex-diff.js', 'src/core/security-baseline-ratchet.js',
]);
const genEd25519 = () => crypto.generateKeyPairSync('ed25519', {
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const tamperPayload = (env) => {
  const bytes = Buffer.from(env.payload, 'base64');
  bytes[bytes.length - 2] ^= 0x01;
  return { ...env, payload: bytes.toString('base64') };
};
const tamperSig = (env) => ({ ...env, signatures: env.signatures.map((s) => ({ ...s, sig: Buffer.alloc(64, 7).toString('base64') })) });

describe('[GT-S.0] Wave L9 canonical dsse-envelope unification (8 sovereign & artifact modules)', () => {
  it('anti-accretion: all 8 modules import ./dsse-envelope with zero local Ed25519 sign/verify boilerplate', () => {
    const forbidden = [/\bcrypto\.sign\s*\(/, /\bcrypto\.verify\s*\(/, /asymmetricKeyType\s*!==\s*['"]ed25519['"]/, /\bfunction\s+(?:signPolicyStatement|signOciStatement|verifyDsseRaw)\s*\(/];
    for (const rel of WAVE9) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.match(src, /require\(['"]\.\/dsse-envelope['"]\)/, `${rel} must import ./dsse-envelope`);
      for (const re of forbidden) assert.equal(re.test(src), false, `${rel} must not contain ${re}`);
    }
  });

  it('round-trip, tamper/sig/wrong-key/wrong-predicateType/custom-keyId-mismatch rejection, and missing-key not-checked across all 8 modules', (t) => {
    const kp1 = genEd25519();
    const kp2 = genEd25519();
    const ts = '2026-12-08T00:00:00.000Z';
    const h = sha256Hex('gatetest-wave9');
    const tmp = makeTempDir('gt-dsse-w9-');
    t.after(() => removeTempDir(tmp));
    fs.writeFileSync(path.join(tmp, '.mcp.json'), JSON.stringify({ mcpServers: { docs: { url: 'https://mcp.example.invalid/v1' } } }));
    fs.writeFileSync(path.join(tmp, 'Dockerfile'), `FROM alpine:3.20@sha256:${h}\nUSER 10001:10001\n`);
    fs.writeFileSync(path.join(tmp, '.dockerignore'), '.git\n');

    const agent = require('../src/core/agent-policy-verifier');
    const appliance = require('../src/core/appliance-bundle-verifier');
    const redactor = require('../src/core/audit-evidence-redactor');
    const baseline = require('../src/core/baseline-suppression');
    const model = require('../src/core/model-artifact-verifier');
    const oci = require('../src/core/oci-hardening-attestor');
    const sbom = require('../src/core/sbom-vex-diff');
    const ratchet = require('../src/core/security-baseline-ratchet');

    const wrongPredEnv = signDsseStatement({ verdict: 'PASSED' }, kp1.privateKey, { predicateType: 'https://gatetest.io/attestations/wrong-predicate/v1' });
    const receiptReport = { verifiedAt: ts, verdict: 'PASSED', exitCode: 0, version: '2.0.0', fileCount: 1, verifiedFileCount: 1, totalBytes: 10, manifestSha256: h, sha256sumsDigest: h, intakeDigestSha256: h, signature: { present: true, verified: true }, findings: [], notChecked: [] };
    const redactReport = { subject: 's.json', redactedAt: ts, verdict: 'PASSED', inputDigestSha256: h, outputDigestSha256: h, files: [{ path: 's.json' }], redactionCount: 0, counts: { EMAIL: 0 }, notChecked: [], leaks: [] };
    const manifest = baseline.createBaselineManifest([], { approver: 'sec', reason: 'approved-baseline', expiresAt: '2027-01-01T00:00:00.000Z', now: ts });
    const modelReport = { auditedAt: ts, verdict: 'PASSED', exitCode: 0, reportDigestSha256: h, artifacts: [{ path: 'm.gguf', sha256: h }], findings: [], notChecked: [], manifestVerified: true };
    const bom = { bomFormat: 'CycloneDX', components: [] };
    const sarif = { version: '2.1.0', runs: [{ results: [] }] };
    const snap = ratchet.createSignedBaseline(sarif, { now: ts }).baseline;

    const cases = [
      ['agent-policy-verifier', agent.auditAgentPolicyDir(tmp, { privateKeyPem: kp1.privateKey, issuedAt: ts }).dsse, agent.auditAgentPolicyDir(tmp, { privateKeyPem: kp1.privateKey, issuedAt: ts, keyId: 'custom-agent-kid' }).dsse, 'custom-agent-kid', DSSE_PAYLOAD_TYPE, (e, p) => agent.verifyAgentPolicyAttestation(e, p)],
      ['appliance-bundle-verifier', appliance.signIntakeReceiptEnvelope(receiptReport, kp1.privateKey), appliance.signIntakeReceiptEnvelope(receiptReport, kp1.privateKey, 'custom-app-kid'), 'custom-app-kid', DSSE_PAYLOAD_TYPE, (e, p) => appliance.verifyIntakeReceiptEnvelope(e, p)],
      ['audit-evidence-redactor', redactor.signRedactionCertificate(redactReport, kp1.privateKey), redactor.signRedactionCertificate(redactReport, kp1.privateKey, 'custom-red-kid'), 'custom-red-kid', DSSE_PAYLOAD_TYPE, (e, p) => redactor.verifyRedactionCertificate(e, p)],
      ['baseline-suppression', baseline.signBaselineManifest(manifest, kp1.privateKey), baseline.signBaselineManifest(manifest, kp1.privateKey, 'custom-base-kid'), 'custom-base-kid', baseline.BASELINE_PAYLOAD_TYPE, (e, p) => baseline.verifyBaselineSignature(e, p)],
      ['model-artifact-verifier', model.signModelVerificationReport(modelReport, kp1.privateKey), model.signModelVerificationReport(modelReport, kp1.privateKey, 'custom-mod-kid'), 'custom-mod-kid', DSSE_PAYLOAD_TYPE, (e, p) => model.verifyModelVerificationEnvelope(e, p)],
      ['oci-hardening-attestor', oci.auditOciBuildDir(tmp, { privateKeyPem: kp1.privateKey, issuedAt: ts }).dsse, oci.auditOciBuildDir(tmp, { privateKeyPem: kp1.privateKey, issuedAt: ts, keyId: 'custom-oci-kid' }).dsse, 'custom-oci-kid', DSSE_PAYLOAD_TYPE, (e, p) => oci.verifyOciAttestation(e, p)],
      ['sbom-vex-diff', sbom.diffCycloneDxBundles(bom, bom, { privateKeyPem: kp1.privateKey, timestamp: ts }).dsse, sbom.diffCycloneDxBundles(bom, bom, { privateKeyPem: kp1.privateKey, timestamp: ts, keyId: 'custom-sbom-kid' }).dsse, 'custom-sbom-kid', DSSE_PAYLOAD_TYPE, (e, p) => sbom.verifySbomVexDiffEnvelope(e, p)],
      ['security-baseline-ratchet', ratchet.signBaselineSnapshot(snap, kp1.privateKey).envelope, ratchet.signBaselineSnapshot(snap, kp1.privateKey, { envelopeKeyId: 'custom-rat-kid' }).envelope, 'custom-rat-kid', DSSE_PAYLOAD_TYPE, (e, p) => {
        const r = ratchet.evaluateRatchet({ baselineInput: e, currentSarifInput: sarif, publicKeyPem: p, requireSignature: true });
        return { ok: r.verdict === 'PASSED', status: r.signature.status };
      }],
    ];

    for (const [name, env, customEnv, customKid, payloadType, verify] of cases) {
      assert.equal(env.payloadType, payloadType, `${name}: payloadType`);
      assert.equal(verify(env, kp1.publicKey).ok, true, `${name}: valid round-trip`);
      assert.equal(verify(tamperPayload(env), kp1.publicKey).ok, false, `${name}: tampered payload rejected`);
      assert.equal(verify(tamperSig(env), kp1.publicKey).ok, false, `${name}: tampered sig rejected`);
      assert.equal(verify(env, kp2.publicKey).ok, false, `${name}: wrong public key rejected`);
      const noKey = verify(env, null);
      assert.equal(noKey.ok, false, `${name}: missing public key rejected`);
      assert.equal(noKey.status, 'not-checked', `${name}: missing public key status 'not-checked'`);
      assert.equal(verify(wrongPredEnv, kp1.publicKey).ok, false, `${name}: wrong predicateType rejected`);
      assert.equal(customEnv.signatures[0].keyid, customKid, `${name}: custom keyId override stored`);
      assert.equal(verify(customEnv, kp1.publicKey).ok, false, `${name}: custom keyId mismatch rejected`);
    }
  });
});
