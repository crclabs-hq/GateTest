#!/usr/bin/env node
/**
 * self-scan-if-stale.js - run by `gatetest-self-scan.service` (a timer-driven
 * oneshot on the production box): scan the checkout with the quick suite and
 * publish the result, but only when the served commit has no published scan.
 *
 * Why a unit and not a deploy step: the deploy unit hides the vault
 * (`InaccessiblePaths=-/var/lib/gatetest/unit-env`), which is where
 * GATETEST_INTERNAL_TOKEN lives (ADR-007), and a scan inside the deploy lock
 * would hold every later deploy. This unit loads platform.env as an
 * EnvironmentFile and has its own memory, CPU and time limits.
 *
 * It decides, prints ONE reason line, and exits:
 *   skipped (exit 0)  already current / the box is busy / the checkout is not
 *                     the served commit / the web unit refuses connections
 *   ran     (exit 0)  scanned and PUBLISHED, or NOT CHECKED (no token)
 *   failed  (exit 1)  the scan left no report, the publish FAILED, or platform-status
 *                     is unreadable while the web unit answers (so the journal shows it)
 * A skipped run is retried by the next timer tick, so one miss self-heals.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const MAX_LOAD_1M = 1.5;

// One budget, derived: the unit's TimeoutStartSec (scripts/deploy/systemd/gatetest-self-scan.service,
// asserted equal by tests/publish-self-scan.test.js) minus a margin is split into the status read,
// the scan and the publish, so the parts can never add up to more than the unit allows.
const BUDGET_S = (() => {
  const unitS = 420;
  const statusS = 10;
  const publishS = 30; // the publisher's own request aborts at 15 s
  const marginS = 60; // git, load average, startup, cleanup
  return { unitS, statusS, publishS, marginS, scanS: unitS - marginS - statusS - publishS };
})();

function say(msg) { process.stdout.write(`[self-scan] ${msg}\n`); }

// The unit loads one credential. Children get an explicit environment, never the parent's,
// so nothing that ever lands in this unit's environment reaches the scan or the publisher.
const BASE_ENV = ['PATH', 'HOME', 'TMPDIR', 'LANG'];
const TOKEN = 'GATETEST_INTERNAL_TOKEN';

function pick(src, names) {
  const out = {};
  for (const n of names) if (typeof src[n] === 'string') out[n] = src[n];
  return out;
}

function scanEnv(src, dir) {
  return { ...pick(src, BASE_ENV), GATETEST_NO_TELEMETRY: '1', GATETEST_REPORT_DIR: dir };
}

function publishEnv(src, token, base, commit) {
  return { ...pick(src, BASE_ENV), [TOKEN]: token, SELF_SCAN_STATUS_URL: base, SELF_SCAN_COMMIT_SHA: commit };
}

/** Take the token, then drop everything else from this process's own environment. */
function takeTokenAndScrub(env) {
  const token = typeof env[TOKEN] === 'string' ? env[TOKEN] : '';
  const keep = new Set([...BASE_ENV, 'SELF_SCAN_STATUS_URL']);
  for (const k of Object.keys(env)) if (!keep.has(k)) delete env[k];
  return token;
}

async function readPlatformStatus(base, fetchImpl) {
  const res = await fetchImpl(`${base}/api/platform-status`, { signal: AbortSignal.timeout(BUDGET_S.statusS * 1000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/**
 * @returns {Promise<{action: 'skip'|'run'|'fail', reason: string, commit?: string}>}
 */
async function decide({ base, fetchImpl, loadavg, headCommit }) {
  let st;
  try { st = await readPlatformStatus(base, fetchImpl); } catch (err) {
    // Connection refused: the web unit is not listening (mid-restart or down), which its own
    // unit and the deploy report; skip quietly. Anything else (HTTP error, timeout, bad JSON)
    // means the web unit is up and the status endpoint is broken: that is a failed run, so a
    // unit that can never read status does not look fine forever.
    const refused = [err, err && err.cause].some((e) => e && e.code === 'ECONNREFUSED');
    return refused
      ? { action: 'skip', reason: 'NOT CHECKED - the web unit is not accepting connections; the next tick retries' }
      : { action: 'fail', reason: `platform-status is unreadable while the web unit answers (${err.message})` };
  }
  const served = String(st && st.commit || '').toLowerCase();
  if (!/^[0-9a-f]{7,40}$/.test(served)) return { action: 'skip', reason: 'NOT CHECKED - the served commit is unknown' };
  const sc = st.selfScan || {};
  if (sc.status === 'current') return { action: 'skip', reason: `current - a scan of ${served.slice(0, 12)} is already published` };
  const head = String(headCommit() || '').toLowerCase();
  if (!head || !(head.startsWith(served) || served.startsWith(head))) {
    return { action: 'skip', reason: `the checkout (${head.slice(0, 12) || 'unknown'}) is not the served commit ${served.slice(0, 12)}; scanning it would mislabel the result` };
  }
  const load = loadavg()[0];
  if (load >= MAX_LOAD_1M) return { action: 'skip', reason: `busy - 1-minute load ${load.toFixed(2)} is at or over ${MAX_LOAD_1M}; the next tick retries` };
  return { action: 'run', reason: `no published scan of ${served.slice(0, 12)} (selfScan ${sc.status || 'missing'})`, commit: served };
}

function gitHead() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch { return ''; }
}

function runScan(dir, spawnImpl = spawnSync, src = process.env) {
  const r = spawnImpl(process.execPath, ['bin/gatetest.js', '--suite', 'quick', '--parallel'], {
    cwd: ROOT, stdio: ['ignore', 'ignore', 'ignore'], timeout: BUDGET_S.scanS * 1000, env: scanEnv(src, dir),
  });
  return r.status === null ? 'killed or timed out' : `exit ${r.status}`;
}

function runPublish(dir, env, spawnImpl = spawnSync) {
  const r = spawnImpl(process.execPath, ['scripts/publish-self-scan.js', '--report-dir', dir], {
    cwd: ROOT, stdio: ['ignore', 'inherit', 'inherit'], timeout: BUDGET_S.publishS * 1000, env,
  });
  return r.status === null ? 1 : r.status;
}

async function main(deps = {}) {
  const env = deps.env || process.env;
  const token = takeTokenAndScrub(env);
  const base = (env.SELF_SCAN_STATUS_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
  const d = await decide({
    base, fetchImpl: deps.fetchImpl || fetch, loadavg: deps.loadavg || os.loadavg, headCommit: deps.headCommit || gitHead,
  });
  if (d.action === 'skip') { say(`skipped: ${d.reason}`); return 0; }
  if (d.action === 'fail') { say(`failed: ${d.reason}`); return 1; }
  say(`running: ${d.reason}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-self-scan-'));
  try {
    say(`quick scan ${(deps.runScan || ((x) => runScan(x, deps.spawn, env)))(dir)}`);
    if (!fs.existsSync(path.join(dir, 'gatetest-report-latest.json'))) {
      say('failed: the scan left no report; nothing was published');
      return 1;
    }
    const code = (deps.publish || ((x) => runPublish(x, publishEnv(env, token, base, d.commit), deps.spawn)))(dir);
    if (code !== 0) say('publish FAILED (the journal shows this run as failed; the next tick retries)');
    return code;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (require.main === module) {
  main().then((c) => process.exit(c), (err) => { say(`failed: ${err.message}`); process.exit(1); });
}

module.exports = { BUDGET_S, main, decide, MAX_LOAD_1M, scanEnv, publishEnv, takeTokenAndScrub, runScan, runPublish };
