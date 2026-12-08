'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DSSE_PAYLOAD_TYPE, canonicalJson, sha256Hex, keyIdForPublicKey, signDsseStatement } = require('../src/core/dsse-envelope');
const fleet = require('../src/core/fleet-posture-rollup');
const iac = require('../src/core/iac-policy-suite');
const notices = require('../src/core/license-notice-generator');
const kev = require('../src/core/offline-kev-triage');
const drift = require('../src/core/posture-drift-tracker');
const sarifPol = require('../src/core/sarif-policy-evaluator');
const sarifGate = require('../src/core/sarif-policy-gate');
const sbom = require('../src/core/sbom-ntia-validator');

const ROOT = path.resolve(__dirname, '..');
const WAVE8 = Object.freeze([
  'src/core/fleet-posture-rollup.js',
  'src/core/iac-policy-suite.js',
  'src/core/license-notice-generator.js',
  'src/core/offline-kev-triage.js',
  'src/core/posture-drift-tracker.js',
  'src/core/sarif-policy-evaluator.js',
  'src/core/sarif-policy-gate.js',
  'src/core/sbom-ntia-validator.js',
]);

const genEd25519 = () => crypto.generateKeyPairSync('ed25519', {
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

describe('[GT-S.0] Wave L8 canonical src/core/dsse-envelope.js (8 supply-chain/SBOM/SARIF modules)', () => {
  it('anti-accretion: all 8 modules import ./dsse-envelope with zero local Ed25519 DSSE boilerplate', () => {
    const forbidden = [
      /\bcrypto\.sign\s*\(/, /\bcrypto\.verify\s*\(/, /asymmetricKeyType\s*!==\s*['"]ed25519['"]/,
      /\bfunction\s+signDsseStatement\s*\(/, /\bfunction\s+verifyRawDsse\s*\(/,
      /\bfunction\s+verifyDsseEd25519\s*\(/, /\bfunction\s+verifyDsseSig\s*\(/,
      /\bfunction\s+signNoticesDsse\s*\(/, /\bfunction\s+parsePublicKey\s*\(/,
      /\bfunction\s+decodeStrictBase64\s*\(/, /\bfunction\s+safeHexEqual\s*\(/,
      /\bfunction\s+dssePae\s*\(/, /\bfunction\s+canonicalJson\s*\(/,
    ];
    for (const rel of WAVE8) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.match(src, /require\(['"]\.\/dsse-envelope['"]\)/, `${rel} must import ./dsse-envelope`);
      assert.match(src, /\bsignDsseStatement\b/, `${rel} must use signDsseStatement`);
      assert.match(src, /\bverifyDsseStatement\b/, `${rel} must use verifyDsseStatement`);
      for (const re of forbidden) assert.equal(re.test(src), false, `${rel} must not contain ${re}`);
    }
  });

  it('proves round-trip, tamper/wrong-key/wrong-predicateType rejection, missing-key not-checked honesty, and custom keyId override/mismatch across all 8 modules', () => {
    const kp1 = genEd25519();
    const kp2 = genEd25519();
    const expectedKid = keyIdForPublicKey(kp1.publicKey);
    const h = sha256Hex('gatetest-wave8');
    const customKid = 'custom-wave8-kid';

    const cleanSbom = {
      bomFormat: 'CycloneDX', specVersion: '1.6',
      metadata: { component: { name: 'wave8-app', version: '1.0.0' } },
      components: [{ name: 'lib-a', version: '1.0.0', purl: 'pkg:npm/lib-a@1.0.0', licenses: [{ license: { id: 'MIT' } }] }],
    };
    const sarifDoc = { $schema: 'https://json.schemastore.org/sarif-2.1.0.json', version: '2.1.0', runs: [{ tool: { driver: { name: 'tool-a', rules: [] } }, results: [] }] };
    const sarifPolCore = { verdict: 'PASSED', filesIngested: ['a.sarif'], toolsIngested: ['tool-a'], counts: { activeErrors: 0 }, policy: { maxErrors: 0 }, violations: [], notChecked: [], policyDigestSha256: h, mergedSarifSha256: h };
    const sarifPolReport = { ...sarifPolCore, inDir: '/tmp/sarif', evaluationDigestSha256: sha256Hex(canonicalJson(sarifPolCore)), mergedSarif: sarifDoc };
    const waivers = [{ ruleId: 'SEC-1', reason: 'mitigated', approvedBy: 'sec', expiresAtIso: '2027-01-01T00:00:00Z' }];

    const cases = [
      ['fleet-posture-rollup', 'not-checked', (o) => fleet.signFleetRollup({ status: 'PASSED', fleetName: 'acme', evidenceDigestSha256: h, summary: { blocked: 0, notChecked: 0 }, notChecked: [] }, kp1.privateKey, o), (e, pk) => fleet.verifyFleetRollupEnvelope(e, pk)],
      ['iac-policy-suite', 'not-checked', (o) => iac.signIacPolicyReport({ verdict: 'PASSED', rootDir: '/tmp/iac', iacDigestSha256: h, summary: { filesScanned: 1, blocked: 0, advisory: 0 }, domains: {}, scannedFiles: ['a.tf'], notChecked: [], findings: [] }, kp1.privateKey, o), (e, pk) => iac.verifyIacPolicyDsse(e, pk)],
      ['license-notice-generator', 'not-checked', (o) => notices.generateThirdPartyNotices(cleanSbom, { privateKeyPem: kp1.privateKey, ...o }).dsse, (e, pk) => notices.verifyThirdPartyNoticesDsse(e, pk)],
      ['offline-kev-triage', 'not-checked', (o) => kev.signTriageReport({ verdict: 'PASSED', triageDigestSha256: h, findings: [], notChecked: [] }, kp1.privateKey, o), (e, pk) => kev.verifyTriageEnvelope(e, pk)],
      ['posture-drift-tracker', 'not-checked', (o) => drift.signDriftReport({ verdict: 'PASSED', evidenceDigestSha256: h, findings: [], notChecked: [] }, kp1.privateKey, o), (e, pk) => drift.verifyDriftEnvelope(e, pk)],
      ['sarif-policy-evaluator', 'not-checked', (o) => sarifPol.signSarifPolicyReport(sarifPolReport, kp1.privateKey, o), (e, pk) => sarifPol.verifySarifPolicyEnvelope(e, pk)],
      ['sarif-policy-gate:report', 'NOT CHECKED', (o) => sarifGate.evaluateSarifPolicyGate([sarifDoc], { nowIso: '2026-12-08T00:00:00Z', privateKeyPem: kp1.privateKey, ...o }).dsse, (e, pk) => sarifGate.verifySarifGateDsse(e, pk)],
      ['sarif-policy-gate:waiver', 'NOT CHECKED', (o) => sarifGate.signWaiverBundle(waivers, kp1.privateKey, o), (e, pk) => sarifGate.verifyWaiverBundleDsse(e, pk)],
      ['sbom-ntia-validator', 'not-checked', (o) => sbom.signSbomValidationReport({ verdict: 'PASSED', digestSha256: h, summary: { documentsValidated: 1, blocked: 0 }, documents: [], notChecked: [], findings: [] }, kp1.privateKey, o), (e, pk) => sbom.verifySbomValidationEnvelope(e, pk)],
    ];

    const wrongPredEnv = signDsseStatement({ status: 'PASSED', verdict: 'PASSED' }, kp1.privateKey, { predicateType: 'https://gatetest.io/attestations/wrong-predicate/v1' });

    for (const [name, expectedNoKeyStatus, signFn, verifyFn] of cases) {
      const env = signFn({});
      assert.equal(env.payloadType, DSSE_PAYLOAD_TYPE, `${name}: payloadType`);
      assert.equal(env.signatures[0].keyid, expectedKid, `${name}: default keyid`);

      const okRes = verifyFn(env, kp1.publicKey);
      assert.equal(okRes.ok, true, `${name}: valid signature verifies`);
      assert.equal(okRes.keyId, expectedKid, `${name}: keyId matches`);

      const payloadBytes = Buffer.from(env.payload, 'base64');
      payloadBytes[payloadBytes.length - 2] ^= 0x01;
      assert.equal(verifyFn({ ...env, payload: payloadBytes.toString('base64') }, kp1.publicKey).ok, false, `${name}: tampered payload rejected`);
      assert.equal(verifyFn({ ...env, payload: 'AB==' }, kp1.publicKey).ok, false, `${name}: malleable base64 rejected`);

      const sigBytes = Buffer.from(env.signatures[0].sig, 'base64');
      sigBytes[0] ^= 0xff;
      assert.equal(verifyFn({ ...env, signatures: [{ keyid: expectedKid, sig: sigBytes.toString('base64') }] }, kp1.publicKey).ok, false, `${name}: tampered sig rejected`);
      assert.equal(verifyFn(env, kp2.publicKey).ok, false, `${name}: wrong key rejected`);
      assert.equal(verifyFn(wrongPredEnv, kp1.publicKey).ok, false, `${name}: wrong predicateType rejected`);

      const noKey = verifyFn(env, null);
      assert.equal(noKey.ok, false, `${name}: missing key fails closed`);
      assert.equal(noKey.status, expectedNoKeyStatus, `${name}: missing key returns ${expectedNoKeyStatus}`);

      const customEnv = signFn({ keyId: customKid });
      assert.equal(customEnv.signatures[0].keyid, customKid, `${name}: custom keyId override applied`);
      assert.equal(verifyFn(customEnv, kp1.publicKey).ok, false, `${name}: custom keyId mismatch rejected`);
      assert.equal(verifyFn({ ...env, signatures: [{ ...env.signatures[0], keyid: 'f'.repeat(64) }] }, kp1.publicKey).ok, false, `${name}: mismatched hex keyid rejected`);
    }
  });
});
