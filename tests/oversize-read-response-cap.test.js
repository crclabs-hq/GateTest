'use strict';
// The bounded changed-file read bounds the BODY, not just the size the archive claimed: a host that sends
// more than the cap is cut off while streaming and never buffered (oversize-read.js, gluecron-client.ts
// `ReadDeps.maxBytes`). Real local HTTP servers; no network. Control: no cap = the old behaviour.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { loadTsTree } = require('./helpers/load-ts-tree');

const MB = 1024 * 1024;
const CHUNK = Buffer.alloc(64 * 1024, 0x61);
let client; let server; let base; let sent; let closedEarly; let mode;
const saved = {};

before(async () => {
  client = loadTsTree('app/lib/gluecron-client.ts');
  server = http.createServer((req, res) => {
    sent = 0; closedEarly = false;
    res.on('close', () => { if (!res.writableFinished) closedEarly = true; });
    if (mode === 'small') {
      const b = JSON.stringify({ content: Buffer.from('hi\n').toString('base64'), encoding: 'base64' });
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(b) });
      res.end(b); return;
    }
    if (mode === 'declared-30mb') { res.writeHead(200, { 'content-length': 30 * MB }); }
    else res.writeHead(200, { 'content-type': 'application/json' }); // chunked: no length claimed, 20 MB streamed
    const total = 20 * MB;
    const pump = () => {
      while (sent < total) {
        const ok = res.write(CHUNK); sent += CHUNK.length;
        if (!ok) { res.once('drain', pump); return; }
      }
      res.end();
    };
    pump();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  for (const k of ['MERJAX_BASE_URL', 'MERJAX_API_TOKEN', 'GLUECRON_BASE_URL', 'GLUECRON_API_TOKEN']) saved[k] = process.env[k];
  process.env.MERJAX_BASE_URL = base; process.env.MERJAX_API_TOKEN = 'glc_test';
  delete process.env.GLUECRON_BASE_URL; delete process.env.GLUECRON_API_TOKEN;
});
after(async () => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

const CAP = 11 * MB;
describe('the response cap on a single-file read', () => {
  it('a host streaming 20 MB with no length claimed is cut off at the cap, answered 413, never buffered', async () => {
    mode = 'chunked';
    const r = await client.httpsJsonRequest(base, { path: '/x', method: 'GET' }, undefined, { maxBytes: CAP });
    assert.equal(r.status, 413);
    await new Promise((res) => setTimeout(res, 100));
    assert.ok(sent < 20 * MB, `the server was stopped before sending it all (sent ${sent})`);
    assert.ok(sent < CAP + 8 * MB, `sent ${sent} bytes: the socket backpressure bounds what is in flight past the cap`);
    assert.equal(closedEarly, true, 'the connection was destroyed, not drained');
  });
  it('a declared length over the cap is refused before any body is read', async () => {
    mode = 'declared-30mb';
    const r = await client.httpsJsonRequest(base, { path: '/x', method: 'GET' }, undefined, { maxBytes: CAP });
    assert.equal(r.status, 413);
    await new Promise((res) => setTimeout(res, 100));
    assert.ok(sent < 8 * MB, `sent ${sent}`);
  });
  it('control: under the cap the body is returned and parsed as before', async () => {
    mode = 'small';
    const r = await client.httpsJsonRequest(base, { path: '/x', method: 'GET' }, undefined, { maxBytes: CAP });
    assert.equal(r.status, 200);
    assert.equal(r.data.encoding, 'base64');
  });
  it('control: with no cap the call is unchanged for other callers (a large body is read in full)', async () => {
    mode = 'chunked';
    const r = await client.httpsJsonRequest(base, { path: '/x', method: 'GET' });
    assert.equal(r.status, 200);
    assert.equal(sent, 20 * MB);
  });
  it('readBlob with maxBytes answers unreadable/413 for the oversized body, and ok for a small one', async () => {
    mode = 'chunked';
    const big = await client.readBlob('o', 'r', 'docs/STATUS.md', 'c'.repeat(40), '', { host: 'gluecron', maxBytes: CAP });
    assert.equal(big.state, 'unreadable');
    assert.equal(big.status, 413);
    mode = 'small';
    const small = await client.readBlob('o', 'r', 'docs/STATUS.md', 'c'.repeat(40), '', { host: 'gluecron', maxBytes: CAP });
    assert.equal(small.state, 'ok');
    assert.equal(small.content, 'hi\n');
  });
});
