'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const dsse = require('../src/core/dsse-envelope');

const ROOT = path.resolve(__dirname, '..');
const WAVE3 = Object.freeze([
  'src/core/package-registry-policy-auditor.js',
  'src/core/saml-scim-sso-auditor.js',
  'src/core/serverless-faas-auditor.js',
  'src/core/service-mesh-mtls-auditor.js',
  'src/core/tfstate-security-auditor.js',
  'src/core/vpn-bastion-auditor.js',
  'src/core/wp-config-hardening-auditor.js',
]);

const genEd25519 = () => crypto.generateKeyPairSync('ed25519', {
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

function buildSampleReport(rel, h) {
  if (rel.includes('saml-scim')) {
    const base = { status: 'PASSED', summary: { filesAudited: 1, blocking: 0, advisory: 0 }, findings: [], notChecked: [] };
    return { schemaVersion: 1, target: 'sso-repo', ...base, digestSha256: dsse.sha256Hex(dsse.canonicalJson(base)) };
  }
  if (rel.includes('tfstate')) return { target: 'tf-repo', status: 'PASSED', summary: { filesAudited: 1 }, findings: [], notChecked: [], digestSha256: h };
  if (rel.includes('vpn-bastion')) return { target: 'vpn-repo', status: 'PASSED', targetDigestSha256: h, summary: { filesAudited: 1 }, findings: [] };
  if (rel.includes('wp-config')) return { target: 'wp-repo', status: 'PASSED', auditedAt: '2026-12-08T00:00:00.000Z', summary: { filesAudited: 1 }, findings: [], notChecked: [], digest: h };
  if (rel.includes('service-mesh')) return { target: 'mesh-repo', status: 'PASSED', fileDigests: [{ path: 'mesh.yaml', sha256: h }], findings: [] };
  return { target: 'cfg-repo', status: 'PASSED', files: [{ path: 'cfg.yml', sha256: h }], findings: [] };
}

describe('[GT-S.0] canonical dsse-envelope Wave 3 (final 7 auditors)', () => {
  it('anti-accretion: all 7 auditors import ./dsse-envelope and have zero local DSSE duplicates', () => {
    const forbidden = [
      /\bfunction\s+signDsse\s*\(/,
      /\bfunction\s+verifyDsse\s*\(/,
      /\bfunction\s+decodeStrictBase64\s*\(/,
      /\bfunction\s+dssePae\s*\(/,
    ];
    for (const rel of WAVE3) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.match(src, /require\(['"]\.\/dsse-envelope['"]\)/, `${rel} must import ./dsse-envelope`);
      for (const re of forbidden) assert.equal(re.test(src), false, `${rel} must not define ${re}`);
    }
  });

  it('round-trip sign/verify, tamper & wrong-key rejection, and Three-State Honesty across all 7 auditors', () => {
    const kp1 = genEd25519();
    const kp2 = genEd25519();
    const h = dsse.sha256Hex('wave3-parity');
    for (const rel of WAVE3) {
      const mod = require(path.join(ROOT, rel));
      const report = buildSampleReport(rel, h);
      const env = mod.signDsse(report, kp1.privateKey);
      assert.equal(env.payloadType, dsse.DSSE_PAYLOAD_TYPE, rel);

      const ok = mod.verifyDsse(env, kp1.publicKey);
      assert.equal(ok.ok, true, `${rel}: valid signature must verify`);
      assert.equal(ok.statement._type, dsse.IN_TOTO_STATEMENT_TYPE, rel);

      const bytes = Buffer.from(env.payload, 'base64');
      bytes[bytes.length - 2] ^= 0x01;
      assert.equal(mod.verifyDsse({ ...env, payload: bytes.toString('base64') }, kp1.publicKey).ok, false, `${rel}: tampered payload must fail`);
      assert.equal(mod.verifyDsse(env, kp2.publicKey).ok, false, `${rel}: wrong key must fail`);

      const noKey = mod.verifyDsse(env, null);
      assert.equal(noKey.ok, false, `${rel}: missing key must fail`);
      assert.equal(noKey.status, 'not-checked', `${rel}: missing key must report not-checked`);
    }
  });
});
