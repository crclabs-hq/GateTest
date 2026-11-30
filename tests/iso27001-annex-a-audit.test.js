'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DISCLAIMER, ISO27001_AUDIT_PREDICATE_TYPE, auditIso27001AnnexA, toSarif, verifyIso27001Envelope, signIso27001Report } = require('../src/core/iso27001-annex-a-audit');
const CLI = path.resolve(__dirname, '../bin/gatetest-iso27001-audit.js');

const mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gt-iso27001-'));
const withDir = (files, fn) => {
  const dir = mkTmp();
  try {
    for (const [rel, body] of Object.entries(files)) { const full = path.join(dir, rel); fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, body, 'utf8'); }
    return fn(dir);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
};
const genKeys = () => crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const control = (rep, id) => rep.annexAControls.find((c) => c.controlId === id);
const PROVEN = (ruleId) => ({ rules: [{ ruleId, module: 'iso27001AnnexA', tp: 100, fp: 0, controlPairs: 1 }] });
const ALL_OK = {
  'k8s/scoped.yaml': 'kind: Role\nrules:\n  - verbs: ["get", "list"]\n    resources: ["pods"]\n',
  'infra/log.tf': 'enable_audit_logging = true\n',
  'nginx.conf': 'ssl_protocols TLSv1.2 TLSv1.3;\n',
  '.env.production': 'NODE_ENV=production\nALLOW_DEV_BYPASS=false\n',
  'branch-protection.json': JSON.stringify({ require_code_owner_reviews: true, required_approving_review_count: 2, enforce_admins: true }),
};
const BAD = {
  'k8s/bad-binding.yaml': 'kind: ClusterRoleBinding\nroleRef:\n  name: cluster-admin\nsubjects:\n  - kind: Group\n    name: system:authenticated\n',
  'infra/log.tf': 'enable_audit_logging = false\n',
  'nginx.conf': 'ssl_protocols TLSv1.0 TLSv1.1;\nssl_ciphers HIGH:RC4;\n',
};

test('findings are ADVISORY while no rule has proven standing; BLOCKED only with a proven ledger entry (control pair)', () => withDir(BAD, (dir) => {
  const rep = auditIso27001AnnexA({ dir });
  assert.equal(rep.verdict, 'ADVISORY'); assert.equal(rep.exitCode, 0);
  assert.ok(rep.findings.length >= 4 && rep.findings.every((f) => f.severity === 'ADVISORY'));
  const blocked = auditIso27001AnnexA({ dir, ledger: PROVEN('iso27001-a8-24-weak-crypto-policy') });
  assert.equal(blocked.verdict, 'BLOCKED'); assert.equal(blocked.exitCode, 1);
  assert.deepEqual([...new Set(blocked.findings.filter((f) => f.severity === 'BLOCKED').map((f) => f.ruleId))], ['iso27001-a8-24-weak-crypto-policy']);
}));

test('A.8.24 evidence gate: weak config fires, hardened config shows file:line evidence, code with no crypto config is NOT CHECKED (NodeGoat shape)', () => {
  withDir({ 'app/user-dao.js': 'const bcrypt = require("bcrypt-nodejs");\nconst h = bcrypt.hashSync(password, bcrypt.genSaltSync());\n', 'package.json': '{"name":"x"}' }, (dir) => {
    const rep = auditIso27001AnnexA({ dir });
    const c = control(rep, 'A.8.24');
    assert.equal(c.status, 'NOT CHECKED'); assert.match(c.reason, /no evidence for this control found in the files read/);
    assert.notEqual(rep.verdict, 'PASSED'); assert.equal(rep.verdict, 'NOT CHECKED'); assert.equal(rep.exitCode, 2);
  });
  withDir({ 'nginx.conf': 'access_log /var/log/nginx/access.log main;\nssl_protocols TLSv1.2 TLSv1.3;\nssl_ciphers HIGH:!aNULL:!MD5:!RC4:!DES;\n', 'auth.js': 'const password_hash_algo = "argon2id";\n' }, (dir) => {
    const c = control(auditIso27001AnnexA({ dir }), 'A.8.24');
    assert.equal(c.status, 'PASSED'); assert.match(c.evidenceAt, /^(nginx\.conf|auth\.js):\d+$/);
    assert.ok(c.evidenceCount >= 3);
  });
});

test('evidence counts evidence items, not files scanned; partial coverage is ADVISORY, never PASSED', () => withDir({ 'infra/log.tf': 'enable_audit_logging = true\n', 'readme.yaml': 'name: x\n', 'other.json': '{"a":1}' }, (dir) => {
  const rep = auditIso27001AnnexA({ dir });
  assert.equal(rep.inspectedFiles.length, 3);
  assert.equal(control(rep, 'A.8.15').evidenceCount, 1); assert.equal(control(rep, 'A.8.15').status, 'PASSED');
  assert.equal(control(rep, 'A.8.2').evidenceCount, 0); assert.equal(control(rep, 'A.8.2').status, 'NOT CHECKED');
  assert.equal(rep.verdict, 'ADVISORY'); assert.ok(rep.partial); assert.match(rep.markdown, /PARTIAL/);
  assert.match(rep.markdown, /evidence at `infra\/log\.tf:1`/);
}));

test('PASSED overall only when every control has positive evidence (control pair with BAD)', () => {
  withDir(ALL_OK, (dir) => {
    const rep = auditIso27001AnnexA({ dir });
    assert.equal(rep.verdict, 'PASSED'); assert.equal(rep.findings.length, 0);
    assert.ok(rep.annexAControls.every((c) => c.status === 'PASSED' && c.evidenceCount >= 1));
  });
  withDir({ ...ALL_OK, 'nginx.conf': 'ssl_protocols TLSv1.0;\n' }, (dir) => assert.notEqual(auditIso27001AnnexA({ dir }).verdict, 'PASSED'));
});

test('A.8.32 evidence is not taken from an unrelated `environment:` key outside a workflow file', () => withDir({ 'vitest.config.ts': 'export default {\n  test: {\n    environment: "node",\n  },\n};\n' }, (dir) => assert.equal(control(auditIso27001AnnexA({ dir }), 'A.8.32').status, 'NOT CHECKED')));

test('A.8.31 / A.8.32 control pairs: bypass and shared targets fire, separated envs and approval gates stay quiet', () => {
  withDir({ '.env.production': 'NODE_ENV=production\nALLOW_DEV_BYPASS=true\n', 'shared.env': 'PROD_DB_HOST=db-shared.internal\nDEV_DB_HOST=db-shared.internal\n', '.github/workflows/deploy.yml': 'on:\n  push:\n    branches: [main]\njobs:\n  deploy:\n    skip_checks: true\n' }, (dir) => {
    const rep = auditIso27001AnnexA({ dir });
    assert.ok(rep.findings.filter((f) => f.controlId === 'A.8.31').length >= 2);
    assert.equal(rep.findings.filter((f) => f.controlId === 'A.8.32').length, 1);
  });
  withDir({ 'shared.env': 'PROD_DB_HOST=db-prod.internal\nDEV_DB_HOST=db-dev.internal\n', '.github/workflows/deploy.yml': 'on:\n  push:\n    branches: [main]\njobs:\n  ship:\n    environment: production\n    steps:\n      - run: terraform apply\n' }, (dir) => {
    const rep = auditIso27001AnnexA({ dir });
    assert.equal(rep.findings.length, 0); assert.equal(control(rep, 'A.8.31').status, 'PASSED'); assert.equal(control(rep, 'A.8.32').status, 'PASSED');
  });
  withDir({ '.github/workflows/deploy.yml': 'on:\n  push:\n    branches: [main]\njobs:\n  ship:\n    steps:\n      - run: terraform apply -auto-approve\n' }, (dir) => assert.equal(control(auditIso27001AnnexA({ dir }), 'A.8.32').status, 'ADVISORY'));
});

test('not an attestation: disclaimer on markdown, JSON, SARIF, DSSE and --help; predicate type is technical-evidence', () => withDir(ALL_OK, (dir) => {
  const { publicKey, privateKey } = genKeys();
  const rep = auditIso27001AnnexA({ dir, privateKeyPem: privateKey });
  assert.ok(ISO27001_AUDIT_PREDICATE_TYPE.includes('/technical-evidence/') && !ISO27001_AUDIT_PREDICATE_TYPE.includes('attestation'));
  assert.equal(rep.disclaimer, DISCLAIMER); assert.ok(rep.markdown.includes(DISCLAIMER));
  assert.equal(toSarif(rep).runs[0].properties.disclaimer, DISCLAIMER);
  const stmt = JSON.parse(Buffer.from(rep.dsse.payload, 'base64').toString('utf8'));
  assert.equal(stmt.predicateType, ISO27001_AUDIT_PREDICATE_TYPE); assert.equal(stmt.predicate.disclaimer, DISCLAIMER);
  assert.equal(verifyIso27001Envelope(rep.dsse, publicKey).verified, true);
  assert.ok(!/attest|Type II|conformity/i.test(rep.markdown.replace(DISCLAIMER, '')));
  const help = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8' });
  assert.ok(help.stdout.includes(DISCLAIMER));
}));

test('Four-state honesty, symlink containment, deterministic digests, SARIF & Ed25519 DSSE CLI roundtrip', () => {
  const emptyDir = mkTmp(); const symParent = mkTmp();
  try {
    const emptyRep = auditIso27001AnnexA({ dir: emptyDir });
    assert.equal(emptyRep.verdict, 'NOT CHECKED'); assert.equal(emptyRep.exitCode, 2);
    assert.ok(emptyRep.annexAControls.every((c) => c.status === 'NOT CHECKED' && c.evidenceCount === 0));
    assert.equal(auditIso27001AnnexA({ dir: path.join(emptyDir, 'missing') }).exitCode, 2);
    withDir(ALL_OK, (dir) => {
      const symDir = path.join(symParent, 'link-root'); fs.symlinkSync(dir, symDir);
      const symRootRep = auditIso27001AnnexA({ dir: symDir });
      assert.equal(symRootRep.verdict, 'NOT CHECKED'); assert.equal(symRootRep.notChecked[0].reason, 'symlink-refused');
      const r1 = auditIso27001AnnexA({ dir }); const r2 = auditIso27001AnnexA({ dir });
      assert.equal(r1.evidenceDigestSha256, r2.evidenceDigestSha256); assert.equal(toSarif(r1).version, '2.1.0');
      const { publicKey, privateKey } = genKeys(); const other = genKeys();
      const privPath = path.join(symParent, 'priv.pem'); const pubPath = path.join(symParent, 'pub.pem'); const outPath = path.join(symParent, 'report.json'); const sarifPath = path.join(symParent, 'out.sarif');
      fs.writeFileSync(privPath, privateKey); fs.writeFileSync(pubPath, publicKey);
      const runSign = spawnSync(process.execPath, [CLI, '--dir', dir, '--sign-key', privPath, '--out', outPath, '--sarif', sarifPath, '--json'], { encoding: 'utf8' });
      assert.equal(runSign.status, 0);
      const saved = JSON.parse(fs.readFileSync(outPath, 'utf8'));
      assert.equal(saved.verdict, 'PASSED');
      assert.equal(verifyIso27001Envelope(saved.dsse, publicKey).verified, true);
      assert.equal(verifyIso27001Envelope(saved.dsse, other.publicKey).verified, false);
      assert.equal(verifyIso27001Envelope({ ...saved.dsse, payload: Buffer.from(JSON.stringify({ tampered: true })).toString('base64') }, publicKey).verified, false);
      assert.equal(verifyIso27001Envelope(signIso27001Report({ ...emptyRep, verdict: 'PASSED' }, privateKey), publicKey).verified, false);
      assert.equal(spawnSync(process.execPath, [CLI, '--verify', outPath, '--pubkey', pubPath, '--json'], { encoding: 'utf8' }).status, 0);
      fs.symlinkSync(path.join(dir, 'nginx.conf'), path.join(dir, 'sneaky.yaml'));
      const withLink = auditIso27001AnnexA({ dir });
      assert.ok(withLink.notChecked.some((n) => n.reason === 'symlink-refused')); assert.notEqual(withLink.verdict, 'PASSED');
    });
  } finally { fs.rmSync(emptyDir, { recursive: true, force: true }); fs.rmSync(symParent, { recursive: true, force: true }); }
});

test('A.8.2 is not evidenced by a non-wildcard action list beside resources = ["*"] (terraform-aws-vpc shape); a real RBAC Role is', () => {
  withDir({ 'main.tf': 'data "aws_iam_policy_document" "x" {\n  statement {\n    actions = ["logs:CreateLogStream"]\n    resources = ["*"]\n  }\n}\n' }, (dir) => {
    assert.equal(control(auditIso27001AnnexA({ dir }), 'A.8.2').status, 'NOT CHECKED');
  });
  withDir({ 'role.yaml': 'kind: Role\nrules:\n  - verbs: ["get"]\n    resources: ["pods"]\n' }, (dir) => {
    const c = control(auditIso27001AnnexA({ dir }), 'A.8.2');
    assert.equal(c.status, 'PASSED'); assert.equal(c.evidenceAt, 'role.yaml:1');
  });
});

test('A.8.2: a Role with a wildcard in verbs, resources or apiGroups is never evidence, in inline or block form and any position', () => {
  const roles = {
    'verbs-inline-later': 'kind: Role\nrules:\n  - apiGroups: [""]\n    resources: ["pods"]\n    verbs: ["get", "*"]\n',
    'verbs-block': 'kind: Role\nrules:\n  - apiGroups: [""]\n    resources: ["pods"]\n    verbs:\n      - "get"\n      - "*"\n',
    'resources-inline': 'kind: ClusterRole\nrules:\n  - apiGroups: [""]\n    resources: ["*"]\n    verbs: ["get"]\n',
    'resources-block': 'kind: ClusterRole\nrules:\n  - apiGroups: [""]\n    resources:\n      - pods\n      - "*"\n    verbs: ["get"]\n',
    'apigroups-bare': 'kind: Role\nrules:\n  - apiGroups: [*]\n    resources: ["pods"]\n    verbs: ["get"]\n',
    'verbs-multiline-flow': 'kind: Role\nrules:\n  - resources: ["pods"]\n    verbs: [\n      "get",\n      "*"\n    ]\n',
  };
  for (const [name, body] of Object.entries(roles)) {
    withDir({ 'role.yaml': body }, (dir) => {
      const c = control(auditIso27001AnnexA({ dir }), 'A.8.2');
      assert.notEqual(c.status, 'PASSED', name); assert.equal(c.status, 'ADVISORY', name);
    });
  }
  const good = 'kind: ClusterRole\nrules:\n  - apiGroups: [""]\n    resources:\n      - pods\n      - services\n    verbs:\n      - get\n      - list\n---\nkind: Role\nrules:\n  - resources: ["configmaps"]\n    verbs: ["get"]\n';
  withDir({ 'role.yaml': good }, (dir) => assert.equal(control(auditIso27001AnnexA({ dir }), 'A.8.2').status, 'PASSED'));
  withDir({ 'role.yaml': `${good}---\nkind: Role\nrules:\n  - resources: ["*"]\n    verbs: ["get"]\n` }, (dir) => assert.equal(control(auditIso27001AnnexA({ dir }), 'A.8.2').status, 'ADVISORY'));
});

test('report and markdown carry no Statement-of-Applicability wording', () => withDir(ALL_OK, (dir) => {
  const rep = auditIso27001AnnexA({ dir });
  assert.ok(Array.isArray(rep.annexAControls) && rep.soaControls === undefined);
  assert.ok(!/\bSoA\b|Statement of Applicability/i.test(rep.markdown));
}));
