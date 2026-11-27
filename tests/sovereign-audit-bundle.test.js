'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  packageAuditEvidenceBundle,
  verifyAuditEvidenceBundle,
} = require('../src/core/sovereign-audit-bundle');
const { generateAttestationKeypair } = require('../src/core/merge-attestation');

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-audit-bundle-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function sampleEvidence() {
  return {
    report: {
      verdict: 'BLOCKED',
      summary: {
        filesScanned: 3,
        totalFindings: 1,
        blockingCount: 1,
        advisoryCount: 0,
        notCheckedCount: 0,
      },
      findings: [
        {
          ruleId: 'taint:sql-query',
          prover: 'cfg-taint',
          file: 'src/api/users.js',
          line: 18,
          message: 'Untrusted request parameter flows into raw SQL query.',
          suggestion: 'Use parameterized query bindings.',
          standing: 'blocking',
          severity: 'error',
          decision: { effect: 'block', basis: 'calibration-verified-prover' },
        },
      ],
      notChecked: [],
      aibomSummary: { totalComponents: 1, aiPackages: 1, modelReferences: 0, mcpServers: 0, agentInstructions: 0 },
    },
    sbom: {
      bomFormat: 'CycloneDX',
      specVersion: '1.6',
      version: 1,
      components: [{ type: 'library', name: 'example-sdk', version: '1.0.0' }],
    },
    dossier: {
      md: '# Executive Audit Dossier\n\nVerdict: BLOCKED\n',
      html: '<!DOCTYPE html><html lang="en"><body><h1>Executive Audit Dossier</h1></body></html>\n',
    },
  };
}

describe('sovereign-audit-bundle — positive control', () => {
  it('packages full evidence bundle with Ed25519 DSSE attestation and verifies offline', () => withTempDir((root) => {
    const kp = generateAttestationKeypair();
    const outDir = path.join(root, 'bundle');
    const commitSha = 'abcdef1234567890abcdef1234567890abcdef12';

    const pkg = packageAuditEvidenceBundle(outDir, sampleEvidence(), {
      privateKeyPem: kp.privateKeyPem,
      commitSha,
      repo: 'acme/sovereign-app',
      createdAt: '2026-11-27T10:00:00.000Z',
    });

    assert.equal(pkg.signed, true);
    assert.equal(pkg.verdict, 'BLOCKED');
    assert.equal(pkg.manifest.schemaVersion, '1.0.0');
    assert.equal(pkg.manifest.commitSha, commitSha);
    assert.deepEqual(pkg.files, [
      'dossier.html',
      'dossier.md',
      'report.html',
      'report.json',
      'report.md',
      'report.sarif.json',
      'sbom.cdx.json',
    ]);

    const html = fs.readFileSync(path.join(outDir, 'report.html'), 'utf8');
    assert.ok(html.includes('Content-Security-Policy'));
    assert.doesNotMatch(html, /https?:\/\//i);

    const res = verifyAuditEvidenceBundle(outDir, kp.publicKeyPem, { commitSha });
    assert.equal(res.ok, true, res.errors.join('; '));
    assert.equal(res.verdict, 'VERIFIED');
    assert.equal(res.filesVerified, 7);
    assert.equal(res.signatureVerified, true);
    assert.equal(res.sarifValid, true);
    assert.deepEqual(res.errors, []);
  }));
});

describe('sovereign-audit-bundle — tamper controls (fail-closed)', () => {
  it('Tamper control 1: detects 1-byte flip in report.json with exact SHA-256 mismatch', () => withTempDir((root) => {
    const kp = generateAttestationKeypair();
    const outDir = path.join(root, 'bundle');
    packageAuditEvidenceBundle(outDir, sampleEvidence(), { privateKeyPem: kp.privateKeyPem });

    const reportPath = path.join(outDir, 'report.json');
    const buf = fs.readFileSync(reportPath);
    buf[buf.length - 2] = buf[buf.length - 2] === 0x20 ? 0x0a : 0x20;
    fs.writeFileSync(reportPath, buf);

    const res = verifyAuditEvidenceBundle(outDir, kp.publicKeyPem);
    assert.equal(res.ok, false);
    assert.equal(res.verdict, 'TAMPERED');
    assert.ok(res.errors.some((e) => e.includes('SHA-256 mismatch for report.json')), res.errors.join('; '));
  }));

  it('Tamper control 2: rejects unexpected unmanifested rogue.txt dropped into bundleDir', () => withTempDir((root) => {
    const kp = generateAttestationKeypair();
    const outDir = path.join(root, 'bundle');
    packageAuditEvidenceBundle(outDir, sampleEvidence(), { privateKeyPem: kp.privateKeyPem });

    fs.writeFileSync(path.join(outDir, 'rogue.txt'), 'unmanifested payload\n', 'utf8');

    const res = verifyAuditEvidenceBundle(outDir, kp.publicKeyPem);
    assert.equal(res.ok, false);
    assert.equal(res.verdict, 'TAMPERED');
    assert.ok(res.errors.some((e) => e.includes('rogue.txt')), res.errors.join('; '));
  }));

  it('Tamper control 3: rejects verification with wrong Ed25519 public key', () => withTempDir((root) => {
    const signerKp = generateAttestationKeypair();
    const wrongKp = generateAttestationKeypair();
    const outDir = path.join(root, 'bundle');
    packageAuditEvidenceBundle(outDir, sampleEvidence(), { privateKeyPem: signerKp.privateKeyPem });

    const res = verifyAuditEvidenceBundle(outDir, wrongKp.publicKeyPem);
    assert.equal(res.ok, false);
    assert.equal(res.verdict, 'TAMPERED');
    assert.equal(res.signatureVerified, false);
    assert.ok(res.errors.some((e) => e.includes('Attestation verification failed')), res.errors.join('; '));
  }));

  it('Tamper control 4a: rejects deleted report.sarif.json fail-closed', () => withTempDir((root) => {
    const kp = generateAttestationKeypair();
    const outDir = path.join(root, 'bundle');
    packageAuditEvidenceBundle(outDir, sampleEvidence(), { privateKeyPem: kp.privateKeyPem });

    fs.rmSync(path.join(outDir, 'report.sarif.json'));

    const res = verifyAuditEvidenceBundle(outDir, kp.publicKeyPem);
    assert.equal(res.ok, false);
    assert.equal(res.verdict, 'TAMPERED');
    assert.equal(res.sarifValid, false);
    assert.ok(res.errors.some((e) => e.includes('report.sarif.json')), res.errors.join('; '));
  }));

  it('Tamper control 4b: rejects manifested file replaced by a symlink', () => withTempDir((root) => {
    const kp = generateAttestationKeypair();
    const outDir = path.join(root, 'bundle');
    packageAuditEvidenceBundle(outDir, sampleEvidence(), { privateKeyPem: kp.privateKeyPem });

    const externalCopy = path.join(root, 'external-report.md');
    fs.copyFileSync(path.join(outDir, 'report.md'), externalCopy);
    fs.rmSync(path.join(outDir, 'report.md'));
    fs.symlinkSync(externalCopy, path.join(outDir, 'report.md'));

    const res = verifyAuditEvidenceBundle(outDir, kp.publicKeyPem);
    assert.equal(res.ok, false);
    assert.equal(res.verdict, 'TAMPERED');
    assert.ok(res.errors.some((e) => /symlink/i.test(e)), res.errors.join('; '));
  }));

  it('Tamper control 5: rejects attestation signed for a different MANIFEST.json', () => withTempDir((root) => {
    const kp = generateAttestationKeypair();
    const bundleA = path.join(root, 'bundle-a');
    const bundleB = path.join(root, 'bundle-b');
    packageAuditEvidenceBundle(bundleA, sampleEvidence(), {
      privateKeyPem: kp.privateKeyPem,
      createdAt: '2026-11-27T10:00:00.000Z',
    });
    packageAuditEvidenceBundle(bundleB, sampleEvidence(), {
      privateKeyPem: kp.privateKeyPem,
      createdAt: '2026-11-27T11:00:00.000Z',
    });

    fs.copyFileSync(path.join(bundleB, 'attestation.dsse.json'), path.join(bundleA, 'attestation.dsse.json'));

    const res = verifyAuditEvidenceBundle(bundleA, kp.publicKeyPem);
    assert.equal(res.ok, false);
    assert.equal(res.verdict, 'TAMPERED');
    assert.equal(res.signatureVerified, false);
    assert.ok(res.errors.some((e) => e.includes('MANIFEST.json SHA-256 mismatch')), res.errors.join('; '));
  }));
});

describe('sovereign-audit-bundle — packager fail-closed & NOT CHECKED controls', () => {
  it('refuses invalid SARIF input fail-closed before writing bundle', () => withTempDir((root) => {
    const outDir = path.join(root, 'bad-sarif-bundle');
    const ev = sampleEvidence();
    ev.sarif = { $schema: 'https://json.schemastore.org/sarif-2.1.0.json', version: '2.0.0', runs: [] };
    assert.throws(() => packageAuditEvidenceBundle(outDir, ev), /Invalid SARIF 2\.1\.0/);
  }));

  it('refuses writing bundle into a symlink output directory or through a symlink target file', () => withTempDir((root) => {
    const realTarget = path.join(root, 'real-dir');
    const linkDir = path.join(root, 'link-dir');
    fs.mkdirSync(realTarget);
    fs.symlinkSync(realTarget, linkDir);
    assert.throws(() => packageAuditEvidenceBundle(linkDir, sampleEvidence()), /symlink/i);

    const outDir = path.join(root, 'preseeded');
    const outsideFile = path.join(root, 'outside.txt');
    fs.mkdirSync(outDir);
    fs.writeFileSync(outsideFile, 'original\n', 'utf8');
    fs.symlinkSync(outsideFile, path.join(outDir, 'report.json'));
    assert.throws(() => packageAuditEvidenceBundle(outDir, sampleEvidence()), /symlink/i);
    assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'original\n');
  }));

  it('Negative control: returns honest NOT CHECKED for missing or unreadable bundle directory', () => withTempDir((root) => {
    const missingDir = path.join(root, 'does-not-exist');
    const res = verifyAuditEvidenceBundle(missingDir, null);
    assert.equal(res.ok, false);
    assert.equal(res.verdict, 'NOT CHECKED');
    assert.equal(res.filesVerified, 0);
    assert.equal(res.signatureVerified, false);
    assert.equal(res.sarifValid, false);
    assert.ok(res.errors.length > 0);
  }));
});
