'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  SUPPORTED_LANGUAGES,
  detectPolyglotLanguage,
  analyzePolyglotSource,
  scanPolyglotDirectory,
} = require('../src/core/sovereign-polyglot-dispatch');

const tempDirs = [];
function makeTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function plantFiles(root, files) {
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, 'utf8');
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function assertCanonicalFindingShape(finding, expectedLang, expectedProver, expectedFile) {
  assert.equal(typeof finding.ruleId, 'string');
  assert.ok(finding.ruleId.length > 0, 'ruleId must be non-empty');
  assert.equal(finding.prover, expectedProver);
  assert.equal(finding.language, expectedLang);
  assert.equal(finding.file, expectedFile);
  assert.ok(Number.isInteger(finding.line) && finding.line >= 1, 'line must be >= 1');
  assert.ok(['error', 'warning', 'info'].includes(finding.severity), `unexpected severity: ${finding.severity}`);
  assert.ok(['BLOCKED', 'ADVISORY'].includes(finding.standing), `unexpected standing: ${finding.standing}`);
  assert.equal(typeof finding.message, 'string');
  assert.ok(finding.message.length > 0, 'message must be non-empty');
  assert.equal(typeof finding.suggestion, 'string');
}

const CONTROL_PAIRS = [
  {
    name: '1. JavaScript/TypeScript (cfg-taint)',
    language: 'javascript',
    prover: 'cfg-taint',
    file: 'src/handler.js',
    positive: [
      'const { exec } = require("child_process");',
      'function handle(req, res) {',
      '  const cmd = req.query.cmd;',
      '  exec(cmd);',
      '}',
    ].join('\n'),
    negative: [
      'function handle(req, res) {',
      '  const id = parseInt(req.query.id, 10);',
      '  return db.query("SELECT * FROM users WHERE id = $1", [id]);',
      '}',
    ].join('\n'),
  },
  {
    name: '2. PHP/WordPress (ast-php)',
    language: 'php',
    prover: 'ast-php',
    file: 'plugin/query.php',
    positive: '<?php\n$id = $_GET["id"];\n$wpdb->query("SELECT * FROM wp_users WHERE id = " . $id);\n',
    negative: '<?php\n$id = absint($_GET["id"]);\n$wpdb->query($wpdb->prepare("SELECT * FROM wp_users WHERE id = %d", $id));\n',
  },
  {
    name: '3. Python (ast-python)',
    language: 'python',
    prover: 'ast-python',
    file: 'app/views.py',
    positive: [
      'import subprocess',
      'from flask import request',
      'def run_cmd():',
      '    cmd = request.args.get("cmd")',
      '    subprocess.run(cmd, shell=True)',
    ].join('\n'),
    negative: [
      'import subprocess',
      'def run_cmd():',
      '    subprocess.run(["ls", "-la"], shell=False)',
    ].join('\n'),
  },
  {
    name: '4. Go (go-ast-prover)',
    language: 'go',
    prover: 'go-ast-prover',
    file: 'cmd/server.go',
    positive: [
      'package main',
      'import ("database/sql"; "net/http")',
      'func handler(w http.ResponseWriter, r *http.Request, db *sql.DB) {',
      '  id := r.URL.Query().Get("id")',
      '  db.Query("SELECT * FROM users WHERE id = " + id)',
      '}',
    ].join('\n'),
    negative: [
      'package main',
      'import ("database/sql"; "net/http")',
      'func handler(w http.ResponseWriter, r *http.Request, db *sql.DB) {',
      '  id := r.URL.Query().Get("id")',
      '  db.Query("SELECT * FROM users WHERE id = $1", id)',
      '}',
    ].join('\n'),
  },
  {
    name: '5. Rust (rust-ast-prover)',
    language: 'rust',
    prover: 'rust-ast-prover',
    file: 'src/exec.rs',
    positive: [
      'use std::process::Command;',
      'pub fn run_shell(user_arg: &str) {',
      '    let _ = Command::new("sh").arg("-c").arg(user_arg).output();',
      '}',
    ].join('\n'),
    negative: [
      'use std::process::Command;',
      'pub fn run_fixed() {',
      '    let _ = Command::new("/usr/bin/env").arg("--version").output();',
      '}',
    ].join('\n'),
  },
  {
    name: '6. Java (java-ast-prover)',
    language: 'java',
    prover: 'java-ast-prover',
    file: 'src/UserRepo.java',
    positive: [
      'import java.sql.*;',
      'class UserRepo {',
      '  void find(HttpServletRequest req, Statement stmt) throws Exception {',
      '    String id = req.getParameter("id");',
      '    stmt.executeQuery("SELECT * FROM users WHERE id = " + id);',
      '  }',
      '}',
    ].join('\n'),
    negative: [
      'import java.sql.*;',
      'class UserRepo {',
      '  void find(Connection conn, String id) throws Exception {',
      '    PreparedStatement ps = conn.prepareStatement("SELECT * FROM users WHERE id = ?");',
      '    ps.setString(1, id);',
      '    ps.executeQuery();',
      '  }',
      '}',
    ].join('\n'),
  },
  {
    name: '7. C# (csharp-ast-prover)',
    language: 'csharp',
    prover: 'csharp-ast-prover',
    file: 'Controllers/UserRepo.cs',
    positive: [
      'using System.Data.SqlClient;',
      'class UserRepo {',
      '  void Find(HttpRequest req, SqlConnection conn) {',
      '    var id = req.Query["id"];',
      '    new SqlCommand("SELECT * FROM users WHERE id = " + id, conn).ExecuteReader();',
      '  }',
      '}',
    ].join('\n'),
    negative: [
      'using System.Data.SqlClient;',
      'class UserRepo {',
      '  void Find(string id, SqlConnection conn) {',
      '    var cmd = new SqlCommand("SELECT * FROM users WHERE id = @id", conn);',
      '    cmd.Parameters.AddWithValue("@id", id);',
      '    cmd.ExecuteReader();',
      '  }',
      '}',
    ].join('\n'),
  },
  {
    name: '8. Terraform HCL (terraform-iac-prover)',
    language: 'terraform',
    prover: 'terraform-iac-prover',
    file: 'infra/sg.tf',
    positive: [
      'resource "aws_security_group" "open_ssh" {',
      '  ingress {',
      '    from_port   = 22',
      '    to_port     = 22',
      '    protocol    = "tcp"',
      '    cidr_blocks = ["0.0.0.0/0"]',
      '  }',
      '}',
    ].join('\n'),
    negative: [
      'resource "aws_security_group" "internal_ssh" {',
      '  ingress {',
      '    from_port   = 22',
      '    to_port     = 22',
      '    protocol    = "tcp"',
      '    cidr_blocks = ["10.0.0.0/8"]',
      '  }',
      '}',
    ].join('\n'),
  },
  {
    name: '9a. Kubernetes YAML (k8s-iac-prover)',
    language: 'k8s',
    prover: 'k8s-iac-prover',
    file: 'deploy/pod.yaml',
    positive: [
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
    ].join('\n'),
    negative: [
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
    ].join('\n'),
  },
  {
    name: '9b. Dockerfile (k8s-iac-prover)',
    language: 'dockerfile',
    prover: 'k8s-iac-prover',
    file: 'Dockerfile.prod',
    positive: [
      'FROM ubuntu:latest',
      'RUN curl -fsSL https://example.com/install.sh | sh',
    ].join('\n'),
    negative: [
      'FROM node:22.12.0-alpine@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      'WORKDIR /app',
      'USER 10001',
      'CMD ["node", "server.js"]',
    ].join('\n'),
  },
  {
    name: '10. SQL/RLS Migrations (sql-migration-prover)',
    language: 'sql',
    prover: 'sql-migration-prover',
    file: 'migrations/001_users.sql',
    positive: 'ALTER TABLE public.users DISABLE ROW LEVEL SECURITY;\n',
    negative: [
      'CREATE TABLE public.accounts (id BIGINT PRIMARY KEY, tenant_id UUID NOT NULL);',
      'ALTER TABLE public.accounts ENABLE ROW LEVEL SECURITY;',
      'CREATE POLICY tenant_isolation ON public.accounts USING (tenant_id = current_setting(\'app.tenant_id\')::uuid);',
    ].join('\n'),
  },
];

describe('sovereign-polyglot-dispatch: language detection', () => {
  it('exports all canonical supported languages and detects extensions + Dockerfile + languageId', () => {
    assert.equal(SUPPORTED_LANGUAGES.length, 11);
    assert.equal(detectPolyglotLanguage('src/a.js'), 'javascript');
    assert.equal(detectPolyglotLanguage('src/a.tsx'), 'javascript');
    assert.equal(detectPolyglotLanguage('wp/plugin.php'), 'php');
    assert.equal(detectPolyglotLanguage('svc/app.py'), 'python');
    assert.equal(detectPolyglotLanguage('cmd/main.go'), 'go');
    assert.equal(detectPolyglotLanguage('src/lib.rs'), 'rust');
    assert.equal(detectPolyglotLanguage('src/Main.java'), 'java');
    assert.equal(detectPolyglotLanguage('src/App.cs'), 'csharp');
    assert.equal(detectPolyglotLanguage('infra/main.tf'), 'terraform');
    assert.equal(detectPolyglotLanguage('k8s/deploy.yaml'), 'k8s');
    assert.equal(detectPolyglotLanguage('Dockerfile'), 'dockerfile');
    assert.equal(detectPolyglotLanguage('docker/Dockerfile.release'), 'dockerfile');
    assert.equal(detectPolyglotLanguage('build/app.dockerfile'), 'dockerfile');
    assert.equal(detectPolyglotLanguage('db/001_init.sql'), 'sql');
    assert.equal(detectPolyglotLanguage('README.md'), null);
    assert.equal(detectPolyglotLanguage('snippet', 'rust'), 'rust');
    assert.equal(detectPolyglotLanguage('snippet', 'TypeScript'), 'javascript');
    assert.equal(detectPolyglotLanguage('snippet', 'kubernetes'), 'k8s');
  });
});

const LEDGER_GATED_PROVERS = new Set(['terraform-iac-prover', 'k8s-iac-prover']);

describe('sovereign-polyglot-dispatch: 10-language + IaC positive/negative control pairs', () => {
  for (const tc of CONTROL_PAIRS) {
    it(`${tc.name} — positive flags expected verdict and negative passes cleanly`, () => {
      const pos = analyzePolyglotSource(tc.positive, tc.file);
      const expectedDefault = LEDGER_GATED_PROVERS.has(tc.prover) ? 'ADVISORY' : 'BLOCKED';
      assert.equal(pos.verdict, expectedDefault, `${tc.name} positive should be ${expectedDefault}, got ${pos.verdict}`);
      assert.equal(pos.ok, false);
      assert.equal(pos.language, tc.language);
      assert.equal(pos.prover, tc.prover);
      assert.ok(pos.findings.length > 0, `${tc.name} positive must emit findings`);
      for (const f of pos.findings) {
        assertCanonicalFindingShape(f, tc.language, tc.prover, tc.file);
      }
      if (LEDGER_GATED_PROVERS.has(tc.prover)) {
        const ledger = { rules: [...new Set(pos.findings.map((f) => f.ruleId))].map((ruleId) => ({ ruleId, tp: 200, fp: 0, controlPairs: 1 })) };
        const proven = analyzePolyglotSource(tc.positive, tc.file, { ledger });
        assert.equal(proven.verdict, 'BLOCKED', `${tc.name} positive with proven ledger should be BLOCKED`);
      }

      const neg = analyzePolyglotSource(tc.negative, tc.file);
      assert.equal(neg.verdict, 'PASSED', `${tc.name} negative should PASSED, got ${neg.verdict}: ${JSON.stringify(neg.findings)}`);
      assert.equal(neg.ok, true);
      assert.equal(neg.findings.length, 0);
    });
  }

  it('honestly returns NOT CHECKED on unsupported files, non-string source, and unparseable JS', () => {
    const unsup = analyzePolyglotSource('# docs', 'README.md');
    assert.equal(unsup.verdict, 'NOT CHECKED');
    assert.equal(unsup.ok, false);

    const badSrc = analyzePolyglotSource(null, 'app.js');
    assert.equal(badSrc.verdict, 'NOT CHECKED');

    const badJs = analyzePolyglotSource('function ( {', 'broken.js');
    assert.equal(badJs.verdict, 'NOT CHECKED');
    assert.match(badJs.reason, /parse/i);
  });
});

describe('sovereign-polyglot-dispatch: scanPolyglotDirectory', () => {
  it('scans mixed multi-language repo, excludes node_modules, sorts deterministically, and tracks byLanguage', () => {
    const repo = makeTmp('gt-polyglot-mixed-');
    plantFiles(repo, {
      'src/app.js': CONTROL_PAIRS[0].positive,
      'wp/vuln.php': CONTROL_PAIRS[1].positive,
      'svc/safe.py': CONTROL_PAIRS[2].negative,
      'cmd/main.go': CONTROL_PAIRS[3].positive,
      'rust/lib.rs': CONTROL_PAIRS[4].negative,
      'infra/main.tf': CONTROL_PAIRS[7].positive,
      'deploy/pod.yaml': CONTROL_PAIRS[8].positive,
      'Dockerfile': CONTROL_PAIRS[9].negative,
      'migrations/001.sql': CONTROL_PAIRS[10].positive,
      'README.md': '# ignored unsupported file\n',
      'node_modules/evil/index.js': CONTROL_PAIRS[0].positive,
    });

    const res = scanPolyglotDirectory(repo);
    assert.equal(res.verdict, 'BLOCKED');
    assert.equal(res.ok, false);
    assert.equal(res.summary.filesScanned, 9);
    assert.ok(!res.scannedFiles.some((f) => f.includes('node_modules')), 'node_modules must be excluded');
    assert.equal(res.byLanguage.javascript.filesScanned, 1);
    assert.ok(res.byLanguage.javascript.blocking >= 1);
    assert.equal(res.byLanguage.python.filesScanned, 1);
    assert.equal(res.byLanguage.python.findings, 0);
    assert.equal(res.byLanguage.sql.filesScanned, 1);
    assert.ok(res.byLanguage.sql.blocking >= 1);
    assert.equal(res.byLanguage.dockerfile.filesScanned, 1);
    assert.equal(res.byLanguage.dockerfile.findings, 0);

    for (let i = 1; i < res.findings.length; i += 1) {
      const prev = res.findings[i - 1];
      const cur = res.findings[i];
      const cmp = prev.file < cur.file ? -1 : (prev.file > cur.file ? 1 : (prev.line - cur.line));
      assert.ok(cmp <= 0, `findings must be sorted deterministically (${prev.file}:${prev.line} vs ${cur.file}:${cur.line})`);
    }
  });

  it('passes cleanly when every supported file in a mixed multi-language repo is clean', () => {
    const repo = makeTmp('gt-polyglot-clean-');
    plantFiles(repo, {
      'src/app.js': CONTROL_PAIRS[0].negative,
      'svc/app.py': CONTROL_PAIRS[2].negative,
      'src/UserRepo.java': CONTROL_PAIRS[5].negative,
      'src/UserRepo.cs': CONTROL_PAIRS[6].negative,
      'migrations/001.sql': CONTROL_PAIRS[10].negative,
    });
    const res = scanPolyglotDirectory(repo);
    assert.equal(res.verdict, 'PASSED');
    assert.equal(res.ok, true);
    assert.equal(res.summary.filesScanned, 5);
    assert.equal(res.findings.length, 0);
  });

  it('refuses symlink escapes and intra-root symlinks via O_NOFOLLOW and records them in notChecked', () => {
    const outside = makeTmp('gt-polyglot-outside-');
    const repo = makeTmp('gt-polyglot-symlink-');
    const secretOutside = path.join(outside, 'escape.sql');
    fs.writeFileSync(secretOutside, CONTROL_PAIRS[10].positive, 'utf8');
    plantFiles(repo, {
      'safe.py': CONTROL_PAIRS[2].negative,
    });
    fs.symlinkSync(secretOutside, path.join(repo, 'escape-link.sql'));
    fs.symlinkSync(path.join(repo, 'safe.py'), path.join(repo, 'internal-link.py'));

    const res = scanPolyglotDirectory(repo);
    assert.equal(res.verdict, 'PASSED');
    assert.deepEqual(res.scannedFiles, ['safe.py']);
    assert.equal(res.findings.length, 0);
    const escapeEntry = res.notChecked.find((n) => n.file === 'escape-link.sql');
    assert.ok(escapeEntry, 'escaping symlink must be recorded in notChecked');
    assert.match(escapeEntry.reason, /escape/i);
    const localEntry = res.notChecked.find((n) => n.file === 'internal-link.py');
    assert.ok(localEntry, 'intra-root symlink must be refused and recorded in notChecked');
    assert.match(localEntry.reason, /symlink/i);
  });

  it('reports NOT CHECKED honestly on empty, unsupported-only, and invalid directories, and enforces caps', () => {
    const emptyDir = makeTmp('gt-polyglot-empty-');
    const emptyRes = scanPolyglotDirectory(emptyDir);
    assert.equal(emptyRes.verdict, 'NOT CHECKED');
    assert.equal(emptyRes.ok, false);
    assert.equal(emptyRes.summary.filesScanned, 0);

    const docsDir = makeTmp('gt-polyglot-docs-');
    plantFiles(docsDir, { 'README.md': '# hello\n', 'notes.txt': 'plain text\n' });
    const docsRes = scanPolyglotDirectory(docsDir);
    assert.equal(docsRes.verdict, 'NOT CHECKED');
    assert.equal(docsRes.summary.filesScanned, 0);

    const missingRes = scanPolyglotDirectory(path.join(emptyDir, 'does-not-exist'));
    assert.equal(missingRes.verdict, 'NOT CHECKED');

    const cappedDir = makeTmp('gt-polyglot-cap-');
    plantFiles(cappedDir, {
      'a.py': CONTROL_PAIRS[2].negative,
      'b.py': `${CONTROL_PAIRS[2].negative}\n${'#'.repeat(500)}\n`,
    });
    const capRes = scanPolyglotDirectory(cappedDir, { maxFileBytes: 120 });
    assert.equal(capRes.verdict, 'PASSED');
    assert.deepEqual(capRes.scannedFiles, ['a.py']);
    assert.ok(capRes.notChecked.some((n) => n.file === 'b.py' && /byte cap/i.test(n.reason)));
  });
});
