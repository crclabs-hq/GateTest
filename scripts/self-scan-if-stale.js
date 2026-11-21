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
 *                     the served commit / platform-status is unreadable
 *   ran     (exit 0)  scanned and PUBLISHED, or NOT CHECKED (no token)
 *   failed  (exit 1)  the scan left no report, or the publish FAILED
 * A skipped run is retried by the next timer tick, so one miss self-heals.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const MAX_LOAD_1M = 1.5;

function say(msg) { process.stdout.write(`[self-scan] ${msg}\n`); }

async function readPlatformStatus(base, fetchImpl) {
  const res = await fetchImpl(`${base}/api/platform-status`, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/**
 * @returns {Promise<{action: 'skip'|'run', reason: string, commit?: string}>}
 */
async function decide({ base, fetchImpl, loadavg, headCommit }) {
  let st;
  try { st = await readPlatformStatus(base, fetchImpl); } catch (err) {
    return { action: 'skip', reason: `NOT CHECKED - platform-status unreadable (${err.message}); the next tick retries` };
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

function runScan(dir) {
  const r = spawnSync(process.execPath, ['bin/gatetest.js', '--suite', 'quick', '--parallel'], {
    cwd: ROOT, stdio: ['ignore', 'ignore', 'ignore'], timeout: 360000,
    env: { ...process.env, GATETEST_NO_TELEMETRY: '1', GATETEST_REPORT_DIR: dir },
  });
  return r.status === null ? 'killed or timed out' : `exit ${r.status}`;
}

async function main(deps = {}) {
  const base = (process.env.SELF_SCAN_STATUS_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
  const d = await decide({
    base, fetchImpl: deps.fetchImpl || fetch, loadavg: deps.loadavg || os.loadavg, headCommit: deps.headCommit || gitHead,
  });
  if (d.action === 'skip') { say(`skipped: ${d.reason}`); return 0; }
  say(`running: ${d.reason}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-self-scan-'));
  try {
    say(`quick scan ${(deps.runScan || runScan)(dir)}`);
    if (!fs.existsSync(path.join(dir, 'gatetest-report-latest.json'))) {
      say('failed: the scan left no report; nothing was published');
      return 1;
    }
    process.env.SELF_SCAN_COMMIT_SHA = d.commit;
    process.env.SELF_SCAN_STATUS_URL = base;
    const { main: publish } = require('./publish-self-scan');
    const code = await (deps.publish || publish)(['--report-dir', dir]);
    if (code !== 0) say('publish FAILED (the journal shows this run as failed; the next tick retries)');
    return code;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (require.main === module) {
  main().then((c) => process.exit(c), (err) => { say(`failed: ${err.message}`); process.exit(1); });
}

module.exports = { main, decide, MAX_LOAD_1M };
