#!/usr/bin/env node
'use strict';
/**
 * The isolated scan worker (ADR-010). Run by infra/systemd/gatetest-scan-worker.service
 * as the unprivileged user `gatetest-scan`. Inert unless GATETEST_SCAN_WORKER=separate.
 *
 *   node scripts/scan-worker.js            supervisor: claim, run in a child, write the outcome
 *   node scripts/scan-worker.js --child …  the per-job child (spawned by the supervisor only)
 *
 * Exit codes: 0 flag off (nothing to do, said out loud) or clean shutdown;
 * 78 a refusal to start (forbidden environment, missing runner or database URL,
 * kernel egress wall absent). A refusal is never a silent success.
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const lib = require(path.join(ROOT, 'website/app/lib/scan-worker-process.js'));

function say(line) { process.stdout.write(`[scan-worker] ${line}\n`); }

async function childMain([jobFile, resultFile, runnerPath]) {
  const job = JSON.parse(fs.readFileSync(jobFile, 'utf8'));
  // eslint-disable-next-line global-require, import/no-dynamic-require
  const runner = require(path.resolve(runnerPath));
  const result = await runner.runScan(job.repoUrl, job.tier, { ref: job.ref || undefined, baseRef: job.baseRef || undefined, token: job.token || undefined, workdir: path.dirname(jobFile) });
  fs.writeFileSync(resultFile, JSON.stringify(result === undefined ? null : result));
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
  if (!env.GATETEST_SCAN_RUNNER) return refuse('not checked: GATETEST_SCAN_RUNNER names no scan runner module (the hosted runner is built in ADR-010 stage 2)');
  if (!env.GATETEST_SCAN_DB_URL) return refuse('GATETEST_SCAN_DB_URL is not set (a unix-socket URL, no password)');
  const iso = await lib.establishIsolation({ env });
  if (!iso.ok) return refuse(iso.reason);
  say(iso.isolation.isolated ? `kernel egress wall proven (${iso.isolation.detail})` : `WARNING ${iso.isolation.detail}`);

  const { createSql, closePools } = require(path.join(ROOT, 'website/app/lib/db-driver.js'));
  const queueStore = require(path.join(ROOT, 'website/app/lib/scan-queue-store.js'));
  const sql = createSql(env.GATETEST_SCAN_DB_URL, {}, { GATETEST_DB_POOL_MAX: '2', GATETEST_DB_STATEMENT_TIMEOUT_MS: '30000' });
  let stopping = false;
  for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, () => { stopping = true; say(`${sig}: finishing the current job, then exiting`); });
  await lib.runLoop({
    stop: () => stopping, sql, queueStore, isolation: iso.isolation,
    runnerPath: env.GATETEST_SCAN_RUNNER, childEntry: __filename,
    workRoot: env.GATETEST_SCAN_WORKDIR || lib.defaultWorkRoot(),
    log: (r) => { if (r.state !== 'idle' && r.state !== 'deferred') say(JSON.stringify(r)); },
  });
  await closePools();
  return 0;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const run = args[0] === '--child' ? childMain(args.slice(1)).then(() => 0) : supervisorMain();
  run.then((code) => process.exit(code), (err) => { process.stderr.write(`[scan-worker] ${err && err.stack ? err.stack : err}\n`); process.exit(1); });
}
