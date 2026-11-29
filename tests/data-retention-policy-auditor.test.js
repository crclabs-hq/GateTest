'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { RULES, auditDataRetentionPolicies, formatMarkdown, formatSarif, signDsse, verifyDsse } = require('../src/core/data-retention-policy-auditor');

const CLI = path.join(__dirname, '..', 'bin', 'gatetest-data-policy.js');
const withTempDir = (fn) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-data-policy-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
};

const VULNERABLE_JSON = {
  datasets: [
    { name: 'customer_profiles', classification: 'PII', retentionDays: null, residency: 'EU', storageRegions: ['eu-central-1', 'us-east-1'], allowCrossBorderTransfer: true, rightToErasure: false },
    { name: 'card_vault', classification: ['PCI', 'RESTRICTED'], retentionDays: 3650, fields: [{ name: 'pan', encrypted: false, tokenized: false }, { name: 'cvv', stored: true }] },
  ],
};

const HARDENED_YAML = `datasets:
  - name: eu_customers
    classification: PII
    retentionDays: 365
    residency: EU
    storageRegions: [eu-central-1, europe-west1]
    replicationRegions: [eu-west-1]
    allowCrossBorderTransfer: true
    transferMechanism: SCC
    rightToErasure: true
    deletionWorkflow: workflows/gdpr-erasure.yml
    erasureSlaDays: 14
  - name: clinical_records
    classification: PHI
    retentionDays: 2555
    residency: AU
    storageRegions: [ap-southeast-2]
    rightToErasure: true
    deletionWorkflow: workflows/hipaa-delete.yml
    erasureSlaDays: 30
  - name: billing_tokens
    classification: PCI
    retentionDays: 180
    residency: NZ
    storageRegions: [ap-southeast-6]
    fields:
      - name: pan
        tokenized: true`;

const VULNERABLE_YAML = `datasets:
  - name: patient_notes
    classification: PHI
    retentionDays: indefinite
    residency: SOVEREIGN
    storageRegions: [us-west-2]
    erasureSlaDays: 90
    fields:
      - name: card_number
        encrypted: false
      - name: pin_block`;

describe('data-retention-policy-auditor', () => {
  it('flags all 4 rules on vulnerable JSON and YAML manifests (control pair positive)', () => {
    withTempDir((dir) => {
      fs.writeFileSync(path.join(dir, 'gdpr-data-policy.json'), JSON.stringify(VULNERABLE_JSON, null, 2));
      fs.writeFileSync(path.join(dir, 'hipaa-retention.yaml'), VULNERABLE_YAML);
      const report = auditDataRetentionPolicies(dir);
      assert.equal(report.status, 'BLOCKED');
      assert.equal(report.summary.filesAudited, 2);
      assert.equal(report.summary.datasetsAudited, 3);
      assert.equal(report.summary.piiDatasets, 1);
      assert.equal(report.summary.phiDatasets, 1);
      assert.equal(report.summary.pciDatasets, 2);
      const rules = new Set(report.findings.map((f) => f.rule));
      for (const expected of Object.values(RULES)) assert.ok(rules.has(expected), `missing ${expected}`);
    });
  });

  it('returns PASSED with 0 findings on hardened GDPR/HIPAA/PCI manifest (control pair negative)', () => {
    withTempDir((dir) => {
      fs.writeFileSync(path.join(dir, 'sovereign-classification.yaml'), HARDENED_YAML);
      fs.writeFileSync(path.join(dir, 'legal-hold-retention.json'), JSON.stringify({
        datasets: [{ name: 'audit_hold', classification: 'CONFIDENTIAL', retentionDays: null, legalHold: true }],
      }));
      const report = auditDataRetentionPolicies(dir);
      assert.equal(report.status, 'PASSED');
      assert.equal(report.findings.length, 0);
      assert.equal(report.summary.filesAudited, 2);
      assert.equal(report.summary.datasetsAudited, 4);
      assert.match(formatMarkdown(report), /PASSED/);
      assert.equal(formatSarif(report).runs[0].results.length, 0);
    });
  });

  it('returns NOT CHECKED on empty dir and skips excluded node_modules', () => {
    withTempDir((dir) => {
      fs.mkdirSync(path.join(dir, 'node_modules', 'pkg'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'node_modules', 'pkg', 'gdpr-policy.json'), JSON.stringify(VULNERABLE_JSON));
      const report = auditDataRetentionPolicies(dir);
      assert.equal(report.status, 'NOT CHECKED');
      assert.equal(report.summary.filesAudited, 0);
    });
  });

  it('CLI supports json/md/sarif, --strict, and Ed25519 DSSE signing + tamper rejection', () => {
    withTempDir((dir) => {
      const keyPath = path.join(dir, 'ed25519.pem');
      const sarifOut = path.join(dir, 'out.sarif');
      fs.writeFileSync(path.join(dir, 'data-policy.json'), JSON.stringify({
        datasets: [{ name: 'users', classification: 'PII', retentionDays: 90, erasureSlaDays: 45 }],
      }));
      const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      });
      fs.writeFileSync(keyPath, privateKey);
      const jsonRun = spawnSync(process.execPath, [CLI, '--target', dir, '--format', 'json', '--sign-key', keyPath], { encoding: 'utf8' });
      assert.equal(jsonRun.status, 0);
      const parsed = JSON.parse(jsonRun.stdout);
      assert.equal(parsed.status, 'ADVISORY');
      assert.equal(verifyDsse(parsed.dsse, publicKey).verified, true);
      assert.equal(verifyDsse({ ...parsed.dsse, payload: Buffer.from('{"tampered":true}').toString('base64') }, publicKey).verified, false);
      assert.equal(spawnSync(process.execPath, [CLI, '--target', dir, '--strict'], { encoding: 'utf8' }).status, 1);
      assert.match(spawnSync(process.execPath, [CLI, '--target', dir, '--format', 'md'], { encoding: 'utf8' }).stdout, /ADVISORY/);
      assert.equal(spawnSync(process.execPath, [CLI, '--target', dir, '--format', 'sarif', '--out', sarifOut], { encoding: 'utf8' }).status, 0);
      assert.equal(JSON.parse(fs.readFileSync(sarifOut, 'utf8')).version, '2.1.0');
      assert.equal(signDsse(parsed, privateKey).signatures.length, 1);
    });
  });
});
