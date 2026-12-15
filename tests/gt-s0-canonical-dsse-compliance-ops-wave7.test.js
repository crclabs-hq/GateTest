'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DSSE_PAYLOAD_TYPE, signDsseStatement } = require('../src/core/dsse-envelope');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.resolve(__dirname, '..');
const WAVE7 = Object.freeze([
  'src/core/board-audit-brief.js',
  'src/core/compliance-correlator.js',
  'src/core/compliance-engagement.js',
  'src/core/compliance-evidence-matrix.js',
  'src/core/compliance-trend-diff.js',
  'src/core/cra-annex-builder.js',
  'src/core/dataroom-packager.js',
  'src/core/eu-ai-act-conformity.js',
]);
const NOW = '2026-06-01T00:00:00.000Z';
const CUSTOM_KID = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';

const genEd25519 = () => crypto.generateKeyPairSync('ed25519', {
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const flipPayload = (env) => {
  const buf = Buffer.from(env.payload, 'base64');
  buf[buf.length - 2] ^= 0x01;
  return { ...env, payload: buf.toString('base64') };
};

const flipSig = (env) => {
  const sig = Buffer.from(env.signatures[0].sig, 'base64');
  sig[0] ^= 0x01;
  return { ...env, signatures: [{ ...env.signatures[0], sig: sig.toString('base64') }] };
};

describe('[GT-S.0] Wave L7 canonical src/core/dsse-envelope.js compliance-ops unification', () => {
  it('all 8 modules import ./dsse-envelope with zero local crypto.sign/verify or ed25519 boilerplate', () => {
    const forbidden = [
      /\bcrypto\.sign\s*\(/,
      /\bcrypto\.verify\s*\(/,
      /asymmetricKeyType\s*!==\s*['"]ed25519['"]/,
      /\bfunction\s+decodeStrictBase64\s*\(/,
      /\bconst\s+decodeStrictBase64\s*=/,
      /\bfunction\s+dssePae\s*\(/,
      /\bSTRICT_B64_RE\b/,
    ];
    for (const rel of WAVE7) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.match(src, /require\(['"]\.\/dsse-envelope['"]\)/, `${rel} must import ./dsse-envelope`);
      assert.match(src, /\bsignDsseStatement\b/, `${rel} must use signDsseStatement`);
      assert.match(src, /\bverifyDsseStatement\b/, `${rel} must use verifyDsseStatement`);
      for (const re of forbidden) assert.equal(re.test(src), false, `${rel} must not contain ${re}`);
    }
  });

  it('proves round-trip, tamper, wrong-key, missing-key honesty, wrong predicateType, and custom keyId across all 8 modules', (t) => {
    const kp1 = genEd25519();
    const kp2 = genEd25519();
    const wrongPredEnv = signDsseStatement({ ok: true }, kp1.privateKey, { predicateType: 'https://gatetest.io/attestations/wrong-predicate/v1' });

    const dir = makeTempDir('gt-w7-dsse-');
    t.after(() => removeTempDir(dir));
    const reposDir = path.join(dir, 'repos');
    const evDir = path.join(dir, 'ev');
    fs.mkdirSync(path.join(reposDir, 'svc'), { recursive: true });
    fs.mkdirSync(evDir, { recursive: true });
    fs.writeFileSync(path.join(reposDir, 'svc', 'report.json'), JSON.stringify({ gatetest: { gateStatus: 'PASSED', timestamp: NOW }, findings: [] }));
    fs.writeFileSync(path.join(evDir, 'report.json'), JSON.stringify({ gatetest: { gateStatus: 'PASSED', timestamp: NOW }, findings: [] }));

    const board = require('../src/core/board-audit-brief');
    const corr = require('../src/core/compliance-correlator');
    const eng = require('../src/core/compliance-engagement');
    const mat = require('../src/core/compliance-evidence-matrix');
    const trend = require('../src/core/compliance-trend-diff');
    const cra = require('../src/core/cra-annex-builder');
    const dr = require('../src/core/dataroom-packager');
    const ai = require('../src/core/eu-ai-act-conformity');

    const scopeIn = {
      engagementId: 'e-w7', clientLegalName: 'Acme Corp', authorizingOfficer: 'CISO', counselSignoffRef: 'GC-7',
      authorizedTargets: { domains: ['example.com'], repos: ['acme/app'] }, allowedModes: ['static-ast'],
      validFrom: '2026-01-01T00:00:00Z', validUntil: '2026-12-31T00:00:00Z',
    };
    const snaps = [
      { label: 'm1', timestampIso: '2026-05-01T00:00:00Z', verdict: 'PASSED', blockingCount: 0, advisoryCount: 0, notCheckedCount: 0 },
      { label: 'm2', timestampIso: NOW, verdict: 'PASSED', blockingCount: 0, advisoryCount: 0, notCheckedCount: 0 },
    ];
    const corrDossier = corr.correlateComplianceFindings({ gatetestFindings: [] }, { generatedAt: NOW });
    const craAnnex = cra.buildCraTechnicalAnnex({}, { generatedAt: NOW });
    const aiDossier = ai.evaluateAiActReadiness({}, { evaluatedAt: NOW });

    const cases = [
      ['board-audit-brief', 'not-checked', (k) => board.buildBoardAuditBrief(reposDir, { privateKeyPem: kp1.privateKey, generatedAt: NOW, keyId: k }).dsse, (e, pk) => board.verifyBoardAuditBriefDsse(e, pk)],
      ['compliance-correlator', 'NOT CHECKED', (k) => corr.signCorrelatedDossier(corrDossier, kp1.privateKey, { keyId: k }), (e, pk) => corr.verifyCorrelatedDossier(e, pk)],
      ['compliance-engagement', 'NOT CHECKED', (k) => eng.signEngagementScope(scopeIn, kp1.privateKey, { keyId: k }), (e, pk) => eng.verifyEngagementScope(e, pk, { nowIso: NOW })],
      ['compliance-evidence-matrix', 'not-checked', (k) => mat.signComplianceMatrix({ verdict: 'NOT CHECKED', controls: [] }, kp1.privateKey, { keyId: k }), (e, pk) => mat.verifyComplianceMatrixEnvelope(e, pk)],
      ['compliance-trend-diff', 'not-checked', (k) => trend.compareComplianceSnapshots(snaps, { privateKeyPem: kp1.privateKey, generatedAt: NOW, keyId: k }).dsse, (e, pk) => trend.verifyComplianceTrendDsse(e, pk)],
      ['cra-annex-builder', 'not-checked', (k) => cra.signCraAnnex(craAnnex, kp1.privateKey, { keyId: k }), (e, pk) => cra.verifyCraAnnex(e, pk)],
      ['eu-ai-act-conformity', 'not-checked', (k) => ai.signAiActDossier(aiDossier, kp1.privateKey, { keyId: k }), (e, pk) => ai.verifyAiActDossier(e, pk)],
    ];

    for (const [label, missingStatus, signFn, verifyFn] of cases) {
      const env = signFn(undefined);
      assert.equal(env.payloadType, DSSE_PAYLOAD_TYPE, `${label}: payloadType`);
      assert.equal(verifyFn(env, kp1.publicKey).ok, true, `${label}: round-trip verify`);
      assert.equal(verifyFn(flipPayload(env), kp1.publicKey).ok, false, `${label}: tampered payload rejected`);
      assert.equal(verifyFn(flipSig(env), kp1.publicKey).ok, false, `${label}: tampered sig rejected`);
      assert.equal(verifyFn(env, kp2.publicKey).ok, false, `${label}: wrong pubkey rejected`);
      const noKey = verifyFn(env, null);
      assert.equal(noKey.ok, false, `${label}: missing key not ok`);
      assert.equal(noKey.status, missingStatus, `${label}: missing key honesty status`);
      assert.equal(verifyFn(wrongPredEnv, kp1.publicKey).ok, false, `${label}: wrong predicateType rejected`);
      const customEnv = signFn(CUSTOM_KID);
      assert.equal(customEnv.signatures[0].keyid, CUSTOM_KID, `${label}: custom keyId override preserved`);
      assert.equal(verifyFn(customEnv, kp1.publicKey).ok, false, `${label}: mismatched keyId rejected`);
    }

    // Module 8: dataroom-packager (bundle-level DSSE sign & verify)
    const out1 = path.join(dir, 'dr-valid');
    const pkg1 = dr.packageDataRoom(evDir, out1, { privateKeyPem: kp1.privateKey, publicKeyPem: kp1.publicKey, generatedAt: NOW });
    assert.equal(pkg1.signed, true);
    const dssePath = path.join(out1, 'dataroom-manifest.dsse.json');
    const drEnv = JSON.parse(fs.readFileSync(dssePath, 'utf8'));
    assert.equal(dr.verifyDataRoom(out1, { publicKeyPem: kp1.publicKey, requireSignature: true }).signature.verified, true);
    assert.equal(dr.verifyDataRoom(out1, { publicKeyPem: kp2.publicKey, requireSignature: true }).signature.verified, false);
    assert.equal(dr.verifyDataRoom(out1, { requireSignature: false }).signature.status, 'NOT CHECKED');

    for (const [tag, mutated] of [['tampered-payload', flipPayload(drEnv)], ['tampered-sig', flipSig(drEnv)], ['wrong-predicate', wrongPredEnv]]) {
      fs.writeFileSync(dssePath, JSON.stringify(mutated));
      assert.equal(dr.verifyDataRoom(out1, { publicKeyPem: kp1.publicKey, requireSignature: true }).signature.verified, false, `dataroom: ${tag} rejected`);
    }

    const outCustom = path.join(dir, 'dr-custom-kid');
    const pkgCustom = dr.packageDataRoom(evDir, outCustom, { privateKeyPem: kp1.privateKey, publicKeyPem: kp1.publicKey, generatedAt: NOW, keyId: CUSTOM_KID });
    assert.equal(pkgCustom.keyId, CUSTOM_KID, 'dataroom: custom keyId override preserved');
    assert.equal(dr.verifyDataRoom(outCustom, { publicKeyPem: kp1.publicKey, requireSignature: true }).signature.verified, false, 'dataroom: mismatched keyId rejected');
  });
});
