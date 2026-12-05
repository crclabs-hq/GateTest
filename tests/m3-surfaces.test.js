'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const {
  applyContentChanges,
  encodeLspMessage,
  createLspFrameDecoder,
} = require('../src/core/lsp-server');

const ROOT = path.resolve(__dirname, '..');
const PROOF_PATH = path.join(ROOT, 'artifacts', 'm3-surfaces-proof.json');

function spawnStdioLsp() {
  const child = spawn(process.execPath, [path.join(ROOT, 'bin', 'gatetest-lsp.js')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GATETEST_AIRGAP: '1',
      GATETEST_OFFLINE: '1',
      GATETEST_NO_TELEMETRY: '1',
    },
  });
  const queue = [];
  const waiters = [];
  child.stdout.on('data', createLspFrameDecoder((msg) => {
    for (let i = 0; i < waiters.length; i += 1) {
      if (waiters[i].pred(msg)) {
        const hit = waiters.splice(i, 1)[0];
        clearTimeout(hit.timer);
        hit.resolve(msg);
        return;
      }
    }
    queue.push(msg);
  }));
  const send = (payload) => child.stdin.write(encodeLspMessage(payload));
  const waitFor = (pred, label, ms = 6000) => {
    const idx = queue.findIndex(pred);
    if (idx >= 0) return Promise.resolve(queue.splice(idx, 1)[0]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`LSP timeout: ${label}`)), ms);
      waiters.push({ pred, resolve, timer });
    });
  };
  return { child, send, waitFor };
}

describe('M3.1/M3.2 Developer Surfaces & Zero-Egress Diagnostics Proof', () => {
  it('applyContentChanges handles incremental ranged edits and full replacements accurately', () => {
    const base = 'const a = 1;\nconst b = 2;\nconst c = 3;\n';
    const ranged = applyContentChanges(base, [{
      range: { start: { line: 1, character: 0 }, end: { line: 2, character: 0 } },
      text: 'const b = 200;\n',
    }]);
    assert.strictEqual(ranged, 'const a = 1;\nconst b = 200;\nconst c = 3;\n');

    const replaced = applyContentChanges(base, [{ text: 'const only = true;\n' }]);
    assert.strictEqual(replaced, 'const only = true;\n');
  });

  it('control pair: real gatetest-lsp stdio reports defects on vulnerable JS/PHP/Python and clears to 0 on fixed edits', async () => {
    const { child, send, waitFor } = spawnStdioLsp();
    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { processId: process.pid, rootUri: null, capabilities: {} } });
      const init = await waitFor((m) => m.id === 1, 'initialize');
      assert.strictEqual(init.result.serverInfo.name, 'gatetest-lsp');
      assert.strictEqual(init.result.capabilities.textDocumentSync, 2);
      send({ jsonrpc: '2.0', method: 'initialized', params: {} });

      // 10,000-line JS positive -> negative control via ranged incremental didChange
      const jsLines = Array.from({ length: 9998 }, (_, i) => `const pad_${i} = ${i};`);
      jsLines.push('const insecureFlag = false;');
      jsLines.push('const agentOpts = { rejectUnauthorized: insecureFlag };');
      const jsUri = 'file:///workspace/control-10k.js';
      send({
        jsonrpc: '2.0',
        method: 'textDocument/didOpen',
        params: { textDocument: { uri: jsUri, languageId: 'javascript', version: 1, text: `${jsLines.join('\n')}\n` } },
      });
      const jsVuln = await waitFor((m) => m.method === 'textDocument/publishDiagnostics' && m.params?.uri === jsUri, 'js vuln');
      assert.ok(jsVuln.params.diagnostics.some((d) => String(d.code).startsWith('tls-security:')));

      send({
        jsonrpc: '2.0',
        method: 'textDocument/didChange',
        params: {
          textDocument: { uri: jsUri, version: 2 },
          contentChanges: [{
            range: { start: { line: 9998, character: 0 }, end: { line: 10000, character: 0 } },
            text: 'const insecureFlag = true;\nconst agentOpts = { rejectUnauthorized: insecureFlag };\n',
          }],
        },
      });
      const jsFixed = await waitFor((m) => m.method === 'textDocument/publishDiagnostics' && m.params?.uri === jsUri, 'js fixed');
      assert.deepStrictEqual(jsFixed.params.diagnostics, []);

      // PHP positive -> negative control
      const phpUri = 'file:///workspace/control.php';
      send({
        jsonrpc: '2.0',
        method: 'textDocument/didOpen',
        params: {
          textDocument: {
            uri: phpUri,
            languageId: 'php',
            version: 1,
            text: '<?php\n$id = $_GET["id"];\n$wpdb->query("DELETE FROM wp_items WHERE id = " . $id);\n',
          },
        },
      });
      const phpVuln = await waitFor((m) => m.method === 'textDocument/publishDiagnostics' && m.params?.uri === phpUri, 'php vuln');
      assert.ok(phpVuln.params.diagnostics.some((d) => String(d.code).startsWith('wp-php:')));

      send({
        jsonrpc: '2.0',
        method: 'textDocument/didChange',
        params: {
          textDocument: { uri: phpUri, version: 2 },
          contentChanges: [{
            text: '<?php\n$id = absint($_GET["id"]);\n$wpdb->query($wpdb->prepare("DELETE FROM wp_items WHERE id = %d", $id));\n',
          }],
        },
      });
      const phpFixed = await waitFor((m) => m.method === 'textDocument/publishDiagnostics' && m.params?.uri === phpUri, 'php fixed');
      assert.deepStrictEqual(phpFixed.params.diagnostics, []);

      // Python positive -> negative control
      const pyUri = 'file:///workspace/control.py';
      send({
        jsonrpc: '2.0',
        method: 'textDocument/didOpen',
        params: {
          textDocument: {
            uri: pyUri,
            languageId: 'python',
            version: 1,
            text: 'import yaml\ndef load_doc(raw):\n    return yaml.load(raw)\n',
          },
        },
      });
      const pyVuln = await waitFor((m) => m.method === 'textDocument/publishDiagnostics' && m.params?.uri === pyUri, 'py vuln');
      assert.ok(pyVuln.params.diagnostics.some((d) => String(d.code) === 'python:unsafe-yaml'));

      send({
        jsonrpc: '2.0',
        method: 'textDocument/didChange',
        params: {
          textDocument: { uri: pyUri, version: 2 },
          contentChanges: [{ text: 'import yaml\ndef load_doc(raw):\n    return yaml.safe_load(raw)\n' }],
        },
      });
      const pyFixed = await waitFor((m) => m.method === 'textDocument/publishDiagnostics' && m.params?.uri === pyUri, 'py fixed');
      assert.deepStrictEqual(pyFixed.params.diagnostics, []);

      // Graceful shutdown + exit
      send({ jsonrpc: '2.0', id: 2, method: 'shutdown', params: null });
      await waitFor((m) => m.id === 2, 'shutdown');
      send({ jsonrpc: '2.0', method: 'exit', params: null });
      const exitCode = await new Promise((resolve) => child.once('exit', resolve));
      assert.strictEqual(exitCode, 0);
    } finally {
      if (!child.killed && child.exitCode === null) child.kill('SIGKILL');
    }
  });

  it('verify-m3-surfaces.mjs offline runner passes both LSP 10k benchmark and Sovereign Appliance doctor checks', async () => {
    const mod = await import(pathToFileURL(path.join(ROOT, 'scripts', 'verify-m3-surfaces.mjs')).href);
    const report = await mod.verifyM3Surfaces();
    assert.strictEqual(report.passed, true);
    assert.strictEqual(report.checks.lsp.passed, true);
    assert.ok(report.checks.lsp.js10kOpenMs > 0 && report.checks.lsp.js10kOpenMs < 2000);
    assert.ok(report.checks.lsp.js10kIncrementalMs > 0 && report.checks.lsp.js10kIncrementalMs < 2000);
    assert.strictEqual(report.checks.lsp.jsIncrementalDeltaVerified, true);
    assert.strictEqual(report.checks.lsp.phpCleanDiagnostics, 0);
    assert.strictEqual(report.checks.lsp.pyCleanDiagnostics, 0);
    assert.strictEqual(report.checks.applianceDoctor.passed, true);
    assert.strictEqual(report.checks.applianceDoctor.aibomSpecVersion, '1.6');
    assert.strictEqual(report.checks.applianceDoctor.ed25519TamperRejected, true);
  });

  it('committed artifacts/m3-surfaces-proof.json matches schema with real positive latencies < 2000ms and passed: true', () => {
    const raw = fs.readFileSync(PROOF_PATH, 'utf8');
    const proof = JSON.parse(raw);

    assert.strictEqual(proof.schemaVersion, 1);
    assert.strictEqual(proof.milestone, 'M3.1+M3.2');
    assert.strictEqual(proof.passed, true);
    assert.strictEqual(proof.thresholds.lspMaxLatencyMs, 2000);
    assert.ok(typeof proof.generatedAt === 'string' && !Number.isNaN(Date.parse(proof.generatedAt)));
    assert.ok(typeof proof.durationMs === 'number' && proof.durationMs > 0);

    const { lsp, applianceDoctor } = proof.checks;
    assert.strictEqual(lsp.passed, true);
    assert.strictEqual(lsp.serverName, 'gatetest-lsp');
    assert.strictEqual(lsp.js10kLines, 10000);
    assert.ok(typeof lsp.js10kOpenMs === 'number' && lsp.js10kOpenMs > 0 && lsp.js10kOpenMs < 2000);
    assert.ok(typeof lsp.js10kIncrementalMs === 'number' && lsp.js10kIncrementalMs > 0 && lsp.js10kIncrementalMs < 2000);
    assert.ok(typeof lsp.phpOpenMs === 'number' && lsp.phpOpenMs > 0 && lsp.phpOpenMs < 2000);
    assert.ok(typeof lsp.pyOpenMs === 'number' && lsp.pyOpenMs > 0 && lsp.pyOpenMs < 2000);
    assert.strictEqual(lsp.jsIncrementalDeltaVerified, true);
    assert.ok(lsp.phpVulnDiagnostics >= 1);
    assert.strictEqual(lsp.phpCleanDiagnostics, 0);
    assert.ok(lsp.pyVulnDiagnostics >= 1);
    assert.strictEqual(lsp.pyCleanDiagnostics, 0);
    assert.strictEqual(lsp.exitCode, 0);

    assert.strictEqual(applianceDoctor.passed, true);
    assert.strictEqual(applianceDoctor.airgapPolicyOk, true);
    assert.strictEqual(applianceDoctor.airgapNegativeControlBlocked, true);
    assert.strictEqual(applianceDoctor.applianceManifestsOk, true);
    assert.strictEqual(applianceDoctor.sovereignSlaControlsOk, true);
    assert.strictEqual(applianceDoctor.ed25519RoundTripVerified, true);
    assert.strictEqual(applianceDoctor.ed25519TamperRejected, true);
    assert.strictEqual(applianceDoctor.aibomSpecVersion, '1.6');
    assert.ok(applianceDoctor.aibomComponents >= 3);
    assert.strictEqual(applianceDoctor.vsixManifestOk, true);
    assert.strictEqual(applianceDoctor.vsixAuditClean, true);
    assert.strictEqual(applianceDoctor.vsixDeterministic, true);
  });
});
