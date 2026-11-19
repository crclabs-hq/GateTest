'use strict';

// The precision shard step printed nothing for 10 minutes while one big repo
// scanned, and Merjax's hung-step detector killed it. Control pair: a scan
// longer than the interval emits a heartbeat; a fast scan emits none and the
// sidecar is gone.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { startHeartbeat, line } = require('../scripts/lib/scan-heartbeat');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const exited = (child) => new Promise((r) => (child.exitCode !== null || child.signalCode ? r() : child.once('exit', r)));

function collect(child) {
  child.ref(); // the helper unrefs; the test must wait on the sidecar
  child.stderr.ref();
  let out = '';
  child.stderr.on('data', (d) => { out += d; });
  return () => out;
}

describe('scan heartbeat', () => {
  it('formats the line the hung-step detector sees', () => {
    assert.equal(line('apollo-server', 0, 61000), '[precision] still scanning apollo-server elapsed=61s\n');
  });

  it('a scan longer than one interval emits at least one heartbeat', async () => {
    const hb = startHeartbeat('big-repo', { intervalMs: 100, stdio: ['ignore', 'ignore', 'pipe'] });
    const read = collect(hb.child);
    await wait(900);
    hb.stop();
    await exited(hb.child);
    assert.match(read(), /\[precision\] still scanning big-repo elapsed=\d+s/);
  });

  it('a fast scan emits none and the sidecar is gone after stop', async () => {
    const hb = startHeartbeat('fast-repo', { intervalMs: 5000, stdio: ['ignore', 'ignore', 'pipe'] });
    const read = collect(hb.child);
    hb.stop();
    await exited(hb.child);
    assert.equal(read(), '');
    assert.ok(hb.child.signalCode || hb.child.exitCode !== null);
  });
});
