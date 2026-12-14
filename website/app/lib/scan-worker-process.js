'use strict';
/**
 * The isolated scan supervisor's logic (ADR-010, stage 1 prototype). Plain
 * CommonJS so the entrypoint (scripts/scan-worker.js), the tests and, later, the
 * web app's finalize pass import ONE definition.
 *
 * Two identities. This process (`gatetest-scan`) is the only one with a database
 * role, and it never touches customer code. Customer code runs in a per-job
 * child as a DIFFERENT uid (`gatetest-scanjob`) that has no database role and no
 * visible socket; the job travels to it as one JSON document and the result comes
 * back as one JSON document (scan-worker-child.js). In production the child is a
 * systemd socket-activated instance (the supervisor needs no privilege to start
 * it); on a development machine it is a local spawn, which is labelled NOT
 * ISOLATED in every stored result.
 *
 * It performs NO callback, ledger or statistics write: those need credentials
 * this process must not have and belong to the web side's finalize pass.
 */

const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { captureWorkerError } = require('./worker-capture');
const { hostDomainOf, repoUrlFor } = require('./scan-history-store');
const { SLOT_HEARTBEAT_SECONDS } = require('./scan-queue-store');
const { workerWallClockMs, normalizeExecutorTier } = require('./hosted-budget');
const { egressCanary } = require('./scan-egress-canary');
const { validateScanResult } = require('./scan-result-schema');
const { FREE_SUITE_KINDS, doorReadOf } = require('./scan-enqueue-poll');

// off-by-default: 2026-11-19 ADR-010 stage 2: the hosted scan runner and the box wiring are not built (class c, d); docs/ops/FEATURE-SWITCHES.md
const FLAG = 'GATETEST_SCAN_WORKER';
const MODES = Object.freeze(['inline', 'separate']);
const ROLE_NAME = 'gatetest-scan';

/**
 * The environment names this process may hold. Everything else is refused at
 * startup (names only are ever printed). Deliberately an allowlist: a new
 * production secret is excluded by default instead of needing a denylist entry.
 * `tests/scan-worker-isolation.test.js` proves every name in the env catalogue
 * and the secrets store's reserved list is refused, except the few non-secret ones
 * in ALLOWED_CATALOGUE_NAMES.
 */
const ALLOWED_ENV = Object.freeze(new Set([
  'PATH', 'HOME', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'NODE_ENV', 'NEXT_PUBLIC_BASE_URL',
  'USER', 'LOGNAME', 'SHELL', 'PWD', 'INVOCATION_ID', 'JOURNAL_STREAM', 'SYSTEMD_EXEC_PID',
  'NOTIFY_SOCKET', 'MAINPID', 'STATE_DIRECTORY', 'RUNTIME_DIRECTORY', 'LOGS_DIRECTORY',
  'GATETEST_NO_TELEMETRY', 'GATETEST_PUBLIC_BASE_URL', 'GATETEST_SCAN_CONCURRENCY', 'GATETEST_SCAN_QUEUE_SHARD_COUNT', 'GATETEST_SCAN_QUEUE_NOTIFY',
  '__CF_USER_TEXT_ENCODING', // macOS adds it to every process; a developer machine is labelled NOT ISOLATED anyway
]));
const ALLOWED_PREFIX = 'GATETEST_SCAN_';
const ALLOWED_CATALOGUE_NAMES = Object.freeze(['NEXT_PUBLIC_BASE_URL', 'NODE_ENV', 'PATH', 'HOME', 'GATETEST_SCAN_CONCURRENCY', 'GATETEST_SCAN_QUEUE_SHARD_COUNT', 'GATETEST_SCAN_QUEUE_NOTIFY']);

const DEFAULT_LIMITS = Object.freeze({
  wallClockMs: workerWallClockMs('quick'), // the load allowance, the engine's own budget, plus one in-flight module's margin
  maxResultBytes: 8 * 1024 * 1024, // also the cap on everything the child may write back
  credentialMarginMs: 30_000,
});

/** Wall-clock and size limits derived from the job's tier budget (D-AS). */
function limitsForTier(tier, base = DEFAULT_LIMITS) {
  return { ...base, wallClockMs: workerWallClockMs(tier) };
}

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
 * One exchange with a child: send `doc` (JSON), half-close, collect the answer.
 * Resolves { text } or { error, terminal }. Both transports cap the answer and
 * the wall clock; neither can hand the child anything but the document.
 */
function exchangeOver(open, doc, limits) {
  return new Promise((resolve) => {
    const chunks = [];
    let bytes = 0;
    let settled = false;
    const conn = open();
    const finish = (r) => { if (!settled) { settled = true; clearTimeout(timer); conn.kill(); resolve(r); } };
    const timer = setTimeout(() => finish({ error: `[terminal] scan exceeded its ${Math.round(limits.wallClockMs / 1000)}s wall-clock cap`, terminal: true }), limits.wallClockMs);
    conn.onData((d) => {
      bytes += d.length;
      if (bytes > limits.maxResultBytes) return finish({ error: `[terminal] scan wrote more than the ${limits.maxResultBytes} byte cap`, terminal: true });
      chunks.push(d);
      return undefined;
    });
    conn.onError((e) => finish({ error: `scan child unreachable: ${e.code || e.message}`, terminal: false }));
    conn.onEnd((info) => {
      if (info && (info.code || info.signal)) return finish({ error: `scan child exited ${info.signal || info.code}`, terminal: false });
      return finish({ text: Buffer.concat(chunks).toString('utf8') });
    });
    conn.send(JSON.stringify(doc));
  });
}

/** Production transport: the systemd socket that starts a gatetest-scanjob instance per connection. */
function socketTransport(socketPath) {
  return {
    kind: 'socket',
    exchange: (doc, limits) => exchangeOver(() => {
      const s = net.connect({ path: socketPath });
      return { onData: (f) => s.on('data', f), onError: (f) => s.once('error', f), onEnd: (f) => s.once('end', () => f()), send: (t) => s.end(t), kill: () => s.destroy() };
    }, doc, limits),
  };
}

/** Development transport: a local child of this process (same uid, NOT ISOLATED). */
function localTransport(childEntry) {
  return {
    kind: 'local',
    exchange: (doc, limits) => exchangeOver(() => {
      const c = spawn(process.execPath, [childEntry, '--child'], { env: { PATH: process.env.PATH || '/usr/bin:/bin', NODE_ENV: 'production', GATETEST_NO_TELEMETRY: '1' }, stdio: ['pipe', 'pipe', 'ignore'], detached: true });
      return {
        onData: (f) => c.stdout.on('data', f),
        onError: (f) => c.once('error', f),
        onEnd: (f) => c.once('close', (code, signal) => f(code === 0 ? null : { code, signal })),
        send: (t) => c.stdin.end(t),
        kill: () => { try { process.kill(-c.pid, 'SIGKILL'); } catch { /* error-ok — the group is already gone */ } },
      };
    }, doc, limits),
  };
}

/**
 * Whether the scan may start, and the provenance every stored result carries.
 * The wall is proven from where the CHILD stands: a probe job goes through the
 * real transport and the child runs the canary in its own uid and cgroup. Only a
 * socket transport can be isolated; a local one needs
 * GATETEST_SCAN_WORKER_ALLOW_UNISOLATED=1 and is labelled NOT ISOLATED.
 */
async function establishIsolation({ env = process.env, transport, limits = { ...DEFAULT_LIMITS, wallClockMs: 30_000 } } = {}) {
  // off-by-default: 2026-11-19 development escape hatch (class b): customer code is refused without a proven egress wall
  const allowed = env.GATETEST_SCAN_WORKER_ALLOW_UNISOLATED === '1';
  let probe = { state: 'not_checked', detail: `${transport.kind} transport has no kernel egress wall` };
  if (transport.kind === 'socket') {
    const r = await transport.exchange({ probe: true, requireWall: true }, limits);
    try { probe = r.text ? (JSON.parse(r.text).probe || probe) : { state: 'not_checked', detail: r.error }; } catch (err) { captureWorkerError(err, 'scan-worker:probe-answer'); probe = { state: 'not_checked', detail: 'unreadable probe answer' }; }
  }
  if (probe.state === 'blocked') return { ok: true, isolation: { isolated: true, egressWall: 'proven', detail: probe.detail } };
  if (!allowed) return { ok: false, reason: `kernel egress wall ${probe.state === 'open' ? 'is NOT active' : 'could not be checked'} (${probe.detail}); refusing to scan customer code. Set GATETEST_SCAN_WORKER_ALLOW_UNISOLATED=1 only on a development machine.` };
  return { ok: true, isolation: { isolated: false, egressWall: probe.state, detail: `NOT ISOLATED: ${probe.detail}` } };
}

/** The job's own short-lived read-only repository token, or why there is none. */
async function loadCredential(api, job, now = Date.now(), margin = DEFAULT_LIMITS.credentialMarginMs) {
  const c = await api.credential(job);
  if (!c) return { state: 'none' };
  if (new Date(c.expires_at).getTime() - now < margin) return { state: 'expired' };
  return { state: 'ok', token: c.token };
}

function parseJobMeta(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw === 'string' && raw.trim()) { try { return JSON.parse(raw); } catch { return null; } }
  return null;
}

/** Run one job in a fresh child over `transport`. Resolves { ok, result } | { ok:false, error, terminal }. */
async function runJobInChild({ job, token, runnerPath, transport, requireWall, limits = DEFAULT_LIMITS }) {
  const meta = parseJobMeta(job && job.metadata);
  const rawTier = [job && job.tier, meta && meta.tier, meta && meta.suite]
    .find((v) => typeof v === 'string' && v.trim() !== '');
  const jobTier = normalizeExecutorTier(rawTier, 'deterministic');
  const effectiveLimits = limits === DEFAULT_LIMITS ? limitsForTier(jobTier, DEFAULT_LIMITS) : limits;
  const doorUrl = (meta && typeof meta.url === 'string' ? meta.url : null) || (job && job.repo_url) || '';
  const door = doorReadOf(meta, doorUrl);
  const forceUntrusted = Boolean(
    (meta && FREE_SUITE_KINDS.includes(meta.requestKind))
    || (typeof (job && job.event_id) === 'string' && /^req:(?:playground|preview):/.test(job.event_id))
    || door.merjax
    || door.opts.trust === 'untrusted'
  );
  const doc = {
    repoUrl: repoUrlFor(hostDomainOf(job.host), job.repository), tier: jobTier, ref: job.sha || null,
    baseRef: job.base_sha || null, token: token || null, runnerPath, requireWall, wallClockMs: effectiveLimits.wallClockMs,
    ...(forceUntrusted ? { trust: 'untrusted' } : {}),
  };
  const ex = await transport.exchange(doc, effectiveLimits);
  if (ex.error) return { ok: false, error: ex.error, terminal: ex.terminal };
  let ans;
  try { ans = JSON.parse(ex.text); } catch (err) { captureWorkerError(err, 'scan-worker:child-answer'); return { ok: false, error: 'scan child wrote an unreadable answer', terminal: false }; }
  if (!ans || ans.ok !== true) return { ok: false, error: String((ans && ans.error) || 'scan child failed').slice(0, 1000), terminal: Boolean(ans && ans.terminal) };
  const v = validateScanResult(ans.result);
  if (!v.ok) return { ok: false, error: `[terminal] scan result rejected: ${v.problems.slice(0, 3).join('; ')}`, terminal: true };
  return { ok: true, result: v.value };
}

/** Claim one row, run it, write the outcome. Returns what happened, never throws for a job-level failure. */
async function processOneJob({ api, runnerPath, transport, isolation, limits = DEFAULT_LIMITS, timers = { setInterval, clearInterval } }) {
  const claimed = await api.claim();
  if (claimed.state !== 'claimed') return { state: claimed.state };
  const { job } = claimed;
  // A missed beat is reported as false by the database function; a thrown error is just a missed beat too.
  const beat = timers.setInterval(() => { void api.heartbeat(job).catch(() => false); }, SLOT_HEARTBEAT_SECONDS * 1000);
  try {
    const cred = await loadCredential(api, job);
    if (cred.state === 'expired') {
      await api.finish(job, 'retry', null, '[credential-expired] the job credential expired before the scan started; the web side mints a new one');
      return { state: 'failed', jobId: job.id, retry: true, reason: 'credential-expired' };
    }
    const run = await runJobInChild({ job, token: cred.token, runnerPath, transport, requireWall: isolation.isolated, limits });
    if (!run.ok) {
      await api.finish(job, run.terminal ? 'dead' : 'retry', null, run.error);
      return { state: 'failed', jobId: job.id, retry: !run.terminal, reason: run.error };
    }
    const held = await api.finish(job, 'done', { ...run.result, isolation }, null);
    return held ? { state: 'done', jobId: job.id } : { state: 'stale', jobId: job.id };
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
      captureWorkerError(err, 'scan-worker:loop');
      log({ state: 'error', error: err && err.message ? err.message : String(err) });
      await sleep(Math.min(30_000, idleMs * 2 ** Math.min(failures, 4)));
    }
  }
}

module.exports = {
  FLAG, MODES, ROLE_NAME, ALLOWED_ENV, ALLOWED_PREFIX, ALLOWED_CATALOGUE_NAMES, DEFAULT_LIMITS, limitsForTier,
  workerMode, envViolations, egressCanary, establishIsolation, loadCredential, exchangeOver, socketTransport, localTransport,
  runJobInChild, processOneJob, runLoop, resolveChildEntry: () => path.resolve(__dirname, '..', '..', '..', 'scripts', 'scan-worker.js'),
};
