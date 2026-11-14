// =============================================================================
// The standalone App server refuses unverifiable webhooks (2026-10-26)
// =============================================================================
// src/app-server.js verifySignature() fails closed, but its one caller wrapped
// it in `if (WEBHOOK_SECRET && …)`: with GATETEST_WEBHOOK_SECRET unset, every
// webhook was accepted unverified (spoofed push events, unlimited clones,
// attacker-chosen repo URLs). Found by the independent review of PR 7139.
// The server is started for real on a free port; the three cases are a control
// set: no secret -> 503, wrong signature -> 401, right signature -> 200.
// =============================================================================
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const SERVER = path.resolve(__dirname, '..', 'src', 'app-server.js');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

// The server binds process.env.PORT as given and prints that number, so it
// cannot report an OS-chosen port: a closed-then-reused "free port" can be
// taken by another test file before the child binds it (time-of-check /
// time-of-use). A start that loses the race (EADDRINUSE on stderr, or the
// child exits early) is retried whole with a new port, up to 5 attempts. Readiness
// is the server's own "Running" banner, with a start timeout sized for a
// heavily loaded machine.
const START_TIMEOUT_MS = 30000;
const START_ATTEMPTS = 5;

function stopChild(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once('exit', () => resolve());
    child.kill();
  });
}

function tryStart(env, port) {
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, GATETEST_APP_ID: '1', ...env, PORT: String(port) }, // a dummy App id: the server refuses to start without one
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  return new Promise((resolve) => {
    let done = false;
    let t = null;
    // The server logs and STAYS UP on a bind error (its uncaughtException
    // handler), so a lost race shows as EADDRINUSE on stderr, not as an exit.
    child.stderr.on('data', (d) => {
      stderr += String(d);
      if (/EADDRINUSE/.test(stderr)) finish(new Error(`port ${port} already in use`));
    });
    const finish = (err) => {
      if (done) return;
      done = true;
      clearTimeout(t);
      if (!err) return resolve({ child });
      err.stderr = stderr;
      stopChild(child).then(() => resolve({ err }));
    };
    t = setTimeout(() => finish(Object.assign(new Error(`app-server did not start within ${START_TIMEOUT_MS} ms on port ${port}`), { timeout: true })), START_TIMEOUT_MS);
    child.stdout.on('data', (d) => { if (/Running/.test(String(d))) finish(); });
    child.on('error', (e) => finish(e));
    child.on('exit', (code) => finish(new Error(`app-server exited ${code} on port ${port}`)));
  });
}

async function startServer(env) {
  let last;
  for (let attempt = 1; attempt <= START_ATTEMPTS; attempt++) {
    const port = await freePort();
    const r = await tryStart(env, port);
    if (r.child) return { port, stop: () => stopChild(r.child) };
    last = r.err;
    if (last.timeout) break; // a slow start is not a collision: do not stack 30 s waits
  }
  throw new Error(`${last.message}; stderr: ${last.stderr || '(empty)'}`);
}

async function post(port, body, headers = {}) {
  const res = await fetch(`http://127.0.0.1:${port}/webhook`, {
    method: 'POST', body, headers: { 'content-type': 'application/json', 'x-github-event': 'ping', ...headers },
  });
  return res.status;
}

const sign = (secret, body) => `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;

test('no GATETEST_WEBHOOK_SECRET: every webhook is refused with 503, never processed', async () => {
  const srv = await startServer({ GATETEST_WEBHOOK_SECRET: '' });
  try {
    assert.equal(await post(srv.port, '{}'), 503);
    assert.equal(await post(srv.port, '{}', { 'x-hub-signature-256': 'sha256=deadbeef' }), 503);
  } finally { await srv.stop(); }
});

test('control: with a secret, a wrong signature is 401 and the right one is 200', async () => {
  const secret = 'w'.repeat(40); // test-only key, not a credential
  const srv = await startServer({ GATETEST_WEBHOOK_SECRET: secret });
  try {
    assert.equal(await post(srv.port, '{}', { 'x-hub-signature-256': sign('other-key', '{}') }), 401);
    assert.equal(await post(srv.port, '{}'), 401);
    assert.equal(await post(srv.port, '{}', { 'x-hub-signature-256': sign(secret, '{}') }), 200);
  } finally { await srv.stop(); }
});
