'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');
const { generateAttestationKeypair } = require('../src/core/merge-attestation');
const { IAC_SUITE_PREDICATE_TYPE, auditIacDirectory, verifyIacPolicyDsse } = require('../src/core/iac-policy-suite');

const CLI_PATH = path.resolve(__dirname, '../bin/gatetest-iac-audit.js');
const HARDENED_TF = 'resource "aws_security_group" "web" {\n  ingress {\n    from_port = 443\n    to_port = 443\n    protocol = "tcp"\n    cidr_blocks = ["0.0.0.0/0"]\n  }\n  ingress {\n    from_port = 22\n    to_port = 22\n    protocol = "tcp"\n    cidr_blocks = ["10.0.0.0/8"]\n  }\n}\nresource "aws_db_instance" "db" {\n  storage_encrypted = true\n  publicly_accessible = false\n}\n';
const HARDENED_K8S = 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: api\nspec:\n  template:\n    spec:\n      securityContext:\n        runAsNonRoot: true\n        runAsUser: 10001\n      containers:\n        - name: api\n          image: node:22-alpine\n          securityContext:\n            privileged: false\n';
const ADVISORY_K8S = 'apiVersion: v1\nkind: Pod\nmetadata:\n  name: adv\nspec:\n  containers:\n    - name: worker\n      image: node:22-alpine\n';
const HARDENED_SQL = 'CREATE POLICY tenant_own ON public.accounts FOR ALL USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);\nGRANT SELECT ON public.catalog TO anon;\n';
const VULN_TF = 'resource "aws_security_group" "open" {\n  ingress {\n    from_port = 22\n    to_port = 22\n    protocol = "tcp"\n    cidr_blocks = ["0.0.0.0/0"]\n  }\n}\n';
const VULN_K8S = 'apiVersion: v1\nkind: Pod\nmetadata:\n  name: priv\nspec:\n  securityContext:\n    runAsNonRoot: true\n  containers:\n    - name: c\n      image: alpine:3.20\n      securityContext:\n        privileged: true\n';
const VULN_SQL = 'CREATE POLICY open_all ON public.accounts FOR ALL USING (true);\nGRANT ALL ON TABLE public.accounts TO anon;\n';

function writeFiles(root, map) {
  for (const [rel, body] of Object.entries(map)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, 'utf8');
  }
}

const PROVEN_IAC_LEDGER = {
  rules: [
    'tf-open-security-group',
    'terraform:gcp-storage-public-iam',
    'terraform:azure-nsg-open-admin',
    'terraform:alicloud-oss-public-acl',
    'terraform:aws-neptune-unencrypted',
    'iac-k8s-privileged-container',
    'sql-rls-permissive-policy',
    'sql-public-or-anon-grant-all',
  ].map((ruleId) => ({ ruleId, tp: 200, fp: 0, controlPairs: 1 })),
};

describe('Sovereign IaC Policy Suite — multi-domain controls & DSSE attestation', () => {
  it('positive hardened control passes all 3 domains with deterministic Ed25519 DSSE sign/verify', (t) => {
    const dir = makeTempDir('gt-iac-pass-');
    t.after(() => removeTempDir(dir));
    writeFiles(dir, { 'tf/main.tf': HARDENED_TF, 'k8s/deploy.yaml': HARDENED_K8S, 'sql/rls.sql': HARDENED_SQL });

    const kp = generateAttestationKeypair();
    const r1 = auditIacDirectory(dir, { privateKeyPem: kp.privateKeyPem });
    const r2 = auditIacDirectory(dir, { privateKeyPem: kp.privateKeyPem });

    assert.equal(r1.predicateType, IAC_SUITE_PREDICATE_TYPE);
    assert.equal(r1.verdict, 'PASSED');
    assert.equal(r1.ok, true);
    assert.equal(r1.summary.filesScanned, 3);
    assert.equal(r1.findings.length, 0);
    assert.equal(r1.domains.terraform.verdict, 'PASSED');
    assert.equal(r1.domains.kubernetes.verdict, 'PASSED');
    assert.equal(r1.domains.sqlRls.verdict, 'PASSED');
    assert.match(r1.iacDigestSha256, /^[0-9a-f]{64}$/);
    assert.equal(r1.iacDigestSha256, r2.iacDigestSha256);
    assert.deepEqual(r1.dsse, r2.dsse);
    assert.match(r1.markdownReport, /Sovereign IaC Policy Audit/);

    const verified = verifyIacPolicyDsse(r1.dsse, kp.publicKeyPem);
    assert.equal(verified.verified, true);
    assert.equal(verified.verdict, 'PASSED');
    assert.equal(verified.iacDigestSha256, r1.iacDigestSha256);
  });

  it('enforces rule-standing.json: unproven rules emit ADVISORY across domains, proven ledger rules emit BLOCKED, and multi-cloud TF fires', (t) => {
    const dir = makeTempDir('gt-iac-block-');
    t.after(() => removeTempDir(dir));
    const multiTf = `${VULN_TF}\n`
      + 'resource "google_storage_bucket_iam_binding" "b" { bucket = "x"\n role = "roles/storage.objectViewer"\n members = ["allUsers"] }\n'
      + 'resource "azurerm_network_security_group" "n" { security_rule { access = "Allow"\n direction = "Inbound"\n protocol = "Tcp"\n source_address_prefix = "*"\n destination_port_range = "22" } }\n'
      + 'resource "alicloud_oss_bucket" "o" { acl = "public-read" }\n'
      + 'resource "aws_neptune_cluster" "g" { storage_encrypted = false\n iam_database_authentication_enabled = true }\n';
    writeFiles(dir, { 'tf/sg.tf': multiTf, 'k8s/pod.yaml': VULN_K8S, 'sql/rls.sql': VULN_SQL });

    // Empty unproven ledger: ADVISORY, 0 blocking across all 3 domains
    const unprovenAll = auditIacDirectory(dir, { ledger: { rules: [] } });
    assert.equal(unprovenAll.verdict, 'ADVISORY');
    assert.equal(unprovenAll.summary.blocked, 0);
    assert.equal(unprovenAll.domains.terraform.verdict, 'ADVISORY');
    assert.equal(unprovenAll.domains.kubernetes.verdict, 'ADVISORY');
    assert.equal(unprovenAll.domains.sqlRls.verdict, 'ADVISORY');

    // Default live ledger (website/app/data/rule-standing.json):
    // terraform:azure-nsg-open-admin (P2.1d Wave 4) and terraform:gcp-storage-public-iam (P2.1l Wave 12)
    // earned proven standing -> BLOCKED (2); unproven domains (kubernetes, sqlRls) remain ADVISORY.
    const live = auditIacDirectory(dir);
    assert.equal(live.verdict, 'BLOCKED');
    assert.equal(live.summary.blocked, 2);
    assert.equal(live.domains.terraform.verdict, 'BLOCKED');
    assert.equal(live.domains.kubernetes.verdict, 'ADVISORY');
    assert.equal(live.domains.sqlRls.verdict, 'ADVISORY');
    const rules = new Set(live.findings.map((f) => f.rule));
    assert.ok(rules.has('tf-open-security-group'));
    assert.ok(rules.has('terraform:gcp-storage-public-iam'));
    assert.ok(rules.has('terraform:azure-nsg-open-admin'));
    assert.ok(rules.has('terraform:alicloud-oss-public-acl'));
    assert.ok(rules.has('terraform:aws-neptune-unencrypted'));
    assert.ok(rules.has('iac-k8s-privileged-container'));
    assert.ok(rules.has('sql-rls-permissive-policy'));
    assert.ok(rules.has('sql-public-or-anon-grant-all'));

    // Proven in ledger: BLOCKED across all 3 domains
    const blocked = auditIacDirectory(dir, { ledger: PROVEN_IAC_LEDGER });
    assert.equal(blocked.verdict, 'BLOCKED');
    assert.equal(blocked.domains.terraform.verdict, 'BLOCKED');
    assert.equal(blocked.domains.kubernetes.verdict, 'BLOCKED');
    assert.equal(blocked.domains.sqlRls.verdict, 'BLOCKED');
    assert.ok(blocked.summary.blocked >= 8);
  });

  it('supports ADVISORY verdict, honesty on empty/missing dirs, symlink refusal, and DSSE tamper rejection', (t) => {
    const emptyDir = makeTempDir('gt-iac-empty-');
    const advDir = makeTempDir('gt-iac-adv-');
    const rootDir = makeTempDir('gt-iac-sym-');
    const outsideDir = makeTempDir('gt-iac-out-');
    t.after(() => { removeTempDir(emptyDir); removeTempDir(advDir); removeTempDir(rootDir); removeTempDir(outsideDir); });

    fs.writeFileSync(path.join(emptyDir, 'README.md'), '# empty\n', 'utf8');
    fs.writeFileSync(path.join(emptyDir, 'codecov.yml'), 'coverage:\n  status: true\n', 'utf8');
    const emptyRes = auditIacDirectory(emptyDir);
    assert.equal(emptyRes.verdict, 'NOT CHECKED');
    assert.equal(emptyRes.summary.filesScanned, 0);
    assert.ok(typeof emptyRes.reason === 'string' && emptyRes.reason.length > 0);
    assert.equal(auditIacDirectory(path.join(emptyDir, 'missing')).verdict, 'NOT CHECKED');

    writeFiles(advDir, { 'k8s/adv.yaml': ADVISORY_K8S });
    const advRes = auditIacDirectory(advDir);
    assert.equal(advRes.verdict, 'ADVISORY');
    assert.equal(advRes.summary.advisory, 1);

    const outsideTf = path.join(outsideDir, 'escape.tf');
    fs.writeFileSync(outsideTf, VULN_TF, 'utf8');
    writeFiles(rootDir, { 'main.tf': HARDENED_TF, 'node_modules/ignored.tf': VULN_TF });
    fs.symlinkSync(outsideTf, path.join(rootDir, 'linked.tf'));

    const kp = generateAttestationKeypair();
    const res = auditIacDirectory(rootDir, { privateKeyPem: kp.privateKeyPem });
    assert.equal(res.verdict, 'PASSED');
    assert.equal(res.summary.filesScanned, 1);
    assert.ok(res.notChecked.some((n) => n.file === 'linked.tf' && /symlink/i.test(n.reason)));

    const tampered = { ...res.dsse, payload: Buffer.from('{"tampered":true}').toString('base64') };
    assert.equal(verifyIacPolicyDsse(tampered, kp.publicKeyPem).verified, false);
    assert.equal(verifyIacPolicyDsse(res.dsse, generateAttestationKeypair().publicKeyPem).verified, false);
  });

  it('CLI gatetest-iac-audit runs end-to-end with exit codes 0, 1, 2, DSSE verify, and O_NOFOLLOW', (t) => {
    const work = makeTempDir('gt-iac-cli-');
    t.after(() => removeTempDir(work));
    const passDir = path.join(work, 'pass');
    const failDir = path.join(work, 'fail');
    const emptyDir = path.join(work, 'empty');
    fs.mkdirSync(emptyDir, { recursive: true });
    writeFiles(passDir, { 'a.tf': HARDENED_TF, 'b.yaml': HARDENED_K8S, 'c.sql': HARDENED_SQL });
    writeFiles(failDir, { 'bad.tf': VULN_TF, 'bad.yaml': VULN_K8S, 'bad.sql': VULN_SQL });

    const kp = generateAttestationKeypair();
    const privPath = path.join(work, 'priv.pem');
    const pubPath = path.join(work, 'pub.pem');
    const outPath = path.join(work, 'report.json');
    fs.writeFileSync(privPath, kp.privateKeyPem, 'utf8');
    fs.writeFileSync(pubPath, kp.publicKeyPem, 'utf8');

    const okRun = spawnSync(process.execPath, [CLI_PATH, '--dir', passDir, '--sign-key', privPath, '--out', outPath, '--json'], { encoding: 'utf8' });
    assert.equal(okRun.status, 0, okRun.stderr);
    assert.equal(JSON.parse(okRun.stdout).verdict, 'PASSED');

    const verRun = spawnSync(process.execPath, [CLI_PATH, '--verify', outPath, '--pubkey', pubPath, '--json'], { encoding: 'utf8' });
    assert.equal(verRun.status, 0, verRun.stderr);
    assert.equal(JSON.parse(verRun.stdout).verified, true);

    const badDssePath = path.join(work, 'tampered.json');
    const saved = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    saved.dsse.payload = Buffer.from('{"tampered":true}').toString('base64');
    fs.writeFileSync(badDssePath, JSON.stringify(saved), 'utf8');
    assert.equal(spawnSync(process.execPath, [CLI_PATH, '--verify', badDssePath, '--pubkey', pubPath], { encoding: 'utf8' }).status, 1);

    const advRun = spawnSync(process.execPath, [CLI_PATH, '--dir', failDir, '--json'], { encoding: 'utf8' });
    assert.equal(advRun.status, 0, advRun.stderr);
    const advOut = JSON.parse(advRun.stdout);
    assert.equal(advOut.verdict, 'ADVISORY');
    assert.equal(advOut.summary.blocked, 0);
    assert.ok(advOut.summary.advisory >= 4);
    assert.equal(spawnSync(process.execPath, [CLI_PATH, '--dir', emptyDir], { encoding: 'utf8' }).status, 2);

    const symOut = path.join(work, 'sym-out.json');
    fs.symlinkSync(outPath, symOut);
    assert.equal(spawnSync(process.execPath, [CLI_PATH, '--dir', passDir, '--out', symOut], { encoding: 'utf8' }).status, 2);
  });
});
