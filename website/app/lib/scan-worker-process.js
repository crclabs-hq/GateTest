'use strict';
/**
 * The isolated scan worker's logic (ADR-010, stage 1 prototype). Plain CommonJS
 * so the entrypoint (scripts/scan-worker.js), the tests and, later, the web
 * app's finalize pass import ONE definition.
 *
 * The process that runs this holds no production secret. It claims a queued
 * repository-host row through the ordinary queue store (the same claim token,
 * capacity slot and heartbeat the in-request worker uses), runs the scan in a
 * fresh child process with no database access, a wall-clock cap, an output cap
 * and a private working directory that is wiped afterwards, and writes the
 * outcome back. It performs NO callback, ledger or statistics write: those need
 * credentials this process must not have, and belong to the web side (ADR-010
 * "finalize"). Every result it stores says whether the kernel wall was proven.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

const { hostDomainOf, repoUrlFor } = require('./scan-history-store');
const { HOSTED_SCAN_BUDGET_MS, SLOT_HEARTBEAT_SECONDS } = require('./scan-queue-store');

const FLAG = 'GATETEST_SCAN_WORKER';
const MODES = Object.freeze(['inline', 'separate']);
const ROLE_NAME = 'gatetest-scan';

/**
 * The environment names this process may hold. Everything else is refused at
 * startup (names only are ever printed). Deliberately an allowlist: a new
 * production secret is excluded by default instead of needing a denylist entry.
 * `tests/scan-worker-isolation.test.js` proves every name in the env catalogue
 * and the secrets store's reserved list is refused, except the few non-secret
 * ones in ALLOWED_CATALOGUE_NAMES.
 */
const ALLOWED_ENV = Object.freeze(new Set([
  'PATH', 'HOME', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'NODE_ENV', 'NEXT_PUBLIC_BASE_URL',
  'USER', 'LOGNAME', 'SHELL', 'PWD', 'INVOCATION_ID', 'JOURNAL_STREAM', 'SYSTEMD_EXEC_PID',
  'NOTIFY_SOCKET', 'MAINPID', 'STATE_DIRECTORY', 'RUNTIME_DIRECTORY', 'LOGS_DIRECTORY',
  'GATETEST_NO_TELEMETRY', 'GATETEST_PUBLIC_BASE_URL', 'GATETEST_SCAN_CONCURRENCY',
  '__CF_USER_TEXT_ENCODING', // macOS adds it to every process; a developer machine is labelled NOT ISOLATED anyway
]));
const ALLOWED_PREFIX = 'GATETEST_SCAN_';
const ALLOWED_CATALOGUE_NAMES = Object.freeze(['NEXT_PUBLIC_BASE_URL', 'NODE_ENV', 'PATH', 'HOME', 'GATETEST_SCAN_CONCURRENCY']);

const DEFAULT_LIMITS = Object.freeze({
  wallClockMs: HOSTED_SCAN_BUDGET_MS + 90_000, // the engine's own budget plus one in-flight module's margin
  maxResultBytes: 8 * 1024 * 1024,
  maxOutputBytes: 1024 * 1024,
  heapMb: 1024,
  credentialMarginMs: 30_000,
});

/** 'inline' (default: scans run in the web process, NOT isolated) or 'separate'. Anything else throws. */
function workerMode(env = process.env) {
  const raw = env[FLAG];
  if (raw === undefined || String(raw).trim() === '') return 'inline';
  const v = String(raw).trim();
  if (!MODES.includes(v)) throw new Error(`${FLAG} must be one of ${MODES.join(', ')}, got "${v.slice(0, 40)}"`);
  return v;
}

/** Names in `env` this worker may not hold. Never values. */
function envViolations(env = process.env) {
  return Object.keys(env).filter((k) => !ALLOWED_ENV.has(k) && !k.startsWith(ALLOWED_PREFIX)).sort();
}

/**
 * Prove the kernel wall is on: a listener this process opens on loopback must be
 * UNREACHABLE from it. Without the wall that connect succeeds, so the probe has
 * its own positive control. Returns 'blocked' | 'open' | 'not_checked'.
 */
async function egressCanary({ timeoutMs = 2000 } = {}) {
  const server = net.createServer((c) => c.destroy());
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  } catch (err) {
    return { state: 'not_checked', detail: `could not open a probe listener: ${err.code || err.message}` };
  }
  const { port } = server.address();
  try {
    return await new Promise((resolve) => {
      const s = net.connect({ host: '127.0.0.1', port });
      const done = (state, detail) => { s.destroy(); resolve({ state, detail }); };
      s.setTimeout(timeoutMs, () => done('blocked', 'connect timed out'));
      s.once('connect', () => done('open', 'connected to a loopback listener it opened itself'));
      s.once('error', (e) => done('blocked', e.code || 'error'));
    });
  } finally {
    server.close();
  }
}

/**
 * Whether the scan may start, and the provenance every stored result carries.
 * Linux must prove the wall; any other platform (a developer machine) can only
 * run with GATETEST_SCAN_WORKER_ALLOW_UNISOLATED=1 and says so in every result.
 */
async function establishIsolation({ env = process.env, platform = process.platform, canary = egressCanary } = {}) {
  const allowed = env.GATETEST_SCAN_WORKER_ALLOW_UNISOLATED === '1';
  const probe = platform === 'linux' ? await canary() : { state: 'not_checked', detail: `${platform} has no kernel egress wall` };
  if (probe.state === 'blocked') return { ok: true, isolation: { isolated: true, egressWall: 'proven', detail: probe.detail } };
  if (!allowed) return { ok: false, reason: `kernel egress wall ${probe.state === 'open' ? 'is NOT active' : 'could not be checked'} (${probe.detail}); refusing to scan customer code. Set GATETEST_SCAN_WORKER_ALLOW_UNISOLATED=1 only on a development machine.` };
  return { ok: true, isolation: { isolated: false, egressWall: probe.state, detail: `NOT ISOLATED: ${probe.detail}` } };
}

/** The job's short-lived read-only repository token, or why there is none. */
async function loadCredential(sql, job, now = Date.now(), margin = DEFAULT_LIMITS.credentialMarginMs) {
  let rows;
  try {
    rows = await sql`SELECT token, expires_at FROM scan_job_credentials WHERE job_id = ${job.id}`;
  } catch (err) {
    if (err && err.code === '42P01') return { state: 'none' }; // no credentials table: anonymous reads
    throw err;
  }
  if (!rows || rows.length === 0) return { state: 'none' };
  if (new Date(rows[0].expires_at).getTime() - now < margin) return { state: 'expired' };
  return { state: 'ok', token: rows[0].token };
}

/** Run one job in a fresh child with caps. Resolves { ok, result } | { ok:false, error, terminal }. */
async function runJobInChild({ job, token, runnerPath, childEntry, workRoot, limits = DEFAULT_LIMITS }) {
  fs.mkdirSync(workRoot, { recursive: true, mode: 0o700 });
  const workdir = fs.mkdtempSync(path.join(workRoot, 'job-'));
  const jobFile = path.join(workdir, 'job.json');
  const resultFile = path.join(workdir, 'result.json');
  try {
    const repoUrl = repoUrlFor(hostDomainOf(job.host), job.repository);
    fs.writeFileSync(jobFile, JSON.stringify({ repoUrl, tier: 'deterministic', ref: job.sha || null, baseRef: job.base_sha || null, token: token || null }), { mode: 0o600 });
    const env = { PATH: process.env.PATH || '/usr/bin:/bin', HOME: workdir, TMPDIR: workdir, LANG: 'C.UTF-8', NODE_ENV: 'production', GATETEST_NO_TELEMETRY: '1', GATETEST_SCAN_CHILD: '1' };
    const exit = await supervise({ childEntry, runnerPath, jobFile, resultFile, workdir, env, limits });
    if (exit.error) return { ok: false, error: exit.error, terminal: exit.terminal };
    return readResult(resultFile, limits);
  } finally {
    fs.rmSync(workdir, { recursive: true, force: true });
  }
}

function supervise({ childEntry, runnerPath, jobFile, resultFile, workdir, env, limits }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [`--max-old-space-size=${limits.heapMb}`, childEntry, '--child', jobFile, resultFile, runnerPath], {
      cwd: workdir, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true,
    });
    let bytes = 0;
    let verdict = null;
    const killGroup = (why) => {
      if (verdict) return;
      verdict = why;
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* error-ok — the group is already gone */ }
    };
    const timer = setTimeout(() => killGroup(`[terminal] scan exceeded its ${Math.round(limits.wallClockMs / 1000)}s wall-clock cap`), limits.wallClockMs);
    const count = (d) => { bytes += d.length; if (bytes > limits.maxOutputBytes) killGroup(`[terminal] scan wrote more than ${limits.maxOutputBytes} bytes of output`); };
    child.stdout.on('data', count);
    child.stderr.on('data', count);
    child.once('error', (e) => { clearTimeout(timer); resolve({ error: `scan child could not start: ${e.message}`, terminal: false }); });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (verdict) return resolve({ error: verdict, terminal: true });
      if (code !== 0) return resolve({ error: `scan child exited ${signal || code}`, terminal: false });
      return resolve({});
    });
  });
}

function readResult(resultFile, limits) {
  let size;
  try { size = fs.statSync(resultFile).size; } catch { return { ok: false, error: 'scan child exited without writing a result', terminal: false }; }
  if (size > limits.maxResultBytes) return { ok: false, error: `[terminal] scan result is ${size} bytes, over the ${limits.maxResultBytes} cap`, terminal: true };
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(resultFile, 'utf8')); } catch { return { ok: false, error: 'scan child wrote an unreadable result', terminal: false }; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, error: 'scan child wrote a result that is not an object', terminal: false };
  return { ok: true, result: parsed };
}

/** Delete the job's credential; a failure is reported in the result (the row also cascades with the queue row). */
async function dropCredential(sql, jobId) {
  try {
    await sql`DELETE FROM scan_job_credentials WHERE job_id = ${jobId}`;
    return 'deleted';
  } catch (err) {
    return `failed: ${err && err.message ? err.message : err}`;
  }
}

/** Claim one row, run it, write the outcome. Returns what happened, never throws for a job-level failure. */
async function processOneJob({ sql, queueStore, runnerPath, childEntry, workRoot, isolation, limits = DEFAULT_LIMITS, timers = { setInterval, clearInterval } }) {
  const outcome = await queueStore.claimNextJobOutcome(sql);
  if (!outcome.job) return { state: outcome.deferred ? 'deferred' : 'idle' };
  const job = outcome.job;
  const claim = queueStore.claimOf(job);
  // heartbeatSlot never rejects (it reports a missed beat as false and logs it itself).
  const beat = timers.setInterval(() => { void queueStore.heartbeatSlot(sql, claim, job.id); }, SLOT_HEARTBEAT_SECONDS * 1000);
  try {
    const cred = await loadCredential(sql, job);
    if (cred.state === 'expired') {
      await queueStore.markFailed(job.id, '[credential-expired] the job credential expired before the scan started; the web side mints a new one', true, sql, { claim });
      return { state: 'failed', jobId: job.id, retry: true, reason: 'credential-expired' };
    }
    const run = await runJobInChild({ job, token: cred.token, runnerPath, childEntry, workRoot, limits });
    if (!run.ok) {
      await queueStore.markFailed(job.id, run.error, !run.terminal, sql, { claim });
      return { state: 'failed', jobId: job.id, retry: !run.terminal, reason: run.error };
    }
    await queueStore.markDone(job.id, { ...run.result, isolation }, sql, { claim });
    return { state: 'done', jobId: job.id, credentialCleanup: await dropCredential(sql, job.id) };
  } finally {
    timers.clearInterval(beat);
  }
}

/** Poll until `stop()` is true: back off on errors, idle between empty claims. */
async function runLoop({ stop, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), idleMs = 2000, log = () => {}, ...deps }) {
  let failures = 0;
  while (!stop()) {
    try {
      const r = await processOneJob(deps);
      failures = 0;
      log(r);
      if (r.state === 'idle' || r.state === 'deferred') await sleep(idleMs);
    } catch (err) {
      failures += 1;
      log({ state: 'error', error: err && err.message ? err.message : String(err) });
      await sleep(Math.min(30_000, idleMs * 2 ** Math.min(failures, 4)));
    }
  }
}

module.exports = {
  FLAG, MODES, ROLE_NAME, ALLOWED_ENV, ALLOWED_PREFIX, ALLOWED_CATALOGUE_NAMES, DEFAULT_LIMITS,
  workerMode, envViolations, egressCanary, establishIsolation, loadCredential,
  runJobInChild, processOneJob, runLoop, defaultWorkRoot: () => path.join(os.tmpdir(), 'gatetest-scan-work'),
};
