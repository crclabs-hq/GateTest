'use strict';

/**
 * Process-group-aware async test execution and signal-safe sandbox cleanup
 * for MutationModule.
 *
 * Running sandbox test commands asynchronously in their own detached process
 * group keeps the Node.js event loop unblocked so SIGTERM/SIGINT handlers run
 * immediately (well before interrupt-supervisor's SIGKILL grace deadline),
 * terminate the entire descendant test process tree, and reliably remove all
 * `gt-mutate-*` sandbox directories before exit.
 */

const fs = require('fs');
const { spawn, execFileSync } = require('child_process');
const { removeTree } = require('./tree-copy');
const { assertHostedExec } = require('./hosted-mode');

const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
const TIMEOUT_KILL_GRACE_MS = 2000;

const SANDBOXES = new Set();
const ACTIVE_CHILDREN = new Set();
const ACTIVE_RUNS = new Set();
let cleanupInstalled = false;

/**
 * Kill a spawned test runner and its entire descendant process tree.
 * On POSIX each test run owns its own process group (`detached: true`), so
 * negative-pid signalling terminates `npm` and every child test worker
 * atomically before sandbox removal runs.
 */
function killProcessTree(child, signal) {
  if (!child) return;
  const posix = process.platform !== 'win32';
  if (posix) {
    if (child.pid) {
      try { process.kill(-child.pid, signal); } catch { /* error-ok: process group already exited */ }
    }
    try { child.kill(signal); } catch { /* error-ok: child already exited */ }
    return;
  }
  if (child.pid && signal === 'SIGKILL') {
    try {
      execFileSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', timeout: 3000 });
    } catch { /* error-ok: child process tree already exited */ }
  }
  try { child.kill(signal); } catch { /* error-ok: child already exited */ }
}

function killAllActiveChildren(signal = 'SIGKILL') {
  for (const child of [...ACTIVE_CHILDREN]) {
    killProcessTree(child, signal);
  }
}

function removeAllSandboxes() {
  // Always terminate running test process groups before deleting sandboxes so
  // no descendant can re-create files or hold locks during rmSync.
  killAllActiveChildren('SIGKILL');
  for (const d of [...SANDBOXES]) {
    removeTree(d);
    if (!fs.existsSync(d)) SANDBOXES.delete(d);
  }
}

function handleInterruptSignal(sig) {
  for (const run of ACTIVE_RUNS) run.aborted = true;
  removeAllSandboxes();
  // When another listener (e.g. interrupt-supervisor in bin/gatetest.js) is
  // coordinating a partial report + exit, let it finish and exit cleanly;
  // process.on('exit', removeAllSandboxes) still runs as a final safety net.
  // Standalone invocations (or signals interrupt-supervisor does not handle)
  // exit immediately with the standard 128 + signal code.
  if (process.listenerCount(sig) <= 1) {
    process.exit(sig === 'SIGINT' ? 130 : 143);
  }
}

function installSandboxCleanup() {
  if (cleanupInstalled) return;
  cleanupInstalled = true;
  process.on('exit', removeAllSandboxes);
  // A signal does not emit 'exit' unless something handles it: without
  // these, a SIGTERMed scan (a CI step past its limit, a Ctrl-C) leaves the
  // copy behind. Harmless to the user's tree either way — this is tidiness,
  // not safety — but tidiness is cheap.
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
    try {
      process.on(sig, () => handleInterruptSignal(sig));
    } catch { /* error-ok: platform does not have this signal */ }
  }
}

function registerSandbox(dir) {
  if (dir) SANDBOXES.add(dir);
}

function cleanupSandbox(dir) {
  if (!dir) return;
  removeTree(dir);
  if (!fs.existsSync(dir)) SANDBOXES.delete(dir);
}

function createRunState() {
  const state = { aborted: false };
  ACTIVE_RUNS.add(state);
  return state;
}

function releaseRunState(state) {
  if (state) ACTIVE_RUNS.delete(state);
}

function testCommandArgv(testCmd) {
  const win = process.platform === 'win32';
  if (typeof testCmd === 'string' && testCmd.startsWith('node ')) {
    return { file: process.execPath, args: ['--test'], shell: false };
  }
  return { file: win ? 'npm.cmd' : 'npm', args: ['test'], shell: win };
}

/**
 * Run a test command asynchronously inside the sandbox in its own process group.
 */
function execSandboxTest(testCmd, options, runState) {
  if (options && options.hosted === true) {
    assertHostedExec(testCmd);
  }
  if (runState && runState.aborted) {
    return Promise.resolve({ stdout: '', stderr: '', exitCode: 1, signal: 'SIGTERM', timedOut: false, aborted: true });
  }
  return new Promise((resolve) => {
    const { file, args, shell } = testCommandArgv(testCmd);
    const posix = process.platform !== 'win32';
    const child = spawn(file, args, {
      cwd: options.cwd,
      env: options.env,
      detached: posix,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell,
    });
    ACTIVE_CHILDREN.add(child);

    const stdoutChunks = [];
    const stderrChunks = [];
    let totalBytes = 0;
    const absorb = (chunks, buf) => {
      if (totalBytes >= MAX_OUTPUT_BYTES) return;
      const remaining = MAX_OUTPUT_BYTES - totalBytes;
      const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
      chunks.push(slice);
      totalBytes += slice.length;
    };
    if (child.stdout) child.stdout.on('data', (b) => absorb(stdoutChunks, b));
    if (child.stderr) child.stderr.on('data', (b) => absorb(stderrChunks, b));

    let settled = false;
    let timedOut = false;
    let killTimer = null;
    const timeoutMs = (options && options.timeout) || 60000;
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child, 'SIGTERM');
      killTimer = setTimeout(() => {
        killProcessTree(child, 'SIGKILL');
        try { if (child.stdout) child.stdout.destroy(); } catch { /* error-ok: stream already closed */ }
        try { if (child.stderr) child.stderr.destroy(); } catch { /* error-ok: stream already closed */ }
      }, TIMEOUT_KILL_GRACE_MS);
      killTimer.unref();
    }, timeoutMs);
    timer.unref();

    const finish = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      ACTIVE_CHILDREN.delete(child);
      resolve(payload);
    };

    child.on('close', (code, signal) => {
      finish({
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        exitCode: code === null ? 1 : code,
        signal: signal || null,
        timedOut: timedOut || signal === 'SIGTERM',
        aborted: Boolean(runState && runState.aborted),
      });
    });

    child.on('error', (err) => {
      finish({
        stdout: '',
        stderr: err.message || '',
        exitCode: 1,
        signal: null,
        timedOut: false,
        spawnError: err.code || 'SPAWN_ERROR',
        aborted: Boolean(runState && runState.aborted),
      });
    });
  });
}

module.exports = {
  installSandboxCleanup,
  registerSandbox,
  cleanupSandbox,
  removeAllSandboxes,
  createRunState,
  releaseRunState,
  killProcessTree,
  execSandboxTest,
};
