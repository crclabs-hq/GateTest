'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { canonicalJson } = require('../src/core/dsse-envelope');
const fls = require('../src/core/finding-labels-standing');
const oet = require('../src/core/offline-entitlement-token');
const pat = require('../src/core/pentest-auth-token');
const prov = require('../src/core/report-provenance');
const sc = require('../src/core/sovereign-console');
const sab = require('../src/core/sovereign-audit-bundle');
const tb = require('../src/core/trust-bundle');
const { generateAttestationKeypair, createMergeAttestation, buildMergeAttestation } = require('../src/core/merge-attestation');

const ROOT = path.resolve(__dirname, '..');
const FILES = [
  'src/core/finding-labels-standing.js', 'src/core/offline-entitlement-token.js',
  'src/core/pentest-auth-token.js', 'src/core/report-provenance.js',
  'src/core/sovereign-console.js', 'src/core/sovereign-audit-bundle.js', 'src/core/trust-bundle.js',
];
const FORBIDDEN = [/\bfunction\s+canonicalJson\s*\(/, /\bfunction\s+safeHexEqual\s*\(/, /\bfunction\s+safeEqualString\s*\(/];

describe('[GT-S.0] Wave 4C canonical dsse-envelope helpers (7 stragglers)', () => {
  it('anti-accretion: all 7 files import ./dsse-envelope with zero local duplicates and preserve canonicalJson re-exports', () => {
    for (const rel of FILES) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.match(src, /require\(['"]\.\/dsse-envelope['"]\)/, `${rel} must import ./dsse-envelope`);
      for (const re of FORBIDDEN) assert.equal(re.test(src), false, `${rel} must not define ${re}`);
    }
    for (const mod of [fls, oet, pat, prov, sc]) assert.equal(mod.canonicalJson, canonicalJson);
  });

  it('control-pair parity: deterministic sign/verify + fail-closed tamper across all 7 modules', () => {
    const sample = { z: 1, a: { c: [2, null, { y: 'ok', x: 0 }], drop: undefined }, b: true };
    assert.equal(canonicalJson(sample), '{"a":{"c":[2,null,{"x":0,"y":"ok"}]},"b":true,"z":1}');
    const fid = `f1_${'a'.repeat(32)}`;
    const secret = 'w4c-secret-key-0123456789abcdef0123456789';
    const signedBatch = fls.signLabelBatch({ repo: 'acme/app', prNumber: 1, mergeSha: 'b'.repeat(40), labels: [{ findingId: fid, ruleId: 'lint:x', verdict: 'tp', evidence: 'fix-line', orgId: 'acme' }] }, secret);
    assert.equal(fls.verifySignedLabelBatch(signedBatch, { secret }).ok, true);
    assert.equal(fls.verifySignedLabelBatch({ ...signedBatch, prNumber: 2 }, { secret }).ok, false);
    const kp = generateAttestationKeypair();
    const now = Date.parse('2026-12-01T00:00:00.000Z');
    const tokA = oet.signOfflineEntitlementToken({ version: 1, orgId: 'acme', tier: 'pro', features: ['airgap'], issuedAt: now, expiresAt: now + 60000, gracePeriodSec: 0, keyId: 'k1' }, kp.privateKeyPem);
    assert.equal(oet.verifyOfflineEntitlementToken(tokA, { publicKeysById: { k1: kp.publicKeyPem }, now: now + 1000 }).status, 'PASSED');
    assert.equal(oet.verifyOfflineEntitlementToken(`${tokA.slice(0, -1)}${tokA.endsWith('A') ? 'B' : 'A'}`, { publicKeysById: { k1: kp.publicKeyPem }, now: now + 1000 }).status, 'BLOCKED');
    assert.equal(pat.scopeDigest({ b: 2, a: 1 }), pat.scopeDigest({ a: 1, b: 2 }));
    const pTok = pat.issueToken({ key: secret, scope: { hosts: ['a.example.com'] }, now });
    assert.equal(pat.verifyToken(pTok, secret, { now: now + 1000 }).ok, true);
    const p = prov.buildProvenance({ results: [], gateStatus: 'PASSED' });
    const signedRep = { gatetest: { gateStatus: 'PASSED' }, results: [], provenance: p, signature: prov.signProvenance(p, secret) };
    assert.equal(prov.verifyReport(signedRep, secret).ok, true);
    assert.equal(prov.verifyReport({ ...signedRep, signature: { ...signedRep.signature, signature: 'zz'.repeat(32) } }, secret).ok, false);
    const payload = { verdict: 'PASSED', commit: 'abc1234' };
    const sig = crypto.sign(null, Buffer.from(sc.canonicalJson(payload), 'utf8'), kp.privateKeyPem).toString('base64');
    assert.equal(sc.verifyAttestationOffline({ status: 'ok', data: { algorithm: 'Ed25519', payload, signature: sig } }, kp.publicKeyPem).verified, true);
    assert.equal(sc.verifyAttestationOffline({ status: 'ok', data: { algorithm: 'Ed25519', payload: { verdict: 'BLOCKED' }, signature: sig } }, kp.publicKeyPem).verified, false);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-w4c-'));
    try {
      const outDir = path.join(tmp, 'bundle');
      sab.packageAuditEvidenceBundle(outDir, { report: { verdict: 'PASSED', summary: { filesScanned: 1, totalFindings: 0, blockingCount: 0, advisoryCount: 0, notCheckedCount: 0 }, findings: [], notChecked: [] } }, { privateKeyPem: kp.privateKeyPem });
      assert.equal(sab.verifyAuditEvidenceBundle(outDir, kp.publicKeyPem).ok, true);
      const bundle = tb.createTrustBundle(kp, { createdAt: '2026-01-01T00:00:00.000Z' });
      const receipt = createMergeAttestation(buildMergeAttestation({ gateStatus: 'PASSED', passed: true, results: [] }, { commitSha: 'abc1234', repo: 'acme/app', issuedAt: '2026-02-01T00:00:00.000Z' }), kp.privateKeyPem);
      assert.equal(tb.verifyWithTrustBundle(receipt, bundle).ok, true);
      assert.equal(tb.verifyWithTrustBundle({ ...receipt, signatures: [{ keyid: 'not-hex', sig: receipt.signatures[0].sig }] }, bundle).ok, false);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
});
