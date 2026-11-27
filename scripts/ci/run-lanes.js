#!/usr/bin/env node
'use strict';
/**
 * Run independent CI checks as concurrent lanes inside ONE job step.
 *
 * Why: every extra job costs a runner seat on the shared pool, and the merge
 * gate's checks are mostly independent of each other. One step launches them
 * together; each lane gets its own log file and its own exit code. After every
 * lane has finished, each log is printed in a labelled block, then a summary
 * table (lane, exit code, seconds). The step exits non-zero if ANY lane did,
 * and names the failing lanes. A failing lane never cancels the others, so a
 * failure is never hidden behind an early kill.
 *
 * A lane that runs longer than its timeout is killed (its whole process
 * group) and reported as a failure with exit code 124 (TIMEOUT).
 *
 * Usage:
 *   node scripts/ci/run-lanes.js [--timeout-ms N] [--max-parallel N] [--log-dir D]
 *        --lane NAME=COMMAND [--lane NAME@SECONDS=COMMAND ...]
 *
 * COMMAND runs under `bash -c`, so a lane carries its own `export`s: the
 * environment each check had as a separate step stays with that check.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const DEFAULT_TIMEOUT_MS = 20 * 60 * 1000;
const KILL_GRACE_MS = 5000;
const HEARTBEAT_MS = 30000; // the runner kills a step silent for 10 minutes

function parseArgs(argv) {
  const opts = { timeoutMs: DEFAULT_TIMEOUT_MS, maxParallel: Infinity, logDir: null, lanes: [], heartbeatMs: HEARTBEAT_MS };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--timeout-ms') opts.timeoutMs = Number(argv[++i]);
    else if (a === '--max-parallel') {
      const raw = argv[++i];
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1) throw new Error(`--max-parallel must be a positive integer: ${raw}`);
      opts.maxParallel = n;
    }
    else if (a === '--heartbeat-ms') opts.heartbeatMs = Number(argv[++i]);
    else if (a === '--log-dir') opts.logDir = argv[++i];
    else if (a === '--lane') opts.lanes.push(parseLane(argv[++i], opts.timeoutMs));
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs <= 0) throw new Error('--timeout-ms must be a positive number');
  if (opts.lanes.length === 0) throw new Error('no --lane given: nothing to run is a failure, not a pass');
  const names = new Set(opts.lanes.map((l) => l.name));
  if (names.size !== opts.lanes.length) throw new Error('duplicate lane name');
  return opts;
}

function parseLane(spec, defaultTimeoutMs) {
  const eq = (spec || '').indexOf('=');
  if (eq < 1) throw new Error(`bad --lane (want NAME=COMMAND): ${spec}`);
  let name = spec.slice(0, eq);
  const command = spec.slice(eq + 1);
  let timeoutMs = null;
  const at = name.indexOf('@');
  if (at > 0) { timeoutMs = Number(name.slice(at + 1)) * 1000; name = name.slice(0, at); }
  if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new Error(`lane name must be [A-Za-z0-9._-]: ${name}`);
  if (!command.trim()) throw new Error(`lane ${name} has an empty command`);
  if (timeoutMs !== null && !(timeoutMs > 0)) throw new Error(`lane ${name} has a bad timeout`);
  return { name, command, timeoutMs, defaultTimeoutMs };
}

function killGroup(pid, sig) {
  try { process.kill(-pid, sig); } catch { /* error-ok — group already gone */ }
}

function runLane(lane, logDir) {
  const logPath = path.join(logDir, `${lane.name}.log`);
  const fd = fs.openSync(logPath, 'w');
  const limit = lane.timeoutMs || lane.defaultTimeoutMs;
  const t0 = Date.now();
  return new Promise((resolve) => {
    let timedOut = false;
    let settled = false;
    const child = spawn('bash', ['-c', lane.command], { detached: true, stdio: ['ignore', fd, fd], env: process.env });
    const finish = (code, signal, err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fs.closeSync(fd);
      let exit = code;
      if (timedOut) exit = 124;
      else if (err) { fs.appendFileSync(logPath, `\nlane could not start: ${err.message}\n`); exit = 127; }
      else if (code === null) exit = 128 + (os.constants.signals[signal] || 0);
      resolve({ name: lane.name, exit, timedOut, limitMs: limit, ms: Date.now() - t0, logPath });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      fs.appendFileSync(logPath, `\nTIMEOUT: lane ${lane.name} exceeded ${Math.round(limit / 1000)} s and was killed\n`);
      killGroup(child.pid, 'SIGTERM');
      setTimeout(() => killGroup(child.pid, 'SIGKILL'), KILL_GRACE_MS).unref();
    }, limit);
    child.on('error', (err) => finish(null, null, err));
    child.on('close', (code, signal) => finish(code, signal, null));
  });
}

function printReport(results, out, wallMs) {
  for (const r of results) {
    const status = r.timedOut ? 'TIMEOUT' : r.exit === 0 ? 'ok' : `FAILED (exit ${r.exit})`;
    out(`\n===== lane: ${r.name} | ${status} | ${(r.ms / 1000).toFixed(1)} s =====`);
    out(fs.readFileSync(r.logPath, 'utf8').replace(/\n+$/, ''));
    out(`===== end lane: ${r.name} =====`);
  }
  const w = Math.max(4, ...results.map((r) => r.name.length));
  out('\nLane summary');
  out(`${'lane'.padEnd(w)}  exit  seconds  result`);
  for (const r of results) {
    out(`${r.name.padEnd(w)}  ${String(r.exit).padStart(4)}  ${(r.ms / 1000).toFixed(1).padStart(7)}  ${r.exit === 0 ? 'pass' : r.timedOut ? 'FAIL (timeout)' : 'FAIL'}`);
  }
  const failed = results.filter((r) => r.exit !== 0);
  const wall = (Number.isFinite(wallMs) ? wallMs : Math.max(...results.map((r) => r.ms))) / 1000;
  const sum = results.reduce((a, r) => a + r.ms, 0) / 1000;
  out(`wall-clock ${wall.toFixed(1)} s (sequential total would be ${sum.toFixed(1)} s)`);
  if (failed.length) out(`LANES FAILED: ${failed.map((r) => r.name).join(', ')}`);
  else out(`LANES PASSED: ${results.length} of ${results.length}`);
  return failed.length ? 1 : 0;
}

async function main(argv, out = (s) => process.stdout.write(`${s}\n`)) {
  const opts = parseArgs(argv);
  const logDir = opts.logDir || fs.mkdtempSync(path.join(os.tmpdir(), 'gt-lanes-'));
  fs.mkdirSync(logDir, { recursive: true });
  const limit = Math.min(opts.maxParallel, opts.lanes.length);
  const modeDesc = Number.isFinite(opts.maxParallel) ? `max parallel ${limit}` : 'concurrently';
  out(`running ${opts.lanes.length} lanes (${modeDesc}, logs in ${logDir}): ${opts.lanes.map((l) => l.name).join(', ')}`);
  const running = new Set();
  const results = new Array(opts.lanes.length);
  let next = 0;
  const startedAt = Date.now();
  const beat = setInterval(() => {
    const queued = Math.max(0, opts.lanes.length - next);
    const tail = queued > 0 ? ` (+${queued} queued)` : '';
    out(`# lanes: still running: ${[...running].join(', ')}${tail}`);
  }, opts.heartbeatMs);
  const worker = async () => {
    while (next < opts.lanes.length) {
      const idx = next++;
      const lane = opts.lanes[idx];
      running.add(lane.name);
      try {
        results[idx] = await runLane(lane, logDir);
      } finally {
        running.delete(lane.name);
      }
    }
  };
  await Promise.all(Array.from({ length: limit }, worker));
  clearInterval(beat);
  return printReport(results, out, Date.now() - startedAt);
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (err) => { process.stderr.write(`run-lanes: ${err.message}\n`); process.exit(2); });
}

module.exports = { main, parseArgs };
