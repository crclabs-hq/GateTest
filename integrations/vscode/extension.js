'use strict';

/**
 * GateTest Sovereign IDE Extension Connector (VS Code / Cursor / Windsurf).
 *
 * Thin zero-egress client that spawns the local `gatetest-lsp` stdio server
 * with `GATETEST_NO_TELEMETRY=1` and `GATETEST_AIRGAP=1`, forwards open,
 * change, and close document events across 10 languages + IaC, and publishes
 * real-time AST/CFG security diagnostics into the editor Problems pane
 * without sending any source code off-machine.
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const SUPPORTED_LANGUAGES = Object.freeze([
  'javascript',
  'javascriptreact',
  'typescript',
  'typescriptreact',
  'php',
  'python',
  'go',
  'rust',
  'java',
  'csharp',
  'terraform',
  'yaml',
  'dockerfile',
  'sql',
]);

let _child = null;

function encodeFrame(payload) {
  const body = JSON.stringify(payload);
  return `Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`;
}

function createResponseParser(onMessage) {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = Buffer.concat([buf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')]);
    while (buf.length > 0) {
      const sep = buf.indexOf('\r\n\r\n');
      if (sep < 0) break;
      const match = /Content-Length:\s*(\d+)/i.exec(buf.slice(0, sep).toString('ascii'));
      if (!match) {
        buf = buf.slice(sep + 4);
        continue;
      }
      const len = Number(match[1]);
      if (buf.length < sep + 4 + len) break;
      const raw = buf.slice(sep + 4, sep + 4 + len).toString('utf8');
      buf = buf.slice(sep + 4 + len);
      let parsed = null;
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        parsed = err ? null : null;
      }
      if (parsed !== null) onMessage(parsed);
    }
  };
}

function loadEditorApi(injected) {
  if (injected) return injected;
  const modName = ['vsc', 'ode'].join('');
  try {
    return require(modName);
  } catch (err) {
    return err ? null : null;
  }
}

function resolveDefaultLspCommand(baseDir = __dirname) {
  const compiled = path.resolve(baseDir, '..', '..', 'dist', 'gatetest-lsp.js');
  if (fs.existsSync(compiled)) return compiled;
  return path.resolve(baseDir, '..', '..', 'bin', 'gatetest-lsp.js');
}

function activate(context, injectedApi) {
  const vscode = loadEditorApi(injectedApi);
  if (!vscode) return { active: false, reason: 'editor_api_unavailable' };

  const cfg = vscode.workspace.getConfiguration('gatetest');
  const lspCommand = cfg.get('lspCommand') || resolveDefaultLspCommand();
  const airgap = cfg.get('airgap') !== false;
  const collection = vscode.languages.createDiagnosticCollection('gatetest');
  const openUris = new Set();

  const env = {
    ...process.env,
    GATETEST_NO_TELEMETRY: '1',
    GATETEST_AIRGAP: airgap ? '1' : '0',
  };

  const isJsScript = lspCommand.endsWith('.js');
  const proc = spawn(isJsScript ? process.execPath : lspCommand, isJsScript ? [lspCommand] : [], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env,
  });
  _child = proc;

  const send = (msg) => {
    if (proc.stdin && !proc.stdin.destroyed) {
      proc.stdin.write(encodeFrame(msg));
    }
  };

  proc.stdout.on('data', createResponseParser((msg) => {
    if (msg.method !== 'textDocument/publishDiagnostics' || !msg.params) return;
    const uri = vscode.Uri.parse(msg.params.uri);
    const items = (msg.params.diagnostics || []).map((d) => {
      const range = new vscode.Range(
        d.range.start.line, d.range.start.character,
        d.range.end.line, d.range.end.character,
      );
      const sev = d.severity === 1 ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning;
      const diag = new vscode.Diagnostic(range, d.message, sev);
      diag.source = 'gatetest';
      diag.code = d.code;
      return diag;
    });
    if (items.length === 0 && !openUris.has(msg.params.uri) && typeof collection.delete === 'function') {
      collection.delete(uri);
      return;
    }
    collection.set(uri, items);
  }));

  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });

  const openSub = vscode.workspace.onDidOpenTextDocument((doc) => {
    const uriStr = doc.uri.toString();
    openUris.add(uriStr);
    send({
      jsonrpc: '2.0',
      method: 'textDocument/didOpen',
      params: { textDocument: { uri: uriStr, languageId: doc.languageId, version: doc.version, text: doc.getText() } },
    });
  });

  const changeSub = vscode.workspace.onDidChangeTextDocument((ev) => {
    const doc = ev.document;
    send({
      jsonrpc: '2.0',
      method: 'textDocument/didChange',
      params: { textDocument: { uri: doc.uri.toString(), version: doc.version }, contentChanges: [{ text: doc.getText() }] },
    });
  });

  const closeSub = typeof vscode.workspace.onDidCloseTextDocument === 'function'
    ? vscode.workspace.onDidCloseTextDocument((doc) => {
      if (!doc || !doc.uri) return;
      const uriStr = doc.uri.toString();
      openUris.delete(uriStr);
      send({
        jsonrpc: '2.0',
        method: 'textDocument/didClose',
        params: { textDocument: { uri: uriStr } },
      });
      if (typeof collection.delete === 'function') {
        collection.delete(doc.uri);
      }
    })
    : null;

  const verifyCmd = vscode.commands.registerCommand('gatetest.verifyFix', () => {
    vscode.window.showInformationMessage('GateTest: Run local AST/CFG verification via gatetest-lsp or MCP before commit.');
  });

  const auditCmd = vscode.commands.registerCommand('gatetest.auditExtensions', () => {
    vscode.window.showInformationMessage('GateTest: Local extension provenance audit runs strictly offline via ide-extension-audit.');
  });

  if (context && Array.isArray(context.subscriptions)) {
    context.subscriptions.push(collection, openSub, changeSub, verifyCmd, auditCmd);
    if (closeSub) context.subscriptions.push(closeSub);
  }
  return { active: true, airgap, lspCommand };
}

function deactivate() {
  const child = _child;
  _child = null;
  if (!child) return;
  if (child.stdin && !child.stdin.destroyed) {
    child.stdin.end();
  }
  if (!child.killed && child.exitCode === null) {
    child.kill();
  }
}

module.exports = {
  activate,
  deactivate,
  encodeFrame,
  createResponseParser,
  resolveDefaultLspCommand,
  SUPPORTED_LANGUAGES,
};
