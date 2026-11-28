'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { auditIso27001AnnexA, toSarif, verifyIso27001Envelope, signIso27001Report } = require('../src/core/iso27001-annex-a-audit');
const CLI = path.resolve(__dirname, '../bin/gatetest-iso27001-audit.js');

const mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gt-iso27001-'));
const writeFiles = (dir, files) => {
  for (const [rel, body] of Object.entries(files)) { const full = path.join(dir, rel); fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, body, 'utf8'); }
};
const genKeys = () => crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });

test('A.8.2 RBAC control pair: wildcard & cluster-admin block, scoped RBAC & explicit Deny stay quiet', () => {
  const dir = mkTmp(); const cleanDir = mkTmp();
  try {
    writeFiles(dir, {
      'k8s/bad-binding.yaml': 'kind: ClusterRoleBinding\nroleRef:\n  name: cluster-admin\nsubjects:\n  - kind: Group\n    name: system:authenticated\n',
      'iam/wildcard.json': JSON.stringify({ Effect: 'Allow', Action: '*', Resource: '*' }),
    });
    const bad = auditIso27001AnnexA({ dir });
    assert.equal(bad.verdict, 'BLOCKED'); assert.equal(bad.exitCode, 1);
    assert.equal(bad.findings.filter((f) => f.ruleId === 'iso27001-a8-2-unrestricted-admin-rbac').length, 2);
    assert.equal(bad.soaControls.find((c) => c.controlId === 'A.8.2').status, 'BLOCKED');
    writeFiles(cleanDir, {
      'k8s/scoped.yaml': 'kind: Role\nrules:\n  - verbs: ["get", "list"]\n    resources: ["pods"]\n',
      'iam/deny.json': JSON.stringify({ Effect: 'Deny', Action: '*', Resource: '*' }),
    });
    const ok = auditIso27001AnnexA({ dir: cleanDir });
    assert.equal(ok.verdict, 'PASSED');
    assert.equal(ok.soaControls.find((c) => c.controlId === 'A.8.2').status, 'PASSED');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(cleanDir, { recursive: true, force: true }); }
});

test('A.8.15 logging & A.8.24 crypto control pairs: weak settings block, hardened configs pass', () => {
  const badDir = mkTmp(); const okDir = mkTmp();
  try {
    writeFiles(badDir, {
      'infra/log.tf': 'enable_audit_logging = false\n',
      'nginx.conf': 'access_log off;\nssl_protocols TLSv1.0 TLSv1.1;\nssl_ciphers HIGH:RC4;\n',
      'auth.js': 'const password_hash_algo = "md5";\n',
    });
    const bad = auditIso27001AnnexA({ dir: badDir });
    assert.equal(bad.verdict, 'BLOCKED');
    assert.equal(bad.findings.filter((f) => f.ruleId === 'iso27001-a8-15-audit-logging-disabled').length, 2);
    assert.equal(bad.findings.filter((f) => f.ruleId === 'iso27001-a8-24-weak-crypto-policy').length, 3);
    assert.equal(bad.soaControls.find((c) => c.controlId === 'A.8.15').status, 'BLOCKED');
    assert.equal(bad.soaControls.find((c) => c.controlId === 'A.8.24').status, 'BLOCKED');
    writeFiles(okDir, {
      'infra/log.tf': 'enable_audit_logging = true\n',
      'nginx.conf': 'access_log /var/log/nginx/access.log main;\nssl_protocols TLSv1.2 TLSv1.3;\nssl_ciphers HIGH:!aNULL:!MD5:!RC4:!DES;\n',
      'auth.js': 'const password_hash_algo = "argon2id";\n',
    });
    const ok = auditIso27001AnnexA({ dir: okDir });
    assert.equal(ok.verdict, 'PASSED'); assert.equal(ok.findings.length, 0);
  } finally { fs.rmSync(badDir, { recursive: true, force: true }); fs.rmSync(okDir, { recursive: true, force: true }); }
});

test('A.8.31 env separation & A.8.32 change governance control pairs (BLOCKED vs ADVISORY vs PASSED)', () => {
  const badDir = mkTmp(); const advDir = mkTmp(); const okDir = mkTmp();
  try {
    writeFiles(badDir, {
      '.env.production': 'NODE_ENV=production\nALLOW_DEV_BYPASS=true\nDATABASE_URL=postgres://u@db-staging.internal/app\n',
      'shared.env': 'PROD_DB_HOST=db-shared.internal\nDEV_DB_HOST=db-shared.internal\n',
      '.github/workflows/deploy.yml': 'on:\n  push:\n    branches: [main]\njobs:\n  deploy:\n    skip_checks: true\n',
    });
    const bad = auditIso27001AnnexA({ dir: badDir });
    assert.equal(bad.verdict, 'BLOCKED');
    assert.ok(bad.findings.filter((f) => f.ruleId === 'iso27001-a8-31-env-separation-violation').length >= 2);
    assert.equal(bad.findings.filter((f) => f.ruleId === 'iso27001-a8-32-missing-change-governance' && f.severity === 'BLOCKED').length, 1);
    writeFiles(advDir, { '.github/workflows/deploy.yml': 'on:\n  push:\n    branches: [main]\njobs:\n  ship:\n    steps:\n      - run: terraform apply -auto-approve\n' });
    const adv = auditIso27001AnnexA({ dir: advDir });
    assert.equal(adv.verdict, 'ADVISORY'); assert.equal(adv.exitCode, 0);
    assert.equal(adv.soaControls.find((c) => c.controlId === 'A.8.32').status, 'ADVISORY');
    writeFiles(okDir, {
      '.env.production': 'NODE_ENV=production\nALLOW_DEV_BYPASS=false\nDATABASE_URL=postgres://u@db-prod.internal/prod\n',
      '.github/workflows/deploy.yml': 'on:\n  push:\n    branches: [main]\njobs:\n  ship:\n    environment: production\n    steps:\n      - run: terraform apply\n',
      'branch-protection.json': JSON.stringify({ require_code_owner_reviews: true, required_approving_review_count: 2, enforce_admins: true }),
    });
    const ok = auditIso27001AnnexA({ dir: okDir });
    assert.equal(ok.verdict, 'PASSED'); assert.equal(ok.soaControls.length, 5);
    assert.ok(ok.soaControls.every((c) => c.status === 'PASSED' && c.evidenceCount === 3 && c.findingCount === 0));
  } finally { fs.rmSync(badDir, { recursive: true, force: true }); fs.rmSync(advDir, { recursive: true, force: true }); fs.rmSync(okDir, { recursive: true, force: true }); }
});

test('Four-state honesty, symlink containment, deterministic digests, SARIF & Ed25519 DSSE CLI roundtrip', () => {
  const dir = mkTmp(); const emptyDir = mkTmp(); const symParent = mkTmp();
  try {
    const emptyRep = auditIso27001AnnexA({ dir: emptyDir });
    assert.equal(emptyRep.verdict, 'NOT CHECKED'); assert.equal(emptyRep.exitCode, 2);
    assert.ok(emptyRep.soaControls.every((c) => c.status === 'NOT CHECKED' && c.evidenceCount === 0));
    assert.equal(auditIso27001AnnexA({ dir: path.join(dir, 'missing') }).exitCode, 2);
    writeFiles(dir, { 'app.yaml': 'audit_log: true\nmin_tls_version: TLSv1.3\n' });
    const symDir = path.join(symParent, 'link-root'); fs.symlinkSync(dir, symDir);
    const symRootRep = auditIso27001AnnexA({ dir: symDir });
    assert.equal(symRootRep.verdict, 'NOT CHECKED'); assert.equal(symRootRep.notChecked[0].reason, 'symlink-refused');
    const r1 = auditIso27001AnnexA({ dir }); const r2 = auditIso27001AnnexA({ dir });
    assert.equal(r1.evidenceDigestSha256, r2.evidenceDigestSha256); assert.equal(toSarif(r1).version, '2.1.0');
    const { publicKey, privateKey } = genKeys(); const other = genKeys();
    const privPath = path.join(symParent, 'priv.pem'); const pubPath = path.join(symParent, 'pub.pem');
    const outPath = path.join(symParent, 'report.json'); const sarifPath = path.join(symParent, 'out.sarif');
    fs.writeFileSync(privPath, privateKey); fs.writeFileSync(pubPath, publicKey);
    const runSign = spawnSync(process.execPath, [CLI, '--dir', dir, '--sign-key', privPath, '--out', outPath, '--sarif', sarifPath, '--json'], { encoding: 'utf8' });
    assert.equal(runSign.status, 0);
    const saved = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.equal(saved.verdict, 'PASSED');
    assert.equal(verifyIso27001Envelope(saved.dsse, publicKey).verified, true);
    assert.equal(verifyIso27001Envelope(saved.dsse, other.publicKey).verified, false);
    assert.equal(verifyIso27001Envelope({ ...saved.dsse, payload: Buffer.from(JSON.stringify({ tampered: true })).toString('base64') }, publicKey).verified, false);
    const forged = signIso27001Report({ ...emptyRep, verdict: 'PASSED' }, privateKey);
    assert.equal(verifyIso27001Envelope(forged, publicKey).verified, false);
    assert.equal(spawnSync(process.execPath, [CLI, '--verify', outPath, '--pubkey', pubPath, '--json'], { encoding: 'utf8' }).status, 0);
    fs.symlinkSync(path.join(dir, 'app.yaml'), path.join(dir, 'sneaky.yaml'));
    assert.equal(spawnSync(process.execPath, [CLI, '--dir', dir, '--json'], { encoding: 'utf8' }).status, 2);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(emptyDir, { recursive: true, force: true }); fs.rmSync(symParent, { recursive: true, force: true }); }
});
