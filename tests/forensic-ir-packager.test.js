'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { BUNDLE_SCHEMA, buildForensicBundle, verifyForensicBundle, verifyDsse, formatMarkdown, formatSarif } = require('../src/core/forensic-ir-packager');

const BIN = path.join(__dirname, '..', 'bin', 'gatetest-forensic-bundle.js');
const makeKeypair = () => crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });

function seedEvidence(root) {
  fs.mkdirSync(path.join(root, 'logs'), { recursive: true });
  fs.mkdirSync(path.join(root, 'node_modules', 'ignored-pkg'), { recursive: true });
  fs.writeFileSync(path.join(root, 'logs', 'audit.jsonl'), '{"event":"login","ok":true}\n', 'utf8');
  fs.writeFileSync(path.join(root, 'snapshot.txt'), 'memory-metadata-v1\n', 'utf8');
  fs.writeFileSync(path.join(root, 'node_modules', 'ignored-pkg', 'skip.js'), 'module.exports = 1;\n', 'utf8');
}

describe('Forensic IR packager — build, Ed25519 DSSE sign, and tamper controls', () => {
  it('builds, Ed25519 DSSE signs, and verifies a clean bundle as PASSED with 0 findings', () => {
    const dir = makeTempDir('gt-forensic-ok-');
    try {
      seedEvidence(dir);
      const { publicKey, privateKey } = makeKeypair();
      const built = buildForensicBundle(dir, { incidentId: 'INC-2026-041', collector: 'ir-lead@example.invalid', severity: 'critical', summary: 'Auth anomaly capture', signKeyPem: privateKey });
      assert.equal(built.status, 'PASSED');
      assert.equal(built.signed, true);
      assert.deepEqual(built.manifest.artifacts.map((a) => a.path), ['logs/audit.jsonl', 'snapshot.txt']);
      assert.equal(verifyDsse(built.envelope, publicKey).verified, true);
      const verified = verifyForensicBundle(built.envelope, dir, { publicKeyPem: publicKey, strict: true });
      assert.equal(verified.status, 'PASSED');
      assert.equal(verified.exitCode, 0);
      assert.equal(verified.signatureVerified, true);
      assert.deepEqual(verified.findings, []);
      assert.match(formatMarkdown(verified), /Status:\*\* PASSED/);
      assert.equal(formatSarif(verified).version, '2.1.0');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('blocks on 1-byte evidence tamper, deleted file, mutated DSSE signature, and wrong key', () => {
    const dir = makeTempDir('gt-forensic-tamper-');
    try {
      seedEvidence(dir);
      const kp1 = makeKeypair();
      const kp2 = makeKeypair();
      const built = buildForensicBundle(dir, { incidentId: 'INC-2026-042', collector: 'ir-lead@example.invalid', signKeyPem: kp1.privateKey });
      const wrongKey = verifyForensicBundle(built.envelope, dir, { publicKeyPem: kp2.publicKey });
      assert.equal(wrongKey.status, 'BLOCKED');
      assert.ok(wrongKey.findings.some((f) => f.rule === 'security:forensic-signature-invalid'));
      const badSig = { ...built.envelope, signatures: [{ keyid: built.envelope.signatures[0].keyid, sig: Buffer.alloc(64, 7).toString('base64') }] };
      assert.equal(verifyForensicBundle(badSig, dir, { publicKeyPem: kp1.publicKey }).status, 'BLOCKED');

      fs.writeFileSync(path.join(dir, 'snapshot.txt'), 'memory-metadata-v2\n', 'utf8');
      const tampered = verifyForensicBundle(built.envelope, dir, { publicKeyPem: kp1.publicKey });
      assert.equal(tampered.status, 'BLOCKED');
      assert.equal(tampered.exitCode, 1);
      assert.ok(tampered.findings.some((f) => f.rule === 'data-integrity:forensic-digest-mismatch'));

      fs.unlinkSync(path.join(dir, 'logs', 'audit.jsonl'));
      const missing = verifyForensicBundle(built.envelope, dir, { publicKeyPem: kp1.publicKey });
      assert.equal(missing.status, 'BLOCKED');
      assert.ok(missing.findings.filter((f) => f.rule === 'data-integrity:forensic-digest-mismatch').length >= 2);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('flags missing custody metadata, incomplete IR playbook, unsigned bundles, and empty dir honesty', () => {
    const emptyDir = makeTempDir('gt-forensic-empty-');
    const dir = makeTempDir('gt-forensic-meta-');
    try {
      assert.equal(buildForensicBundle(emptyDir, { incidentId: 'INC-0', collector: 'secops' }).status, 'NOT CHECKED');
      assert.equal(verifyForensicBundle(null, emptyDir).status, 'NOT CHECKED');
      seedEvidence(dir);
      const unsigned = buildForensicBundle(dir, { incidentId: 'INC-2026-043', collector: 'secops', notificationWindowHours: 96, containmentSteps: [] });
      const adv = verifyForensicBundle(unsigned.manifest, dir);
      assert.equal(adv.status, 'ADVISORY');
      assert.equal(adv.exitCode, 0);
      assert.ok(adv.findings.some((f) => f.rule === 'security:forensic-unsigned-bundle'));
      assert.ok(adv.findings.some((f) => f.rule === 'security:ir-playbook-incomplete'));
      assert.equal(verifyForensicBundle(unsigned.manifest, dir, { strict: true }).exitCode, 1);
      const broken = { schema: BUNDLE_SCHEMA, incidentId: '', collector: '', custodyLog: [], artifacts: unsigned.manifest.artifacts, bundleRootDigest: unsigned.manifest.bundleRootDigest };
      const blocked = verifyForensicBundle(broken, dir);
      assert.equal(blocked.status, 'BLOCKED');
      assert.ok(blocked.findings.some((f) => f.rule === 'data-integrity:forensic-missing-custody-metadata'));
    } finally { fs.rmSync(emptyDir, { recursive: true, force: true }); fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('runs bin/gatetest-forensic-bundle.js end-to-end across json, md, sarif, and --strict', () => {
    const dir = makeTempDir('gt-forensic-cli-');
    const outDir = makeTempDir('gt-forensic-out-');
    try {
      seedEvidence(dir);
      const { publicKey, privateKey } = makeKeypair();
      const [privPath, pubPath, signedOut, unsignedOut] = ['priv.pem', 'pub.pem', 'signed.json', 'unsigned.json'].map((f) => path.join(outDir, f));
      fs.writeFileSync(privPath, privateKey, 'utf8');
      fs.writeFileSync(pubPath, publicKey, 'utf8');
      assert.equal(spawnSync(process.execPath, [BIN, '--help'], { encoding: 'utf8' }).status, 0);
      assert.equal(JSON.parse(execFileSync(process.execPath, [BIN, '--build', '--dir', dir, '--incident', 'INC-900', '--collector', 'ir-bot', '--sign-key', privPath, '--out', signedOut], { encoding: 'utf8' })).status, 'PASSED');
      assert.equal(JSON.parse(execFileSync(process.execPath, [BIN, '--verify', signedOut, '--dir', dir, '--pubkey', pubPath, '--format', 'json', '--strict'], { encoding: 'utf8' })).status, 'PASSED');
      assert.match(execFileSync(process.execPath, [BIN, '--verify', signedOut, '--dir', dir, '--pubkey', pubPath, '--format', 'md'], { encoding: 'utf8' }), /VERIFIED/);
      assert.equal(JSON.parse(execFileSync(process.execPath, [BIN, '--verify', signedOut, '--dir', dir, '--pubkey', pubPath, '--format', 'sarif'], { encoding: 'utf8' })).version, '2.1.0');
      execFileSync(process.execPath, [BIN, '--build', '--dir', dir, '--incident', 'INC-901', '--collector', 'ir-bot', '--out', unsignedOut], { encoding: 'utf8' });
      assert.equal(spawnSync(process.execPath, [BIN, '--verify', unsignedOut, '--dir', dir], { encoding: 'utf8' }).status, 0);
      assert.equal(spawnSync(process.execPath, [BIN, '--verify', unsignedOut, '--dir', dir, '--strict'], { encoding: 'utf8' }).status, 1);
      fs.writeFileSync(path.join(dir, 'snapshot.txt'), 'tampered-bytes\n', 'utf8');
      assert.equal(spawnSync(process.execPath, [BIN, '--verify', signedOut, '--dir', dir, '--pubkey', pubPath], { encoding: 'utf8' }).status, 1);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(outDir, { recursive: true, force: true }); }
  });
});
