'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  analyzeDocument,
  encodeLspMessage,
  createLspFrameDecoder,
  GateTestLspSession,
} = require('../src/core/lsp-server');

const POLYGLOT_CASES = [
  {
    name: 'Go (go-ast-prover)',
    uri: 'file:///workspace/cmd/server.go',
    languageId: 'go',
    prover: 'go-ast-prover',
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
    name: 'Rust (rust-ast-prover)',
    uri: 'file:///workspace/src/exec.rs',
    languageId: 'rust',
    prover: 'rust-ast-prover',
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
    name: 'Java (java-ast-prover)',
    uri: 'file:///workspace/src/UserRepo.java',
    languageId: 'java',
    prover: 'java-ast-prover',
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
    name: 'C# (csharp-ast-prover)',
    uri: 'file:///workspace/Controllers/UserRepo.cs',
    languageId: 'csharp',
    prover: 'csharp-ast-prover',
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
    name: 'Terraform HCL (terraform-iac-prover)',
    uri: 'file:///workspace/infra/sg.tf',
    languageId: 'terraform',
    prover: 'terraform-iac-prover',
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
    name: 'Kubernetes YAML (k8s-iac-prover)',
    uri: 'file:///workspace/deploy/pod.yaml',
    languageId: 'yaml',
    prover: 'k8s-iac-prover',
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
    name: 'Dockerfile (k8s-iac-prover)',
    uri: 'file:///workspace/Dockerfile.prod',
    languageId: 'dockerfile',
    prover: 'k8s-iac-prover',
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
    name: 'SQL/RLS Migration (sql-migration-prover)',
    uri: 'file:///workspace/migrations/001_users.sql',
    languageId: 'sql',
    prover: 'sql-migration-prover',
    positive: 'ALTER TABLE public.users DISABLE ROW LEVEL SECURITY;\n',
    negative: [
      'CREATE TABLE public.accounts (id BIGINT PRIMARY KEY, tenant_id UUID NOT NULL);',
      'ALTER TABLE public.accounts ENABLE ROW LEVEL SECURITY;',
      'CREATE POLICY tenant_isolation ON public.accounts USING (tenant_id = current_setting(\'app.tenant_id\')::uuid);',
    ].join('\n'),
  },
];

function assertDiagnosticShape(diag, expectedProver) {
  assert.strictEqual(diag.source, 'gatetest');
  assert.ok(diag.range && diag.range.start && Number.isInteger(diag.range.start.line));
  assert.ok(diag.range.start.line >= 0, 'LSP line must be 0-based >= 0');
  assert.ok([1, 2, 3, 4].includes(diag.severity), `unexpected LSP severity: ${diag.severity}`);
  assert.strictEqual(typeof diag.code, 'string');
  assert.ok(diag.code.length > 0, 'diagnostic code must be non-empty');
  assert.strictEqual(typeof diag.message, 'string');
  assert.ok(diag.message.length > 0, 'diagnostic message must be non-empty');
  assert.ok(diag.data && typeof diag.data === 'object');
  assert.strictEqual(diag.data.ruleId, diag.code);
  assert.strictEqual(diag.data.proofKind, expectedProver);
  assert.ok(diag.data.suggestion === null || typeof diag.data.suggestion === 'string');
}

describe('gatetest-lsp: 10-language + IaC polyglot analyzeDocument controls', () => {
  for (const tc of POLYGLOT_CASES) {
    it(`${tc.name} — positive emits LSP diagnostics and negative emits none`, () => {
      const posWithId = analyzeDocument(tc.uri, tc.positive, tc.languageId);
      assert.ok(posWithId.length >= 1, `${tc.name} positive should emit >=1 diagnostic`);
      for (const d of posWithId) assertDiagnosticShape(d, tc.prover);

      // Extension/filename inference without explicit languageId
      const posByPath = analyzeDocument(tc.uri, tc.positive);
      assert.ok(posByPath.length >= 1, `${tc.name} positive via path inference should emit >=1 diagnostic`);
      assert.strictEqual(posByPath[0].data.proofKind, tc.prover);

      // Negative control must be completely clean
      const negWithId = analyzeDocument(tc.uri, tc.negative, tc.languageId);
      assert.deepStrictEqual(negWithId, [], `${tc.name} negative must emit zero diagnostics`);

      const negByPath = analyzeDocument(tc.uri, tc.negative);
      assert.deepStrictEqual(negByPath, [], `${tc.name} negative via path inference must emit zero diagnostics`);
    });
  }

  it('supports extensionless URI when explicit polyglot languageId is provided', () => {
    const rustCase = POLYGLOT_CASES[1];
    const pos = analyzeDocument('file:///workspace/untitled-buffer', rustCase.positive, 'rust');
    assert.ok(pos.length >= 1, 'expected rust diagnostic from languageId on extensionless URI');
    assertDiagnosticShape(pos[0], 'rust-ast-prover');

    const neg = analyzeDocument('file:///workspace/untitled-buffer', rustCase.negative, 'rust');
    assert.deepStrictEqual(neg, []);
  });

  it('preserves existing JS/TS, PHP/WP, Python provers and ignores unsupported documents', () => {
    const jsDiags = analyzeDocument(
      'file:///workspace/tls.js',
      'const https = require("https");\nnew https.Agent({ rejectUnauthorized: false });\n',
      'javascript',
    );
    assert.ok(jsDiags.some((d) => d.data && d.data.proofKind === 'ast-tls'));

    const phpDiags = analyzeDocument(
      'file:///workspace/plugin.php',
      '<?php\n$id = $_GET["id"];\n$wpdb->query("SELECT * FROM wp_users WHERE id = " . $id);\n',
      'php',
    );
    assert.ok(phpDiags.some((d) => d.data && d.data.proofKind === 'ast-php'));

    const pyDiags = analyzeDocument(
      'file:///workspace/app.py',
      'import subprocess\nfrom flask import request\ndef f():\n    subprocess.run(request.args.get("c"), shell=True)\n',
      'python',
    );
    assert.ok(pyDiags.some((d) => d.data && d.data.proofKind === 'ast-python'));

    assert.deepStrictEqual(analyzeDocument('file:///workspace/README.md', '# Documentation\n', 'markdown'), []);
    assert.deepStrictEqual(analyzeDocument('file:///workspace/cmd/server.go', null, 'go'), []);
  });
});

describe('gatetest-lsp: GateTestLspSession polyglot didOpen / didChange / codeAction controls', () => {
  for (const tc of POLYGLOT_CASES) {
    it(`${tc.name} — didOpen publishes diagnostics for positive, clears on clean didChange, and stays clean for negative`, () => {
      const outbound = [];
      const session = new GateTestLspSession((msg) => outbound.push(msg));
      const decoder = createLspFrameDecoder((msg) => session.handleMessage(msg));

      // Positive control via textDocument/didOpen
      decoder(encodeLspMessage({
        jsonrpc: '2.0',
        method: 'textDocument/didOpen',
        params: {
          textDocument: {
            uri: tc.uri,
            languageId: tc.languageId,
            version: 1,
            text: tc.positive,
          },
        },
      }));

      const firstPub = outbound.find((m) => m.method === 'textDocument/publishDiagnostics' && m.params.uri === tc.uri);
      assert.ok(firstPub, `${tc.name} didOpen must emit publishDiagnostics`);
      assert.ok(firstPub.params.diagnostics.length >= 1, `${tc.name} positive didOpen must publish >=1 diagnostic`);
      for (const d of firstPub.params.diagnostics) assertDiagnosticShape(d, tc.prover);

      // Verify quickfix codeAction works on polyglot diagnostic
      decoder(encodeLspMessage({
        jsonrpc: '2.0',
        id: 10,
        method: 'textDocument/codeAction',
        params: {
          textDocument: { uri: tc.uri },
          context: { diagnostics: [firstPub.params.diagnostics[0]] },
        },
      }));
      const actionResp = outbound.find((m) => m.id === 10);
      assert.ok(actionResp && Array.isArray(actionResp.result) && actionResp.result.length === 1);
      assert.strictEqual(actionResp.result[0].kind, 'quickfix');
      assert.strictEqual(actionResp.result[0].command.command, 'gatetest.verifyFix');

      // Replace with clean negative control via textDocument/didChange -> 0 diagnostics
      outbound.length = 0;
      decoder(encodeLspMessage({
        jsonrpc: '2.0',
        method: 'textDocument/didChange',
        params: {
          textDocument: { uri: tc.uri, version: 2 },
          contentChanges: [{ text: tc.negative }],
        },
      }));
      const cleanPub = outbound.find((m) => m.method === 'textDocument/publishDiagnostics' && m.params.uri === tc.uri);
      assert.ok(cleanPub, `${tc.name} didChange must emit publishDiagnostics`);
      assert.deepStrictEqual(cleanPub.params.diagnostics, [], `${tc.name} clean didChange must clear diagnostics`);

      // Negative control directly via fresh didOpen
      const cleanUri = `${tc.uri}.clean`;
      outbound.length = 0;
      decoder(encodeLspMessage({
        jsonrpc: '2.0',
        method: 'textDocument/didOpen',
        params: {
          textDocument: {
            uri: cleanUri,
            languageId: tc.languageId,
            version: 1,
            text: tc.negative,
          },
        },
      }));
      const negPub = outbound.find((m) => m.method === 'textDocument/publishDiagnostics' && m.params.uri === cleanUri);
      assert.ok(negPub, `${tc.name} negative didOpen must emit publishDiagnostics`);
      assert.deepStrictEqual(negPub.params.diagnostics, [], `${tc.name} negative didOpen must publish 0 diagnostics`);
    });
  }
});
