'use strict';
/**
 * pentest-audit-chain withLock: a contender waits by sleeping (Atomics.wait),
 * not by spinning, and a lock held past the deadline fails with a clear error.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const { withLock, appendChained, verifyChain, CHAIN_FILE } = require('../src/core/pentest-audit-chain');

test('a held lock past the deadline throws audit-lock-timeout, after few attempts', () => {
  const dir = makeTempDir('audit-lock-');
  fs.mkdirSync(path.join(dir, `${CHAIN_FILE}.lock`));
  fs.writeFileSync(path.join(dir, `${CHAIN_FILE}.lock`, 'at'), String(Date.now()));
  let waits = 0;
  const t0 = Date.now();
  assert.throws(
    () => withLock(dir, () => 'never', { timeoutMs: 200, pollMs: 20, onWait: () => { waits += 1; } }),
    /audit-lock-timeout: .* still held after 200 ms/,
  );
  assert.ok(waits <= 10, `bounded attempts, got ${waits}`);
  assert.ok(Date.now() - t0 >= 150, 'actually waited');
});

test('a stale lock is taken over', () => {
  const dir = makeTempDir('audit-lock-');
  const lock = path.join(dir, `${CHAIN_FILE}.lock`);
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, 'at'), String(Date.now() - 60000));
  assert.strictEqual(withLock(dir, () => 'ok', { timeoutMs: 200, pollMs: 20 }), 'ok');
});

test('second contender sleeps (little CPU) and acquires after release; chain stays valid', async () => {
  const dir = makeTempDir('audit-lock-');
  const holder = `
    const { withLock } = require(${JSON.stringify(path.resolve(__dirname, '../src/core/pentest-audit-chain'))});
    withLock(${JSON.stringify(dir)}, () => { process.stdout.write('held\\n'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800); });
  `;
  const child = spawn(process.execPath, ['-e', holder], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve) => child.stdout.once('data', resolve));
  const cpu0 = process.cpuUsage();
  const t0 = Date.now();
  let waits = 0;
  // The contender runs in this (sync) thread, so measure around the blocking call.
  const got = withLock(dir, () => 'acquired', { pollMs: 20, onWait: () => { waits += 1; } });
  const cpu = process.cpuUsage(cpu0);
  const cpuMs = (cpu.user + cpu.system) / 1000;
  const wall = Date.now() - t0;
  assert.strictEqual(got, 'acquired');
  assert.ok(wall >= 300, `waited for the holder (${wall} ms)`);
  assert.ok(waits <= wall / 20 + 3, `attempts bounded by poll interval (${waits})`);
  assert.ok(cpuMs < wall / 4, `no spin: ${cpuMs} ms CPU over ${wall} ms wall`);
  await new Promise((resolve) => child.on('exit', resolve));
  appendChained({ a: 1 }, dir);
  appendChained({ a: 2 }, dir);
  assert.deepStrictEqual(verifyChain(dir), { ok: true, entries: 2 });
});
