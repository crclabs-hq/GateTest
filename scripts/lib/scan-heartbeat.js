'use strict';
/**
 * Heartbeat for a long, blocking scan (precision shard hung-step detector).
 *
 * Merjax kills a step that prints nothing for 10 minutes; one big corpus repo
 * is CPU-bound for longer and prints nothing until it finishes. The scan runs
 * under spawnSync, which blocks this process's event loop, so a timer here
 * could never fire. The heartbeat is therefore a tiny sidecar process
 * (this file run as a script) that writes one line to stderr every interval:
 *
 *   [precision] still scanning <repo> elapsed=<s>s
 *
 * No cpu= figure: spawnSync exposes no child pid, and this process's own CPU
 * is idle while it waits, so a number here would be a false reading.
 *
 * The sidecar exits when stopped or when its parent is gone (no orphans).
 */
const { spawn } = require('child_process');

const DEFAULT_INTERVAL_MS = 60 * 1000;

function line(label, startedAt, now) {
  return `[precision] still scanning ${label} elapsed=${Math.round((now - startedAt) / 1000)}s\n`;
}

/**
 * @param {string} label repo name
 * @param {{ intervalMs?: number, stdio?: any }} [opts] `stdio` is injectable for tests
 * @returns {{ stop: () => void, child: import('child_process').ChildProcess }}
 */
function startHeartbeat(label, opts = {}) {
  const intervalMs = opts.intervalMs || DEFAULT_INTERVAL_MS;
  const child = spawn(
    process.execPath,
    [__filename, '--sidecar', String(label), String(intervalMs), String(process.pid)],
    { stdio: opts.stdio || ['ignore', 'ignore', 'inherit'] },
  );
  child.on('error', () => {}); // error-ok — a missing heartbeat must never fail the scan
  child.unref();
  if (child.stderr && child.stderr.unref) child.stderr.unref();
  return { child, stop() { try { child.kill(); } catch { /* already gone */ } } };
}

if (require.main === module && process.argv[2] === '--sidecar') {
  const [label, ms, parent] = process.argv.slice(3);
  const startedAt = Date.now();
  const timer = setInterval(() => {
    try { process.kill(Number(parent), 0); } catch { clearInterval(timer); process.exit(0); }
    process.stderr.write(line(label, startedAt, Date.now()));
  }, Number(ms));
  process.on('SIGTERM', () => { clearInterval(timer); process.exit(0); });
}

module.exports = { startHeartbeat, line, DEFAULT_INTERVAL_MS };
