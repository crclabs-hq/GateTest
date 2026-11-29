'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { auditTfstateSecurity, formatMarkdown, formatSarif, signDsse, verifyDsse } = require('../src/core/tfstate-security-auditor');

const CLI = path.join(__dirname, '..', 'bin', 'gatetest-tfstate-audit.js');

function writeTree(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-tfstate-'));
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, typeof body === 'string' ? body : JSON.stringify(body, null, 2), 'utf8');
  }
  return dir;
}

describe('tfstate-security-auditor control pairs', () => {
  it('blocks secrets, unencrypted backends, destructive plans, local prod backend without leaking secret values', () => {
    const secrets = ['S3CR3T_DB_PASS_991', 'SM_LIVE_TOKEN_882', 'PLAN_CLIENT_SEC_773', 'OUT_LEAK_PASS_664'];
    const dir = writeTree({
      'terraform.tfstate': {
        version: 4, outputs: { db_password: { value: secrets[3], type: 'string', sensitive: false } },
        resources: [
          { type: 'aws_db_instance', name: 'primary', instances: [{ attributes: { master_password: secrets[0], engine: 'postgres' } }] },
          { type: 'aws_secretsmanager_secret_version', name: 'api', instances: [{ attributes: { secret_string: secrets[1] } }] },
        ],
      },
      'tfplan.json': {
        format_version: '1.2',
        resource_changes: [
          { address: 'aws_db_instance.primary', type: 'aws_db_instance', change: { actions: ['delete'], before: { id: 'db-1' }, after: null } },
          { address: 'aws_kms_key.state', type: 'aws_kms_key', change: { actions: ['delete', 'create'], before: {}, after: { client_secret: secrets[2] } } },
        ],
      },
      'prod/backend.tf': 'terraform {\n  backend "s3" { bucket = "acme-state" }\n  backend "gcs" { bucket = "acme-gcs" }\n  backend "local" { path = "./p.tfstate" }\n}\n',
    });
    try {
      const report = auditTfstateSecurity(dir);
      assert.equal(report.status, 'BLOCKED');
      assert.deepEqual([report.summary.filesAudited, report.summary.stateFiles, report.summary.planFiles, report.summary.backendFiles], [3, 1, 1, 1]);
      const rules = new Set(report.findings.map((f) => f.rule));
      for (const r of ['security:tfstate-plaintext-secret', 'security:tfstate-backend-unencrypted', 'security:tfstate-local-backend-prod', 'security:tfplan-destructive-stateful-change']) assert.ok(rules.has(r));
      assert.ok(report.summary.blocking >= 6 && report.summary.advisory === 1);
      const out = [JSON.stringify(report), formatMarkdown(report), JSON.stringify(formatSarif(report))].join('\n');
      for (const s of secrets) assert.ok(!out.includes(s), `raw secret leaked: ${s}`);
      assert.ok(out.includes('<redacted>'));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('passes cleanly on KMS-encrypted S3/GCS backends, non-destructive plan, and clean state', () => {
    const dir = writeTree({
      'terraform.tfstate': {
        version: 4,
        outputs: { db_password: { value: 'masked-by-sensitive-flag', type: 'string', sensitive: true }, bucket_arn: { value: 'arn:aws:s3:::acme', type: 'string' } },
        resources: [{ type: 'aws_s3_bucket', name: 'logs', instances: [{ attributes: { bucket: 'acme-logs', acl: 'private' } }] }],
      },
      'tfplan.json': { format_version: '1.2', resource_changes: [{ address: 'aws_db_instance.primary', type: 'aws_db_instance', change: { actions: ['update'], before: { backup_retention_period: 7 }, after: { backup_retention_period: 14 } } }] },
      'dev/backend.tf': 'terraform {\n  backend "s3" { bucket = "acme" encrypt = true kms_key_id = "arn:aws:kms:us-east-1:111122223333:key/abcd" }\n  backend "gcs" { bucket = "acme-gcs" encryption_key = "projects/p/locations/global/keyRings/r/cryptoKeys/k" }\n  backend "local" { path = "./dev.tfstate" }\n}\n',
    });
    try {
      const report = auditTfstateSecurity(dir);
      assert.equal(report.status, 'PASSED');
      assert.equal(report.summary.filesAudited, 3);
      assert.equal(report.findings.length, 0);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('returns NOT CHECKED on an empty directory', () => {
    const dir = writeTree({});
    try {
      const report = auditTfstateSecurity(dir);
      assert.equal(report.status, 'NOT CHECKED');
      assert.deepEqual([report.summary.filesAudited, report.findings.length], [0, 0]);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('supports CLI json/md/sarif, --strict exit codes, and Ed25519 DSSE signing + tamper rejection', () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const dir = writeTree({ 'prod/backend.tf': 'terraform {\n  backend "local" { path = "./prod.tfstate" }\n}\n', 'key.pem': privateKey });
    try {
      const outPath = path.join(dir, 'out.json');
      const parsed = JSON.parse(execFileSync(process.execPath, [CLI, '--target', path.join(dir, 'prod'), '--format', 'json', '--sign-key', path.join(dir, 'key.pem'), '--out', outPath], { encoding: 'utf8' }));
      assert.equal(parsed.status, 'ADVISORY');
      assert.equal(fs.existsSync(outPath), true);
      const ver = verifyDsse(parsed.dsse, publicKey);
      assert.equal(ver.verified, true);
      const tampered = Buffer.from(JSON.stringify({ ...ver.statement, predicate: { ...ver.statement.predicate, status: 'PASSED' } })).toString('base64');
      assert.equal(verifyDsse({ ...parsed.dsse, payload: tampered }, publicKey).verified, false);
      assert.equal(verifyDsse(signDsse(parsed, privateKey), publicKey).verified, true);
      assert.ok(execFileSync(process.execPath, [CLI, '--target', path.join(dir, 'prod'), '--format', 'md'], { encoding: 'utf8' }).includes('security:tfstate-local-backend-prod'));
      const sarif = JSON.parse(execFileSync(process.execPath, [CLI, '--target', path.join(dir, 'prod'), '--format', 'sarif'], { encoding: 'utf8' }));
      assert.equal(sarif.version, '2.1.0');
      assert.equal(sarif.runs[0].results[0].ruleId, 'security:tfstate-local-backend-prod');
      let strictExit = 0;
      try { execFileSync(process.execPath, [CLI, '--target', path.join(dir, 'prod'), '--strict'], { encoding: 'utf8' }); } catch (err) { strictExit = err.status; }
      assert.equal(strictExit, 1);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
