'use strict';

/**
 * A kill must end the scan, and the scan must still report (GT-F.263).
 *
 * Two facts decide the design. A JS signal handler only runs when the main
 * thread yields, so a module stuck in synchronous work (a runaway regex, a
 * busy loop) never sees SIGTERM. And no thread but the main one receives
 * process signals, so a worker-thread watchdog cannot know a kill arrived.
 * The scan therefore runs in a CHILD process, supervised by a tiny parent
 * that is never blocked:
 *
 *   parent  forwards the first SIGTERM / SIGINT to the child, waits
 *           GATETEST_INTERRUPT_GRACE_MS (default 10000) for the child to
 *           write its partial report and exit, then SIGKILLs it and exits
 *           128 + signal. A second signal kills at once.
 *   child   installs its handlers before discovery and config; the first
 *           signal cuts the run (runner.interrupt): the completed modules
 *           are reported as they are, the module in flight and the ones not
 *           reached are NOT CHECKED, and the exit code is 128 + signal.
 *
 * A scan killed while stuck in synchronous work therefore ends within the
 * grace period with no report and exit 128 + signal (never a pass); one that
 * yields gets its partial report.
 */

const { spawn } = require('child_process');
const os = require('os');
const { Worker } = require('worker_threads');

const SIGNALS = ['SIGINT', 'SIGTERM'];
const DEFAULT_GRACE_MS = 10000;
const ENV_SUPERVISED = 'GATETEST_SUPERVISED';
const ENV_GRACE = 'GATETEST_INTERRUPT_GRACE_MS';
const ORPHAN_POLL_MS = 250;

// Invocations that are not a scan: they are short, and default signal handling is right for them.
const NOT_A_SCAN_FLAGS = new Set([
  '--help', '-h', '--version', '-v', '--init', '--doctor', '--health', '--validate', '--list', '--report',
  '--noise', '--standing', '--feedback', '--hosts', '--pci', '--crawl', '--diagnose', '--monitor', '--flush',
  '--server', '--watch',
]);
const SUBCOMMANDS_NOT_SCAN = new Set(['sweep', 'replay', 'train', 'fix', 'trace', 'blame', 'verify-report', 'usage', 'report-fp', 'baseline', 'gitlab-mr-note', 'pre-commit']);

/** Is this argv a scan run (one that can be cut short and still report)? */
function isScanInvocation(argv) {
  const list = Array.isArray(argv) ? argv : [];
  if (list.length > 0 && !list[0].startsWith('-') && list[0] !== 'scan') return false;
  if (SUBCOMMANDS_NOT_SCAN.has(list[0])) return false;
  return !list.some((a) => NOT_A_SCAN_FLAGS.has(a));
}

function graceMs(env = process.env) {
  const n = Number(env[ENV_GRACE]);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_GRACE_MS;
}

function exitCodeFor(signal) {
  const num = os.constants.signals[signal];
  return 128 + (typeof num === 'number' ? num : 15);
}

/**
 * Parent side. Returns true when this process became the supervisor (the
 * caller must do nothing else), false when it should run the scan itself.
 */
function superviseScan(argv, script, env = process.env) {
  if (typeof env[ENV_SUPERVISED] === 'string' || !isScanInvocation(argv)) return false;
  const child = spawn(process.execPath, [...process.execArgv, script, ...argv], {
    stdio: 'inherit',
    env: { ...env, [ENV_SUPERVISED]: '1' },
  });
  let signalled = null;
  let timer = null;
  const hardStop = (signal, why) => {
    try { child.kill('SIGKILL'); } catch { /* error-ok — the child is already gone */ }
    console.error(`[GateTest] ${signal} received ${why}: scan stopped. NOT CHECKED, not a pass.`);
    process.exit(exitCodeFor(signal));
  };
  for (const signal of SIGNALS) {
    process.on(signal, () => {
      if (signalled) return hardStop(signal, 'a second time');
      signalled = signal;
      try { child.kill(signal); } catch { /* error-ok — the child is already gone */ }
      timer = setTimeout(() => hardStop(signal, `and the scan did not finish within ${graceMs(env)} ms`), graceMs(env));
    });
  }
  child.on('error', (err) => {
    console.error(`[GateTest] Could not start the scan process: ${err.message}`);
    process.exit(1);
  });
  child.on('exit', (code, signal) => {
    if (timer) clearTimeout(timer);
    if (signal) process.exit(exitCodeFor(signal));
    process.exit(code === null ? 1 : code);
  });
  return true;
}

/**
 * The supervisor can itself be SIGKILLed (`timeout -s KILL`, an OOM kill, a CI
 * cancel). The child then ends too: a watchdog THREAD (it runs while the main
 * thread is stuck in synchronous work) polls the parent pid and SIGKILLs the
 * process the moment it is re-parented. Nothing is reported, so nothing reads
 * as a pass. Unref'd: it never keeps a finished scan alive.
 */
function watchParent(parentPid = process.ppid, pollMs = ORPHAN_POLL_MS) {
  const code = `
    const { workerData: { parentPid, pollMs, pid } } = require('worker_threads');
    setInterval(() => { if (process.ppid !== parentPid) process.kill(pid, 'SIGKILL'); }, pollMs);
  `;
  const worker = new Worker(code, { eval: true, workerData: { parentPid, pollMs, pid: process.pid } });
  worker.unref();
  worker.on('error', () => { /* error-ok — no watchdog thread: the parent's own kill still applies */ });
  return worker;
}

/**
 * Child side: handlers installed at CLI start, before discovery and config.
 * `attach(gatetest)` hands the run over once it exists; a signal that came
 * earlier is applied then, so the report says everything was not checked.
 * A process that is not a scan (isScanInvocation false) gets no handler.
 */
function installInterruptHandlers(argv) {
  const state = { signal: null, target: null };
  if (typeof process.env[ENV_SUPERVISED] === 'string') watchParent();
  if (!isScanInvocation(argv)) {
    return { attach() {}, exitCode: () => null, interrupted: () => null };
  }
  for (const signal of SIGNALS) {
    process.on(signal, () => {
      if (state.signal) process.exit(exitCodeFor(signal));
      state.signal = signal;
      console.error(`[GateTest] ${signal} received: writing a partial report; unfinished modules are NOT CHECKED (interrupted).`);
      if (state.target) state.target.interrupt(signal);
    });
  }
  return {
    attach(target) {
      state.target = target;
      if (state.signal) target.interrupt(state.signal);
    },
    exitCode: () => (state.signal ? exitCodeFor(state.signal) : null),
    interrupted: () => state.signal,
  };
}

module.exports = { superviseScan, watchParent, installInterruptHandlers, isScanInvocation, graceMs, exitCodeFor, ENV_GRACE, ENV_SUPERVISED };
