'use strict';

// Regression guard for Wave 23C: app-server-harness previously picked a random
// port via `20000 + Math.floor(Math.random() * 20000)`, colliding with the
// kernel ephemeral port range (32768-60999) and sibling parallel test workers
// (`listen EADDRINUSE`). It now binds with PORT='0' so the OS kernel assigns a
// guaranteed-free ephemeral port, and reads `server.address().port` dynamically.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const h = require('./helpers/app-server-harness');

const HARNESS_PATH = path.join(__dirname, 'helpers', 'app-server-harness.js');
const RESULT_PREFIX = 'HARNESS_PORT_RESULT:';

const WORKER_SCRIPT = `
'use strict';
const h = require(${JSON.stringify(HARNESS_PATH)});
(async () => {
  const loaded = h.load();
  const port = await h.waitForListening(loaded.server);
  const res = await h.run({ report: h.report() }, 'push');
  const fin = h.finalStatus(res);
  process.stdout.write(${JSON.stringify(RESULT_PREFIX)} + JSON.stringify({
    port,
    getterPort: loaded.port,
    envPort: process.env.PORT,
    state: fin && fin.state,
  }) + '\\n');
  process.stdin.resume();
  process.stdin.once('end', () => {
    if (loaded.server) loaded.server.close(() => process.exit(0));
    else process.exit(0);
  });
})().catch((err) => {
  process.stderr.write(String(err && err.stack ? err.stack : err) + '\\n');
  process.exit(1);
});
`;

function spawnHarnessWorker() {
  const child = spawn(process.execPath, ['-e', WORKER_SCRIPT], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';

  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`worker timed out waiting for bind (stderr: ${stderr.trim()})`));
    }, 15000);
    const done = (fn, val) => { clearTimeout(timer); fn(val); };

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      for (const line of stdout.split(/\r?\n/)) {
        if (line.startsWith(RESULT_PREFIX)) {
          try {
            done(resolve, JSON.parse(line.slice(RESULT_PREFIX.length)));
          } catch (err) {
            done(reject, err);
          }
          return;
        }
      }
    });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.once('error', (err) => done(reject, err));
    child.once('exit', (code, signal) => {
      done(reject, new Error(`worker exited before reporting port (code=${code}, signal=${signal}, stderr=${stderr.trim()})`));
    });
  });

  const stop = () => new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve({ code: child.exitCode, signal: child.signalCode, stderr });
      return;
    }
    const killTimer = setTimeout(() => { child.kill('SIGKILL'); }, 5000);
    child.once('exit', (code, signal) => {
      clearTimeout(killTimer);
      resolve({ code, signal, stderr });
    });
    child.stdin.end();
  });

  return { child, ready, stop };
}

after(() => {
  const { server } = h.load();
  if (server) server.close();
});

test('harness binds with PORT=0, exposes resolved kernel port, and serves webhooks', async () => {
  const loaded = h.load();
  const port = await h.waitForListening(loaded.server);
  assert.equal(process.env.PORT, '0');
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535, `expected valid TCP port, got ${port}`);
  assert.equal(loaded.port, port, 'loaded.port getter matches resolved server.address().port');
  const r = await h.run({ report: h.report() }, 'push');
  assert.equal(h.finalStatus(r).state, 'success');
});

test('5 concurrent harness loads bind simultaneously to unique kernel-assigned ports with zero EADDRINUSE', async () => {
  const workers = Array.from({ length: 5 }, () => spawnHarnessWorker());
  try {
    const results = await Promise.all(workers.map((w) => w.ready));
    const ports = results.map((r) => r.port);
    for (const r of results) {
      assert.equal(r.envPort, '0');
      assert.ok(Number.isInteger(r.port) && r.port > 0 && r.port <= 65535, `invalid port: ${r.port}`);
      assert.equal(r.getterPort, r.port);
      assert.equal(r.state, 'success');
    }
    assert.equal(new Set(ports).size, 5, `expected 5 unique concurrent ports, got [${ports.join(', ')}]`);
  } finally {
    const exits = await Promise.all(workers.map((w) => w.stop()));
    for (const ex of exits) {
      assert.doesNotMatch(ex.stderr, /EADDRINUSE/, `unexpected EADDRINUSE in worker stderr: ${ex.stderr}`);
    }
  }
});

test('regression guard: app-server-harness never uses Math.random() for port selection', () => {
  const src = fs.readFileSync(HARNESS_PATH, 'utf8');
  assert.doesNotMatch(src, /Math\.random\s*\(/);
  assert.match(src, /PORT:\s*['"]0['"]/);
});
