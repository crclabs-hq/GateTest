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

async function startServer(env) {
  const port = await freePort();
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, GATETEST_APP_ID: '1', ...env, PORT: String(port) }, // a dummy App id: the server refuses to start without one
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('app-server did not start')), 10000);
    child.stdout.on('data', (d) => { if (/Running/.test(String(d))) { clearTimeout(t); resolve(); } });
    child.on('exit', (code) => { clearTimeout(t); reject(new Error(`app-server exited ${code}`)); });
  });
  return { port, stop: () => new Promise((r) => { child.once('exit', r); child.kill(); }) };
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
