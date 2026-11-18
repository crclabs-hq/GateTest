// GT-F.120: scripts/deploy/queue-drain.js drives /api/scan/worker/tick in a
// loop. A local HTTP stub plays the app (no database); the drain runs as a real
// child process so SIGTERM, exit codes and stdout are the real ones.
//
// Load-proof by construction: every wait is on an EVENT (a request reaching the
// stub, a line on the child's stdout, the child closing), never on a wall-clock
// guess. A busy machine makes the child start late and requests arrive late, so
// the only timing asserted is a LOWER bound the drain itself enforces (it must
// sleep at least idle / backoff ms; lateness can only widen a gap) plus upper
// bounds measured against sleeps long enough that load cannot reach them.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawn } = require('child_process');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');
const drain = require('../scripts/deploy/queue-drain');

const SCRIPT = path.resolve(__dirname, '../scripts/deploy/queue-drain.js');
const SECRET = 'sekrit-value-for-test-1234';

function stub(t, handler) {
  const hits = [];
  const waiters = [];
  const server = http.createServer((req, res) => {
    hits.push({ at: Date.now(), auth: req.headers.authorization, method: req.method, url: req.url });
    for (const w of waiters.splice(0)) { if (hits.length >= w.n) w.resolve(); else waiters.push(w); }
    handler(hits.length, req, res);
  });
  const close = () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    t.after(close);
    resolve({
      hits, port: server.address().port, close,
      // resolves once the stub has seen n requests (an event, not a sleep)
      reached: (n) => (hits.length >= n ? Promise.resolve() : new Promise((r) => waiters.push({ n, resolve: r }))),
    });
  }));
}
const reply = (res, status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
const gap = (hits, i) => hits[i].at - hits[i - 1].at;

function startDrain(t, port, extra = {}) {
  const dir = makeTempDir('queue-drain-');
  t.after(() => removeTempDir(dir));
  fs.mkdirSync(path.join(dir, 'website'));
  fs.writeFileSync(path.join(dir, 'website', '.env.local'), `FOO=1\nCRON_SECRET="${SECRET}"\r\n`);
  const child = spawn(process.execPath, [SCRIPT], {
    env: { PATH: process.env.PATH, GATETEST_APP_DIR: dir, GATETEST_TICK_BASE: `http://127.0.0.1:${port}`,
      GATETEST_DRAIN_LANES: '1', GATETEST_DRAIN_IDLE_MS: '100', GATETEST_DRAIN_BACKOFF_BASE_MS: '100', ...extra },
  });
  const out = { text: '' };
  const lineWaiters = [];
  const feed = (d) => {
    out.text += d;
    for (const w of lineWaiters.splice(0)) { if (w.re.test(out.text)) w.resolve(); else lineWaiters.push(w); }
  };
  child.stdout.on('data', feed);
  child.stderr.on('data', feed);
  // 'close', not 'exit': it fires after stdout/stderr are drained, so out.text is complete
  const exited = new Promise((r) => child.on('close', (code) => r(code)));
  // a failed assertion must not leave a drain running behind it
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const logged = (re) => (re.test(out.text) ? Promise.resolve() : new Promise((r) => lineWaiters.push({ re, resolve: r })));
  return { child, out, exited, logged };
}
async function stop(d) { d.child.kill('SIGTERM'); return d.exited; }
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

describe('queue-drain: loop behaviour', () => {
  it('asks again immediately while claimed: true, then sleeps once the queue is quiet', async (t) => {
    const IDLE = 2000;
    const s = await stub(t, (n, req, res) => reply(res, 200, { ok: true, claimed: n <= 5 }));
    const d = startDrain(t, s.port, { GATETEST_DRAIN_IDLE_MS: String(IDLE) });
    await s.reached(7);
    const code = await stop(d);
    assert.strictEqual(code, 0);
    // Six requests (five claimed, then the one that finds nothing) all landed
    // inside ONE idle period: had the drain slept between any two of them, the
    // span would be at least IDLE per sleep.
    assert.ok(s.hits[5].at - s.hits[0].at < IDLE, 'six requests with no idle sleep between them');
    // ...and the seventh came only after the idle sleep (lateness can only widen it).
    assert.ok(gap(s.hits, 6) >= IDLE - 50, `slept after the quiet tick (${gap(s.hits, 6)} ms)`);
    assert.strictEqual(s.hits.length, 7, 'stopped on the seventh: nothing after SIGTERM');
    assert.ok(s.hits.every((h) => h.method === 'POST' && h.auth === `Bearer ${SECRET}` && h.url === '/api/scan/worker/tick'));
  });

  it('control: a stub that never claims is polled no faster than the idle interval', async (t) => {
    const s = await stub(t, (n, req, res) => reply(res, 200, { ok: true, idle: true, claimed: false }));
    const d = startDrain(t, s.port, { GATETEST_DRAIN_IDLE_MS: '200' });
    await s.reached(4);
    await stop(d);
    const span = s.hits[s.hits.length - 1].at - s.hits[0].at; // measured, not assumed: lateness only widens it
    assert.ok(s.hits.length <= Math.ceil(span / 200) + 1, `${s.hits.length} requests in ${span} ms`);
    assert.ok(s.hits.length >= 2, 'it did keep polling');
    for (let i = 1; i < 4; i += 1) assert.ok(gap(s.hits, i) >= 150, `gap ${i} = ${gap(s.hits, i)} ms`);
  });

  it('a deferred tick is not claimed work: it sleeps instead of spinning', async (t) => {
    const s = await stub(t, (n, req, res) => reply(res, 200, { ok: true, deferred: 'concurrency-cap', claimed: false }));
    const d = startDrain(t, s.port, { GATETEST_DRAIN_IDLE_MS: '300' });
    await s.reached(3);
    await stop(d);
    for (let i = 1; i < 3; i += 1) assert.ok(gap(s.hits, i) >= 250, `gap ${i} = ${gap(s.hits, i)} ms`);
  });

  it('backs off exponentially on HTTP 500, and recovers when the app does', async (t) => {
    const s = await stub(t, (n, req, res) => (n <= 4 ? reply(res, 500, { error: 'x' }) : reply(res, 200, { ok: true, claimed: false })));
    const d = startDrain(t, s.port, { GATETEST_DRAIN_IDLE_MS: '50', GATETEST_DRAIN_BACKOFF_BASE_MS: '100' });
    await s.reached(5);
    await stop(d);
    // failures 1, 2, 3 back off at least 100, 200, 400 ms: each gap has the
    // doubling floor (load only adds to a gap, so this cannot flake)
    [100, 200, 400].forEach((floor, i) => {
      assert.ok(gap(s.hits, i + 1) >= floor - 20, `gap ${i + 1} = ${gap(s.hits, i + 1)} ms, floor ${floor}`);
    });
    assert.ok(s.hits.length >= 5, 'it resumed after the 500s');
    assert.match(d.out.text, /error HTTP 500/);
  });

  it('backs off on a refused connection and logs it once, not per attempt', async (t) => {
    const s = await stub(t, (n, req, res) => reply(res, 200, { ok: true }));
    const port = s.port;
    await s.close();
    const d = startDrain(t, port, { GATETEST_DRAIN_BACKOFF_BASE_MS: '100' });
    await d.logged(/error ECONNREFUSED/);
    // Backoffs are 100 then 200 ms, so a second and third attempt follow; give
    // them time to happen (a slow machine only means fewer extra attempts, the
    // assertion that none of them logs again still holds).
    await wait(700);
    const code = await stop(d);
    assert.strictEqual(code, 0);
    assert.strictEqual((d.out.text.match(/error ECONNREFUSED/g) || []).length, 1, d.out.text);
  });

  it('treats a 200 with ok:false as an error, as tick.sh does', async (t) => {
    const s = await stub(t, (n, req, res) => reply(res, 200, { ok: false, error: 'column missing', claimed: true }));
    const d = startDrain(t, s.port, { GATETEST_DRAIN_BACKOFF_BASE_MS: '200' });
    await s.reached(2);
    await stop(d);
    assert.ok(gap(s.hits, 1) >= 180, `${gap(s.hits, 1)} ms between requests: not a hot loop`);
    assert.match(d.out.text, /ok:false column missing/);
  });
});

describe('queue-drain: lifecycle and safety', () => {
  it('SIGTERM lets the in-flight request finish, then exits 0', async (t) => {
    let release;
    const s = await stub(t, (n, req, res) => { release = () => reply(res, 200, { ok: true, claimed: true }); });
    const d = startDrain(t, s.port);
    await s.reached(1);
    d.child.kill('SIGTERM');
    await d.logged(/SIGTERM: finishing in-flight requests/);
    assert.strictEqual(d.child.exitCode, null, 'still waiting on the in-flight request');
    release();
    assert.strictEqual(await d.exited, 0);
    assert.strictEqual(s.hits.length, 1, 'no new request after SIGTERM, even though claimed: true');
  });

  it('never prints the secret', async (t) => {
    const s = await stub(t, (n, req, res) => reply(res, n % 2 ? 500 : 200, { ok: true, claimed: false, echo: 'x' }));
    const d = startDrain(t, s.port);
    await s.reached(2);
    await stop(d);
    assert.ok(d.out.text.length > 0);
    assert.ok(!d.out.text.includes(SECRET));
  });

  it('fails loudly, exit 1, when CRON_SECRET is missing', async (t) => {
    const dir = makeTempDir('queue-drain-nosecret-');
    t.after(() => removeTempDir(dir));
    fs.mkdirSync(path.join(dir, 'website'));
    fs.writeFileSync(path.join(dir, 'website', '.env.local'), 'FOO=1\n');
    const child = spawn(process.execPath, [SCRIPT], { env: { PATH: process.env.PATH, GATETEST_APP_DIR: dir } });
    let err = '';
    child.stderr.on('data', (c) => { err += c; });
    const code = await new Promise((r) => child.on('close', r));
    assert.strictEqual(code, 1);
    assert.match(err, /CRON_SECRET not set/);
  });

  it('runs LANES concurrent lanes, and clamps the count to 1..8', async (t) => {
    assert.deepStrictEqual([0, -3, 1, 2, 8, 99, 'x', undefined].map(drain.clampLanes), [1, 1, 1, 2, 8, 8, 2, 2]);
    const s = await stub(t, () => { /* hold every request open */ });
    const d = startDrain(t, s.port, { GATETEST_DRAIN_LANES: '3' });
    await s.reached(3);
    assert.strictEqual(s.hits.length, 3, 'three requests in flight at once');
    d.child.kill('SIGTERM');
    await s.close(); // the held requests error out; the stopping lane then exits
    assert.strictEqual(await d.exited, 0);
  });

  it('backoff is exponential and capped at 60 s; the secret reader strips quotes and CR', (t) => {
    assert.deepStrictEqual([1, 2, 3, 4].map((n) => drain.backoffMs(n, 1000)), [1000, 2000, 4000, 8000]);
    assert.strictEqual(drain.backoffMs(30, 1000), 60000);
    const dir = makeTempDir('queue-drain-env-');
    t.after(() => removeTempDir(dir));
    fs.mkdirSync(path.join(dir, 'website'));
    fs.writeFileSync(path.join(dir, 'website', '.env.local'), `FOO=1\nCRON_SECRET="${SECRET}"\r\n`);
    assert.strictEqual(drain.readSecret(path.join(dir, 'website', '.env.local')), SECRET);
    assert.strictEqual(drain.readSecret(path.join(dir, 'missing')), '');
  });
});
