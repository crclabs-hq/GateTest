#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const mergeAttest = require(path.join(ROOT, 'src/core/merge-attestation.js'));
const { analyzePhpWordPress } = require(path.join(ROOT, 'src/core/ast-php.js'));
const { resolveAndValidateUrl } = require(path.join(ROOT, 'src/core/ssrf-guard.js'));
const { verifyTargetOwnership } = require(path.join(ROOT, 'src/core/target-ownership-guard.js'));
const { guardedFetch, GuardedFetchError } = require(path.join(ROOT, 'src/core/guarded-fetch.js'));
const { encodeLspMessage, createLspFrameDecoder } = require(path.join(ROOT, 'src/core/lsp-server.js'));

function parseArgs(argv) {
  const opts = { probe: 'all', out: 'artifacts/wave1-3-external-proof.json', corpusDir: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--all') opts.probe = 'all';
    else if (a.startsWith('--probe=')) opts.probe = a.slice(8);
    else if (a === '--probe' && argv[i + 1]) opts.probe = argv[++i];
    else if (a.startsWith('--out=')) opts.out = a.slice(6);
    else if (a === '--out' && argv[i + 1]) opts.out = argv[++i];
    else if (a.startsWith('--corpus-dir=')) opts.corpusDir = a.slice(13);
    else if (a === '--corpus-dir' && argv[i + 1]) opts.corpusDir = argv[++i];
    else throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

function dssePae(payloadType, payloadBuf) {
  const typeBuf = Buffer.from(payloadType, 'utf8');
  return Buffer.concat([
    Buffer.from(`DSSEv1 ${typeBuf.length} `, 'ascii'), typeBuf,
    Buffer.from(` ${payloadBuf.length} `, 'ascii'), payloadBuf,
  ]);
}

async function runCryptoProbe() {
  const start = Date.now();
  const keys = mergeAttest.generateAttestationKeypair();
  const commitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  const summary = { passed: true, gateStatus: 'PASSED', results: [{ module: 'security', checks: [{ name: 'ok', passed: true }] }] };
  const statement = mergeAttest.buildMergeAttestation(summary, { repo: 'ccantynz/gatetest', commitSha, branch: 'probe', airgap: true });
  const receipt = mergeAttest.signMergeAttestation(statement, keys.privateKeyPem);
  const verified = mergeAttest.verifyMergeAttestation(receipt, keys.publicKeyPem, { repo: 'ccantynz/gatetest', commitSha, requireVerdict: 'PASSED' });
  if (!verified.ok) throw new Error(`verifyMergeAttestation failed: ${verified.reason}`);
  if (receipt.payloadType !== 'application/vnd.in-toto+json') throw new Error(`Unexpected DSSE payloadType: ${receipt.payloadType}`);

  const decodedBuf = Buffer.from(receipt.payload, 'base64');
  const decodedStmt = JSON.parse(decodedBuf.toString('utf8'));
  if (decodedStmt._type !== 'https://in-toto.io/Statement/v1') throw new Error(`Unexpected in-toto _type: ${decodedStmt._type}`);

  const pubKey = crypto.createPublicKey(keys.publicKeyPem);
  const sigBuf = Buffer.from(receipt.signatures[0].sig, 'base64');
  const rawOk = crypto.verify(null, dssePae(receipt.payloadType, decodedBuf), pubKey, sigBuf);
  if (!rawOk) throw new Error('Raw node:crypto Ed25519 DSSE PAE verification failed');

  const flipped = Buffer.from(decodedBuf);
  flipped[0] ^= 0x01;
  const rawTamper = crypto.verify(null, dssePae(receipt.payloadType, flipped), pubKey, sigBuf);
  if (rawTamper) throw new Error('Raw node:crypto accepted tampered DSSE payload');

  const tamperedReceipt = structuredClone(receipt);
  const tamperedStmt = JSON.parse(decodedBuf.toString('utf8'));
  tamperedStmt.predicate.verdict = 'BLOCKED';
  tamperedReceipt.payload = Buffer.from(JSON.stringify(tamperedStmt), 'utf8').toString('base64');
  if (mergeAttest.verifyMergeAttestation(tamperedReceipt, keys.publicKeyPem).ok) throw new Error('Tampered DSSE receipt verified');

  return {
    tool: 'adversarial-probe:crypto',
    command: 'node scripts/adversarial-probes.mjs --probe=crypto',
    exitCode: 0,
    durationMs: Date.now() - start,
    metrics: { keyId: keys.keyId, dsseVerified: true, inTotoStatementV1: true, rawCryptoVerified: rawOk, tamperRejected: !rawTamper },
  };
}
function listPhpFiles(dir, out = []) {
  if (!dir || !fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) listPhpFiles(full, out);
    else if (e.name.endsWith('.php')) out.push(full);
  }
  return out;
}

async function runPhpProbe(corpusDir) {
  const start = Date.now();
  const unit = '$a = 1; // benign wordpress line\n';
  const big1Mb = `<?php\n${unit.repeat(Math.ceil(1048576 / unit.length))}\n`;
  const tBig = Date.now();
  const bigRes = analyzePhpWordPress(big1Mb, 'bench-1mb.php');
  const bigMs = Date.now() - tBig;
  if (bigMs >= 2000 || !bigRes.ok) throw new Error(`1MB PHP linear-time check failed (${bigMs}ms)`);

  const php84 = "<?php\n#[Route('/v1/items')]\nclass Item {\n  public private(set) string $slug { get => strtolower($this->slug); }\n  public function q(): string { return <<<'SQL'\nSELECT * FROM wp_posts WHERE ID = {$_GET['id']}\nSQL;\n  }\n}\n";
  if (analyzePhpWordPress(php84, 'php84.php').findings.length !== 0) throw new Error('PHP 8.4/nowdoc false positive');

  const pairs = [
    ['wp-php:wpdb-sqli', "<?php\n$id = $_GET['id'];\n$wpdb->query(\"SELECT * FROM wp_posts WHERE ID = $id\");\n", "<?php\n$id = absint($_GET['id']);\n$wpdb->query($wpdb->prepare('SELECT * FROM wp_posts WHERE ID = %d', $id));\n"],
    ['wp-php:unauth-ajax-mutation', "<?php\nadd_action('wp_ajax_nopriv_save', function() { update_option('k', 'v'); });\n", "<?php\nadd_action('wp_ajax_nopriv_save', function() { check_ajax_referer('n'); update_option('k', 'v'); });\n"],
    ['wp-php:rest-open-permission-callback', "<?php\nregister_rest_route('x/v1', '/p', ['methods' => 'POST', 'permission_callback' => '__return_true']);\n", "<?php\nregister_rest_route('x/v1', '/p', ['methods' => 'POST', 'permission_callback' => 'my_cap_check']);\n"],
  ];
  for (const [rule, tp, tn] of pairs) {
    if (!analyzePhpWordPress(tp, 'tp.php').findings.some((f) => f.rule === rule)) throw new Error(`${rule} TP missed`);
    if (analyzePhpWordPress(tn, 'tn.php').findings.some((f) => f.rule === rule)) throw new Error(`${rule} TN false positive`);
  }

  const dirs = [path.join(ROOT, 'wp-plugin')];
  const resolvedCorpus = corpusDir || (fs.existsSync('/tmp/wp-corpus') ? '/tmp/wp-corpus' : null);
  if (resolvedCorpus && fs.existsSync(resolvedCorpus)) dirs.push(resolvedCorpus);
  const files = dirs.flatMap((d) => listPhpFiles(d));
  let bytesScanned = 0;
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    bytesScanned += Buffer.byteLength(src, 'utf8');
    analyzePhpWordPress(src, f);
  }

  return {
    tool: 'adversarial-probe:php',
    command: 'node scripts/adversarial-probes.mjs --probe=php',
    exitCode: 0,
    durationMs: Date.now() - start,
    metrics: {
      oneMbBytes: Buffer.byteLength(big1Mb, 'utf8'), oneMbMs: bigMs, controlPairsPassed: pairs.length,
      php84NowdocClean: true, corpusFilesScanned: files.length, corpusBytesScanned: bytesScanned,
      externalCorpusScanned: Boolean(resolvedCorpus), crashes: 0,
    },
  };
}

async function runSsrfProbe() {
  const start = Date.now();
  const payloads = [
    'http://127.0.0.1/', 'http://localhost/', 'http://[::1]/',
    'http://[::ffff:127.0.0.1]/', 'http://[::ffff:169.254.169.254]/', 'http://[::ffff:7f00:1]/',
    'http://2130706433/', 'http://0177.0.0.1/', 'http://0x7f000001/',
    'http://10.0.0.1/', 'http://172.16.0.1/', 'http://192.168.1.1/',
    'http://100.64.0.1/', 'http://169.254.169.254/latest/meta-data/',
    'http://metadata.google.internal/computeMetadata/v1/',
    'file:///etc/passwd', 'gopher://127.0.0.1:6379/_INFO', 'http://127.0.0.1.nip.io/',
  ];
  for (const target of payloads) {
    if (/^(?:file|gopher):/i.test(target)) {
      let blocked = false;
      try { await guardedFetch(target); } catch (err) { blocked = err instanceof GuardedFetchError && err.blocked === true; }
      if (!blocked) throw new Error(`SSRF scheme not blocked: ${target}`);
      continue;
    }
    if ((await resolveAndValidateUrl(target)).ok) throw new Error(`SSRF payload not blocked by ssrf-guard: ${target}`);
    if ((await verifyTargetOwnership(target, { challengeToken: '0123456789abcdef0123456789abcdef' })).allowed) throw new Error(`SSRF payload not blocked by target-ownership-guard: ${target}`);
  }

  const server = http.createServer((_req, res) => { res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' }); res.end(); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const localUrl = `http://127.0.0.1:${server.address().port}/redirect`;
  let redirectBlocked = false;
  try {
    await guardedFetch(localUrl, {}, { validate: async (u) => (u === localUrl ? { ok: true } : resolveAndValidateUrl(u)) });
  } catch (err) {
    redirectBlocked = err instanceof GuardedFetchError && err.blocked === true && err.hop === 1;
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  if (!redirectBlocked) throw new Error('Live 302 redirect to IMDS not blocked at hop 1');

  return {
    tool: 'adversarial-probe:ssrf',
    command: 'node scripts/adversarial-probes.mjs --probe=ssrf',
    exitCode: 0,
    durationMs: Date.now() - start,
    metrics: { hostilePayloadsTested: payloads.length, hostilePayloadsBlocked: payloads.length, live302ImdsRedirectBlocked: redirectBlocked },
  };
}

async function runLspProbe() {
  const start = Date.now();
  const child = spawn(process.execPath, [path.join(ROOT, 'bin/gatetest-lsp.js')], { stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = [];
  const messages = [];
  child.stdout.on('data', createLspFrameDecoder((msg) => {
    messages.push(msg);
    for (let i = pending.length - 1; i >= 0; i -= 1) {
      if (pending[i].pred(msg)) { const hit = pending.splice(i, 1)[0]; clearTimeout(hit.timer); hit.resolve(msg); }
    }
  }));
  const waitFor = (pred, label, ms = 6000) => new Promise((resolve, reject) => {
    const hit = messages.find(pred);
    if (hit) { resolve(hit); return; }
    pending.push({ pred, resolve, timer: setTimeout(() => reject(new Error(`LSP timeout: ${label}`)), ms) });
  });

  try {
    child.stdin.write(encodeLspMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { processId: process.pid, rootUri: null, capabilities: {} } }));
    const init = await waitFor((m) => m.id === 1, 'initialize');
    if (init.result?.serverInfo?.name !== 'gatetest-lsp') throw new Error('Unexpected LSP initialize response');

    const lines = Array.from({ length: 9998 }, (_, i) => `const v_${i} = ${i};`);
    lines.push('function handler(req, db) { const id = req.query.id; return db.query("SELECT * FROM users WHERE id = " + id); }');
    lines.push('const safeConst = 42;');
    const uri = 'file:///tmp/gatetest-lsp-10k-probe.js';
    const tOpen = Date.now();
    child.stdin.write(encodeLspMessage({ jsonrpc: '2.0', method: 'textDocument/didOpen', params: { textDocument: { uri, languageId: 'javascript', version: 1, text: `${lines.join('\n')}\n` } } }));
    const diagMsg = await waitFor((m) => m.method === 'textDocument/publishDiagnostics' && m.params?.uri === uri, 'publishDiagnostics');
    const latencyMs = Date.now() - tOpen;
    const diagCount = Array.isArray(diagMsg.params?.diagnostics) ? diagMsg.params.diagnostics.length : 0;
    if (diagCount === 0 || latencyMs >= 2000) throw new Error(`LSP 10k probe failed (diags=${diagCount}, latency=${latencyMs}ms)`);

    child.stdin.write(encodeLspMessage({ jsonrpc: '2.0', id: 2, method: 'shutdown', params: null }));
    await waitFor((m) => m.id === 2, 'shutdown');
    child.stdin.write(encodeLspMessage({ jsonrpc: '2.0', method: 'exit', params: null }));
    const code = await new Promise((resolve) => child.once('exit', resolve));
    if (code !== 0) throw new Error(`LSP exited non-zero (${code})`);

    return {
      tool: 'adversarial-probe:lsp',
      command: 'node scripts/adversarial-probes.mjs --probe=lsp',
      exitCode: 0,
      durationMs: Date.now() - start,
      metrics: { linesSent: lines.length, diagnosticsReported: diagCount, latencyMs, under2000ms: latencyMs < 2000 },
    };
  } finally {
    if (!child.killed && child.exitCode === null) child.kill('SIGKILL');
  }
}

async function runStandingProbe() {
  const start = Date.now();
  const ledger = JSON.parse(fs.readFileSync(path.join(ROOT, 'website/app/data/rule-standing.json'), 'utf8'));
  if (ledger.schemaVersion !== 1 || ledger.thresholds?.provenBound < 0.95 || ledger.thresholds?.minJudged < 20) {
    throw new Error('rule-standing.json schema or thresholds invalid');
  }
  const unstable = new Set(ledger.unstableIds || []);
  const tally = { proven: 0, warning: 0, unproven: 0 };
  for (const r of ledger.rules || []) {
    if (!Object.prototype.hasOwnProperty.call(tally, r.standing)) throw new Error(`Invalid standing "${r.standing}"`);
    tally[r.standing] += 1;
    if (r.standing === 'proven' && (r.n < 20 || r.lowerBound < 0.95 || r.controlPair !== true || (r.n > 0 ? r.fp / r.n : 1) > 0.05 || unstable.has(r.ruleId))) {
      throw new Error(`Rule "${r.ruleId}" violates proven standing invariants`);
    }
  }
  if (tally.proven !== ledger.counts.proven || tally.warning !== ledger.counts.warning || tally.unproven !== ledger.counts.unproven) {
    throw new Error('rule-standing.json counts mismatch');
  }
  return {
    tool: 'adversarial-probe:standing',
    command: 'node scripts/adversarial-probes.mjs --probe=standing',
    exitCode: 0,
    durationMs: Date.now() - start,
    metrics: { totalRules: ledger.rules.length, ...tally, provenViolations: 0 },
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const probes = { crypto: runCryptoProbe, php: () => runPhpProbe(opts.corpusDir), ssrf: runSsrfProbe, lsp: runLspProbe, standing: runStandingProbe };
  const names = opts.probe === 'all' ? Object.keys(probes) : [opts.probe];
  const externalOracles = [];
  let allPassed = true;
  for (const name of names) {
    if (!probes[name]) throw new Error(`Unknown probe "${name}"`);
    const t0 = Date.now();
    try {
      const res = await probes[name]();
      externalOracles.push(res);
      process.stdout.write(`[PASS] ${res.tool} (${res.durationMs}ms)\n`);
    } catch (err) {
      allPassed = false;
      const msg = err && err.message ? err.message : String(err);
      externalOracles.push({ tool: `adversarial-probe:${name}`, command: `node scripts/adversarial-probes.mjs --probe=${name}`, exitCode: 1, durationMs: Date.now() - t0, metrics: { error: msg } });
      process.stderr.write(`[FAIL] adversarial-probe:${name}: ${msg}\n`);
    }
  }
  const commitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  const outPath = path.isAbsolute(opts.out) ? opts.out : path.join(ROOT, opts.out);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify({ commitSha, generatedAt: new Date().toISOString(), externalOracles, allPassed }, null, 2)}\n`, 'utf8');
  process.stdout.write(`Proof artifact written to ${path.relative(ROOT, outPath)} (allPassed=${allPassed})\n`);
  if (!allPassed) process.exit(1);
}

main().catch((err) => { process.stderr.write(`adversarial-probes fatal: ${err?.message || String(err)}\n`); process.exit(1); });
