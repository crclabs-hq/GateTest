'use strict';
// The deploy drain (2026-11-20): a deploy waits (cap 300 s) for running hosted scans before it
// restarts gatetest-web, and the tick claims nothing new while it waits.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const drain = require('../website/app/lib/scan-drain');
const worker = require('../website/app/lib/scan-worker');
const drainCli = require('../scripts/deploy/deploy-drain');

const root = path.join(__dirname, '..');
const dir = makeTempDir('gt-drain-');
const flag = path.join(dir, 'draining');
const NOW = 1_800_000_000_000;
const env = { GATETEST_DRAIN_FILE: flag };

describe('isDraining (the flag file)', () => {
  it('a fresh flag is draining', () => {
    fs.writeFileSync(flag, `${NOW / 1000 - 10}\n`);
    assert.equal(drain.isDraining({ env, now: NOW }), true);
  });
  it('a stale flag (older than cap + margin) is ignored: fail-open', () => {
    fs.writeFileSync(flag, `${NOW / 1000 - drain.DRAIN_MAX_AGE_S - 1}\n`);
    assert.equal(drain.isDraining({ env, now: NOW }), false);
  });
  it('CONTROL - the same flag one second inside the age limit still drains', () => {
    fs.writeFileSync(flag, `${NOW / 1000 - drain.DRAIN_MAX_AGE_S + 1}\n`);
    assert.equal(drain.isDraining({ env, now: NOW }), true);
  });
  it('missing, garbled, empty and unreadable flags are not draining', () => {
    fs.rmSync(flag, { force: true });
    assert.equal(drain.isDraining({ env, now: NOW }), false);
    for (const junk of ['', 'soon', '-5', 'NaN']) {
      fs.writeFileSync(flag, junk);
      assert.equal(drain.isDraining({ env, now: NOW }), false, JSON.stringify(junk));
    }
    assert.equal(drain.isDraining({ env, now: NOW, read: () => { throw new Error('EACCES'); } }), false);
    fs.rmSync(flag, { force: true });
  });
  it('the cap is 300 s', () => assert.equal(drain.DRAIN_CAP_S, 300));
});

describe('the tick while a deploy drains', () => {
  const queueStore = { reclaimStuck: async () => ({ requeued: 0, deadLettered: [] }), claimNextJob: async () => null };
  const tick = () => worker.runWorkerTick({ sql: () => {}, queueStore: { ...queueStore, reclaimStuck: async () => { throw new Error('must not touch the store'); } }, runScan: () => {}, env });

  it('refuses to claim, and does not touch the store, while the flag is set', async () => {
    fs.writeFileSync(flag, `${Date.now() / 1000}\n`);
    const out = await tick();
    assert.equal(out.draining, true);
    assert.equal(out.claimed, false);
    fs.rmSync(flag, { force: true });
  });
  it('CONTROL - once the flag is cleared the tick proceeds to the store', async () => {
    const out = await worker.runWorkerTick({ sql: () => {}, queueStore, runScan: () => {}, env });
    assert.notEqual(out.draining, true);
    assert.equal(out.idle, true);
  });
  it('a stale flag does not stop the tick', async () => {
    fs.writeFileSync(flag, `${Date.now() / 1000 - 3600}\n`);
    const out = await worker.runWorkerTick({ sql: () => {}, queueStore, runScan: () => {}, env });
    assert.notEqual(out.draining, true);
    fs.rmSync(flag, { force: true });
  });
});

describe('waitForIdle (stubbed counter, fake clock)', () => {
  const clock = () => { let t = 0; return { now: () => t, sleep: async (ms) => { t += ms; } }; };

  it('returns at once when nothing is running', async () => {
    const c = clock();
    const out = await drainCli.waitForIdle({ count: async () => 0, ...c });
    assert.deepEqual([out.outcome, out.waitedMs], ['idle', 0]);
  });
  it('waits while scans run, then returns idle', async () => {
    const c = clock(); const seq = [2, 2, 1, 0];
    const out = await drainCli.waitForIdle({ count: async () => seq.shift(), ...c, intervalMs: 5000 });
    assert.equal(out.outcome, 'idle');
    assert.equal(out.waitedMs, 15000);
  });
  it('gives up at the hard cap and says so', async () => {
    const c = clock(); const lines = [];
    const out = await drainCli.waitForIdle({ count: async () => 1, ...c, capMs: 300000, intervalMs: 7000, log: (m) => lines.push(m) });
    assert.equal(out.outcome, 'capped');
    assert.equal(out.waitedMs, 300000, 'never past the cap');
    assert.ok(lines.some((l) => /CAP:/.test(l)));
  });
  it('a counter that cannot answer is NOT CHECKED and does not wait', async () => {
    const c = clock(); const lines = [];
    const out = await drainCli.waitForIdle({ count: async () => { throw new Error('HTTP 404'); }, ...c, log: (m) => lines.push(m) });
    assert.equal(out.outcome, 'not_checked');
    assert.equal(out.waitedMs, 0);
    assert.match(lines[0], /NOT CHECKED/);
  });
});

describe('getRunning against a stub endpoint', () => {
  function serve(handler) {
    return new Promise((resolve) => {
      const s = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(s));
    });
  }
  it('sends the CRON_SECRET bearer and reads the count', async () => {
    let seen = '';
    const s = await serve((req, res) => { seen = `${req.method} ${req.url} ${req.headers.authorization}`; res.end(JSON.stringify({ ok: true, running: 2 })); });
    try {
      assert.equal(await drainCli.getRunning(`http://127.0.0.1:${s.address().port}`, 'sek'), 2);
      assert.equal(seen, 'GET /api/scan/worker/running Bearer sek');
    } finally { s.close(); }
  });
  it('a 401, a 503 and a garbled body all reject (never read as zero)', async () => {
    for (const [code, body] of [[401, '{}'], [503, '{"state":"not_checked"}'], [200, 'nope'], [200, '{"ok":true}']]) {
      const s = await serve((req, res) => { res.statusCode = code; res.end(body); });
      try { await assert.rejects(drainCli.getRunning(`http://127.0.0.1:${s.address().port}`, 'x')); } finally { s.close(); }
    }
  });
});

describe('the flag file helpers and the deploy wiring', () => {
  it('setFlag writes epoch seconds that isDraining reads; clearFlag removes it and is idempotent', () => {
    drainCli.setFlag(flag, Date.now());
    assert.equal(drain.isDraining({ env }), true);
    assert.equal(drainCli.clearFlag(flag), true);
    assert.equal(drain.isDraining({ env }), false);
    assert.equal(drainCli.clearFlag(flag), true);
  });
  it('deploy-on-box.sh drains before the restart, clears by trap and right after the restart', () => {
    const t = fs.readFileSync(path.join(root, 'scripts/deploy/deploy-on-box.sh'), 'utf8');
    const drainAt = t.indexOf('step drain');
    const restartAt = t.indexOf('step restart');
    const clearAt = t.indexOf('\ndrain_clear\n');
    assert.ok(drainAt > 0 && drainAt < restartAt && restartAt < clearAt, 'drain, restart, clear in that order');
    assert.match(t, /trap drain_clear EXIT/);
    assert.match(t, /timeout 330 node "\$DRAIN_JS" wait \|\| echo/, 'bounded, and a failed wait never fails the deploy');
  });
  it('the running route is bearer-only and reports not_checked, never zero, on a failure', () => {
    const t = fs.readFileSync(path.join(root, 'website/app/api/scan/worker/running/route.ts'), 'utf8');
    assert.match(t, /isAuthorisedTick\(\{ cronHeader: bearer \|\| null, isAdmin: false/);
    assert.match(t, /not_checked/);
    assert.match(t, /status: 503/);
  });
});
