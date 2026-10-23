'use strict';

/**
 * Move 17 — the MCP server writes nothing into the checkout it scans.
 *
 * Measured 2026-10-15 before this fix: one `scan_local` (suite quick) over a
 * fresh fixture created eight files under `<checkout>/.gatetest/` — reports,
 * scan history, ETA history and both memory stores. The CLI had had
 * `--no-artifacts` since C22; this surface never used it.
 *
 * The real server, over its real stdio JSON-RPC transport — not a handler
 * import — so the test exercises exactly what an MCP client starts. The
 * absolute-GATETEST_REPORT_DIR case is the positive control: it proves the
 * scan does write when it is allowed to, so the "zero files" assertion is
 * not a blind probe.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const SERVER = path.join(__dirname, '..', 'bin', 'gatetest-mcp.mjs');

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-m17-mcp-'));
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"m17-mcp","version":"1.0.0"}\n');
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'a.js'), 'module.exports = (a, b) => a + b;\n');
  return root;
}

function walk(dir, base = dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    out.push(path.relative(base, p).split(path.sep).join('/') + (e.isDirectory() ? '/' : ''));
    if (e.isDirectory()) walk(p, base, out);
  }
  return out;
}

/**
 * Start the server, run `calls` (tools/call requests) one after another,
 * return their results and the server's stderr. Newline-delimited JSON-RPC,
 * which is what the SDK's stdio transport speaks.
 */
function withServer(env, calls) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const pending = new Map();
    let nextId = 1;
    const timer = setTimeout(() => { child.kill(); reject(new Error(`MCP server timed out; stderr:\n${stderr}`)); }, 240000);

    child.stderr.on('data', (d) => { stderr += d; });
    child.stdout.on('data', (d) => {
      stdout += d;
      let nl;
      while ((nl = stdout.indexOf('\n')) !== -1) {
        const line = stdout.slice(0, nl).trim();
        stdout = stdout.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
      }
    });
    child.on('error', reject);

    const request = (method, params) => new Promise((res) => {
      const id = nextId++;
      pending.set(id, res);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

    (async () => {
      await request('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'm17-test', version: '0' } });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      const results = [];
      for (const [name, args] of calls) results.push(await request('tools/call', { name, arguments: args }));
      clearTimeout(timer);
      child.stdin.end();
      child.kill();
      resolve({ results, stderr });
    })().catch((err) => { clearTimeout(timer); child.kill(); reject(err); });
  });
}

function serverEnv(extra = {}) {
  const env = { ...process.env, GATETEST_NO_TELEMETRY: '1', ...extra };
  for (const k of ['GATETEST_REPORT_DIR', 'GATETEST_NO_ARTIFACTS']) if (!(k in extra)) delete env[k];
  return env;
}

describe('MCP server — writes nothing into the scanned checkout', () => {
  it('scan_local and run_module leave the fixture byte-identical, and the startup line says so', async () => {
    const root = fixture();
    try {
      const before = walk(root);
      const { results, stderr } = await withServer(serverEnv(), [
        ['scan_local', { path: root, suite: 'quick' }],
        ['run_module', { module: 'syntax', path: root }],
      ]);
      for (const r of results) {
        assert.equal(r.error, undefined, JSON.stringify(r.error));
        assert.notEqual(r.result.isError, true, r.result.content.map((c) => c.text).join('\n'));
      }
      assert.match(results[0].result.content[0].text, /quick|PASSED|BLOCKED/i, 'the scan actually ran');
      assert.deepEqual(walk(root), before, 'files created inside the checkout by MCP tools');
      assert.match(stderr, /scans write nothing into the checkout/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('control: an ABSOLUTE GATETEST_REPORT_DIR on the server receives the reports — and the checkout still gets none', async () => {
    const root = fixture();
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-m17-mcp-out-'));
    try {
      const before = walk(root);
      const { stderr } = await withServer(serverEnv({ GATETEST_REPORT_DIR: out }), [['scan_local', { path: root, suite: 'quick' }]]);
      assert.ok(walk(out).includes('gatetest-report-latest.json'), `control: the scan writes when allowed (got ${walk(out).join(', ')})`);
      assert.deepEqual(walk(root), before);
      assert.match(stderr, /scan reports go to /);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(out, { recursive: true, force: true });
    }
  });
});
