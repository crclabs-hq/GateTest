'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runSovereignGate } = require('../src/core/sovereign-gate');
const { SARIF_SCHEMA, SARIF_VERSION } = require('../src/core/sovereign-sarif');
const { validateSarif210 } = require('../src/core/sarif-validator');
const { generateAttestationKeypair, verifyMergeAttestation } = require('../src/core/merge-attestation');
const { createTrustBundle, verifyWithTrustBundle } = require('../src/core/trust-bundle');

function withTmp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-sov-poly-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function plantFiles(root, files) {
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, 'utf8');
  }
}

const POLYGLOT_CONTROLS = {
  go: {
    prover: 'go-ast-prover',
    vulnFile: 'cmd/server.go',
    safeFile: 'cmd/safe-server.go',
    vuln: [
      'package main',
      'import ("database/sql"; "net/http")',
      'func handler(w http.ResponseWriter, r *http.Request, db *sql.DB) {',
      '  id := r.URL.Query().Get("id")',
      '  db.Query("SELECT * FROM users WHERE id = " + id)',
      '}',
      '',
    ].join('\n'),
    safe: [
      'package main',
      'import ("database/sql"; "net/http")',
      'func safeHandler(w http.ResponseWriter, r *http.Request, db *sql.DB) {',
      '  id := r.URL.Query().Get("id")',
      '  db.Query("SELECT * FROM users WHERE id = $1", id)',
      '}',
      '',
    ].join('\n'),
  },
  rust: {
    prover: 'rust-ast-prover',
    vulnFile: 'src/exec.rs',
    safeFile: 'src/safe-exec.rs',
    vuln: [
      'use std::process::Command;',
      'pub fn run_shell(user_arg: &str) {',
      '    let _ = Command::new("sh").arg("-c").arg(user_arg).output();',
      '}',
      '',
    ].join('\n'),
    safe: [
      'use std::process::Command;',
      'pub fn run_fixed() {',
      '    let _ = Command::new("/usr/bin/env").arg("--version").output();',
      '}',
      '',
    ].join('\n'),
  },
  java: {
    prover: 'java-ast-prover',
    vulnFile: 'src/UserRepo.java',
    safeFile: 'src/SafeUserRepo.java',
    vuln: [
      'import java.sql.*;',
      'class UserRepo {',
      '  void find(HttpServletRequest req, Statement stmt) throws Exception {',
      '    String id = req.getParameter("id");',
      '    stmt.executeQuery("SELECT * FROM users WHERE id = " + id);',
      '  }',
      '}',
      '',
    ].join('\n'),
    safe: [
      'import java.sql.*;',
      'class SafeUserRepo {',
      '  void find(Connection conn, String id) throws Exception {',
      '    PreparedStatement ps = conn.prepareStatement("SELECT * FROM users WHERE id = ?");',
      '    ps.setString(1, id);',
      '    ps.executeQuery();',
      '  }',
      '}',
      '',
    ].join('\n'),
  },
  csharp: {
    prover: 'csharp-ast-prover',
    vulnFile: 'Controllers/UserRepo.cs',
    safeFile: 'Controllers/SafeUserRepo.cs',
    vuln: [
      'using System.Data.SqlClient;',
      'class UserRepo {',
      '  void Find(HttpRequest req, SqlConnection conn) {',
      '    var id = req.Query["id"];',
      '    new SqlCommand("SELECT * FROM users WHERE id = " + id, conn).ExecuteReader();',
      '  }',
      '}',
      '',
    ].join('\n'),
    safe: [
      'using System.Data.SqlClient;',
      'class SafeUserRepo {',
      '  void Find(string id, SqlConnection conn) {',
      '    var cmd = new SqlCommand("SELECT * FROM users WHERE id = @id", conn);',
      '    cmd.Parameters.AddWithValue("@id", id);',
      '    cmd.ExecuteReader();',
      '  }',
      '}',
      '',
    ].join('\n'),
  },
  terraform: {
    prover: 'terraform-iac-prover',
    vulnFile: 'infra/sg.tf',
    safeFile: 'infra/safe-sg.tf',
    vuln: [
      'resource "aws_security_group" "open_ssh" {',
      '  ingress {',
      '    from_port   = 22',
      '    to_port     = 22',
      '    protocol    = "tcp"',
      '    cidr_blocks = ["0.0.0.0/0"]',
      '  }',
      '}',
      '',
    ].join('\n'),
    safe: [
      'resource "aws_security_group" "internal_ssh" {',
      '  ingress {',
      '    from_port   = 22',
      '    to_port     = 22',
      '    protocol    = "tcp"',
      '    cidr_blocks = ["10.0.0.0/8"]',
      '  }',
      '}',
      '',
    ].join('\n'),
  },
  dockerfile: {
    prover: 'k8s-iac-prover',
    vulnFile: 'Dockerfile',
    safeFile: 'docker/safe.dockerfile',
    vuln: [
      'FROM ubuntu:latest',
      'RUN curl -fsSL https://example.invalid/install.sh | sh',
      '',
    ].join('\n'),
    safe: [
      'FROM node:22.12.0-alpine@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      'WORKDIR /app',
      'USER 10001',
      'CMD ["node", "server.js"]',
      '',
    ].join('\n'),
  },
  k8s: {
    prover: 'k8s-iac-prover',
    vulnFile: 'deploy/pod.yaml',
    safeFile: 'deploy/safe-pod.yaml',
    vuln: [
      'apiVersion: v1',
      'kind: Pod',
      'metadata:',
      '  name: insecure-pod',
      'spec:',
      '  containers:',
      '  - name: web',
      '    image: nginx:1.27',
      '    securityContext:',
      '      privileged: true',
      '',
    ].join('\n'),
    safe: [
      'apiVersion: v1',
      'kind: Pod',
      'metadata:',
      '  name: secure-pod',
      'spec:',
      '  securityContext:',
      '    runAsNonRoot: true',
      '    runAsUser: 10001',
      '  containers:',
      '  - name: web',
      '    image: nginx:1.27',
      '    securityContext:',
      '      privileged: false',
      '      runAsNonRoot: true',
      '      allowPrivilegeEscalation: false',
      '',
    ].join('\n'),
  },
};

const PLAIN_YAML = 'service:\n  name: billing-worker\n  retries: 3\n';

function buildSafeFiles() {
  const files = { 'config/settings.yaml': PLAIN_YAML };
  for (const ctrl of Object.values(POLYGLOT_CONTROLS)) files[ctrl.safeFile] = ctrl.safe;
  return files;
}

function buildMixedFiles() {
  const files = buildSafeFiles();
  for (const ctrl of Object.values(POLYGLOT_CONTROLS)) files[ctrl.vulnFile] = ctrl.vuln;
  files['vendor/ignored.go'] = POLYGLOT_CONTROLS.go.vuln;
  files['node_modules/ignored/sg.tf'] = POLYGLOT_CONTROLS.terraform.vuln;
  return files;
}

describe('sovereign-gate 10-language + IaC polyglot wiring', () => {
  it('scans all 7 polyglot languages/IaC with four-state honesty, SARIF 2.1.0, and Ed25519 DSSE attestation', () => withTmp((tmp) => {
    const repoDir = path.join(tmp, 'polyglot-mixed');
    plantFiles(repoDir, buildMixedFiles());

    // 1. Default policy: unproven polyglot rules report as advisory (never fake BLOCKED).
    const advisoryReport = runSovereignGate({ dir: repoDir });
    assert.equal(advisoryReport.summary.filesScanned, 15);
    assert.ok(advisoryReport.findings.length >= 7, 'expected findings across all 7 polyglot languages/IaC');
    const foundFiles = new Set(advisoryReport.findings.map((f) => f.file));
    for (const [lang, ctrl] of Object.entries(POLYGLOT_CONTROLS)) {
      assert.ok(foundFiles.has(ctrl.vulnFile), `missing finding for ${lang} (${ctrl.vulnFile})`);
      assert.ok(
        advisoryReport.findings.some((f) => f.file === ctrl.vulnFile && f.prover === ctrl.prover),
        `expected prover ${ctrl.prover} for ${lang}`,
      );
    }
    for (const f of advisoryReport.findings) {
      assert.doesNotMatch(f.file, /safe-|Safe|settings\.yaml|vendor\/|node_modules\//, `unexpected FP on ${f.file}`);
      assert.equal(f.decision.basis, 'unproven-downgraded');
      assert.notEqual(f.decision.effect, 'block');
    }
    assert.equal(advisoryReport.verdict, 'ADVISORY');
    assert.equal(advisoryReport.summary.blockingCount, 0);
    assert.equal(advisoryReport.summary.advisoryCount, advisoryReport.findings.length);

    // 2. Proven calibration records promote findings to BLOCKED with SARIF 2.1.0 + Ed25519 DSSE attestation.
    const ruleIds = [...new Set(advisoryReport.findings.map((f) => f.ruleId))];
    // Phase 1: only measured ledger standing blocks (calibration never does).
    const ledger = { rules: ruleIds.map((ruleId) => ({ ruleId, tp: 200, fp: 0, controlPairs: 1 })) };
    const kp = generateAttestationKeypair();
    const bundle = createTrustBundle(kp, { label: 'polyglot-ci' });
    const sarifOut = path.join(tmp, 'out', 'polyglot.sarif.json');
    const attestOut = path.join(tmp, 'out', 'polyglot.dsse.json');
    const commitSha = '3333333333333333333333333333333333333333';

    const blockedReport = runSovereignGate({
      dir: repoDir, ledger,
      keyPem: kp.privateKeyPem, repo: 'acme/polyglot-10lang', commitSha, branch: 'feat/polyglot',
      sarifOut, attestOut,
    });
    assert.equal(blockedReport.verdict, 'BLOCKED');
    assert.equal(blockedReport.exitCode, 1);
    assert.equal(blockedReport.blockingFindings.length, advisoryReport.findings.length);
    for (const f of blockedReport.blockingFindings) {
      assert.equal(f.decision.effect, 'block');
      assert.equal(f.decision.basis, 'ledger-proven');
      assert.equal(f.standing, 'blocking');
      assert.equal(f.severity, 'error');
    }

    const sarif = JSON.parse(fs.readFileSync(sarifOut, 'utf8'));
    assert.equal(sarif.$schema, SARIF_SCHEMA);
    assert.equal(sarif.version, SARIF_VERSION);
    const sarifValid = validateSarif210(sarif);
    assert.equal(sarifValid.ok, true, sarifValid.errors.join('; '));
    assert.equal(sarif.runs[0].results.length, blockedReport.blockingFindings.length);
    for (const r of sarif.runs[0].results) assert.equal(r.level, 'error');

    const receipt = JSON.parse(fs.readFileSync(attestOut, 'utf8'));
    const v1 = verifyMergeAttestation(receipt, kp.publicKeyPem, {
      repo: 'acme/polyglot-10lang', commitSha, requireVerdict: 'BLOCKED',
    });
    assert.equal(v1.ok, true, v1.reason);
    const v2 = verifyWithTrustBundle(receipt, bundle, {
      repo: 'acme/polyglot-10lang', commitSha, requireVerdict: 'BLOCKED',
    });
    assert.equal(v2.ok, true, v2.reason);

    // 3. Without ledger standing (calibration alone, opted in or not) nothing blocks.
    const calibration = { rules: ruleIds.map((ruleId) => ({ ruleId, tp: 80, fp: 0, n: 80, controlPair: true, wilsonLowerBound: 0.9542 })) };
    const downgraded = runSovereignGate({ dir: repoDir, calibration, allowVerifiedProvers: true });
    assert.equal(downgraded.verdict, 'ADVISORY');
    assert.equal(downgraded.summary.blockingCount, 0);
    assert.equal(downgraded.advisoryFindings.length, advisoryReport.findings.length);
  }));

  it('passes cleanly (exit 0) with 0 findings on safe polyglot controls, plain YAML, and excluded vendor/', () => withTmp((tmp) => {
    const repoDir = path.join(tmp, 'polyglot-clean');
    const files = buildSafeFiles();
    files['vendor/ignored.go'] = POLYGLOT_CONTROLS.go.vuln;
    plantFiles(repoDir, files);

    const kp = generateAttestationKeypair();
    const sarifOut = path.join(tmp, 'clean.sarif.json');
    const attestOut = path.join(tmp, 'clean.dsse.json');
    const commitSha = '4444444444444444444444444444444444444444';

    const report = runSovereignGate({
      dir: repoDir, keyPem: kp.privateKeyPem, repo: 'acme/polyglot-clean',
      commitSha, branch: 'main', sarifOut, attestOut,
    });
    assert.equal(report.verdict, 'PASSED');
    assert.equal(report.exitCode, 0);
    assert.equal(report.summary.filesScanned, 8);
    assert.equal(report.findings.length, 0);
    assert.equal(report.notChecked.length, 0);

    const sarif = JSON.parse(fs.readFileSync(sarifOut, 'utf8'));
    assert.equal(validateSarif210(sarif).ok, true);
    assert.deepEqual(sarif.runs[0].results, []);

    const receipt = JSON.parse(fs.readFileSync(attestOut, 'utf8'));
    const verified = verifyMergeAttestation(receipt, kp.publicKeyPem, {
      repo: 'acme/polyglot-clean', commitSha, requireVerdict: 'PASSED',
    });
    assert.equal(verified.ok, true, verified.reason);
  }));

  it('preserves existing CI workflow and non-migration SQL classification without polyglot interference', () => withTmp((tmp) => {
    const repoDir = path.join(tmp, 'ci-and-sql');
    plantFiles(repoDir, {
      'cmd/safe-server.go': POLYGLOT_CONTROLS.go.safe,
      'queries/adhoc.sql': 'DROP TABLE temp_scratch;\n',
      '.github/workflows/ci.yml': 'name: CI\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n',
      '.gitlab-ci.yml': 'test:\n  script:\n    - echo ok\n',
    });

    const report = runSovereignGate({ dir: repoDir });
    assert.equal(report.verdict, 'PASSED');
    assert.equal(report.summary.filesScanned, 3);
    assert.equal(report.findings.length, 0);
  }));
});
