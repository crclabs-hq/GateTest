#!/usr/bin/env node
'use strict';
/**
 * The isolated scan plane's entrypoint (ADR-010). Inert unless GATETEST_SCAN_WORKER=separate.
 *
 *   node scripts/scan-worker.js            supervisor (user gatetest-scan): claims, hands the job to a
 *                                          child over the job socket, validates and stores the answer
 *   node scripts/scan-worker.js --child    the per-job child (user gatetest-scanjob, started by systemd
 *                                          socket activation, or locally in development): one JSON job on
 *                                          stdin, one JSON answer on stdout, no database
 *
 * Exit codes: 0 flag off (nothing to do, said out loud) or clean shutdown; 78 a refusal to
 * start (forbidden environment, missing runner or database URL, egress wall not proven).
 * A refusal is never a silent success.
 */

const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const lib = require(path.join(ROOT, 'website/app/lib/scan-worker-process.js'));
const { workerWallClockMs } = require(path.join(ROOT, 'website/app/lib/hosted-budget.js'));

const DEFAULT_CHILD_WALL_CLOCK_MS = workerWallClockMs('quick');
const MAX_CHILD_WALL_CLOCK_MS = workerWallClockMs('forensic');

function resolveChildWallClockMs(text) {
  try {
    const parsed = JSON.parse(text);
    const requested = parsed && typeof parsed === 'object' ? Number(parsed.wallClockMs) : NaN;
    if (Number.isFinite(requested) && requested > 0) {
      return Math.min(MAX_CHILD_WALL_CLOCK_MS, requested);
    }
  } catch { /* error-ok — runChild reports the unreadable document */ }
  return DEFAULT_CHILD_WALL_CLOCK_MS;
}

function say(line) { process.stdout.write(`[scan-worker] ${line}\n`); }

function readStdin(max) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let n = 0;
    process.stdin.on('data', (d) => { n += d.length; if (n > max) reject(new Error('job document too large')); else chunks.push(d); });
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', reject);
  });
}

async function childMain() {
  const { runChild, MAX_JOB_BYTES } = require(path.join(ROOT, 'website/app/lib/scan-worker-child.js'));
  const text = await readStdin(MAX_JOB_BYTES + 1);
  const limitMs = resolveChildWallClockMs(text);
  // The unit's RuntimeMaxSec is the backstop; this is the job's own limit.
  setTimeout(() => process.exit(124), limitMs + 5000).unref();
  const answer = await runChild(text);
  process.stdout.write(JSON.stringify(answer));
  return 0;
}

function refuse(reason) {
  process.stderr.write(`[scan-worker] REFUSING TO START: ${reason}\n`);
  process.exit(78);
}

async function supervisorMain() {
  const env = process.env;
  let mode;
  try { mode = lib.workerMode(env); } catch (err) { return refuse(err.message); }
  if (mode !== 'separate') {
    say(`${lib.FLAG} is not "separate": hosted scans run in the web process, which is NOT isolated. Nothing to do here.`);
    return 0;
  }
  const bad = lib.envViolations(env);
  if (bad.length) return refuse(`the environment holds names this process must not have: ${bad.join(', ')}`);
  // off-by-default: 2026-11-19 the hosted scan runner module is built in ADR-010 stage 2, so the separate scan plane refuses to start (class c, d)
  if (!env.GATETEST_SCAN_RUNNER) return refuse('not checked: GATETEST_SCAN_RUNNER names no scan runner module (the hosted runner is built in ADR-010 stage 2)');
  if (!env.GATETEST_SCAN_DB_URL) return refuse('GATETEST_SCAN_DB_URL is not set (a unix-socket URL, no password)');
  const transport = env.GATETEST_SCAN_JOB_SOCKET ? lib.socketTransport(env.GATETEST_SCAN_JOB_SOCKET) : lib.localTransport(__filename);
  const iso = await lib.establishIsolation({ env, transport });
  if (!iso.ok) return refuse(iso.reason);
  say(iso.isolation.isolated ? `kernel egress wall proven from the child (${iso.isolation.detail})` : `WARNING ${iso.isolation.detail}`);

  const { createSql, closePools } = require(path.join(ROOT, 'website/app/lib/db-driver.js'));
  const { dbApi } = require(path.join(ROOT, 'website/app/lib/scan-worker-db.js'));
  const sql = createSql(env.GATETEST_SCAN_DB_URL, {}, { GATETEST_DB_POOL_MAX: '2', GATETEST_DB_STATEMENT_TIMEOUT_MS: '30000' });
  const concurrency = Number(env.GATETEST_SCAN_CONCURRENCY) || 1;
  let stopping = false;
  for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, () => { stopping = true; say(`${sig}: finishing the current job, then exiting`); });
  await lib.runLoop({
    stop: () => stopping, api: dbApi(sql, concurrency), isolation: iso.isolation, transport, runnerPath: env.GATETEST_SCAN_RUNNER,
    log: (r) => { if (r.state !== 'idle' && r.state !== 'deferred') say(JSON.stringify(r)); },
  });
  await closePools();
  return 0;
}

module.exports = { DEFAULT_CHILD_WALL_CLOCK_MS, MAX_CHILD_WALL_CLOCK_MS, resolveChildWallClockMs };

if (require.main === module) {
  const run = process.argv[2] === '--child' ? childMain() : supervisorMain();
  run.then((code) => process.exit(code), (err) => { process.stderr.write(`[scan-worker] ${err && err.stack ? err.stack : err}\n`); process.exit(1); });
}
