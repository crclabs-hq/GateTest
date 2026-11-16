'use strict';
/**
 * Adoption audit defects 9, 10 and the MCP half of 7, against the real stdio
 * server on a temp repository:
 *   - serverInfo.version is the MCP package's own version, not the engine's;
 *     check_health shows the engine version separately.
 *   - scan_local leaks no `fatal: no such path ... in HEAD` to stderr when a
 *     finding sits in a file git does not track (control: the finding exists).
 *   - check_health names no model id.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const BIN = path.join(__dirname, '..', 'bin', 'gatetest-mcp.mjs');
const MCP_PKG = require('../packages/mcp-server/package.json');
const ENGINE = require('../package.json');

function repoWithUntrackedFinding() {
  const dir = makeTempDir('gt-mcp-');
  const g = (a) => execFileSync('git', a, { cwd: dir, stdio: 'ignore' });
  g(['init', '-q']);
  fs.writeFileSync(path.join(dir, 'a.js'), 'const a = 1;\n');
  fs.writeFileSync(path.join(dir, 'package.json'), '{}');
  g(['add', '-A']);
  g(['-c', 'user.email=a@b.c', '-c', 'user.name=n', 'commit', '-qm', 'init']);
  fs.writeFileSync(path.join(dir, 'gatetest-scan.js'), 'const k = "AKIAABCDEFGHIJKLMNOP"; eval(process.argv[2]);\n');
  return dir;
}

function talk(dir, extraEnv) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN], {
      cwd: dir,
      env: { PATH: process.env.PATH, GATETEST_NO_TELEMETRY: '1', TMPDIR: process.env.TMPDIR, ...(extraEnv || {}) },
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error(`timeout; stdout=${out.slice(0, 300)}`)); }, 50000);
    child.stdout.on('data', (b) => {
      out += b;
      if (/"id":3/.test(out) && /"id":2/.test(out) && /"id":1/.test(out)) {
        clearTimeout(timer);
        child.kill();
        const byId = {};
        for (const line of out.split('\n')) { try { const m = JSON.parse(line); if (m.id) byId[m.id] = m; } catch { /* partial line */ } }
        resolve({ byId, err });
      }
    });
    child.stderr.on('data', (b) => { err += b; });
    const send = (o) => child.stdin.write(`${JSON.stringify(o)}\n`);
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'scan_local', arguments: { path: dir } } });
    send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'check_health', arguments: {} } });
  });
}

test('MCP server: own version, engine version in check_health, quiet stderr, vendor-neutral', async () => {
  assert.notStrictEqual(MCP_PKG.version, ENGINE.version, 'precondition: the two packages version separately');
  // The launcher supplies the package version (see cli-adoption-mcp-published.test.js).
  const { byId, err } = await talk(repoWithUntrackedFinding(), { GATETEST_MCP_PACKAGE_VERSION: MCP_PKG.version });
  assert.strictEqual(byId[1].result.serverInfo.version, MCP_PKG.version);
  const health = byId[3].result.content[0].text;
  assert.ok(health.includes(`Engine version: ${ENGINE.version}`), health.slice(0, 300));
  assert.ok(health.includes(`v${MCP_PKG.version}`));
  assert.doesNotMatch(health, /claude|opus-|sonnet-|fable-/i, 'no model id in check_health');
  // Positive control: the scan really saw the untracked file's finding.
  assert.match(JSON.stringify(byId[2].result), /gatetest-scan\.js/);
  assert.doesNotMatch(err, /fatal:/, `git stderr leaked: ${err.slice(0, 200)}`);
});
