'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ext = require('../integrations/vscode/extension');
const { buildVsixBuffer, writeVsixPackage, readZipEntryNames } = require('../src/core/vsix-packager');
const { auditIdeExtensionDir } = require('../src/core/ide-extension-audit');

const ROOT = path.resolve(__dirname, '..');
const VSCODE_DIR = path.join(ROOT, 'integrations', 'vscode');
const LSP_BIN = path.join(ROOT, 'bin', 'gatetest-lsp.js');

const EXPECTED_LANGUAGES = Object.freeze([
  'javascript', 'javascriptreact', 'typescript', 'typescriptreact',
  'php', 'python', 'go', 'rust', 'java', 'csharp',
  'terraform', 'yaml', 'dockerfile', 'sql',
]);

const VENDOR_NAME_RE = /\b(?:openai|anthropic|claude|chatgpt|gpt-4|gpt-5|gemini|copilot|deepseek|mistral|llama)\b/i;

function createMockVsCode({ includeDidClose = true } = {}) {
  const diagnostics = new Map();
  const deleteCalls = [];
  const waiters = [];
  let openCb = null;
  let changeCb = null;
  let closeCb = null;

  const notify = (uriKey, items) => {
    for (let i = 0; i < waiters.length; i += 1) {
      if (waiters[i].pred(uriKey, items)) {
        const hit = waiters.splice(i, 1)[0];
        clearTimeout(hit.timer);
        hit.resolve(items);
        return;
      }
    }
  };

  const waitForDiag = (uriStr, pred, label, ms = 6000) => {
    if (diagnostics.has(uriStr) && pred(diagnostics.get(uriStr))) {
      return Promise.resolve(diagnostics.get(uriStr));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), ms);
      waiters.push({ pred: (u, items) => u === uriStr && pred(items), resolve, timer });
    });
  };

  const collection = {
    set(uri, items) {
      const key = String(uri);
      diagnostics.set(key, items);
      notify(key, items);
    },
    delete(uri) {
      const key = String(uri);
      deleteCalls.push(key);
      diagnostics.delete(key);
      notify(key, null);
    },
    dispose() { diagnostics.clear(); },
  };

  const workspace = {
    getConfiguration: () => ({
      get: (key) => (key === 'lspCommand' ? LSP_BIN : key === 'airgap' ? true : undefined),
    }),
    onDidOpenTextDocument: (cb) => { openCb = cb; return { dispose() { openCb = null; } }; },
    onDidChangeTextDocument: (cb) => { changeCb = cb; return { dispose() { changeCb = null; } }; },
  };
  if (includeDidClose) {
    workspace.onDidCloseTextDocument = (cb) => { closeCb = cb; return { dispose() { closeCb = null; } }; };
  }

  class Range {
    constructor(sl, sc, el, ec) {
      this.start = { line: sl, character: sc };
      this.end = { line: el, character: ec };
    }
  }
  class Diagnostic {
    constructor(range, message, severity) {
      this.range = range;
      this.message = message;
      this.severity = severity;
    }
  }

  const api = {
    workspace,
    languages: { createDiagnosticCollection: () => collection },
    commands: { registerCommand: (id, cb) => ({ id, cb, dispose() {} }) },
    window: { showInformationMessage: () => {} },
    Uri: { parse: (u) => ({ toString: () => String(u) }) },
    Range,
    Diagnostic,
    DiagnosticSeverity: { Error: 0, Warning: 1 },
  };

  const makeDoc = (uri, languageId, version, text) => ({
    uri: { toString: () => uri },
    languageId,
    version,
    getText: () => text,
  });

  return {
    api,
    diagnostics,
    deleteCalls,
    waitForDiag,
    emitOpen: (uri, languageId, text, version = 1) => openCb(makeDoc(uri, languageId, version, text)),
    emitChange: (uri, languageId, text, version = 2) => changeCb({ document: makeDoc(uri, languageId, version, text) }),
    emitClose: (uri, languageId = '') => closeCb(makeDoc(uri, languageId, 1, '')),
  };
}

const POLYGLOT_CASES = [
  {
    name: 'Go',
    uri: 'file:///workspace/handler.go',
    languageId: 'go',
    vuln: 'package main\nimport ("database/sql"; "net/http")\nfunc h(db *sql.DB, r *http.Request) {\n\tid := r.FormValue("id")\n\tdb.Query("SELECT * FROM users WHERE id = " + id)\n}\n',
    clean: 'package main\nimport ("database/sql"; "net/http")\nfunc h(db *sql.DB, r *http.Request) {\n\tid := r.FormValue("id")\n\tdb.Query("SELECT * FROM users WHERE id = $1", id)\n}\n',
  },
  {
    name: 'PHP',
    uri: 'file:///workspace/wp.php',
    languageId: 'php',
    vuln: '<?php\n$id = $_GET["id"];\n$wpdb->query("DELETE FROM wp_items WHERE id = " . $id);\n',
    clean: '<?php\n$id = absint($_GET["id"]);\n$wpdb->query($wpdb->prepare("DELETE FROM wp_items WHERE id = %d", $id));\n',
  },
  {
    name: 'Python',
    uri: 'file:///workspace/loader.py',
    languageId: 'python',
    vuln: 'import yaml\ndef load_doc(raw):\n    return yaml.load(raw)\n',
    clean: 'import yaml\ndef load_doc(raw):\n    return yaml.safe_load(raw)\n',
  },
  {
    name: 'Terraform',
    uri: 'file:///workspace/main.tf',
    languageId: 'terraform',
    vuln: 'resource "aws_security_group" "open_ssh" {\n  ingress {\n    from_port = 22\n    to_port = 22\n    protocol = "tcp"\n    cidr_blocks = ["0.0.0.0/0"]\n  }\n}\n',
    clean: 'resource "aws_security_group" "private_ssh" {\n  ingress {\n    from_port = 22\n    to_port = 22\n    protocol = "tcp"\n    cidr_blocks = ["10.0.0.0/8"]\n  }\n}\n',
  },
  {
    name: 'Dockerfile',
    uri: 'file:///workspace/Dockerfile',
    languageId: 'dockerfile',
    vuln: 'FROM ubuntu:latest\nRUN curl -fsSL https://example.com/install.sh | sh\nUSER root\n',
    clean: 'FROM alpine:3.20@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\nUSER 10001\n',
  },
];

describe('VS Code 10-Language + IaC Extension & VSIX Packaging (Wave 26A)', () => {
  it('manifest activationEvents cover all 14 gatetest-lsp languages, match SUPPORTED_LANGUAGES, and stay vendor-neutral', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(VSCODE_DIR, 'package.json'), 'utf8'));
    assert.ok(Object.isFrozen(ext.SUPPORTED_LANGUAGES), 'SUPPORTED_LANGUAGES must be frozen');
    assert.deepStrictEqual(ext.SUPPORTED_LANGUAGES, EXPECTED_LANGUAGES);
    assert.deepStrictEqual(pkg.activationEvents, EXPECTED_LANGUAGES.map((l) => `onLanguage:${l}`));
    assert.ok(!pkg.activationEvents.includes('*'), 'activationEvents must never use wildcard "*"');
    assert.match(pkg.description, /10-language/i);
    assert.match(pkg.description, /zero-egress/i);
    assert.ok(!VENDOR_NAME_RE.test(pkg.description), 'description must be vendor-neutral');
    assert.ok(!VENDOR_NAME_RE.test(pkg.displayName), 'displayName must be vendor-neutral');
  });

  it('activate() spawns real gatetest-lsp for Go, PHP, Python, Terraform, Dockerfile (didOpen/didChange/didClose) and cleans up on deactivate()', async () => {
    const mock = createMockVsCode({ includeDidClose: true });
    const context = { subscriptions: [] };
    const state = ext.activate(context, mock.api);
    assert.strictEqual(state.active, true);
    assert.strictEqual(state.airgap, true);
    assert.strictEqual(context.subscriptions.length, 6);

    try {
      for (const tc of POLYGLOT_CASES) {
        mock.emitOpen(tc.uri, tc.languageId, tc.vuln, 1);
        const vulnDiags = await mock.waitForDiag(tc.uri, (d) => Array.isArray(d) && d.length >= 1, `${tc.name} didOpen vuln`);
        assert.ok(vulnDiags.length >= 1, `expected diagnostic for vulnerable ${tc.name}`);
        assert.strictEqual(vulnDiags[0].source, 'gatetest');

        mock.emitChange(tc.uri, tc.languageId, tc.clean, 2);
        const cleanDiags = await mock.waitForDiag(tc.uri, (d) => Array.isArray(d) && d.length === 0, `${tc.name} didChange clean`);
        assert.deepStrictEqual(cleanDiags, []);

        mock.emitOpen(tc.uri, tc.languageId, tc.vuln, 3);
        await mock.waitForDiag(tc.uri, (d) => Array.isArray(d) && d.length >= 1, `${tc.name} reopen vuln`);

        mock.emitClose(tc.uri, tc.languageId);
        assert.strictEqual(mock.diagnostics.has(tc.uri), false, `${tc.name} diagnostics must be cleared on didClose`);
        assert.ok(mock.deleteCalls.includes(tc.uri), `${tc.name} must call collection.delete on didClose`);
      }
    } finally {
      ext.deactivate();
      ext.deactivate();
    }
  });

  it('activate() stays backward-compatible when onDidCloseTextDocument is unavailable', () => {
    const mock = createMockVsCode({ includeDidClose: false });
    const context = { subscriptions: [] };
    try {
      const state = ext.activate(context, mock.api);
      assert.strictEqual(state.active, true);
      assert.strictEqual(context.subscriptions.length, 5);
    } finally {
      ext.deactivate();
    }
  });

  it('vsix-packager builds deterministic .vsix and ide-extension-audit reports 0 blocking findings', () => {
    const audit = auditIdeExtensionDir(VSCODE_DIR);
    assert.strictEqual(audit.ok, true);
    assert.strictEqual(audit.status, 'clean');
    assert.strictEqual(audit.findings.filter((f) => f.severity === 'error').length, 0);
    assert.deepStrictEqual(audit.findings, []);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-w26a-vsix-'));
    try {
      const vsixPath = path.join(tmpDir, 'gatetest-ide.vsix');
      const pkgRes = writeVsixPackage(VSCODE_DIR, vsixPath);
      assert.ok(fs.existsSync(vsixPath));
      assert.ok(pkgRes.bytes > 0);
      assert.match(pkgRes.sha256, /^[0-9a-f]{64}$/);
      const buf = fs.readFileSync(vsixPath);
      assert.ok(buf.equals(buildVsixBuffer(VSCODE_DIR)), 'VSIX output must be byte-for-byte deterministic');
      const entries = readZipEntryNames(buf);
      for (const req of ['[Content_Types].xml', 'extension.vsixmanifest', 'extension/package.json', 'extension/extension.js']) {
        assert.ok(entries.includes(req), `VSIX missing required entry ${req}`);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
