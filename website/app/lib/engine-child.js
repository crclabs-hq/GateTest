'use strict';

/**
 * Child-process entry for the hosted scan engine.
 *
 * `runFullEngineInChild` (cli-engine-runner.js) forks this file with its own `--max-old-space-size` and a
 * minimal environment. Measured 2026-11-22 on production: the engine worker THREAD reached its heap limit and
 * V8 took the fatal path, which aborted the whole web process (exit 134, 61 times in 24 h). A thread limit
 * cannot guarantee the web process survives: on Node 22.23 a single large allocation overshoots a limited
 * worker's heap and the NEXT collection aborts the parent (tests/scan-oom-isolation.test.js reproduces it). A
 * process boundary can: whatever happens here, the parent sees an exit code or signal.
 *
 * Protocol over the IPC channel (v8 serialization). Nothing large ever travels it:
 *   child  -> parent  { type: 'ready' }
 *   parent -> child   ONE job: the runFullEngine options, a `preparedWorkspace` { root, writeStats } the parent
 *                     already wrote to disk, `resultPath`, `resultMaxBytes`; no file text
 *   child  -> parent  { type: 'progress', name, mem } | { type: 'module', envelope, mem } | { type: 'mem', mem }
 *                     every 2 s while the loop is free, `mem` = { heapUsed, rss }, so a banner-less kill can be
 *                     classified and the last figure logged
 *   child  -> parent  { type: 'done', path, bytes }   the result was written to `resultPath` (JSON, trimmed to the cap)
 *                     { type: 'result-too-large', bytes } | { type: 'error', name, message }
 * The child exits when the channel closes (the web process died or restarted): it can never be orphaned. It asks
 * the kernel to kill it before the web server if the unit runs out of memory.
 */

const fs = require('fs');

if (typeof process.send !== 'function') {
  throw new Error('engine-child.js is a child entry; start it with runFullEngineInChild()');
}

// A higher value is always allowed unprivileged; Linux only, and never fatal.
try { fs.writeFileSync('/proc/self/oom_score_adj', '500'); } catch { /* error-ok: not Linux, or not permitted: the kill order is a preference */ }

process.on('disconnect', () => process.exit(1));

const { runFullEngine, boundEngineResult } = require('./cli-engine-runner.js');

const mem = () => { const m = process.memoryUsage(); return { heapUsed: m.heapUsed, rss: m.rss }; };

function post(message) {
  process.send(message, undefined, undefined, (err) => {
    if (err) process.exit(1);
  });
}

function finish(message) {
  process.send(message, undefined, undefined, () => process.exit(0));
}

process.once('message', async (job) => {
  const beat = setInterval(() => post({ type: 'mem', mem: mem() }), 2000);
  beat.unref();
  try {
    const { resultPath, resultMaxBytes, ...options } = job;
    const result = await runFullEngine({
      ...options,
      onModuleStart: (name) => post({ type: 'progress', name, mem: mem() }),
      onModuleEnd: (envelope) => post({ type: 'module', envelope, mem: mem() }),
    });
    const bounded = boundEngineResult(result, resultMaxBytes);
    if (bounded.tooLarge) { finish({ type: 'result-too-large', bytes: bounded.bytes }); return; }
    fs.writeFileSync(resultPath, bounded.text, { mode: 0o600 });
    finish({ type: 'done', path: resultPath, bytes: bounded.bytes });
  } catch (err) {
    finish({ type: 'error', name: (err && err.name) || 'Error', message: (err && err.message) || String(err) });
  }
});

post({ type: 'ready' });
