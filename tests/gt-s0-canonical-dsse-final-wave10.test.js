'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dsse = require('../src/core/dsse-envelope');
const evChain = require('../src/core/evidence-chain-verifier');
const mergeAtt = require('../src/core/merge-attestation');
const quorum = require('../src/core/quorum-cosign-engine');
const relGate = require('../src/core/release-readiness-gate');
const board = require('../src/core/sovereign-board-bundle');
const sshAud = require('../src/core/ssh-host-auditor');
const staging = require('../src/core/staging-integrity-verifier');
const supply = require('../src/core/supply-chain-lock-audit');
const wpCert = require('../src/core/wp-release-certifier');

const ROOT = path.resolve(__dirname, '..');
const TS = '2026-12-08T00:00:00.000Z';
const SINGLE_SIG = Object.freeze([
  'src/core/merge-attestation.js', 'src/core/release-readiness-gate.js',
  'src/core/sovereign-board-bundle.js', 'src/core/ssh-host-auditor.js',
  'src/core/staging-integrity-verifier.js', 'src/core/supply-chain-lock-audit.js',
  'src/core/wp-release-certifier.js',
]);
const NO_SINGLE_SIG_BOILERPLATE = [
  /crypto\.sign\s*\(/, /crypto\.verify\s*\(/, /asymmetricKeyType\s*!==\s*['"]ed25519['"]/,
  /(?:function|const)\s+(?:decodeStrictBase64|safeHexEqual|safeEqualText)\b/,
];

describe('[GT-S.0] Wave L10 final 9 DSSE attestation modules onto canonical src/core/dsse-envelope.js', () => {
  it('anti-accretion: 7 single-sig modules have zero local crypto.sign/verify/ed25519 boilerplate; quorum modules use canonical helpers', () => {
    for (const rel of SINGLE_SIG) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.match(src, /require\(['"]\.\/dsse-envelope['"]\)/, `${rel} must import ./dsse-envelope`);
      assert.match(src, /\bsignDsseStatement\b/, `${rel} must use signDsseStatement`);
      assert.match(src, /\bverifyDsseStatement\b/, `${rel} must use verifyDsseStatement`);
      for (const re of NO_SINGLE_SIG_BOILERPLATE) assert.equal(re.test(src), false, `${rel} must not contain ${re}`);
    }
    const evSrc = fs.readFileSync(path.join(ROOT, 'src/core/evidence-chain-verifier.js'), 'utf8');
    assert.match(evSrc, /\bsignDsseStatement\b/);
    assert.equal(/crypto\.sign\s*\(/.test(evSrc), false, 'evidence-chain-verifier must not call crypto.sign');
    const qSrc = fs.readFileSync(path.join(ROOT, 'src/core/quorum-cosign-engine.js'), 'utf8');
    assert.match(qSrc, /require\(['"]\.\/dsse-envelope['"]\)/);
    assert.equal(/(?:function|const)\s+(?:decodeStrictBase64|safeHexEqual|sha256Hex)\b/.test(qSrc), false);
    assert.equal(qSrc.includes('STRICT_B64_RE'), false);
  });

  it('control pairs across all 9 modules: round-trip, tamper, wrong key, missing key honesty, wrong predicateType, custom & mismatched keyId', () => {
    const kp1 = mergeAtt.generateAttestationKeypair();
    const kp2 = mergeAtt.generateAttestationKeypair();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-w10-dsse-'));
    try {
      const bbDir = path.join(tmp, 'bb');
      const scDir = path.join(tmp, 'sc');
      const wpDir = path.join(tmp, 'wp');
      fs.mkdirSync(bbDir); fs.mkdirSync(scDir); fs.mkdirSync(wpDir);
      fs.writeFileSync(path.join(bbDir, 'ok.json'), JSON.stringify({ verdict: 'PASSED', findings: [] }));
      fs.writeFileSync(path.join(scDir, 'package.json'), JSON.stringify({ name: 'clean-pkg', version: '1.0.0' }));
      fs.writeFileSync(path.join(wpDir, 'plugin.php'), "<?php\n/*\n * Plugin Name: Clean\n * Version: 1.0.0\n * Requires PHP: 8.1\n * License: GPL-2.0-or-later\n */\nif ( ! defined( 'ABSPATH' ) ) { exit; }\n");

      const wrongPredEnv = dsse.signDsseStatement({ status: 'PASSED', verdict: 'PASSED', decision: 'GO' }, kp1.privateKeyPem, { predicateType: 'https://gatetest.io/attestation/wrong/v1' });
      const flipSig = (env) => {
        const b = Buffer.from(env.signatures[0].sig, 'base64');
        b[0] ^= 0xff;
        return { ...env, signatures: [{ ...env.signatures[0], sig: b.toString('base64') }] };
      };
      const flipPayload = (env) => {
        const obj = JSON.parse(Buffer.from(env.payload, 'base64').toString('utf8'));
        obj.predicate = { ...(obj.predicate || {}), tampered: true };
        return { ...env, payload: Buffer.from(JSON.stringify(obj), 'utf8').toString('base64') };
      };
      const fakeKid = (env) => ({ ...env, signatures: [{ ...env.signatures[0], keyid: '0'.repeat(64) }] });

      const relRep = { schemaVersion: '1.0.0', release: 'v1.0.0', evaluatedAt: TS, verdict: 'PASSED', decision: 'GO', exitCode: 0, reason: 'ok', releaseDigestSha256: 'a'.repeat(64), gates: [], artifacts: [] };
      const sshRep = { schemaVersion: '1.0.0', predicateType: sshAud.PREDICATE_TYPE, generatedAt: TS, target: 'host', status: 'PASSED', verdict: 'PASSED', reason: 'ok', files: [{ path: 'sshd_config', kind: 'ssh', sha256: 'b'.repeat(64), bytes: 10 }], findings: [], notChecked: [], summary: { filesAudited: 1, filesSkipped: 0, blockingCount: 0, advisoryCount: 0, findingCount: 0 } };
      const singleCases = [
        { name: 'merge-attestation', env: mergeAtt.createMergeAttestation({ gateStatus: 'PASSED', passed: true, results: [] }, kp1.privateKeyPem, { repo: 'acme/app', commitSha: 'c'.repeat(40), issuedAt: TS }), verify: (e, k) => mergeAtt.verifyMergeAttestation(e, k), nc: 'not-checked' },
        { name: 'release-readiness-gate', env: relGate.signReleaseCertificate(relRep, kp1.privateKeyPem), verify: (e, k) => relGate.verifyReleaseCertificate(e, k), nc: 'not-checked' },
        { name: 'sovereign-board-bundle', env: board.signBoardBundleEnvelope(board.buildBoardReportBundle(bbDir, { org: 'Acme', generatedAt: TS }), kp1.privateKeyPem), verify: (e, k) => board.verifyBoardBundleEnvelope(e, k), nc: 'not-checked' },
        { name: 'ssh-host-auditor', env: sshAud.signHostAuditReport(sshRep, kp1.privateKeyPem), verify: (e, k) => sshAud.verifyHostAuditDsse(e, k), nc: 'not-checked' },
        { name: 'staging-integrity-verifier', env: staging.signStagingVerification({ target: 'stg', status: 'PASSED', issuedAt: TS }, kp1.privateKeyPem, { issuedAt: TS }), verify: (e, k) => staging.verifyStagingVerification(e, k), nc: 'NOT CHECKED' },
        { name: 'supply-chain-lock-audit', env: supply.auditSupplyChainDir(scDir, { privateKeyPem: kp1.privateKeyPem, timestamp: TS }).dsse, verify: (e, k) => supply.verifySupplyChainDsse(e, k), nc: 'not-checked' },
        { name: 'wp-release-certifier', env: wpCert.certifyWordPressPlugin(wpDir, { privateKeyPem: kp1.privateKeyPem, issuedAt: TS }).dsse, verify: (e, k) => wpCert.verifyWordPressCertification(e, k), nc: 'not-checked' },
      ];
      for (const c of singleCases) {
        assert.equal(c.verify(c.env, kp1.publicKeyPem).ok, true, `${c.name}: valid round-trip`);
        assert.equal(c.verify(flipPayload(c.env), kp1.publicKeyPem).ok, false, `${c.name}: tampered payload`);
        assert.equal(c.verify(flipSig(c.env), kp1.publicKeyPem).ok, false, `${c.name}: tampered sig`);
        assert.equal(c.verify(c.env, kp2.publicKeyPem).ok, false, `${c.name}: wrong key`);
        assert.equal(c.verify(wrongPredEnv, kp1.publicKeyPem).ok, false, `${c.name}: wrong predicateType`);
        assert.equal(c.verify(fakeKid(c.env), kp1.publicKeyPem).ok, false, `${c.name}: mismatched 64-hex keyId`);
        const noKey = c.verify(c.env, null);
        assert.equal(noKey.ok, false, `${c.name}: missing key fails closed`);
        assert.equal(noKey.status, c.nc, `${c.name}: missing key honesty status`);
      }

      // Custom non-hex keyId override works on release-readiness-gate & ssh-host-auditor, and wrong key still rejects
      const relCustom = relGate.signReleaseCertificate(relRep, kp1.privateKeyPem, 'rel-ops-key');
      assert.equal(relGate.verifyReleaseCertificate(relCustom, kp1.publicKeyPem).keyId, 'rel-ops-key');
      assert.equal(relGate.verifyReleaseCertificate(relCustom, kp2.publicKeyPem).ok, false);
      const sshCustom = sshAud.signHostAuditReport(sshRep, kp1.privateKeyPem, 'host-ops-key');
      assert.equal(sshAud.verifyHostAuditDsse(sshCustom, kp1.publicKeyPem).keyId, 'host-ops-key');
      assert.equal(sshAud.verifyHostAuditDsse(sshCustom, kp2.publicKeyPem).ok, false);

      // Module 8: evidence-chain-verifier signVerificationReport + M-of-N quorum + keyId mismatch throw
      const evEnv = evChain.signVerificationReport({ schema: evChain.EVIDENCE_CHAIN_SCHEMA, verdict: 'PASSED', ok: true }, kp1.privateKeyPem, kp1.keyId);
      assert.equal(evChain.verifyDsseEnvelope(evEnv, [{ publicKeyPem: kp1.publicKeyPem }]).verdict, 'PASSED');
      assert.equal(evChain.verifyDsseEnvelope(flipPayload(evEnv), [{ publicKeyPem: kp1.publicKeyPem }]).verdict, 'BLOCKED');
      assert.equal(evChain.verifyDsseEnvelope(flipSig(evEnv), [{ publicKeyPem: kp1.publicKeyPem }]).verdict, 'BLOCKED');
      assert.equal(evChain.verifyDsseEnvelope(evEnv, [{ publicKeyPem: kp2.publicKeyPem }]).verdict, 'BLOCKED');
      assert.equal(evChain.verifyDsseEnvelope(fakeKid(evEnv), [{ publicKeyPem: kp1.publicKeyPem }]).verdict, 'BLOCKED');
      assert.equal(evChain.verifyDsseEnvelope(evEnv, null).verdict, 'NOT CHECKED');
      assert.throws(() => evChain.signVerificationReport({ ok: true }, kp1.privateKeyPem, kp2.keyId), /does not match/);

      // Module 9: quorum-cosign-engine M-of-N 2-of-2 quorum preserved
      const qStmt = { _type: dsse.IN_TOTO_STATEMENT_TYPE, subject: [{ name: 'pkg.tgz', digest: { sha256: 'd'.repeat(64) } }], predicateType: 'https://gatetest.io/release/v1', predicate: { gate: 'PASSED' } };
      const q1 = quorum.signQuorumPayload({ payloadObj: qStmt, signKeyPem: kp1.privateKeyPem, role: 'release' });
      const q2 = quorum.cosignQuorumEnvelope({ envelope: q1, signKeyPem: kp2.privateKeyPem, role: 'security' });
      const trustRoot = { keys: [{ publicKeyPem: kp1.publicKeyPem, role: 'release' }, { publicKeyPem: kp2.publicKeyPem, role: 'security' }] };
      assert.equal(quorum.verifyQuorumEnvelope({ envelope: q2, trustRoot, threshold: 2, requiredRoles: ['release', 'security'] }).verdict, 'PASSED');
      assert.equal(quorum.verifyQuorumEnvelope({ envelope: q1, trustRoot, threshold: 2 }).verdict, 'BLOCKED');
      assert.equal(quorum.verifyQuorumEnvelope({ envelope: flipPayload(q2), trustRoot, threshold: 2 }).verdict, 'BLOCKED');
      assert.equal(quorum.verifyQuorumEnvelope({ envelope: flipSig(q2), trustRoot, threshold: 2 }).verdict, 'BLOCKED');
      assert.equal(quorum.verifyQuorumEnvelope({ envelope: fakeKid(q2), trustRoot, threshold: 2 }).verdict, 'BLOCKED');
      assert.equal(quorum.verifyQuorumEnvelope({ envelope: q2, trustRoot: null, threshold: 2 }).verdict, 'NOT CHECKED');

      // Audit repair controls (a): Array, class-instance envelopes, and whitespace-padded mismatched 64-hex keyId rejected
      class FakeEnv { constructor(e) { Object.assign(this, e); } }
      for (const [env, ver] of [[relCustom, relGate.verifyReleaseCertificate], [sshCustom, sshAud.verifyHostAuditDsse]]) {
        assert.equal(ver(Object.assign([], env), kp1.publicKeyPem).ok, false);
        assert.equal(ver(new FakeEnv(env), kp1.publicKeyPem).ok, false);
        const padKid = { ...env, signatures: [{ ...env.signatures[0], keyid: ` ${kp2.keyId} ` }] };
        assert.equal(ver(padKid, kp1.publicKeyPem).ok, false);
      }

      // Audit repair controls (b): 5 strict-SPKI signers ignore custom keyId and stay self-compatible with their verifiers
      const strictWithCustom = [
        [mergeAtt.createMergeAttestation({ gateStatus: 'PASSED', passed: true, results: [] }, kp1.privateKeyPem, { repo: 'acme/app', commitSha: 'c'.repeat(40), issuedAt: TS, keyId: 'ops-key' }), mergeAtt.verifyMergeAttestation],
        [board.signBoardBundleEnvelope(board.buildBoardReportBundle(bbDir, { org: 'Acme', generatedAt: TS }), kp1.privateKeyPem, 'ops-key'), board.verifyBoardBundleEnvelope],
        [staging.signStagingVerification({ target: 'stg', status: 'PASSED', issuedAt: TS }, kp1.privateKeyPem, { issuedAt: TS, keyId: 'ops-key' }), staging.verifyStagingVerification],
        [supply.auditSupplyChainDir(scDir, { privateKeyPem: kp1.privateKeyPem, timestamp: TS, keyId: 'ops-key' }).dsse, supply.verifySupplyChainDsse],
        [wpCert.certifyWordPressPlugin(wpDir, { privateKeyPem: kp1.privateKeyPem, issuedAt: TS, keyId: 'ops-key' }).dsse, wpCert.verifyWordPressCertification],
      ];
      for (const [env, ver] of strictWithCustom) {
        assert.equal(env.signatures[0].keyid, kp1.keyId);
        assert.equal(ver(env, kp1.publicKeyPem).ok, true);
      }

      // Audit repair controls (c): generic application/json non-in-toto DSSE v1 envelopes pass directory ingestion (and tampered fail)
      const jsonPayloadBuf = Buffer.from(JSON.stringify({ verdict: 'PASSED', findings: [] }), 'utf8');
      const jsonSig = crypto.sign(null, dsse.dssePae('application/json', jsonPayloadBuf), crypto.createPrivateKey(kp1.privateKeyPem)).toString('base64');
      const genericEnv = { payloadType: 'application/json', payload: jsonPayloadBuf.toString('base64'), signatures: [{ keyid: '', sig: jsonSig }] };
      const genericBoardDir = path.join(tmp, 'gen-board');
      const genericRelDir = path.join(tmp, 'gen-rel');
      fs.mkdirSync(genericBoardDir); fs.mkdirSync(genericRelDir);
      fs.writeFileSync(path.join(genericBoardDir, 'generic.dsse.json'), JSON.stringify(genericEnv));
      const gbOk = board.buildBoardReportBundle(genericBoardDir, { org: 'GenericOrg', verifyPublicKeyPem: Buffer.from(kp1.publicKeyPem, 'utf8') });
      assert.equal(gbOk.summary.verdict, 'PASSED');
      assert.equal(gbOk.summary.counts.verifiedEnvelopes, 1);
      fs.writeFileSync(path.join(genericBoardDir, 'generic.dsse.json'), JSON.stringify({ ...genericEnv, signatures: [{ keyid: '', sig: Buffer.alloc(64, 9).toString('base64') }] }));
      assert.equal(board.buildBoardReportBundle(genericBoardDir, { org: 'GenericOrg', verifyPublicKeyPem: kp1.publicKeyPem }).summary.verdict, 'BLOCKED');

      const relPolicy = { requireSarif: false, requireSbom: false, requireTestProof: false, requireAttestation: true, minVerifiedAttestations: 1 };
      fs.writeFileSync(path.join(genericRelDir, 'generic.dsse.json'), JSON.stringify(genericEnv));
      const grOk = relGate.evaluateReleaseReadiness(genericRelDir, { trustedPublicKeysPem: [Buffer.from(kp1.publicKeyPem, 'utf8')], policy: relPolicy, nowIso: TS });
      assert.equal(grOk.verdict, 'PASSED');
      assert.equal(grOk.gates.find((g) => g.id === 'gate:dsse-attestation-verified').details.verified, 1);
      fs.writeFileSync(path.join(genericRelDir, 'generic.dsse.json'), JSON.stringify({ ...genericEnv, signatures: [{ keyid: ` ${kp2.keyId} `, sig: jsonSig }] }));
      assert.equal(relGate.evaluateReleaseReadiness(genericRelDir, { trustedPublicKeysPem: [kp1.publicKeyPem], policy: relPolicy, nowIso: TS }).verdict, 'BLOCKED');
      assert.equal(relGate.verifyReleaseCertificate({ ...relCustom, signatures: [Object.assign([], relCustom.signatures[0])] }, kp1.publicKeyPem).ok, false);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
});
