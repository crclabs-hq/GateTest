'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const { auditKmsVaultPolicy, formatMarkdown, formatSarif, signDsse, verifyDsse } = require('../src/core/kms-vault-policy-auditor');

const BIN = path.resolve(__dirname, '..', 'bin', 'gatetest-kms-audit.js');
function writeTree(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-kms-audit-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

const VULN_FILES = {
  'vault/admin.hcl': 'path "secret/*" {\n  capabilities = ["create", "read", "update", "delete", "list"]\n}\npath "sys/policies/*" {\n  capabilities = ["sudo", "read"]\n}\n',
  'kms/app-kms-policy.json': JSON.stringify({ EnableKeyRotation: false, DeletionWindowInDays: 5, Statement: [{ Effect: 'Allow', Principal: '*', Action: 'kms:*', Resource: '*' }] }),
  '.sops.yaml': 'creation_rules:\n  - path_regex: ".*"\n    unencrypted_regex: ".*"\n',
  'k8s/secret.yaml': 'apiVersion: v1\nkind: Secret\nmetadata:\n  name: db-creds\nstringData:\n  password: super-secret-plaintext\n',
  'k8s/secretstore.yaml': 'apiVersion: external-secrets.io/v1beta1\nkind: SecretStore\nmetadata:\n  name: aws-store\nspec:\n  provider:\n    aws:\n      auth:\n        secretRef:\n          accessKeyIDSecretRef:\n            name: aws-keys\n            key: access-key\n',
};

const HARDENED_FILES = {
  'vault/app.hcl': 'path "secret/data/payments/config" {\n  capabilities = ["read"]\n}\n',
  'kms/app-kms-policy.json': JSON.stringify({ EnableKeyRotation: true, DeletionWindowInDays: 30, Statement: [{ Effect: 'Allow', Principal: { AWS: 'arn:aws:iam::123456789012:role/app' }, Action: ['kms:Decrypt', 'kms:GenerateDataKey'], Resource: '*' }] }),
  '.sops.yaml': 'creation_rules:\n  - path_regex: secrets/.*\\.yaml$\n    encrypted_regex: ^(data|stringData)$\n    age: age1ql3z7hjy54pw3hyww5ayyfg7zqgvc7w3j2elw8zmrj2kg5sfn9aqmcac8p\n',
  'k8s/sealed.yaml': 'apiVersion: bitnami.com/v1alpha1\nkind: SealedSecret\nmetadata:\n  name: db-creds\nspec:\n  encryptedData:\n    password: AgBy3i4OJSWK+PiTySYZZA9rO43cGDEq\n',
  'k8s/secretstore.yaml': 'apiVersion: external-secrets.io/v1beta1\nkind: SecretStore\nmetadata:\n  name: aws-store\nspec:\n  provider:\n    aws:\n      auth:\n        jwt:\n          serviceAccountRef:\n            name: external-secrets-sa\n',
};

describe('kms-vault-policy-auditor', () => {
  it('control pair (fires): detects all 5 rules across Vault, KMS, SOPS, and K8s manifests', () => {
    const dir = writeTree(VULN_FILES);
    try {
      const r = auditKmsVaultPolicy(dir);
      assert.equal(r.status, 'BLOCKED');
      assert.deepEqual([r.summary.filesAudited, r.summary.vaultPolicies, r.summary.kmsPolicies, r.summary.sopsConfigs, r.summary.k8sSecretManifests], [5, 1, 1, 1, 2]);
      const rules = new Set(r.findings.map((f) => f.rule));
      for (const expected of ['security:vault-policy-wildcard-or-sudo', 'security:kms-key-rotation-or-wildcard', 'security:sops-unencrypted-scope-or-weak-key', 'kubernetes:plaintext-secret-committed', 'kubernetes:secretstore-static-credentials']) {
        assert.ok(rules.has(expected), `missing expected rule ${expected}`);
      }
      assert.ok(r.summary.blocking >= 5 && r.summary.advisory >= 2);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('control pair (quiet): hardened least-privilege Vault, KMS, SOPS, SealedSecret & workload-identity SecretStore pass with 0 findings', () => {
    const dir = writeTree(HARDENED_FILES);
    try {
      const r = auditKmsVaultPolicy(dir);
      assert.equal(r.status, 'PASSED');
      assert.deepEqual(r.findings, []);
      assert.equal(r.summary.filesAudited, 5);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('four-state honesty: empty directory returns NOT CHECKED (never fakes PASSED)', () => {
    const dir = writeTree({});
    try {
      const r = auditKmsVaultPolicy(dir);
      assert.equal(r.status, 'NOT CHECKED');
      assert.equal(r.summary.filesAudited, 0);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('CLI smoke test: json, md, sarif, --strict exit codes, and Ed25519 DSSE signing + tamper rejection', () => {
    const dir = writeTree(HARDENED_FILES);
    const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-kms-key-'));
    try {
      const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
      const privPath = path.join(keyDir, 'ed25519.pem');
      const outPath = path.join(keyDir, 'report.json');
      fs.writeFileSync(privPath, privateKey, { mode: 0o600 });
      const parsed = JSON.parse(execFileSync(process.execPath, [BIN, '--target', dir, '--format', 'json', '--sign-key', privPath, '--out', outPath], { encoding: 'utf8' }));
      assert.equal(parsed.status, 'PASSED');
      assert.equal(verifyDsse(parsed.dsse, publicKey).verified, true);
      assert.equal(verifyDsse({ ...parsed.dsse, payload: Buffer.from('{"tampered":true}').toString('base64') }, publicKey).verified, false);
      assert.equal(verifyDsse(signDsse(parsed, privateKey), publicKey).verified, true);
      assert.ok(execFileSync(process.execPath, [BIN, '--target', dir, '--format', 'md'], { encoding: 'utf8' }).includes('Status:** PASSED') && formatMarkdown(parsed).includes('Vault: 1'));
      assert.equal(JSON.parse(execFileSync(process.execPath, [BIN, '--target', dir, '--format', 'sarif'], { encoding: 'utf8' })).version, '2.1.0');
      assert.equal(formatSarif(parsed).runs[0].results.length, 0);
      const advDir = writeTree({ 'kms/rot-kms.json': JSON.stringify({ EnableKeyRotation: false, DeletionWindowInDays: 30 }) });
      try {
        assert.equal(spawnSync(process.execPath, [BIN, '--target', advDir]).status, 0);
        assert.equal(spawnSync(process.execPath, [BIN, '--target', advDir, '--strict']).status, 1);
      } finally { fs.rmSync(advDir, { recursive: true, force: true }); }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(keyDir, { recursive: true, force: true }); }
  });
});
