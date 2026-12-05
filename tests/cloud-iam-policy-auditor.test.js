'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { auditCloudIamPolicies, formatMarkdown, formatSarif, signDsse, verifyDsse } = require('../src/core/cloud-iam-policy-auditor');

const BIN = path.join(__dirname, '..', 'bin', 'gatetest-iam-audit.js');

function withTempDir(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-cloud-iam-'));
  try {
    for (const [rel, obj] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, typeof obj === 'string' ? obj : `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('cloud-iam-policy-auditor: control pairs across AWS, GCP, and Azure', () => {
  it('flags all 7 vulnerable IAM policy rules across AWS, GCP, and Azure as BLOCKED', () => {
    withTempDir({
      'aws-admin.json': { Version: '2012-10-17', Statement: [{ Sid: 'Admin', Effect: 'Allow', Action: '*', Resource: '*' }] },
      'aws-privesc.json': { Version: '2012-10-17', Statement: [
        { Sid: 'Pass', Effect: 'Allow', Action: 'iam:PassRole', Resource: '*' },
        { Sid: 'Lambda', Effect: 'Allow', Action: 'lambda:CreateFunction', Resource: '*' },
        { Sid: 'Attach', Effect: 'Allow', Action: ['iam:AttachRolePolicy', 'sts:AssumeRole'], Resource: '*' },
      ] },
      'aws-public.json': { Version: '2012-10-17', Statement: [{ Sid: 'Pub', Effect: 'Allow', Principal: '*', Action: 's3:GetObject', Resource: 'arn:aws:s3:::b/*' }] },
      'aws-notaction.json': { Version: '2012-10-17', Statement: [{ Sid: 'Bypass', Effect: 'Allow', NotAction: 'iam:DeleteAccount', Resource: '*' }] },
      'aws-trust-nomfa.json': { Version: '2012-10-17', Statement: [{ Sid: 'Trust', Effect: 'Allow', Principal: { AWS: 'arn:aws:iam::111122223333:root' }, Action: 'sts:AssumeRole' }] },
      'gcp-iam.json': { bindings: [{ role: 'roles/owner', members: ['allUsers'] }] },
      'azure-rbac.json': { Name: 'OverBroad', Permissions: [{ Actions: ['*', 'Microsoft.Authorization/*/Write'] }], AssignableScopes: ['/'] },
    }, (dir) => {
      const rep = auditCloudIamPolicies(dir);
      assert.equal(rep.status, 'BLOCKED');
      assert.deepEqual([rep.summary.filesAudited, rep.summary.awsPolicies, rep.summary.gcpPolicies, rep.summary.azureRoles, rep.summary.advisory], [7, 5, 1, 1, 1]);
      assert.ok(rep.summary.blocking >= 7);
      const rules = new Set(rep.findings.map((f) => f.rule));
      for (const expected of [
        'security:iam-wildcard-admin', 'security:iam-privilege-escalation', 'security:iam-public-principal',
        'security:iam-notaction-allow', 'security:iam-assume-role-no-mfa', 'security:gcp-iam-public-or-primitive', 'security:azure-rbac-wildcard-scope',
      ]) assert.ok(rules.has(expected), `expected ${expected}`);
      assert.match(formatMarkdown(rep), /security:iam-wildcard-admin/);
      const sarif = formatSarif(rep);
      assert.equal(sarif.version, '2.1.0');
      assert.equal(sarif.runs[0].results.length, rep.findings.length);
    });
  });

  it('passes cleanly (0 findings) on least-privilege scoped AWS, GCP, and Azure controls', () => {
    withTempDir({
      'aws-scoped.json': { Version: '2012-10-17', Statement: [
        { Sid: 'ReadS3', Effect: 'Allow', Action: ['s3:GetObject'], Resource: 'arn:aws:s3:::app-bucket/data/*' },
        { Sid: 'AssumeScoped', Effect: 'Allow', Action: 'sts:AssumeRole', Resource: 'arn:aws:iam::111122223333:role/readonly' },
      ] },
      'aws-bucket-org.json': { Version: '2012-10-17', Statement: [{ Sid: 'OrgRead', Effect: 'Allow', Principal: { AWS: '*' }, Action: 's3:GetObject', Resource: 'arn:aws:s3:::org-b/*', Condition: { StringEquals: { 'aws:PrincipalOrgID': 'o-abc1234567' } } }] },
      'aws-trust-mfa.json': { Version: '2012-10-17', Statement: [
        { Sid: 'MfaRoot', Effect: 'Allow', Principal: { AWS: 'arn:aws:iam::111122223333:root' }, Action: 'sts:AssumeRole', Condition: { Bool: { 'aws:MultiFactorAuthPresent': 'true' } } },
        { Sid: 'ExtPartner', Effect: 'Allow', Principal: { AWS: 'arn:aws:iam::444455556666:user/ci' }, Action: 'sts:AssumeRole', Condition: { StringEquals: { 'aws:ExternalId': 'partner-token-99' } } },
      ] },
      'gcp-least.json': { bindings: [{ role: 'roles/storage.objectViewer', members: ['serviceAccount:reader@proj.iam.gserviceaccount.com'] }] },
      'azure-least.json': { Name: 'BlobReader', Permissions: [{ Actions: ['Microsoft.Storage/storageAccounts/blobServices/containers/read'] }], AssignableScopes: ['/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/app-rg'] },
    }, (dir) => {
      const rep = auditCloudIamPolicies(dir);
      assert.equal(rep.status, 'PASSED');
      assert.equal(rep.summary.filesAudited, 5);
      assert.equal(rep.findings.length, 0);
    });
  });

  it('returns NOT CHECKED when directory has no IAM policy files (ignores package.json)', () => {
    withTempDir({ 'package.json': { name: 'app', version: '1.0.0' }, 'notes.txt': 'hello' }, (dir) => {
      const rep = auditCloudIamPolicies(dir);
      assert.equal(rep.status, 'NOT CHECKED');
      assert.equal(rep.summary.filesAudited, 0);
      assert.equal(rep.findings.length, 0);
    });
  });

  it('CLI supports json/md/sarif, --strict exit codes, --out, and Ed25519 DSSE signing & verification', () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    withTempDir({
      'trust.json': { Version: '2012-10-17', Statement: [{ Sid: 'NoMfa', Effect: 'Allow', Principal: { AWS: '111122223333' }, Action: 'sts:AssumeRole' }] },
      'priv.pem': privateKey,
    }, (dir) => {
      const keyPath = path.join(dir, 'priv.pem');
      const outPath = path.join(dir, 'report.json');
      const okRun = spawnSync(process.execPath, [BIN, '--target', dir, '--format', 'json', '--sign-key', keyPath, '--out', outPath], { encoding: 'utf8' });
      assert.equal(okRun.status, 0);
      const parsed = JSON.parse(fs.readFileSync(outPath, 'utf8'));
      assert.equal(parsed.status, 'ADVISORY');
      const ver = verifyDsse(parsed.dsse, publicKey);
      assert.equal(ver.verified, true);
      assert.equal(ver.status, 'ADVISORY');
      assert.equal(verifyDsse({ ...parsed.dsse, payload: Buffer.from('{"_type":"bad"}').toString('base64') }, publicKey).verified, false);
      assert.equal(spawnSync(process.execPath, [BIN, '--target', dir, '--strict'], { encoding: 'utf8' }).status, 1);
      assert.match(execFileSync(process.execPath, [BIN, '--target', dir, '--format', 'md'], { encoding: 'utf8' }), /# Cloud IAM Policy Audit/);
      const sarifOut = JSON.parse(execFileSync(process.execPath, [BIN, '--target', dir, '--format', 'sarif'], { encoding: 'utf8' }));
      assert.equal(sarifOut.version, '2.1.0');
      assert.equal(sarifOut.runs[0].results[0].ruleId, 'security:iam-assume-role-no-mfa');
      assert.equal(verifyDsse(signDsse(parsed, privateKey), publicKey).verified, true);
    });
  });
});
