'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, signDsseStatement } = require('../src/core/dsse-envelope');

const ROOT = path.resolve(__dirname, '..');
const WAVE5 = Object.freeze([
  'src/core/eu-ai-act-audit.js',
  'src/core/dora-ict-audit.js',
  'src/core/hipaa-safeguards-audit.js',
  'src/core/iso27001-annex-a-audit.js',
  'src/core/nist-ssdf-audit.js',
  'src/core/pci-dss-v4-audit.js',
  'src/core/soc2-audit.js',
  'src/core/compliance-crosswalk.js',
]);

const genEd25519 = () => crypto.generateKeyPairSync('ed25519', {
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

describe('[GT-S.0] canonical src/core/dsse-envelope.js compliance wave 5 (8 modules)', () => {
  it('anti-accretion: all 8 compliance modules import ./dsse-envelope with zero local Ed25519/DSSE boilerplate', () => {
    const forbidden = [
      /\bcrypto\.sign\s*\(/,
      /\bcrypto\.verify\s*\(/,
      /asymmetricKeyType\s*!==\s*['"]ed25519['"]/,
      /\bfunction\s+verifyDsseEd25519\s*\(/,
      /\bconst\s+decodeStrictBase64\s*=/,
      /require\(['"]node:crypto['"]\)/,
    ];
    for (const rel of WAVE5) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.match(src, /require\(['"]\.\/dsse-envelope['"]\)/, `${rel} must import ./dsse-envelope`);
      for (const re of forbidden) assert.equal(re.test(src), false, `${rel} must not contain ${re}`);
    }
  });

  it('round-trip, tamper, wrong-key, missing-key not-checked, wrong predicateType, and custom keyId across all 8 modules', () => {
    const kp1 = genEd25519();
    const kp2 = genEd25519();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-dsse-w5-'));
    try {
      const euAi = require('../src/core/eu-ai-act-audit');
      const dora = require('../src/core/dora-ict-audit');
      const hipaa = require('../src/core/hipaa-safeguards-audit');
      const iso = require('../src/core/iso27001-annex-a-audit');
      const nist = require('../src/core/nist-ssdf-audit');
      const pci = require('../src/core/pci-dss-v4-audit');
      const soc2 = require('../src/core/soc2-audit');
      const xwalk = require('../src/core/compliance-crosswalk');

      fs.writeFileSync(path.join(tmp, 'clean.json'), JSON.stringify({ verdict: 'PASSED', checks: [{ ruleId: 'security:secret-leak', passed: true, cwe: 'CWE-798' }] }));
      fs.writeFileSync(path.join(tmp, 'SECURITY.md'), '# Security Policy\n');

      const cases = [
        ['eu-ai-act', euAi.auditEuAiAct({ dir: tmp }), euAi.signEuAiActReport, euAi.verifyEuAiActEnvelope, euAi.EU_AI_ACT_PREDICATE_TYPE],
        ['dora-ict', dora.auditDoraResilience(tmp, { now: '2026-12-08T00:00:00Z' }), dora.signDoraEnvelope, dora.verifyDoraEnvelope, dora.DORA_PREDICATE_TYPE],
        ['hipaa', hipaa.auditHipaaSafeguards({ dir: tmp }), hipaa.signHipaaAuditReport, hipaa.verifyHipaaAuditEnvelope, hipaa.HIPAA_SAFEGUARDS_PREDICATE_TYPE],
        ['iso27001', iso.auditIso27001AnnexA({ dir: tmp }), iso.signIso27001Report, iso.verifyIso27001Envelope, iso.ISO27001_AUDIT_PREDICATE_TYPE],
        ['nist-ssdf', nist.auditNistSsdf({ dir: tmp }), nist.signNistSsdfReport, nist.verifyNistSsdfEnvelope, nist.NIST_SSDF_PREDICATE_TYPE],
        ['pci-dss-v4', pci.auditPciDssV4({ dir: tmp }), pci.signPciDssV4Report, pci.verifyPciDssV4Envelope, pci.PCI_DSS_V4_PREDICATE_TYPE],
        ['soc2', soc2.auditSoc2({ dir: tmp, now: '2026-12-08T00:00:00Z' }), soc2.signSoc2Report, soc2.verifySoc2Envelope, soc2.SOC2_AUDIT_PREDICATE_TYPE],
        ['crosswalk', xwalk.aggregateCrosswalk(tmp), xwalk.signCrosswalkAttestation, xwalk.verifyCrosswalkAttestation, xwalk.CROSSWALK_PREDICATE_TYPE],
      ];

      for (const [name, report, sign, verify, predicateType] of cases) {
        const env = sign(report, kp1.privateKey);
        assert.equal(env.payloadType, DSSE_PAYLOAD_TYPE, `${name}: payloadType`);
        const okRes = verify(env, kp1.publicKey);
        assert.equal(okRes.verified, true, `${name}: round-trip verified`);
        assert.equal(okRes.ok, true, `${name}: round-trip ok`);
        assert.equal(okRes.status, 'verified', `${name}: round-trip status`);
        assert.equal(okRes.statement._type, IN_TOTO_STATEMENT_TYPE, `${name}: in-toto _type`);
        assert.equal(okRes.statement.predicateType, predicateType, `${name}: predicateType`);

        const pBytes = Buffer.from(env.payload, 'base64');
        pBytes[pBytes.length - 2] ^= 0x01;
        const badPayload = verify({ ...env, payload: pBytes.toString('base64') }, kp1.publicKey);
        assert.equal(badPayload.verified, false, `${name}: tampered payload rejected`);
        assert.equal(badPayload.status, 'invalid', `${name}: tampered payload status`);

        const sBytes = Buffer.from(env.signatures[0].sig, 'base64');
        sBytes[0] ^= 0xff;
        const badSig = verify({ ...env, signatures: [{ ...env.signatures[0], sig: sBytes.toString('base64') }] }, kp1.publicKey);
        assert.equal(badSig.verified, false, `${name}: tampered sig rejected`);
        assert.equal(badSig.status, 'invalid', `${name}: tampered sig status`);

        const wrongKey = verify(env, kp2.publicKey);
        assert.equal(wrongKey.verified, false, `${name}: wrong key rejected`);
        assert.equal(wrongKey.status, 'invalid', `${name}: wrong key status`);

        const noKey = verify(env, null);
        assert.equal(noKey.verified, false, `${name}: missing key rejected`);
        assert.equal(noKey.status, 'not-checked', `${name}: missing key not-checked`);

        const wrongPred = signDsseStatement(report, kp1.privateKey, { predicateType: 'https://gatetest.io/wrong/v1' });
        const badPred = verify(wrongPred, kp1.publicKey);
        assert.equal(badPred.verified, false, `${name}: wrong predicateType rejected`);
        assert.equal(badPred.status, 'invalid', `${name}: wrong predicateType status`);

        const customKid = `custom-${name}-kid`;
        const customEnv = sign(report, kp1.privateKey, customKid);
        assert.equal(customEnv.signatures[0].keyid, customKid, `${name}: custom keyId written`);
        const customOk = verify(customEnv, kp1.publicKey, { keyId: customKid });
        assert.equal(customOk.verified, true, `${name}: custom keyId verified`);
        assert.equal(customOk.keyId, customKid, `${name}: custom keyId returned`);
        const customMismatch = verify(customEnv, kp1.publicKey, { keyId: 'mismatched-kid' });
        assert.equal(customMismatch.verified, false, `${name}: custom keyId mismatch rejected`);
        assert.equal(customMismatch.status, 'invalid', `${name}: custom keyId mismatch status`);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
