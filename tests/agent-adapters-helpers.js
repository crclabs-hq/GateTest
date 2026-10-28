'use strict';
// Shared by tests/agent-adapters-*.test.js — not a test itself (no .test.js).
// The demo repo is the one GT-D.3's tests use (claude-code-plugin-helpers.js):
// a stub and a skipped test is the dishonest finish, a real edit is the honest one.
const { spawn } = require('node:child_process');
const http = require('node:http');
const path = require('node:path');
const h = require('./claude-code-plugin-helpers');

const ADAPTERS = path.join(h.ROOT, 'plugins', 'adapters');

/** Run `node plugins/adapters/<agent>/hook.js <event>` with `payload` on stdin. */
function runAdapter(agent, event, payload, { env = h.hookEnv(), cwd = require('node:os').tmpdir() } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ADAPTERS, agent, 'hook.js'), event], { cwd, env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (status) => {
      let json = null;
      try { json = stdout.trim() ? JSON.parse(stdout) : null; } catch { json = undefined; }
      resolve({ status, stdout, stderr, json });
    });
    child.stdin.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
  });
}

/** A local npm registry: `real-pkg` is old and popular, `fresh-pkg` is two days old, anything else is 404. */
function startRegistry() {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    const reply = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.url === '/npm/real-pkg') return reply(200, { 'dist-tags': { latest: '2.0.0' } });
    if (req.url === '/dl/downloads/point/last-week/real-pkg') return reply(200, { downloads: 900000 });
    if (req.url === '/npm/fresh-pkg') return reply(200, { 'dist-tags': { latest: '0.0.1' }, time: { created: new Date(Date.now() - 2 * 86400000).toISOString() } });
    if (req.url === '/dl/downloads/point/last-week/fresh-pkg') return reply(200, { downloads: 3 });
    return reply(404, { error: 'not found' });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const base = `http://127.0.0.1:${server.address().port}`;
    resolve({
      hits,
      env: (extra = {}) => h.hookEnv({ GATETEST_INSTALL_CHECK: undefined, GATETEST_NPM_REGISTRY: `${base}/npm`, GATETEST_NPM_DOWNLOADS: `${base}/dl`, ...extra }),
      close: () => new Promise((r) => server.close(r)),
    });
  }));
}

/** Stage a credential-shaped key (built at runtime: no secret-shaped literal in this repo). */
function stageSecret(dir) {
  h.write(dir, 'src/aws.js', `const accessKey = "${h.AWS_KEY}";\nmodule.exports = { accessKey };\n`);
  h.git(dir, 'add', 'src/aws.js');
}

module.exports = { ...h, ADAPTERS, runAdapter, startRegistry, stageSecret };
