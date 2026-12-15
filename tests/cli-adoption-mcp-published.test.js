'use strict';
/**
 * The PUBLISHED shape of the MCP server: @gatetest/mcp-server's launcher next
 * to a @gatetest/cli copy that has no `packages/` directory (the root package
 * ships bin/ src/ lib/ only). serverInfo.version must be the MCP package's own
 * version, supplied by the launcher; check_health shows the engine version.
 * Also pins the browser-skip detection for both check shapes.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.join(__dirname, '..');
const MCP_PKG = require('../packages/mcp-server/package.json');
const ENGINE = require('../package.json');

function installLayout() {
  if (!fs.existsSync(path.join(ROOT, 'dist', 'gatetest-mcp.mjs'))) {
    const built = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'build-dist.mjs')], { cwd: ROOT, encoding: 'utf8', timeout: 60_000 });
    assert.strictEqual(built.status, 0, `build-dist failed:\n${built.stdout}\n${built.stderr}`);
  }
  const base = makeTempDir('gt-published-');
  const cli = path.join(base, 'node_modules', '@gatetest', 'cli');
  const mcp = path.join(base, 'node_modules', '@gatetest', 'mcp-server');
  fs.cpSync(path.join(ROOT, 'dist'), path.join(cli, 'dist'), { recursive: true });
  fs.mkdirSync(path.join(cli, 'lib'), { recursive: true });
  for (const name of fs.readdirSync(path.join(ROOT, 'lib')).filter((f) => f.endsWith('.json'))) {
    fs.copyFileSync(path.join(ROOT, 'lib', name), path.join(cli, 'lib', name));
  }
  fs.cpSync(path.join(ROOT, 'data'), path.join(cli, 'data'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'package.json'), path.join(cli, 'package.json'));
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(cli, 'node_modules'), 'dir');
  fs.mkdirSync(path.join(mcp, 'bin'), { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'packages', 'mcp-server', 'bin', 'server.mjs'), path.join(mcp, 'bin', 'server.mjs'));
  fs.copyFileSync(path.join(ROOT, 'packages', 'mcp-server', 'package.json'), path.join(mcp, 'package.json'));
  return { base, cli, launcher: path.join(mcp, 'bin', 'server.mjs') };
}

test('published layout: launcher supplies the MCP package version; check_health shows the engine version', async () => {
  const { base, cli, launcher } = installLayout();
  assert.ok(!fs.existsSync(path.join(cli, 'packages')), 'precondition: no packages/ beside the engine');
  assert.ok(!fs.existsSync(path.join(cli, 'src')), 'precondition: compiled layout has zero src/');
  assert.ok(!fs.existsSync(path.join(cli, 'bin')), 'precondition: compiled layout has zero bin/');
  assert.ok(!fs.existsSync(path.join(base, 'packages')));
  const out = await new Promise((resolve, reject) => {
    const env = { PATH: process.env.PATH, GATETEST_NO_TELEMETRY: '1', TMPDIR: process.env.TMPDIR };
    const child = spawn(process.execPath, [launcher], { cwd: base, env });
    let buf = '';
    let errBuf = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error(`timeout: ${buf.slice(0, 300)} stderr: ${errBuf.slice(0, 300)}`)); }, 40000);
    child.stderr.on('data', (b) => { errBuf += b; });
    child.on('exit', (code) => {
      if (!/"id":2/.test(buf)) { clearTimeout(timer); reject(new Error(`child exited ${code} before replying: ${errBuf.slice(0, 400)}`)); }
    });
    child.stdout.on('data', (b) => {
      buf += b;
      if (/"id":2/.test(buf) && /"id":1/.test(buf)) { clearTimeout(timer); child.kill(); resolve(buf); }
    });
    const send = (o) => child.stdin.write(`${JSON.stringify(o)}\n`);
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'check_health', arguments: {} } });
  });
  const byId = {};
  for (const l of out.split('\n')) { try { const m = JSON.parse(l); if (m.id) byId[m.id] = m; } catch { /* partial */ } }
  assert.notStrictEqual(MCP_PKG.version, ENGINE.version);
  assert.strictEqual(byId[1].result.serverInfo.version, MCP_PKG.version);
  const text = byId[2].result.content[0].text;
  assert.ok(text.includes(`Engine version: ${ENGINE.version}`), text.slice(0, 200));
  assert.ok(!/not reported by this launcher/.test(text));
});

test('browser-skip detection: explicit notChecked marker and the legacy names both count; a normal check does not', async () => {
  const { isBrowserSkipCheck } = await import(pathToFileURL(path.join(ROOT, 'bin', 'gatetest-mcp.mjs')).href);
  assert.strictEqual(isBrowserSkipCheck({ name: 'whatever', notChecked: true }), true);
  assert.strictEqual(isBrowserSkipCheck({ name: 'a:playwright-missing' }), true);
  assert.strictEqual(isBrowserSkipCheck({ name: 'a:browser-launch' }), true);
  assert.strictEqual(isBrowserSkipCheck({ name: 'a:headers', severity: 'warning' }), false);
  assert.strictEqual(isBrowserSkipCheck({ name: 'x', notChecked: false }), false);
});
