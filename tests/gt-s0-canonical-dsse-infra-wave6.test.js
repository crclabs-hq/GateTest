'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE,
  canonicalJson, sha256Hex, keyIdForPublicKey, signDsseStatement,
} = require('../src/core/dsse-envelope');

const ROOT = path.resolve(__dirname, '..');
const WAVE6 = Object.freeze([
  'src/core/db-governance-auditor.js',
  'src/core/edge-proxy-posture.js',
  'src/core/helm-kustomize-auditor.js',
  'src/core/repo-governance-auditor.js',
  'src/core/slsa-provenance-verifier.js',
  'src/core/webhook-oauth-auditor.js',
  'src/core/ci-workflow-posture.js',
  'src/core/env-secrets-hygiene.js',
]);

const genEd25519 = () => crypto.generateKeyPairSync('ed25519', {
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

describe('[GT-S.0] canonical src/core/dsse-envelope.js wave 6 (8 infra/governance auditors)', () => {
  it('anti-accretion: all 8 modules import ./dsse-envelope with zero local Ed25519 DSSE boilerplate', () => {
    const forbidden = [
      /crypto\.sign\s*\(/,
      /crypto\.verify\s*\(/,
      /asymmetricKeyType\s*!==\s*['"]ed25519['"]/,
      /\bfunction\s+decodeStrictBase64\s*\(/,
      /\bdssePae\s*\(/,
    ];
    for (const rel of WAVE6) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.match(src, /require\(['"]\.\/dsse-envelope['"]\)/, `${rel} must import ./dsse-envelope`);
      for (const re of forbidden) assert.equal(re.test(src), false, `${rel} must not contain ${re}`);
    }
  });

  it('round-trip, tamper/sig/key/predicate/custom-keyId checks & missing-key honesty across all 8 modules', () => {
    const kp1 = genEd25519();
    const kp2 = genEd25519();
    const expectedKid = keyIdForPublicKey(kp1.publicKey);
    const h = sha256Hex('gatetest-wave6');
    const dbReportDigest = sha256Hex(canonicalJson({ verdict: 'PASSED', schemaDigestSha256: h, findings: [], notChecked: [] }));
    const envMod = require(path.join(ROOT, 'src/core/env-secrets-hygiene.js'));
    const envDigest = sha256Hex(canonicalJson({
      predicateType: envMod.ENV_HYGIENE_PREDICATE_TYPE, verdict: 'PASSED', strictRotation: false,
      auditedFiles: ['.gitignore'], findings: [], notChecked: [],
    }));

    const cases = [
      ['src/core/db-governance-auditor.js', 'signDbGovernanceReport', 'verifyDbGovernanceEnvelope', 'DB_GOVERNANCE_PREDICATE_TYPE', {
        subjectName: 'db', verdict: 'PASSED', exitCode: 0, schemaDigestSha256: h, reportDigestSha256: dbReportDigest,
        inspectedFiles: [{ path: 'schema.prisma', sha256: h }], modelsAudited: 1, findings: [], notChecked: [],
      }, (m, r, k, kid) => m.signDbGovernanceReport(r, k, kid), false],
      ['src/core/edge-proxy-posture.js', 'signEdgeProxyReport', 'verifyEdgeProxyEnvelope', 'EDGE_PROXY_PREDICATE_TYPE', {
        verdict: 'PASSED', configDigestSha256: h, auditedFiles: [{ path: 'nginx.conf', sha256: h }], findings: [], notChecked: [],
      }, (m, r, k, kid) => m.signEdgeProxyReport(r, k, kid), false],
      ['src/core/helm-kustomize-auditor.js', 'signHelmKustomizeReport', 'verifyHelmKustomizeEnvelope', 'HELM_KUSTOMIZE_PREDICATE_TYPE', {
        rootDir: '/tmp/chart', verdict: 'PASSED', digestSha256: h, summary: { filesScanned: 1, blocked: 0, advisory: 0 },
        scannedFiles: ['values.yaml'], notChecked: [], findings: [],
      }, (m, r, k, kid) => m.signHelmKustomizeReport(r, k, kid ? { keyId: kid } : {}), true],
      ['src/core/repo-governance-auditor.js', 'signRepoGovernanceReport', 'verifyRepoGovernanceEnvelope', 'REPO_GOV_PREDICATE_TYPE', {
        rootDir: '/tmp/repo', verdict: 'PASSED', governanceDigestSha256: h, summary: { filesAudited: 1, blocked: 0, advisory: 0 },
        notChecked: [], findings: [],
      }, (m, r, k, kid) => m.signRepoGovernanceReport(r, k, kid ? { keyId: kid } : {}), true],
      ['src/core/slsa-provenance-verifier.js', 'signSlsaVerificationReport', 'verifySlsaVerificationEnvelope', 'SLSA_VERIFY_PREDICATE_TYPE', {
        verdict: 'PASSED', slsaLevel: 'SLSA_BUILD_L3', provenancePath: 'prov.json', verificationDigestSha256: h, findings: [], notChecked: [],
      }, (m, r, k, kid) => m.signSlsaVerificationReport(r, k, kid ? { keyId: kid } : {}), true],
      ['src/core/webhook-oauth-auditor.js', 'signWebhookOauthReport', 'verifyWebhookOauthEnvelope', 'WEBHOOK_OAUTH_PREDICATE_TYPE', {
        verdict: 'PASSED', configDigest: h, summary: { filesInspected: 1, blocked: 0, advisory: 0, notChecked: 0 },
        files: [{ path: 'oauth.json', sha256: h }], findings: [], notChecked: [],
      }, (m, r, k, kid) => m.signWebhookOauthReport(r, k, kid), false],
      ['src/core/ci-workflow-posture.js', 'signCiPostureReport', 'verifyCiPostureEnvelope', 'CI_POSTURE_PREDICATE_TYPE', {
        target: 'repo', verdict: 'PASSED', workflows: [{ path: '.github/workflows/ci.yml', sha256: h }], findings: [], notChecked: [],
      }, (m, r, k, kid) => m.signCiPostureReport(r, k, kid), false],
      ['src/core/env-secrets-hygiene.js', 'signEnvHygieneDsse', 'verifyEnvHygieneDsse', 'ENV_HYGIENE_PREDICATE_TYPE', {
        schemaVersion: 1, targetDir: '/tmp/ws', verdict: 'PASSED', nowIso: '2026-12-08T00:00:00Z', strictRotation: false,
        summary: { auditedFileCount: 1, blockingCount: 0, advisoryCount: 0, notCheckedCount: 0 },
        auditedFiles: ['.gitignore'], findings: [], notChecked: [], hygieneDigestSha256: envDigest,
      }, (m, r, k, kid) => m.signEnvHygieneDsse(r, k, kid ? { keyId: kid } : {}), true],
    ];

    for (const [rel, signFn, verifyFn, predConst, report, signWithKid, strictDefaultKid] of cases) {
      const mod = require(path.join(ROOT, rel));
      const env = mod[signFn](report, kp1.privateKey);
      assert.equal(env.payloadType, DSSE_PAYLOAD_TYPE, `${rel}: payloadType`);
      assert.equal(env.signatures[0].keyid, expectedKid, `${rel}: default keyid`);
      const decoded = JSON.parse(Buffer.from(env.payload, 'base64').toString('utf8'));
      assert.equal(decoded._type, IN_TOTO_STATEMENT_TYPE, `${rel}: statement _type`);
      assert.equal(decoded.predicateType, mod[predConst], `${rel}: predicateType`);

      const okRes = mod[verifyFn](env, kp1.publicKey);
      assert.equal(okRes.ok, true, `${rel}: valid envelope must verify`);
      assert.equal(okRes.keyId, expectedKid, `${rel}: verified keyId`);

      const pBytes = Buffer.from(env.payload, 'base64');
      pBytes[pBytes.length - 2] ^= 0x01;
      assert.equal(mod[verifyFn]({ ...env, payload: pBytes.toString('base64') }, kp1.publicKey).ok, false, `${rel}: tampered payload rejected`);

      const sBytes = Buffer.from(env.signatures[0].sig, 'base64');
      sBytes[0] ^= 0xff;
      assert.equal(mod[verifyFn]({ ...env, signatures: [{ ...env.signatures[0], sig: sBytes.toString('base64') }] }, kp1.publicKey).ok, false, `${rel}: tampered sig rejected`);
      assert.equal(mod[verifyFn](env, kp2.publicKey).ok, false, `${rel}: wrong key rejected`);

      const noKey = mod[verifyFn](env, null);
      assert.equal(noKey.ok, false, `${rel}: missing key must not verify`);
      assert.equal(noKey.status, 'not-checked', `${rel}: missing key must return not-checked`);

      const wrongPred = signDsseStatement(report, kp1.privateKey, { predicateType: 'https://gatetest.io/schemas/wrong/v1' });
      assert.equal(mod[verifyFn](wrongPred, kp1.publicKey).ok, false, `${rel}: wrong predicateType rejected`);

      const customKid = `custom-kid-${path.basename(rel, '.js')}`;
      const customEnv = signWithKid(mod, report, kp1.privateKey, customKid);
      assert.equal(customEnv.signatures[0].keyid, customKid, `${rel}: custom keyid written`);
      const customOk = mod[verifyFn](customEnv, kp1.publicKey, { keyId: customKid });
      assert.equal(customOk.ok, true, `${rel}: custom keyId verifies with matching opts.keyId`);
      assert.equal(customOk.keyId, customKid, `${rel}: custom keyId returned`);
      assert.equal(mod[verifyFn](customEnv, kp1.publicKey, { keyId: 'mismatched-kid' }).ok, false, `${rel}: mismatched opts.keyId rejected`);
      if (strictDefaultKid) {
        assert.equal(mod[verifyFn](customEnv, kp1.publicKey).ok, false, `${rel}: strict default rejects unrequested custom keyid`);
      }
    }
  });
});
