#!/usr/bin/env node
/**
 * M3.1 / M3.2 Zero-Egress Developer Surfaces & Sovereign Appliance Doctor Proof.
 * Runs 100% offline with zero external deps or network calls.
 */

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

const { encodeLspMessage, createLspFrameDecoder } = require(path.join(ROOT, 'src/core/lsp-server.js'));
const sovereignAppliance = require(path.join(ROOT, 'src/core/sovereign-appliance.js'));
const { generateAttestationKeypair, createMergeAttestation, verifyMergeAttestation } = require(path.join(ROOT, 'src/core/merge-attestation.js'));
const { generateAibom, summarizeAibom } = require(path.join(ROOT, 'src/core/aibom-cyclonedx.js'));
const { auditIdeExtensionDir } = require(path.join(ROOT, 'src/core/ide-extension-audit.js'));
const { buildVsixBuffer, readZipEntryNames } = require(path.join(ROOT, 'src/core/vsix-packager.js'));

const LSP_MAX_LATENCY_MS = 2000;
const roundMs = (ms) => Number(Math.max(0.01, ms).toFixed(2));

function readUtf8Atomic(filePath) {
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error(`Not a regular file: ${filePath}`);
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function build10kJsDocument() {
  const lines = Array.from({ length: 9978 }, (_, i) => `const metric_${i} = ${i};`);
  const vulnStart = lines.length;
  lines.push(
    'function loadOrder(req, db) { const id = req.query.id; return db.query("SELECT * FROM orders WHERE id = " + id); }',
    'const verifyCert = false;',
    'const tlsClientOpts = { rejectUnauthorized: verifyCert };',
  );
  while (lines.length < 10000) lines.push(`const tail_${lines.length} = ${lines.length};`);
  return { text: `${lines.join('\n')}\n`, lineCount: lines.length, tlsLine: vulnStart + 1, tlsEndLine: vulnStart + 3 };
}

function createLspClient(child) {
  const queue = [];
  const waiters = [];
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
  child.stdout.on('data', createLspFrameDecoder((msg) => {
    const idx = waiters.findIndex((w) => w.pred(msg));
    if (idx >= 0) {
      const hit = waiters.splice(idx, 1)[0];
      clearTimeout(hit.timer);
      hit.resolve(msg);
      return;
    }
    queue.push(msg);
  }));
  const send = (payload) => child.stdin.write(encodeLspMessage(payload));
  const nextMatching = (pred, label, timeoutMs = 8000) => {
    const idx = queue.findIndex(pred);
    if (idx >= 0) return Promise.resolve(queue.splice(idx, 1)[0]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const w = waiters.findIndex((x) => x.timer === timer);
        if (w >= 0) waiters.splice(w, 1);
        reject(new Error(`LSP timeout waiting for ${label}${stderr ? ` (stderr: ${stderr.trim()})` : ''}`));
      }, timeoutMs);
      waiters.push({ pred, resolve, timer });
    });
  };
  return { send, nextMatching };
}

async function checkPolyglotDoc(lsp, { uri, languageId, vulnText, cleanText, codePrefix }) {
  const isDiag = (m) => m.method === 'textDocument/publishDiagnostics' && m.params?.uri === uri;
  const tOpen = performance.now();
  lsp.send({ jsonrpc: '2.0', method: 'textDocument/didOpen', params: { textDocument: { uri, languageId, version: 1, text: vulnText } } });
  const vulnMsg = await lsp.nextMatching(isDiag, `${languageId} didOpen`);
  const openMs = roundMs(performance.now() - tOpen);
  const vulnDiags = Array.isArray(vulnMsg.params?.diagnostics) ? vulnMsg.params.diagnostics : [];
  if (!vulnDiags.some((d) => String(d.code).startsWith(codePrefix))) {
    throw new Error(`${languageId} didOpen missed ${codePrefix}* diagnostic (got: ${JSON.stringify(vulnDiags)})`);
  }
  lsp.send({ jsonrpc: '2.0', method: 'textDocument/didChange', params: { textDocument: { uri, version: 2 }, contentChanges: [{ text: cleanText }] } });
  const cleanMsg = await lsp.nextMatching(isDiag, `${languageId} clean didChange`);
  const cleanDiags = Array.isArray(cleanMsg.params?.diagnostics) ? cleanMsg.params.diagnostics : [];
  if (cleanDiags.length !== 0) {
    throw new Error(`${languageId} clean edit did not clear diagnostics (${cleanDiags.length} remaining)`);
  }
  return { openMs, vulnCount: vulnDiags.length, cleanCount: cleanDiags.length };
}

export async function runLspSurfaceCheck(opts = {}) {
  const maxLatencyMs = Number(opts.maxLatencyMs || LSP_MAX_LATENCY_MS);
  const child = spawn(process.execPath, [path.join(ROOT, 'bin/gatetest-lsp.js')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, GATETEST_AIRGAP: '1', GATETEST_OFFLINE: '1', GATETEST_NO_TELEMETRY: '1' },
  });
  const lsp = createLspClient(child);

  try {
    lsp.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { processId: process.pid, rootUri: null, capabilities: {} } });
    const initResp = await lsp.nextMatching((m) => m.id === 1, 'initialize');
    const serverName = initResp?.result?.serverInfo?.name || '';
    const textDocumentSync = initResp?.result?.capabilities?.textDocumentSync ?? null;
    if (serverName !== 'gatetest-lsp') throw new Error(`Unexpected LSP serverInfo.name: "${serverName}"`);
    lsp.send({ jsonrpc: '2.0', method: 'initialized', params: {} });

    const jsDoc = build10kJsDocument();
    const jsUri = 'file:///workspace/m3-bench-10k.js';
    const isJsDiag = (m) => m.method === 'textDocument/publishDiagnostics' && m.params?.uri === jsUri;

    const tOpen = performance.now();
    lsp.send({ jsonrpc: '2.0', method: 'textDocument/didOpen', params: { textDocument: { uri: jsUri, languageId: 'javascript', version: 1, text: jsDoc.text } } });
    const openPub = await lsp.nextMatching(isJsDiag, 'js 10k didOpen');
    const js10kOpenMs = roundMs(performance.now() - tOpen);
    const openDiags = Array.isArray(openPub.params?.diagnostics) ? openPub.params.diagnostics : [];
    const openCodes = openDiags.map((d) => String(d.code || ''));
    if (!openCodes.some((c) => c.startsWith('cfg-taint:')) || !openCodes.some((c) => c.startsWith('tls-security:'))) {
      throw new Error(`10k JS didOpen missing expected diagnostics (got: ${JSON.stringify(openCodes)})`);
    }

    const tInc = performance.now();
    lsp.send({
      jsonrpc: '2.0',
      method: 'textDocument/didChange',
      params: {
        textDocument: { uri: jsUri, version: 2 },
        contentChanges: [{
          range: { start: { line: jsDoc.tlsLine, character: 0 }, end: { line: jsDoc.tlsEndLine, character: 0 } },
          text: 'const verifyCert = true;\nfunction relayWebhook(req) { const dest = req.query.targetUrl; return fetch(dest); }\n',
        }],
      },
    });
    const incPub = await lsp.nextMatching(isJsDiag, 'js 10k incremental didChange');
    const js10kIncrementalMs = roundMs(performance.now() - tInc);
    const incDiags = Array.isArray(incPub.params?.diagnostics) ? incPub.params.diagnostics : [];
    const incCodes = incDiags.map((d) => String(d.code || ''));
    const jsIncrementalDeltaVerified = incCodes.some((c) => c.startsWith('cfg-taint:'))
      && !incCodes.some((c) => c.startsWith('tls-security:'))
      && incCodes.some((c) => c.startsWith('ssrf:'));
    if (!jsIncrementalDeltaVerified) throw new Error(`10k JS incremental delta mismatch (got: ${JSON.stringify(incCodes)})`);

    const php = await checkPolyglotDoc(lsp, {
      uri: 'file:///workspace/m3-plugin.php',
      languageId: 'php',
      codePrefix: 'wp-php:',
      vulnText: '<?php\nfunction gt_lookup($wpdb) {\n  $id = $_GET["id"];\n  return $wpdb->get_results("SELECT * FROM wp_posts WHERE ID = " . $id);\n}\n',
      cleanText: '<?php\nfunction gt_lookup($wpdb) {\n  $id = absint($_GET["id"]);\n  return $wpdb->get_results($wpdb->prepare("SELECT * FROM wp_posts WHERE ID = %d", $id));\n}\n',
    });

    const py = await checkPolyglotDoc(lsp, {
      uri: 'file:///workspace/m3-handler.py',
      languageId: 'python',
      codePrefix: 'python:',
      vulnText: 'from flask import request\ndef get_user(cursor):\n    uid = request.args.get("id")\n    cursor.execute(f"SELECT * FROM users WHERE id = {uid}")\n',
      cleanText: 'from flask import request\ndef get_user(cursor):\n    uid = request.args.get("id")\n    cursor.execute("SELECT * FROM users WHERE id = %s", (uid,))\n',
    });

    lsp.send({ jsonrpc: '2.0', id: 2, method: 'shutdown', params: null });
    await lsp.nextMatching((m) => m.id === 2, 'shutdown');
    lsp.send({ jsonrpc: '2.0', method: 'exit', params: null });
    const exitCode = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('LSP exit timeout')), 4000);
      child.once('exit', (code) => { clearTimeout(timer); resolve(code); });
    });

    const latencyPassed = js10kOpenMs < maxLatencyMs && js10kIncrementalMs < maxLatencyMs && php.openMs < maxLatencyMs && py.openMs < maxLatencyMs;
    if (!latencyPassed) throw new Error(`LSP latency >= ${maxLatencyMs}ms (open=${js10kOpenMs}ms, inc=${js10kIncrementalMs}ms)`);
    if (exitCode !== 0) throw new Error(`LSP exited with non-zero status ${exitCode}`);

    return {
      passed: true,
      serverName,
      textDocumentSync,
      js10kLines: jsDoc.lineCount,
      js10kOpenMs,
      js10kOpenDiagnostics: openDiags.length,
      js10kOpenCodes: openCodes,
      js10kIncrementalMs,
      js10kIncrementalDiagnostics: incDiags.length,
      js10kIncrementalCodes: incCodes,
      jsIncrementalDeltaVerified,
      phpOpenMs: php.openMs,
      phpVulnDiagnostics: php.vulnCount,
      phpCleanDiagnostics: php.cleanCount,
      pyOpenMs: py.openMs,
      pyVulnDiagnostics: py.vulnCount,
      pyCleanDiagnostics: py.cleanCount,
      exitCode,
    };
  } finally {
    if (!child.killed && child.exitCode === null) child.kill('SIGKILL');
  }
}

export function runApplianceDoctorCheck() {
  for (const name of ['SOVEREIGN_PROFILE', 'enforceAirgapPolicy', 'auditApplianceManifests', 'evaluateSovereignSla']) {
    if (!(name in sovereignAppliance)) throw new Error(`sovereign-appliance.js missing export "${name}"`);
  }
  const airgapGood = sovereignAppliance.enforceAirgapPolicy({ GATETEST_AIRGAP: '1', GATETEST_NO_TELEMETRY: '1' });
  const airgapBad = sovereignAppliance.enforceAirgapPolicy({ HTTPS_PROXY: 'http://egress.invalid:8080', GATETEST_ENFORCE_STANDING: '0' });
  const airgapPolicyOk = airgapGood.ok === true && airgapGood.effectiveEnv.GATETEST_AIRGAP === '1'
    && airgapGood.effectiveEnv.GATETEST_OFFLINE === '1' && airgapGood.effectiveEnv.GATETEST_NO_TELEMETRY === '1'
    && airgapGood.effectiveEnv.GATETEST_ENFORCE_STANDING === '1';
  const airgapNegativeControlBlocked = airgapBad.ok === false && airgapBad.violations.length >= 2 && airgapBad.effectiveEnv.HTTPS_PROXY === undefined;

  const composeYaml = readUtf8Atomic(path.join(ROOT, 'infra/appliance/docker-compose.sovereign.yml'));
  const systemdUnit = readUtf8Atomic(path.join(ROOT, 'infra/appliance/gatetest-appliance.service'));
  const manifestAudit = sovereignAppliance.auditApplianceManifests({ composeYaml, systemdUnit });
  const applianceManifestsOk = manifestAudit.ok === true && manifestAudit.findings.length === 0;

  const slaGood = sovereignAppliance.evaluateSovereignSla({ standing: { enforced: true }, results: [] }, { airgap: true });
  const slaBad = sovereignAppliance.evaluateSovereignSla({
    standing: { enforced: true },
    results: [{ module: 'probe', checks: [{ name: 'probe:noisy', passed: false, severity: 'error', standing: 'unproven' }] }],
  }, { airgap: true });
  const sovereignSlaControlsOk = slaGood.ok === true && slaBad.ok === false;

  const { publicKeyPem, privateKeyPem, keyId } = generateAttestationKeypair();
  const commitSha = 'a'.repeat(40);
  const envelope = createMergeAttestation(
    { passed: true, gateStatus: 'PASSED', standing: { enforced: true }, results: [] },
    privateKeyPem,
    { repo: 'sovereign/m3-doctor', commitSha, airgap: true, projectRoot: ROOT },
  );
  const verified = verifyMergeAttestation(envelope, publicKeyPem, { repo: 'sovereign/m3-doctor', commitSha, requireVerdict: 'PASSED' });
  const tamperedPayload = Buffer.from(envelope.payload, 'base64');
  tamperedPayload[0] ^= 0x01;
  const tamperedRes = verifyMergeAttestation({ ...envelope, payload: tamperedPayload.toString('base64') }, publicKeyPem, { repo: 'sovereign/m3-doctor', commitSha });
  const ed25519RoundTripVerified = verified.ok === true && verified.status === 'verified' && verified.keyId === keyId;
  const ed25519TamperRejected = tamperedRes.ok === false && tamperedRes.status === 'invalid';

  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-m3-aibom-'));
  let aibom;
  let aibomSummary;
  try {
    fs.writeFileSync(path.join(fixtureDir, 'package.json'), JSON.stringify({ name: 'm3-aibom-fixture', dependencies: { '@modelcontextprotocol/sdk': '^1.0.0' } }), 'utf8');
    fs.writeFileSync(path.join(fixtureDir, '.mcp.json'), JSON.stringify({ mcpServers: { gatetest: { command: 'gatetest-mcp' } } }), 'utf8');
    fs.writeFileSync(path.join(fixtureDir, 'AGENTS.md'), '# Sovereign Agent Rules\n', 'utf8');
    aibom = generateAibom(fixtureDir, { timestamp: '2026-11-27T00:00:00.000Z' });
    aibomSummary = summarizeAibom(aibom);
  } finally {
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  }
  const aibomOk = aibom.bomFormat === 'CycloneDX' && aibom.specVersion === '1.6'
    && aibomSummary.aiPackages >= 1 && aibomSummary.mcpServers >= 1 && aibomSummary.agentInstructions >= 1;

  const vscodeDir = path.join(ROOT, 'integrations/vscode');
  const vsixPkg = JSON.parse(readUtf8Atomic(path.join(vscodeDir, 'package.json')));
  const vsixMain = readUtf8Atomic(path.join(vscodeDir, vsixPkg.main || 'extension.js'));
  const vsixManifestOk = Boolean(vsixPkg.name && vsixPkg.publisher && vsixPkg.version && vsixPkg.engines?.vscode)
    && vsixPkg.contributes?.configuration?.properties?.['gatetest.airgap']?.default === true
    && vsixMain.includes('GATETEST_AIRGAP');
  const vsixAudit = auditIdeExtensionDir(vscodeDir);
  const vsixAuditClean = vsixAudit.ok === true && vsixAudit.status === 'clean';
  const vsixBufA = buildVsixBuffer(vscodeDir);
  const vsixBufB = buildVsixBuffer(vscodeDir);
  const vsixEntries = readZipEntryNames(vsixBufA);
  const vsixDeterministic = vsixBufA.equals(vsixBufB)
    && ['[Content_Types].xml', 'extension.vsixmanifest', 'extension/package.json', 'extension/extension.js'].every((e) => vsixEntries.includes(e));

  const passed = airgapPolicyOk && airgapNegativeControlBlocked && applianceManifestsOk && sovereignSlaControlsOk
    && ed25519RoundTripVerified && ed25519TamperRejected && aibomOk && vsixManifestOk && vsixAuditClean && vsixDeterministic;

  return {
    passed,
    airgapPolicyOk,
    airgapNegativeControlBlocked,
    applianceManifestsOk,
    sovereignSlaControlsOk,
    ed25519RoundTripVerified,
    ed25519TamperRejected,
    aibomSpecVersion: aibom.specVersion,
    aibomComponents: aibomSummary.totalComponents,
    vsixManifestOk,
    vsixAuditClean,
    vsixDeterministic,
    vsixBytes: vsixBufA.length,
  };
}

export async function verifyM3Surfaces(opts = {}) {
  const started = performance.now();
  const lsp = await runLspSurfaceCheck(opts);
  const applianceDoctor = runApplianceDoctorCheck();
  let commitSha = 'unknown';
  try {
    commitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  } catch (err) {
    void err;
  }
  return {
    schemaVersion: 1,
    milestone: 'M3.1+M3.2',
    generatedAt: new Date().toISOString(),
    commitSha,
    passed: Boolean(lsp.passed && applianceDoctor.passed),
    thresholds: { lspMaxLatencyMs: Number(opts.maxLatencyMs || LSP_MAX_LATENCY_MS) },
    checks: { lsp, applianceDoctor },
    durationMs: roundMs(performance.now() - started),
  };
}

async function main() {
  const argv = process.argv.slice(2);
  let out = null;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out' && argv[i + 1]) { out = argv[i + 1]; i += 1; }
    else if (argv[i] === '--json') json = true;
  }
  const report = await verifyM3Surfaces();
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  if (out) {
    const outPath = path.isAbsolute(out) ? out : path.join(ROOT, out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, serialized, 'utf8');
  }
  if (json) {
    process.stdout.write(serialized);
  } else {
    const { lsp, applianceDoctor: doc } = report.checks;
    process.stdout.write(
      `[M3 Surfaces Proof] passed=${report.passed} (${report.durationMs}ms)\n`
      + `  LSP 10k JS: open=${lsp.js10kOpenMs}ms (${lsp.js10kOpenDiagnostics} diags) | incremental=${lsp.js10kIncrementalMs}ms (${lsp.js10kIncrementalDiagnostics} diags, delta=${lsp.jsIncrementalDeltaVerified})\n`
      + `  LSP polyglot: php=${lsp.phpOpenMs}ms (vuln=${lsp.phpVulnDiagnostics}, clean=${lsp.phpCleanDiagnostics}) | py=${lsp.pyOpenMs}ms (vuln=${lsp.pyVulnDiagnostics}, clean=${lsp.pyCleanDiagnostics}) | exit=${lsp.exitCode}\n`
      + `  Appliance doctor: airgap=${doc.airgapPolicyOk}, ed25519=${doc.ed25519RoundTripVerified}, aibom=CycloneDX ${doc.aibomSpecVersion} (${doc.aibomComponents} components), vsix=${doc.vsixManifestOk && doc.vsixDeterministic} (${doc.vsixBytes}B)\n`,
    );
    if (out) process.stdout.write(`  Artifact: ${out}\n`);
  }
  if (!report.passed) process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    process.stderr.write(`[verify-m3-surfaces] FAIL: ${err?.message || String(err)}\n`);
    process.exit(1);
  });
}
