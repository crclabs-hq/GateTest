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

  it('adversarial controls: Buffer PEMs accepted, malformed key objects fail closed without throwing, and appliance keyed path rejects malformed extra signatures', (t) => {
    const kp = genEd25519();
    const pubBuf = Buffer.from(kp.publicKey, 'utf8');
    const ts = '2026-12-08T00:00:00.000Z';
    const fakeKeyObj = { type: 'public' };
    const throwingKeyObj = { type: 'public', export() { throw new Error('boom'); } };

    // (a) model-artifact-verifier: Buffer PEM accepted; malformed key objects fail closed (no TypeError)
    const model = require('../src/core/model-artifact-verifier');
    const modelDir = makeTempDir('gt-w9-model-');
    t.after(() => removeTempDir(modelDir));
    const gguf = Buffer.alloc(24);
    gguf.write('GGUF', 0, 'ascii');
    gguf.writeUInt32LE(3, 4);
    fs.writeFileSync(path.join(modelDir, 'shard.gguf'), gguf);
    const manEnv = signDsseStatement({ files: { 'shard.gguf': sha256Hex(gguf) } }, kp.privateKey, { predicateType: model.MODEL_VERIFY_PREDICATE_TYPE });
    fs.writeFileSync(path.join(modelDir, 'model-manifest.dsse.json'), JSON.stringify(manEnv), 'utf8');
    const okModel = model.verifyModelArtifacts(modelDir, { publicKeyPem: pubBuf });
    assert.equal(okModel.verdict, 'PASSED');
    assert.equal(okModel.manifestVerified, true);
    for (const badKey of [fakeKeyObj, throwingKeyObj]) {
      const badModel = model.verifyModelArtifacts(modelDir, { publicKeyPem: badKey });
      assert.equal(badModel.verdict, 'BLOCKED');
      assert.equal(badModel.manifestVerified, false);
      assert.ok(badModel.findings.some((f) => f.ruleId === 'ai:manifest-digest-or-sig-mismatch'));
    }

    // (b) baseline-suppression: Buffer PEM accepted; malformed key objects fail closed (no TypeError)
    const baseline = require('../src/core/baseline-suppression');
    const bm = baseline.createBaselineManifest([], { approver: 'sec', reason: 'approved-baseline', expiresAt: '2027-01-01T00:00:00.000Z', now: ts });
    const bEnv = baseline.signBaselineManifest(bm, kp.privateKey);
    assert.equal(baseline.verifyBaselineSignature(bEnv, pubBuf).ok, true);
    assert.equal(baseline.verifyBaselineSignature(bEnv, fakeKeyObj).ok, false);
    assert.equal(baseline.verifyBaselineSignature(bEnv, throwingKeyObj).ok, false);

    // (c) appliance-bundle-verifier: keyed path & intake receipt both BLOCK [validSig, malformedExtraSig]
    const appliance = require('../src/core/appliance-bundle-verifier');
    const appDir = makeTempDir('gt-w9-app-');
    t.after(() => removeTempDir(appDir));
    const pkgBuf = Buffer.from('{"name":"demo","version":"1.0.0"}\n', 'utf8');
    fs.writeFileSync(path.join(appDir, 'package.json'), pkgBuf);
    const manObj = { schemaVersion: '1.0.0', version: '1.0.0', fileCount: 1, totalBytes: pkgBuf.length, files: [{ path: 'package.json', sha256: sha256Hex(pkgBuf), bytes: pkgBuf.length }] };
    const manBuf = Buffer.from(`${JSON.stringify(manObj, null, 2)}\n`, 'utf8');
    fs.writeFileSync(path.join(appDir, 'release-manifest.json'), manBuf);
    const manSha = sha256Hex(manBuf);
    const validBundleEnv = signDsseStatement({ manifestSha256: manSha, fileCount: 1, version: '1.0.0' }, kp.privateKey, {
      predicateType: appliance.APPLIANCE_PREDICATE_TYPE,
      subjects: [{ name: 'release-manifest.json', digest: { sha256: manSha } }],
    });
    const dsseFile = path.join(appDir, 'release-manifest.dsse.json');
    fs.writeFileSync(dsseFile, JSON.stringify(validBundleEnv), 'utf8');
    assert.equal(appliance.verifyApplianceBundle(appDir, { publicKeyPem: kp.publicKey, requireSigned: true }).verdict, 'PASSED');
    const poisonedBundleEnv = { ...validBundleEnv, signatures: [...validBundleEnv.signatures, { keyid: '', sig: 'not-base64!!!' }] };
    fs.writeFileSync(dsseFile, JSON.stringify(poisonedBundleEnv), 'utf8');
    const poisonedRes = appliance.verifyApplianceBundle(appDir, { publicKeyPem: kp.publicKey, requireSigned: true });
    assert.equal(poisonedRes.verdict, 'BLOCKED');
    assert.ok(poisonedRes.findings.some((f) => f.ruleId === 'appliance-dsse-signature-invalid'));
    const validReceipt = appliance.signIntakeReceiptEnvelope({ verifiedAt: ts, verdict: 'PASSED', exitCode: 0, verifiedFileCount: 1, intakeDigestSha256: manSha, manifestSha256: manSha, findings: [], notChecked: [] }, kp.privateKey);
    const poisonedReceipt = { ...validReceipt, signatures: [...validReceipt.signatures, { keyid: '', sig: 'not-base64!!!' }] };
    assert.equal(appliance.verifyIntakeReceiptEnvelope(poisonedReceipt, kp.publicKey).ok, false);
  });
});
