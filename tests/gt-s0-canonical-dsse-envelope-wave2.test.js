'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { canonicalJson, sha256Hex, DSSE_PAYLOAD_TYPE } = require('../src/core/dsse-envelope');

const ROOT = path.resolve(__dirname, '..');
const WAVE2 = Object.freeze([
  'src/core/boot-kernel-integrity-auditor.js',
  'src/core/grpc-proto-auditor.js',
  'src/core/jwt-session-auditor.js',
  'src/core/k8s-rbac-netpol-auditor.js',
  'src/core/kms-vault-policy-auditor.js',
  'src/core/mobile-manifest-auditor.js',
  'src/core/object-storage-posture-auditor.js',
  'src/core/observability-audit-posture.js',
]);

const genEd25519 = () => crypto.generateKeyPairSync('ed25519', {
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

describe('[GT-S.0] canonical src/core/dsse-envelope.js wave 2 (8 auditors)', () => {
  it('anti-accretion: all 8 auditors import ./dsse-envelope with zero local DSSE duplicates', () => {
    const forbidden = [
      /\bfunction\s+signDsse\s*\(/,
      /\bfunction\s+verifyDsse\s*\(/,
      /\bfunction\s+decodeStrictBase64\s*\(/,
      /\bfunction\s+dssePae\s*\(/,
    ];
    for (const rel of WAVE2) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.match(src, /require\(['"]\.\/dsse-envelope['"]\)/, `${rel} must import ./dsse-envelope`);
      for (const re of forbidden) assert.equal(re.test(src), false, `${rel} must not define ${re}`);
    }
  });

  it('round-trip sign/verify, tamper & wrong-key rejection, and missing-key not-checked across all 8 auditors', () => {
    const kp1 = genEd25519();
    const kp2 = genEd25519();
    const h = sha256Hex('gatetest-wave2');
    const summary = { filesAudited: 1, blocking: 0, advisory: 0 };
    const grpcDigest = sha256Hex(canonicalJson({ status: 'PASSED', summary, findings: [], notChecked: [] }));

    const cases = [
      ['src/core/boot-kernel-integrity-auditor.js', { status: 'PASSED', target: 'boot', digestSha256: h, summary, findings: [] }],
      ['src/core/grpc-proto-auditor.js', { status: 'PASSED', target: 'grpc', summary, findings: [], notChecked: [], digestSha256: grpcDigest }],
      ['src/core/jwt-session-auditor.js', { status: 'PASSED', target: 'jwt', files: [{ path: 'session.json', sha256: h }], findings: [], notChecked: [] }, 'custom-jwt-kid'],
      ['src/core/k8s-rbac-netpol-auditor.js', { status: 'PASSED', target: 'k8s', auditDigestSha256: h, graphSummary: {}, manifestsAnalyzed: 1, findings: [] }],
      ['src/core/kms-vault-policy-auditor.js', { status: 'PASSED', target: 'kms', digestSha256: h, summary, findings: [], notChecked: [] }],
      ['src/core/mobile-manifest-auditor.js', { status: 'PASSED', target: 'mobile', files: [{ path: 'AndroidManifest.xml', sha256: h }], findings: [], notChecked: [] }, 'custom-mob-kid'],
      ['src/core/object-storage-posture-auditor.js', { status: 'PASSED', target: 'storage', digestSha256: h, summary, auditedFiles: ['s3.tf'], findings: [] }],
      ['src/core/observability-audit-posture.js', { status: 'PASSED', target: 'obs', files: [{ path: 'otel.yaml', sha256: h }], findings: [], notChecked: [] }, 'custom-obs-kid'],
    ];

    for (const [rel, report, customKid] of cases) {
      const mod = require(path.join(ROOT, rel));
      const env = customKid ? mod.signDsse(report, kp1.privateKey, customKid) : mod.signDsse(report, kp1.privateKey);
      assert.equal(env.payloadType, DSSE_PAYLOAD_TYPE, `${rel}: payloadType`);

      const okRes = mod.verifyDsse(env, kp1.publicKey);
      assert.equal(okRes.ok, true, `${rel}: valid signature must verify`);
      if (customKid) assert.equal(okRes.keyId, customKid, `${rel}: custom keyId preserved`);

      const bytes = Buffer.from(env.payload, 'base64');
      bytes[bytes.length - 2] ^= 0x01;
      assert.equal(mod.verifyDsse({ ...env, payload: bytes.toString('base64') }, kp1.publicKey).ok, false, `${rel}: tampered payload rejected`);
      assert.equal(mod.verifyDsse(env, kp2.publicKey).ok, false, `${rel}: wrong key rejected`);

      const noKey = mod.verifyDsse(env, null);
      assert.equal(noKey.ok, false, `${rel}: missing key must not verify`);
      assert.equal(noKey.status, 'not-checked', `${rel}: missing key must return status 'not-checked'`);
    }
  });
});
