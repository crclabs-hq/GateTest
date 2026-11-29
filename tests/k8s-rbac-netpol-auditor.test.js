'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { auditK8sRbacNetpol, formatMarkdown, formatSarif, verifyDsse } = require('../src/core/k8s-rbac-netpol-auditor');

const BIN = path.join(__dirname, '..', 'bin', 'gatetest-k8s-rbac.js');

function withTempFixture(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-k8s-rbac-'));
  try {
    for (const [rel, body] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, body, 'utf8');
    }
    return fn(dir);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

const VULN_YAML = [
  'apiVersion: v1', 'kind: Namespace', 'metadata: { name: payments }', '---',
  'apiVersion: rbac.authorization.k8s.io/v1', 'kind: ClusterRole', 'metadata: { name: overly-broad }',
  'rules:', '  - apiGroups: ["*"]', '    resources: ["secrets", "pods/exec"]', '    verbs: ["get", "escalate", "*"]', '---',
  'apiVersion: rbac.authorization.k8s.io/v1', 'kind: ClusterRoleBinding', 'metadata: { name: wide-admin }',
  'roleRef: { apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: cluster-admin }',
  'subjects: [{ kind: Group, name: system:authenticated }]', '---',
  'apiVersion: rbac.authorization.k8s.io/v1', 'kind: RoleBinding', 'metadata: { name: wildcard-sa, namespace: payments }',
  'roleRef: { apiGroup: rbac.authorization.k8s.io, kind: ClusterRole, name: overly-broad }',
  'subjects: [{ kind: ServiceAccount, name: default, namespace: payments }]', '---',
  'apiVersion: v1', 'kind: ServiceAccount', 'metadata: { name: default, namespace: payments }', '---',
  'apiVersion: apps/v1', 'kind: Deployment', 'metadata: { name: api, namespace: payments }',
  'spec: { template: { spec: { containers: [{ name: app, image: "example/api:1.2.3" }] } } }',
].join('\n');

const HARDENED_YAML = [
  'apiVersion: v1', 'kind: Namespace',
  'metadata: { name: payments, labels: { pod-security.kubernetes.io/enforce: restricted } }', '---',
  'apiVersion: networking.k8s.io/v1', 'kind: NetworkPolicy', 'metadata: { name: deny-all, namespace: payments }',
  'spec: { podSelector: {}, policyTypes: [Ingress, Egress] }', '---',
  'apiVersion: rbac.authorization.k8s.io/v1', 'kind: Role', 'metadata: { name: cm-read, namespace: payments }',
  'rules: [{ apiGroups: [""], resources: ["configmaps"], verbs: ["get"] }]', '---',
  'apiVersion: rbac.authorization.k8s.io/v1', 'kind: RoleBinding', 'metadata: { name: api-cm, namespace: payments }',
  'roleRef: { apiGroup: rbac.authorization.k8s.io, kind: Role, name: cm-read }',
  'subjects: [{ kind: ServiceAccount, name: api-sa, namespace: payments }]', '---',
  'apiVersion: v1', 'kind: ServiceAccount', 'metadata: { name: default, namespace: payments }',
  'automountServiceAccountToken: false', '---',
  'apiVersion: apps/v1', 'kind: Deployment', 'metadata: { name: api, namespace: payments }',
  'spec: { template: { spec: { serviceAccountName: api-sa, automountServiceAccountToken: false, containers: [{ name: app, image: "example/api:1.2.3" }] } } }',
].join('\n');

describe('k8s-rbac-netpol-auditor', () => {
  it('control pair: vulnerable triggers all 8 rules + BLOCKED; hardened returns PASSED with 0 findings', () => {
    withTempFixture({ 'k8s/vuln.yaml': VULN_YAML }, (dir) => {
      const report = auditK8sRbacNetpol(dir);
      assert.equal(report.status, 'BLOCKED');
      const rules = new Set(report.findings.map((f) => f.rule));
      for (const expected of [
        'kubernetes:rbac-wildcard-privilege', 'kubernetes:rbac-escalation-verbs',
        'kubernetes:rbac-secrets-read', 'kubernetes:rbac-pods-exec',
        'kubernetes:rbac-cluster-admin-binding', 'kubernetes:netpol-missing-default-deny',
        'kubernetes:psa-namespace-unrestricted', 'kubernetes:sa-automount-token',
      ]) assert.ok(rules.has(expected), `missing ${expected}`);
      assert.equal(report.graphSummary.escalationPaths.length, 2);
      assert.ok(formatMarkdown(report).includes('BLOCKED'));
      assert.equal(formatSarif(report).runs[0].results.length, report.findings.length);
    });
    withTempFixture({ 'k8s/hardened.yaml': HARDENED_YAML }, (dir) => {
      const report = auditK8sRbacNetpol(dir);
      assert.equal(report.status, 'PASSED');
      assert.deepEqual(report.findings, []);
      assert.equal(report.graphSummary.escalationPaths.length, 0);
    });
  });

  it('four-state honesty: empty directory and non-k8s YAML return NOT CHECKED', () => {
    withTempFixture({}, (dir) => assert.equal(auditK8sRbacNetpol(dir).status, 'NOT CHECKED'));
    withTempFixture({ 'plain.yaml': 'foo: bar\n' }, (dir) => assert.equal(auditK8sRbacNetpol(dir).status, 'NOT CHECKED'));
  });

  it('CLI smoke test: json, md, sarif, --strict, and Ed25519 DSSE signature verification', () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const advisoryYaml = 'apiVersion: v1\nkind: Namespace\nmetadata:\n  name: dev\n';
    withTempFixture({ 'manifest.yaml': HARDENED_YAML, 'advisory.yaml': advisoryYaml, 'key.pem': privateKey }, (dir) => {
      const outPath = path.join(dir, 'out.json');
      const parsed = JSON.parse(execFileSync(process.execPath, [BIN, '--target', path.join(dir, 'manifest.yaml'), '--format', 'json', '--sign-key', path.join(dir, 'key.pem'), '--out', outPath], { encoding: 'utf8' }));
      assert.equal(parsed.status, 'PASSED');
      assert.ok(fs.existsSync(outPath));
      assert.equal(verifyDsse(parsed.dsse, publicKey).verified, true);
      assert.equal(verifyDsse({ ...parsed.dsse, payload: Buffer.from('{"tampered":true}').toString('base64') }, publicKey).verified, false);
      assert.ok(execFileSync(process.execPath, [BIN, '--target', path.join(dir, 'manifest.yaml'), '--format', 'md'], { encoding: 'utf8' }).includes('# Kubernetes RBAC'));
      assert.equal(JSON.parse(execFileSync(process.execPath, [BIN, '--target', path.join(dir, 'manifest.yaml'), '--format', 'sarif'], { encoding: 'utf8' })).version, '2.1.0');
      assert.equal(spawnSync(process.execPath, [BIN, '--target', path.join(dir, 'advisory.yaml')], { encoding: 'utf8' }).status, 0);
      assert.equal(spawnSync(process.execPath, [BIN, '--target', path.join(dir, 'advisory.yaml'), '--strict'], { encoding: 'utf8' }).status, 1);
    });
  });
});
