'use strict';

/**
 * Child-process entry for the hosted scan engine.
 *
 * `runFullEngineInChild` (cli-engine-runner.js) spawns this file with its own `--max-old-space-size`, a minimal
 * environment and its own process group. Measured 2026-11-22 on production: the engine worker THREAD reached its heap
 * limit and V8 took the fatal path, which aborted the whole web process (exit 134, 61 times in 24 h). A thread limit
 * cannot guarantee the web process survives (tests/scan-oom-isolation.test.js reproduces it); a process boundary can.
 *
 * Protocol. Node's IPC channel gives the parent no way to bound a message before it is parsed (a single 100 MB progress
 * message aborted a 256 MB parent), so there is none. Instead:
 *   parent -> child   stdin: ONE JSON line, the job: the runFullEngine options, a `preparedWorkspace` { root, writeStats }
 *                     the parent already wrote to disk, `resultPath`, `resultMaxBytes`; no file text. stdin then stays
 *                     open: when it closes the parent is gone and this process exits.
 *   child  -> parent  fd 3: one JSON object per line, each at most MAX_LINE_BYTES (the parent kills a child that exceeds
 *                     its own bound):
 *                     { type: 'ready' } | { type: 'progress', name, mem } | { type: 'module', envelope, mem } |
 *                     { type: 'mem', mem } (every 2 s while the loop is free; mem = { heapUsed, rss })
 *                     { type: 'done', path, bytes }   the result was written to `resultPath` (JSON, trimmed to the cap)
 *                     { type: 'result-too-large', bytes } | { type: 'error', name, message }
 * It ignores SIGTERM: a deploy restart signals the whole control group, and the parent (not the child) decides what a
 * running scan becomes (it gives the attempt back, scan-shutdown.js); the child ends when its stdin closes or on SIGKILL.
 * It asks the kernel to kill it before the web server if the unit runs out of memory.
 */

const fs = require('fs');

if (process.argv[2] !== '--engine-child') {
  throw new Error('engine-child.js is a child entry; start it with runFullEngineInChild()');
}

// A higher value is always allowed unprivileged; Linux only, and never fatal.
try { fs.writeFileSync('/proc/self/oom_score_adj', '500'); } catch { /* error-ok: not Linux, or not permitted: the kill order is a preference */ }

process.on('SIGTERM', () => { /* ignored on purpose: see the header */ });
process.on('SIGINT', () => { /* ignored on purpose */ });

const MAX_LINE_BYTES = 1024 * 1024;
const ENVELOPE_LINE_BYTES = 512 * 1024;

const { runFullEngine, boundEngineResult } = require('./cli-engine-runner.js');

const mem = () => { const m = process.memoryUsage(); return { heapUsed: m.heapUsed, rss: m.rss }; };

/** One line to the parent, synchronously (the parent reads continuously); a closed pipe means the parent is gone. */
function send(message) {
  let line = `${JSON.stringify(message)}\n`;
  if (Buffer.byteLength(line) > MAX_LINE_BYTES) line = `${JSON.stringify({ type: 'error', name: 'Error', message: `a ${message.type} message exceeded ${MAX_LINE_BYTES} bytes` })}\n`;
  const buf = Buffer.from(line);
  let off = 0;
  while (off < buf.length) {
    try {
      off += fs.writeSync(3, buf, off);
    } catch (err) {
      if (err && err.code === 'EAGAIN') continue;
      process.exit(1);
    }
  }
}

/** A module envelope for progress, with its details cut when the line would be large (the result file holds them all). */
function slimEnvelope(envelope) {
  if (Buffer.byteLength(JSON.stringify(envelope)) <= ENVELOPE_LINE_BYTES) return envelope;
  return { ...envelope, details: Array.isArray(envelope.details) ? envelope.details.slice(0, 20) : envelope.details, detailsCutForProgress: true };
}

async function run(job) {
  const beat = setInterval(() => send({ type: 'mem', mem: mem() }), 2000);
  beat.unref();
  try {
    const { resultPath, resultMaxBytes, ...options } = job;
    const result = await runFullEngine({
      ...options,
      onModuleStart: (name) => send({ type: 'progress', name: String(name).slice(0, 200), mem: mem() }),
      onModuleEnd: (envelope) => send({ type: 'module', envelope: slimEnvelope(envelope), mem: mem() }),
    });
    const bounded = boundEngineResult(result, resultMaxBytes);
    if (bounded.tooLarge) { send({ type: 'result-too-large', bytes: bounded.bytes }); process.exit(0); }
    fs.writeFileSync(resultPath, bounded.text, { mode: 0o600 });
    send({ type: 'done', path: resultPath, bytes: bounded.bytes });
    process.exit(0);
  } catch (err) {
    send({ type: 'error', name: (err && err.name) || 'Error', message: String((err && err.message) || err).slice(0, 500) });
    process.exit(0);
  }
}

let buffered = '';
let started = false;
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  if (started) return;
  buffered += chunk;
  const nl = buffered.indexOf('\n');
  if (nl === -1) { if (buffered.length > 8 * 1024 * 1024) process.exit(1); return; }
  started = true;
  let job;
  try { job = JSON.parse(buffered.slice(0, nl)); } catch { process.exit(1); }
  run(job);
});
// The parent closing its end (it died, or settled) ends this process: it can never be orphaned.
process.stdin.on('end', () => process.exit(1));
process.stdin.on('close', () => process.exit(1));

send({ type: 'ready' });
