'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  HELM_KUSTOMIZE_PREDICATE_TYPE, auditHelmKustomize, toSarif, renderMarkdown,
  signHelmKustomizeReport, verifyHelmKustomizeEnvelope,
} = require('../src/core/helm-kustomize-auditor');
const { validateSarif210 } = require('../src/core/sarif-validator');

const BIN = path.join(__dirname, '..', 'bin', 'gatetest-helm-audit.js');
const tmpDirs = [];
const mkTmp = (files = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-helm-audit-'));
  tmpDirs.push(dir);
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body, 'utf8');
  }
  return dir;
};
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const HARDENED_CHART = 'apiVersion: v2\nname: sovereign-app\nversion: 1.0.0\n';
const HARDENED_VALUES = [
  'image:', '  repository: registry.example.com/sovereign/api', '  tag: v1.4.2',
  '  digest: sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  'securityContext:', '  runAsNonRoot: true', '  runAsUser: 10001', '  privileged: false', '  allowPrivilegeEscalation: false',
  'networkPolicy:', '  enabled: true',
].join('\n');
const PINNED_KUSTOMIZE = [
  'apiVersion: kustomize.config.k8s.io/v1beta1', 'kind: Kustomization',
  'resources:', '  - ../../base', '  - https://github.com/org/platform//k8s/base?ref=0123456789abcdef0123456789abcdef01234567',
  'secretGenerator:', '  - name: app-env', '    literals:', '      - DB_PASS=changeme',
].join('\n');

const runCli = (args) => {
  try { return { status: 0, stdout: execFileSync(process.execPath, [BIN, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), stderr: '' }; }
  catch (err) { return { status: err.status ?? 1, stdout: String(err.stdout || ''), stderr: String(err.stderr || '') }; }
};

describe('helm-kustomize-auditor control pairs, SARIF, DSSE, and CLI', () => {
  it('hardened Helm chart + values + pinned Kustomize overlay returns PASSED with deterministic digest', () => {
    const dir = mkTmp({ 'Chart.yaml': HARDENED_CHART, 'values.yaml': HARDENED_VALUES, 'overlays/prod/kustomization.yaml': PINNED_KUSTOMIZE });
    const a = auditHelmKustomize({ dir });
    const b = auditHelmKustomize({ dir });
    assert.equal(a.verdict, 'PASSED');
    assert.equal(a.ok, true);
    assert.equal(a.summary.filesScanned, 3);
    assert.equal(a.findings.length, 0);
    assert.equal(a.digestSha256, b.digestSha256);
    assert.match(renderMarkdown(a), /PASSED/);
  });

  it('flags privileged/root defaults, floating tags, unpinned remote bases, and inline secret literals as BLOCKED', () => {
    const dir = mkTmp({
      'values-prod.yaml': 'image:\n  repository: registry.example.com/app\n  tag: latest\nhostNetwork: true\nsecurityContext:\n  privileged: true\n  runAsNonRoot: false\n  runAsUser: 0\n',
      'kustomization.yaml': 'resources:\n  - https://github.com/org/platform//k8s/base?ref=main\nsecretGenerator:\n  - name: db-creds\n    literals:\n      - DB_PASSWORD=prod-cluster-pass-9182\n',
    });
    const r = auditHelmKustomize({ dir });
    assert.equal(r.verdict, 'BLOCKED');
    const ids = new Set(r.findings.map((f) => f.ruleId));
    assert.ok(ids.has('kubernetes:helm-privileged-or-root-default'));
    assert.ok(ids.has('kubernetes:helm-floating-image-tag'));
    assert.ok(ids.has('kubernetes:kustomize-unpinned-remote-base'));
    assert.ok(ids.has('kubernetes:kustomize-inline-secret-literal'));
    assert.ok(!JSON.stringify(r.findings).includes('prod-cluster-pass-9182'));
    const sarif = toSarif(r);
    assert.deepEqual(validateSarif210(sarif), { ok: true, errors: [] });
    assert.equal(sarif.runs[0].results.length, r.findings.length);
  });

  it('flags networkPolicy.enabled: false and missing securityContext as ADVISORY, and empty dir or symlink as NOT CHECKED', () => {
    const adv = auditHelmKustomize({ dir: mkTmp({ 'values.yaml': 'replicaCount: 2\nnetworkPolicy:\n  enabled: false\n' }) });
    assert.equal(adv.verdict, 'ADVISORY');
    assert.ok(adv.findings.every((f) => f.ruleId === 'kubernetes:helm-missing-network-policy-default'));
    assert.equal(auditHelmKustomize({ dir: mkTmp({}) }).verdict, 'NOT CHECKED');
    const symDir = mkTmp({ 'real-values.yaml': HARDENED_VALUES });
    fs.symlinkSync(path.join(symDir, 'real-values.yaml'), path.join(symDir, 'values.yaml'));
    const symReport = auditHelmKustomize({ dir: symDir });
    assert.equal(symReport.verdict, 'NOT CHECKED');
    assert.equal(symReport.notChecked[0].reason, 'symlink-refused');
  });

  it('signs and verifies Ed25519 DSSE v1 envelope offline, rejects tampering, and enforces CLI exit codes 0/1/2', () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const okDir = mkTmp({ 'Chart.yaml': HARDENED_CHART, 'values.yaml': HARDENED_VALUES });
    const badDir = mkTmp({ 'values.yaml': 'image:\n  tag: nightly\nsecurityContext:\n  runAsNonRoot: true\n' });
    const work = mkTmp({ 'priv.pem': privateKey, 'pub.pem': publicKey });
    const outPath = path.join(work, 'report.json');
    const sarifPath = path.join(work, 'report.sarif');

    assert.equal(runCli(['--dir', okDir, '--sign-key', path.join(work, 'priv.pem'), '--out', outPath, '--sarif', sarifPath, '--json']).status, 0);
    const saved = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    assert.equal(saved.predicateType, HELM_KUSTOMIZE_PREDICATE_TYPE);
    assert.deepEqual(validateSarif210(JSON.parse(fs.readFileSync(sarifPath, 'utf8'))), { ok: true, errors: [] });
    assert.equal(verifyHelmKustomizeEnvelope(saved.dsse, publicKey).ok, true);
    assert.equal(runCli(['--verify', outPath, '--pubkey', path.join(work, 'pub.pem'), '--json']).status, 0);

    const tampered = signHelmKustomizeReport(saved, privateKey);
    tampered.payload = Buffer.from(Buffer.from(tampered.payload, 'base64').toString('utf8').replace('PASSED', 'ADVISORY')).toString('base64');
    assert.equal(verifyHelmKustomizeEnvelope(tampered, publicKey).ok, false);
    const tamperedPath = path.join(work, 'tampered.json');
    fs.writeFileSync(tamperedPath, JSON.stringify(tampered), 'utf8');
    assert.equal(runCli(['--verify', tamperedPath, '--pubkey', path.join(work, 'pub.pem')]).status, 1);
    assert.equal(runCli(['--file', path.join(okDir, 'values.yaml'), '--json']).status, 0);
    assert.equal(runCli(['--dir', badDir]).status, 1);
    assert.equal(runCli(['--dir', mkTmp({})]).status, 2);
    assert.equal(runCli(['--unknown-flag']).status, 2);
  });
});
