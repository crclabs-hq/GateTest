'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { auditObjectStoragePosture, formatMarkdown, formatSarif, signDsse, verifyDsse } = require('../src/core/object-storage-posture-auditor');

const CLI = path.join(__dirname, '..', 'bin', 'gatetest-storage-audit.js');

function withTempFixture(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-storage-audit-'));
  try {
    for (const [rel, body] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, body, 'utf8');
    }
    return fn(dir);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

describe('object-storage-posture-auditor control pairs', () => {
  it('flags vulnerable AWS S3, GCS, Azure, and MinIO configs across all 4 rules (BLOCKED)', () => {
    const vulnerableTf = [
      'resource "aws_s3_bucket" "lake" { bucket = "corp-lake"\n acl = "public-read"\n sse_algorithm = "none"\n versioning { enabled = false } }',
      'resource "aws_s3_bucket_public_access_block" "pab" { bucket = "corp-lake"\n block_public_acls = false\n block_public_policy = false }',
      'resource "google_storage_bucket" "archive" { name = "corp-archive"\n logging { enabled = false } }',
      'resource "google_storage_bucket_iam_member" "pub" { bucket = "corp-archive"\n member = "allUsers" }',
      'resource "azurerm_storage_account" "blob" { name = "corpblob"\n allow_nested_items_to_be_public = true\n enable_https_traffic_only = false\n min_tls_version = "TLS1_0" }',
    ].join('\n');
    const vulnerableMinio = JSON.stringify({ provider: 'minio', buckets: [{ name: 'raw', anonymous: 'download', encryption_enabled: false, enforceHttps: false, objectLock: false }] });
    withTempFixture({ 'infra/storage.tf': vulnerableTf, 'config/minio-buckets.json': vulnerableMinio }, (dir) => {
      const rep = auditObjectStoragePosture(dir);
      assert.equal(rep.status, 'BLOCKED');
      assert.equal(rep.summary.filesAudited, 2);
      assert.equal(rep.summary.s3Buckets, 1);
      assert.equal(rep.summary.gcsBuckets, 1);
      assert.equal(rep.summary.azureAccounts, 1);
      assert.equal(rep.summary.minioBuckets, 1);
      assert.ok(rep.summary.blocking >= 7 && rep.summary.advisory >= 3);
      const rules = new Set(rep.findings.map((f) => f.rule));
      for (const expected of ['security:storage-public-access-enabled', 'security:storage-encryption-disabled', 'tls-security:storage-insecure-transport', 'security:storage-versioning-or-logging-disabled']) {
        assert.ok(rules.has(expected), `missing ${expected}`);
      }
    });
  });

  it('passes hardened private KMS-encrypted TLS1.2+ versioned buckets with 0 findings (PASSED)', () => {
    const hardenedTf = [
      'resource "aws_s3_bucket" "lake" { bucket = "corp-private"\n acl = "private"\n sse_algorithm = "aws:kms"\n versioning { enabled = true }\n logging { enabled = true } }',
      'resource "aws_s3_bucket_public_access_block" "pab" { bucket = "corp-private"\n block_public_acls = true\n block_public_policy = true\n ignore_public_acls = true\n restrict_public_buckets = true }',
      'resource "google_storage_bucket" "archive" { name = "corp-archive-priv"\n versioning { enabled = true } }',
      'resource "azurerm_storage_account" "blob" { name = "corppriv"\n allow_nested_items_to_be_public = false\n enable_https_traffic_only = true\n min_tls_version = "TLS1_2" }',
    ].join('\n');
    const hardenedJson = JSON.stringify({ provider: 'minio', name: 'hardened', anonymous: 'none', encryption_enabled: true, sseAlgorithm: 'AES256', enforceHttps: true, minTlsVersion: 'TLS1_2', versioning: { enabled: true }, logging: { enabled: true }, objectLock: true });
    withTempFixture({ 'storage.tf': hardenedTf, 'minio-storage.json': hardenedJson }, (dir) => {
      const rep = auditObjectStoragePosture(dir);
      assert.equal(rep.status, 'PASSED');
      assert.equal(rep.findings.length, 0);
      assert.equal(rep.summary.filesAudited, 2);
      assert.equal(rep.summary.s3Buckets, 1);
      assert.equal(rep.summary.gcsBuckets, 1);
      assert.equal(rep.summary.azureAccounts, 1);
      assert.equal(rep.summary.minioBuckets, 1);
      assert.match(formatMarkdown(rep), /PASSED/);
      assert.equal(formatSarif(rep).runs[0].results.length, 0);
    });
  });

  it('returns NOT CHECKED on empty directory without faking a pass', () => {
    withTempFixture({}, (dir) => {
      const rep = auditObjectStoragePosture(dir);
      assert.equal(rep.status, 'NOT CHECKED');
      assert.equal(rep.summary.filesAudited, 0);
      assert.equal(rep.findings.length, 0);
    });
  });

  it('CLI supports json/md/sarif, --strict exit codes, and Ed25519 DSSE signing + tamper rejection', () => {
    const advisoryJson = JSON.stringify({ provider: 's3', name: 'logs', acl: 'private', encryption_enabled: true, enforceHttps: true, versioning: 'Suspended' });
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    withTempFixture({ 's3-bucket.json': advisoryJson, 'key.pem': privateKey }, (dir) => {
      const outJson = path.join(dir, 'report.json');
      const parsed = JSON.parse(execFileSync(process.execPath, [CLI, '--target', dir, '--format', 'json', '--sign-key', path.join(dir, 'key.pem'), '--out', outJson], { encoding: 'utf8' }));
      assert.equal(parsed.status, 'ADVISORY');
      assert.ok(parsed.dsse && parsed.dsse.signatures.length === 1);
      assert.equal(verifyDsse(parsed.dsse, publicKey).ok, true);
      assert.equal(verifyDsse({ ...parsed.dsse, payload: Buffer.from('{"tampered":true}', 'utf8').toString('base64') }, publicKey).ok, false);
      assert.match(execFileSync(process.execPath, [CLI, '--target', dir, '--format', 'md'], { encoding: 'utf8' }), /Object-Storage & Data-Lake Security Posture Audit/);
      const sarif = JSON.parse(execFileSync(process.execPath, [CLI, '--target', dir, '--format', 'sarif'], { encoding: 'utf8' }));
      assert.equal(sarif.version, '2.1.0');
      assert.equal(sarif.runs[0].results[0].ruleId, 'security:storage-versioning-or-logging-disabled');
      assert.equal(spawnSync(process.execPath, [CLI, '--target', dir, '--strict'], { encoding: 'utf8' }).status, 1);
      assert.equal(verifyDsse(signDsse(parsed, privateKey), publicKey).verified, true);
    });
  });
});
