// GT-F.120: scripts/deploy/queue-drain.js drives /api/scan/worker/tick in a
// loop. A local HTTP stub plays the app (no database); the drain runs as a real
// child process so SIGTERM, exit codes and stdout are the real ones.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const drain = require('../scripts/deploy/queue-drain');

const SCRIPT = path.resolve(__dirname, '../scripts/deploy/queue-drain.js');
const SECRET = 'sekrit-value-for-test-1234';

function stub(handler) {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push({ at: Date.now(), auth: req.headers.authorization, method: req.method, url: req.url });
    handler(hits.length, req, res);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    hits, port: server.address().port, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }),
  })));
}
const reply = (res, status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };

function appDir() {
  const dir = makeTempDir('queue-drain-');
  fs.mkdirSync(path.join(dir, 'website'));
  fs.writeFileSync(path.join(dir, 'website', '.env.local'), `FOO=1\nCRON_SECRET="${SECRET}"\r\n`);
  return dir;
}

function startDrain(port, extra = {}) {
  const child = spawn(process.execPath, [SCRIPT], {
    env: { PATH: process.env.PATH, GATETEST_APP_DIR: appDir(), GATETEST_TICK_BASE: `http://127.0.0.1:${port}`,
      GATETEST_DRAIN_LANES: '1', GATETEST_DRAIN_IDLE_MS: '100', GATETEST_DRAIN_BACKOFF_BASE_MS: '100', ...extra },
  });
  const out = { text: '' };
  child.stdout.on('data', (d) => { out.text += d; });
  child.stderr.on('data', (d) => { out.text += d; });
  const exited = new Promise((r) => child.on('exit', (code) => r(code)));
  return { child, out, exited };
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function stop(d) { d.child.kill('SIGTERM'); return d.exited; }

describe('queue-drain: loop behaviour', () => {
  it('asks again immediately while claimed: true, then sleeps once the queue is quiet', async () => {
    const s = await stub((n, req, res) => reply(res, 200, { ok: true, claimed: n <= 5 }));
    const d = startDrain(s.port, { GATETEST_DRAIN_IDLE_MS: '400' });
    await wait(1000);
    const code = await stop(d);
    const first5 = s.hits.slice(0, 5);
    assert.strictEqual(code, 0);
    assert.ok(first5[4].at - first5[0].at < 300, 'five claimed ticks ran back to back, no idle sleep between them');
    assert.ok(s.hits[5].at - first5[4].at < 300, 'the sixth is still immediate (it is the one that finds nothing)');
    assert.ok(s.hits.length >= 6 && s.hits.length <= 8, `then it sleeps (${s.hits.length} requests in 1 s)`);
    assert.ok(s.hits.every((h) => h.method === 'POST' && h.auth === `Bearer ${SECRET}` && h.url === '/api/scan/worker/tick'));
    await s.close();
  });

  it('control: a stub that never claims gets at most ceil(duration/idle)+1 requests per lane', async () => {
    const s = await stub((n, req, res) => reply(res, 200, { ok: true, idle: true, claimed: false }));
    const d = startDrain(s.port, { GATETEST_DRAIN_IDLE_MS: '200' });
    await wait(1000);
    await stop(d);
    assert.ok(s.hits.length <= Math.ceil(1000 / 200) + 1, `${s.hits.length} requests`);
    assert.ok(s.hits.length >= 2, 'it did keep polling');
    await s.close();
  });

  it('a deferred tick is not claimed work: it sleeps instead of spinning', async () => {
    const s = await stub((n, req, res) => reply(res, 200, { ok: true, deferred: 'concurrency-cap', claimed: false }));
    const d = startDrain(s.port, { GATETEST_DRAIN_IDLE_MS: '300' });
    await wait(700);
    await stop(d);
    assert.ok(s.hits.length <= 4, `${s.hits.length}`);
    await s.close();
  });

  it('backs off exponentially on HTTP 500, and recovers when the app does', async () => {
    const s = await stub((n, req, res) => (n <= 4 ? reply(res, 500, { error: 'x' }) : reply(res, 200, { ok: true, claimed: false })));
    const d = startDrain(s.port, { GATETEST_DRAIN_IDLE_MS: '50', GATETEST_DRAIN_BACKOFF_BASE_MS: '100' });
    await wait(2500);
    await stop(d);
    const gaps = s.hits.slice(0, 4).map((h, i, a) => (i ? h.at - a[i - 1].at : 0)).slice(1);
    assert.ok(gaps[1] > gaps[0] && gaps[2] > gaps[1], `gaps grow: ${gaps.join(',')}`);
    assert.ok(s.hits.length >= 5, 'it resumed after the 500s');
    assert.match(d.out.text, /error HTTP 500/);
    await s.close();
  });

  it('backs off on a refused connection and logs it once, not per attempt', async () => {
    const s = await stub((n, req, res) => reply(res, 200, { ok: true }));
    const port = s.port;
    await s.close();
    const d = startDrain(port, { GATETEST_DRAIN_BACKOFF_BASE_MS: '100' });
    await wait(900);
    const code = await stop(d);
    assert.strictEqual(code, 0);
    assert.strictEqual((d.out.text.match(/error ECONNREFUSED/g) || []).length, 1, d.out.text);
  });

  it('treats a 200 with ok:false as an error, as tick.sh does', async () => {
    const s = await stub((n, req, res) => reply(res, 200, { ok: false, error: 'column missing', claimed: true }));
    const d = startDrain(s.port, { GATETEST_DRAIN_BACKOFF_BASE_MS: '200' });
    await wait(500);
    await stop(d);
    assert.ok(s.hits.length <= 3, `${s.hits.length}: not a hot loop`);
    assert.match(d.out.text, /ok:false column missing/);
    await s.close();
  });
});

describe('queue-drain: lifecycle and safety', () => {
  it('SIGTERM lets the in-flight request finish, then exits 0', async () => {
    let release;
    const s = await stub((n, req, res) => { release = () => reply(res, 200, { ok: true, claimed: true }); });
    const d = startDrain(s.port);
    while (!s.hits.length) await wait(20);
    d.child.kill('SIGTERM');
    await wait(150);
    assert.strictEqual(d.child.exitCode, null, 'still waiting on the in-flight request');
    release();
    assert.strictEqual(await d.exited, 0);
    assert.strictEqual(s.hits.length, 1, 'no new request after SIGTERM, even though claimed: true');
    await s.close();
  });

  it('never prints the secret', async () => {
    const s = await stub((n, req, res) => reply(res, n % 2 ? 500 : 200, { ok: true, claimed: false, echo: 'x' }));
    const d = startDrain(s.port);
    await wait(500);
    await stop(d);
    assert.ok(d.out.text.length > 0);
    assert.ok(!d.out.text.includes(SECRET));
    await s.close();
  });

  it('fails loudly, exit 1, when CRON_SECRET is missing', async () => {
    const dir = makeTempDir('queue-drain-nosecret-');
    fs.mkdirSync(path.join(dir, 'website'));
    fs.writeFileSync(path.join(dir, 'website', '.env.local'), 'FOO=1\n');
    const child = spawn(process.execPath, [SCRIPT], { env: { PATH: process.env.PATH, GATETEST_APP_DIR: dir } });
    let err = '';
    child.stderr.on('data', (c) => { err += c; });
    const code = await new Promise((r) => child.on('exit', r));
    assert.strictEqual(code, 1);
    assert.match(err, /CRON_SECRET not set/);
  });

  it('runs LANES concurrent lanes, and clamps the count to 1..8', async () => {
    assert.deepStrictEqual([0, -3, 1, 2, 8, 99, 'x', undefined].map(drain.clampLanes), [1, 1, 1, 2, 8, 8, 2, 2]);
    const s = await stub(() => { /* hold every request open */ });
    const d = startDrain(s.port, { GATETEST_DRAIN_LANES: '3' });
    await wait(500);
    assert.strictEqual(s.hits.length, 3, 'three requests in flight at once');
    d.child.kill('SIGTERM');
    await s.close(); // the held requests error out; the stopping lane then exits
    assert.strictEqual(await d.exited, 0);
  });

  it('backoff is exponential and capped at 60 s; the secret reader strips quotes and CR', () => {
    assert.deepStrictEqual([1, 2, 3, 4].map((n) => drain.backoffMs(n, 1000)), [1000, 2000, 4000, 8000]);
    assert.strictEqual(drain.backoffMs(30, 1000), 60000);
    const dir = appDir();
    assert.strictEqual(drain.readSecret(path.join(dir, 'website', '.env.local')), SECRET);
    assert.strictEqual(drain.readSecret(path.join(dir, 'missing')), '');
  });
});
