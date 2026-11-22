'use strict';

/**
 * Child-process entry for the hosted scan engine.
 *
 * `runFullEngineInChild` (cli-engine-runner.js) forks this file with its own
 * `--max-old-space-size` and a minimal environment. Measured 2026-11-22 on production: the
 * engine worker THREAD reached its heap limit and V8 took the fatal path, which aborted the whole
 * web process (exit 134, 61 times in 24 h). A thread limit cannot guarantee the web process
 * survives: on Node 22.23 a `str.split('')` or a regex `replace` over a very large string aborts
 * the parent even with `resourceLimits` set (tests/scan-oom-isolation.test.js reproduces it). A
 * process boundary can: whatever happens here, the parent sees an exit code or signal.
 *
 * Protocol over the IPC channel (v8 serialization):
 *   parent -> child   one message: the runFullEngine options, minus onModuleEnd
 *   child  -> parent  { type: 'ready' } | { type: 'progress', name } | { type: 'module', envelope }
 *                     | { type: 'done', result } | { type: 'error', name, message }
 * The child exits when the channel closes (the web process died or restarted): it can never be
 * orphaned. It asks the kernel to kill it before the web server if the unit runs out of memory.
 */

const fs = require('fs');

if (typeof process.send !== 'function') {
  throw new Error('engine-child.js is a child entry; start it with runFullEngineInChild()');
}

// A higher value is always allowed unprivileged; Linux only, and never fatal.
try { fs.writeFileSync('/proc/self/oom_score_adj', '500'); } catch { /* error-ok: not Linux, or not permitted: the kill order is a preference */ }

process.on('disconnect', () => process.exit(1));

const { runFullEngine } = require('./cli-engine-runner.js');

function post(message) {
  process.send(message, undefined, undefined, (err) => {
    if (err) process.exit(1);
  });
}

process.once('message', async (data) => {
  try {
    const result = await runFullEngine({
      ...data,
      onModuleStart: (name) => post({ type: 'progress', name }),
      onModuleEnd: (envelope) => post({ type: 'module', envelope }),
    });
    process.send({ type: 'done', result }, undefined, undefined, () => process.exit(0));
  } catch (err) {
    process.send({ type: 'error', name: (err && err.name) || 'Error', message: (err && err.message) || String(err) }, undefined, undefined, () => process.exit(0));
  }
});

post({ type: 'ready' });
