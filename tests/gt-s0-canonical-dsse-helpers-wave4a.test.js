'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const dsse = require('../src/core/dsse-envelope');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.resolve(__dirname, '..');
const WAVE4A = Object.freeze([
  'src/core/agent-policy-verifier.js', 'src/core/appliance-bundle-verifier.js',
  'src/core/appliance-license.js', 'src/core/attestation-ledger.js',
  'src/core/baseline-suppression.js', 'src/core/compliance-correlator.js',
  'src/core/compliance-engagement.js', 'src/core/compliance-evidence-matrix.js',
  'src/core/cra-annex-builder.js', 'src/core/eu-ai-act-conformity.js',
]);
const genEd25519 = () => crypto.generateKeyPairSync('ed25519', {
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const tamper = (env) => {
  const b = Buffer.from(env.payload, 'base64');
  b[b.length - 2] ^= 0x01;
  return { ...env, payload: b.toString('base64') };
};
const checkRoundTrip = (env, verifyFn, label) => {
  assert.equal(verifyFn(env).ok, true, `${label}: valid envelope must verify`);
  assert.equal(verifyFn({ ...env, payload: 'AB==' }).ok, false, `${label}: malleable base64 must reject`);
  assert.equal(verifyFn(tamper(env)).ok, false, `${label}: tampered payload must reject`);
};

describe('[GT-S.0] Wave 4A canonical DSSE helper unification', () => {
  it('all 10 Wave 4A modules import ./dsse-envelope and define zero local duplicate helpers', () => {
    const forbidden = [/\bfunction\s+decodeStrictBase64\s*\(/, /\bfunction\s+safeHexEqual\s*\(/, /\bconst\s+safeHexEqual\s*=/, /\bfunction\s+canonicalJson\s*\(/, /\bfunction\s+dssePae\s*\(/, /\bSTRICT_B64_RE\b/];
    for (const rel of WAVE4A) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.match(src, /require\(['"]\.\/dsse-envelope['"]\)/, `${rel} must import ./dsse-envelope`);
      for (const re of forbidden) assert.equal(re.test(src), false, `${rel} must not define ${re}`);
    }
  });

  it('migrated modules round-trip Ed25519 DSSE and reject malleable base64 ("AB==") & tampered payloads', (t) => {
    const kp = genEd25519();
    const now = '2026-06-01T00:00:00.000Z';
    const lic = require('../src/core/appliance-license');
    const base = require('../src/core/baseline-suppression');
    const eng = require('../src/core/compliance-engagement');
    const corr = require('../src/core/compliance-correlator');
    const cra = require('../src/core/cra-annex-builder');
    const ai = require('../src/core/eu-ai-act-conformity');
    const mat = require('../src/core/compliance-evidence-matrix');
    const abv = require('../src/core/appliance-bundle-verifier');
    const agp = require('../src/core/agent-policy-verifier');
    const led = require('../src/core/attestation-ledger');

    checkRoundTrip(lic.issueLicense({ licenseId: 'l1', customerOrg: 'Acme', tier: 'sovereign-appliance', entitledPacks: ['core'], maxRepos: 5, issuedAt: '2026-01-01T00:00:00.000Z', expiresAt: '2027-01-01T00:00:00.000Z' }, { privateKeyPem: kp.privateKey, keyId: 'k1' }), (e) => lic.verifyLicense(e, { publicKeyPem: kp.publicKey, now }), 'appliance-license');
    checkRoundTrip(base.signBaselineManifest(base.createBaselineManifest([], { approver: 'sec', reason: 'approved-baseline', expiresAt: '2026-06-20T00:00:00.000Z', now }), kp.privateKey), (e) => base.verifyBaselineSignature(e, kp.publicKey), 'baseline-suppression');
    checkRoundTrip(eng.signEngagementScope({ engagementId: 'e1', clientLegalName: 'Acme', authorizingOfficer: 'CISO', counselSignoffRef: 'L1', authorizedTargets: { domains: ['example.com'], repos: ['acme/app'] }, allowedModes: ['static-ast'], validFrom: '2026-01-01T00:00:00.000Z', validUntil: '2026-12-31T00:00:00.000Z' }, kp.privateKey), (e) => eng.verifyEngagementScope(e, kp.publicKey, { nowIso: now }), 'compliance-engagement');
    checkRoundTrip(corr.signCorrelatedDossier(corr.correlateComplianceFindings({ gatetestFindings: [] }, { generatedAt: now }), kp.privateKey), (e) => corr.verifyCorrelatedDossier(e, kp.publicKey), 'compliance-correlator');
    checkRoundTrip(cra.signCraAnnex(cra.buildCraTechnicalAnnex({}, { generatedAt: now }), kp.privateKey), (e) => cra.verifyCraAnnex(e, kp.publicKey), 'cra-annex-builder');
    checkRoundTrip(ai.signAiActDossier(ai.evaluateAiActReadiness({}, { evaluatedAt: now }), kp.privateKey), (e) => ai.verifyAiActDossier(e, kp.publicKey), 'eu-ai-act-conformity');
    checkRoundTrip(mat.signComplianceMatrix({ verdict: 'NOT CHECKED', controls: [] }, kp.privateKey), (e) => mat.verifyComplianceMatrixEnvelope(e, kp.publicKey), 'compliance-evidence-matrix');
    checkRoundTrip(abv.signIntakeReceiptEnvelope({ verifiedAt: now, verdict: 'NOT CHECKED', exitCode: 2, verifiedFileCount: 0, findings: [], notChecked: [] }, kp.privateKey), (e) => abv.verifyIntakeReceiptEnvelope(e, kp.publicKey), 'appliance-bundle-verifier');
    assert.equal(agp.verifyAgentPolicyAttestation({ payloadType: dsse.DSSE_PAYLOAD_TYPE, payload: 'AB==', signatures: [{ keyid: dsse.keyIdForPublicKey(kp.publicKey), sig: 'AB==' }] }, kp.publicKey).ok, false);

    assert.equal(led.canonicalJson({ b: 1, a: [undefined, 2] }), dsse.canonicalJson({ b: 1, a: [undefined, 2] }));
    const dir = makeTempDir('gt-w4a-led-');
    t.after(() => removeTempDir(dir));
    const lp = path.join(dir, 'ledger.ndjson');
    led.initLedger(lp, { operatorKeyId: 'op-1', operatorPublicKeyPem: kp.publicKey, operatorPrivateKeyPem: kp.privateKey, timestamp: now });
    assert.equal(led.verifyLedger(lp, { operatorPublicKeyPem: kp.publicKey }).ok, true);
  });
});
